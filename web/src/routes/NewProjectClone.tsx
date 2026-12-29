/** The New project wizard's clone mode (#2519): the Folder step's repository + sign-in fields, the
 *  running state, and the playbook the repository carries, shown on Done.
 *
 *  The typed access token is component state of the wizard and is passed in here; it is never part
 *  of the draft, storage, a URL or router state. A saved secret is named, never read: the server
 *  resolves it at the moment it clones. */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useBrand } from "../app/brand";
import { api } from "../lib/api";
import { shortCwd } from "../lib/format";
import { protect, rich } from "../lib/i18n/rich";
import { said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { PROJECTS_FOLDERS_PATH, VARIABLES_PATH, playbookPath, projectPath } from "../lib/routes";
import type { PlaybookCandidate } from "../types/clone";
import type { Found } from "./useRepoPlaybooks";
import type { SharedVariable } from "../types/variables";
import {
  cloneLabel,
  isSshUrl,
  suggestCloneFolder,
  type CloneAuth,
  type ProjectDraft,
} from "./newProjectSteps";
import styles from "./NewProject.module.css";

type Translate = ReturnType<typeof useT>;

const SIGN_IN: readonly (readonly [CloneAuth, (t: Translate) => string])[] = [
  ["none", (t) => t("newProject.signIn.none")],
  ["token", (t) => t("newProject.signIn.token")],
  ["ssh", (t) => t("newProject.signIn.ssh")],
];

/** The third Folder card when no project root is configured: off, with the reason and the way out. */
export function CloneNeedsRoot() {
  const t = useT();
  return (
    <div className={styles.cloneOff} data-testid="np-clone-off">
      <p>{t("newProject.needsRoot.body")}</p>
      <Link className={styles.ghostBtn} to={PROJECTS_FOLDERS_PATH}>
        {t("newProject.needsRoot.open")}
      </Link>
    </div>
  );
}

export function CloneFields({
  draft,
  setDraft,
  token,
  setToken,
}: {
  draft: ProjectDraft;
  setDraft: (fn: (d: ProjectDraft) => ProjectDraft) => void;
  token: string;
  setToken: (t: string) => void;
}) {
  const t = useT();
  const brand = useBrand();
  const [show, setShow] = useState(false);
  const [secrets, setSecrets] = useState<SharedVariable[] | null>(null);
  const [secretsError, setSecretsError] = useState(false);
  const wantSecrets = draft.cloneAuth === "token" && draft.tokenSource === "variable";
  useEffect(() => {
    if (!wantSecrets || secrets) return;
    let live = true;
    api
      .variables()
      .then((r) => {
        if (live) setSecrets(r.variables.filter((v) => v.kind === "secret"));
      })
      .catch(() => {
        if (live) setSecretsError(true);
      });
    return () => {
      live = false;
    };
  }, [wantSecrets, secrets]);

  const patch = (p: Partial<ProjectDraft>) => setDraft((d) => ({ ...d, ...p }));
  const usable = (v: SharedVariable) => v.set && !v.needs_reentry;

  return (
    <>
      <label className={styles.field}>
        <span>{t("newProject.clone.address")}</span>
        <input
          type="text"
          inputMode="url"
          value={draft.cloneUrl}
          onChange={(e) => {
            const cloneUrl = e.target.value;
            // An ssh address cannot take a token: one typed before does not stay behind.
            if (isSshUrl(cloneUrl)) setToken("");
            setDraft((d) => ({
              ...d,
              cloneUrl,
              folderName: d.touched.folderName
                ? d.folderName
                : suggestCloneFolder(cloneUrl) || d.folderName,
              // An ssh address signs in with the machine's keys; a token cannot go with it.
              cloneAuth:
                isSshUrl(cloneUrl) && d.cloneAuth !== "ssh"
                  ? "ssh"
                  : !isSshUrl(cloneUrl) && d.cloneAuth === "ssh" && cloneUrl.trim()
                    ? "none"
                    : d.cloneAuth,
            }));
          }}
          placeholder={t("newProject.clone.addressPlaceholder")}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          data-testid="np-clone-url"
        />
        <small className={styles.hint}>{t("newProject.clone.addressHint")}</small>
      </label>

      <fieldset className={styles.signIn}>
        <legend>{t("newProject.clone.signIn")}</legend>
        <div className={styles.seg}>
          {SIGN_IN.map(([kind, label]) => (
            <label
              key={kind}
              className={draft.cloneAuth === kind ? `${styles.segItem} ${styles.segOn}` : styles.segItem}
            >
              <input
                type="radio"
                name="clone-auth"
                checked={draft.cloneAuth === kind}
                onChange={() => {
                  if (kind !== "token") setToken("");
                  patch({ cloneAuth: kind });
                }}
              />
              <span>{label(t)}</span>
            </label>
          ))}
        </div>

        {draft.cloneAuth === "token" && (
          <>
            <label className={styles.field}>
              <span>{t("newProject.clone.username")}</span>
              <input
                type="text"
                value={draft.username}
                onChange={(e) => patch({ username: e.target.value })}
                placeholder={t("newProject.clone.usernamePlaceholder")}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                maxLength={200}
              />
            </label>
            <div className={styles.seg} role="radiogroup" aria-label={t("newProject.clone.tokenGroup")}>
              {(
                [
                  ["typed", t("newProject.clone.typed")],
                  ["variable", t("newProject.clone.variable")],
                ] as const
              ).map(([source, label]) => (
                <label
                  key={source}
                  className={
                    draft.tokenSource === source ? `${styles.segItem} ${styles.segOn}` : styles.segItem
                  }
                >
                  <input
                    type="radio"
                    name="clone-token-source"
                    checked={draft.tokenSource === source}
                    onChange={() => {
                      if (source === "variable") setToken("");
                      patch({ tokenSource: source });
                    }}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            {draft.tokenSource === "typed" ? (
              <div className={styles.field}>
                <label htmlFor="np-clone-token">{t("newProject.clone.token")}</label>
                <div className={styles.pathRow}>
                  <input
                    id="np-clone-token"
                    className={styles.grow}
                    type={show ? "text" : "password"}
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    autoComplete="off"
                    data-testid="np-clone-token"
                  />
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    aria-label={show ? t("newProject.clone.hideToken") : t("newProject.clone.showToken")}
                    onClick={() => setShow((s) => !s)}
                  >
                    {show ? t("newProject.clone.hide") : t("newProject.clone.show")}
                  </button>
                </div>
                <small className={styles.hint}>{t("newProject.clone.tokenHint")}</small>
              </div>
            ) : (
              <label className={styles.field}>
                <span>{t("newProject.clone.savedSecret")}</span>
                <select
                  className={styles.select}
                  value={draft.variable}
                  onChange={(e) => patch({ variable: e.target.value })}
                  data-testid="np-clone-variable"
                >
                  <option value="">
                    {secrets === null
                      ? secretsError
                        ? t("newProject.clone.secretsFailed")
                        : t("newProject.clone.secretsLoading")
                      : secrets.length
                        ? t("newProject.clone.chooseSecret")
                        : t("newProject.clone.noSecrets")}
                  </option>
                  {(secrets ?? []).map((v) => (
                    <option key={v.name} value={v.name} disabled={!usable(v)}>
                      {usable(v) ? v.name : t("newProject.clone.needsReentry", { name: v.name })}
                    </option>
                  ))}
                </select>
                <small className={styles.hint}>
                  {t("newProject.clone.secretsHint", { product: brand.name })}{" "}
                  <Link to={VARIABLES_PATH} target="_blank" rel="noreferrer">
                    {t("newProject.clone.manageVariables")}
                  </Link>
                </small>
              </label>
            )}
          </>
        )}
        {draft.cloneAuth === "ssh" && (
          <p className={styles.hint}>
            {rich(t("newProject.clone.sshHint", protect({ product: brand.name })), [(s) => <code>{s}</code>])}
          </p>
        )}
      </fieldset>
    </>
  );
}

const elapsed = (t: Translate, s: number) => {
  return s < 60
    ? t("newProject.progress.seconds", { s: String(s) })
    : t("newProject.progress.minutes", { m: String(Math.floor(s / 60)), s: String(s % 60) });
};

export type CloneStage = "clone" | "project";

/** What Create is doing in clone mode: three lines, the current one timed from when it showed. */
export function CloneProgress({
  stage,
  url,
  path,
}: {
  stage: CloneStage;
  url: string;
  path: string;
}) {
  const t = useT();
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const tick = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(tick);
  }, []);
  const mark = (mine: CloneStage) =>
    stage === mine ? styles.stepNow : mine === "clone" ? styles.stepDone : styles.stepWait;
  return (
    <div className={styles.progress} role="status" data-testid="np-clone-progress">
      <ol>
        <li className={mark("clone")}>
          {rich(
            t("newProject.progress.cloning", protect({ repo: cloneLabel(url), folder: shortCwd(path) })),
            [(s) => <code>{s}</code>],
          )}
          {/* Not announced: a ticking number in a live region would be re-read every second. */}
          {stage === "clone" && (
            <span className={styles.timer} aria-hidden="true">
              {" "}
              {elapsed(t, seconds)}
            </span>
          )}
        </li>
        <li className={mark("project")}>{t("newProject.progress.project")}</li>
        <li className={styles.stepWait}>{t("newProject.progress.look")}</li>
      </ol>
      <p className={styles.hint}>{t("newProject.progress.hint")}</p>
    </div>
  );
}

const count = (n: number) => ({ count: n, n: String(n) });

function facts(t: Translate, c: PlaybookCandidate): string {
  const parts = [c.dir];
  if (c.flows !== undefined) parts.push(t("newProject.facts.flows", count(c.flows)));
  if (c.files !== undefined) parts.push(t("newProject.facts.files", count(c.files)));
  if (c.inputs_required) parts.push(t("newProject.facts.inputs", count(c.inputs_required)));
  return parts.join(" · ");
}

/** Done, clone mode: what the repository carries. A playbook is added to the Library at most;
 *  it becomes the project's playbook only through the project's own reviewed apply. */
export function RepoPlaybooks({
  found,
  project,
  onLook,
  onPick,
  onReview,
}: {
  found: Found | null;
  project: string;
  onLook: () => void;
  onPick: (c: PlaybookCandidate) => void;
  onReview: (playbook: string) => void;
}) {
  const t = useT();
  if (!found) return null;
  if (found.state === "looking")
    return (
      <p className={styles.hint} role="status" data-testid="np-repo-playbooks">
        {t("newProject.repo.looking")}
      </p>
    );
  if (found.state === "failed")
    return (
      <div className={styles.found} role="status" data-testid="np-repo-playbooks">
        <b>{t("newProject.repo.failed")}</b>
        <p>{t("newProject.repo.failedBody")}</p>
        {found.message && <p className={styles.hint}>{found.message}</p>}
        <div className={styles.doneActions}>
          <button type="button" className={styles.ghostBtn} onClick={onLook}>
            {t("newProject.repo.lookAgain")}
          </button>
        </div>
      </div>
    );
  const { report, imported, refused, importing } = found;
  const cs = report.candidates;
  const notes = (
    <>
      {report.partial && (
        <p className={styles.hint}>{rich(t("newProject.repo.partial"), [(s) => <code>{s}</code>])}</p>
      )}
      {report.more + report.skipped > 0 && (
        <p className={styles.hint}>{t("newProject.repo.notLooked", count(report.more + report.skipped))}</p>
      )}
    </>
  );
  if (!cs.length)
    return (
      <div data-testid="np-repo-playbooks">
        <p className={styles.hint}>{t("newProject.repo.none")}</p>
        {notes}
      </div>
    );
  const single = cs.length === 1 && imported ? cs[0] : null;
  if (single)
    return (
      <div className={styles.found} data-testid="np-repo-playbooks">
        <span className={styles.foundKicker}>{t("newProject.repo.foundOne")}</span>
        <b>{t("newProject.repo.version", { name: single.name || single.id || "", version: single.version ?? "" })}</b>
        <p className={styles.hint}>{facts(t, single)}</p>
        <p>{t("newProject.repo.added")}</p>
        {imported!.unflushed && (
          <p className={styles.warn} role="status" data-testid="np-repo-unflushed">
            {t("newProject.repo.unflushed")}
          </p>
        )}
        <div className={styles.doneActions}>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => onReview(imported!.id)}
            data-testid="np-repo-review"
          >
            {t("newProject.repo.reviewThis")}
          </button>
        </div>
        {notes}
      </div>
    );
  return (
    <div className={styles.found} data-testid="np-repo-playbooks">
      <span className={styles.foundKicker}>{t("newProject.repo.foundMany", count(cs.length))}</span>
      {cs.length > 1 && <p>{t("newProject.repo.pickOne")}</p>}
      <ul className={styles.candidates}>
        {cs.map((c) => {
          const mine = imported?.dir === c.dir;
          return (
            <li key={c.dir}>
              <div>
                <b>
                  {c.valid ? `${c.name || c.id} · ${c.version}` : c.dir.split("/").pop()}
                </b>
                <p className={styles.hint}>
                  {!c.examined
                    ? t("newProject.repo.notExamined", { dir: c.dir })
                    : !c.valid
                      ? t("newProject.repo.invalid", {
                          dir: c.dir,
                          problem: c.problem ?? t("newProject.repo.unknownProblem"),
                        })
                      : c.library === "different"
                        ? t("newProject.repo.different", {
                            dir: c.dir,
                            // As the template printed it (a "different" candidate always has an id).
                            id: String(c.id),
                            version: c.library_version ?? "",
                          })
                        : mine
                          ? t("newProject.repo.mine", { facts: facts(t, c) })
                          : t("newProject.repo.notImported", { facts: facts(t, c) })}
                </p>
                {mine && imported!.unflushed && (
                  <p className={styles.warn} role="status" data-testid="np-repo-unflushed">
            {t("newProject.repo.unflushed")}
          </p>
                )}
                {refused?.dir === c.dir && (
                  <p className={styles.error} role="alert">
                    {said(t, refused.message)}
                  </p>
                )}
              </div>
              {c.valid && c.library === "different" && c.id && (
                <Link className={styles.ghostBtn} to={playbookPath(c.id)}>
                  {t("newProject.repo.openMine")}
                </Link>
              )}
              {c.valid && c.library !== "different" && (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  disabled={!!importing}
                  onClick={() => (mine ? onReview(imported!.id) : onPick(c))}
                >
                  {importing === c.dir ? t("newProject.repo.adding") : t("newProject.repo.review")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {notes}
      <Link className={styles.edit} to={projectPath(project, "playbook")}>
        {t("newProject.repo.openScreen")}
      </Link>
    </div>
  );
}
