/** "Let HQ answer menus on its own", per mission (#1060 Phase 4).
 *
 *  The operator's opt-in to the one autonomous `choose`: when a session this mission holds stops at
 *  the engine's own option menu, HQ may pick an option itself. What it may NOT do is
 *  said beside the switch, because that is what the operator is agreeing to: never a permission
 *  prompt, only a menu read off the screen, only at 0.90 confidence or above, only at the yolo tier.
 *
 *  Turning it ON needs the tier the grant depends on; turning it OFF never does — withdrawing a
 *  grant must never be the control that is disabled. The server is the authority either way. */
import { useState } from "react";

import { useConfig } from "../../app/config";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { Mission } from "../../types/api";

import styles from "./mission.module.css";

export function MissionAutoChoose({
  mission,
  onChanged,
}: {
  mission: Mission;
  onChanged: () => void;
}) {
  const t = useT();
  const automationConfig = useConfig();
  const orch = automationConfig?.automation?.version === 1
    ? automationConfig.automation.mission
    : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const server = mission.auto_choose === true;
  /** What the operator asked for, shown while it saves and ENDED BY THE FIRST FRESH SNAPSHOT AFTER
   *  THE SAVE SUCCEEDED (#1185 reviews 5374 and 5375, finding 4). Ending it on a change of the
   *  boolean was not enough: if another tab flips the value back before this tab's refetch lands,
   *  the refetch shows no change and the override would survive it. A new `mission` object after a
   *  successful save is the authoritative answer, whatever it says. Dropped on a refusal too, and
   *  keyed by mission at the mount, so it never carries to another mission. */
  const [pending, setPending] = useState<{
    value: boolean;
    saved: boolean;
  } | null>(null);
  const [seen, setSeen] = useState(mission);
  if (seen !== mission) {
    // React's "adjust state when a prop changes" pattern: during render, not in an effect.
    setSeen(mission);
    if (pending?.saved) setPending(null);
  }
  const on = pending ? pending.value : server;
  const yolo = !!orch?.enabled && orch.autonomy === "yolo";
  const canTurnOn = yolo;

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    setPending({ value: next, saved: false });
    try {
      await api.setMissionAutoChoose(mission.id, next);
      // From here the next snapshot of the mission is the truth, and ends the override.
      setPending({ value: next, saved: true });
      onChanged();
    } catch (e) {
      setPending(null);
      setError(
        e instanceof ApiError && e.message
          ? e.message
          : keep("missions.autoChoose.failed"),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.autoChoose} data-testid="mission-auto-choose">
      <label className={styles.autoChooseRow}>
        <input
          type="checkbox"
          checked={on}
          disabled={busy || (!on && !canTurnOn)}
          onChange={(e) => void toggle(e.target.checked)}
          data-testid="mission-auto-choose-toggle"
        />
        <span>{t("missions.autoChoose.label")}</span>
      </label>
      <p className={styles.autoChooseHint}>
        {t("missions.autoChoose.hint")}
      </p>
      {!yolo ? (
        <p
          className={styles.autoChooseHint}
          data-testid="mission-auto-choose-why"
        >
          {on
            ? t("missions.autoChoose.paused")
            : t("missions.autoChoose.needsYolo")}
        </p>
      ) : null}
      {error ? (
        <p
          className={styles.objStale}
          role="alert"
          data-testid="mission-auto-choose-error"
        >
          {said(t, error)}
        </p>
      ) : null}
    </div>
  );
}
