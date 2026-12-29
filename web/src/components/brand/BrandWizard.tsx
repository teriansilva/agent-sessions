/** "Make it yours" (#2636, #2551 W5): the white-label edition's tour of everything it can make its
 *  own, shown once on the first load of a white-label install and replayable from the operator menu.
 *
 *  It has no state or routes of its own. Name & logo, Colours and Wording (#2662) save through
 *  Settings → Brand's route when Next is pressed (a refusal keeps the draft and stays on the step);
 *  HQ contacts IS the Settings editor, which saves each change itself. Language describes what is
 *  coming and writes nothing. A managed pack turns the brand steps into read-only guidance. Every way out
 *  (Later, ×, Escape, Done, a link into Settings) is the caller's `onClose`, which acknowledges.
 *  Lazy: only a due or replayed wizard loads this chunk. */
import { ArrowLeft, ArrowRight, Check, Languages } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { useBrand } from "../../app/brand";
import styles from "../../routes/Onboarding.module.css";
import { settingsPath } from "../../routes/settingsTabs";
import { HqContactsEditor } from "../hq/HqContactsEditor";
import { Foot, Overlay, Step } from "../onboarding/chrome";
import { useRailFollows } from "../onboarding/useRailFollows";
import {
  BrandColours,
  BrandNameLogo,
  BrandReadOnly,
  BrandSaveNote,
} from "./BrandQuick";
import { COLOUR_FIELDS, NAME_LOGO_FIELDS, WORDING_FIELDS, useBrandDraft, type BrandView } from "./useBrandDraft";
import { WordingStylePicker } from "./WordingStyle";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import w from "./BrandWizard.module.css";

const STEPS = ["welcome", "name", "colours", "contacts", "wording", "language", "done"] as const;
type WizardStep = (typeof STEPS)[number];
type T = (id: string, values?: Record<string, unknown>) => string;
const LABEL: Record<WizardStep, (t: T) => string> = {
  welcome: (t) => t("brand.wizard.step.welcome"),
  name: (t) => t("brand.wizard.step.name"),
  colours: (t) => t("brand.wizard.step.colours"),
  contacts: (t) => t("brand.wizard.step.contacts"),
  wording: (t) => t("brand.wizard.step.wording"),
  language: (t) => t("brand.wizard.step.language"),
  done: (t) => t("brand.wizard.step.done"),
};
/** The brand draft's part a brand step saves and skips (#2551 W4: the wording is its own). */
const viewOf = (step: WizardStep): BrandView =>
  step === "colours" ? "colours" : step === "wording" ? "wording" : "name";
/** What a step ended as, for the Done summary. */
type Outcome = "saved" | "unchanged" | "skipped" | "visited" | "managed";
const OUTCOME: Record<Outcome, (t: T) => string> = {
  saved: (t) => t("brand.wizard.outcome.saved"),
  unchanged: (t) => t("brand.wizard.outcome.unchanged"),
  skipped: (t) => t("brand.wizard.outcome.skipped"),
  visited: (t) => t("brand.wizard.outcome.visited"),
  managed: (t) => t("brand.wizard.outcome.managed"),
};

export default function BrandWizard({ onClose }: { onClose: () => void }) {
  const product = useBrand();
  const d = useBrandDraft();
  const t = useT();
  const [step, setStep] = useState<WizardStep>("welcome");
  const [outcome, setOutcome] = useState<Partial<Record<WizardStep, Outcome>>>({});
  const idx = STEPS.indexOf(step);
  const go = (to: WizardStep) => setStep(to);
  const next = () => go(STEPS[idx + 1]);
  const back = () => go(STEPS[idx - 1]);
  const mark = (o: Outcome) => setOutcome((m) => ({ ...m, [step]: o }));
  const skip = () => {
    mark("skipped");
    next();
  };
  /** Skip on a brand step: what was typed or picked on it is dropped, so a later Next on the other
   *  brand step never saves it. */
  const skipBrand = () => {
    d.discard(viewOf(step));
    skip();
  };

  // Each step opens at its top: the card body is one scroller.
  const paneRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    paneRef.current?.closest(`.${styles.cardBody}`)?.scrollTo?.({ top: 0 });
  }, [step]);
  const railRef = useRef<HTMLElement | null>(null);
  useRailFollows(railRef, step);

  /** Next on a brand step: save it, then move on; a refusal or a failure stays put. */
  const saveAndNext = async () => {
    if (d.ro) {
      mark("managed");
      next();
      return;
    }
    const view = viewOf(step);
    const changed = d.dirtyIn(view);
    const r = await d.save(view);
    if (r === "saved") {
      mark(changed ? "saved" : "unchanged");
      next();
    }
    // "managed": the lock appeared meanwhile; the step re-renders as read-only guidance.
  };

  const toSettings = (to: string, label: string) => (
    <Link className={w.where} to={to} onClick={onClose}>
      {label}
    </Link>
  );

  const brandFoot = (
    <Foot>
      {!d.ro && (
        <button type="button" className={styles.ghost} onClick={skipBrand} disabled={d.busy}>
          {t("brand.common.skip")}
        </button>
      )}
      <span className={styles.grow} />
      <button type="button" className={styles.btn} onClick={back} disabled={d.busy}>
        <ArrowLeft size={14} /> {t("brand.common.back")}
      </button>
      <button
        type="button"
        className={`${styles.pri} shine`}
        onClick={() => void saveAndNext()}
        disabled={d.busy || (!d.editor && !d.loadErr)}
        data-testid="brand-wizard-next"
      >
        {t("brand.common.next")} <ArrowRight size={14} />
      </button>
    </Foot>
  );
  const plainFoot = (o: Outcome, skippable = true) => (
    <Foot>
      {skippable && (
        <button type="button" className={styles.ghost} onClick={skip}>
          {t("brand.common.skip")}
        </button>
      )}
      <span className={styles.grow} />
      <button type="button" className={styles.btn} onClick={back}>
        <ArrowLeft size={14} /> {t("brand.common.back")}
      </button>
      <button
        type="button"
        className={`${styles.pri} shine`}
        onClick={() => {
          mark(o);
          next();
        }}
        data-testid="brand-wizard-next"
      >
        {t("brand.common.next")} <ArrowRight size={14} />
      </button>
    </Foot>
  );
  const soon = (icon: ReactNode, title: string, body: ReactNode) => (
    <div className={w.soon} data-testid="brand-wizard-coming">
      <span className={w.soonHead}>
        {icon}
        {title}
        <span className={w.stamp}>{t("brand.wizard.coming")}</span>
      </span>
      {body}
    </div>
  );

  return (
    <Overlay
      onClose={onClose}
      title={t("brand.wizard.title")}
      tag={t("brand.wizard.tag", { step: String(idx + 1), total: String(STEPS.length) })}
      wide
    >
      <nav className={styles.rail} aria-label={t("brand.wizard.railAria")} ref={railRef}>
        <span className={styles.railHead}>{t("brand.wizard.railHead")}</span>
        {STEPS.map((s, n) => (
          <span
            key={s}
            className={`${styles.step} ${n === idx ? styles.cur : ""} ${n < idx ? styles.done : ""}`}
            aria-current={n === idx ? "step" : undefined}
          >
            <span className={styles.stepDot}>{n < idx ? <Check size={11} /> : n + 1}</span>
            {LABEL[s](t)}
          </span>
        ))}
      </nav>

      <div className={styles.pane} ref={paneRef} data-testid="brand-wizard" data-step={step}>
        {step === "welcome" && (
          <Step
            title={t("brand.wizard.welcomeTitle", { product: product.name })}
            desc={t("brand.wizard.welcomeDesc")}
          >
            <ul className={w.whereList}>
              <li>
                <span>{t("brand.wizard.whereBrand")}</span>
                <span className={w.path}>{t("brand.wizard.pathBrand")}</span>
              </li>
              <li>
                <span>{t("brand.wizard.whereContacts")}</span>
                <span className={w.path}>{t("brand.wizard.pathContacts")}</span>
              </li>
              <li>
                <span>{t("brand.wizard.whereWording")}</span>
                <span className={w.path}>{t("brand.wizard.pathWording")}</span>
              </li>
              <li>
                <span>{t("brand.wizard.whereLanguage")}</span>
                <span className={w.path}>{t("brand.wizard.pathLanguage")}</span>
              </li>
            </ul>
            <p className={styles.copy}>{t("brand.wizard.welcomeNote")}</p>
            <Foot>
              <button type="button" className={styles.ghost} onClick={onClose} data-testid="brand-wizard-later">
                {t("brand.wizard.later")}
              </button>
              <span className={styles.grow} />
              <button type="button" className={`${styles.pri} shine`} onClick={next} data-testid="brand-wizard-start">
                {t("brand.wizard.start")} <ArrowRight size={14} />
              </button>
            </Foot>
          </Step>
        )}

        {step === "name" && (
          <Step title={t("brand.wizard.step.name")} desc={t("brand.wizard.nameDesc")}>
            {d.editor && (d.ro ? <BrandReadOnly d={d} /> : <BrandNameLogo d={d} />)}
            <BrandSaveNote d={d} fields={NAME_LOGO_FIELDS} />
            {d.saveProblem && !d.ro && (
              <p className={styles.copy} data-testid="brand-wizard-kept">
                {t("brand.wizard.kept")}
              </p>
            )}
            {brandFoot}
          </Step>
        )}

        {step === "colours" && (
          <Step
            title={t("brand.wizard.step.colours")}
            desc={t("brand.wizard.coloursDesc")}
          >
            {d.editor && (d.ro ? <BrandReadOnly d={d} /> : <BrandColours d={d} />)}
            <BrandSaveNote d={d} fields={COLOUR_FIELDS} />
            {brandFoot}
          </Step>
        )}

        {step === "contacts" && (
          <Step
            title={t("brand.wizard.step.contacts")}
            desc={t("brand.wizard.contactsDesc")}
          >
            <div className={w.contacts}>
              <HqContactsEditor />
            </div>
            {plainFoot("visited")}
          </Step>
        )}

        {step === "wording" && (
          <Step title={t("brand.wizard.step.wording")} desc={t("brand.wizard.wordingDesc")}>
            {d.doc && (
              <WordingStylePicker
                value={d.doc.wording.style}
                disabled={d.ro}
                onChange={(style) => d.set({ wording: { style } })}
              />
            )}
            <p className={styles.copy}>
              {t("brand.wording.name")}{" "}
              {rich(t("brand.wizard.wordingWhere"), [
                (label) => toSettings(`${settingsPath("brand")}#brand-wording-h`, label),
              ])}
            </p>
            <BrandSaveNote d={d} fields={WORDING_FIELDS} />
            {brandFoot}
          </Step>
        )}

        {step === "language" && (
          <Step title={t("brand.wizard.step.language")} desc={t("brand.wizard.languageDesc")}>
            {soon(
              <Languages size={14} aria-hidden="true" />,
              t("brand.wizard.step.language"),
              <>
                <p>{t("brand.wizard.languageOnly")}</p>
                <ul>
                  <li>{t("brand.wizard.languageEvery")}</li>
                  <li>{t("brand.wizard.languageFormats")}</li>
                </ul>
                <p>
                  {rich(t("brand.wizard.languageWhere"), [
                    (label) => toSettings(settingsPath("appearance"), label),
                  ])}
                </p>
              </>,
            )}
            {plainFoot("visited", false)}
          </Step>
        )}

        {step === "done" && (
          <Step title={t("brand.wizard.doneTitle")} desc={t("brand.wizard.doneDesc")}>
            <ul className={w.summary} data-testid="brand-wizard-summary">
              {(["name", "colours", "contacts", "wording"] as const).map((s) => {
                const o = outcome[s];
                return (
                  <li key={s} data-outcome={o ?? "skipped"}>
                    <span>{LABEL[s](t)}</span>
                    <span className={`${w.outcome} ${o === "saved" ? w.saved : ""}`}>{OUTCOME[o ?? "skipped"](t)}</span>
                  </li>
                );
              })}
              <li data-outcome="coming">
                <span>{t("brand.wizard.step.language")}</span>
                <span className={w.outcome}>{t("brand.wizard.coming")}</span>
              </li>
            </ul>
            <p className={styles.copy}>
              {rich(t("brand.wizard.doneNote"), [
                (label) => toSettings(settingsPath("brand"), label),
                (label) => toSettings(`${settingsPath("ai-hq")}#hq-contact-h`, label),
              ])}
            </p>
            <Foot>
              <span className={styles.grow} />
              <button type="button" className={`${styles.pri} shine`} onClick={onClose} data-testid="brand-wizard-done">
                {t("brand.wizard.step.done")} <Check size={14} />
              </button>
            </Foot>
          </Step>
        )}
      </div>
    </Overlay>
  );
}
