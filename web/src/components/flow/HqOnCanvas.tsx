/** HQ's change on the canvas (#3047): what it did, and the choice when the canvas is not what HQ
 *  looked at. Nothing here saves. */
import type { Ref } from "react";

import { useT } from "../../lib/i18n/useT";
import { PlaybookDialog } from "../playbooks/PlaybookDialog";
import type { HqChange, HqChanges } from "../playbooks/hqChanges";
import buttons from "../ui/actionButton.module.css";
import styles from "./hqOnCanvas.module.css";

type T = ReturnType<typeof useT>;

function named(t: T, c: HqChange): string {
  switch (c.what) {
    case "start":
      return t("canvas.hq.start", { name: c.name });
    case "step":
      return c.name;
    case "flow":
      return t("canvas.hq.flow", { title: c.name });
    case "order":
      return t("canvas.hq.order", { title: c.name });
    case "details":
      return t("canvas.hq.details");
    case "inputs":
      return t("canvas.hq.inputs");
    case "readme":
      return t("canvas.hq.readme");
    case "file":
      return t("canvas.hq.file", { path: c.name });
  }
}

export function HqBar({
  changes,
  busy,
  ref,
  onUndo,
  onKeep,
}: {
  changes: HqChanges;
  busy: boolean;
  ref?: Ref<HTMLElement>;
  onUndo: () => void;
  onKeep: () => void;
}) {
  const t = useT();
  const n = changes.list.length;
  const line = (kind: HqChange["kind"], label: string) => {
    const names = changes.list.filter((c) => c.kind === kind).map((c) => named(t, c));
    return names.length > 0 && <li key={kind}>{t("canvas.hq.line", { label, names: names.join(", ") })}</li>;
  };
  const title = changes.fresh ? t("canvas.hq.drafted") : t("canvas.hq.title", { count: n, n: String(n) });
  return (
    <section ref={ref} tabIndex={-1} className={styles.bar} aria-label={title} data-testid="hq-bar">
      <div className={styles.words}>
        <strong role="status">{title}</strong>
        <ul>
          {line("new", t("canvas.hq.groupNew"))}
          {line("changed", t("canvas.hq.groupChanged"))}
          {line("removed", t("canvas.hq.groupRemoved"))}
        </ul>
        <p>{t("canvas.hq.unsaved")}</p>
        {changes.outside && <p data-testid="hq-outside">{t("canvas.hq.outside")}</p>}
      </div>
      <div className={styles.acts}>
        <button type="button" className={buttons.ghost} disabled={busy} onClick={onUndo}>
          {t("canvas.hq.undo")}
        </button>
        <button type="button" className={buttons.primary} disabled={busy} onClick={onKeep}>
          {t("canvas.hq.keep")}
        </button>
      </div>
    </section>
  );
}

/** The canvas is not what HQ looked at. Nothing is replaced before this is answered. */
export function HqMovedOn({
  dirty,
  fresh,
  onUse,
  onAsk,
  onBack,
}: {
  /** There are unsaved changes here; else another version was saved. */
  dirty: boolean;
  /** HQ drafted a new playbook. */
  fresh: boolean;
  onUse: () => void;
  onAsk: () => void;
  onBack: () => void;
}) {
  const t = useT();
  return (
    <PlaybookDialog
      tag={t("canvas.hq.tag")}
      title={fresh ? t("canvas.hq.movedFresh") : dirty ? t("canvas.hq.movedHere") : t("canvas.hq.movedSaved")}
      cancelLabel={t("canvas.save.back")}
      confirmLabel={t("canvas.hq.use")}
      extra={
        <button type="button" className={buttons.ghost} onClick={onAsk}>
          {t("canvas.hq.again")}
        </button>
      }
      onCancel={onBack}
      onConfirm={onUse}
    >
      <div data-testid="hq-moved-on">
        <p>{t("canvas.hq.useBody")}</p>
        <p>{t("canvas.hq.againBody")}</p>
      </div>
    </PlaybookDialog>
  );
}
