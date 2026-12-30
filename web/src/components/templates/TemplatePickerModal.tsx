import { appUrl } from "../../lib/appBase";
import { VARIABLES_PATH } from "../../lib/routes";
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Search, Send, X } from "lucide-react";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { useGrowing } from "../../lib/useGrowing";
import {
  hasSecret,
  maskedValues,
  missingLibrary,
  missingRequired,
  renderTemplate,
  seedValues,
  shortSecrets,
  splitLibrary,
  type LibraryValues,
  type SecretLibrary,
} from "../../lib/templateMessage";
import { errMessage } from "../../routes/templatesLib";
import type { Template, TemplateSendResult } from "../../types/api";
import { isSharedUpdating, loadTogether } from "./loadTogether";
import { useInertBehind } from "./useInertBehind";
import styles from "./TemplatePickerModal.module.css";

/** The composer's template picker (#905 P3): pick a template, fill its `{{fields}}`, then
 *  INSERT it into the composer (the #619 Restore semantics — the operator presses Send) or SEND
 *  it as one message through the composer's own `sendPayload` seam.
 *
 *  Same vocabulary as `SentMessagesModal` (portal to <body>, `role="dialog"`, Esc/backdrop close,
 *  bottom sheet ≤800px). The library is fetched on open — it is small and the chip must not
 *  cost a request per session pane. The preview under the fill step is `renderTemplate`, the
 *  same assembly the editor's preview and the composer's send use, so what it shows is what
 *  SEND pastes.
 *
 *  Library fields (#1090) start at the variables library's value and stay editable for this one
 *  send; the library is not changed. A library field whose variable does not exist disables
 *  Send AND Insert — its slot would otherwise go out empty. The library is fetched beside the
 *  templates; if it cannot be loaded the picker still works, every library field reads as
 *  missing, and it says why.
 *
 *  SECRET fields (#1090 Phase 2) change the send path, not just the inputs. A template with any
 *  secret field is rendered and delivered by the SERVER (`api.sendTemplate`), because the browser
 *  never holds a stored secret: a stored secret shows only as "stored in the library"; a
 *  typed-once one is a password input whose value leaves this dialog in exactly one request and
 *  is never kept. The preview shows `[secret: name]`, and so does the sent history — the masked
 *  text the route answers with. Insert is never offered for such a template (a composer or a
 *  mission brief would have to hold the value), and Send needs a real session id: a fresh
 *  session that has not reconciled yet has none to bind the send to. */

export type FieldValues = Record<string, string>;


const NO_LIBRARY: LibraryValues = {};
const NO_SECRETS: SecretLibrary = {};
const SECRET_MIN_FALLBACK = 8;

function matches(t: Template, q: string): boolean {
  if (!q) return true;
  return `${t.name}\n${t.description}\n${t.tags.join(" ")}\n${t.body}`.toLowerCase().includes(q);
}

export function TemplatePickerModal({
  preselect,
  onInsert,
  onSend,
  insertLabel,
  insertTarget,
  onClose,
  onOpenGallery,
  returnFocusTo,
  sessionId,
  onServerSent,
}: {
  /** Open with this template already selected (the gallery's USE lands here). */
  preselect?: string;
  onInsert: (t: Template, values: FieldValues) => void;
  /** Send the template as one message. OPTIONAL (#948): the mission composer inserts a template
   *  into its brief but has no session to send into, so it omits this and the picker offers
   *  Insert only. */
  onSend?: (t: Template, values: FieldValues) => void;
  /** The Insert button's wording — "Insert into composer" by default. */
  insertLabel?: string;
  /** What Insert's accessible name says it inserts into. Defaults to "composer" with `onSend`
   *  and "mission brief" without; an API session inserts without sending (#1332 Phase 3b). */
  insertTarget?: string;
  onClose: () => void;
  /** The gallery links, as an in-app navigation (the composer flushes its draft first). Without
   *  it the links are plain anchors — the picker never assumes a router (#908 round 4). */
  onOpenGallery?: (to: string) => void;
  returnFocusTo?: HTMLElement | null;
  /** The session a template with SECRET fields is sent into, server-side (#1090 Phase 2).
   *  `null` = a session with no real id yet (an unreconciled launch): such a template cannot be
   *  sent. Absent together with `onServerSent` = no session at all (the mission brief). */
  sessionId?: string | null;
  /** A server-side send landed: the MASKED text, for the composer's sent history. */
  onServerSent?: (t: Template, result: TemplateSendResult) => void;
}) {
  const t = useT();
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [error, setError] = useState<Said>("");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(preselect ?? null);
  const [values, setValues] = useState<FieldValues>({});
  // `null` until loaded; a failed load is an empty library plus `libraryError`, never a blocker.
  const [library, setLibrary] = useState<LibraryValues | null>(null);
  const [secretLib, setSecretLib] = useState<SecretLibrary>(NO_SECRETS);
  const [secretMin, setSecretMin] = useState(SECRET_MIN_FALLBACK);
  const [libraryError, setLibraryError] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<Said>("");
  const searchRef = useRef<HTMLInputElement>(null);
  const titleId = "template-picker-title";

  useEffect(() => {
    let alive = true;
    loadTogether()
      .then(([r, vars]) => {
        if (!alive) return;
        let lib = { text: NO_LIBRARY, secrets: NO_SECRETS };
        if (vars) {
          if (vars.limits?.secret_min) setSecretMin(vars.limits.secret_min);
          lib = splitLibrary(vars.variables);
        } else {
          setLibraryError(true);
        }
        setTemplates(r.templates);
        setLibrary(lib.text);
        setSecretLib(lib.secrets);
        const pre = preselect ? r.templates.find((t) => t.id === preselect) : undefined;
        if (pre) setValues(seedValues(pre.fields, lib.text));
        else if (preselect) setSelectedId(null);
      })
      .catch((e: unknown) => {
        if (alive)
          setError(
            isSharedUpdating(e)
              ? keep("templatePicker.picker.sharedUpdating")
              : errMessage(e, "") || keep("templatePicker.picker.loadFailed"),
          );
      });
    return () => {
      alive = false;
    };
  }, [preselect]);

  // Focus lands INSIDE the dialog from the first paint — `#root` is inert while it is open, so
  // anything left outside is unreachable. The search input exists only once the library has
  // loaded and is non-empty, so the always-present Close takes focus first and the input takes
  // over when it mounts (Hermes on #908).
  const closeRef = useRef<HTMLButtonElement>(null);
  const hasSearch = templates !== null && templates.length > 0;
  useEffect(() => {
    if (hasSearch) searchRef.current?.focus();
    else closeRef.current?.focus();
  }, [hasSearch]);
  useInertBehind(returnFocusTo);

  // A server-side send in flight pins the dialog (Hermes on #1105): dismissing it and reopening
  // another would let the OLD response close the NEW picker and drop its draft. Every way out —
  // Escape, the backdrop, Close — waits until the send has settled.
  const sendingRef = useRef(false);
  useEffect(() => {
    sendingRef.current = sending;
  }, [sending]);
  const dismiss = () => {
    if (!sendingRef.current) onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!sendingRef.current) onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (templates ?? []).filter((t) => matches(t, q));
  }, [templates, query]);
  // A template picked in the gallery is drawn however far down the list it is.
  const picked = preselect ? visible.findIndex((tpl) => tpl.id === preselect) + 1 : 0;
  const { n: drawn, markAt, nearEnd } = useGrowing(visible.length, query, picked);
  const selected = templates?.find((t) => t.id === selectedId) ?? null;
  const missing = selected ? missingRequired(selected.fields, values) : [];
  const unset = selected ? missingLibrary(selected.fields, library ?? NO_LIBRARY, secretLib) : [];
  const blocked = unset.length > 0;
  const secret = selected ? hasSecret(selected.fields) : false;
  const short = selected && secret ? shortSecrets(selected.fields, values, secretMin) : [];
  // The server refuses a secret with edge whitespace (assembly would trim it out of redaction's
  // reach); say so here rather than after a round trip.
  const padded =
    selected && secret
      ? selected.fields.filter(
          (f) =>
            f.kind === "secret" &&
            f.source !== "library" &&
            (values[f.name] ?? "") !== (values[f.name] ?? "").trim(),
        )
      : [];
  // A secret template goes to the server with the session's REAL id; none ⇒ it cannot be sent.
  const noTarget = secret && !sessionId;
  const preview = selected
    ? renderTemplate(selected, secret ? maskedValues(selected.fields, values) : values)
    : "";

  const sendServerSide = async (t: Template) => {
    if (!sessionId || sending) return;
    sendingRef.current = true; // pinned from this instant, not from the next render
    setSending(true);
    setSendError("");
    // Only what the browser holds: template fields, library-text overrides and typed-once
    // secrets. A stored secret has no value here and is never sent from here.
    const payload: FieldValues = {};
    for (const f of t.fields) {
      if (f.kind === "secret" && f.source === "library") continue;
      payload[f.name] = values[f.name] ?? "";
    }
    try {
      const result = await api.sendTemplate(t.id, sessionId, payload, t.updated_at);
      setValues({}); // typed-once secrets leave the dialog's state with the send
      onServerSent?.(t, result);
    } catch (e) {
      setSendError(errMessage(e, "") || keep("templatePicker.picker.sendFailed"));
    } finally {
      setSending(false);
    }
  };

  // While a server-side send is in flight, EVERY way out of or around this dialog waits — not
  // only Escape and Close (Hermes on #1105, round 2): the gallery links, Insert, choosing another
  // template and editing a field would each let the pending response act on a state it did not
  // start from (close a newer picker, clear newer values).
  const gallery = (e: MouseEvent<HTMLAnchorElement>) => {
    if (sendingRef.current) {
      e.preventDefault();
      return;
    }
    if (!onOpenGallery) return; // no router to hand off to: the anchor navigates
    e.preventDefault();
    onOpenGallery("/templates");
  };

  const variablesLink = (e: MouseEvent<HTMLAnchorElement>) => {
    if (sendingRef.current) {
      e.preventDefault();
      return;
    }
    if (!onOpenGallery) return;
    e.preventDefault();
    onOpenGallery(VARIABLES_PATH);
  };

  const select = (t: Template) => {
    if (sendingRef.current) return;
    if (t.id === selectedId) {
      setSelectedId(null);
      return;
    }
    setSelectedId(t.id);
    setSendError("");
    setValues(seedValues(t.fields, library ?? NO_LIBRARY));
  };

  return createPortal(
    <div className={styles.backdrop} onMouseDown={dismiss}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={styles.dialog}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={styles.head}>
          <span id={titleId} className={styles.tag}>
            {t("templatePicker.picker.tag")}
          </span>
          <button
            ref={closeRef}
            type="button"
            className={styles.close}
            aria-label={t("templatePicker.common.close")}
            onClick={dismiss}
            disabled={sending}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        {templates !== null && templates.length > 0 && (
          <label className={styles.search}>
            <Search size={14} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("templatePicker.picker.searchPlaceholder")}
              aria-label={t("templatePicker.picker.searchLabel")}
            />
          </label>
        )}

        {error && (
          <p className={styles.err} role="alert">
            {said(t, error)}
          </p>
        )}
        {templates === null && !error && <p className={styles.state}>{t("templatePicker.common.loading")}</p>}
        {templates !== null && templates.length === 0 && (
          <p className={styles.state}>
            {rich(t("templatePicker.picker.empty"), [
              (s) => (
                <a href={appUrl("/templates")} onClick={gallery}>
                  {s}
                </a>
              ),
            ])}
          </p>
        )}
        {templates !== null && templates.length > 0 && visible.length === 0 && (
          <p className={styles.state}>{t("templatePicker.picker.noMatch")}</p>
        )}

        {visible.length > 0 && (
          <ul className={styles.list} aria-label={t("templatePicker.picker.list")}>
            {visible.slice(0, drawn).map((tpl, i) => {
              const on = tpl.id === selectedId;
              return (
                <li key={tpl.id} ref={i === markAt ? nearEnd : undefined} className={`${styles.row} ${on ? styles.rowOn : ""}`}>
                  <button
                    type="button"
                    className={styles.pick}
                    aria-pressed={on}
                    disabled={sending}
                    onClick={() => select(tpl)}
                  >
                    <span className={styles.name}>{tpl.name}</span>
                    <span className={styles.sub}>
                      {[
                        tpl.fields.length
                          ? t("templatePicker.picker.fields", { count: tpl.fields.length, n: String(tpl.fields.length) })
                          : null,
                        tpl.images.length
                          ? t("templatePicker.picker.images", { count: tpl.images.length, n: String(tpl.images.length) })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || t("templatePicker.picker.noFields")}
                      {tpl.description ? ` · ${tpl.description}` : ""}
                    </span>
                  </button>
                  {on && selected && (
                    <div className={styles.fill}>
                      {selected.fields.map((f) => (
                        <label key={f.name} className={styles.field}>
                          <span className={styles.flabel}>
                            {f.label}
                            {f.required ? ` · ${t("templatePicker.picker.flag.required")}` : ""}
                            {f.kind === "secret" ? ` · ${t("templatePicker.picker.flag.secret")}` : ""}
                            {f.source === "library"
                              ? unset.includes(f.name)
                                ? secretLib[f.name] === "reentry"
                                  ? ` · ${t("templatePicker.picker.flag.needsReentry")}`
                                  : ` · ${t("templatePicker.picker.flag.missingLibrary")}`
                                : ` · ${t("templatePicker.picker.flag.fromLibrary")}`
                              : f.kind === "secret"
                                ? ` · ${t("templatePicker.picker.flag.typedNow")}`
                                : !f.required && f.default
                                  ? ` · ${t("templatePicker.picker.flag.default", { value: f.default })}`
                                  : ""}
                          </span>
                          {f.kind === "secret" && f.source === "library" ? (
                            // The browser has no value to show — only that one is stored.
                            <span className={styles.stored} aria-label={f.label}>
                              {unset.includes(f.name) ? "—" : t("templatePicker.picker.stored")}
                            </span>
                          ) : f.kind === "secret" ? (
                            <input
                              type="password"
                              className={styles.input}
                              value={values[f.name] ?? ""}
                              readOnly={sending}
                              onChange={(e) =>
                                setValues((v) => ({ ...v, [f.name]: e.target.value }))
                              }
                              aria-label={f.label}
                              autoComplete="off"
                              spellCheck={false}
                            />
                          ) : (
                            /* A textarea, never an <input>: a field value may span lines (a
                               default or a library value both may), and an input silently
                               drops the newlines — `cd repo⏎npm test` would send as
                               `cd reponpm test` (Hermes on #1095). */
                            <textarea
                              className={styles.input}
                              value={values[f.name] ?? ""}
                              rows={Math.min(
                                6,
                                Math.max(1, (values[f.name] ?? "").split("\n").length),
                              )}
                              readOnly={sending}
                              onChange={(e) =>
                                setValues((v) => ({ ...v, [f.name]: e.target.value }))
                              }
                              aria-label={f.label}
                              autoComplete="off"
                              spellCheck={false}
                            />
                          )}
                        </label>
                      ))}
                      <pre className={styles.preview} aria-label={t("templatePicker.picker.previewLabel")}>
                        {preview}
                      </pre>
                      {blocked && unset.some((n) => secretLib[n] === "reentry") && (
                        <p className={styles.blocked} role="alert">
                          {rich(
                            t(
                              "templatePicker.picker.reentry",
                              protect({
                                names: unset
                                  .filter((n) => secretLib[n] === "reentry")
                                  .map((n) => `{{${n}}}`)
                                  .join(", "),
                              }),
                            ),
                            [
                              (s) => (
                                <a href={VARIABLES_PATH} onClick={variablesLink}>
                                  {s}
                                </a>
                              ),
                            ],
                          )}
                        </p>
                      )}
                      {blocked && unset.some((n) => secretLib[n] !== "reentry") && (
                        <p className={styles.blocked} role="alert">
                          {libraryError
                            ? t("templatePicker.picker.libraryUnread", {
                                count: unset.length,
                                names: unset.map((n) => `{{${n}}}`).join(", "),
                              })
                            : rich(
                                t(
                                  "templatePicker.picker.libraryMissing",
                                  protect({
                                    count: unset.length,
                                    names: unset
                                      .filter((n) => secretLib[n] !== "reentry")
                                      .map((n) => `{{${n}}}`)
                                      .join(", "),
                                  }),
                                ),
                                [
                                  (s) => (
                                    <a href={VARIABLES_PATH} onClick={variablesLink}>
                                      {s}
                                    </a>
                                  ),
                                ],
                              )}
                        </p>
                      )}
                      <div className={styles.acts}>
                        {onSend ? (
                          <button
                            type="button"
                            className={styles.send}
                            disabled={
                              missing.length > 0 ||
                              blocked ||
                              short.length > 0 ||
                              padded.length > 0 ||
                              noTarget ||
                              sending
                            }
                            title={
                              blocked
                                ? t("templatePicker.picker.sendTitle.blocked")
                                : noTarget
                                  ? t("templatePicker.picker.sendTitle.noTarget")
                                  : missing.length
                                    ? t("templatePicker.picker.sendTitle.missing", { count: missing.length })
                                    : short.length
                                      ? t("templatePicker.picker.sendTitle.short", { min: String(secretMin) })
                                      : padded.length
                                        ? t("templatePicker.picker.sendTitle.padded")
                                      : secret
                                        ? t("templatePicker.picker.sendTitle.secret")
                                        : t("templatePicker.picker.sendTitle.plain")
                            }
                            aria-label={t("templatePicker.picker.sendLabel", { name: tpl.name })}
                            onClick={() =>
                              secret ? void sendServerSide(selected) : onSend?.(selected, values)
                            }
                          >
                            <Send size={12} aria-hidden="true" />
                            {sending ? t("templatePicker.picker.sending") : t("templatePicker.picker.send")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className={styles.act}
                          aria-label={t("templatePicker.picker.insertAria", {
                            name: tpl.name,
                            target:
                              insertTarget ??
                              (onSend ? t("templatePicker.picker.target.composer") : t("templatePicker.picker.target.missionBrief")),
                          })}
                          disabled={blocked || secret || sending}
                          title={
                            secret
                              ? t("templatePicker.picker.insertSecretTitle")
                              : undefined
                          }
                          onClick={() => {
                            if (!sendingRef.current) onInsert(selected, values);
                          }}
                        >
                          {insertLabel ?? t("templatePicker.picker.insertLabel")}
                        </button>
                      </div>
                      {sendError && (
                        <p className={styles.blocked} role="alert">
                          {said(t, sendError)}
                        </p>
                      )}
                      {secret && (
                        <p className={styles.note}>
                          {onSend
                            ? noTarget
                              ? t("templatePicker.picker.secretNote.noTarget")
                              : short.length
                                ? t("templatePicker.picker.secretNote.serverShort", { min: String(secretMin) })
                                : t("templatePicker.picker.secretNote.server")
                            : t("templatePicker.picker.secretNote.insertOnly")}
                        </p>
                      )}
                      {onSend && !secret ? (
                        <p className={styles.note}>
                          {t("templatePicker.picker.plainNote")}
                        </p>
                      ) : null}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <p className={styles.foot}>
          <a href={appUrl("/templates")} onClick={gallery}>
            {t("templatePicker.picker.manage")}
          </a>
        </p>
      </div>
    </div>,
    document.body,
  );
}
