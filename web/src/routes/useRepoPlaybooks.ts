/** The playbooks a cloned project folder carries (#2519): look for them, import one. */
import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../lib/api";
import { keep, type Said } from "../lib/i18n/said";
import type { PlaybookCandidate, PlaybookDiscovery } from "../types/clone";

export type Found =
  | { state: "looking" }
  | { state: "failed"; message: string }
  | {
      state: "ok";
      report: PlaybookDiscovery;
      /** The playbook that was imported (the only one, or the one picked). */
      imported: { id: string; dir: string; unflushed: boolean } | null;
      /** A pick that was refused: the folder and the server's words (ours, kept, without them). */
      refused: { dir: string; message: Said } | null;
      importing: string | null;
    };

const text = (e: unknown, fallback: string) =>
  e instanceof ApiError && e.message ? e.message : fallback;

/** Look for playbooks in a cloned project folder, and import one. Never fatal to the project:
 *  every failure stays here, and nothing in this hook clones or creates a project. */
export function useRepoPlaybooks() {
  const [found, setFound] = useState<Found | null>(null);
  const live = useRef(true);
  const folder = useRef("");
  // Set in the setup too: StrictMode's setup, cleanup, setup would otherwise leave it false.
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const set = (f: Found) => {
    if (live.current) setFound(f);
  };

  const importOne = async (report: PlaybookDiscovery, c: PlaybookCandidate): Promise<Found> => {
    const base = { state: "ok" as const, report, importing: null };
    try {
      const out = await api.importPlaybookFolder({
        path: folder.current,
        commit: report.commit ?? "",
        dir: c.dir,
        tree: c.tree,
      });
      return { ...base, imported: { id: out.id, dir: c.dir, unflushed: out.durable === false },
        refused: null, };
    } catch (e) {
      return {
        ...base,
        imported: null,
        refused: {
          dir: c.dir,
          message: e instanceof ApiError && e.message ? e.message : keep("newProject.repo.addFailed"),
        },
      };
    }
  };

  const look = async (path: string) => {
    folder.current = path;
    set({ state: "looking" });
    let report: PlaybookDiscovery;
    try {
      report = await api.discoverPlaybooks(path);
    } catch (e) {
      set({ state: "failed", message: text(e, "") });
      return;
    }
    const only = report.candidates.length === 1 && report.more === 0 ? report.candidates[0] : null;
    if (only && only.valid && only.library !== "different") {
      set(await importOne(report, only));
      return;
    }
    set({ state: "ok", report, imported: null, refused: null, importing: null });
  };

  /** Import the picked candidate; the Library id when it is in the Library afterwards. */
  const pick = async (c: PlaybookCandidate): Promise<string | null> => {
    if (!found || found.state !== "ok" || found.importing) return null;
    set({ ...found, importing: c.dir, refused: null });
    const next = await importOne(found.report, c);
    set(next);
    return next.state === "ok" && next.imported ? next.imported.id : null;
  };

  return { found, look, pick };
}
