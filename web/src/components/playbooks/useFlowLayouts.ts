/** Reads and saves where the steps of a saved playbook's workflows lie (#3013). A picture beside
 *  the playbook: it is saved as steps are moved, and the playbook itself only on Save. */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import type { Positions } from "../../types/flowNodes";
import { LayoutWriter } from "./layoutWriter";
import { flowId, type Draft, type Flow } from "./playbookDraft";

export function useFlowLayouts({
  playbookId,
  saved,
  draft,
  layouts,
  path,
  onLoaded,
}: {
  playbookId?: string;
  /** The playbook as the server has it: only its workflows can have a stored layout. */
  saved: Draft;
  draft: Draft;
  layouts: Record<string, Positions>;
  path: string;
  onLoaded: (path: string, positions: Positions) => void;
}) {
  const [saveFailed, setSaveFailed] = useState(false);
  const [unread, setUnread] = useState<Record<string, boolean>>({});
  const [attempt, setAttempt] = useState(0);
  const [writer] = useState(
    () => new LayoutWriter((p, positions) => api.saveFlowLayout(playbookId!, flowId(p), positions), setSaveFailed),
  );
  const known = path in layouts;
  const stored = !!playbookId && path in saved.documents;
  // Asked once per workflow, whatever happens to the layout meanwhile: a move or an undo must not
  // read back what this page itself has just written.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!stored || known || asked.current.has(path)) return;
    asked.current.add(path);
    api.flowLayout(playbookId!, flowId(path)).then(
      ({ positions }) => {
        writer.loaded(path, positions);
        onLoaded(path, positions);
        setUnread((old) => ({ ...old, [path]: false }));
      },
      () => {
        asked.current.delete(path);
        setUnread((old) => ({ ...old, [path]: true }));
      },
    );
  }, [stored, known, playbookId, path, attempt, writer, onLoaded]);
  useEffect(() => {
    if (!playbookId) return;
    for (const [p, positions] of Object.entries(layouts)) {
      const flow = draft.documents[p] as Flow | undefined;
      if (!flow || !(p in saved.documents)) continue;
      const steps = flow.steps.filter((s) => positions[s.id]);
      writer.want(p, Object.fromEntries(steps.map((s) => [s.id, positions[s.id]])));
    }
  }, [playbookId, layouts, draft, saved, writer]);
  useEffect(() => () => writer.flush(), [writer]);
  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
    writer.flush();
  }, [writer]);
  return { saveFailed, loadFailed: !!unread[path] && !known, retry };
}
