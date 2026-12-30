/** What one node of a flow says (#2981 P1a), the same in the list and beside the canvas. */
import { Link } from "react-router-dom";

import { useT } from "../../lib/i18n/useT";
import { Led } from "../hud/Meters";
import buttons from "../ui/actionButton.module.css";
import type { FlowAgent, FlowKind, FlowNode } from "./flowProjection";
import styles from "./flow.module.css";

export function KindWord({ kind }: { kind: FlowKind }) {
  const t = useT();
  const word = {
    start: t("flow.kind.start"),
    action: t("flow.kind.action"),
    mission: t("flow.kind.mission"),
    step: t("flow.kind.step"),
  }[kind];
  return <span className={styles.kind}>{word}</span>;
}

export function NodeState({ state }: { state: FlowNode["state"] }) {
  if (!state) return null;
  return (
    <span className={styles.state}>
      <Led tone={state.tone} />
      <span data-testid="flow-state">{state.word}</span>
    </span>
  );
}

export type OpenAgent = (agent: FlowAgent, opener: HTMLElement) => void;

export function FlowFacts({ node, onOpenAgent }: { node: FlowNode; onOpenAgent: OpenAgent }) {
  const t = useT();
  const { agent } = node;
  return (
    <>
      <NodeState state={node.state} />
      {node.detail && <p className={styles.detail}>{node.detail}</p>}
      {node.notes.map((n) => (
        <p key={n} className={styles.note}>
          {n}
        </p>
      ))}
      {agent && (
        <button
          type="button"
          className={buttons.primary}
          data-testid="flow-open-agent"
          onClick={(e) => onOpenAgent(agent, e.currentTarget)}
        >
          {agent.round > 1 ? t("flow.agent.openRound", { n: String(agent.round) }) : t("flow.agent.open")}
        </button>
      )}
      {node.links.length > 0 && (
        <div className={styles.links}>
          {node.links.map((l) => (
            <Link key={l.to} className={styles.linkTo} to={l.to}>
              {l.label}
            </Link>
          ))}
        </div>
      )}
    </>
  );
}
