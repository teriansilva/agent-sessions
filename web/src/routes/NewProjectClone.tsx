/** The New project wizard's clone mode (#2519): the Folder step's repository + sign-in fields, the
 *  running state, and the playbook the repository carries, shown on Done.
 *
 *  The typed access token is component state of the wizard and is passed in here; it is never part
 *  of the draft, storage, a URL or router state. A saved secret is named, never read: the server
 *  resolves it at the moment it clones. */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { shortCwd } from "../lib/format";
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

const SIGN_IN: readonly (readonly [CloneAuth, string])[] = [
  ["none", "None (public)"],
  ["token", "Access token"],
  ["ssh", "SSH key of this machine"],
];

/** The third Folder card when no project root is configured: off, with the reason and the way out. */
export function CloneNeedsRoot() {
  return (
    <div className={styles.cloneOff} data-testid="np-clone-off">
      <p>
        Cloning writes a whole repository to disk, so it only works inside a folder you named as a
        project root. None is set yet.
      </p>
      <Link className={styles.ghostBtn} to={PROJECTS_FOLDERS_PATH}>
        Open Projects → Folders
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
        <span>Repository address</span>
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
          placeholder="https://example.com/team/repository.git"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          data-testid="np-clone-url"
        />
        <small className={styles.hint}>
          An https:// or ssh address. Do not put a password or token in the address; sign-in goes
          below.
        </small>
      </label>

      <fieldset className={styles.signIn}>
        <legend>Sign-in</legend>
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
              <span>{label}</span>
            </label>
          ))}
        </div>

        {draft.cloneAuth === "token" && (
          <>
            <label className={styles.field}>
              <span>Username (optional)</span>
              <input
                type="text"
                value={draft.username}
                onChange={(e) => patch({ username: e.target.value })}
                placeholder="leave empty for a token-only host"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                maxLength={200}
              />
            </label>
            <div className={styles.seg} role="radiogroup" aria-label="Token">
              {(
                [
                  ["typed", "Type it now"],
                  ["variable", "A saved secret"],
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
                <label htmlFor="np-clone-token">Access token</label>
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
                    aria-label={show ? "Hide token" : "Show token"}
                    onClick={() => setShow((s) => !s)}
                  >
                    {show ? "Hide" : "Show"}
                  </button>
                </div>
                <small className={styles.hint}>
                  Used once for this clone and then forgotten. It is never written into the folder,
                  the address or a log. To keep it for later, save it under Variables and pick “A
                  saved secret”.
                </small>
              </div>
            ) : (
              <label className={styles.field}>
                <span>Saved secret</span>
                <select
                  className={styles.select}
                  value={draft.variable}
                  onChange={(e) => patch({ variable: e.target.value })}
                  data-testid="np-clone-variable"
                >
                  <option value="">
                    {secrets === null
                      ? secretsError
                        ? "Couldn’t load your secrets"
                        : "Loading…"
                      : secrets.length
                        ? "Choose a secret…"
                        : "No saved secrets yet"}
                  </option>
                  {(secrets ?? []).map((v) => (
                    <option key={v.name} value={v.name} disabled={!usable(v)}>
                      {v.name}
                      {usable(v) ? "" : " (needs its value entered again)"}
                    </option>
                  ))}
                </select>
                <small className={styles.hint}>
                  Your global secret variables, by name. BattleLab reads the value only at the
                  moment it clones.{" "}
                  <Link to={VARIABLES_PATH} target="_blank" rel="noreferrer">
                    Manage variables
                  </Link>
                </small>
              </label>
            )}
          </>
        )}
        {draft.cloneAuth === "ssh" && (
          <p className={styles.hint}>
            Uses the SSH keys and agent of the machine BattleLab runs on, as <code>git</code> in a
            terminal there would. Nothing to enter. If the host is not known to this machine yet,
            the clone stops and says so.
          </p>
        )}
      </fieldset>
    </>
  );
}

const elapsed = (s: number) => {
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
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
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const mark = (mine: CloneStage) =>
    stage === mine ? styles.stepNow : mine === "clone" ? styles.stepDone : styles.stepWait;
  return (
    <div className={styles.progress} role="status" data-testid="np-clone-progress">
      <ol>
        <li className={mark("clone")}>
          Cloning {cloneLabel(url)} into <code>{shortCwd(path)}</code>
          {/* Not announced: a ticking number in a live region would be re-read every second. */}
          {stage === "clone" && (
            <span className={styles.timer} aria-hidden="true">
              {" "}
              {elapsed(seconds)}
            </span>
          )}
        </li>
        <li className={mark("project")}>Create the project</li>
        <li className={styles.stepWait}>Look for a playbook in the repository</li>
      </ol>
      <p className={styles.hint}>
        A large repository can take a few minutes. Keep this page open until it finishes.
      </p>
    </div>
  );
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function facts(c: PlaybookCandidate): string {
  const parts = [c.dir];
  if (c.flows !== undefined) parts.push(plural(c.flows, "flow"));
  if (c.files !== undefined) parts.push(plural(c.files, "file"));
  if (c.inputs_required) parts.push(`needs ${plural(c.inputs_required, "value")} from you`);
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
  if (!found) return null;
  if (found.state === "looking")
    return (
      <p className={styles.hint} role="status" data-testid="np-repo-playbooks">
        Looking for a playbook in the repository…
      </p>
    );
  if (found.state === "failed")
    return (
      <div className={styles.found} role="status" data-testid="np-repo-playbooks">
        <b>Looking for a playbook did not finish.</b>
        <p>The project and the folder are complete. Nothing was imported.</p>
        {found.message && <p className={styles.hint}>{found.message}</p>}
        <div className={styles.doneActions}>
          <button type="button" className={styles.ghostBtn} onClick={onLook}>
            Look again
          </button>
        </div>
      </div>
    );
  const { report, imported, refused, importing } = found;
  const cs = report.candidates;
  const notes = (
    <>
      {report.partial && (
        <p className={styles.hint}>
          The repository is too large to search in full; only{" "}
          <code>.battlelab/playbooks/</code> was searched completely.
        </p>
      )}
      {report.more + report.skipped > 0 && (
        <p className={styles.hint}>
          {plural(report.more + report.skipped, "more folder")} with a playbook.toml{" "}
          {report.more + report.skipped === 1 ? "was" : "were"} not looked at.
        </p>
      )}
    </>
  );
  if (!cs.length)
    return (
      <div data-testid="np-repo-playbooks">
        <p className={styles.hint}>
          No playbook found in the repository. You can add one from your Library on the project’s
          playbook screen.
        </p>
        {notes}
      </div>
    );
  const single = cs.length === 1 && imported ? cs[0] : null;
  if (single)
    return (
      <div className={styles.found} data-testid="np-repo-playbooks">
        <span className={styles.foundKicker}>Playbook found in the repository</span>
        <b>
          {single.name || single.id} · version {single.version}
        </b>
        <p className={styles.hint}>{facts(single)}</p>
        <p>
          Added to your Library. It is not this project’s playbook yet: the review shows what it
          would change in the folder and asks for any value it needs.
        </p>
        {imported!.unflushed && (
          <p className={styles.warn} role="status" data-testid="np-repo-unflushed">
            Saved to your Library, but the disk did not confirm the write. If this machine loses
            power now, the playbook may be missing afterwards; check your Library after a
            restart.
          </p>
        )}
        <div className={styles.doneActions}>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => onReview(imported!.id)}
            data-testid="np-repo-review"
          >
            Review this playbook
          </button>
        </div>
        {notes}
      </div>
    );
  return (
    <div className={styles.found} data-testid="np-repo-playbooks">
      <span className={styles.foundKicker}>
        {plural(cs.length, "playbook")} found in the repository
      </span>
      {cs.length > 1 && <p>A project has one playbook. Pick one to review, or none.</p>}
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
                    ? `${c.dir} · not looked at: the search ran out of its budget`
                    : !c.valid
                      ? `${c.dir} · not a valid playbook: ${c.problem ?? "unknown problem"}`
                      : c.library === "different"
                        ? `${c.dir} · your Library already has “${c.id}” ${c.library_version ?? ""} with different content. Nothing was imported or replaced.`
                        : mine
                          ? `${facts(c)} · added to your Library`
                          : `${facts(c)} · not imported yet; Review adds it to your Library`}
                </p>
                {mine && imported!.unflushed && (
                  <p className={styles.warn} role="status" data-testid="np-repo-unflushed">
            Saved to your Library, but the disk did not confirm the write. If this machine loses
            power now, the playbook may be missing afterwards; check your Library after a
            restart.
          </p>
                )}
                {refused?.dir === c.dir && (
                  <p className={styles.error} role="alert">
                    {refused.message}
                  </p>
                )}
              </div>
              {c.valid && c.library === "different" && c.id && (
                <Link className={styles.ghostBtn} to={playbookPath(c.id)}>
                  Open mine
                </Link>
              )}
              {c.valid && c.library !== "different" && (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  disabled={!!importing}
                  onClick={() => (mine ? onReview(imported!.id) : onPick(c))}
                >
                  {importing === c.dir ? "Adding…" : "Review"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {notes}
      <Link className={styles.edit} to={projectPath(project, "playbook")}>
        Open the project’s playbook screen
      </Link>
    </div>
  );
}
