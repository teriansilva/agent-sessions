/** The greeting on home (#2850) and the dashboard (#1525): the operator by the display name they set
 *  in Settings → Profile, in both wording styles. Without one: "Welcome, Commander.", or in the
 *  neutral wording (#2551 W4) "Welcome back.". */
import { useConfig } from "../../app/config";
import { useT } from "../../lib/i18n/useT";

export function Welcome({ className }: { className?: string }) {
  const t = useT();
  const name = useConfig()?.operator_name || null;
  return (
    <h1 className={className} data-testid="dashboard-welcome">
      {name ? t("dashboard.welcome", { name }) : t("dashboard.welcomeNoName")}
    </h1>
  );
}
