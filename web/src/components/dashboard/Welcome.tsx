/** The dashboard's headline (#1525): "Welcome, Commander." In the neutral wording (#2551 W4) it
 *  greets the operator by their display name, or says "Welcome back." without one. */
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
