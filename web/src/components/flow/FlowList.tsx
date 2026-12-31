/** A flow as a list (#2981 P1a): everything the canvas shows, in order, without a picture. It is
 *  what a phone opens with. */
import { useT } from "../../lib/i18n/useT";
import { FlowFacts, KindWord, type OpenAgent } from "./FlowFacts";
import { ACTION, START, type FlowNode, type FlowPicture } from "./flowProjection";
import buttons from "../ui/actionButton.module.css";
import styles from "./flow.module.css";

export function FlowList({
  picture,
  onOpenAgent,
  onEdit,
}: {
  picture: FlowPicture;
  onOpenAgent: OpenAgent;
  /** Opens a part's fields; its own links would leave the draft. */
  onEdit?: (id: string) => void;
}) {
  const t = useT();
  const byId = new Map(picture.nodes.map((n) => [n.id, n]));
  const row = (n: FlowNode) => {
    const after = picture.edges.filter((e) => e.kind === "order" && e.to === n.id).map((e) => byId.get(e.from)!.title);
    const back = picture.edges.filter((e) => e.kind === "rework" && e.from === n.id);
    return (
      <li key={n.id} className={styles.row} data-testid="flow-row" data-node={n.id} data-working={n.working || undefined} tabIndex={-1}>
        <KindWord kind={n.kind} />
        <h3 className={styles.rowTitle}>{n.title}</h3>
        {after.length > 0 && <p className={styles.after}>{t("flow.after", { names: after.join(", ") })}</p>}
        <FlowFacts node={onEdit ? { ...n, links: [] } : n} onOpenAgent={onOpenAgent} />
        {onEdit && (n.id === START || n.id === ACTION) && (
          <button type="button" className={buttons.ghost} onClick={() => onEdit(n.id)}>
            {t("canvas.start.change")}
          </button>
        )}
        {back.map((e) => (
          <p key={e.id} className={styles.after}>
            {t("flow.backTo", { name: byId.get(e.to)!.title, rule: e.label })}
          </p>
        ))}
      </li>
    );
  };
  return (
    <div className={styles.list} data-testid="flow-list">
      <ol className={styles.rows}>{picture.nodes.filter((n) => !n.group).map(row)}</ol>
      {picture.groups.map((g) => (
        <section key={g.id} aria-label={g.title}>
          <h2 className={styles.groupTitle}>{g.title}</h2>
          <ol className={styles.rows}>{g.members.map((id) => row(byId.get(id)!))}</ol>
        </section>
      ))}
    </div>
  );
}
