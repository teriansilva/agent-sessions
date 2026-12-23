import { useId, useRef, useState } from "react";
import { FileKey } from "lucide-react";
import { useBrand } from "../../app/brand";
import { t as tr } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { SharedVariable } from "../../types/variables";
import type { SecretMode, VariableDraft } from "./variableDraft";
import { AccessLog } from "./AccessLog";
import { formatSize, SECRET_FILE_MAX } from "./secretFile";
import buttons from "../ui/actionButton.module.css";
import styles from "../../routes/Variables.module.css";

// Labels are getters: read when shown, so they follow the language (#2614).
const MODES: { mode: SecretMode; readonly label: string }[] = [
  { mode: "single", get label() { return tr("variables.secret.mode.single"); } },
  { mode: "multi", get label() { return tr("variables.secret.mode.multi"); } },
  { mode: "file", get label() { return tr("variables.secret.mode.file"); } },
];

/** A secret's value, file, agent access, bound projects and access log (#1786). Every value
 *  stays write-only: a stored secret or file is never shown, and nothing here downloads one. */
export function SecretSection({ draft, original, editing, disabled, projects, onChange, onFile }: {
  draft: VariableDraft;
  original?: SharedVariable;
  editing: boolean;
  disabled: boolean;
  projects: { id: string; name: string }[];
  onChange: (patch: Partial<VariableDraft>) => void;
  onFile: (file: File | null) => void;
}) {
  const t = useT();
  const brand = useBrand();
  const valueId = useId();
  const projectsId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [refusal, setRefusal] = useState<Said>("");
  const names = new Map(projects.map(p => [p.id, p.name]));
  const choose = (file: File | undefined) => {
    setRefusal("");
    if (!file) return;
    // A refused choice also drops any file chosen before it: Save never uploads a file the
    // latest choice did not confirm (Hermes on #1803).
    const refuse = (why: Said) => { onFile(null); onChange({ fileName: "", fileSize: 0 }); setRefusal(why); };
    if (file.size === 0) { refuse(keep("variables.secret.fileEmpty")); return; }
    if (file.size > SECRET_FILE_MAX) {
      refuse(keep("variables.secret.fileTooBig", { size: formatSize(file.size), max: formatSize(SECRET_FILE_MAX) }));
      return;
    }
    onFile(file);
    onChange({ fileName: file.name, fileSize: file.size });
  };
  // A binding to a project the picker no longer lists (deleted or archived) still counts and must
  // stay removable, so it is offered too, named for what it is. Re-ticking one is refused.
  const unlisted = (original?.projects ?? []).filter(id => !names.has(id));
  const choices = [...projects, ...unlisted.map(id => ({ id, name: t("variables.secret.unlistedProject", { id }) }))];
  const scopeNames = draft.projects.map(id => names.get(id) ?? id);
  const stored = original?.kind === "secret_file" ? original.file : undefined;
  return <div className={styles.valueSection}>
    {!editing && <div className={styles.field} role="group" aria-labelledby={`${valueId}-type`}>
      <span id={`${valueId}-type`}>{t("variables.secret.type")}</span>
      <div className={styles.seg}>
        {MODES.map(m => <button key={m.mode} type="button" className={styles.segOption} aria-pressed={draft.secretMode === m.mode} disabled={disabled}
          onClick={() => { onFile(null); onChange({ secretMode: m.mode, kind: m.mode === "file" ? "secret_file" : "secret", value: "", fileName: "", fileSize: 0 }); }}>{m.label}</button>)}
      </div>
    </div>}

    {draft.kind === "secret" && <label className={styles.check}><input type="checkbox" disabled={disabled} checked={draft.storeValue} onChange={e => onChange({ storeValue: e.target.checked })} /> {t("variables.form.storeGlobal")}</label>}
    {draft.kind === "secret" && !draft.storeValue && <p className={styles.help}>{editing && original?.set ? t("variables.secret.removeStored") : t("variables.secret.noValue")}</p>}

    {draft.kind === "secret_file" ? <div className={styles.field}>
      <span id={`${valueId}-file`}>{t("variables.secret.file")}</span>
      <div className={`${styles.drop} ${dragging ? styles.dropActive : ""} ${original?.needs_reentry ? styles.dropBroken : ""}`}
        onDragOver={e => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); if (!disabled) choose(e.dataTransfer.files?.[0]); }}>
        <FileKey size={16} aria-hidden="true" />
        <div className={styles.dropText}>
          {draft.fileName ? <>
            <div className={styles.fileName}>{draft.fileName}</div>
            <div className={styles.fileMeta}>{t("variables.secret.ready", { size: formatSize(draft.fileSize) })}</div>
          </> : stored ? <>
            <div className={styles.fileName}>{stored.name}</div>
            <div className={styles.fileMeta}>{original?.needs_reentry
              ? t("variables.secret.fileReentry")
              : t("variables.common.storedSize", { size: formatSize(stored.size) })}</div>
          </> : <>
            <div className={styles.fileName}>{t("variables.secret.drop")}</div>
            <div className={styles.fileMeta}>{t("variables.secret.dropMeta", { max: formatSize(SECRET_FILE_MAX) })}</div>
          </>}
        </div>
        <button type="button" className={buttons.ghost} disabled={disabled} onClick={() => fileInput.current?.click()}>
          {stored || draft.fileName
            ? original?.needs_reentry
              ? t("variables.secret.uploadAgain")
              : t("variables.secret.replace")
            : t("variables.secret.choose")}
        </button>
        <input ref={fileInput} type="file" hidden aria-labelledby={`${valueId}-file`} onChange={e => { choose(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      {refusal && <div className={styles.error} role="alert">{said(t, refusal)}</div>}
      <small>{t("variables.secret.fileNote")}</small>
    </div> : draft.storeValue && <label className={styles.field}>
      <span id={`${valueId}-value`}>{editing ? t("variables.form.replacement") : t("variables.form.globalValue")}</span>
      {draft.secretMode === "multi"
        ? <textarea aria-labelledby={`${valueId}-value`} rows={6} spellCheck={false} autoComplete="off" value={draft.value} onChange={e => onChange({ value: e.target.value })} />
        : <input aria-labelledby={`${valueId}-value`} type="password" autoComplete="new-password" value={draft.value} onChange={e => onChange({ value: e.target.value })} />}
      <small>{editing ? t("variables.secret.keepBlank") : draft.secretMode === "multi" ? t("variables.secret.pasteWhole") : t("variables.secret.writeOnly")}</small>
    </label>}

    <div className={styles.access}>
      <button type="button" role="switch" aria-checked={draft.agentAccess} aria-labelledby={`${valueId}-access`} aria-describedby={`${valueId}-access-help`}
        className={styles.switch} disabled={disabled} onClick={() => onChange({ agentAccess: !draft.agentAccess })} />
      <div>
        <b id={`${valueId}-access`} className={styles.accessTitle}>{draft.agentAccess ? t("variables.secret.accessOn") : t("variables.secret.accessOff")}</b>
        <p id={`${valueId}-access-help`} className={styles.help}>
          {draft.agentAccess
            ? scopeNames.length
              ? t("variables.secret.accessScoped", { projects: scopeNames.join(", "), product: brand.name })
              : t("variables.secret.accessUnbound")
            : t("variables.secret.accessNone")}
        </p>
        {draft.agentAccess && <div className={styles.warn}>{t("variables.secret.bypassWarn")}</div>}
      </div>
    </div>

    {choices.length > 0 && <fieldset className={styles.projects} aria-labelledby={projectsId}>
      <legend id={projectsId}>{t("variables.secret.projects")}</legend>
      {choices.map(p => <label key={p.id} className={styles.check}>
        <input type="checkbox" disabled={disabled} checked={draft.projects.includes(p.id)}
          onChange={e => onChange({ projects: e.target.checked ? [...draft.projects, p.id].sort() : draft.projects.filter(id => id !== p.id) })} /> {p.name}
      </label>)}
    </fieldset>}

    {editing && original?.id && <AccessLog vid={original.id} projectNames={names} />}
  </div>;
}
