import { NEW_MISSION_TARGET } from "../components/pulse/hqPlanning";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useBrand } from "../app/brand";
import { useConfig, useConfigRefresh } from "../app/config";
import { FolderPickerModal } from "../components/FolderPickerModal";
import { ProjectColorPicker } from "../components/ProjectColorPicker";
import { ProjectSessionDefaults } from "../components/projects/ProjectSessionDefaults";
import { projectColorName } from "../lib/projectColors";
import { WizardShell } from "../components/wizard/WizardShell";
import { ApiError, api } from "../lib/api";
import { shortCwd } from "../lib/format";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  cancelState,
  finishState,
  readWizardEntry,
  returnTarget,
} from "../lib/newProject";
import { MAP_PATH, SESSIONS_PATH, projectPath, workflowPath } from "../lib/routes";
import type { FsDir, ProjectEntity } from "../types/api";
import type { CloneOperation } from "../types/clone";
import type { WorkflowDefinition } from "../types/workflows";
import {
  CloneFields,
  CloneNeedsRoot,
  CloneProgress,
  RepoPlaybooks,
  type CloneStage,
} from "./NewProjectClone";
import { NewProjectWorkflow } from "./NewProjectWorkflow";
import { useRepoPlaybooks } from "./useRepoPlaybooks";
import {
  cloneAuthBody,
  cloneKey,
  cloneLabel,
  cloneProblem,
  underRoot,
  folderOwner,
  folderPath,
  initialDraft,
  isDirty,
  nameClash,
  preselectColor,
  projectValid,
  STEPS,
  suggestFolderName,
  type ProjectDraft,
} from "./newProjectSteps";
import styles from "./NewProject.module.css";

type Created = Omit<ProjectEntity, "session_count">;

interface CreateError {
  /** Clone mode: what happened, in the wizard's words, above the server's. */
  headline?: Said;
  /** The server's words as they came, or ours (kept, so it reads in the language shown). */
  message: Said;
  /** The refusal names something under More options (the colour, the session defaults): it is
   *  opened, so what to change is on screen. */
  more?: boolean;
  /** Set when the folder was made (or already existed) before the project create failed: it is
   *  left in place and named, never called empty or new — mkdir success proves neither. */
  leftover: string | null;
}

/** The server's words, else ours: kept, never translated here. */
const errSaid = (e: unknown, fallback: Said): Said =>
  e instanceof ApiError && e.message ? e.message : fallback;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** How often the clone's status is asked, and how many unanswered asks in a row end the wait. */
const CLONE_POLL_MS = 1000;
const CLONE_POLL_MISSES = 30;

/** A failed clone, in the wizard's words (#2519): the headline, and the step that fixes it. The
 *  server's own (redacted) reason is shown under it. Nothing was created in any of these. */
function cloneFailure(kind: string, detail: Said, url: string, path: string): CreateError {
  const base = { message: detail, leftover: null };
  switch (kind) {
    case "auth":
      return {
        ...base,
        headline: keep("newProject.cloneFailed.auth"),
      };
    case "host_key":
      return {
        ...base,
        headline: keep("newProject.cloneFailed.hostKey", { host: cloneLabel(url).split("/")[0] }),
      };
    case "not_empty":
      return {
        ...base,
        headline: keep("newProject.cloneFailed.notEmpty", { folder: shortCwd(path) }),
      };
    case "busy":
      return {
        ...base,
        headline: keep("newProject.cloneFailed.busy"),
      };
    default:
      return {
        ...base,
        headline: keep("newProject.cloneFailed.other"),
      };
  }
}

/** The New project wizard (#1187), one screen and then the workflow picker (#2624).
 *
 *  **The one screen** asks the name and the folder. Colour, session defaults and the
 *  default-project switch sit under More options and all have a default. Nothing is written before
 *  CREATE: a new folder is made at CREATE, so leaving never leaves a directory behind; a clone
 *  runs at CREATE; then `POST /api/projects`; then, if asked, the default-project pref. The server
 *  stays the authority on the folder (`$HOME`-bounded, one project per folder → 409).
 *
 *  **Then the picker** (`NewProjectWorkflow`): the workflows that fit the project's folder, set up
 *  with the Workflows setup form. The project exists by then; the picker can be passed over.
 *
 *  A playbook is not chosen here any more: the project's Playbook tab applies one with its review
 *  (`docs/invariants/new-project-playbook.md`). A cloned repository's own playbook is still
 *  offered after the create, and opens that tab.
 *
 *  Where it returns to comes from router state through a closed map (`lib/newProject.ts`). Entered
 *  from New session, finishing goes back there with the new project selected and the form's agent,
 *  bypass and map-return choices intact; cancelling restores the form exactly as it was left. */
export default function NewProject() {
  const t = useT();
  const brand = useBrand();
  const location = useLocation();
  const navigate = useNavigate();
  const refreshConfig = useConfigRefresh();
  const config = useConfig();
  const [entry] = useState(() => readWizardEntry(location.state));

  const [projects, setProjects] = useState<ProjectEntity[]>([]);
  const [draft, setDraft] = useState<ProjectDraft>(() => initialDraft());
  const patch = (p: Partial<ProjectDraft>) => setDraft((d) => ({ ...d, ...p }));

  // Every project, archived ones included: the server's one-project-per-folder rule counts them.
  useEffect(() => {
    api
      .projectEntities({ includeArchived: true })
      .then((r) => {
        setProjects(r.projects);
        setDraft((d) =>
          d.touched.color ? d : { ...d, color: preselectColor(r.projects) },
        );
      })
      .catch(() => {});
  }, []);

  // The new folder's parent defaults to home — the server resolves an empty path to it.
  const [parentDirs, setParentDirs] = useState<FsDir[] | null>(null);
  const [parentError, setParentError] = useState<Said | null>(null);
  useEffect(() => {
    let live = true;
    api
      .fsDirs(draft.parent || undefined)
      .then((r) => {
        if (!live) return;
        setParentError(null);
        setParentDirs(r.dirs);
        setDraft((d) => (d.parent ? d : { ...d, parent: r.path }));
      })
      .catch((e) => {
        if (!live) return;
        setParentDirs(null);
        setParentError(errSaid(e, keep("newProject.error.readFolder")));
      });
    return () => {
      live = false;
    };
  }, [draft.parent]);

  // --- Clone mode (#2519) ---
  const roots = config?.project_roots ?? [];
  /** The typed access token: component state ONLY, never the draft, storage or router state. */
  const [token, setToken] = useState("");
  /** The request (`cloneKey`) whose clone finished: its typed token was used and forgotten, so
   *  a retry of the project create must not ask for it again. */
  const [doneKey, setDoneKey] = useState<string | null>(null);
  /** Folders a clone of unknown outcome may have written: never cloned into again. */
  const [unknownPaths, setUnknownPaths] = useState<string[]>([]);
  const cloneState = {
    typedToken: token !== "" || doneKey === cloneKey(draft),
    roots,
    unknown: unknownPaths,
  };
  const isClone = draft.folderMode === "clone";
  const [cloneStage, setCloneStage] = useState<CloneStage | null>(null);
  /** The clone's outcome is not known (the server restarted mid-clone): nothing more is created. */
  const [cloneUnknown, setCloneUnknown] = useState(false);
  /** The attempt in flight or last made. `seen` = its terminal answer arrived, so the next Create
   *  makes a NEW id; an unseen one is asked about again under the same id. */
  const cloneOp = useRef<{ id: string; key: string; seen: boolean } | null>(null);
  /** A clone that finished, kept so a retry of the project create never clones again. */
  const cloneDone = useRef<{
    key: string;
    path: string;
    branch: string | null;
  } | null>(null);
  const [cloned, setCloned] = useState<{ url: string; branch: string | null } | null>(null);
  const repo = useRepoPlaybooks();
  const alive = useRef(true);
  // Set in the setup, not only cleared in the cleanup: StrictMode runs setup, cleanup, setup on a
  // mount, and a ref that is only ever cleared would read "unmounted" for the life of the page.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const [picker, setPicker] = useState<null | "parent" | "existing">(null);
  const [pickerReturn, setPickerReturn] = useState<HTMLElement | null>(null);

  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [createUnknown, setCreateUnknown] = useState(false);
  const [createError, setCreateError] = useState<CreateError | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  const [defaultState, setDefaultState] = useState<
    "none" | "setting" | "set" | "failed"
  >("none");

  const path = folderPath(draft);
  const nameTaken = nameClash(draft.name, projects);
  const owner = folderOwner(path, projects);
  const reused =
    draft.folderMode === "new" &&
    !!parentDirs?.some((d) => d.name === draft.folderName.trim());
  /** More options: closed until asked for, or until a refusal names something inside it. */
  const [moreOpen, setMoreOpen] = useState(false);
  const [pickedWf, setPickedWf] = useState<WorkflowDefinition | null>(null);

  // Picking a workflow (and going back to the cards) swaps the whole step under one heading: the
  // heading takes focus, as on a step change, or focus would be left on a card that is gone.
  const pickedId = pickedWf?.id ?? null;
  const pickedBefore = useRef(pickedId);
  useEffect(() => {
    if (pickedBefore.current === pickedId) return;
    pickedBefore.current = pickedId;
    document.getElementById("wizard-step-heading")?.focus();
  }, [pickedId]);

  // Nothing to lose once the project exists; before that, anything typed is.
  const leaveGuard = (!created && (isDirty(draft) || token !== "")) || creating;
  const from = entry.from;
  const target = returnTarget(from);

  const cancel = () => {
    if (from === "new-session")
      navigate(SESSIONS_PATH, {
        replace: true,
        state: cancelState(entry.draft),
      });
    else navigate(target ?? SESSIONS_PATH, { replace: true });
  };

  const setDefault = async (id: string) => {
    setDefaultState("setting");
    try {
      await api.setPrefs({ default_project_id: id });
      refreshConfig();
      setDefaultState("set");
    } catch {
      setDefaultState("failed");
    }
  };

  const create = async () => {
    if (
      creatingRef.current ||
      createUnknown ||
      created ||
      cloneUnknown ||
      !projectValid(draft, cloneState)
    )
      return;
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    if (isClone) {
      const done = await runClone();
      if (!done) {
        setCloneStage(null);
        setCreating(false);
        creatingRef.current = false;
        return;
      }
      setCloneStage("project");
    }
    let folder = isClone ? (cloneDone.current?.path ?? path) : path;
    let folderOnDisk: string | null = isClone ? folder : null;
    try {
      if (draft.folderMode === "new") {
        folder = (await api.fsMkdir(draft.parent, draft.folderName.trim()))
          .path;
        folderOnDisk = folder;
      }
    } catch (e) {
      setCreateError({
        message: errSaid(e, keep("newProject.error.createFolder")),
        leftover: null,
      });
      setCreating(false);
      creatingRef.current = false;
      return;
    }
    let project: Created;
    try {
      project = await api.createProject({
        name: draft.name.trim(),
        color: draft.color,
        default_folder: folder,
        // #2519: the cloned folder must still be there, a real directory, when it is adopted.
        ...(isClone ? { if_dir: folder } : {}),
        // #1508: only when something is set — `{}` and absent mean the same to the server.
        ...(Object.keys(draft.launchDefaults).length
          ? { launch_defaults: draft.launchDefaults }
          : {}),
      });
    } catch (e) {
      // 409 = the folder belongs to another project; a 422 names the field it refused.
      const message = errSaid(e, keep("newProject.error.createProject"));
      const field =
        e instanceof ApiError && (e.status === 409 || e.status === 422);
      // Only the server's own words name a field; our fallback names none.
      const more =
        field && e.status === 422 && typeof message === "string" && /colou?r|launch_defaults/i.test(message);
      if (more) setMoreOpen(true);
      setCreateError({ message, more, leftover: folderOnDisk });
      // A lost or server-error response cannot prove that project creation did not commit.
      // Never post another create blindly; the operator can inspect the Projects list.
      if (!(e instanceof ApiError) || e.status >= 500) setCreateUnknown(true);
      setCloneStage(null);
      setCreating(false);
      creatingRef.current = false;
      return;
    }
    setCreated(project);
    setCloneStage(null);
    setCreating(false);
    creatingRef.current = false;
    if (draft.makeDefault) void setDefault(project.id);
    if (isClone) {
      setCloned({ url: draft.cloneUrl, branch: cloneDone.current?.branch ?? null });
      // Never fatal: the project is complete whatever the look for a playbook finds (#2519).
      void repo.look(folder);
    }
  };

  /** Clone at CREATE (#2519). The finished clone, or `null` after saying why not.
   *
   *  One Create attempt = one operation id. An id is reused only to ask about an attempt whose
   *  answer never arrived (same request, by `cloneKey`); after any terminal answer the next
   *  attempt gets a new id, because the server keeps answering an old id with its old outcome.
   *  A clone that finished is never run again for the same request: a retry of the project
   *  create starts from the folder it left. */
  const runClone = async (): Promise<{ path: string } | null> => {
    const key = cloneKey(draft);
    if (cloneDone.current?.key === key) return cloneDone.current;
    let op = cloneOp.current;
    if (!op || op.key !== key || op.seen) {
      op = { id: crypto.randomUUID(), key, seen: false };
      cloneOp.current = op;
    }
    setCloneStage("clone");
    const url = draft.cloneUrl.trim();
    const auth = cloneAuthBody(draft, token);
    const body = {
      operation_id: op.id,
      url,
      parent: draft.parent,
      name: draft.folderName.trim(),
      ...(auth ? { auth } : {}),
    };
    /** Post the clone. `"refused"` = a definite refusal, already shown; `null` = no answer. */
    const post = async (): Promise<CloneOperation | "refused" | null> => {
      try {
        return await api.cloneStart(body);
      } catch (e) {
        if (!(e instanceof ApiError) || e.status >= 500) return null;
        // A definite refusal: nothing was started under this id.
        op.seen = true;
        const kind = (e.record as { kind?: unknown } | undefined)?.kind;
        setCreateError(
          cloneFailure(typeof kind === "string" ? kind : "other", e.message, url, path),
        );
        return "refused";
      }
    };
    const first = await post();
    if (first === "refused") return null;
    let status: CloneOperation | null = first;
    // Whether the server ever said it has this operation. Until it has, a 404 means the post
    // never arrived, not that the server forgot a clone.
    let admitted = first !== null;
    let reposted = false;
    let misses = 0;
    while (!status || status.state === "running") {
      await sleep(CLONE_POLL_MS);
      if (!alive.current) return null;
      try {
        status = await api.cloneStatus(op.id);
        admitted = true;
        misses = 0;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404 && !admitted && !reposted) {
          // The post was lost before the server saw it. The same id and request, once more: the
          // server starts one clone for an id, whichever post reaches it.
          reposted = true;
          const again = await post();
          if (again === "refused") return null;
          if (again) {
            status = again;
            admitted = true;
          }
          continue;
        }
        if (e instanceof ApiError && e.status === 404) {
          // The server no longer knows the id: it restarted. A folder there proves nothing.
          op.seen = true;
          setToken("");
          setUnknownPaths((known) => (known.includes(path) ? known : [...known, path]));
          setCloneUnknown(true);
          return null;
        }
        if (++misses >= CLONE_POLL_MISSES) {
          setCreateError({
            headline: keep("newProject.clone.stoppedAnswering", { product: brand.name }),
            message: "",
            leftover: null,
          });
          return null;
        }
      }
    }
    op.seen = true;
    // Left while the last answer was on its way: nothing more is created from a closed page.
    if (!alive.current) return null;
    if (status.state === "failed" || !status.result) {
      setCreateError(
        cloneFailure(
          status.error?.kind ?? "other",
          status.error?.detail ?? keep("newProject.clone.failed"),
          url,
          path,
        ),
      );
      return null;
    }
    // Used once: the typed token is forgotten the moment the clone has it behind it.
    setToken("");
    cloneDone.current = { key, path: status.result.path, branch: status.result.branch };
    setDoneKey(key);
    return cloneDone.current;
  };

  // --- DONE's exits: `replace`, so the finished wizard does not linger in history. ---
  const startSession = (id: string) =>
    navigate(SESSIONS_PATH, {
      replace: true,
      state: finishState(from === "new-session" ? entry.draft : null, id),
    });

  /** The project's playbook screen with that Library playbook chosen: the reviewed apply. */
  const reviewPlaybook = (project: string, playbook: string) =>
    navigate(`${projectPath(project, "playbook")}&playbook=${encodeURIComponent(playbook)}`, {
      replace: true,
    });

  const chooseMode = (mode: ProjectDraft["folderMode"]) => {
    if (mode === "clone") {
      // The clone boundary is the project roots; start inside one unless a parent was chosen.
      setDraft((d) => ({
        ...d,
        folderMode: mode,
        parent: d.touched.parent || underRoot(d.parent, roots) ? d.parent : (roots[0] ?? d.parent),
      }));
    } else {
      // A typed token belongs to the clone it was typed for; it does not outlive the mode.
      setToken("");
      patch({ folderMode: mode });
    }
  };
  const cloneHint = isClone
    ? cloneProblem(draft, cloneState.typedToken, roots, unknownPaths)
    : null;

  // The unknown outcome's two exits (#2519). Neither clones into that folder again.
  const leaveUnknown = (change: Partial<ProjectDraft>) => {
    cloneOp.current = null;
    setCloneUnknown(false);
    setCreateError(null);
    setDraft((d) => ({ ...d, ...change }));
  };
  const useAsExisting = () => leaveUnknown({ folderMode: "existing", existingPath: path });
  const changeFolderName = () => leaveUnknown({});

  const openPicker = (
    mode: "parent" | "existing",
    e: { currentTarget: HTMLElement },
  ) => {
    setPickerReturn(e.currentTarget);
    setPicker(mode);
  };

  const stepId = created ? "workflow" : "project";
  const locked = creating || createUnknown || cloneUnknown;

  const projectStep: ReactNode = (
    <>
      <label className={styles.field}>
        <span>{t("newProject.form.name")}</span>
        <input
          type="text"
          value={draft.name}
          disabled={locked}
          onChange={(e) => {
            const name = e.target.value;
            setDraft((d) => ({
              ...d,
              name,
              folderName: d.touched.folderName ? d.folderName : suggestFolderName(name),
            }));
          }}
          placeholder={t("newProject.form.namePlaceholder")}
          maxLength={120}
        />
      </label>
      {nameTaken && (
        <p className={styles.warn} role="status">
          {t("newProject.form.nameTaken", { name: nameTaken.name })}
        </p>
      )}

      <div className={styles.modes} role="radiogroup" aria-label={t("newProject.form.folderGroup")}>
        {(
          [
            ["new", t("newProject.mode.new"), t("newProject.mode.newHint")],
            ["existing", t("newProject.mode.existing"), t("newProject.mode.existingHint")],
            [
              "clone",
              t("newProject.mode.clone"),
              roots.length ? t("newProject.mode.cloneHint") : t("newProject.mode.cloneNeedsRoot"),
            ],
          ] as const
        ).map(([mode, label, hint]) => (
          <label
            key={mode}
            className={[
              styles.mode,
              draft.folderMode === mode ? styles.modeOn : "",
              mode === "clone" && !roots.length ? styles.modeOff : "",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            <input
              type="radio"
              name="folder-mode"
              checked={draft.folderMode === mode}
              disabled={locked || (mode === "clone" && !roots.length)}
              onChange={() => chooseMode(mode)}
            />
            <span>
              <b>{label}</b>
              <small>{hint}</small>
            </span>
          </label>
        ))}
      </div>
      {!roots.length && <CloneNeedsRoot />}
      {isClone && (
        <CloneFields draft={draft} setDraft={setDraft} token={token} setToken={setToken} />
      )}
      {draft.folderMode !== "existing" ? (
        <>
          <div className={styles.field}>
            <span id="np-parent-label">{t("newProject.form.parent")}</span>
            <div className={styles.pathRow}>
              <code className={styles.path} aria-labelledby="np-parent-label">
                {draft.parent ? shortCwd(`${draft.parent}/`).replace(/(.)\/$/, "$1") : "…"}
              </code>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={locked}
                onClick={(e) => openPicker("parent", e)}
              >
                {t("newProject.form.change")}
              </button>
            </div>
          </div>
          <label className={styles.field}>
            <span>{t("newProject.form.folderName")}</span>
            <input
              type="text"
              value={draft.folderName}
              disabled={locked}
              onChange={(e) =>
                setDraft((d) => ({
                  ...d,
                  folderName: e.target.value,
                  touched: { ...d.touched, folderName: true },
                }))
              }
              // An emptied field goes back to following the project name.
              onBlur={() =>
                setDraft((d) =>
                  d.folderName.trim()
                    ? d
                    : { ...d, folderName: suggestFolderName(d.name), touched: { ...d.touched, folderName: false } },
                )
              }
              placeholder={t("newProject.form.folderNamePlaceholder")}
              spellCheck={false}
              autoCapitalize="off"
            />
          </label>
          {!draft.folderName.trim() && draft.parent && (
            <p className={styles.hint} role="status">
              {t("wizard.newProject.folderHint", { parent: draft.parent })}
            </p>
          )}
          {parentError && <p className={styles.error}>{said(t, parentError)}</p>}
          {draft.folderName.trim() && !path && (
            <p className={styles.error}>{t("newProject.form.folderNameInvalid")}</p>
          )}
          {path && (
            <p className={styles.preview} data-testid="np-folder-preview">
              <code>{shortCwd(path)}</code>{" "}
              <span className={reused ? styles.tagWarn : styles.tag}>
                {isClone
                  ? reused
                    ? t("newProject.preview.cloneReused")
                    : t("newProject.preview.cloneNew")
                  : reused
                    ? t("newProject.preview.reused")
                    : t("newProject.preview.new")}
              </span>
            </p>
          )}
          {isClone && reused && (
            <p className={styles.warn} role="status">
              {t("newProject.form.cloneReused")}
            </p>
          )}
          {isClone && cloneHint && (
            <p className={styles.hint} role="status" data-testid="np-clone-problem">
              {cloneHint}
            </p>
          )}
          {!isClone && reused && (
            <p className={styles.warn} role="status">
              {t("newProject.form.reused")}
            </p>
          )}
        </>
      ) : (
        <div className={styles.field}>
          <span id="np-existing-label">{t("newProject.form.folder")}</span>
          <div className={styles.pathRow}>
            <code className={styles.path} aria-labelledby="np-existing-label">
              {draft.existingPath ? shortCwd(draft.existingPath) : t("newProject.form.noFolder")}
            </code>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={locked}
              onClick={(e) => openPicker("existing", e)}
            >
              {t("newProject.form.chooseFolder")}
            </button>
          </div>
        </div>
      )}
      {owner && (
        <p className={styles.warn} role="status" data-testid="np-folder-owner">
          {owner.archived
            ? t("newProject.form.ownerArchived", { name: owner.name })
            : t("newProject.form.owner", { name: owner.name })}
        </p>
      )}
      {isClone && draft.cloneUrl.trim() && !cloneStage && !cloneUnknown && (
        <p className={styles.hint} data-testid="np-clone-note">
          {rich(
            t("newProject.form.cloneNote", protect({ repo: cloneLabel(draft.cloneUrl), product: brand.name })),
            [(s) => <code>{s}</code>],
          )}
        </p>
      )}

      <details
        className={styles.more}
        open={moreOpen}
        onToggle={(e) => setMoreOpen(e.currentTarget.open)}
      >
        <summary data-testid="np-more">
          {t("newProject.more.summary")}
        </summary>
        <div className={styles.moreBody}>
          <ProjectColorPicker
            label={t("newProject.more.colour")}
            value={draft.color}
            onChange={(color) =>
              setDraft((d) => ({
                ...d,
                color,
                touched: { ...d.touched, color: true },
              }))
            }
          />
          {/* Every swatch is named to a screen reader and on hover; the chosen one is named here
              too, for touch, where there is no hover (#1508). */}
          <p className={styles.picked} data-testid="np-colour-name">
            {draft.color ? (
              rich(
                t("newProject.more.selected", protect({ name: projectColorName(draft.color), color: draft.color })),
                [(s) => <b>{s}</b>, (s) => <code>{s}</code>],
              )
            ) : (
              t("newProject.more.noColour")
            )}
          </p>
          <h2 className={styles.sub}>{t("newProject.more.sessionsTitle")}</h2>
          <p className={styles.hint}>
            {rich(t("newProject.more.sessionsHint"), [(s) => <b>{s}</b>])}
          </p>
          <ProjectSessionDefaults
            value={draft.launchDefaults}
            onChange={(launchDefaults) => patch({ launchDefaults })}
          />
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={draft.makeDefault}
              // Read when the project is created: it cannot change under a running create.
              disabled={locked}
              onChange={(e) => patch({ makeDefault: e.target.checked })}
            />
            <span>{t("newProject.more.makeDefault")}</span>
          </label>
          <p className={styles.hint}>{t("newProject.more.later")}</p>
        </div>
      </details>

      {cloneStage && <CloneProgress stage={cloneStage} url={draft.cloneUrl} path={path} />}
      {cloneUnknown && (
        <div className={styles.failure} role="alert" data-testid="np-clone-unknown">
          <p>
            <b>{t("newProject.unknown.title", { product: brand.name })}</b>
          </p>
          <p>
            {rich(
              t("newProject.unknown.body", protect({ folder: shortCwd(path), product: brand.name })),
              [(s) => <code>{s}</code>],
            )}
          </p>
          <div className={styles.doneActions}>
            <button type="button" className={styles.ghostBtn} onClick={useAsExisting}>
              {t("newProject.unknown.useExisting")}
            </button>
            <button type="button" className={styles.ghostBtn} onClick={changeFolderName}>
              {t("newProject.unknown.changeName")}
            </button>
          </div>
        </div>
      )}
      {createError && (
        <div className={styles.failure} role="alert" data-testid="np-create-error">
          {createError.headline && (
            <p>
              <b>{said(t, createError.headline)}</b>
            </p>
          )}
          {createError.message && <p>{said(t, createError.message)}</p>}
          {createUnknown && <p>{t("newProject.error.createUnknown")}</p>}
          {createError.leftover && (
            <p>
              {rich(
                t("newProject.error.leftover", protect({ folder: shortCwd(createError.leftover) })),
                [(s) => <code>{s}</code>],
              )}{" "}
              {!createUnknown && t("newProject.error.retrySafe")}
            </p>
          )}
        </div>
      )}
    </>
  );

  const workflowStep: ReactNode = created && (
    <>
      <p className={styles.lede} data-testid="np-created">
        <span
          className={created.color ? styles.dot : `${styles.dot} ${styles.dotEmpty}`}
          style={created.color ? { background: created.color } : undefined}
          aria-hidden="true"
        />{" "}
        {rich(
          pickedWf
            ? t("newProject.done.created", protect({ name: created.name, folder: shortCwd(created.default_folder) }))
            : t("newProject.done.createdPick", protect({ name: created.name, folder: shortCwd(created.default_folder) })),
          [(s) => <b>{s}</b>, (s) => <code>{s}</code>],
        )}
      </p>
      {defaultState === "set" && (
        <p className={styles.ok} role="status">
          {t("newProject.done.isDefault")}
        </p>
      )}
      {defaultState === "failed" && (
        <div className={styles.failure} role="alert">
          <p>{t("newProject.done.defaultFailed")}</p>
          <button type="button" className={styles.edit} onClick={() => void setDefault(created.id)}>
            {t("newProject.done.tryAgain")}
          </button>
        </div>
      )}
      {pickedWf && <p className={styles.hint}>{pickedWf.summary}</p>}
      <NewProjectWorkflow
        folder={created.default_folder}
        picked={pickedWf?.id ?? null}
        onPick={setPickedWf}
        onInstalled={(wf) => navigate(workflowPath(wf.id), { replace: true })}
      />
      {!pickedWf && (
        <>
          {cloned && (
            <>
              <p className={styles.hint} data-testid="np-cloned">
                {cloned.branch
                  ? t("newProject.done.clonedBranch", { repo: cloneLabel(cloned.url), branch: cloned.branch })
                  : t("newProject.done.cloned", { repo: cloneLabel(cloned.url) })}
              </p>
              <RepoPlaybooks
                found={repo.found}
                project={created.id}
                onLook={() => void repo.look(created.default_folder)}
                onPick={(c) =>
                  void repo.pick(c).then((id) => {
                    if (id && alive.current) reviewPlaybook(created.id, id);
                  })
                }
                onReview={(id) => reviewPlaybook(created.id, id)}
              />
            </>
          )}
          <h2 className={styles.sub}>{t("newProject.done.without")}</h2>
          <div className={styles.doneActions}>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => navigate(projectPath(created.id), { replace: true })}
              data-testid="np-open-project"
            >
              {t("newProject.done.openProject")}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => startSession(created.id)}
            >
              {t("newProject.done.startSession")}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() =>
                // HQ plans every mission (#2152): a fresh conversation, where HQ asks the goal.
                navigate(NEW_MISSION_TARGET.to, { replace: true, state: NEW_MISSION_TARGET.state })
              }
            >
              {t("newProject.done.planMission")}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => navigate(MAP_PATH, { replace: true })}
            >
              {t("newProject.done.showMap")}
            </button>
            {target && (
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() =>
                  from === "new-session"
                    ? startSession(created.id)
                    : navigate(target, { replace: true })
                }
              >
                {t("newProject.done.done")}
              </button>
            )}
          </div>
          <p className={styles.hint}>
            {rich(t("newProject.done.playbookTab"), [
              (s) => (
                <Link to={projectPath(created.id, "playbook")} replace>
                  {s}
                </Link>
              ),
            ])}
          </p>
        </>
      )}
    </>
  );

  return (
    <>
      <WizardShell
        kicker={t("newProject.shell.newProject")}
        steps={STEPS}
        current={created ? 1 : 0}
        heading={
          !created
            ? t("newProject.shell.heading")
            : pickedWf
              ? pickedWf.title
              : t("newProject.shell.addWorkflow", { name: created.name })
        }
        wide={!!created}
        onNext={created ? undefined : () => void create()}
        nextLabel={
          creating
            ? cloneStage === "clone"
              ? t("newProject.shell.cloning")
              : t("newProject.shell.creating")
            : isClone
              ? t("newProject.shell.cloneAndCreate")
              : t("newProject.shell.create")
        }
        nextDisabled={locked || !projectValid(draft, cloneState)}
        secondary={
          created ? undefined : (
            <button type="button" className={styles.ghostBtn} onClick={cancel}>
              {t("newProject.shell.cancel")}
            </button>
          )
        }
        leaveGuard={leaveGuard}
        leaveTitle={draft.name.trim() || t("newProject.shell.newProject")}
        {...(creating
          ? {
              // Leaving does not stop a create already on the wire — say so, don't say "discard".
              leaveMessage: t("newProject.shell.leaveMessage"),
              leaveConfirmLabel: t("newProject.shell.leaveAnyway"),
            }
          : {})}
      >
        {stepId === "project" ? <div className={styles.measure}>{projectStep}</div> : workflowStep}
      </WizardShell>
      {picker && (
        <FolderPickerModal
          initialPath={
            picker === "parent" ? draft.parent || undefined : draft.existingPath || undefined
          }
          title={picker === "parent" ? t("newProject.picker.parent") : t("newProject.picker.existing")}
          onPick={(p) => {
            if (picker === "parent")
              setDraft((d) => ({
                ...d,
                parent: p,
                touched: { ...d.touched, parent: true },
              }));
            else patch({ existingPath: p });
            setPicker(null);
          }}
          onCancel={() => setPicker(null)}
          returnFocusTo={pickerReturn}
        />
      )}
    </>
  );
}
