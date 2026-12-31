/** Step 1 — When (#2221 P2b): on a schedule (or once), only when you press Run now, or when a
 *  webhook PICKED from Library → Webhooks delivers ("+ New webhook…" hands the draft to the create
 *  flow and comes back with it picked). */
import { useBrand } from "../../../app/brand";
import { useT } from "../../../lib/i18n/useT";
import { SharedWebhookPanel } from "../../webhooks/WebhookBits";
import { WebhookPicker } from "../../webhooks/WebhookPicker";
import {
  WEEKDAYS,
  formTrigger,
  triggerWords,
  withTrigger,
  type EditorForm,
  limitWarnings,
} from "../../../lib/automations";
import type { Automation, AutomationList, Weekday } from "../../../types/automations";
import type { Webhook } from "../../../types/webhooks";
import styles from "../automations.module.css";
import { Cards, StepIssues, TzField, type StepProps } from "./bits";

type T = (id: string, values?: Record<string, unknown>) => string;

function dayLabel(d: Weekday, t: T): string {
  switch (d) {
    case "mon":
      return t("automationWizard.when.day.mon");
    case "tue":
      return t("automationWizard.when.day.tue");
    case "wed":
      return t("automationWizard.when.day.wed");
    case "thu":
      return t("automationWizard.when.day.thu");
    case "fri":
      return t("automationWizard.when.day.fri");
    case "sat":
      return t("automationWizard.when.day.sat");
    case "sun":
      return t("automationWizard.when.day.sun");
  }
}

type When = "schedule" | "webhook" | "manual";

export function StepWhen({
  form,
  set,
  update,
  f,
  list,
  zones,
  webhooks,
  nowS,
  saved,
  onNewWebhook,
  inPanel = false,
}: StepProps & {
  /** Beside the canvas (#3033) there are no numbered steps to skip. */
  inPanel?: boolean;
  list: AutomationList;
  zones: string[] | null;
  webhooks: { list: Webhook[] | null; error: string };
  nowS: number;
  saved: Automation | null;
  onNewWebhook: () => void;
}) {
  const t = useT();
  const brand = useBrand();
  const when: When = form.triggerKind === "once" ? "schedule" : form.triggerKind;
  const draftTrigger = triggerWords(formTrigger(form));
  const picked = pickedWebhook(form.webhookId, webhooks.list, saved);
  const cadence =
    form.triggerKind === "once"
      ? "once"
      : form.cadenceKind === "interval"
        ? `interval-${form.unit}`
        : form.cadenceKind;
  return (
    <>
      <Cards<When>
        label={t("automationWizard.when.label")}
        value={when}
        onChange={(v) => update((x) => withTrigger(x, v))}
        testId="trigger-kind"
        options={[
          {
            value: "schedule",
            title: t("automationWizard.when.schedule"),
            sub: t("automationWizard.when.scheduleSub"),
          },
          {
            value: "webhook",
            title: t("automationWizard.when.webhook"),
            sub: t("automationWizard.when.webhookSub", { product: brand.name }),
          },
          { value: "manual", title: t("automationWizard.when.manual"), sub: t("automationWizard.when.manualSub") },
        ]}
      />

      {when === "schedule" && (
        <div className={styles.fields}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("repeats")}>
              {t("automationWizard.when.repeats")}
            </label>
            <select
              id={f("repeats")}
              className={styles.control}
              value={cadence}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "once") return update((x) => withTrigger(x, "once"));
                update((x) => {
                  const s = withTrigger(x, "schedule");
                  if (!v.startsWith("interval-"))
                    return { ...s, cadenceKind: v as EditorForm["cadenceKind"] };
                  const hours = v === "interval-hours";
                  return {
                    ...s,
                    cadenceKind: "interval",
                    unit: hours ? "hours" : "minutes",
                    every: hours
                      ? Math.min(Math.max(1, s.every), 168)
                      : Math.max(list.limits.interval_min_minutes, s.every),
                  };
                });
              }}
              data-testid="cadence-kind"
            >
              <option value="once">{t("automationWizard.when.once")}</option>
              <option value="interval-minutes">{t("automationWizard.when.everyMinutes")}</option>
              <option value="interval-hours">{t("automationWizard.when.everyHours")}</option>
              <option value="daily">{t("automationWizard.when.daily")}</option>
              <option value="weekly">{t("automationWizard.when.weekly")}</option>
              <option value="monthly">{t("automationWizard.when.monthly")}</option>
            </select>
          </div>
          {form.triggerKind === "once" ? (
            <div className={styles.field}>
              <label className={styles.label} htmlFor={f("at")}>
                {t("automationWizard.when.at")}
              </label>
              <input
                id={f("at")}
                className={styles.control}
                type="datetime-local"
                value={form.onceAt}
                onChange={(e) => set("onceAt", e.target.value.slice(0, 16))}
                data-testid="once-at"
              />
            </div>
          ) : form.cadenceKind === "interval" ? (
            <div className={styles.field}>
              <label className={styles.label} htmlFor={f("every")}>
                {form.unit === "hours" ? t("automationWizard.when.everyUnitHours") : t("automationWizard.when.everyUnitMinutes")}
              </label>
              <input
                id={f("every")}
                className={styles.control}
                type="number"
                min={form.unit === "minutes" ? list.limits.interval_min_minutes : 1}
                max={form.unit === "minutes" ? 1440 : 168}
                value={form.every}
                onChange={(e) => set("every", Number(e.target.value))}
              />
            </div>
          ) : (
            <div className={styles.field}>
              <label className={styles.label} htmlFor={f("time")}>
                {t("automationWizard.when.at")}
              </label>
              <input
                id={f("time")}
                className={styles.control}
                type="time"
                value={form.time}
                onChange={(e) => set("time", e.target.value)}
                data-testid="cadence-time"
              />
            </div>
          )}
          <TzField id={f("tz")} zones={zones} value={form.tz} onChange={(v) => set("tz", v)} />
          {form.triggerKind === "schedule" && form.cadenceKind === "weekly" && (
            <div className={`${styles.field} ${styles.full}`}>
              <span className={styles.label} id={f("days")}>
                {t("automationWizard.when.on")}
              </span>
              <div className={styles.days} role="group" aria-labelledby={f("days")}>
                {WEEKDAYS.map((d) => (
                  <label key={d} className={styles.dayToggle}>
                    <input
                      type="checkbox"
                      checked={form.days.includes(d)}
                      onChange={(e) =>
                        set("days", e.target.checked ? [...form.days, d] : form.days.filter((x) => x !== d))
                      }
                    />
                    {dayLabel(d, t)}
                  </label>
                ))}
              </div>
            </div>
          )}
          {form.triggerKind === "schedule" && form.cadenceKind === "monthly" && (
            <div className={styles.field}>
              <label className={styles.label} htmlFor={f("day")}>
                {t("automationWizard.when.dayOfMonth")}
              </label>
              <input
                id={f("day")}
                className={styles.control}
                type="number"
                min={1}
                max={31}
                value={form.day}
                onChange={(e) => set("day", Number(e.target.value))}
              />
            </div>
          )}
        </div>
      )}

      {when === "webhook" && (
        <WebhookPicker
          id={f("webhook")}
          value={form.webhookId}
          list={webhooks.list}
          error={webhooks.error}
          nowS={nowS}
          onPick={(v) => set("webhookId", v)}
          onNew={onNewWebhook}
        />
      )}

      <StepIssues problems={[]} warnings={limitWarnings(form, list.limits.warn).when} />
      <p className={styles.callout} data-testid="trigger-callout">
        {when === "webhook"
          ? t("automationWizard.when.calloutWebhook")
          : when === "manual"
            ? t("automationWizard.when.calloutManual")
            : t("automationWizard.when.calloutSchedule", {
                detail: draftTrigger.detail,
                product: brand.name,
              })}
      </p>
      {!inPanel && when !== "webhook" && (
        <p className={styles.hint} data-testid="events-skipped-note">
          {when === "manual" ? t("automationWizard.when.skippedManual") : t("automationWizard.when.skippedSchedule")}
        </p>
      )}

      {when === "webhook" &&
        (picked ? (
          <SharedWebhookPanel {...picked} nowS={nowS} />
        ) : (
          <p className={styles.hint} data-testid="webhook-pick-hint">
            {t("automationWizard.when.pickHint")}
          </p>
        ))}
    </>
  );
}

/** The picked webhook's facts for its panel: from the list, else from the saved row (the
 *  automation's own read carries the picked webhook's public view). `null` while none is picked. */
function pickedWebhook(
  webhookId: string,
  list: Webhook[] | null,
  saved: Automation | null,
): Omit<Parameters<typeof SharedWebhookPanel>[0], "nowS"> | null {
  if (!webhookId) return null;
  const w = list?.find((x) => x.id === webhookId);
  const fromRow = saved?.webhook?.webhook_id === webhookId ? saved.webhook : null;
  const src = w ?? fromRow;
  if (!src) return null;
  return {
    id: webhookId,
    name: src.name ?? webhookId,
    path: src.path ?? `/hooks/w/${webhookId}`,
    lastDeliveryAt: src.last_delivery_at,
    lastEvent: src.last_event,
    lastNote: src.last_note,
    unsigned24h: src.unsigned_24h,
  };
}
