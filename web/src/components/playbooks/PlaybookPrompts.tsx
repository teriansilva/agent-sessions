/** Direct, retained instructions. Import and comparison only change the unsaved bundle. */
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import type { Template } from "../../types/api";
import type { DirectPrompt, PromptComparison, Variable } from "./playbookDraft";
import { freshId } from "./playbookDraft";
import { PlaybookDialog } from "./PlaybookDialog";
import { useFieldError } from "./playbookValidation";
import { errorSaid } from "./usePlaybooks";
import buttons from "../ui/actionButton.module.css";
import styles from "./playbookPrompts.module.css";
import { useBrand } from "../../app/brand";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";

function PromptField({
  label,
  value,
  field,
  onChange,
  multiline = false,
}: {
  label: string;
  value: string;
  field: string;
  onChange: (value: string) => void;
  multiline?: boolean;
}) {
  const id = useId();
  const error = useFieldError(field);
  const props = {
    id,
    value,
    "data-field": field,
    "aria-invalid": !!error,
    "aria-describedby": error ? `${id}-error` : undefined,
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => onChange(event.target.value),
  };
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      {multiline ? <textarea {...props} rows={5} /> : <input {...props} />}
      {error && (
        <p id={`${id}-error`} className={styles.error}>
          {error}
        </p>
      )}
    </div>
  );
}

type Dialog =
  | { kind: "import"; replace?: string }
  | { kind: "compare"; id: string; result?: PromptComparison }
  | { kind: "remove"; id: string };

export function PlaybookPrompts({
  prompts,
  variables,
  limit,
  field,
  onChange,
}: {
  prompts: DirectPrompt[];
  variables: Variable[];
  limit: number;
  field: string;
  onChange: (prompts: DirectPrompt[]) => void;
}) {
  const t = useT();
  const brand = useBrand();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [selected, setSelected] = useState("");
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [notice, setNotice] = useState<Said>("");
  const inputId = useId();
  const busyRef = useRef(false);
  const epoch = useRef(0);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const latest = useRef({ prompts, variables, onChange });
  useLayoutEffect(() => {
    latest.current = { prompts, variables, onChange };
  });
  useEffect(
    () => () => {
      epoch.current++;
    },
    [],
  );
  const template = templates.find((tpl) => tpl.id === selected);
  const nonSecret = variables.filter((v) => v.kind !== "secret");
  const signature = () =>
    JSON.stringify([latest.current.prompts, latest.current.variables]);
  const select = (id: string) => {
    setSelected(id);
    setBindings({});
    setError("");
  };
  function close() {
    epoch.current++;
    busyRef.current = false;
    setBusy(false);
    setDialog(null);
    setError("");
  }
  async function request<T>(run: () => Promise<T>, apply: (result: T) => void) {
    if (busyRef.current) return;
    const mine = ++epoch.current,
      expected = signature();
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await run();
      if (mine !== epoch.current) return;
      if (expected !== signature()) {
        setError(keep("playbookEditor.prompts.draftChanged"));
        return;
      }
      apply(result);
    } catch (cause) {
      if (mine === epoch.current) setError(errorSaid(cause));
    } finally {
      if (mine === epoch.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }
  function openImport(button: HTMLElement, replace?: string) {
    if (!replace || !dialog) setTrigger(button);
    setDialog({ kind: "import", replace });
    setTemplates([]);
    setSelected("");
    setBindings({});
    void request(api.templates, (result) => {
      setTemplates(result.templates);
      const source = latest.current.prompts.find((p) => p.id === replace)
        ?.source?.id;
      if (source && result.templates.some((tpl) => tpl.id === source))
        setSelected(source);
    });
  }
  function compare(button: HTMLElement, prompt: DirectPrompt) {
    setTrigger(button);
    setDialog({ kind: "compare", id: prompt.id });
    void request(
      () => api.compareStepPrompt(prompt, variables),
      (result) => setDialog({ kind: "compare", id: prompt.id, result }),
    );
  }
  function importTemplate() {
    if (!template || template.fields.some((f) => !bindings[f.name])) {
      setError(keep("playbookEditor.prompts.chooseTemplate"));
      return;
    }
    const replace = dialog?.kind === "import" ? dialog.replace : undefined;
    void request(
      () =>
        api.importStepPrompt(
          template.id,
          template.updated_at,
          bindings,
          variables,
        ),
      (result) => {
        const current = latest.current;
        current.onChange(
          replace
            ? current.prompts.map((p) =>
                p.id === replace ? { ...result.prompt, id: p.id } : p,
              )
            : [...current.prompts, result.prompt],
        );
        setNotice(keep("playbookEditor.prompts.copied"));
        close();
      },
    );
  }
  function confirm() {
    if (!dialog) return;
    if (dialog.kind === "import") {
      importTemplate();
      return;
    }
    if (dialog.kind === "remove") {
      onChange(prompts.filter((p) => p.id !== dialog.id));
      close();
      return;
    }
    const result = dialog.result;
    if (result?.state === "changed" && result.candidate) {
      onChange(
        prompts.map((p) => (p.id === dialog.id ? result.candidate! : p)),
      );
      setNotice(keep("playbookEditor.prompts.adopted"));
    }
    close();
  }
  function move(index: number, direction: -1 | 1) {
    const next = [...prompts];
    [next[index], next[index + direction]] = [
      next[index + direction],
      next[index],
    ];
    onChange(next);
  }
  const comparison = dialog?.kind === "compare" ? dialog.result : undefined;
  return (
    <div className={styles.prompts} data-field={field} tabIndex={-1}>
      <p>{t("playbookEditor.prompts.intro")}</p>
      {notice && <p role="status">{said(t, notice)}</p>}
      {prompts.map((prompt, index) => (
        <section
          key={prompt.id}
          aria-label={t("playbookEditor.prompts.section", { n: String(index + 1) })}
          className={styles.prompt}
        >
          <h4>
            {prompt.source
              ? t("playbookEditor.prompts.headingCopy", { n: String(index + 1) })
              : t("playbookEditor.prompts.headingManual", { n: String(index + 1) })}
          </h4>
          <PromptField
            label={t("playbookEditor.prompts.titleField", { n: String(index + 1) })}
            value={prompt.title}
            field={`${field}[${index}].title`}
            onChange={(title) =>
              onChange(
                prompts.map((p) => (p.id === prompt.id ? { ...p, title } : p)),
              )
            }
          />
          <PromptField
            label={t("playbookEditor.prompts.bodyField", { n: String(index + 1) })}
            value={prompt.body}
            multiline
            field={`${field}[${index}].body`}
            onChange={(body) =>
              onChange(
                prompts.map((p) => (p.id === prompt.id ? { ...p, body } : p)),
              )
            }
          />
          {prompt.source && (
            <>
              <p>
                {t("playbookEditor.prompts.copiedFrom", {
                  name: prompt.source.template.name,
                })}
              </p>
              <details data-field={`${field}[${index}].source`} tabIndex={-1}>
                <summary>{t("playbookEditor.prompts.retained")}</summary>
                <p>
                  {rich(
                    t(
                      "playbookEditor.prompts.revision",
                      protect({ revision: prompt.source.revision.slice(0, 12) }),
                    ),
                    [(x) => <code>{x}</code>],
                  )}
                </p>
                <pre>{prompt.source.template.body}</pre>
                <ul>
                  {Object.entries(prompt.source.bindings).map(
                    ([name, alias]) => (
                      <li
                        key={name}
                        data-field={`${field}[${index}].source.bindings.${name}`}
                        tabIndex={-1}
                      >
                        {name} → {alias}
                      </li>
                    ),
                  )}
                </ul>
              </details>
              <button
                type="button"
                className={buttons.ghost}
                onClick={(e) => compare(e.currentTarget, prompt)}
              >
                {t("playbookEditor.prompts.compare", { n: String(index + 1) })}
              </button>
              <button
                type="button"
                className={buttons.ghost}
                onClick={(e) => openImport(e.currentTarget, prompt.id)}
              >
                {t("playbookEditor.prompts.remap", { n: String(index + 1) })}
              </button>
            </>
          )}
          <div className={styles.actions}>
            {([-1, 1] as const).map((direction) => (
              <button
                type="button"
                key={direction}
                className={buttons.ghost}
                disabled={
                  index + direction < 0 || index + direction >= prompts.length
                }
                onClick={() => move(index, direction)}
              >
                {direction < 0
                  ? t("playbookEditor.prompts.moveUp", { n: String(index + 1) })
                  : t("playbookEditor.prompts.moveDown", { n: String(index + 1) })}
              </button>
            ))}
            <button
              type="button"
              className={buttons.ghost}
              onClick={(e) => {
                setTrigger(e.currentTarget);
                setDialog({ kind: "remove", id: prompt.id });
              }}
            >
              {t("playbookEditor.prompts.removeN", { n: String(index + 1) })}
            </button>
          </div>
        </section>
      ))}
      <div className={styles.actions}>
        <button
          type="button"
          className={buttons.ghost}
          disabled={prompts.length >= limit}
          onClick={() =>
            onChange([
              ...prompts,
              { id: freshId("prompt"), title: t("playbookEditor.prompts.newTitle"), body: "" },
            ])
          }
        >
          {t("playbookEditor.prompts.addManual")}
        </button>
        <button
          type="button"
          className={buttons.ghost}
          disabled={prompts.length >= limit}
          onClick={(e) => openImport(e.currentTarget)}
        >
          {t("playbookEditor.prompts.import")}
        </button>
      </div>
      {!limit && <p>{t("playbookEditor.prompts.unavailable")}</p>}
      {!!limit && (
        <p>{t("playbookEditor.prompts.formatNote", { product: brand.name })}</p>
      )}
      {dialog && (
        <PlaybookDialog
          tag={t("playbookEditor.prompts.tag")}
          title={
            dialog.kind === "import"
              ? t("playbookEditor.prompts.import")
              : dialog.kind === "remove"
                ? t("playbookEditor.prompts.removeTitle")
                : t("playbookEditor.prompts.compareTitle")
          }
          busy={busy}
          returnFocusTo={trigger}
          onCancel={close}
          onConfirm={confirm}
          confirmLabel={
            dialog.kind === "import"
              ? t("playbookEditor.prompts.copyIntoDraft")
              : dialog.kind === "remove"
                ? t("playbookEditor.prompts.remove")
                : comparison?.candidate
                  ? t("playbookEditor.prompts.adopt")
                  : t("playbookEditor.prompts.keepCopy")
          }
        >
          <div className={styles.prompts}>
            {error && (
              <p role="alert" className={styles.error}>
                {said(t, error)}
              </p>
            )}
            {busy && <p role="status">{t("playbookEditor.prompts.loading")}</p>}
            {dialog.kind === "remove" && (
              <p>{t("playbookEditor.prompts.removeBody")}</p>
            )}
            {dialog.kind === "import" && (
              <>
                <p>{t("playbookEditor.prompts.importBody")}</p>
                <div className={styles.field}>
                  <label htmlFor={`${inputId}-template`}>{t("playbookEditor.prompts.template")}</label>
                  <select
                    id={`${inputId}-template`}
                    value={selected}
                    disabled={busy}
                    onChange={(e) => select(e.target.value)}
                  >
                    <option value="">{t("playbookEditor.prompts.chooseTemplateOption")}</option>
                    {templates.map((tpl) => (
                      <option
                        key={tpl.id}
                        value={tpl.id}
                        disabled={
                          tpl.images.length > 0 ||
                          tpl.fields.some((f) => f.kind === "secret")
                        }
                      >
                        {tpl.images.length
                          ? t("playbookEditor.prompts.imagesUnsupported", { name: tpl.name })
                          : tpl.fields.some((f) => f.kind === "secret")
                            ? t("playbookEditor.prompts.secretUnsupported", { name: tpl.name })
                            : tpl.name}
                      </option>
                    ))}
                  </select>
                </div>
                {!busy && !templates.length && (
                  <p>
                    {rich(t("playbookEditor.prompts.noTemplates"), [
                      (x) => (
                        <Link to="/templates" onClick={close}>
                          {x}
                        </Link>
                      ),
                    ])}
                  </p>
                )}
                {template && (
                  <>
                    <pre>{template.body}</pre>
                    {template.fields.map((f) => (
                      <div key={f.name} className={styles.field}>
                        <label htmlFor={`${inputId}-${f.name}`}>
                          {f.required
                            ? t("playbookEditor.prompts.inputForRequired", { name: f.label || f.name })
                            : t("playbookEditor.prompts.inputFor", { name: f.label || f.name })}
                        </label>
                        <select
                          id={`${inputId}-${f.name}`}
                          value={bindings[f.name] ?? ""}
                          disabled={busy}
                          onChange={(e) =>
                            setBindings({
                              ...bindings,
                              [f.name]: e.target.value,
                            })
                          }
                        >
                          <option value="">{t("playbookEditor.prompts.chooseInput")}</option>
                          {nonSecret.map((v) => (
                            <option key={v.name} value={v.name}>
                              {v.label || v.name} ({v.type ?? "text"})
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                    {!!template.fields.length && !nonSecret.length && (
                      <p>{t("playbookEditor.prompts.addInputsFirst")}</p>
                    )}
                    {dialog.replace && (
                      <p>{t("playbookEditor.prompts.replaceNote")}</p>
                    )}
                  </>
                )}
              </>
            )}
            {dialog.kind === "compare" && comparison && (
              <>
                <p>
                  {comparison.state === "deleted"
                    ? t("playbookEditor.prompts.sourceDeleted")
                    : comparison.state === "current"
                      ? t("playbookEditor.prompts.sourceCurrent")
                      : t("playbookEditor.prompts.sourceChanged")}
                </p>
                <h3>{t("playbookEditor.prompts.workflowCopy")}</h3>
                <p>{comparison.retained.title}</p>
                <pre>{comparison.retained.body}</pre>
                <ul>
                  {comparison.retained.source?.template.fields.map((f) => (
                    <li key={f.name}>
                      {f.required
                        ? t("playbookEditor.prompts.mappingRequired", {
                            field: f.label || f.name,
                            input: comparison.retained.source!.bindings[f.name],
                          })
                        : t("playbookEditor.prompts.mappingOptional", {
                            field: f.label || f.name,
                            input: comparison.retained.source!.bindings[f.name],
                          })}
                    </li>
                  ))}
                </ul>
                {comparison.candidate && (
                  <>
                    <h3>{t("playbookEditor.prompts.currentSource")}</h3>
                    <p>{comparison.candidate.title}</p>
                    <pre>{comparison.candidate.body}</pre>
                    <ul>
                      {comparison.candidate.source?.template.fields.map((f) => (
                        <li key={f.name}>
                          {f.required
                            ? t("playbookEditor.prompts.mappingRequired", {
                                field: f.label || f.name,
                                input: comparison.candidate!.source!.bindings[f.name],
                              })
                            : t("playbookEditor.prompts.mappingOptional", {
                                field: f.label || f.name,
                                input: comparison.candidate!.source!.bindings[f.name],
                              })}
                        </li>
                      ))}
                    </ul>
                    <p>{t("playbookEditor.prompts.adoptNote")}</p>
                  </>
                )}
                {comparison.reason && (
                  <p className={styles.error}>{comparison.reason}</p>
                )}
                {comparison.state === "changed" && !comparison.candidate && (
                  <button
                    type="button"
                    className={buttons.ghost}
                    onClick={(e) => openImport(e.currentTarget, dialog.id)}
                  >
                    {t("playbookEditor.prompts.chooseSource")}
                  </button>
                )}
              </>
            )}
          </div>
        </PlaybookDialog>
      )}
    </div>
  );
}
