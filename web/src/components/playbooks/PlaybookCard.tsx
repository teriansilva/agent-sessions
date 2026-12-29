import { Link } from "react-router-dom";
import { Plus } from "lucide-react";
import {
  engineColor,
  engineName,
  offeredModels,
  useEngineRoster,
} from "../../app/engineRoster";
import { PLAYBOOK_NEW_PATH, playbookPath } from "../../lib/routes";
import type { PlaybookCardData, PlaybookStep } from "../../types/playbooks";
import {
  CardExport,
  Count,
  DefaultMark,
  Dot,
  LibraryCard,
  type LibrarySource,
} from "../library/LibraryCard";
import lib from "../library/library.module.css";
import { bindingRole } from "../../types/playbooks";
import { playbookProvenance } from "./playbookSource";
import buttons from "../ui/actionButton.module.css";
import { useT } from "../../lib/i18n/useT";
import styles from "./playbooks.module.css";

export function PlaybookActor({ step }: { step: PlaybookStep }) {
  const t = useT();
  const roster = useEngineRoster();
  const actor = step.actor;
  if (actor.kind !== "agent")
    return (
      <span className={styles.badge}>
        {actor.kind === "external"
          ? actor.label || t("playbooks.actor.external")
          : actor.kind === "none"
            ? t("playbooks.actor.none")
            : t("playbooks.actor.operator")}
      </span>
    );
  const role = bindingRole(step);
  if (role) {
    // Format 5 (#1654): a role, filled per mission from the pool. Never an engine or model.
    const grade =
      {
        fast: t("playbooks.actor.gradeFast"),
        strong: t("playbooks.actor.gradeStrong"),
        frontier: t("playbooks.actor.gradeFrontier"),
      }[role.min_grade ?? ""] ?? t("playbooks.actor.anyGrade");
    return (
      <span className={styles.role}>
        <span className={styles.roleGrade}>{grade}</span>
        {role.skills.length ? (
          role.skills.map((s) => <code key={s}>{s}</code>)
        ) : (
          <span>{t("playbooks.actor.noSkills")}</span>
        )}
      </span>
    );
  }
  const id = actor.engine ?? "";
  const engine = roster.engines.find((entry) => entry.id === id);
  const reason =
    roster.status !== "ready"
      ? t("playbooks.actor.rosterUnavailable")
      : !engine || !engine.present
        ? t("playbooks.actor.agentAbsent")
        : engine.status === "retiring"
          ? t("playbooks.actor.agentRetiring")
          : actor.model &&
              actor.model !== "default" &&
              !offeredModels(id).some(
                (m) => m.id === actor.model || m.aliases.includes(actor.model!),
              )
            ? t("playbooks.actor.modelUnavailable")
            : "";
  return (
    <span className={styles.actor} style={{ borderLeftColor: engineColor(id) }}>
      {id ? engineName(id) : t("playbooks.actor.noEngine")}{" "}
      <code>{actor.model || "default"}</code>
      {reason && <span className={styles.warn}>{reason}</span>}
    </span>
  );
}

/** The one primary both Playbooks tabs' head carries (#2144 board 1). */
export function NewPlaybookLink() {
  const t = useT();
  return (
    <Link className={buttons.primary} to={PLAYBOOK_NEW_PATH}>
      <Plus size={16} aria-hidden />
      {t("playbooks.card.new")}
    </Link>
  );
}

/** One playbook on the Library grid (#2144): the shared card with the playbook's meta row. A tap
 *  anywhere opens it; Export is offered on local copies only (bundled and catalog playbooks are
 *  not in the share catalog). The New project wizard's radio cards are a different component. */
export function PlaybookCard({
  card,
  source,
  sharedBy,
}: {
  card: PlaybookCardData;
  source: LibrarySource;
  /** The peer that keeps this copy in sync here (#2128), for a `shared` card. */
  sharedBy?: string;
}) {
  const t = useT();
  const flows = card.flows ?? [];
  const steps = flows.reduce((n, f) => n + f.steps.length, 0);
  const files = card.ships ? card.ships.materials + card.ships.runbooks + card.ships.templates : null;
  const title = card.name || card.id;
  return (
    <LibraryCard
      testId={`playbook-card-${card.id}`}
      to={card.ok ? playbookPath(card.id) : undefined}
      title={title}
      kind={t("playbooks.card.kind")}
      version={card.version}
      badges={card.default ? <DefaultMark /> : undefined}
      source={source}
      invalid={!card.ok}
      summary={card.ok ? card.summary || t("playbooks.card.noSummary") : undefined}
      meta={
        card.ok ? (
          <>
            <Count n={flows.length} one={t("playbooks.card.flowOne")} many={t("playbooks.card.flowMany")} />
            <Dot />
            <Count n={steps} one={t("playbooks.card.stepOne")} many={t("playbooks.card.stepMany")} />
            {files !== null && (
              <>
                <Dot />
                <Count n={files} one={t("playbooks.card.fileOne")} many={t("playbooks.card.fileMany")} />
              </>
            )}
          </>
        ) : undefined
      }
      provenance={playbookProvenance(card, source, sharedBy)}
      actions={
        card.ok && card.source === "local" ? (
          <CardExport kind="playbook" id={card.id} title={title} />
        ) : undefined
      }
    >
      {!card.ok && (
        <div role="note" className={lib.note}>
          <strong>{t("playbooks.card.unloadable")}</strong> {card.error} {t("playbooks.card.othersAvailable")}
        </div>
      )}
    </LibraryCard>
  );
}
