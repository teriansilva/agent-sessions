/** Project → Playbook (#2143 P2, #1949): the project's playbook, and every change to it, on the
 *  server flow the New project wizard uses (#1191) — review → confirm → bind → apply → verify, and
 *  remove/plan → remove. Nothing here is a new mechanism: the wizard's hook runs in existing-project
 *  mode (`project_id`, never `create`), and its library, inputs, review and removal pieces are reused.
 *
 *  - **None / removed:** the library; choosing one reviews it, and Apply writes it.
 *  - **Applied:** what is deployed, a verification (run when the tab opens and on Verify again; it
 *    has no stored time), the inputs it reads, and Review update · Verify again · Change playbook… ·
 *    Remove playbook…. Changing is a reviewed REMOVE, then the library — never an in-place swap.
 *  - **Interrupted:** the recorded operation and what each path reached, and Resume (#2263): it
 *    sends the recorded id alone, so any page can finish it, and the server finishes only that one
 *    operation from its own journal. Resume binding stops at bound; applying is its own step, with
 *    the resumed bind's review, or a fresh review once that has expired.
 *  - **Archived:** no deploy action (the server refuses one with 409); verify and remove still work.
 *  A refused write shows the server's words as they came. */
import { ArrowRight, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Callsign, Panel } from "../../components/hud/Panel";
import { Led, type LedTone } from "../../components/hud/Meters";
import {
  ProjectPlaybookInputs,
  ProjectPlaybookLibrary,
  ProjectPlaybookReview,
  type ProjectPlaybookState,
} from "../../components/playbooks/ProjectPlaybook";
import { ProjectPlaybookRemove } from "../../components/playbooks/ProjectPlaybookRemove";
import type { Manifest } from "../../components/playbooks/playbookDraft";
import { errorSaid } from "../../components/playbooks/usePlaybooks";
import { usePlaybookGlobals } from "../../components/playbooks/usePlaybookGlobals";
import { useProjectPlaybook } from "../../components/playbooks/useProjectPlaybook";
import action from "../../components/ui/actionButton.module.css";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { VARIABLES_PATH } from "../../lib/routes";
import type { ProjectPickerEntity } from "../../lib/projectPickerStore";
import type { DeploymentStatus } from "../../types/playbookDeployment";
import type { PlaybookDetail } from "../../types/playbooks";
import { ReadFailed } from "./ProjectBits";
import { usePlaybookDeployment, type FleetRow, type Verification } from "./projectPlaybookData";
import styles from "./projects.module.css";

type Check = Verification["checks"][string] & {
  problems?: Record<string, string>;
  probed?: boolean;
  targets?: unknown[];
  requested?: string[];
};
type Line = { name: string; label: string; tone: LedTone; text: string };
type Translate = ReturnType<typeof useT>;

const CHECK_LABELS: Record<string, (t: Translate) => string> = {
  variables: (t) => t("projectPlaybook.check.variables"),
  materials: (t) => t("projectPlaybook.check.materials"),
  binaries: (t) => t("projectPlaybook.check.binaries"),
  instructions: (t) => t("projectPlaybook.check.instructions"),
  connections: (t) => t("projectPlaybook.check.connections"),
  capabilities: (t) => t("projectPlaybook.check.capabilities"),
};

const PASSED: Record<string, (t: Translate) => string> = {
  variables: (t) => t("projectPlaybook.check.variablesPassed"),
  materials: (t) => t("projectPlaybook.check.materialsPassed"),
  binaries: (t) => t("projectPlaybook.check.binariesPassed"),
  instructions: (t) => t("projectPlaybook.check.instructionsPassed"),
};

const count = (n: number) => ({ count: n, n: String(n) });

/** One verify check as a readout. Red only where a check reports a real failure (a missing
 *  binary, a drifted file); a value only a human can give (an input, an agent's instructions) is
 *  amber; a check that does not probe is idle. */
function checkLine(t: Translate, name: string, c: Check): Line {
  const label = CHECK_LABELS[name]?.(t) ?? name;
  const list = (xs?: string[]) => (xs ?? []).join(", ");
  if (name === "connections") {
    const n = c.targets?.length ?? 0;
    return { name, label, tone: "idle", text: t("projectPlaybook.check.notProbed", count(n)) };
  }
  if (name === "capabilities") {
    return {
      name,
      label,
      tone: "idle",
      text: c.requested?.length
        ? t("projectPlaybook.check.requested", { list: list(c.requested) })
        : t("projectPlaybook.check.noneRequested"),
    };
  }
  if (c.ok !== false) {
    return { name, label, tone: "up", text: PASSED[name]?.(t) ?? t("projectPlaybook.check.passed") };
  }
  if (name === "variables") {
    const problems = Object.entries(c.problems ?? {}).map(([n, why]) => `${n}: ${why}`);
    return { name, label, tone: "att", text: problems.join(" · ") || t("projectPlaybook.check.inputNeedsValue") };
  }
  if (name === "instructions")
    return { name, label, tone: "att", text: t("projectPlaybook.check.missingFor", { list: list(c.missing) }) };
  const parts = [
    c.error,
    c.missing?.length ? t("projectPlaybook.check.missing", { list: list(c.missing) }) : "",
    c.drift?.length ? t("projectPlaybook.check.drift", { list: list(c.drift) }) : "",
  ];
  return { name, label, tone: "down", text: parts.filter(Boolean).join(" · ") || t("projectPlaybook.check.failed") };
}

function hhmm(d: Date): string {
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function ProjectPlaybookTab({ entity }: { entity: ProjectPickerEntity }) {
  const t = useT();
  const data = usePlaybookDeployment(entity.id);
  const destination = entity.default_folder || entity.folders[0] || "";
  const book = useProjectPlaybook(destination, false, entity.id);
  const globals = usePlaybookGlobals(!!book.id);
  // `update`: reviewing a new revision of the deployed playbook. `choose`: the library after a
  // Change playbook… removal. Both end in the same review → apply.
  const [flow, setFlow] = useState<"update" | "choose" | null>(null);
  const [applying, setApplying] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [done, setDone] = useState<Said | null>(null);
  // A resume (#2263): `bound` holds the receipt a resumed bind answered, for the separate apply;
  // `refused` is the server's refusal, verbatim.
  const [resuming, setResuming] = useState(false);
  const [bound, setBound] = useState<string | null>(null);
  const [refused, setRefused] = useState<Said | null>(null);
  const status = data.status;

  // `?playbook=<id>` (#2519): the New project wizard found a playbook in the cloned repository and
  // added it to the Library. Choose it here ONCE, when the project has none: that only opens the
  // same review a tap on its card opens. Nothing is bound or written by arriving on this URL.
  const [params] = useSearchParams();
  const wanted = params.get("playbook") ?? "";
  const preselected = useRef(false);
  const selectWanted = book.select;
  const free = !!status && !status.playbook_id && !status.operation && !entity.archived;
  useEffect(() => {
    if (preselected.current || !free || !/^[a-z][a-z0-9-]{1,47}$/.test(wanted)) return;
    preselected.current = true;
    selectWanted(wanted);
  }, [free, wanted, selectWanted]);

  const finish = async (verified: Verification | null, what: Said) => {
    await data.reload(verified);
    if (verified) {
      setFlow(null);
      setDone(what);
    }
  };
  const apply = async (what: Said) => {
    setApplying(true);
    setDone(null);
    try {
      if (!(await book.prepare())) return;
      await finish(await book.deploy(entity.id), what);
    } finally {
      setApplying(false);
    }
  };
  const retry = async () => {
    setApplying(true);
    setDone(null);
    try {
      await finish(await book.deploy(entity.id), keep("projectPlaybook.tab.applied"));
    } finally {
      setApplying(false);
    }
  };
  const startUpdate = () => {
    if (!status?.playbook_id) return;
    setDone(null);
    setRefused(null);
    setFlow("update");
    book.select(status.playbook_id);
  };
  const removed = (result: DeploymentStatus) => {
    book.removed(result);
    setFlow(null);
    setDone(keep("projectPlaybook.tab.removed"));
    void data.reload();
  };
  /** Finish the interrupted operation the status names, by its id alone. A finished id answers its
   *  recorded result, so a second page or a lost answer lands in the same place. */
  const resume = async () => {
    const op = status?.operation;
    const id = status?.operation_id;
    if (!op || !id || resuming) return;
    setResuming(true);
    setDone(null);
    setRefused(null);
    try {
      // A resumed operation finishes the flow that started it (a Change's replacement, an update):
      // the tab then follows the server's state, never a stale local flow.
      if (op === "bind") {
        const result = await api.resumePlaybookOperation(entity.id, "bind", id);
        book.release();
        setFlow(null);
        setBound(result.receipt);
        setDone(keep("projectPlaybook.tab.bindFinished"));
        await data.reload();
      } else if (op === "apply") {
        await api.resumePlaybookOperation(entity.id, "apply", id);
        book.release();
        setFlow(null);
        await data.reload();
        setDone(keep("projectPlaybook.tab.applied"));
      } else {
        const result = await api.resumePlaybookOperation(entity.id, "remove", id);
        book.release();
        removed(result);
      }
    } catch (e) {
      setRefused(errorSaid(e));
      void data.reload();
    } finally {
      setResuming(false);
    }
  };
  /** Apply after a resumed bind: its own request, with the review that bind was confirmed with. */
  const applyBound = async () => {
    if (!bound || resuming) return;
    setResuming(true);
    setDone(null);
    setRefused(null);
    try {
      await api.applyPlaybook(entity.id, bound, crypto.randomUUID());
      setBound(null);
      await data.reload();
      setDone(keep("projectPlaybook.tab.applied"));
    } catch (e) {
      // An expired review can't be sent again; a fresh review is the way on.
      setBound(null);
      setRefused(errorSaid(e));
      void data.reload();
    } finally {
      setResuming(false);
    }
  };

  if (!status) {
    return data.statusError ? (
      <ReadFailed
        title={t("projectPlaybook.tab.readFailed")}
        detail={t("projectPlaybook.tab.readFailedDetail", { error: said(t, data.statusError) })}
        onRetry={() => void data.reload()}
        testId="playbook-read-failed"
      />
    ) : (
      <p className={styles.quiet}>{t("projectPlaybook.tab.reading")}</p>
    );
  }

  const none = status.state === "none" || status.state === "removed";
  const busy = applying || removing || resuming || book.busy;
  // The server's state outranks the local flow. While an operation is unsettled (interrupted, or
  // bound with this page's request still held) no library and no review is offered: a fresh review
  // or another choice would drop the only request that can resume it, and the server refuses any
  // other operation until that one settles.
  const unresolved = status.state === "interrupted" || (status.state === "bound" && !!book.held);
  const choosing = !unresolved && (none || flow === "choose");
  const updating = !unresolved && flow === "update" && (status.state === "applied" || status.state === "bound");
  return (
    <div className={styles.body} data-testid="project-playbook-tab">
      {data.statusError && (
        <p className="nj-error" role="alert">
          {t("projectPlaybook.tab.refreshFailed", { error: said(t, data.statusError) })}
        </p>
      )}
      {applying ? (
        <Applying book={book} />
      ) : choosing ? (
        <ChoosePanel entity={entity} book={book} globals={globals} busy={busy} onApply={() => void apply(keep("projectPlaybook.tab.appliedVerified"))} />
      ) : (
        <>
          {updating && (
            <UpdatePanel
              book={book}
              globals={globals}
              busy={busy}
              onApply={() => void apply(keep("projectPlaybook.tab.updatedVerified"))}
              onCancel={() => setFlow(null)}
            />
          )}
          <div className={styles.pbCols}>
            <DeploymentPanel
              entity={entity}
              status={status}
              detail={data.detail}
              detailError={data.detailError}
              fleet={data.fleet}
              verification={data.verification}
              verifiedAt={data.verifiedAt}
              verifyError={data.verifyError}
              verifying={data.verifying}
              onVerify={() => void data.verify()}
              book={book}
              busy={busy}
              updating={updating}
              onUpdate={startUpdate}
              onRetry={() => void retry()}
              onResume={() => void resume()}
              resuming={resuming}
              refused={refused}
              boundReceipt={bound}
              onApplyBound={() => void applyBound()}
              onRemoving={setRemoving}
              onRemoved={removed}
              onChanged={(result) => {
                book.removed(result);
                setDone(null);
                setFlow("choose");
                void data.reload();
              }}
              onRemoveFailed={() => void data.reload()}
            />
            <InputsPanel detail={data.detail} verification={data.verification} fleet={data.fleet} />
          </div>
        </>
      )}
      {book.error && !applying && (
        <p className="nj-error" role="alert" data-testid="playbook-error">
          {book.error}
        </p>
      )}
      {done && !book.error && (
        <p className={styles.quiet} role="status" data-testid="playbook-done">
          {said(t, done)}
        </p>
      )}
    </div>
  );
}

/** Review → bind → apply → verify, one stage at a time; every control waits until it settles. */
function Applying({ book }: { book: ProjectPlaybookState }) {
  const t = useT();
  const order = ["review", "bind", "apply", "verify"] as const;
  const at = book.stage === "idle" ? 0 : book.stage === "done" ? 4 : order.indexOf(book.stage);
  const words = [
    t("projectPlaybook.stage.reviewed"),
    t("projectPlaybook.stage.bound"),
    t("projectPlaybook.stage.applying"),
    t("projectPlaybook.stage.verify"),
  ];
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="pb-applying-h">
      <Callsign
        as="h2"
        id="pb-applying-h"
        title={t("projectPlaybook.outcome.title")}
        value={t("projectPlaybook.stage.now", { stage: words[Math.min(at, 3)] })}
      />
      <ol className={styles.stages} aria-label={t("projectPlaybook.stage.list")} data-testid="playbook-stages">
        {words.map((w, i) => (
          <li key={w} className={styles.ledWord} aria-current={i === at ? "step" : undefined}>
            <Led tone={i < at ? "up" : i === at ? "att" : "idle"} />
            {w}
          </li>
        ))}
      </ol>
      <p className={styles.quiet} role="status">
        {at <= 1
          ? t("projectPlaybook.stage.binding")
          : at === 2
            ? t("projectPlaybook.outcome.applying")
            : t("projectPlaybook.outcome.verifying")}
      </p>
    </Panel>
  );
}

function ChoosePanel({
  entity,
  book,
  globals,
  busy,
  onApply,
}: {
  entity: ProjectPickerEntity;
  book: ProjectPlaybookState;
  globals: ReturnType<typeof usePlaybookGlobals>;
  busy: boolean;
  onApply: () => void;
}) {
  const t = useT();
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="pb-h">
      <Callsign as="h2" id="pb-h" title={t("projectPlaybook.tab.title")} value={t("projectPlaybook.tab.none")} />
      {entity.archived ? (
        <p className={styles.text} data-testid="playbook-archived">
          {t("projectPlaybook.tab.archivedChoose", {
            name: entity.name,
            tab: t("projectPlaybook.tab.generalTab"),
          })}
        </p>
      ) : (
        <>
          <ProjectPlaybookLibrary book={book} noneHint={t("projectPlaybook.tab.noneHint")} />
          {book.id && book.detail && (
            <>
              <ProjectPlaybookInputs book={book} globals={globals} />
              <ProjectPlaybookReview book={book} />
              <div className={styles.actions}>
                <button
                  type="button"
                  className={action.primary}
                  disabled={busy || !book.reviewed || !book.canCreate}
                  onClick={onApply}
                >
                  {t("projectPlaybook.outcome.applyReviewed")}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </Panel>
  );
}

function UpdatePanel({
  book,
  globals,
  busy,
  onApply,
  onCancel,
}: {
  book: ProjectPlaybookState;
  globals: ReturnType<typeof usePlaybookGlobals>;
  busy: boolean;
  onApply: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="pb-update-h">
      <Callsign
        as="h2"
        id="pb-update-h"
        title={t("projectPlaybook.update.title")}
        value={book.detail?.name || book.id || "…"}
      />
      {book.loading && <p className={styles.quiet}>{t("projectPlaybook.update.reading")}</p>}
      {book.loadError && (
        <p className="nj-error" role="alert">
          {book.loadError}
        </p>
      )}
      {book.detail && (
        <>
          {book.detail.source === "local" && (
            <label className={styles.trust}>
              <input type="checkbox" checked={book.trust} onChange={(e) => book.setTrust(e.target.checked)} />
              {t("projectPlaybook.library.trust")}
            </label>
          )}
          <ProjectPlaybookInputs book={book} globals={globals} />
          <ProjectPlaybookReview book={book} />
        </>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={action.primary}
          disabled={busy || !book.reviewed || !book.canCreate}
          onClick={onApply}
        >
          {t("projectPlaybook.outcome.applyReviewed")}
        </button>
        <button type="button" className={action.ghost} disabled={busy} onClick={onCancel}>
          {t("projectPlaybook.update.cancel")}
        </button>
      </div>
    </Panel>
  );
}

function DeploymentPanel({
  entity,
  status,
  detail,
  detailError,
  fleet,
  verification,
  verifiedAt,
  verifyError,
  verifying,
  onVerify,
  book,
  busy,
  updating,
  onUpdate,
  onRetry,
  onResume,
  resuming,
  refused,
  boundReceipt,
  onApplyBound,
  onRemoving,
  onRemoved,
  onChanged,
  onRemoveFailed,
}: {
  entity: ProjectPickerEntity;
  status: DeploymentStatus;
  detail: PlaybookDetail | null;
  detailError: Said | null;
  fleet: FleetRow | null;
  verification: Verification | null;
  verifiedAt: Date | null;
  verifyError: Said | null;
  verifying: boolean;
  onVerify: () => void;
  book: ProjectPlaybookState;
  busy: boolean;
  updating: boolean;
  onUpdate: () => void;
  onRetry: () => void;
  onResume: () => void;
  resuming: boolean;
  refused: Said | null;
  boundReceipt: string | null;
  onApplyBound: () => void;
  onRemoving: (busy: boolean) => void;
  onRemoved: (status: DeploymentStatus) => void;
  onChanged: (status: DeploymentStatus) => void;
  onRemoveFailed: () => void;
}) {
  const t = useT();
  const applied = status.state === "applied";
  const interrupted = status.state === "interrupted";
  const op = interrupted ? status.operation : undefined;
  // An interrupted operation resumes by its recorded id (#2263), from any page. Retry is left only
  // for a bind this page finished whose apply never started: it sends this page's own request.
  const canResume = interrupted && !!op && !!status.operation_id;
  const canRetry = status.state === "bound" && !!book.held;
  // Bound with nothing held: apply with the resumed bind's review, or review again.
  const boundIdle = status.state === "bound" && !book.held && !entity.archived && !updating;
  const update = !!fleet?.updateAvailable && !entity.archived && applied;
  const name = detail?.name || status.playbook_id || t("projectPlaybook.tab.title");
  const removable = op !== "bind";
  const stamp = fleet?.updateAvailable
    ? detail?.version
      ? t("projectPlaybook.deployed.updateTo", { version: detail.version })
      : t("projectPlaybook.deployed.update")
    : detail?.version
      ? t("projectPlaybook.deployed.version", { version: detail.version })
      : null;
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="pb-h">
      <Callsign
        as="h2"
        id="pb-h"
        title={t("projectPlaybook.tab.title")}
        value={
          interrupted
            ? t("projectPlaybook.deployed.interrupted")
            : status.state === "bound"
              ? t("projectPlaybook.deployed.bound")
              : status.state
        }
        meta={fleet?.revision ? t("projectPlaybook.deployed.rev", { rev: fleet.revision.slice(0, 7) }) : undefined}
      />
      <div className={styles.pbHead}>
        <h3 className={styles.pbName} data-testid="playbook-name">
          {name}
        </h3>
        {stamp && (
          <span className={`nj-stamp ${fleet?.updateAvailable ? styles.stampAccent : ""}`} data-testid="playbook-stamp">
            {stamp}
          </span>
        )}
      </div>
      {detailError && (
        <p className={styles.quietLine}>
          {t("projectPlaybook.deployed.detailFailed", { error: said(t, detailError) })}
        </p>
      )}
      {detail && (
        <dl className={styles.facts}>
          <div>
            <dt>{t("projectPlaybook.deployed.source")}</dt>
            <dd>{t("projectPlaybook.deployed.sourceValue", { source: detail.source })}</dd>
          </div>
          {!!detail.flows?.length && (
            <div>
              <dt>{t("projectPlaybook.deployed.flow")}</dt>
              <dd>{detail.flows[0].steps.map((s) => s.title).join(" → ")}</dd>
            </div>
          )}
        </dl>
      )}
      {interrupted && <Interrupted status={status} />}
      {refused && <Refused operation={op} bound={status.state === "bound"} text={refused} />}
      {boundIdle && (
        <p className={styles.quietLine} data-testid="playbook-bound">
          {boundReceipt ? t("projectPlaybook.deployed.boundReceipt") : t("projectPlaybook.deployed.boundIdle")}
        </p>
      )}
      {applied && (
        <VerifyBlock verification={verification} verifiedAt={verifiedAt} error={verifyError} verifying={verifying} />
      )}
      {entity.archived && (
        <p className={styles.quietLine} data-testid="playbook-archived">
          {t("projectPlaybook.deployed.archived", { name: entity.name })}
        </p>
      )}
      <div className={styles.pbActions}>
        {canResume && (
          <button type="button" className={action.primary} disabled={busy} onClick={onResume} data-testid="playbook-resume">
            <RefreshCw size={14} aria-hidden="true" />{" "}
            {resuming
              ? t("projectPlaybook.deployed.resuming")
              : op === "bind"
                ? t("projectPlaybook.deployed.resumeBind")
                : op === "remove"
                  ? t("projectPlaybook.deployed.resumeRemove")
                  : t("projectPlaybook.deployed.resumeApply")}
          </button>
        )}
        {canRetry && (
          <button type="button" className={action.primary} disabled={busy} onClick={onRetry} data-testid="playbook-retry">
            <RefreshCw size={14} aria-hidden="true" /> {t("projectPlaybook.outcome.retryApply")}
          </button>
        )}
        {boundIdle &&
          (boundReceipt ? (
            <button type="button" className={action.primary} disabled={busy} onClick={onApplyBound} data-testid="playbook-apply-bound">
              {t("projectPlaybook.outcome.applyReviewed")}
            </button>
          ) : (
            <button type="button" className={action.primary} disabled={busy} onClick={onUpdate} data-testid="playbook-review-again">
              {t("projectPlaybook.review.review")}
            </button>
          ))}
        {update && !updating && (
          <button type="button" className={action.primary} disabled={busy} onClick={onUpdate}>
            <RefreshCw size={14} aria-hidden="true" /> {t("projectPlaybook.deployed.reviewUpdate")}
          </button>
        )}
        {applied && (
          <button
            type="button"
            className={verification && !verification.ok && !update ? action.primary : action.ghost}
            disabled={busy || verifying}
            onClick={onVerify}
          >
            <ShieldCheck size={14} aria-hidden="true" /> {verifying ? t("projectPlaybook.outcome.verifying") : t("projectPlaybook.deployed.verifyAgain")}
          </button>
        )}
        {/* Both removals stay mounted while a deployment exists: the one that started an
            operation holds its id and reviewed digest, and only it can resume it. */}
        {removable && !entity.archived && (
          <ProjectPlaybookRemove
            project={entity.id}
            disabled={busy}
            onBusy={onRemoving}
            onRemoved={onChanged}
            onFailed={onRemoveFailed}
            label={t("projectPlaybook.deployed.change")}
            note={t("projectPlaybook.deployed.changeNote")}
            testId="playbook-change"
          />
        )}
        {removable && (
          <span className={styles.pushEnd}>
            <ProjectPlaybookRemove
              project={entity.id}
              disabled={busy}
              onBusy={onRemoving}
              onRemoved={onRemoved}
              onFailed={onRemoveFailed}
              label={t("projectPlaybook.deployed.remove")}
              buttonClassName={action.danger}
              testId="playbook-remove"
            />
          </span>
        )}
      </div>
      {applied && !book.error && (
        <p className={styles.quietLine}>{t("projectPlaybook.deployed.reviewNote")}</p>
      )}
    </Panel>
  );
}

/** Amber: the operation needs you, and nothing has failed. */
function Interrupted({ status }: { status: DeploymentStatus }) {
  const t = useT();
  const what =
    status.operation === "remove"
      ? t("projectPlaybook.interrupted.remove")
      : status.operation === "bind"
        ? t("projectPlaybook.interrupted.bind")
        : t("projectPlaybook.interrupted.apply");
  return (
    <div className={styles.verify} data-tone="att" data-testid="playbook-interrupted">
      <p className={styles.verifyHead}>
        <Led tone="att" />
        <b>{what}</b>
        <span>
          {rich(
            t(
              "projectPlaybook.interrupted.operation",
              protect({ id: status.operation_id ?? t("projectPlaybook.interrupted.unrecorded") }),
            ),
            [(s) => <code>{s}</code>],
          )}
        </span>
      </p>
      {!!status.files?.length && (
        <ul className={styles.checks} aria-label={t("projectPlaybook.interrupted.paths")}>
          {status.files.map((f) => (
            <li key={f.path}>
              <code>{f.path}</code>
              <span>{f.state}</span>
            </li>
          ))}
        </ul>
      )}
      <p className={styles.quietLine}>
        {status.operation === "bind"
          ? t("projectPlaybook.interrupted.bindNote")
          : status.operation === "remove"
            ? t("projectPlaybook.interrupted.removeNote")
            : t("projectPlaybook.interrupted.applyNote")}
      </p>
    </div>
  );
}

/** A refused resume or apply: the server's words, and the way on. Amber, as the boards draw it. */
function Refused({
  operation,
  bound,
  text,
}: {
  operation?: DeploymentStatus["operation"];
  bound: boolean;
  text: Said;
}) {
  const t = useT();
  return (
    <div className={styles.verify} data-tone="att" role="alert" data-testid="playbook-resume-refused">
      <p className={styles.verifyHead}>
        <Led tone="att" />
        <b>{t("projectPlaybook.refused.title")}</b>
      </p>
      <p className={styles.quietLine}>
        <code>{said(t, text)}</code>
      </p>
      <p className={styles.quietLine}>
        {operation === "apply"
          ? t("projectPlaybook.refused.apply")
          : operation === "bind"
            ? t("projectPlaybook.refused.bind")
            : bound
              ? t("projectPlaybook.refused.bound")
              : t("projectPlaybook.refused.other")}
      </p>
    </div>
  );
}

function VerifyBlock({
  verification,
  verifiedAt,
  error,
  verifying,
}: {
  verification: Verification | null;
  verifiedAt: Date | null;
  error: Said | null;
  verifying: boolean;
}) {
  const t = useT();
  if (error)
    return (
      <p className="nj-error" role="alert" data-testid="playbook-verify-error">
        {t("projectPlaybook.verify.failed", { error: said(t, error) })}
      </p>
    );
  if (!verification)
    return (
      <p className={styles.quiet}>
        {verifying ? t("projectPlaybook.outcome.verifying") : t("projectPlaybook.verify.notYet")}
      </p>
    );
  const lines = Object.entries(verification.checks).map(([n, c]) => checkLine(t, n, c as Check));
  const passed = lines.filter((l) => l.tone === "up").length;
  const failing = lines.filter((l) => l.tone === "down").length;
  const attention = lines.filter((l) => l.tone === "att").length;
  const idle = lines.filter((l) => l.tone === "idle").length;
  const tone: LedTone = failing ? "down" : attention ? "att" : "up";
  const title = failing || attention ? t("projectPlaybook.verify.needsAttention") : t("projectPlaybook.verify.verified");
  const tally = [
    t("projectPlaybook.verify.passed", count(passed)),
    failing && t("projectPlaybook.verify.failing", count(failing)),
    attention && t("projectPlaybook.verify.attention", count(attention)),
    idle && t("projectPlaybook.verify.idle", count(idle)),
  ].filter(Boolean);
  return (
    <div className={styles.verify} data-tone={tone} data-testid="playbook-verify">
      <p className={styles.verifyHead}>
        <Led tone={tone} />
        <b>{title}</b>
        <span>
          {verifiedAt
            ? t("projectPlaybook.verify.at", { time: hhmm(verifiedAt), tally: tally.join(" · ") })
            : t("projectPlaybook.verify.noTime", { tally: tally.join(" · ") })}
        </span>
      </p>
      <ul className={styles.checks} aria-label={t("projectPlaybook.verify.checks")}>
        {lines.map((l) => (
          <li key={l.name} data-tone={l.tone}>
            <span className={styles.ledWord}>
              <Led tone={l.tone} />
              {l.label}
            </span>
            <span>{l.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The inputs, and what the last verification said of each. Verify checks the DEPLOYED revision's
 *  inputs, while the declarations come from the playbook's current revision: a verdict is drawn as
 *  Filled only when the two are the same revision. Otherwise an input verify did not name is "not
 *  verified", and an input verify still reports a problem for is listed even when the current
 *  revision no longer declares it. */
function InputsPanel({
  detail,
  verification,
  fleet,
}: {
  detail: PlaybookDetail | null;
  verification: Verification | null;
  fleet: FleetRow | null;
}) {
  const t = useT();
  const manifest = detail?.documents?.["playbook.toml"] as Manifest | undefined;
  const declared = (manifest?.variables ?? []).map((v) => ({
    name: v.name,
    kind: v.kind === "secret" ? "secret" : (v.type ?? "text"),
  }));
  const problems = (verification?.checks.variables as Check | undefined)?.problems ?? {};
  const known = !!verification?.checks.variables;
  const same = !!fleet && !fleet.updateAvailable && !!detail && fleet.revision === detail.revision;
  // A deployed input verify still fails on, which the current revision no longer declares.
  const gone = Object.keys(problems)
    .filter((n) => !declared.some((d) => d.name === n))
    .map((name) => ({ name, kind: t("projectPlaybook.inputsPanel.deployed") }));
  const rows = [...declared, ...gone];
  const filled = declared.filter((v) => !problems[v.name]).length;
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="pb-inputs-h">
      <Callsign
        as="h2"
        id="pb-inputs-h"
        title={t("projectPlaybook.inputs.title")}
        value={
          rows.length
            ? known && same
              ? t("projectPlaybook.inputsPanel.filledOf", { filled: String(filled), total: String(declared.length) })
              : `${rows.length}`
            : t("projectPlaybook.tab.none")
        }
      />
      {known && !same && rows.length > 0 && (
        <p className={styles.quietLine} data-testid="playbook-inputs-revision">
          {t("projectPlaybook.inputsPanel.revision")}
        </p>
      )}
      {!rows.length ? (
        <p className={styles.quiet}>{detail ? t("projectPlaybook.inputsPanel.none") : "—"}</p>
      ) : (
        <ul className={styles.rows} aria-label={t("projectPlaybook.inputs.title")}>
          {rows.map((v) => {
            const problem = problems[v.name];
            const word = problem
              ? t("projectPlaybook.inputsPanel.waiting")
              : known && same
                ? t("projectPlaybook.inputsPanel.filled")
                : known
                  ? t("projectPlaybook.inputsPanel.notVerified")
                  : null;
            const tone: LedTone = problem ? "att" : known && same ? "up" : "idle";
            return (
              <li key={v.name} data-testid={`playbook-input-${v.name}`}>
                <span className={styles.rowMain}>
                  <b>
                    {v.name} <span className="nj-stamp">{v.kind}</span>
                  </b>
                  {problem && <span>{problem}</span>}
                </span>
                {word && (
                  <span className={styles.ledWord}>
                    <Led tone={tone} />
                    {word}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className={styles.quietLine}>{t("projectPlaybook.inputsPanel.bound")}</p>
      <Link to={VARIABLES_PATH} className={styles.link}>
        {t("projectPlaybook.inputsPanel.manage")} <ArrowRight size={13} aria-hidden="true" />
      </Link>
    </Panel>
  );
}
