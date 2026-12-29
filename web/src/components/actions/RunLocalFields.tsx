/** "Run a command" and "Run a script" in the wizard's What step (#2248 P3).
 *
 *  The argument list is edited one element per row. A command's first row is the PROGRAM, always
 *  fixed; every other row is a fixed text or, on a webhook from the list, ONE typed value from the
 *  delivery that becomes exactly that argument. A row marked as an option keeps the row after it
 *  fixed too (an option's value is part of the command). A script is picked from the `#!` files in
 *  the project's folder (`GET /api/actions/scripts`); the server checks the pick again at save and
 *  pins its checksum when you approve. Nothing here runs anything, and nothing decides what is
 *  allowed: the server's validation and consent lines are the authority. */
import { useEffect, useState } from "react";

import { useBrand } from "../../app/brand";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  MAPPED_TYPE_WORDS,
  RUN_ARGS_MAX,
  RUN_ENV_MAX,
  RUN_OUTPUTS_MAX,
  RUN_OUTPUT_TYPE_WORDS,
  RUN_TIMEOUT_MAX,
  errorWords,
  runArgIsOption,
  type EditorForm,
  type MappingDraft,
  type RunArgDraft,
  type RunEnvDraft,
  type RunOutputDraft,
} from "../../lib/automations";
import type { ActionScripts } from "../../types/actions";
import type { MappedType, RunOutputType } from "../../types/automations";
import type { ShapeField } from "../../types/webhooks";
import styles from "../automations/automations.module.css";
import { Seg } from "../automations/wizard/bits";
import w from "../automations/wizard/wizard.module.css";

type Update = (fn: (f: EditorForm) => EditorForm) => void;

/** Stands for "errorWords knew nothing better": never a real answer. */
const NO_WORDS = "\u0000";

export function RunLocalFields({
  form,
  update,
  f,
  listHook,
  shape,
  projects,
}: {
  form: EditorForm;
  update: Update;
  f: (name: string) => string;
  listHook: boolean;
  shape: ShapeField[];
  projects: { id: string; name: string; default_folder?: string | null }[];
}) {
  const t = useT();
  const brand = useBrand();
  const command = form.actionKind === "run_command";
  const project = projects.find((p) => p.id === form.projectId);
  const setArg = (i: number, patch: Partial<RunArgDraft>) =>
    update((x) => ({ ...x, runArgs: x.runArgs.map((a, j) => (j === i ? { ...a, ...patch } : a)) }));
  const setEnv = (i: number, patch: Partial<RunEnvDraft>) =>
    update((x) => ({ ...x, runEnv: x.runEnv.map((e, j) => (j === i ? { ...e, ...patch } : e)) }));
  const setOut = (i: number, patch: Partial<RunOutputDraft>) =>
    update((x) => ({ ...x, runOutputs: x.runOutputs.map((o, j) => (j === i ? { ...o, ...patch } : o)) }));
  const shapeList = f("run-shape");
  return (
    <div className={styles.fields} data-testid="run-local-fields">
      <datalist id={shapeList}>
        {shape
          .filter((s) => !s.path.includes("[]") && s.type !== "list" && s.type !== "object")
          .map((s) => (
            <option key={s.path} value={s.path}>
              {s.type}
            </option>
          ))}
      </datalist>
      <div className={styles.field}>
        <label className={styles.label} htmlFor={f("run-project")}>
          {t("actions.run.project")}
        </label>
        <select
          id={f("run-project")}
          className={styles.control}
          value={form.projectId}
          onChange={(e) => update((x) => ({ ...x, projectId: e.target.value, runScript: "" }))}
          data-testid="run-project"
        >
          <option value="">{t("actions.chooseProject")}</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.default_folder ? ` · ${p.default_folder}` : ""}
            </option>
          ))}
          {form.projectId && !project && <option value={form.projectId}>{form.projectId}</option>}
        </select>
        <p className={styles.hint}>
          {project?.default_folder
            ? rich(t("actions.run.startsInFolder", protect({ folder: project.default_folder })), [
                (s) => <code>{s}</code>,
              ])
            : t("actions.run.startsIn")}
        </p>
      </div>
      {!command && <ScriptPicker form={form} update={update} f={f} />}

      <div className={`${styles.field} ${styles.full}`}>
        <span className={styles.label}>
          {command ? t("actions.run.programAndArgs") : t("actions.run.extraArgs")}
        </span>
        <div data-testid="run-args">
          {command && (
            <div className={w.valueRow} data-testid="run-arg-program">
              <div className={w.valueHead}>
                <span className={styles.mono} aria-hidden="true">
                  0
                </span>
                <input
                  className={`${styles.control} ${styles.mono}`}
                  value={form.runProgram}
                  placeholder={t("actions.example.program")}
                  aria-label={t("actions.run.programLabel")}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={1024}
                  onChange={(e) => update((x) => ({ ...x, runProgram: e.target.value }))}
                  data-testid="run-program"
                />
                <span className={styles.hint}>{t("actions.run.programHint")}</span>
              </div>
            </div>
          )}
          {form.runArgs.map((a, i) => {
            const n = i + 1;
            const lockedByOption = runArgIsOption(form.runArgs[i - 1], listHook);
            const fromDelivery = !!a.map && listHook;
            return (
              <div key={i} className={w.valueRow} data-testid="run-arg">
                <div className={w.valueHead}>
                  <span className={styles.mono} aria-hidden="true">
                    {n}
                  </span>
                  {listHook && !lockedByOption && !runArgIsOption(a, listHook) && (
                    <Seg<"fixed" | "delivery">
                      label={t("actions.run.argSource", { n: String(n) })}
                      value={a.map ? "delivery" : "fixed"}
                      onChange={(v) =>
                        setArg(i, { map: v === "delivery" ? { path: "", type: "text", choices: [] } : null })
                      }
                      testId="run-arg-source"
                      options={[
                        { value: "fixed", label: t("actions.fixed") },
                        { value: "delivery", label: t("actions.fromDelivery") },
                      ]}
                    />
                  )}
                  <button
                    type="button"
                    className={w.remove}
                    aria-label={t("actions.run.argRemove", { n: String(n) })}
                    onClick={() => update((x) => ({ ...x, runArgs: x.runArgs.filter((_, j) => j !== i) }))}
                    data-testid="run-arg-remove"
                  >
                    ×
                  </button>
                </div>
                {fromDelivery ? (
                  <MapRow
                    map={a.map!}
                    list={shapeList}
                    pathLabel={t("actions.run.argPath", { n: String(n) })}
                    typeLabel={t("actions.run.argType", { n: String(n) })}
                    onChange={(map) => setArg(i, { map })}
                    testId="run-arg"
                  />
                ) : (
                  <div className={w.mapFields}>
                    <input
                      className={`${styles.control} ${styles.mono}`}
                      value={a.value}
                      aria-label={t("actions.run.argValue", { n: String(n) })}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      maxLength={1024}
                      onChange={(e) => setArg(i, { value: e.target.value })}
                      data-testid="run-arg-value"
                    />
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={a.option}
                        onChange={(e) => {
                          const on = e.target.checked;
                          update((x) => ({
                            ...x,
                            runArgs: x.runArgs.map((r, j) =>
                              j === i ? { ...r, option: on } : on && j === i + 1 ? { ...r, map: null } : r,
                            ),
                          }));
                        }}
                        data-testid="run-arg-option"
                      />
                      {t("actions.run.option")}
                    </label>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className={w.actions}>
          <button
            type="button"
            className={styles.ghost}
            disabled={form.runArgs.length >= RUN_ARGS_MAX}
            onClick={() =>
              update((x) => ({ ...x, runArgs: [...x.runArgs, { value: "", option: false, map: null }] }))
            }
            data-testid="run-arg-add"
          >
            {t("actions.run.addArg")}
          </button>
        </div>
        <p className={styles.hint}>
          {rich(
            listHook
              ? t("actions.run.argsHintDelivery", protect({ product: brand.name }))
              : t("actions.run.argsHint"),
            [(s) => <code>{s}</code>, (s) => <code>{s}</code>],
          )}
        </p>
      </div>

      <div className={`${styles.field} ${styles.full}`}>
        <span className={styles.label}>{t("actions.run.env")}</span>
        <div data-testid="run-env">
          {form.runEnv.map((e, i) => (
            <div key={i} className={w.valueRow} data-testid="run-env-row">
              <div className={w.valueHead}>
                <input
                  className={`${styles.control} ${styles.mono}`}
                  value={e.name}
                  placeholder={t("actions.example.envName")}
                  aria-label={t("actions.run.envName", { n: String(i + 1) })}
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={64}
                  onChange={(ev) => setEnv(i, { name: ev.target.value.toUpperCase() })}
                  data-testid="run-env-name"
                />
                {listHook && (
                  <Seg<"fixed" | "delivery">
                    label={t("actions.run.envSource", { n: String(i + 1) })}
                    value={e.map ? "delivery" : "fixed"}
                    onChange={(v) =>
                      setEnv(i, { map: v === "delivery" ? { path: "", type: "text", choices: [] } : null })
                    }
                    testId="run-env-source"
                    options={[
                      { value: "fixed", label: t("actions.fixed") },
                      { value: "delivery", label: t("actions.fromDelivery") },
                    ]}
                  />
                )}
                <button
                  type="button"
                  className={w.remove}
                  aria-label={t("actions.run.envRemove", { n: String(i + 1) })}
                  onClick={() => update((x) => ({ ...x, runEnv: x.runEnv.filter((_, j) => j !== i) }))}
                  data-testid="run-env-remove"
                >
                  ×
                </button>
              </div>
              {e.map && listHook ? (
                <MapRow
                  map={e.map}
                  list={shapeList}
                  pathLabel={t("actions.run.envPath", { name: e.name || String(i + 1) })}
                  typeLabel={t("actions.run.envType", { name: e.name || String(i + 1) })}
                  onChange={(map) => setEnv(i, { map })}
                  testId="run-env"
                />
              ) : (
                <input
                  className={`${styles.control} ${styles.mono}`}
                  value={e.value}
                  aria-label={t("actions.run.envValue", { n: String(i + 1) })}
                  maxLength={1024}
                  onChange={(ev) => setEnv(i, { value: ev.target.value })}
                  data-testid="run-env-value"
                />
              )}
            </div>
          ))}
        </div>
        <div className={w.actions}>
          <button
            type="button"
            className={styles.ghost}
            disabled={form.runEnv.length >= RUN_ENV_MAX}
            onClick={() => update((x) => ({ ...x, runEnv: [...x.runEnv, { name: "", value: "", map: null }] }))}
            data-testid="run-env-add"
          >
            {t("actions.run.addEnv")}
          </button>
        </div>
        <p className={styles.hint}>{t("actions.run.envHint")}</p>
      </div>

      <div className={styles.field}>
        <label className={styles.label} htmlFor={f("run-timeout")}>
          {t("actions.run.timeout")}
        </label>
        <input
          id={f("run-timeout")}
          className={styles.control}
          type="number"
          inputMode="numeric"
          min={1}
          max={RUN_TIMEOUT_MAX}
          value={Number.isFinite(form.runTimeout) ? form.runTimeout : ""}
          onChange={(e) => update((x) => ({ ...x, runTimeout: Math.trunc(Number(e.target.value)) }))}
          data-testid="run-timeout"
        />
        <p className={styles.hint}>{t("actions.run.timeoutHint", { max: String(RUN_TIMEOUT_MAX) })}</p>
      </div>

      <div className={`${styles.field} ${styles.full}`}>
        <span className={styles.label}>{t("actions.run.outputs")}</span>
        <div data-testid="run-outputs">
          {form.runOutputs.map((o, i) => (
            <div key={i} className={w.mapFields} data-testid="run-output">
              <input
                className={`${styles.control} ${styles.mono}`}
                value={o.name}
                placeholder={t("actions.example.outputName")}
                aria-label={t("actions.run.outputName", { n: String(i + 1) })}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                maxLength={32}
                onChange={(e) => setOut(i, { name: e.target.value })}
                data-testid="run-output-name"
              />
              <select
                className={styles.control}
                value={o.type}
                aria-label={t("actions.run.outputType", { n: String(i + 1) })}
                onChange={(e) => setOut(i, { type: e.target.value as RunOutputType })}
                data-testid="run-output-type"
              >
                {(Object.keys(RUN_OUTPUT_TYPE_WORDS) as RunOutputType[]).map((k) => (
                  <option key={k} value={k}>
                    {RUN_OUTPUT_TYPE_WORDS[k]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={w.remove}
                aria-label={t("actions.run.outputRemove", { n: String(i + 1) })}
                onClick={() => update((x) => ({ ...x, runOutputs: x.runOutputs.filter((_, j) => j !== i) }))}
                data-testid="run-output-remove"
              >
                ×
              </button>
            </div>
          ))}
        </div>
        <div className={w.actions}>
          <button
            type="button"
            className={styles.ghost}
            disabled={form.runOutputs.length >= RUN_OUTPUTS_MAX}
            onClick={() =>
              update((x) => ({ ...x, runOutputs: [...x.runOutputs, { name: "", type: "text" }] }))
            }
            data-testid="run-output-add"
          >
            {t("actions.run.addOutput")}
          </button>
        </div>
        <p className={styles.hint}>{t("actions.run.outputsHint")}</p>
      </div>

      <ul className={`${styles.hint} ${styles.full}`} data-testid="run-local-safety">
        <li>
          {rich(
            command ? t("actions.run.safety.shellCommand") : t("actions.run.safety.shellScript"),
            [(s) => <strong>{s}</strong>],
          )}
        </li>
        <li>
          {rich(
            command ? t("actions.run.safety.pinnedCommand") : t("actions.run.safety.pinnedScript"),
            [(s) => <strong>{s}</strong>],
          )}
        </li>
        <li>{rich(t("actions.run.safety.contained"), [(s) => <strong>{s}</strong>])}</li>
        <li data-testid="run-local-reach">
          {rich(t("actions.run.safety.reach"), [(s) => <strong>{s}</strong>])}
        </li>
      </ul>
    </div>
  );
}

function MapRow({
  map,
  list,
  pathLabel,
  typeLabel,
  onChange,
  testId,
}: {
  map: MappingDraft;
  list: string;
  /** "…: field of the delivery", the path input's name. */
  pathLabel: string;
  /** "…: read as", the type select's name. */
  typeLabel: string;
  onChange: (m: MappingDraft) => void;
  testId: string;
}) {
  const t = useT();
  return (
    <div className={w.mapFields}>
      <input
        className={`${styles.control} ${styles.mono}`}
        list={list}
        value={map.path}
        maxLength={160}
        placeholder={t("actions.example.numberPath")}
        aria-label={pathLabel}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => onChange({ ...map, path: e.target.value.trim() })}
        data-testid={`${testId}-path`}
      />
      <select
        className={styles.control}
        value={map.type}
        aria-label={typeLabel}
        onChange={(e) => onChange({ ...map, type: e.target.value as MappedType })}
        data-testid={`${testId}-type`}
      >
        {(Object.keys(MAPPED_TYPE_WORDS) as MappedType[])
          .filter((k) => k !== "choice")
          .map((k) => (
            <option key={k} value={k}>
              {MAPPED_TYPE_WORDS[k]}
            </option>
          ))}
      </select>
    </div>
  );
}

/** The `#!` files in the project's folder, read when the project is chosen. A pick that is not in
 *  the list (a saved automation's, or a file since removed) stays visible, so nothing is silently
 *  changed. */
function ScriptPicker({ form, update, f }: { form: EditorForm; update: Update; f: (n: string) => string }) {
  const t = useT();
  const [read, setRead] = useState<{ project: string; scripts: ActionScripts | null; error: Said }>({
    project: "",
    scripts: null,
    error: "",
  });
  const projectId = form.projectId;
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    api.actionScripts(projectId).then(
      (got) => live && setRead({ project: projectId, scripts: got, error: "" }),
      (e: unknown) => {
        if (!live) return;
        const words = errorWords(e, NO_WORDS);
        setRead({
          project: projectId,
          scripts: null,
          error: words === NO_WORDS ? keep("actions.script.listFailed") : words,
        });
      },
    );
    return () => {
      live = false;
    };
  }, [projectId]);
  const current: { scripts: ActionScripts | null; error: Said } =
    read.project === projectId ? read : { scripts: null, error: "" };
  const listed = current.scripts?.scripts ?? [];
  const kept = form.runScript && !listed.some((s) => s.path === form.runScript);
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={f("run-script")}>
        {t("actions.script.label")}
      </label>
      <select
        id={f("run-script")}
        className={`${styles.control} ${styles.mono}`}
        value={form.runScript}
        disabled={!projectId}
        onChange={(e) => update((x) => ({ ...x, runScript: e.target.value }))}
        data-testid="run-script"
      >
        <option value="">
          {!projectId
            ? t("actions.script.projectFirst")
            : current.scripts
              ? listed.length
                ? t("actions.script.choose")
                : t("actions.script.none")
              : current.error
                ? t("actions.script.failedOption")
                : t("actions.script.reading")}
        </option>
        {listed.map((s) => (
          <option key={s.path} value={s.path}>
            {s.path}
          </option>
        ))}
        {kept && <option value={form.runScript}>{form.runScript}</option>}
      </select>
      {current.error ? (
        <p className={styles.hint} role="alert" data-testid="run-script-error">
          {said(t, current.error)}
        </p>
      ) : (
        <p className={styles.hint}>
          {rich(
            current.scripts?.truncated ? t("actions.script.hintTruncated") : t("actions.script.hint"),
            [(s) => <code>{s}</code>],
          )}
        </p>
      )}
    </div>
  );
}
