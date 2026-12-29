import { ChevronRight, FolderPlus, House, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import type { FsDir } from "../types/api";
import dlg from "./HudDialog.module.css";
import styles from "./FolderPickerModal.module.css";
import { useFocusContainment } from "./pulse/useModalDrawer";
import { useT } from "../lib/i18n/useT";

/** Pick a folder from the filesystem, rooted at `~/` (#448). Browse by navigating into
 *  subdirectories (breadcrumb to jump back up), `Select this folder` returns the current path, and
 *  `New folder` creates one under the current dir. Used by the new-session folder override and the
 *  Settings default-folder picker. The server (`/api/fs/*`) is the security boundary — every path
 *  is realpath-contained under home; this component only ever shows what the server returns.
 *
 *  Accessibility mirrors MoveToProjectModal: `role="dialog"`, `aria-modal`, labelled title, focus
 *  moves in on open + returns to the trigger on close, Tab contained, Esc + backdrop cancel.
 *
 *  THE dialog (#1531): on the HudDialog chrome, a bottom sheet at ≤800px, and portalled to <body> —
 *  rendered in place, its fixed backdrop was trapped by any host that is a containing block for
 *  `position: fixed` (the sidebar, a pane, the wizard), like MoveToProjectModal's was (#948). */
export function FolderPickerModal({
  initialPath,
  title,
  onPick,
  onCancel,
  returnFocusTo,
  aboveDialog = false,
}: {
  initialPath?: string;
  title?: string;
  onPick: (path: string) => void;
  onCancel: () => void;
  returnFocusTo?: HTMLElement | null;
  /** Opened from a stacked dialog (Add a bot, #2605): it must sit above that dialog. */
  aboveDialog?: boolean;
}) {
  const [home, setHome] = useState("");
  const [cwd, setCwd] = useState("");
  const [dirs, setDirs] = useState<FsDir[] | null>(null);
  // The server's own words, or which of our two fallbacks to show (read in the current language).
  const [error, setError] = useState<{ message: string } | "read" | "create" | null>(null);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const firstRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusContainment({ active: true, panelRef: dialogRef });
  const t = useT();

  const browse = useCallback((path?: string) => {
    setDirs(null);
    setError(null);
    api
      .fsDirs(path)
      .then((r) => {
        setHome(r.home);
        setCwd(r.path);
        setDirs(r.dirs);
      })
      .catch((e) =>
        setError(
          e instanceof ApiError && e.message ? { message: e.message } : "read",
        ),
      );
  }, []);

  // Initial browse (server resolves an empty/undefined path to home). The synchronous loading
  // reset inside browse() is the intended on-open behaviour, not a cascading-render bug.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    browse(initialPath);
  }, [browse, initialPath]);
  // Focus the first actionable control once the listing lands.
  useEffect(() => {
    if (dirs) firstRef.current?.focus();
  }, [dirs]);
  // Restore focus to the trigger on unmount + global Esc to cancel.
  useEffect(() => () => returnFocusTo?.focus?.(), [returnFocusTo]);
  useEffect(() => {
    // Owned in the capture phase: the topmost surface answers Escape, so the host (a drawer, the
    // wizard) never closes on the same key.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  // Breadcrumb: home + each path segment below it, each clickable to jump up.
  const rel =
    home && cwd.startsWith(home)
      ? cwd.slice(home.length).replace(/^\//, "")
      : "";
  const segs = rel ? rel.split("/") : [];
  const segPath = (i: number) => [home, ...segs.slice(0, i + 1)].join("/");

  const createFolder = async () => {
    const name = newName.trim();
    if (!name || creating) return;
    setCreating(true);
    setError(null);
    try {
      const { path } = await api.fsMkdir(cwd, name);
      setNewName("");
      browse(path); // navigate into the freshly-created folder so Select picks it
    } catch (e) {
      setError(
        e instanceof ApiError && e.message ? { message: e.message } : "create",
      );
    } finally {
      setCreating(false);
    }
  };

  const titleId = "folder-picker-title";
  return createPortal(
    // `data-modal-inside`: the picker opens from inside drawers (HQ's folder card, #1571 review);
    // a press on its backdrop cancels the PICKER and must not read as outside the drawer beneath.
    <div
      className={aboveDialog ? `${dlg.backdrop} ${styles.aboveDialog}` : dlg.backdrop}
      onMouseDown={onCancel}
      data-modal-inside=""
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`${dlg.dialog} ${dlg.narrow}`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={dlg.head}>
          <h3 id={titleId} className={`${dlg.tag} ${styles.title}`}>
            {title ?? t("app.folderPicker.title")}
          </h3>
          <button type="button" className={dlg.close} onClick={onCancel} aria-label={t("app.folderPicker.close")}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.crumbs} aria-label={t("app.folderPicker.current")}>
          <button
            type="button"
            ref={firstRef}
            className={styles.crumb}
            onClick={() => browse(home)}
            aria-label={t("app.folderPicker.home")}
          >
            <House size={13} aria-hidden="true" /> ~
          </button>
          {segs.map((s, i) => (
            <span key={segPath(i)} className={styles.crumbSeg}>
              <ChevronRight
                size={12}
                aria-hidden="true"
                className={styles.sep}
              />
              <button
                type="button"
                className={styles.crumb}
                onClick={() => browse(segPath(i))}
              >
                {s}
              </button>
            </span>
          ))}
        </div>

        {error && (
          <p className={`${dlg.error} ${styles.error}`}>
            {error === "read"
              ? t("app.folderPicker.readFailed")
              : error === "create"
                ? t("app.folderPicker.createFailed")
                : error.message}
          </p>
        )}
        {dirs === null ? (
          <p className={`${dlg.muted} ${styles.empty}`}>{t("app.loading")}</p>
        ) : dirs.length === 0 ? (
          <p className={`${dlg.muted} ${styles.empty}`}>{t("app.folderPicker.empty")}</p>
        ) : (
          <ul className={styles.list}>
            {dirs.map((d) => (
              <li key={d.path}>
                <button
                  type="button"
                  className={styles.row}
                  onClick={() => browse(d.path)}
                  title={t("app.folderPicker.open", { name: d.name })}
                >
                  <span className={styles.name}>{d.name}</span>
                  <ChevronRight
                    size={14}
                    aria-hidden="true"
                    className={styles.chev}
                  />
                </button>
              </li>
            ))}
          </ul>
        )}

        <form
          className={styles.mkrow}
          onSubmit={(e) => {
            e.preventDefault();
            // A portal's events bubble to its React ancestors: never submit a form the picker
            // was opened from.
            e.stopPropagation();
            void createFolder();
          }}
        >
          <input
            type="text"
            className={`${dlg.input} ${styles.mkInput}`}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder={t("app.folderPicker.newPlaceholder")}
            aria-label={t("app.folderPicker.newLabel")}
            disabled={creating || dirs === null}
          />
          <button
            type="submit"
            className={`${dlg.cancel} ${styles.mkBtn}`}
            disabled={creating || !newName.trim()}
          >
            <FolderPlus size={13} aria-hidden="true" /> {t("app.folderPicker.create")}
          </button>
        </form>

        <div className={dlg.actions}>
          <button type="button" className={dlg.cancel} onClick={onCancel}>
            {t("app.dialog.common.cancel")}
          </button>
          <button
            type="button"
            className={`${dlg.go} ${styles.select}`}
            onClick={() => onPick(cwd)}
            disabled={dirs === null || !cwd}
          >
            {t("app.folderPicker.select", { path: rel ? `~/${rel}` : "~" })}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
