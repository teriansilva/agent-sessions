/** Server page ⋯ → Duplicate… (#2430): a copy of this server under a new name, for a second login
 *  in the same project. One row per DISTINCT credential variable the original names: keep it, pick
 *  another Variables secret (the wizard's "Existing variable"), or store a NEW one (write-only,
 *  through `POST /api/variables`, before the duplicate). The route copies source, origin, install,
 *  arguments and probe from the stored record; the copy is enabled in no project and needs its own
 *  check, so Duplicate lands on its Projects tab.
 *
 *  Retries are safe: a stored credential becomes an existing pick (never stored twice), and the
 *  dialog sends one `request_id` for its whole life, so a lost response returns the copy already
 *  made. Cancel never deletes a stored credential; it says it stays in Variables. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Info, Lock } from "lucide-react";

import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { McpServerSummary } from "../../types/mcp";
import { Field } from "../hud/Controls";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import { errorText, useSecrets } from "./mcpData";
import { refusalOf } from "./mcpOperation";
import { hasSignIn, signInVariableFor } from "./mcpModel";
import {
  credentialGroups,
  defaultRow,
  duplicateBody,
  duplicatedSaid,
  hasErrors,
  nameTaken,
  nextFreeName,
  refusalPlace,
  remap,
  serverChanged,
  staysSaid,
  storeNewSecrets,
  validateDuplicateSaid,
  type DupErrors,
  type DupRow,
} from "./duplicateModel";
import styles from "./mcp.module.css";

const NO_ERRORS: DupErrors = { rows: {} };

export function DuplicateDialog({
  server,
  onCancel,
  onDuplicated,
  onStale,
}: {
  server: McpServerSummary;
  /** Closed without a copy; `note` says which stored credentials stay in Variables. */
  onCancel: (note: Said) => void;
  onDuplicated: (copy: McpServerSummary, flash: Said) => void;
  /** The original changed since it was read (409): the page reads it again. */
  onStale: () => void;
}) {
  const t = useT();
  const secretsState = useSecrets();
  const [requestId] = useState(() => crypto.randomUUID());
  const [taken, setTaken] = useState<ReadonlySet<string>>(new Set([server.name]));
  const [name, setName] = useState(() => nextFreeName(server.name, [server.name]));
  const nameTouched = useRef(false);
  const [label, setLabel] = useState("");
  const [edited, setEdited] = useState<Record<string, DupRow>>({});
  const [created, setCreated] = useState<string[]>([]);
  const [errors, setErrors] = useState<DupErrors>(NO_ERRORS);
  const [formError, setFormError] = useState<Said>("");
  const [busy, setBusy] = useState(false);

  // The names already used: the copy's suggestion skips them, and a clash is caught before
  // anything is stored. A failed read leaves only this server's name; the route still refuses.
  useEffect(() => {
    let live = true;
    api.mcpServers().then(
      (r) => {
        if (!live) return;
        const names = new Set([server.name, ...r.servers.map((x) => x.name)]);
        setTaken((prev) => new Set([...prev, ...names]));
        if (!nameTouched.current) setName(nextFreeName(server.name, names));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [server.name]);

  const groups = useMemo(() => credentialGroups(server.settings), [server.settings]);
  const plain = server.settings.filter((x) => x.kind === "plain");
  const signsIn = hasSignIn(server.settings); // #2472: a copy never shares or copies a sign-in
  const secrets = secretsState.secrets;
  const libraryEmpty = secrets !== null && secrets.length === 0 && created.length === 0;
  const rows = useMemo(() => {
    const out: Record<string, DupRow> = {};
    for (const g of groups) out[g.variable] = edited[g.variable] ?? defaultRow(g, secretsState.names, libraryEmpty);
    return out;
  }, [groups, edited, secretsState.names, libraryEmpty]);
  const patch = (variable: string, next: Partial<DupRow>) =>
    setEdited((prev) => ({ ...prev, [variable]: { ...rows[variable], ...next } }));

  const submit = async () => {
    const errs = validateDuplicateSaid({ name: name.trim(), takenNames: taken, groups, rows, secretNames: secretsState.names });
    setErrors(errs);
    setFormError("");
    if (hasErrors(errs)) return;
    setBusy(true);
    try {
      const stored = await storeNewSecrets(
        groups,
        rows,
        (n, value) => api.createVariable({ name: n, kind: "secret", definition: { value_type: "text" }, value }),
        errorText,
      );
      setEdited((prev) => ({ ...prev, ...stored.rows }));
      if (stored.created.length) {
        setCreated((prev) => [...prev, ...stored.created]);
        secretsState.remember(stored.created); // a retry sees them as existing secrets
      }
      if (stored.failed) {
        setErrors({ rows: { [stored.failed.variable]: { variable: stored.failed.message } } });
        return;
      }
      const body = duplicateBody({ name, label, groups, rows: stored.rows, expected: server.updated_at, requestId });
      const copy = await api.duplicateMcpServer(server.id, body);
      onDuplicated(copy, duplicatedSaid(server.name, copy.name, remap(groups, stored.rows)));
    } catch (e) {
      const message = errorText(e);
      // The refusal's code says what was refused (#2933); without one (an older server) the
      // server's words are matched, and our own (kept) never are.
      const words = typeof message === "string" ? message : "";
      const refusal = refusalOf(e);
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 409) {
        setFormError(serverChanged(words, refusal) ? keep("mcpWizard.dup.changed") : message);
        onStale();
        return;
      }
      const place = refusalPlace(words, groups, rows, refusal);
      if (place.field === "name") {
        const taken = nameTaken(words, refusal);
        if (taken) setTaken((prev) => new Set([...prev, name.trim()]));
        setErrors({ rows: {}, name: taken ? keep("mcpWizard.dup.nameTaken", { name: name.trim() }) : message });
      } else if (place.field === "row") setErrors({ rows: { [place.variable]: { variable: message } } });
      else setFormError(message);
    } finally {
      setBusy(false);
    }
  };

  const stays = staysSaid(created);
  return (
    <ConfirmDialog
      tag={t("mcpWizard.dup.tag")}
      title={t("mcpWizard.dup.title", { name: server.label || server.name })}
      confirmLabel={busy ? t("mcpWizard.dup.duplicating") : t("mcpWizard.dup.confirm")}
      busy={busy}
      onCancel={() => onCancel(stays)}
      onConfirm={() => void submit()}
      markers={{ dialog: { "data-testid": "mcp-duplicate-dialog" }, confirm: { "data-testid": "mcp-duplicate-go" } }}
    >
      <div className={styles.dupForm}>
        <p className={styles.note}>
          {rich(t("mcpWizard.dup.intro", protect({ name: server.name })), [(x) => <code>{x}</code>])}
        </p>
        <Field
          label={t("mcpWizard.dup.name")}
          mono
          value={name}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          onChange={(e) => {
            setName(e.target.value);
            nameTouched.current = true;
          }}
          hint={
            errors.name
              ? undefined
              : rich(t("mcpWizard.dup.nameHint", protect({ name: name.trim() || "…" })), [(x) => <code>{x}</code>])
          }
          error={errors.name ? said(t, errors.name) : undefined}
        />
        <Field
          label={t("mcpWizard.dup.label")}
          value={label}
          placeholder={t("mcpWizard.dup.labelPlaceholder", { name: server.label || server.name })}
          disabled={busy}
          onChange={(e) => setLabel(e.target.value)}
        />
        {secretsState.error && (
          <p className={styles.error}>{t("mcpWizard.variablesUnreadable", { error: said(t, secretsState.error) })}</p>
        )}
        {signsIn && (
          <div className={styles.dupCreds} data-testid="mcp-dup-sign-in">
            <p className="nj-label">{t("mcp.server.signIn")}</p>
            <p className={styles.note}>
              {rich(
                t(
                  "mcpWizard.dup.signInNote",
                  protect({ variable: signInVariableFor(name.trim() || "copy"), name: server.name }),
                ),
                [(x) => <strong>{x}</strong>, (x) => <code>{x}</code>, (x) => <code>{x}</code>],
              )}
            </p>
          </div>
        )}
        {groups.length === 0 ? (
          !signsIn && <p className={styles.note}>{t("mcpWizard.dup.noCredentials")}</p>
        ) : (
          <div className={styles.dupCreds}>
            <p className="nj-label">{t("mcpWizard.dup.credentials", { n: String(groups.length) })}</p>
            {libraryEmpty && (
              <p className={styles.note} data-testid="mcp-dup-empty-library">
                {t("mcpWizard.dup.emptyLibrary")}
              </p>
            )}
            {groups.map((g) => {
              const r = rows[g.variable];
              const e = errors.rows[g.variable] ?? {};
              const others = (secrets ?? []).filter((x) => x.name !== g.variable);
              const reads = protect({ server: server.name, variable: g.variable });
              const count = { count: g.keys.length };
              return (
                <div key={g.variable} className={styles.dupCred} data-testid="mcp-dup-credential" data-variable={g.variable}>
                  <p className={styles.dupKeys}>
                    {g.keys.map((k) => (
                      <code key={k}>{k}</code>
                    ))}
                    <span className={styles.note}>
                      {rich(
                        g.deliver === "env"
                          ? t("mcpWizard.dup.readsEnv", { ...count, ...reads })
                          : t("mcpWizard.dup.readsHeader", { ...count, ...reads }),
                        [(x) => <code>{x}</code>],
                      )}
                    </span>
                  </p>
                  <div className={styles.pair}>
                    <select
                      className="nj-field"
                      aria-label={t("mcp.settings.credentialSource", { name: g.variable })}
                      value={r.mode}
                      disabled={busy}
                      onChange={(ev) => patch(g.variable, { mode: ev.target.value as DupRow["mode"], secret: "" })}
                    >
                      <option value="existing">{t("mcp.settings.existingVariable")}</option>
                      <option value="new">{t("mcp.settings.newCredential")}</option>
                    </select>
                    {r.mode === "existing" ? (
                      <select
                        className="nj-field is-mono"
                        aria-label={t("mcp.settings.variableFor", { name: g.variable })}
                        value={r.target}
                        disabled={busy}
                        aria-invalid={e.variable ? true : undefined}
                        onChange={(ev) => patch(g.variable, { target: ev.target.value })}
                      >
                        <option value={g.variable}>
                          {t("mcpWizard.dup.same", { variable: g.variable, server: server.name })}
                        </option>
                        {others.map((x) => (
                          <option key={x.name} value={x.name}>
                            {x.name}
                          </option>
                        ))}
                        {r.target !== g.variable && !others.some((x) => x.name === r.target) && (
                          <option value={r.target}>
                            {created.includes(r.target)
                              ? t("mcpWizard.dup.justStored", { name: r.target })
                              : t("mcp.settings.notInVariables", { name: r.target })}
                          </option>
                        )}
                        {secrets !== null && others.length === 0 && (
                          <option value="" disabled>
                            {t("mcpWizard.dup.noOthers")}
                          </option>
                        )}
                      </select>
                    ) : (
                      <input
                        className="nj-field is-mono"
                        type="password"
                        autoComplete="new-password"
                        spellCheck={false}
                        aria-label={t("mcp.settings.newValue", { name: g.variable })}
                        placeholder={t("mcp.settings.writeOnly")}
                        value={r.secret}
                        disabled={busy}
                        aria-invalid={e.value ? true : undefined}
                        onChange={(ev) => patch(g.variable, { secret: ev.target.value })}
                      />
                    )}
                  </div>
                  {e.value && <p className={styles.rowError}>{said(t, e.value)}</p>}
                  {r.mode === "new" && (
                    <input
                      className="nj-field is-mono"
                      aria-label={t("mcp.settings.variableName", { name: g.variable })}
                      value={r.newName}
                      disabled={busy}
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={e.variable ? true : undefined}
                      onChange={(ev) => patch(g.variable, { newName: ev.target.value })}
                    />
                  )}
                  {e.variable && (
                    <p className={styles.rowError} role="alert">
                      {said(t, e.variable)}
                    </p>
                  )}
                  <p className={styles.lock}>
                    <Lock size={12} aria-hidden="true" />
                    {r.mode === "new" ? t("mcpWizard.dup.storedNote") : t("mcp.settings.readNote")}
                  </p>
                </div>
              );
            })}
          </div>
        )}
        {plain.length > 0 && (
          <p className={styles.note}>
            {rich(t("mcpWizard.dup.plain"), [
              () =>
                plain.map((p, i) => (
                  <span key={p.key}>
                    {i > 0 && ", "}
                    <code>{p.key}</code>
                  </span>
                )),
            ])}
          </p>
        )}
        <div className={styles.caution} role="note">
          <Info size={18} aria-hidden="true" />
          <div>{t("mcpWizard.dup.caution")}</div>
        </div>
        {stays && (
          <p className={styles.status} role="status" data-testid="mcp-dup-stored">
            {t("mcpWizard.dup.storedStatus", { count: created.length, names: created.join(", ") })}
          </p>
        )}
        {formError && (
          <p className={styles.error} role="alert" data-testid="mcp-dup-error">
            {said(t, formError)}
          </p>
        )}
      </div>
    </ConfirmDialog>
  );
}
