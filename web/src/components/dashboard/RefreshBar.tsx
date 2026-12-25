import { useT } from "../../lib/i18n/useT";
import d from "./Dashboard.module.css";

/** The dashboard's refresh bar (#1223): a 2px chrome-hue (`--hud`) block sweeping a hairline track along the
 *  top edge while retained data is being re-read behind it. Ask's working bar (#1171), without its
 *  step line — there is one question per source here, not one pipeline.
 *
 *  Always in the layout, 2px tall, so starting and stopping never shifts the page; idle it is
 *  transparent and hidden from assistive tech. Only `transform` moves (design §5), and under
 *  reduced motion the block stands still at half opacity. */
export function RefreshBar({ active }: { active: boolean }) {
  const t = useT();
  return (
    <div
      className={`${d.refreshBar} ${active ? d.refreshBarOn : ""}`}
      data-testid="dashboard-refresh-bar"
      data-active={active ? "true" : "false"}
      {...(active
        ? { role: "progressbar", "aria-label": t("dashboard.refreshBar.aria") }
        : { "aria-hidden": true })}
    >
      {active ? <span className={d.refreshBlock} /> : null}
    </div>
  );
}
