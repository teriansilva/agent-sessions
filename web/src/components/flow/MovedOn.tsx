/** An open agent window or sheet stays on its session. When the step went on in a newer round, this
 *  says so and offers that one (#3004). */
import { useT } from "../../lib/i18n/useT";
import automations from "../automations/automations.module.css";
import type { OpenAgent } from "./FlowFacts";
import type { FlowAgent } from "./flowProjection";
import styles from "./flow.module.css";

export function MovedOn({ title, newest, onOpenAgent }: { title: string; newest: FlowAgent; onOpenAgent: OpenAgent }) {
  const t = useT();
  const n = String(newest.round);
  return (
    <div className={`${automations.notice} ${styles.moved}`} role="status" data-testid="flow-moved">
      <span>{t("flow.agent.moved", { title, n })}</span>
      <button type="button" className={automations.ghost} onClick={(e) => onOpenAgent(newest, e.currentTarget)}>
        {t("flow.agent.openNewer", { n })}
      </button>
    </div>
  );
}
