/** Library → MCP servers (#2163 P1c): the settings & credentials table — the wizard's Settings step
 *  and a server page's Settings tab. A plain setting holds its value (stored with the server). A
 *  credential is a Variables secret: either a NEW one, typed into a write-only field that is never
 *  read back, or an EXISTING one picked by name. "Delivered as" says how the server receives it: an
 *  environment variable for a package (stdio), an HTTP header for a remote server, optionally with a
 *  prefix such as `Bearer `. */
import { KeyRound, Lock, LogIn, Plus, Trash2, Braces } from "lucide-react";

import { useBrand } from "../../app/brand";
import { said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { SharedVariable } from "../../types/variables";
import { Seg } from "../hud/Controls";
import {
  blankRow,
  deliveredAs,
  signInVariableFor,
  variableNameFor,
  type RowErrors,
  type SettingRow,
} from "./mcpModel";
import styles from "./mcp.module.css";

export function SettingsEditor({
  rows,
  onChange,
  transport,
  serverName,
  secrets,
  errors,
  disabled = false,
}: {
  rows: SettingRow[];
  onChange: (rows: SettingRow[]) => void;
  transport: "stdio" | "http";
  serverName: string;
  secrets: SharedVariable[] | null;
  errors: Record<string, RowErrors>;
  disabled?: boolean;
}) {
  const t = useT();
  const brand = useBrand();
  const patch = (rid: string, next: Partial<SettingRow>) =>
    onChange(
      rows.map((r) => {
        if (r.rid !== rid) return r;
        const merged = { ...r, ...next };
        // A new credential's variable name follows its key while it is still the suggested one.
        if (
          "key" in next &&
          merged.kind === "credential" &&
          merged.credMode === "new" &&
          r.variable === variableNameFor(serverName, r.key || "credential")
        )
          merged.variable = variableNameFor(serverName, merged.key || "credential");
        if ("kind" in next && next.kind === "credential" && !merged.variable)
          merged.variable = variableNameFor(serverName, merged.key || "credential");
        return merged;
      }),
    );
  const keyHint = transport === "stdio" ? t("mcp.settings.keyHintEnv") : t("mcp.settings.keyHintHeader");
  return (
    <div className={styles.valueCell}>
      {rows.length > 0 && (
        <table className={styles.tbl} data-testid="mcp-settings-table">
          <thead>
            <tr>
              <th scope="col">{t("mcp.settings.setting")}</th>
              <th scope="col">{t("mcp.settings.value")}</th>
              <th scope="col">{t("mcp.settings.deliveredAs")}</th>
              <th scope="col">
                <span className="nj-sr-only">{t("mcp.settings.remove")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const e = errors[r.rid] ?? {};
              const name = r.key.trim() || t("mcp.settings.unnamed", { n: String(i + 1) });
              const d = deliveredAs(r, transport);
              return (
                <tr key={r.rid} data-testid="mcp-setting-row" data-kind={r.kind}>
                  <td data-label={t("mcp.settings.setting")}>
                    <div className={styles.keyCell}>
                      <input
                        className="nj-field is-mono"
                        aria-label={t("mcp.settings.nameLabel", { n: String(i + 1) })}
                        placeholder={keyHint}
                        value={r.key}
                        disabled={disabled}
                        aria-invalid={e.key ? true : undefined}
                        onChange={(ev) => patch(r.rid, { key: ev.target.value })}
                      />
                      {e.key && <p className={styles.rowError}>{said(t, e.key)}</p>}
                      <Seg<SettingRow["kind"]>
                        label={
                          transport === "http"
                            ? t("mcp.settings.kindHttp", { name })
                            : t("mcp.settings.kindStdio", { name })
                        }
                        value={r.kind}
                        onChange={(kind) =>
                          patch(
                            r.rid,
                            kind === "sign_in"
                              ? // #2472: a sign-in is the Authorization header, kept under its own name.
                                { kind, key: "Authorization", credMode: "existing", secret: "", prefix: "", variable: signInVariableFor(serverName) }
                              : r.kind === "sign_in"
                                ? { kind, credMode: "new", variable: kind === "credential" ? variableNameFor(serverName, r.key || "credential") : "" }
                                : { kind },
                          )
                        }
                        options={[
                          {
                            value: "plain",
                            label: (
                              <>
                                <Braces size={12} aria-hidden="true" /> {t("mcp.settings.plain")}
                              </>
                            ),
                            disabled,
                          },
                          {
                            value: "credential",
                            label: (
                              <>
                                <KeyRound size={12} aria-hidden="true" /> {t("mcp.settings.credential")}
                              </>
                            ),
                            disabled,
                          },
                          ...(transport === "http"
                            ? [
                                {
                                  value: "sign_in" as const,
                                  label: (
                                    <>
                                      <LogIn size={12} aria-hidden="true" /> {t("mcp.settings.signIn")}
                                    </>
                                  ),
                                  disabled: disabled || (r.kind !== "sign_in" && rows.some((x) => x.kind === "sign_in")),
                                },
                              ]
                            : []),
                        ]}
                      />
                    </div>
                  </td>
                  <td data-label={t("mcp.settings.value")}>
                    {r.kind === "plain" ? (
                      <input
                        className="nj-field is-mono"
                        aria-label={t("mcp.settings.valueOf", { name })}
                        value={r.value}
                        disabled={disabled}
                        onChange={(ev) => patch(r.rid, { value: ev.target.value })}
                      />
                    ) : r.kind === "sign_in" ? (
                      <div className={styles.valueCell} data-testid="mcp-sign-in-setting">
                        <input
                          className="nj-field is-mono"
                          aria-label={t("mcp.settings.signInVariable", { name })}
                          value={r.variable}
                          disabled={disabled}
                          aria-invalid={e.variable ? true : undefined}
                          onChange={(ev) => patch(r.rid, { variable: ev.target.value })}
                        />
                        {e.variable && <p className={styles.rowError}>{said(t, e.variable)}</p>}
                        <p className={styles.lock}>
                          <Lock size={12} aria-hidden="true" />
                          {t("mcp.settings.signInNote", { product: brand.name })}
                        </p>
                      </div>
                    ) : (
                      <div className={styles.valueCell}>
                        <div className={styles.pair}>
                          <select
                            className="nj-field"
                            aria-label={t("mcp.settings.credentialSource", { name })}
                            value={r.credMode}
                            disabled={disabled}
                            onChange={(ev) =>
                              patch(r.rid, {
                                credMode: ev.target.value as SettingRow["credMode"],
                                secret: "",
                                variable:
                                  ev.target.value === "existing"
                                    ? ""
                                    : variableNameFor(serverName, r.key || "credential"),
                              })
                            }
                          >
                            <option value="new">{t("mcp.settings.newCredential")}</option>
                            <option value="existing">{t("mcp.settings.existingVariable")}</option>
                          </select>
                          {r.credMode === "new" ? (
                            <input
                              className="nj-field is-mono"
                              type="password"
                              autoComplete="new-password"
                              spellCheck={false}
                              aria-label={t("mcp.settings.newValue", { name })}
                              placeholder={t("mcp.settings.writeOnly")}
                              value={r.secret}
                              disabled={disabled}
                              aria-invalid={e.value ? true : undefined}
                              onChange={(ev) => patch(r.rid, { secret: ev.target.value })}
                            />
                          ) : (
                            <select
                              className="nj-field is-mono"
                              aria-label={t("mcp.settings.variableFor", { name })}
                              value={r.variable}
                              disabled={disabled}
                              aria-invalid={e.variable ? true : undefined}
                              onChange={(ev) => patch(r.rid, { variable: ev.target.value })}
                            >
                              <option value="">{t("mcp.settings.pickSecret")}</option>
                              {(secrets ?? []).map((s) => (
                                <option key={s.name} value={s.name}>
                                  {s.name}
                                </option>
                              ))}
                              {r.variable && !(secrets ?? []).some((s) => s.name === r.variable) && (
                                <option value={r.variable}>{t("mcp.settings.notInVariables", { name: r.variable })}</option>
                              )}
                            </select>
                          )}
                        </div>
                        {e.value && <p className={styles.rowError}>{said(t, e.value)}</p>}
                        {r.credMode === "new" && (
                          <input
                            className="nj-field is-mono"
                            aria-label={t("mcp.settings.variableName", { name })}
                            value={r.variable}
                            disabled={disabled}
                            aria-invalid={e.variable ? true : undefined}
                            onChange={(ev) => patch(r.rid, { variable: ev.target.value })}
                          />
                        )}
                        {e.variable && <p className={styles.rowError}>{said(t, e.variable)}</p>}
                        {transport === "http" && (
                          <input
                            className="nj-field is-mono"
                            aria-label={t("mcp.settings.prefixFor", { name })}
                            placeholder={t("mcp.settings.prefixHint")}
                            value={r.prefix}
                            disabled={disabled}
                            onChange={(ev) => patch(r.rid, { prefix: ev.target.value })}
                          />
                        )}
                        <p className={styles.lock}>
                          <Lock size={12} aria-hidden="true" />
                          {r.credMode === "new" ? t("mcp.settings.storedNote") : t("mcp.settings.readNote")}
                        </p>
                      </div>
                    )}
                  </td>
                  <td data-label={t("mcp.settings.deliveredAs")}>
                    <span className={styles.deliv}>
                      <span>{d.how}</span>
                      <code>{d.what}</code>
                    </span>
                  </td>
                  <td>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      aria-label={t("mcp.settings.removeName", { name })}
                      disabled={disabled}
                      onClick={() => onChange(rows.filter((x) => x.rid !== r.rid))}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className={styles.btnRow}>
        <button
          type="button"
          className={styles.ghost}
          disabled={disabled}
          onClick={() => onChange([...rows, blankRow()])}
          data-testid="mcp-add-setting"
        >
          <Plus size={14} aria-hidden="true" />
          {t("mcp.settings.add")}
        </button>
        {rows.length === 0 && (
          <span className={styles.note}>{t("mcp.settings.none")}</span>
        )}
      </div>
    </div>
  );
}
