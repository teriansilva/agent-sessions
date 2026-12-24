/** Your playbooks and the existing deploy contract inside the New project wizard (#1187), laid out
 *  to use the page (#1508): the library is a grid of radio cards, inputs are cards whose source
 *  picker shows what each choice resolves to, and the agent steps are one table. */
import { useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import {
  engineColor,
  engineInfo,
  engineLabel,
  offeredModels,
  useEngineRoster,
} from "../../app/engineRoster";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { settingsPath } from "../../routes/settingsTabs";
import type { PlaybookCardData } from "../../types/playbooks";
import { bindingRole } from "../../types/playbooks";
import { ProjectPlaybookRemove } from "./ProjectPlaybookRemove";
import { inputState, sourceLabels, type Globals } from "./playbookInputState";
import { playbookMissing, usePlaybookGlobals } from "./usePlaybookGlobals";
import type { useProjectPlaybook } from "./useProjectPlaybook";
import buttons from "../ui/actionButton.module.css";
import styles from "./ProjectPlaybook.module.css";

/** A card's source as its tag words it: the id in English (`bundled`), translated elsewhere. */
function sourceTag(t: ReturnType<typeof useT>, source: string): string {
  switch (source) {
    case "local":
      return t("projectPlaybook.library.tag.local");
    case "bundled":
      return t("projectPlaybook.library.tag.bundled");
    case "catalog":
      return t("projectPlaybook.library.tag.catalog");
    default:
      return source;
  }
}
export type ProjectPlaybookState = ReturnType<typeof useProjectPlaybook>;

function counts(card: PlaybookCardData, t: ReturnType<typeof useT>): string[] {
  const steps = (card.flows ?? []).reduce(
    (n, f) => n + f.steps.filter((s) => s.actor.kind === "agent").length,
    0,
  );
  const out: string[] = [];
  const n = (count: number) => ({ count, n: String(count) });
  if (card.ships) {
    out.push(t("projectPlaybook.library.files", n(card.ships.materials)));
    out.push(t("projectPlaybook.library.inputs", n(card.ships.variables)));
  }
  out.push(t("projectPlaybook.library.agentSteps", n(steps)));
  return out;
}

export function ProjectPlaybookLibrary({
  book,
  noneHint,
}: {
  book: ProjectPlaybookState;
  /** What choosing "No playbook" means where the library is shown (by default: "Create the
   *  project without files or workflow instructions."). */
  noneHint?: string;
}) {
  const t = useT();
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("");
  const shown = (book.library?.playbooks ?? []).filter(
    (p) =>
      (!source || p.source === source) &&
      [
        p.id,
        p.name,
        p.summary,
        ...(p.flows ?? []).flatMap((f) => f.steps.map((s) => s.title)),
      ]
        .join(" ")
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  return (
    <div className={styles.root}>
      <p className={styles.lede}>
        {t("projectPlaybook.library.lede")}{" "}
        <span data-testid="project-playbook-gallery-hint">
          {t("projectPlaybook.library.galleryHint")}
        </span>
      </p>
      {book.defaultNotice && (
        <p role="status" className={styles.warning}>
          {book.defaultNotice}
        </p>
      )}
      {book.libraryError && (
        <div role="alert" className={styles.warning}>
          {book.libraryError}{" "}
          <button
            className={buttons.ghost}
            onClick={() => void book.reloadLibrary()}
          >
            {t("projectPlaybook.library.reload")}
          </button>
        </div>
      )}
      <div className={styles.bar}>
        <label>
          <span className="sr-only">{t("projectPlaybook.library.search")}</span>
          <input
            type="search"
            aria-label={t("projectPlaybook.library.search")}
            placeholder={t("projectPlaybook.library.searchPlaceholder")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <label>
          <span className="sr-only">{t("projectPlaybook.library.source")}</span>
          <select
            aria-label={t("projectPlaybook.library.source")}
            value={source}
            onChange={(e) => setSource(e.target.value)}
          >
            <option value="">{t("projectPlaybook.library.allSources")}</option>
            <option value="local">{t("projectPlaybook.library.local")}</option>
            <option value="bundled">{t("projectPlaybook.library.bundled")}</option>
            <option value="catalog">{t("projectPlaybook.library.catalog")}</option>
          </select>
        </label>
      </div>
      {/* NATIVE radios drawn as cards, like New session's agent tiles (#1436): arrow keys, Tab
          order and screen-reader semantics are the browser's own. */}
      <div className={styles.library} role="radiogroup" aria-label={t("projectPlaybook.library.group")}>
        <label className={`${styles.option} ${styles.none}`}>
          <input
            type="radio"
            name="project-playbook"
            checked={!book.id}
            onChange={() => book.select(null)}
          />
          <span className={styles.optionHead}>
            <b>{t("projectPlaybook.library.none")}</b>
            <span className={styles.optionHint}>{noneHint ?? t("projectPlaybook.library.noneHint")}</span>
          </span>
        </label>
        {shown.map((card) => {
          const on = card.id === book.id;
          return (
            <div
              key={`${card.source}:${card.id}`}
              className={styles.optionCell}
              data-testid={`playbook-card-${card.id}`}
            >
              <label className={`${styles.option} ${card.ok ? "" : styles.invalid}`}>
                <input
                  type="radio"
                  name="project-playbook"
                  checked={on}
                  disabled={!card.ok}
                  onChange={() => book.select(card.id)}
                />
                <span className={styles.optionHead}>
                  <b>{card.name || card.id}</b>
                  <span className={styles.sourceTag}>{sourceTag(t, card.source)}</span>
                  {card.default && <span className={styles.sourceTag}>{t("projectPlaybook.library.defaultTag")}</span>}
                </span>
                {card.ok ? (
                  <>
                    {card.summary && (
                      <span className={styles.optionHint}>{card.summary}</span>
                    )}
                    {!!card.flows?.length && (
                      <span className={styles.chips}>
                        {card.flows.flatMap((f) =>
                          f.steps.map((s) => (
                            <span key={`${f.id}:${s.id}`}>{s.title}</span>
                          )),
                        )}
                      </span>
                    )}
                    <span className={styles.counts}>
                      {counts(card, t).map((c) => (
                        <span key={c}>{c}</span>
                      ))}
                    </span>
                  </>
                ) : (
                  <span className={styles.warning}>
                    {t("projectPlaybook.library.loadFailed", { error: card.error ?? "" })}
                  </span>
                )}
              </label>
              {on && book.detail?.source === "local" && !book.loadError && (
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={book.trust}
                    onChange={(e) => book.setTrust(e.target.checked)}
                  />
                  {t("projectPlaybook.library.trust")}
                </label>
              )}
            </div>
          );
        })}
      </div>
      {!book.library && !book.libraryError && (
        <p role="status">{t("projectPlaybook.library.loading")}</p>
      )}
      {book.library && !shown.length && (
        <p>{t("projectPlaybook.library.noMatch")}</p>
      )}
      {book.loading && <p role="status">{t("projectPlaybook.library.loadingSelected")}</p>}
      {book.loadError && (
        <p role="alert" className={styles.warning}>
          {book.loadError}
        </p>
      )}
    </div>
  );
}

/** One model option as the agent names it: `alias · id` where it gives an alias. */
function modelText(m: { id: string; aliases: string[] }): string {
  return m.aliases.length ? `${m.aliases[0]} · ${m.id}` : m.id;
}

export function ProjectPlaybookInputs({
  book,
  globals,
}: {
  book: ProjectPlaybookState;
  globals: Globals;
}) {
  const t = useT();
  const roster = useEngineRoster();
  const [everyStep, setEveryStep] = useState("");
  const agentSteps = (book.detail?.flows ?? []).flatMap((f) =>
    f.steps
      .filter((s) => s.actor.kind === "agent")
      .map((s) => ({ ...s, key: `${f.id}:${s.id}`, flow: f.title, flowId: f.id })),
  );
  // #1654: format 5 steps name a role and take NO assignment; only legacy agent steps are assigned.
  const roleSteps = agentSteps.filter((s) => bindingRole(s));
  const steps = agentSteps.filter((s) => !bindingRole(s));
  const available = roster.engines.filter(
    (e) => e.present && e.status !== "retiring" && book.agents.includes(e.id),
  );
  const assignmentOf = (step: (typeof steps)[number]) =>
    step.key in book.assignments
      ? book.assignments[step.key]
      : step.actor.engine
        ? { engine: step.actor.engine, model: step.actor.model || "default" }
        : null;
  const missing = playbookMissing(book, globals);
  const binaries = Object.entries(book.detail?.requires_present?.binaries ?? {});
  return (
    <div className={styles.root}>
      <section className={styles.section} aria-labelledby="pb-inputs-h">
        <div className={styles.sectionHead}>
          <h2 id="pb-inputs-h">{t("projectPlaybook.inputs.title")}</h2>
          <span className={styles.sectionMeta}>
            {missing.length > 0 && (
              <span className={styles.missingCount} data-testid="pb-missing-count">
                {t("projectPlaybook.inputs.missingCount", { n: missing.length })}{" "}
              </span>
            )}
            {t("projectPlaybook.inputs.variables", {
              count: book.variables.length,
              n: String(book.variables.length),
            })}
          </span>
        </div>
        <p className={styles.lede}>
          {t("projectPlaybook.inputs.lede")}
        </p>
        {!book.variables.length && <p>{t("projectPlaybook.inputs.none")}</p>}
        <div className={styles.vars}>
          {book.variables.map((variable) => {
            const choice = book.choices[variable.name] ?? {
              mode: "inherit" as const,
              value: "",
            };
            const update = (patch: Partial<typeof choice>) =>
              book.setChoices((all) => ({
                ...all,
                [variable.name]: { ...choice, ...patch },
              }));
            const secret = variable.kind === "secret";
            const labels = sourceLabels(variable, globals, book.projectExists);
            const isMissing =
              !!variable.required &&
              inputState(variable, choice, globals, book.projectExists) === "missing";
            const errId = `pb-missing-${variable.name}`;
            return (
              <fieldset
                key={variable.name}
                className={isMissing ? `${styles.var} ${styles.varMissing}` : styles.var}
                disabled={book.busy}
                data-testid={`pb-input-${variable.name}`}
              >
                <legend className="sr-only">
                  {variable.required
                    ? t("projectPlaybook.inputs.legendRequired", { label: variable.label || variable.name })
                    : variable.label || variable.name}
                </legend>
                <div className={styles.varHead} aria-hidden="true">
                  <code>{variable.name}</code>
                  <span className={styles.varType}>
                    {variable.required && (
                      <span className={isMissing ? styles.reqMissing : undefined}>
                        {t("projectPlaybook.inputs.required")}{" "}
                      </span>
                    )}
                    {secret ? "secret" : variable.type || "text"}
                  </span>
                </div>
                {variable.label && variable.label !== variable.name && (
                  <p className={styles.varLabel}>{variable.label}</p>
                )}
                {variable.help && <p className={styles.optionHint}>{variable.help}</p>}
                <div
                  className={styles.seg}
                  role="radiogroup"
                  aria-label={t("projectPlaybook.inputs.sourceFor", { name: variable.name })}
                >
                  {(
                    [
                      ["value", labels.value],
                      ["global", labels.global],
                      ["inherit", labels.inherit],
                    ] as const
                  ).map(([mode, text]) => (
                    <label key={mode} className={styles.segOpt}>
                      <input
                        type="radio"
                        name={`pb-source-${variable.name}`}
                        checked={choice.mode === mode}
                        onChange={() => update({ mode, value: "" })}
                      />
                      <span>{text}</span>
                    </label>
                  ))}
                </div>
                {choice.mode === "value" &&
                  (!secret && (variable.type === "bool" || variable.type === "enum") ? (
                    <select
                      aria-label={t("projectPlaybook.inputs.valueFor", { name: variable.name })}
                      aria-invalid={isMissing || undefined}
                      aria-describedby={isMissing ? errId : undefined}
                      value={choice.value}
                      onChange={(e) => update({ value: e.target.value })}
                    >
                      <option value="">{t("projectPlaybook.inputs.chooseValue")}</option>
                      {(variable.type === "bool"
                        ? ["true", "false"]
                        : (variable.choices ?? [])
                      ).map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </select>
                  ) : secret ? (
                    <input
                      type="password"
                      autoComplete="new-password"
                      aria-label={t("projectPlaybook.inputs.valueFor", { name: variable.name })}
                      aria-invalid={isMissing || undefined}
                      aria-describedby={isMissing ? errId : undefined}
                      placeholder={t("projectPlaybook.inputs.enterValue")}
                      value={choice.value}
                      onChange={(e) => update({ value: e.target.value })}
                    />
                  ) : (variable.type ?? "text") === "text" ? (
                    // `text` is multiline on the server (`binding._typed`): an instruction block
                    // keeps its newlines, which an <input> would strip.
                    <textarea
                      aria-label={t("projectPlaybook.inputs.valueFor", { name: variable.name })}
                      aria-invalid={isMissing || undefined}
                      aria-describedby={isMissing ? errId : undefined}
                      placeholder={
                        variable.example != null
                          ? t("projectPlaybook.inputs.example", { example: String(variable.example) })
                          : t("projectPlaybook.inputs.enterValue")
                      }
                      rows={3}
                      value={choice.value}
                      onChange={(e) => update({ value: e.target.value })}
                    />
                  ) : (
                    <input
                      type="text"
                      aria-label={t("projectPlaybook.inputs.valueFor", { name: variable.name })}
                      aria-invalid={isMissing || undefined}
                      aria-describedby={isMissing ? errId : undefined}
                      placeholder={
                        variable.example != null
                          ? t("projectPlaybook.inputs.example", { example: String(variable.example) })
                          : t("projectPlaybook.inputs.enterValue")
                      }
                      value={choice.value}
                      onChange={(e) => update({ value: e.target.value })}
                    />
                  ))}
                {choice.mode === "global" && (
                  <p className={styles.optionHint}>
                    {rich(
                      secret
                        ? t("projectPlaybook.inputs.globalHintSecret", protect({ name: variable.name }))
                        : t("projectPlaybook.inputs.globalHint", protect({ name: variable.name })),
                      [(s) => <code>{s}</code>],
                    )}
                  </p>
                )}
                {choice.mode === "inherit" && !isMissing && (
                  <p className={styles.optionHint}>{labels.inheritHint}</p>
                )}
                {isMissing && (
                  <p id={errId} className={styles.err}>
                    {choice.mode === "value"
                      ? t("projectPlaybook.inputs.missingValue")
                      : choice.mode === "global"
                        ? t("projectPlaybook.inputs.missingGlobal", { name: variable.name })
                        : secret
                          ? t("projectPlaybook.inputs.missingSecret")
                          : t("projectPlaybook.inputs.missingDefault")}
                  </p>
                )}
              </fieldset>
            );
          })}
        </div>
      </section>

      {roleSteps.length > 0 && (
        <section className={styles.section} aria-labelledby="pb-roles-h">
          {/* Format 5 (#1654): no per-step assignments — roles are filled per mission by HQ. */}
          <div className={styles.sectionHead}>
            <h2 id="pb-roles-h">{t("projectPlaybook.roles.title")}</h2>
            <span className={styles.sectionMeta}>{t("projectPlaybook.roles.meta")}</span>
          </div>
          <p className={styles.rolesNote}>{t("projectPlaybook.roles.note")}</p>
          <div className={styles.steps}>
            <div className={styles.stepsHead} aria-hidden="true">
              <span>{t("projectPlaybook.roles.step")}</span>
              <span>{t("projectPlaybook.roles.skills")}</span>
              <span>{t("projectPlaybook.roles.grade")}</span>
              <span>{t("projectPlaybook.roles.filledBy")}</span>
            </div>
            {roleSteps.map((step) => {
              const role = step.role ?? { skills: [] };
              const grade =
                (
                  {
                    fast: t("projectPlaybook.roles.gradeFast"),
                    strong: t("projectPlaybook.roles.gradeStrong"),
                    frontier: t("projectPlaybook.roles.gradeFrontier"),
                  } as Record<string, string>
                )[role.min_grade ?? ""] ?? t("projectPlaybook.roles.gradeAny");
              return (
                <div key={step.key} className={styles.stepRow}>
                  <span className={styles.stepName}>
                    <strong>{step.title}</strong>
                    <span className={styles.stepNo}>{step.flow}</span>
                  </span>
                  <span className={styles.roleSkills}>
                    {role.skills.length
                      ? role.skills.map((s) => <code key={s}>{s}</code>)
                      : t("projectPlaybook.roles.noSkills")}
                  </span>
                  <span>{grade}</span>
                  <span className={styles.state}>{t("projectPlaybook.roles.filledByValue")}</span>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {(steps.length > 0 || roleSteps.length === 0) && (
      <section className={styles.section} aria-labelledby="pb-steps-h">
        <div className={styles.sectionHead}>
          <h2 id="pb-steps-h">{t("projectPlaybook.steps.title")}</h2>
          <span className={styles.sectionMeta}>{t("projectPlaybook.steps.meta")}</span>
        </div>
        {!steps.length && <p>{t("projectPlaybook.steps.none")}</p>}
        {steps.length > 1 && available.length > 0 && (
          <div className={styles.everyStep}>
            <label>
              <span>{t("projectPlaybook.steps.setEvery")}</span>
              <select
                aria-label={t("projectPlaybook.steps.everyAria")}
                value={everyStep}
                disabled={book.busy}
                onChange={(e) => setEveryStep(e.target.value)}
              >
                <option value="">{t("projectPlaybook.steps.chooseAgent")}</option>
                {available.map((e) => (
                  <option key={e.id} value={e.id}>
                    {engineLabel(e.id)}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className={buttons.ghost}
              disabled={!everyStep || book.busy}
              onClick={() =>
                book.setAssignments(
                  Object.fromEntries(
                    steps.map((s) => [s.key, { engine: everyStep, model: "default" }]),
                  ),
                )
              }
            >
              {t("projectPlaybook.steps.apply")}
            </button>
          </div>
        )}
        {steps.length > 0 && (
          <div className={styles.steps}>
            <div className={styles.stepsHead} aria-hidden="true">
              <span>{t("projectPlaybook.steps.step")}</span>
              <span>{t("projectPlaybook.steps.agent")}</span>
              <span>{t("projectPlaybook.steps.model")}</span>
              <span>{t("projectPlaybook.steps.state")}</span>
            </div>
            {steps.map((step, i) => {
              const assignment = assignmentOf(step);
              const set = (value: { engine: string; model: string } | null) =>
                book.setAssignments((all) => ({ ...all, [step.key]: value }));
              const known = available.some((e) => e.id === assignment?.engine);
              // An agent the roster does not know keeps its requested model on screen (unresolved),
              // rather than being described as configuring its own (#1508 PR review).
              const info = assignment ? engineInfo(assignment.engine) : undefined;
              const takesModel =
                !!assignment && (info ? info.model_select?.supported === true : true);
              const models = assignment ? offeredModels(assignment.engine) : [];
              // A stored alias (`opus`) shows as the model it names: the options are canonical
              // ids, and a select whose value matches no option silently shows its first one.
              const listedAs =
                !assignment || assignment.model === "default"
                  ? undefined
                  : models.find(
                      (m) => m.id === assignment.model || m.aliases.includes(assignment.model),
                    )?.id;
              const modelListed =
                !assignment || assignment.model === "default" || listedAs !== undefined;
              const state = !assignment
                ? { led: styles.ledIdle, text: t("projectPlaybook.steps.unassignedState") }
                : roster.status !== "ready" || !known
                  ? { led: styles.ledDown, text: t("projectPlaybook.steps.agentUnavailable") }
                  : takesModel && !modelListed
                    ? { led: styles.ledWarn, text: t("projectPlaybook.steps.modelNotListed") }
                    : { led: styles.ledUp, text: t("projectPlaybook.steps.ready") };
              const newFlow = i === 0 || steps[i - 1].flowId !== step.flowId;
              return (
                <div key={step.key} className={styles.stepGroup}>
                  {newFlow && <div className={styles.flowRow}>{step.flow}</div>}
                  <fieldset
                    className={styles.stepRow}
                    disabled={book.busy}
                    data-testid={`pb-step-${step.key}`}
                  >
                    <legend className="sr-only">
                      {step.flow} · {step.title}
                    </legend>
                    <span className={styles.stepName}>
                      <span className={styles.stepNo} aria-hidden="true">
                        {String(i + 1).padStart(2, "0")}
                      </span>
                      <b>{step.title}</b>
                    </span>
                    <select
                      aria-label={t("projectPlaybook.steps.agentFor", { step: step.title })}
                      value={assignment?.engine || ""}
                      style={
                        assignment
                          ? ({ "--eng": engineColor(assignment.engine) } as CSSProperties)
                          : undefined
                      }
                      className={assignment ? styles.engineSelect : undefined}
                      onChange={(e) =>
                        set(
                          e.target.value
                            ? { engine: e.target.value, model: "default" }
                            : null,
                        )
                      }
                    >
                      <option value="">{t("projectPlaybook.steps.unassigned")}</option>
                      {assignment && !known && (
                        <option value={assignment.engine}>
                          {t("projectPlaybook.steps.engineUnavailable", { agent: engineLabel(assignment.engine) })}
                        </option>
                      )}
                      {available.map((engine) => (
                        <option key={engine.id} value={engine.id}>
                          {engineLabel(engine.id)}
                        </option>
                      ))}
                    </select>
                    {!assignment ? (
                      <span className={styles.optionHint}>—</span>
                    ) : takesModel ? (
                      <select
                        aria-label={t("projectPlaybook.steps.modelFor", { step: step.title })}
                        value={listedAs ?? assignment.model}
                        onChange={(e) => set({ ...assignment, model: e.target.value })}
                      >
                        <option value="default">{t("projectPlaybook.steps.agentDefault")}</option>
                        {!modelListed && (
                          <option value={assignment.model}>
                            {t("projectPlaybook.steps.modelUnlisted", { model: assignment.model })}
                          </option>
                        )}
                        {models
                          .filter((m) => m.id !== "default")
                          .map((m) => (
                            <option key={m.id} value={m.id}>
                              {modelText(m)}
                            </option>
                          ))}
                      </select>
                    ) : (
                      <span className={styles.optionHint}>
                        {t("projectPlaybook.steps.ownConfig", { agent: engineLabel(assignment.engine) })}
                      </span>
                    )}
                    <span className={styles.state}>
                      <span className={`${styles.led} ${state.led}`} aria-hidden="true" />
                      {state.text}
                    </span>
                    {assignment && (roster.status !== "ready" || !known) && (
                      <p className={`${styles.warning} ${styles.rowNote}`}>
                        {t("projectPlaybook.steps.unresolved")}{" "}
                        <Link to={settingsPath("agents")}>{t("projectPlaybook.steps.settingsAgents")}</Link>
                      </p>
                    )}
                  </fieldset>
                </div>
              );
            })}
          </div>
        )}
      </section>
      )}

      {binaries.length > 0 && (
        <section className={styles.section} aria-labelledby="pb-req-h">
          <div className={styles.sectionHead}>
            <h2 id="pb-req-h">{t("projectPlaybook.req.title")}</h2>
          </div>
          <ul className={styles.reqs}>
            {binaries.map(([binary, present]) => (
              <li key={binary} className={styles.req}>
                <span
                  className={`${styles.led} ${present ? styles.ledUp : styles.ledDown}`}
                  aria-hidden="true"
                />
                {binary}
                <span className="sr-only">
                  {present ? t("projectPlaybook.req.srAvailable") : t("projectPlaybook.req.srMissing")}
                </span>
                {!present && <span className={styles.reqMissing}>{t("projectPlaybook.req.missing")}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}


export function ProjectPlaybookReview({
  book,
}: {
  book: ProjectPlaybookState;
}) {
  const t = useT();
  const plan = book.reviewed;
  return (
    <div className={styles.root}>
      <h2>{t("projectPlaybook.review.title")}</h2>
      <p>{t("projectPlaybook.review.noWorkflow", { name: book.detail?.name || book.id || "" })}</p>
      {book.error && (
        <p role="alert" className={styles.warning}>
          {book.error}
        </p>
      )}
      <button
        className={buttons.ghost}
        disabled={book.busy}
        onClick={() => void book.review(true)}
      >
        {book.busy
          ? t("projectPlaybook.review.reviewing")
          : plan
            ? t("projectPlaybook.review.refresh")
            : t("projectPlaybook.review.review")}
      </button>
      {book.reviewingCreatedTarget && <p role="status">{t("projectPlaybook.review.createdTarget")}</p>}
      {plan && (
        <>
          <p>
            {rich(t("projectPlaybook.review.digest", protect({ digest: plan.digest })), [
              (s) => <code className={styles.digest}>{s}</code>,
            ])}
          </p>
          {!!plan.conflicts.length && (
            <div role="alert" className={styles.warning}>
              <strong>{t("projectPlaybook.review.conflicts")}</strong>
              <ul>
                {plan.conflicts.map((c) => (
                  <li key={c.path}>
                    {c.path}: {c.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <h3>{t("projectPlaybook.review.inputs")}</h3>
          <dl>
            {plan.variables.map((v) => (
              <div key={v.name}>
                <dt>{v.name}</dt>
                <dd>
                  {(() => {
                    const line = {
                      value:
                        v.kind === "secret"
                          ? v.set
                            ? t("projectPlaybook.review.secretSet")
                            : t("projectPlaybook.review.secretUnset")
                          : v.state === "missing"
                            ? t("projectPlaybook.review.unset")
                            : String(v.value),
                      source: v.source || t("projectPlaybook.review.noSource"),
                    };
                    return v.explicit_global
                      ? t("projectPlaybook.review.inputLineGlobal", line)
                      : t("projectPlaybook.review.inputLine", line);
                  })()}
                </dd>
              </div>
            ))}
          </dl>
          <h3>{t("projectPlaybook.review.files")}</h3>
          {!plan.changes.length && <p>{t("projectPlaybook.review.noChanges")}</p>}
          {plan.changes.map((change) => (
            <details key={change.path} className={styles.card}>
              <summary>
                {change.action} · {change.path}
              </summary>
              <pre>
                {change.diff ||
                  JSON.stringify(
                    { before: change.before, after: change.after },
                    null,
                    2,
                  )}
              </pre>
            </details>
          ))}
          <h3>{t("projectPlaybook.review.materials")}</h3>
          {plan.materials.map((material) => (
            <details key={material.path} className={styles.card}>
              <summary>
                {material.path} · {material.disposition}
              </summary>
              <pre>
                {material.after.text ??
                  material.after.target ??
                  t("projectPlaybook.review.binary")}
              </pre>
            </details>
          ))}
          <h3>{t("projectPlaybook.review.targets")}</h3>
          {!plan.targets.length && <p>{t("projectPlaybook.review.noTargets")}</p>}
          {plan.targets.map((target) => (
            <div key={target.id} className={styles.card}>
              <strong>{target.id}</strong>
              <pre>{JSON.stringify(target.args, null, 2)}</pre>
              {!!Object.keys(target.pending).length && (
                <p>
                  {t("projectPlaybook.review.pending", { names: Object.keys(target.pending).join(", ") })}
                </p>
              )}
              {target.requires_confirmation && (
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    disabled={book.busy}
                    checked={book.confirmed.includes(target.id)}
                    onChange={(e) =>
                      book.setConfirmed((all) =>
                        e.target.checked
                          ? [...all, target.id]
                          : all.filter((id) => id !== target.id),
                      )
                    }
                  />
                  {t("projectPlaybook.review.confirmTarget", { names: target.default_variables.join(", ") })}
                </label>
              )}
            </div>
          ))}
          {plan.assignments.length > 0 && (
            <>
              <h3>{t("projectPlaybook.review.assignments")}</h3>
              <ul>
                {plan.assignments.map((a) => (
                  <li key={a.step}>
                    {a.step}:{" "}
                    {a.assignment
                      ? `${engineLabel(a.assignment.engine)} / ${a.assignment.model}`
                      : t("projectPlaybook.review.unassigned", { reason: a.reason ?? "" })}
                  </li>
                ))}
              </ul>
            </>
          )}
          <h3>{t("projectPlaybook.review.capabilities")}</h3>
          <p>
            {t("projectPlaybook.review.capabilityList", {
              list: plan.capability_requests.join(", ") || t("projectPlaybook.review.capabilityNone"),
            })}
          </p>
          {!!plan.rituals.length && (
            <p>{t("projectPlaybook.review.rituals", { n: plan.rituals.length })}</p>
          )}
        </>
      )}
    </div>
  );
}

export function ProjectPlaybookOutcome({
  book,
  project,
}: {
  book: ProjectPlaybookState;
  project: string;
}) {
  const t = useT();
  const globals = usePlaybookGlobals(book.recovering);
  const applied = book.status?.state === "applied";
  return (
    <section className={styles.root} aria-label={t("projectPlaybook.outcome.aria")}>
      <h2>{t("projectPlaybook.outcome.title")}</h2>
      <p>
        {t("projectPlaybook.outcome.created")}{" "}
        {book.busy
          ? book.stage === "bind"
            ? t("projectPlaybook.outcome.binding")
            : book.stage === "apply"
              ? t("projectPlaybook.outcome.applying")
              : t("projectPlaybook.outcome.verifying")
          : ""}
      </p>
      <p>
        {t("projectPlaybook.outcome.deployment", {
          state: book.status
            ? book.status.state
            : book.stage === "done"
              ? t("projectPlaybook.outcome.applied")
              : t("projectPlaybook.outcome.unavailable"),
        })}
      </p>
      {book.status?.files?.map((f) => (
        <p key={f.path}>
          <code>{f.path}</code>: {f.state}
        </p>
      ))}
      {book.error && (
        <p role="alert" className={styles.warning}>
          {applied
            ? t("projectPlaybook.outcome.errorApplied", { error: book.error })
            : t("projectPlaybook.outcome.errorRetained", { error: book.error })}
        </p>
      )}
      {book.verification && (
        <>
          <h3>
            {t("projectPlaybook.outcome.verification", {
              state: book.verification.ok
                ? t("projectPlaybook.outcome.passed")
                : t("projectPlaybook.outcome.needsAttention"),
            })}
          </h3>
          <ul>
            {Object.entries(book.verification.checks).map(([name, check]) => (
              <li key={name}>
                {name}:{" "}
                {check.ok === true
                  ? t("projectPlaybook.outcome.passed")
                  : check.ok === false
                    ? t("projectPlaybook.outcome.needsAttention")
                    : t("projectPlaybook.outcome.reported")}
                {check.error ? ` · ${check.error}` : ""}
                {check.drift?.length
                  ? ` ${t("projectPlaybook.outcome.drift", { list: check.drift.join(", ") })}`
                  : ""}
                {check.missing?.length
                  ? ` ${t("projectPlaybook.outcome.missing", { list: check.missing.join(", ") })}`
                  : ""}
              </li>
            ))}
          </ul>
        </>
      )}
      {!book.recovering &&
        !book.busy &&
        (book.error || book.verification?.ok === false) && (
          <button
            className={buttons.primary}
            onClick={() => void book.deploy(project)}
          >
            {applied
              ? t("projectPlaybook.outcome.reverify")
              : book.stage === "bind"
                ? t("projectPlaybook.outcome.retryBind")
                : t("projectPlaybook.outcome.retryApply")}
          </button>
        )}
      {!book.recovering &&
        book.error &&
        book.stage !== "verify" &&
        book.status &&
        book.status.state !== "interrupted" && (
          <button
            className={buttons.ghost}
            disabled={book.busy}
            onClick={() => void book.recoverReview()}
          >
            {t("projectPlaybook.outcome.reviewCurrent")}
          </button>
        )}
      {(book.status?.state === "applied" ||
        book.status?.state === "bound" ||
        (book.status?.state === "interrupted" &&
          book.status.operation === "apply")) && (
        <ProjectPlaybookRemove
          project={project}
          disabled={book.busy}
          onBusy={book.setRemoving}
          onRemoved={book.removed}
        />
      )}
      {book.recovering && (
        <>
          <ProjectPlaybookInputs book={book} globals={globals} />
          <ProjectPlaybookReview book={book} />
          <button
            className={buttons.primary}
            disabled={book.busy || !book.canCreate}
            onClick={async () => {
              if (await book.prepare()) await book.deploy(project);
            }}
          >
            {t("projectPlaybook.outcome.applyReviewed")}
          </button>
        </>
      )}
    </section>
  );
}
