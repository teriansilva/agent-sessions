/** Project → General (#2143): identity (name, colour, default project), folders (default folder,
 *  adopted folders, adopt one more) and archive / delete. The same calls Settings → Projects' row
 *  made (#361, #448, #615, #1187); the controls are NIGHTJAR's (`Field`, `Switch`, plates). */
import { Archive, ArchiveRestore, Plus, Star, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useConfigRefresh } from "../../app/config";
import { FolderPickerModal } from "../../components/FolderPickerModal";
import { ProjectColorPicker } from "../../components/ProjectColorPicker";
import { Field, Switch } from "../../components/hud/Controls";
import { Callsign, Panel } from "../../components/hud/Panel";
import { ConfirmDialog } from "../../components/templates/ConfirmDialog";
import action from "../../components/ui/actionButton.module.css";
import { api, ApiError } from "../../lib/api";
import { shortCwd } from "../../lib/format";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { ProjectPickerEntity } from "../../lib/projectPickerStore";
import { PROJECTS_PATH } from "../../lib/routes";
import type { ProjectArchiveReport } from "../../types/api";
import { BulkReport } from "./ProjectBits";
import { ProjectRouting } from "./ProjectRouting";
import { useDiscoveredFolders, type ProjectRoster } from "./projectsData";
import styles from "./projects.module.css";

function errMessage(e: unknown, fallback: Said): Said {
  // Folder-adoption conflicts (409) carry the server's detail (which project owns the folder):
  // shown verbatim instead of a generic line.
  return e instanceof ApiError && e.message ? e.message : fallback;
}

type Patch = { name?: string; color?: string; folders?: string[]; default_folder?: string };

export function ProjectGeneral({
  entity,
  starred,
  roster,
}: {
  entity: ProjectPickerEntity;
  starred: boolean;
  roster: ProjectRoster;
}) {
  const t = useT();
  const navigate = useNavigate();
  const refreshConfig = useConfigRefresh();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [name, setName] = useState(entity.name);
  const [syncedName, setSyncedName] = useState(entity.name);
  if (entity.name !== syncedName) {
    // The counted list can arrive after editing started on the initial project details.
    if (name === syncedName || name.trim() === entity.name) setName(entity.name);
    setSyncedName(entity.name);
  }
  // Default project (#615 Phase 2): optimistic with rollback, then a config refresh — New session
  // reads it from the shared config. Switching it off clears the preference (the first project is
  // then used, as before the pref existed).
  const [isDefault, setIsDefault] = useState(starred);
  const [syncedStarred, setSyncedStarred] = useState(starred);
  if (starred !== syncedStarred) {
    setSyncedStarred(starred);
    setIsDefault(starred);
  }
  const [folderSel, setFolderSel] = useState("");
  const [picking, setPicking] = useState<HTMLElement | null>(null);
  const [report, setReport] = useState<ProjectArchiveReport | null>(null);
  const [confirming, setConfirming] = useState<HTMLElement | null>(null);
  const [deleting, setDeleting] = useState(false);

  const sessions = roster.counts?.get(entity.id);
  const archiveImpact = sessions === undefined
    ? t("projects.general.archiveImpact", { name: entity.name })
    : t("projects.general.archiveImpactCount", { name: entity.name, count: sessions, n: String(sessions) });
  // Only re-read discovery if the adopted paths change. The roster includes archived owners.
  const folders = useDiscoveredFolders(JSON.stringify(entity.folders));
  const adoptable = useMemo(() => {
    const adopted = new Set(roster.data?.flatMap((e) => e.folders));
    return (folders.data ?? []).map((f) => f.cwd).filter((c) => !adopted.has(c));
  }, [folders.data, roster.data]);

  const patch = async (body: Patch) => {
    setBusy(true);
    setError(null);
    try {
      await api.patchProject(entity.id, body);
      await roster.reload();
      return true;
    } catch (e) {
      setError(errMessage(e, keep("projects.general.updateFailed")));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const saveName = async () => {
    const next = name.trim();
    if (!next || next === entity.name) {
      setName(entity.name);
      return;
    }
    await patch({ name: next });
  };
  const chooseDefault = (on: boolean) => {
    const prev = isDefault;
    setIsDefault(on);
    setError(null);
    api
      .setPrefs({ default_project_id: on ? entity.id : "" })
      .then(() => refreshConfig())
      .catch(() => {
        setIsDefault(prev);
        setError(keep("projects.general.defaultFailed"));
      });
  };
  const runBulk = async (archive: boolean) => {
    setError(null);
    setBusy(true);
    try {
      setReport(archive ? await api.archiveProject(entity.id) : await api.unarchiveProject(entity.id));
      await roster.reload();
    } catch (e) {
      setError(errMessage(e, keep("projects.general.updateFailed")));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setError(null);
    setDeleting(true);
    try {
      await api.deleteProject(entity.id);
      navigate(PROJECTS_PATH, { replace: true });
    } catch (e) {
      setError(errMessage(e, keep("projects.general.deleteFailed")));
      setDeleting(false);
      setConfirming(null);
    }
  };
  const nameDirty = name.trim() !== entity.name && name.trim() !== "";

  return (
    <div className={styles.body}>
      {error && (
        <p className="nj-error" role="alert" data-testid="project-error">
          {said(t, error)}
        </p>
      )}
      {report && (
        <BulkReport
          report={report}
          onRetry={() => void runBulk(report.archived)}
          retryDisabled={busy || (report.archived && sessions === undefined)}
          onDismiss={() => setReport(null)}
        />
      )}
      <div className={styles.cols}>
        <Panel tone="quiet" className={styles.panel} aria-labelledby="identity-h">
          <Callsign as="h2" id="identity-h" title={t("projects.general.identity")} />
          <form
            className={styles.inline}
            onSubmit={(e) => {
              e.preventDefault();
              void saveName();
            }}
          >
            <Field
              label={t("projects.general.name")}
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setName(entity.name);
              }}
              aria-label={t("projects.general.nameLabel", { name: entity.name })}
            />
            {nameDirty && (
              <button type="submit" className={action.ghost} disabled={busy}>
                {t("projects.general.saveName")}
              </button>
            )}
          </form>
          <div className={styles.fieldBlock}>
            <span className="nj-label" id="colour-label">
              {t("projects.general.colour")}
            </span>
            <ProjectColorPicker
              label={t("projects.general.colourLabel", { name: entity.name })}
              value={entity.color}
              disabled={busy}
              onChange={(color) => void patch({ color })}
            />
            <p className="nj-hint">{t("projects.general.colourHint")}</p>
          </div>
          <div className={styles.sep} />
          <div className={styles.setRow}>
            <div>
              <p className={styles.setTitle}>
                <Star size={14} aria-hidden="true" className={styles.star} /> {t("projects.general.defaultProject")}
              </p>
              <p className={styles.text}>{t("projects.general.defaultProjectBody")}</p>
            </div>
            <Switch
              checked={isDefault}
              onChange={chooseDefault}
              label={t("projects.general.defaultProject")}
              disabled={busy || entity.archived}
              testId="project-default-switch"
            />
          </div>
        </Panel>

        <Panel tone="quiet" className={styles.panel} aria-labelledby="folders-h">
          <Callsign
            as="h2"
            id="folders-h"
            title={t("projects.general.folders")}
            value={t("projects.general.adopted", { n: String(entity.folders.length) })}
          />
          <div className={styles.fieldBlock}>
            <span className="nj-label">{t("projects.general.defaultFolder")}</span>
            <div className={styles.inline}>
              {entity.default_folder ? (
                <span className={styles.pathBox} title={entity.default_folder}>
                  {shortCwd(entity.default_folder)}
                </span>
              ) : (
                <span className={`${styles.pathBox} ${styles.warn}`}>{t("projects.general.noDefaultFolder")}</span>
              )}
              <button
                type="button"
                className={action.ghost}
                disabled={busy}
                onClick={(e) => setPicking(e.currentTarget)}
                aria-label={
                  entity.default_folder
                    ? t("projects.general.changeDefaultLabel", { name: entity.name })
                    : t("projects.general.setDefaultLabel", { name: entity.name })
                }
              >
                {entity.default_folder ? t("projects.general.choose") : t("projects.general.setFolder")}
              </button>
            </div>
            <p className="nj-hint">{t("projects.general.defaultFolderHint")}</p>
          </div>
          <div className={styles.fieldBlock}>
            <span className="nj-label">{t("projects.general.folders")}</span>
            {entity.folders.length === 0 ? (
              <p className={styles.quiet}>{t("projects.general.noFolders")}</p>
            ) : (
              <ul className={styles.folderChips} aria-label={t("projects.general.foldersOf", { name: entity.name })}>
                {entity.folders.map((f) => (
                  <li key={f} className="nj-chip" title={f}>
                    {f === entity.default_folder && (
                      <Star size={12} fill="currentColor" className={styles.star} aria-label={t("projects.general.defaultFolderMark")} />
                    )}
                    {shortCwd(f)}
                    <button
                      type="button"
                      className={styles.chipX}
                      aria-label={t("projects.general.release", { folder: f, name: entity.name })}
                      disabled={busy}
                      onClick={() => void patch({ folders: entity.folders.filter((x) => x !== f) })}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {adoptable.length > 0 && (
            <div className={styles.inline}>
              <Field
                as="select"
                label={t("projects.general.addFolder")}
                mono
                aria-label={t("projects.general.adoptLabel", { name: entity.name })}
                value={folderSel}
                disabled={busy}
                onChange={(e) => setFolderSel(e.target.value)}
              >
                <option value="">{t("projects.general.chooseFolder")}</option>
                {adoptable.map((c) => (
                  <option key={c} value={c}>
                    {shortCwd(c)}
                  </option>
                ))}
              </Field>
              <button
                type="button"
                className={`${action.ghost} ${styles.alignEnd}`}
                disabled={busy || !adoptable.includes(folderSel)}
                onClick={() =>
                  void patch({ folders: [...entity.folders, folderSel] }).then((ok) => ok && setFolderSel(""))
                }
              >
                <Plus size={14} aria-hidden="true" /> {t("projects.general.add")}
              </button>
            </div>
          )}
          <p className={styles.text}>{t("projects.general.foldersBody")}</p>
        </Panel>
      </div>

      <ProjectRouting entity={entity} onChanged={roster.reload} />

      <Panel tone="quiet" className={styles.panel} aria-labelledby="danger-h">
        <Callsign as="h2" id="danger-h" title={t("projects.general.danger")} />
        <div className={styles.setRow}>
          <div>
            <p className={styles.setTitle}>
              {entity.archived ? t("projects.general.unarchive") : t("projects.general.archive")}
            </p>
            <p className={styles.text}>
              {entity.archived ? t("projects.general.bringsBack", { name: entity.name }) : (
                <>
                  {t("projects.general.archiveBody", { impact: archiveImpact })}
                  {sessions === undefined && (
                    <>
                      {" "}
                      {roster.error ? t("projects.general.retryCount") : t("projects.general.waitCount")}
                    </>
                  )}
                </>
              )}
            </p>
          </div>
          <button
            type="button"
            className={action.ghost}
            disabled={busy || (!entity.archived && sessions === undefined)}
            aria-label={
              entity.archived
                ? t("projects.general.unarchiveLabel", { name: entity.name })
                : t("projects.general.archiveLabel", { name: entity.name })
            }
            onClick={() => void runBulk(!entity.archived)}
          >
            {entity.archived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}
            {entity.archived ? t("projects.general.unarchive") : t("projects.general.archive")}
          </button>
        </div>
        <div className={styles.sep} />
        <div className={styles.setRow}>
          <div>
            <p className={styles.setTitle}>{t("projects.general.delete")}</p>
            <p className={styles.text}>{t("projects.general.deleteBody")}</p>
          </div>
          <button
            type="button"
            className={action.danger}
            disabled={busy}
            aria-label={t("projects.general.deleteLabel", { name: entity.name })}
            onClick={(e) => setConfirming(e.currentTarget)}
          >
            <Trash2 size={14} aria-hidden="true" /> {t("projects.general.delete")}
          </button>
        </div>
      </Panel>

      {picking && (
        <FolderPickerModal
          initialPath={entity.default_folder || undefined}
          title={t("projects.general.pickerTitle", { name: entity.name })}
          onPick={(path) => {
            setPicking(null);
            void patch({ default_folder: path });
          }}
          onCancel={() => setPicking(null)}
          returnFocusTo={picking}
        />
      )}
      {/* THE confirm dialog (#1531), never `window.confirm`. */}
      {confirming && (
        <ConfirmDialog
          tag={t("projects.general.delete")}
          title={t("projects.general.confirmTitle", { name: entity.name })}
          confirmLabel={t("projects.general.delete")}
          danger
          busy={deleting}
          onCancel={() => setConfirming(null)}
          onConfirm={() => void remove()}
          returnFocusTo={confirming}
          fallbackFocusSelector="#project-h"
        >
          <p>{t("projects.general.confirmBody")}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
