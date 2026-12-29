/** The workflow gallery (#2653): ready-made starting points over ordinary building blocks.
 *
 *  Every card names what its setup creates (an automation, a prompt template, and a specialist
 *  with its skill where one fits) and how many of your automations were set up from it. Nothing
 *  called a "workflow" exists after a setup, so this page lists none: what you set up is in
 *  Automations, where it is watched, changed, paused, run and deleted like any other. A gallery
 *  that cannot be read is an error with Retry and says the automations are not affected.
 *
 *  **Something else** (#2731), under the items: the operator says what they want in a sentence
 *  and HQ takes it from there, or they put the blocks together by hand. */
import { useId, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { FileText, Plus, RefreshCw } from "lucide-react";

import { useConfig } from "../app/config";
import { WorkflowCards } from "../components/workflows/WorkflowCards";
import { useRead } from "../components/workflows/useWorkflows";
import { api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { AUTOMATIONS_PATH, AUTOMATION_NEW_PATH, HQ_PATH, TEMPLATES_PATH, hqSeedState } from "../lib/routes";
import { SOMETHING_ELSE_MAX, somethingElse } from "../lib/workflows";
import type { WorkflowDefinition, WorkflowDefinitions } from "../types/workflows";
import { settingsPath } from "./settingsTabs";
import auto from "../components/automations/automations.module.css";
import styles from "../components/workflows/workflows.module.css";

function Add() {
  const t = useT();
  const { data, error, loading, reload } = useRead<WorkflowDefinitions>(
    "definitions",
    () => api.workflowDefinitions(),
    keep("workflows.gallery.readFailed"),
  );
  if (error && !data)
    return (
      <div className={`${auto.notice} ${auto.noticeBad} ${auto.more}`} role="alert" data-testid="workflows-error">
        <strong>{t("workflows.gallery.loadFailed")}</strong>
        <span>{t("workflows.gallery.loadFailedBody", { error })}</span>
        <div className={auto.noticeRow}>
          <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> {loading ? t("workflows.common.retrying") : t("workflows.common.retry")}
          </button>
        </div>
      </div>
    );
  if (!data)
    return (
      <p className={`${auto.lede} ${auto.more}`} data-testid="workflows-gallery-loading">
        {t("workflows.gallery.loading")}
      </p>
    );
  return <Gallery definitions={data.definitions} />;
}

/** A gallery category in words; one this page does not know, as it came. */
function categoryWord(t: (id: string) => string, c: string): string {
  switch (c) {
    case "research":
      return t("workflows.category.research");
    case "monitoring":
      return t("workflows.category.monitoring");
    case "development":
      return t("workflows.category.development");
    case "mail-files":
      return t("workflows.category.mailFiles");
    default:
      return c;
  }
}

/** "Something else" (#2731): when no item fits, the operator says what they want in a sentence
 *  and HQ takes it from there. It opens HQ with that sentence as a new conversation
 *  (`hqSeedState`: sent once, never again on reload or Back). Nothing is set up here: HQ proposes
 *  the item that fits on a card the operator confirms, or says that none fits. Without an AI
 *  endpoint HQ cannot answer, so the entry says what it needs instead of offering the field. */
function AskHq() {
  const t = useT();
  const navigate = useNavigate();
  const configured = useConfig()?.pulse?.configured ?? false;
  const [text, setText] = useState("");
  const id = useId();
  const sentence = text.trim();
  if (!configured)
    return (
      <p className={auto.hint} data-testid="workflow-else-unavailable">
        {rich(t("workflows.else.unavailable"), [
          (x) => (
            <Link className={styles.inlineLink} to={settingsPath("ai-endpoint")}>
              {x}
            </Link>
          ),
        ])}
      </p>
    );
  return (
    <form
      className={styles.elseAsk}
      data-testid="workflow-else"
      onSubmit={(e) => {
        e.preventDefault();
        if (!sentence) return;
        navigate(HQ_PATH, { state: hqSeedState(somethingElse(sentence)) });
      }}
    >
      <label className={styles.q} htmlFor={id}>
        {t("workflows.else.question")}
      </label>
      <div className={styles.elseRow}>
        <input
          id={id}
          className={auto.control}
          value={text}
          maxLength={SOMETHING_ELSE_MAX}
          placeholder={t("workflows.else.placeholder")}
          onChange={(e) => setText(e.target.value)}
          data-testid="workflow-else-text"
        />
        <button type="submit" className={auto.primary} disabled={!sentence} data-testid="workflow-else-ask">
          {t("workflows.else.ask")}
        </button>
      </div>
      <p className={auto.hint} data-testid="workflow-else-hint">
        {sentence
          ? t("workflows.else.hint")
          : t("workflows.else.hintEmpty")}
      </p>
    </form>
  );
}

/** The gallery (#2653): every card names the building blocks it sets up. The filter is shown
 *  only when the items span more than one category; "Something else" hands a sentence to HQ
 *  (#2731) and, as before, links to where each block is made by hand. */
function Gallery({ definitions }: { definitions: WorkflowDefinition[] }) {
  const t = useT();
  const [category, setCategory] = useState("");
  const categories = [...new Set(definitions.map((d) => d.category))];
  const shown = category ? definitions.filter((d) => d.category === category) : definitions;
  return (
    <>
      <p className={`${auto.hint} ${auto.more}`} data-testid="workflows-gallery-lede">
        {t("workflows.gallery.intro")}
      </p>
      {categories.length > 1 && (
        <div className={styles.filters} role="group" aria-label={t("workflows.gallery.filterLabel")}>
          {["", ...categories].map((c) => (
            <button
              key={c || "all"}
              type="button"
              className={styles.filter}
              aria-pressed={category === c}
              onClick={() => setCategory(c)}
              data-testid={`workflows-filter-${c || "all"}`}
            >
              {c ? categoryWord(t, c) : t("workflows.gallery.all")}
            </button>
          ))}
        </div>
      )}
      <WorkflowCards definitions={shown} />
      <div className={styles.else} data-testid="workflows-something-else">
        <h2 className={styles.sub}>{t("workflows.else.title")}</h2>
        <p className={auto.hint}>{t("workflows.else.intro")}</p>
        <AskHq />
        <p className={auto.hint}>{t("workflows.else.byHand")}</p>
        <div className={styles.elseActs}>
          <Link className={auto.ghost} to={AUTOMATION_NEW_PATH}>
            <Plus size={14} aria-hidden="true" /> {t("workflows.else.newAutomation")}
          </Link>
          <Link className={auto.ghost} to={`${TEMPLATES_PATH}/new`}>
            <FileText size={14} aria-hidden="true" /> {t("workflows.else.newTemplate")}
          </Link>
        </div>
      </div>
    </>
  );
}

export default function Workflows() {
  const t = useT();
  return (
    <div className={auto.page} data-testid="workflows-page">
      <div className={auto.stack}>
        <section className={auto.panel} aria-labelledby="workflows-title">
          <div className={auto.head}>
            <div className={auto.headText}>
              <span className={`nj-kicker ${auto.kicker}`}>
                <span className="nj-notch" aria-hidden="true" />
                {rich(t("workflows.gallery.kicker"), [(x) => <b>{x}</b>])}
              </span>
              <h1 id="workflows-title" className={auto.title}>
                {t("workflows.common.gallery")}
              </h1>
              <p className={auto.lede}>{t("workflows.gallery.lede")}</p>
            </div>
            <Link className={auto.ghost} to={AUTOMATIONS_PATH} data-testid="workflows-open-automations">
              {t("workflows.gallery.openAutomations")}
            </Link>
          </div>
          <Add />
        </section>
      </div>
    </div>
  );
}
