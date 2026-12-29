/** One specialist in the pool (#1693) on the shared Library card (#2144): its job, what it runs on
 *  and its grade, how many instances run against its capacity, and its skills. A tap anywhere
 *  opens it (today's editor). A held slot keeps its line and its own Release, which acts without
 *  opening the card. */
import { useState } from "react";
import { engineColor, engineName } from "../../app/engineRoster";
import { api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { specialistPath } from "../../lib/routes";
import type { Specialist } from "../../types/specialists";
import { ImportedMark } from "../share/ShareDialogs";
import { SharedMark } from "../librarySharing/SharedMark";
import { CardExport, Count, Dot, LibraryCard } from "../library/LibraryCard";
import { protect, rich } from "../../lib/i18n/rich";
import lib from "../library/library.module.css";
import { GRADE_LABEL } from "./grades";
import { hasScope, scopeSummary } from "./scope";
import buttons from "../ui/actionButton.module.css";

export function SpecialistCard({
  specialist,
  onChanged,
  imported = false,
  sharedBy,
}: {
  specialist: Specialist;
  /** Created by an import from a file (#1714 P2): the Library's provenance mark. */
  imported?: boolean;
  /** A copy a paired instance keeps in sync here (#2128 P4): the peer's name. */
  sharedBy?: string;
  /** After a held slot is released, so the pool reloads. */
  onChanged?: () => void;
}) {
  const t = useT();
  const [releasing, setReleasing] = useState<string | null>(null);
  const [error, setError] = useState<Said>("");
  const releaseSlot = async (rid: string, rev: number) => {
    setReleasing(rid);
    setError("");
    try {
      await api.releaseSpecialistSlot(rid, rev);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : keep("specialists.card.releaseFailed"));
    } finally {
      setReleasing(null);
    }
  };
  const v = specialist.current;
  const problems = specialist.skills_missing.length + specialist.skills_outdated.length;
  // Every version's instances count against the current capacity; lowering it stops nothing.
  const over = specialist.live > v.capacity;
  return (
    <LibraryCard
      testId={`specialist-card-${specialist.id}`}
      to={specialistPath(specialist.id)}
      title={v.title}
      kind={t("specialists.kind")}
      version={String(v.version)}
      badges={
        specialist.archived || hasScope(v.scope) ? (
          <>
            {specialist.archived && <span className={lib.grade}>{t("specialists.card.archived")}</span>}
            {/* #2715: its launches get only the servers and built-in tools its scope names. */}
            {hasScope(v.scope) && (
              <span
                className={lib.grade}
                title={scopeSummary(v.scope)}
                data-testid="specialist-scoped"
              >
                {t("specialists.card.scoped")}
              </span>
            )}
          </>
        ) : undefined
      }
      source={sharedBy !== undefined ? "shared" : imported ? "imported" : "local"}
      summary={v.summary || t("specialists.card.noSummary")}
      meta={[
        <span
          key="runs"
          className={lib.runs}
          style={{ borderLeftColor: engineColor(v.engine) }}
        >
          {engineName(v.engine)} <Dot /> <code>{v.model}</code>
          {v.effort ? (
            <>
              <Dot /> {t("specialists.card.effort")} <code>{v.effort}</code>
            </>
          ) : null}
          <Dot />
          <span
            className={`${lib.grade} ${specialist.grade ? "" : lib.ungraded}`.trim()}
            data-testid="specialist-grade"
          >
            {specialist.grade ? GRADE_LABEL[specialist.grade] : t("specialists.ungraded")}
          </span>
        </span>,
        <>
          <span data-testid="specialist-capacity" className={over ? lib.over : undefined}>
            {rich(t("specialists.card.running", protect({ live: String(specialist.live), capacity: String(v.capacity) })), [
              (x) => <b>{x}</b>,
            ])}
            {over && t("specialists.card.overCapacity")}
          </span>
          <Dot />
          <Count n={v.skills.length} one={t("specialists.card.skillOne")} many={t("specialists.card.skillMany")} />
          {problems > 0 && (
            <>
              <Dot />
              <span className={lib.over} data-testid="specialist-skill-problems">
                {specialist.skills_missing.length > 0 &&
                  t("specialists.card.skillsMissing", { skills: specialist.skills_missing.join(", ") })}
                {specialist.skills_missing.length > 0 && specialist.skills_outdated.length > 0 && " · "}
                {specialist.skills_outdated.length > 0 &&
                  t("specialists.card.skillsOutdated", { skills: specialist.skills_outdated.join(", ") })}
              </span>
            </>
          )}
        </>,
      ]}
      provenance={
        sharedBy !== undefined ? (
          <SharedMark peer={sharedBy} />
        ) : imported ? (
          <ImportedMark />
        ) : (
          t("specialists.card.unsigned")
        )
      }
      actions={<CardExport kind="specialist" id={specialist.id} title={v.title} />}
    >
      {(specialist.held ?? []).map((h) => (
        <div key={h.reservation_id} className={lib.held} data-testid="specialist-held">
          <span>{t("specialists.card.held", { reason: h.reason })}</span>
          <button
            type="button"
            className={buttons.ghost}
            disabled={releasing !== null}
            onClick={() => void releaseSlot(h.reservation_id, h.rev)}
          >
            {t("specialists.card.release")}
          </button>
        </div>
      ))}
      {error && (
        <p role="alert" className={lib.error}>
          {said(t, error)}
        </p>
      )}
    </LibraryCard>
  );
}
