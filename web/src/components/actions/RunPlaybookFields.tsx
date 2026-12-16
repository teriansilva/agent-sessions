/** "Run a playbook" in the wizard's What step (#2221 P3): a project, one procedure of the playbook
 *  deployed in it, and the team that runs it. Each run starts ONE mission from that procedure.
 *
 *  The procedures, the inputs a pull request may pick and the team come from the server's read
 *  (`GET /api/actions/procedures`): the team is what the specialist pool gives the procedure now,
 *  shown with the same lines the consent will show. The save checks all of it again and pins the
 *  plan. On a webhook from the list a run can be about one item: the delivery names it by a
 *  repository address (one of those written here) and a number, and never chooses anything else. */
import { useEffect, useState } from "react";

import { api } from "../../lib/api";
import {
  CONDITIONS_MAX,
  errorWords,
  PLAY_PATHS,
  PLAY_PER_ITEM_MAX,
  PLAY_UNATTENDED_DAYS,
  type ConditionDraft,
  type EditorForm,
  type PlayClose,
  type PlayItem,
  type PlayStart,
} from "../../lib/automations";
import type { ActionProcedures } from "../../types/actions";
import type { ShapeField } from "../../types/webhooks";
import styles from "../automations/automations.module.css";
import { ConditionRow } from "../automations/wizard/StepEvents";
import { Fold, Seg } from "../automations/wizard/bits";
import w from "../automations/wizard/wizard.module.css";

type Update = (fn: (f: EditorForm) => EditorForm) => void;

export function RunPlaybookFields({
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
  const [read, setRead] = useState<{ project: string; got: ActionProcedures | null; error: string }>({
    project: "",
    got: null,
    error: "",
  });
  const [planOpen, setPlanOpen] = useState(false);
  const [wakeOpen, setWakeOpen] = useState<boolean | null>(null);
  const setWake = (playWake: ConditionDraft[]) => update((x) => ({ ...x, playWake }));
  const projectId = form.projectId;
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    api.actionProcedures(projectId).then(
      (got) => live && setRead({ project: projectId, got, error: "" }),
      (e: unknown) =>
        live && setRead({ project: projectId, got: null, error: errorWords(e, "Couldn’t read its playbook.") }),
    );
    return () => {
      live = false;
    };
  }, [projectId]);
  const current = read.project === projectId ? read : { got: null, error: "" };
  const listed = current.got?.procedures ?? [];
  const chosen = listed.find((p) => p.flow_id === form.playFlow) ?? null;
  const project = projects.find((p) => p.id === projectId);
  const released = current.got?.unattended === true;
  const variables = Object.keys(chosen?.variables ?? {});

  // The team is the server's proposal for the chosen procedure: taken when the procedure is
  // picked, and again when a saved automation's own team is empty. A saved team stays as it is.
  const pick = (flowId: string) => {
    const p = listed.find((x) => x.flow_id === flowId);
    update((x) => ({ ...x, playFlow: flowId, playTeam: { ...(p?.team ?? {}) }, playVariable: "" }));
  };
  const teamRows = Object.entries(form.playTeam).sort(([a], [b]) => a.localeCompare(b));
  const proposed = chosen?.team ?? null;
  const differs =
    proposed !== null && chosen !== null && JSON.stringify(sorted(proposed)) !== JSON.stringify(sorted(form.playTeam));

  return (
    <div className={styles.fields} data-testid="run-playbook-fields">
      <div className={styles.field}>
        <label className={styles.label} htmlFor={f("play-project")}>
          Project
        </label>
        <select
          id={f("play-project")}
          className={styles.control}
          value={projectId}
          onChange={(e) =>
            update((x) => ({ ...x, projectId: e.target.value, playFlow: "", playTeam: {}, playVariable: "" }))
          }
          data-testid="play-project"
        >
          <option value="">Choose a project…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.default_folder ? ` · ${p.default_folder}` : ""}
            </option>
          ))}
          {projectId && !project && <option value={projectId}>{projectId}</option>}
        </select>
      </div>

      <div className={styles.field}>
        <label className={styles.label} htmlFor={f("play-flow")}>
          Procedure
        </label>
        <select
          id={f("play-flow")}
          className={styles.control}
          value={form.playFlow}
          disabled={!projectId}
          onChange={(e) => pick(e.target.value)}
          aria-describedby={f("play-flow-hint")}
          data-testid="play-flow"
        >
          <option value="">
            {!projectId
              ? "Choose a project first"
              : current.got
                ? listed.length
                  ? "Choose a procedure…"
                  : "No procedure here"
                : current.error
                  ? "Couldn’t read its playbook"
                  : "Reading its playbook…"}
          </option>
          {listed.map((p) => (
            <option key={p.flow_id} value={p.flow_id} disabled={!p.ready || p.team === null}>
              {p.title}
              {!p.ready ? " — not ready" : p.team === null ? " — no team fits" : ""}
            </option>
          ))}
          {form.playFlow && !chosen && <option value={form.playFlow}>{form.playFlow}</option>}
        </select>
        {current.error ? (
          <p id={f("play-flow-hint")} className={styles.hint} role="alert" data-testid="play-flow-error">
            {current.error}
          </p>
        ) : current.got?.reason ? (
          <p id={f("play-flow-hint")} className={styles.hint} role="status" data-testid="play-no-playbook">
            {capital(current.got.reason)}. Deploy a playbook in this project first.
          </p>
        ) : (
          <p id={f("play-flow-hint")} className={styles.hint}>
            {current.got?.playbook
              ? `From the playbook “${current.got.playbook.name}” deployed in this project. `
              : ""}
            Each run starts one mission from this procedure. A delivery never chooses it.
          </p>
        )}
        {listed
          .filter((p) => !p.ready || p.team === null)
          .map((p) => (
            <p key={p.flow_id} className={styles.hint} data-testid="play-flow-unusable">
              {p.title}: {p.ready ? p.team_reason : p.reason}
            </p>
          ))}
      </div>

      {form.playFlow && (
        <div className={`${styles.field} ${styles.full}`} data-testid="play-team">
          <span className={styles.label}>Team</span>
          {teamRows.length ? (
            <ul className={styles.scopeLines} aria-label="Team">
              {teamRows.map(([step, who]) => (
                <li key={step} data-testid="play-team-row">
                  {step}: {who.id} v{who.version}
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.hint}>This procedure has no agent steps.</p>
          )}
          <p className={styles.hint}>
            One specialist version per agent step, from your specialist pool. It is pinned when you approve: a
            specialist you edit later asks for your approval again before anything runs.
          </p>
          {differs && (
            <div className={styles.notice} role="status" data-testid="play-team-differs">
              <strong>Your pool would now give another team</strong>
              <span>This automation keeps the team you approved until you take the new one.</span>
              <div className={styles.noticeRow}>
                <button
                  type="button"
                  className={styles.ghost}
                  onClick={() => update((x) => ({ ...x, playTeam: { ...proposed } }))}
                  data-testid="play-team-take"
                >
                  Use the pool’s team
                </button>
              </div>
            </div>
          )}
          {chosen && chosen.lines.length > 0 && !differs && (
            <Fold summary="What each run’s plan covers" open={planOpen} onToggle={setPlanOpen} testId="play-plan">
              <ul className={styles.scopeLines}>
                {chosen.lines.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </Fold>
          )}
        </div>
      )}

      <div className={`${styles.field} ${styles.full}`}>
        <span className={styles.label}>Who approves each run</span>
        {/* Offered only where it can be chosen: an install that has not released unattended runs
            shows the one answer it has, and a saved unattended automation can still be set back. */}
        {(released || form.playStart === "unattended") && (
          <Seg<PlayStart>
            label="Who approves each run"
            value={form.playStart}
            onChange={(v) => update((x) => ({ ...x, playStart: v }))}
            testId="play-start"
            options={[
              { value: "approval", label: "You approve each run" },
              { value: "unattended", label: "Unattended" },
            ]}
          />
        )}
        {form.playStart === "approval" ? (
          <p className={styles.hint} data-testid="play-start-what">
            Each run prepares the mission, its plan and its team, then waits. No agent starts until you approve
            that mission’s plan on its card.
          </p>
        ) : (
          <p className={`${styles.notice} ${styles.noticeWarn}`} role="status" data-testid="play-start-what">
            <strong>Agents start without asking you</strong>
            <span>
              Each run approves this plan itself, under a standing consent that ends with this automation’s
              expiry (set one in the next step, at most {PLAY_UNATTENDED_DAYS} days ahead). Turning the automation
              off or changing it withdraws that consent. Its agents still never skip tool prompts, and nothing
              here merges.
            </span>
          </p>
        )}
        {current.got && !released && (
          <p className={styles.hint} data-testid="play-unattended-held">
            Unattended runs are not released on this BattleLab yet, so every run waits for your approval.
          </p>
        )}
      </div>

      <div className={`${styles.field} ${styles.full}`}>
        <span className={styles.label}>Who closes each mission</span>
        <Seg<PlayClose>
          label="Who closes each mission"
          value={form.playClose}
          onChange={(v) => update((x) => ({ ...x, playClose: v }))}
          testId="play-close"
          options={[
            { value: "operator", label: "You close it" },
            { value: "routine", label: "It closes itself" },
          ]}
        />
        {form.playClose === "operator" ? (
          <p className={styles.hint} data-testid="play-close-what">
            A finished mission waits in review until you close it.
          </p>
        ) : (
          <p className={`${styles.notice} ${styles.noticeWarn}`} role="status" data-testid="play-close-what">
            <strong>A finished mission closes without asking you</strong>
            <span>
              Only once it is in review with every check met, every step of its plan done and nothing waiting
              for you, and only while this automation is on and unchanged. Anything else stays in review for
              you. A step the playbook gives to you (such as a merge) keeps it open until you have done it.
            </span>
          </p>
        )}
      </div>

      {listHook && (
        <div className={`${styles.field} ${styles.full}`}>
          <span className={styles.label}>Each run is about</span>
          <Seg<"none" | Exclude<PlayItem, "">>
            label="Each run is about"
            value={form.playItem || "none"}
            onChange={(v) =>
              update((x) =>
                v === "none"
                  ? { ...x, playItem: "", playVariable: "" }
                  : {
                      ...x,
                      playItem: v,
                      playNumberPath: PLAY_PATHS[v].number,
                      playRevisionPath: PLAY_PATHS[v].revision,
                      playVariable: v === "pull_request" ? x.playVariable : "",
                    },
              )
            }
            testId="play-item"
            options={[
              { value: "none", label: "Nothing in particular" },
              { value: "pull_request", label: "One pull request" },
              { value: "issue", label: "One issue" },
            ]}
          />
          <p className={styles.hint}>
            {form.playItem
              ? "One item has at most one run going. An event for an item whose run is going starts no second run."
              : "Every delivery its conditions choose starts a run."}
          </p>
        </div>
      )}

      {listHook && form.playItem && (
        <>
          <datalist id={f("play-shape")}>
            {shape
              .filter((s) => !s.path.includes("[]"))
              .map((s) => (
                <option key={s.path} value={s.path} />
              ))}
          </datalist>
          <div className={`${styles.field} ${styles.full}`}>
            <label className={styles.label} htmlFor={f("play-repos")}>
              Repositories an item may come from
            </label>
            <textarea
              id={f("play-repos")}
              className={`${styles.control} ${styles.mono}`}
              rows={2}
              value={form.playRepos}
              placeholder="https://forge.example/owner/name"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => update((x) => ({ ...x, playRepos: e.target.value }))}
              aria-describedby={f("play-repos-hint")}
              data-testid="play-repos"
            />
            <p id={f("play-repos-hint")} className={styles.hint}>
              One web address per line. A delivery that names any other repository starts nothing.
            </p>
          </div>
          <PathField
            id={f("play-repo-path")}
            list={f("play-shape")}
            label="Repository address in the delivery"
            value={form.playRepoPath}
            placeholder="repository.html_url"
            onChange={(v) => update((x) => ({ ...x, playRepoPath: v }))}
            testId="play-repo-path"
          />
          <PathField
            id={f("play-number-path")}
            list={f("play-shape")}
            label="Number in the delivery"
            value={form.playNumberPath}
            placeholder={PLAY_PATHS[form.playItem].number}
            onChange={(v) => update((x) => ({ ...x, playNumberPath: v }))}
            testId="play-number-path"
          />
          <PathField
            id={f("play-revision-path")}
            list={f("play-shape")}
            label="Revision in the delivery (optional)"
            value={form.playRevisionPath}
            placeholder="pull_request.head.sha"
            hint="With it, the same item at the same revision runs once, however often the event is sent."
            onChange={(v) => update((x) => ({ ...x, playRevisionPath: v }))}
            testId="play-revision-path"
          />
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("play-per-item")}>
              Runs per item, ever
            </label>
            <input
              id={f("play-per-item")}
              className={styles.control}
              type="number"
              inputMode="numeric"
              min={1}
              max={PLAY_PER_ITEM_MAX}
              value={Number.isFinite(form.playPerItem) ? form.playPerItem : ""}
              onChange={(e) => update((x) => ({ ...x, playPerItem: Number(e.target.value) }))}
              aria-describedby={f("play-per-item-hint")}
              data-testid="play-per-item"
            />
            <p id={f("play-per-item-hint")} className={styles.hint}>
              After this many runs for one item, further events for it are skipped.
            </p>
          </div>
          {form.playItem === "pull_request" && (variables.length > 0 || form.playVariable) && (
            <div className={styles.field}>
              <label className={styles.label} htmlFor={f("play-variable")}>
                The pull request picks
              </label>
              <select
                id={f("play-variable")}
                className={styles.control}
                value={form.playVariable}
                onChange={(e) => update((x) => ({ ...x, playVariable: e.target.value }))}
                aria-describedby={f("play-variable-hint")}
                data-testid="play-variable"
              >
                <option value="">Nothing: the branch the playbook was deployed for</option>
                {variables.map((v) => (
                  <option key={v} value={v}>
                    {v}: its head branch
                  </option>
                ))}
                {form.playVariable && !variables.includes(form.playVariable) && (
                  <option value={form.playVariable}>{form.playVariable}</option>
                )}
              </select>
              <p id={f("play-variable-hint")} className={styles.hint}>
                BattleLab looks the number up among the open pull requests of the repository the procedure was
                reviewed for and takes its head branch. No text of the delivery reaches the plan.
              </p>
            </div>
          )}
          <div className={`${styles.field} ${styles.full}`} data-testid="play-wake">
            <Fold
              summary={
                form.playWake.length
                  ? `Events that only wake a run (${form.playWake.length})`
                  : "Events that only wake a run"
              }
              open={wakeOpen ?? form.playWake.length > 0}
              onToggle={setWakeOpen}
              testId="play-wake-fold"
            >
              <p className={styles.hint}>
                An event all of these hold for never starts a run, whatever step 2 says. If a run is going
                for its item, that run’s mission reads its evidence again (a review that just arrived, a
                check that just finished); otherwise nothing happens. An event for an item whose run is
                going wakes it the same way, with or without these.
              </p>
              <datalist id={f("wake-shape")}>
                {shape.map((x) => (
                  <option key={x.path} value={x.path}>
                    {x.type}
                  </option>
                ))}
              </datalist>
              {form.playWake.map((c, i) => (
                <ConditionRow
                  key={i}
                  i={i}
                  c={c}
                  f={(name) => f(`wake-${name}`)}
                  shape={shape}
                  onChange={(patch) => setWake(form.playWake.map((x, j) => (j === i ? { ...x, ...patch } : x)))}
                  onRemove={() => setWake(form.playWake.filter((_, j) => j !== i))}
                />
              ))}
              <div className={w.actions}>
                <button
                  type="button"
                  className={styles.ghost}
                  disabled={form.playWake.length >= CONDITIONS_MAX}
                  onClick={() =>
                    setWake([
                      ...form.playWake,
                      { path: "", op: "exists", values: [{ text: "", type: "text", unset: true }] },
                    ])
                  }
                  data-testid="play-wake-add"
                >
                  Add a condition
                </button>
              </div>
            </Fold>
          </div>
        </>
      )}

      <p className={`${styles.hint} ${styles.full}`} data-testid="run-playbook-what">
        A run that is interrupted before its mission is known is never started again on its own: its item waits
        for you. The mission’s agents never skip tool prompts, nothing here merges or deploys, and the playbook’s
        operator steps (such as a merge) stay yours.
      </p>
    </div>
  );
}

function PathField({
  id,
  list,
  label,
  value,
  placeholder,
  hint,
  onChange,
  testId,
}: {
  id: string;
  list: string;
  label: string;
  value: string;
  placeholder: string;
  hint?: string;
  onChange: (v: string) => void;
  testId: string;
}) {
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className={`${styles.control} ${styles.mono}`}
        list={list}
        value={value}
        maxLength={160}
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value.trim())}
        data-testid={testId}
      />
      {hint && <p className={styles.hint}>{hint}</p>}
    </div>
  );
}

function sorted(team: Record<string, { id: string; version: number }>): [string, string, number][] {
  return Object.entries(team)
    .map(([step, who]): [string, string, number] => [step, who.id, who.version])
    .sort(([a], [b]) => a.localeCompare(b));
}

function capital(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}
