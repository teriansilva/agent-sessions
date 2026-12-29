/** A specialist's Versions tab (#2670): every saved version, newest first, and any two compared
 *  field by field. The versions come with the specialist's own read; nothing here writes. */
import { useMemo, useState } from "react";
import { engineName } from "../../app/engineRoster";
import { formatDateTime, formatNumber } from "../../lib/i18n/format";
import { useT } from "../../lib/i18n/useT";
import { FIELDS, changedFields, text, usersByVersion, type Field } from "../../lib/specialistVersions";
import type { SpecialistUsage, SpecialistVersion } from "../../types/specialists";
import { VersionCompare, VersionList, type CompareField } from "../library/VersionHistory";
import styles from "../library/versions.module.css";

export function SpecialistVersions({
  versions,
  current,
  usage,
  skillName,
}: {
  versions: SpecialistVersion[];
  current: number;
  usage: SpecialistUsage | null;
  skillName: (id: string) => string;
}) {
  const t = useT();
  const sorted = useMemo(() => [...versions].sort((a, b) => b.version - a.version), [versions]);
  // Until the operator picks, the newest version before the current one is compared with the
  // current one: derived on every render, so it is right once the versions have loaded.
  const [picked, setSelected] = useState<number | null>(null);
  const [pickedAgainst, setAgainst] = useState<number | null>(null);
  const selected = picked ?? sorted.find((v) => v.version !== current)?.version ?? current;
  const against = pickedAgainst ?? current;
  const users = usersByVersion(usage);
  const byN = useMemo(() => new Map(sorted.map((v) => [v.version, v])), [sorted]);

  const label: Record<Field, string> = {
    title: t("specialists.versions.f.title"),
    summary: t("specialists.versions.f.summary"),
    engine: t("specialists.versions.f.engine"),
    model: t("specialists.versions.f.model"),
    effort: t("specialists.versions.f.effort"),
    skills: t("specialists.versions.f.skills"),
    capacity: t("specialists.versions.f.capacity"),
  };
  const vn = (n: number) => t("specialists.versions.vn", { n: String(n) });

  const rows = sorted.map((v, i) => {
    const prev = sorted[i + 1];
    const changed = prev ? changedFields(prev, v) : [];
    const meta = [
      formatDateTime(v.created_at * 1000),
      t("specialists.versions.skills", { count: v.skills.length, n: formatNumber(v.skills.length) }),
      t("specialists.versions.atOnce", { n: formatNumber(v.capacity) }),
      prev
        ? changed.length
          ? t("specialists.versions.changed", { fields: changed.map((f) => label[f]).join(", ") })
          : t("specialists.versions.noChange")
        : t("specialists.versions.first"),
    ].join(" · ");
    return {
      n: v.version,
      title: [engineName(v.engine), v.model, v.effort].filter(Boolean).join(" · "),
      meta,
      current: v.version === current,
      users: users ? (users.get(v.version) ?? 0) : null,
    };
  });

  const left = selected !== null ? byN.get(selected) : undefined;
  const right = byN.get(against);
  const fields: CompareField[] =
    left && right
      ? FIELDS.map((f) => ({
          key: f,
          label: label[f],
          a: text(left, f, skillName),
          b: text(right, f, skillName),
        }))
      : [];

  if (sorted.length === 0) return <p className={styles.empty}>{t("specialists.versions.none")}</p>;
  return (
    <div className={styles.grid} data-testid="specialist-versions">
      <div>
        <h2 className={styles.h2}>{t("specialists.versions.title")}</h2>
        <p className={styles.sub}>{t("specialists.versions.intro")}</p>
        <VersionList rows={rows} selected={selected} onSelect={setSelected} />
      </div>
      <div>
        <div className={styles.bar}>
          <h2 className={styles.h2}>
            {t("specialists.versions.compared", { left: left ? vn(left.version) : "—", right: String(against) })}
          </h2>
          <label className={styles.pick}>
            {t("specialists.versions.compareWith")}
            <select
              value={against}
              onChange={(e) => setAgainst(Number(e.target.value))}
              data-testid="version-compare-with"
            >
              {sorted.map((v) => (
                <option key={v.version} value={v.version}>
                  {v.version === current
                    ? t("specialists.versions.optionCurrent", { n: String(v.version) })
                    : vn(v.version)}
                </option>
              ))}
            </select>
          </label>
        </div>
        {left && right && (
          <VersionCompare
            left={vn(left.version)}
            right={vn(right.version)}
            rightLabel={
              right.version === current
                ? t("specialists.versions.rightCurrent", { n: String(right.version) })
                : vn(right.version)
            }
            fields={fields}
          />
        )}
      </div>
    </div>
  );
}
