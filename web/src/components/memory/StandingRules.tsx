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
import { ASK_CID_RE, hqConversationPath } from "../../lib/routes";
import type { MemoryNote, MemoryRules } from "../../types/memory";
import buttons from "../ui/actionButton.module.css";
import styles from "./standingRules.module.css";

const TITLE_MAX = 80;

function source(n: MemoryNote): string {
  const kind = n.source?.kind;
  if (kind === "learned") return "Learned from your correction";
  if (kind === "explicit") return "You asked HQ to remember";
  if (kind === "capture") return "Automatic capture";
  return "Added by you";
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
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [why, setWhy] = useState("");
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
      setWhy(e instanceof ApiError || e instanceof Error ? e.message : "The rule was not saved. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className={styles.rules} aria-labelledby={`${formId}-h`} data-testid="memory-rules">
      <div className={styles.head}>
        <h3 id={`${formId}-h`} className={styles.eyebrow}>
          Standing rules
        </h3>
        <span className={styles.count} data-testid="memory-rules-count">
          {count} of {rules.max}
        </span>
      </div>
      <p className={styles.lede}>
        HQ follows these in every conversation and sends them, word for word, with each new turn it
        sends to an API session it starts or messages. They guide; they don&rsquo;t grant anything.
        Turns already sent keep what they had.
      </p>
      {rules.unreadable ? (
        <div className={styles.warn} role="note" data-testid="memory-rules-unreadable">
          <b>Rules can&rsquo;t be read right now</b>
          <span>Until they can, HQ and the sessions it messages work without them. Nothing is sent in their place.</span>
        </div>
      ) : null}
      {notSent > 0 ? (
        <div className={styles.warn} role="note" data-testid="memory-rules-not-sent">
          <b>Rules not sent: {notSent}</b>
          {rules.withheld ? (
            <span>
              Not shown, because the secret check withholds them or their conversation was deleted: {rules.withheld}.
            </span>
          ) : null}
          {rules.left_out.length ? (
            <span>
              Over the size limit for one message, marked below: {rules.left_out.length}. Shorten or forget a rule so they fit.
            </span>
          ) : null}
        </div>
      ) : null}
      {full ? (
        <div className={styles.warn} role="note" data-testid="memory-rules-full">
          <b>Full</b>
          <span>
            HQ keeps at most {rules.max} rules. Forget one before you add another; HQ&rsquo;s offers to learn a rule fail until then.
          </span>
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
                    {sentAt < 0 ? <b className={styles.notSent}>Not sent · over the size limit · </b> : null}
                    {source(n)} · {relTime(n.updated)}
                    {ASK_CID_RE.test(cid) ? (
                      <>
                        {" · "}
                        <Link className={styles.link} to={hqConversationPath(cid)}>
                          Open conversation
                        </Link>
                      </>
                    ) : null}
                  </span>
                </div>
                <div className={styles.buttons}>
                  <button type="button" className={buttons.ghost} disabled={busy} onClick={() => onEdit(n)} aria-label={`Edit rule ${n.name}`}>
                    Edit
                  </button>
                  <button
                    type="button"
                    className={`${buttons.ghost} ${styles.danger}`}
                    disabled={busy}
                    onClick={(e) => onForget(n, e.currentTarget)}
                    aria-label={`Forget rule ${n.name}`}
                  >
                    Forget
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      ) : rules.unreadable ? null : (
        <div className={styles.empty} data-testid="memory-rules-empty">
          <b>No standing rules yet.</b>
          <span>Correct HQ in a conversation and it offers to keep it, or add one here.</span>
        </div>
      )}
      {adding ? (
        <form
          className={styles.form}
          aria-label="New standing rule"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className={styles.field}>
            <span>Name</span>
            <input value={title} maxLength={TITLE_MAX} disabled={saving} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className={styles.field}>
            <span>Rule, in your words</span>
            <textarea rows={4} value={body} maxLength={rules.chars} disabled={saving} onChange={(e) => setBody(e.target.value)} />
          </label>
          <p className={styles.hint}>
            {body.length} / {rules.chars} characters. At most {rules.max} rules. A rule that holds a stored secret is not saved.
          </p>
          {why ? (
            <p className={styles.why} role="alert" data-testid="memory-rules-why">
              {why}
            </p>
          ) : null}
          <div className={styles.actions}>
            <button type="submit" className={buttons.primary} disabled={saving || busy || !title.trim() || !body.trim()}>
              {saving ? "Saving…" : "Save rule"}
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
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className={styles.foot}>
          <span className={styles.hint}>
            Rules are your words only: HQ never writes one from what it read in a session, mail or file.
          </span>
          <button
            type="button"
            className={buttons.primary}
            disabled={busy || full || rules.unreadable}
            onClick={() => setAdding(true)}
            data-testid="memory-rules-add"
          >
            Add rule
          </button>
        </div>
      )}
    </section>
  );
}
