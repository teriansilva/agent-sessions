import { engineInfo, engineLabel } from "../app/engineRoster";
import { t } from "./i18n/runtime";

/** The one sentence every picker shows when the operator's stored default agent is not the one in
 *  effect (#1128). It names both engines, because a default that silently became another engine is
 *  the failure this exists to prevent — and it says the choice is kept, because it is: the stored
 *  value is never rewritten, and the default comes back on its own when the agent does. */
export function unavailableDefaultNotice(
  stored: string,
  fallback: string | null,
  action: "new" | "handoff" = "new",
): string {
  const present = Boolean(engineInfo(stored)?.present);
  const values = { stored: engineLabel(stored), fallback: fallback ? engineLabel(fallback) : "" };
  const ids =
    action === "handoff"
      ? present
        ? ["defaultAgent.handoff.unavailable.fallback", "defaultAgent.handoff.unavailable.none"]
        : ["defaultAgent.handoff.missing.fallback", "defaultAgent.handoff.missing.none"]
      : present
        ? ["defaultAgent.new.unavailable.fallback", "defaultAgent.new.unavailable.none"]
        : ["defaultAgent.new.missing.fallback", "defaultAgent.new.missing.none"];
  return t(fallback ? ids[0] : ids[1], values);
}
