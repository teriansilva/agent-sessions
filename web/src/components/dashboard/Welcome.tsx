/** The greeting on home (#2850) and the dashboard (#1525): the operator by the display name they set
 *  in Settings → Profile, in both wording styles. Without one: "Welcome, Commander.", or in the
 *  neutral wording (#2551 W4) "Welcome back.". Until the config is read the name is not known, so
 *  the line keeps its height and says nothing, never another name first. */
import { useConfig } from "../../app/config";
import { useT } from "../../lib/i18n/useT";

export function Welcome({ className }: { className?: string }) {
  const t = useT();
  const cfg = useConfig();
  const name = cfg?.operator_name || null;
  return (
    <h1 className={className} data-testid="dashboard-welcome">
      {cfg === null
        ? "\u00a0"
        : name
          ? t("dashboard.welcome", { name })
          : t("dashboard.welcomeNoName")}
    </h1>
  );
}
