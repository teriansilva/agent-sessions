/** HQ's standing rules on Library → Memory (#2729): the Commander's own words HQ follows and
 *  sends, word for word, with each turn it sends to an API session it starts or messages.
 *
 *  Listed in the order a session reads them (the server's `rules.sent`), then the rules the size
 *  budget left out. Says when it is full, when rules are not sent and why, and when they can't be
 *  read. Add rule saves a new rule as the operator; Edit and Forget are the page's own note editor
 *  and delete. Nothing here grants anything: a rule is guidance. */
import { useId, useState } from "react";
import { Link } from "react-router-dom";

import { ApiError } from "../../lib/api";
import { relTime } from "../../lib/format";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { ASK_CID_RE, hqConversationPath } from "../../lib/routes";
import type { MemoryNote, MemoryRules } from "../../types/memory";
import buttons from "../ui/actionButton.module.css";
import styles from "./standingRules.module.css";

const TITLE_MAX = 80;

function source(t: (id: string) => string, n: MemoryNote): string {
  const kind = n.source?.kind;
  if (kind === "learned") return t("memory.rules.source.learned");
  if (kind === "explicit") return t("memory.rules.source.explicit");
  if (kind === "capture") return t("memory.rules.source.capture");
  return t("memory.rules.source.you");
}

export function StandingRules({
  rules,
  notes,
  busy,
  onAdd,
  onEdit,
  onForget,
}: {
  rules: MemoryRules;
  notes: readonly MemoryNote[];
  busy: boolean;
  /** Saves a new rule; rejects with the server's reason, which the form shows. */
  onAdd: (title: string, body: string) => Promise<void>;
  onEdit: (note: MemoryNote) => void;
  onForget: (note: MemoryNote, from: HTMLElement) => void;
}) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [why, setWhy] = useState<Said>("");
  const [saving, setSaving] = useState(false);
  const formId = useId();
  const all = notes.filter((n) => n.type === "rule");
  const at = (slug: string) => {
    const i = rules.sent.indexOf(slug);
    return i < 0 ? rules.sent.length + 1 + rules.left_out.indexOf(slug) : i;
  };
  const ordered = [...all].sort((a, b) => at(a.slug) - at(b.slug));
  const count = all.length + rules.withheld;
  const full = count >= rules.max;
  const notSent = rules.left_out.length + rules.withheld;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setWhy("");
    try {
      await onAdd(title.trim(), body.trim());
      setAdding(false);
      setTitle("");
      setBody("");
    } catch (e) {
      setWhy(e instanceof ApiError || e instanceof Error ? e.message : keep("memory.rules.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className={styles.rules} aria-labelledby={`${formId}-h`} data-testid="memory-rules">
      <div className={styles.head}>
        <h3 id={`${formId}-h`} className={styles.eyebrow}>
          {t("memory.rules.title")}
        </h3>
        <span className={styles.count} data-testid="memory-rules-count">
          {t("memory.rules.count", { n: String(count), max: String(rules.max) })}
        </span>
      </div>
      <p className={styles.lede}>{t("memory.rules.lede")}</p>
      {rules.unreadable ? (
        <div className={styles.warn} role="note" data-testid="memory-rules-unreadable">
          <b>{t("memory.rules.unreadableTitle")}</b>
          <span>{t("memory.rules.unreadableBody")}</span>
        </div>
      ) : null}
      {notSent > 0 ? (
        <div className={styles.warn} role="note" data-testid="memory-rules-not-sent">
          <b>{t("memory.rules.notSent", { n: String(notSent) })}</b>
          {rules.withheld ? (
            <span>{t("memory.rules.withheld", { n: String(rules.withheld) })}</span>
          ) : null}
          {rules.left_out.length ? (
            <span>{t("memory.rules.leftOut", { n: String(rules.left_out.length) })}</span>
          ) : null}
        </div>
      ) : null}
      {full ? (
        <div className={styles.warn} role="note" data-testid="memory-rules-full">
          <b>{t("memory.rules.full")}</b>
          <span>{t("memory.rules.fullBody", { max: String(rules.max) })}</span>
        </div>
      ) : null}
      {ordered.length > 0 ? (
        <ol className={styles.list}>
          {ordered.map((n) => {
            const sentAt = rules.sent.indexOf(n.slug);
            const cid = n.source?.source.split("/")[0] ?? "";
            return (
              <li key={n.slug} className={styles.rule} data-testid="memory-rule" data-sent={sentAt >= 0}>
                <span className={styles.no} aria-hidden="true">
                  {sentAt >= 0 ? sentAt + 1 : "–"}
                </span>
                <div className={styles.text}>
                  <span className={styles.name}>{n.name}</span>
                  <span className={styles.body}>{n.body}</span>
                  <span className={styles.meta}>
                    {sentAt < 0 ? <b className={styles.notSent}>{t("memory.rules.ruleNotSent")}</b> : null}
                    {source(t, n)} · {relTime(n.updated)}
                    {ASK_CID_RE.test(cid) ? (
                      <>
                        {" · "}
                        <Link className={styles.link} to={hqConversationPath(cid)}>
                          {t("memory.rules.openConversation")}
                        </Link>
                      </>
                    ) : null}
                  </span>
                </div>
                <div className={styles.buttons}>
                  <button type="button" className={buttons.ghost} disabled={busy} onClick={() => onEdit(n)} aria-label={t("memory.rules.editLabel", { name: n.name })}>
                    {t("memory.rules.edit")}
                  </button>
                  <button
                    type="button"
                    className={`${buttons.ghost} ${styles.danger}`}
                    disabled={busy}
                    onClick={(e) => onForget(n, e.currentTarget)}
                    aria-label={t("memory.rules.forgetLabel", { name: n.name })}
                  >
                    {t("memory.rules.forget")}
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      ) : rules.unreadable ? null : (
        <div className={styles.empty} data-testid="memory-rules-empty">
          <b>{t("memory.rules.emptyTitle")}</b>
          <span>{t("memory.rules.emptyBody")}</span>
        </div>
      )}
      {adding ? (
        <form
          className={styles.form}
          aria-label={t("memory.rules.newLabel")}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className={styles.field}>
            <span>{t("memory.rules.name")}</span>
            <input value={title} maxLength={TITLE_MAX} disabled={saving} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className={styles.field}>
            <span>{t("memory.rules.body")}</span>
            <textarea rows={4} value={body} maxLength={rules.chars} disabled={saving} onChange={(e) => setBody(e.target.value)} />
          </label>
          <p className={styles.hint}>
            {t("memory.rules.hint", { n: String(body.length), chars: String(rules.chars), max: String(rules.max) })}
          </p>
          {why ? (
            <p className={styles.why} role="alert" data-testid="memory-rules-why">
              {said(t, why)}
            </p>
          ) : null}
          <div className={styles.actions}>
            <button type="submit" className={buttons.primary} disabled={saving || busy || !title.trim() || !body.trim()}>
              {saving ? t("memory.saving") : t("memory.rules.save")}
            </button>
            <button
              type="button"
              className={buttons.ghost}
              disabled={saving}
              onClick={() => {
                setAdding(false);
                setWhy("");
              }}
            >
              {t("memory.cancel")}
            </button>
          </div>
        </form>
      ) : (
        <div className={styles.foot}>
          <span className={styles.hint}>
            {t("memory.rules.yourWords")}
          </span>
          <button
            type="button"
            className={buttons.primary}
            disabled={busy || full || rules.unreadable}
            onClick={() => setAdding(true)}
            data-testid="memory-rules-add"
          >
            {t("memory.rules.add")}
          </button>
        </div>
      )}
    </section>
  );
}
