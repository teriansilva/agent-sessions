import encodeQR from "@paulmillr/qr";
import { ArrowLeft, ArrowRight, Check, ShieldCheck } from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useConfig, useConfigRefresh } from "../app/config";
import { api } from "../lib/api";
import {
  consentSaveError,
  saveAnalyticsConsent,
  settingInEffect,
} from "../lib/analyticsConsent";
import { workflowPath } from "../lib/routes";
import { EnableLoginDetails } from "../components/EnableLoginDetails";
import { useEngineRoster } from "../app/engineRoster";
import type { TwoFactorEnrollment } from "../types/api";
import type { PluginCatalog } from "../types/plugins";
import { pluginError } from "../components/plugins/model";
import { FirstWorkflowStep } from "../components/onboarding/FirstWorkflowStep";
import { SetupAgents } from "../components/onboarding/SetupAgents";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import styles from "./Onboarding.module.css";
import { AiEndpointSetup } from "./AiEndpointSetup";
import { MORE_SETUP, STEP_LABEL, wizardSteps, type Step as StepId } from "./onboardingSteps";
import { SlideCounter, SlideDots } from "../components/slideshow/Slideshow";
import { useSlideshow } from "../components/slideshow/useSlideshow";
import { newestRelease, whatsNewLabel } from "../whatsnew/due";
import { shownReleases } from "../whatsnew/releases";
import { docsUrl, hostOf, useBrand } from "../app/brand";
import { lazyWithReload } from "../app/lazyWithReload";
import { Foot, Overlay, Step } from "../components/onboarding/chrome";
import { useRailFollows } from "../components/onboarding/useRailFollows";
import { protect, rich } from "../lib/i18n/rich";
import { useT } from "../lib/i18n/useT";
import { LanguageSelect } from "../components/onboarding/LanguageSelect";

// White-label only (#2636): a stock install never loads the brand step.
const SetupBrandStep = lazyWithReload(() => import("../components/brand/SetupBrandStep"), "setup-brand-step");

/** Slideshow tour slides (#1544): real captures of the app (`web/visual/promo/capture.mjs`, `compose.py`), plus
 *  two drawn slides for surfaces a capture can't show (the relay, Settings). The copy is the durable
 *  part; re-run the capture when a surface changes. */
const publicAsset = (path: string): string =>
  `${import.meta.env.BASE_URL}${path.replace(/^\/+/, "")}`;

/** In the UI language: built at render from `useT()`'s `t`. `name` is the operator's display name,
 *  which the neutral wording greets them by (#2551 W4). */
function slides(
  t: (id: string, values?: Record<string, unknown>) => string,
  name: string | null,
): { img: string; title: string; body: string }[] {
  return [
    {
      img: publicAsset("onboarding/home.webp"),
      title: name
        ? t("onboarding.slide.dashboard.title", { name })
        : t("onboarding.slide.dashboard.titleNoName"),
      body: t("onboarding.slide.dashboard.body"),
    },
    {
      img: publicAsset("onboarding/hq.webp"),
      title: t("onboarding.slide.hq.title"),
      body: t("onboarding.slide.hq.body"),
    },
    {
      img: publicAsset("onboarding/sessions.webp"),
      title: t("onboarding.slide.sessions.title"),
      body: t("onboarding.slide.sessions.body"),
    },
    {
      img: publicAsset("onboarding/missions.webp"),
      title: t("onboarding.slide.missions.title"),
      body: t("onboarding.slide.missions.body"),
    },
    {
      img: publicAsset("onboarding/library.webp"),
      title: t("onboarding.slide.library.title"),
      body: t("onboarding.slide.library.body"),
    },
    {
      img: publicAsset("onboarding/files.webp"),
      title: t("onboarding.slide.files.title"),
      body: t("onboarding.slide.files.body"),
    },
    {
      img: publicAsset("onboarding/map.webp"),
      title: t("onboarding.slide.map.title"),
      body: t("onboarding.slide.map.body"),
    },
    {
      img: publicAsset("onboarding/phone.webp"),
      title: t("onboarding.slide.phone.title"),
      body: t("onboarding.slide.phone.body"),
    },
    {
      img: publicAsset("onboarding/homefree.svg"),
      title: t("onboarding.slide.homefree.title"),
      body: t("onboarding.slide.homefree.body"),
    },
    {
      img: publicAsset("onboarding/settings.svg"),
      title: t("onboarding.slide.settings.title"),
      body: t("onboarding.slide.settings.body"),
    },
  ];
}

/** Slideshow shared by the wizard's Tour step and the standalone replay (Help). Position, ←/→ and
 *  the dots come from the shared slideshow (#971), which What's new uses too. */
function Slideshow({
  onDone,
  doneLabel,
  onRerun,
  onWhatsNew,
}: {
  onDone: () => void;
  doneLabel: string;
  onRerun?: () => void;
  onWhatsNew?: () => void;
}) {
  const t = useT();
  const deck = slides(t, useConfig()?.operator_name || null);
  const show = useSlideshow(deck.length);
  const s = deck[show.index];
  // A renamed deck shows none of BattleLab's release notes (#2551 W1).
  const renamed = useBrand().attribution.based_on;
  const whatsNew = onWhatsNew ? whatsNewLabel(shownReleases(renamed)) : null;
  return (
    <div className={styles.tour}>
      <img className={styles.shot} src={s.img} alt="" />
      <div aria-live="polite" aria-atomic="true">
        <h3 className={styles.tourTitle}>{s.title}</h3>
        <p className={styles.tourBody}>{s.body}</p>
      </div>
      <div className={styles.tourNav}>
        <SlideDots state={show} />
        <SlideCounter state={show} />
      </div>
      <div className={styles.foot}>
        <button type="button" className={styles.ghost} onClick={onDone}>
          {t("onboarding.tour.skip")}
        </button>
        {onRerun && (
          <button type="button" className={styles.ghost} onClick={onRerun}>
            {t("onboarding.tour.rerun")}
          </button>
        )}
        {onWhatsNew && whatsNew && (
          <button type="button" className={styles.ghost} onClick={onWhatsNew}>
            {whatsNew}
          </button>
        )}
        <span className={styles.grow} />
        {!show.first && (
          <button type="button" className={styles.btn} onClick={show.back}>
            <ArrowLeft size={14} /> {t("onboarding.common.back")}
          </button>
        )}
        <button
          type="button"
          className={`${styles.pri} shine`}
          onClick={() => (show.last ? onDone() : show.next())}
        >
          {show.last ? doneLabel : t("onboarding.common.next")} <ArrowRight size={14} />
        </button>
      </div>
    </div>
  );
}

/** First-run onboarding (#463, four steps since #2624). `mode="wizard"` is the gated setup flow;
 *  `mode="tour"` is the replayable slideshow and `mode="more"` the list of what left the wizard
 *  (both from the operator menu). `onClose` dismisses the overlay — the wizard also persists
 *  `onboarded` (on install, Finish and Skip) so it never returns. */
export function Onboarding({
  mode = "wizard",
  onClose,
  onRerunSetup,
  onWhatsNew,
  onTour,
}: {
  mode?: "wizard" | "tour" | "more";
  onClose: () => void;
  onRerunSetup?: () => void;
  /** Tour only (#971): open What's new from the tour's footer. */
  onWhatsNew?: () => void;
  /** More to set up only: open the tour. */
  onTour?: () => void;
}) {
  const t = useT();
  const config = useConfig();
  const navigate = useNavigate();
  const [step, setStep] = useState<StepId>("security");
  // A white-label install's setup carries "Your brand" right after Secure (#2636).
  const brand = useBrand();
  const docsHome = docsUrl(brand);
  const edition = brand.edition;
  const whiteLabel = edition === "whitelabel";
  const steps = wizardSteps(edition);
  const afterSecurity: StepId = whiteLabel ? "brand" : "agents";
  // The Agents step stays mounted once visited (see its render): render-time, like `seeded` below.
  const [agentsSeen, setAgentsSeen] = useState(false);
  if (step === "agents" && !agentsSeen) setAgentsSeen(true);
  const roster = useEngineRoster();

  // Agents step (#1739): the agent catalog, read when the wizard opens and after every inline setup.
  const [catalog, setCatalog] = useState<PluginCatalog | null>(null);
  const [catalogErr, setCatalogErr] = useState<string | null>(null);
  // Reads overlap (the wizard opening, every return to Agents, every inline close): only the NEWEST
  // read's answer counts, so an older success can never undo a newer failure; none lands after
  // unmount.
  const catalogGen = useRef(0);
  useEffect(
    () => () => {
      catalogGen.current += 1;
    },
    [],
  );
  const loadCatalog = useCallback(() => {
    const gen = ++catalogGen.current;
    api
      .plugins()
      .then((c) => {
        if (gen !== catalogGen.current) return;
        setCatalog(c);
        setCatalogErr(null);
      })
      .catch((e) => {
        if (gen === catalogGen.current) setCatalogErr(pluginError(e));
      });
  }, []);
  // Re-read on every return to the Agents step: an operation started there may have moved on.
  useEffect(() => {
    if (mode === "wizard" && step === "agents") loadCatalog();
  }, [mode, step, loadCatalog]);
  // Security step (#675) — optional TOTP 2FA, reusing the /api/2fa/* enroll→confirm flow.
  // N/A when there is no login (auth_mode=none, e.g. Home Free stream mode).
  const authMode = config?.auth_mode ?? "single-user";
  const loginOff = authMode === "none";
  const [twofaEnroll, setTwofaEnroll] = useState<TwoFactorEnrollment | null>(
    null,
  );
  const [twofaCode, setTwofaCode] = useState("");
  // Seed from the live config so a re-run (Help → Re-run setup) by someone who already has 2FA
  // enabled shows it as ON — never offers a re-enrollment the server rejects without fresh proof.
  const [twofaOn, setTwofaOn] = useState(!!config?.two_factor_enabled);
  const [twofaBusy, setTwofaBusy] = useState(false);
  const [twofaErr, setTwofaErr] = useState<string | null>(null);
  // Client-side QR from the otpauth:// URI (bundled lib, no CDN) — same as Settings' 2FA card.
  const twofaQr = useMemo(
    () =>
      twofaEnroll
        ? encodeQR(twofaEnroll.otpauth_uri, "svg", { border: 2 })
        : null,
    [twofaEnroll],
  );
  // Usage analytics (#1009). The choice exists only when the server supports it and allows it
  // (`available` is false under AGENT_SESSIONS_ANALYTICS=0). `null` = no choice made here: nothing
  // is preselected on an undecided install, and nothing is saved until one is picked (#2624).
  const refreshConfig = useConfigRefresh();
  const analyticsStep = !!config?.analytics?.available;
  const analyticsDecided = !!config?.analytics?.decided;
  const [shareAnalytics, setShareAnalytics] = useState<boolean | null>(null);
  const [analyticsBusy, setAnalyticsBusy] = useState(false);
  const [analyticsErr, setAnalyticsErr] = useState<string | null>(null);
  // Each step opens at its top (#1544): the card body is one scroller, and Next sits at the foot of a
  // long step (AI), so the next step would otherwise open scrolled past its own title.
  const paneRef = useRef<HTMLDivElement | null>(null);
  // Five steps on a white-label install: the phone's sideways rail keeps the current one in sight.
  const railRef = useRef<HTMLElement | null>(null);
  useRailFollows(railRef, step);
  useEffect(() => {
    const scroller = paneRef.current?.closest(`.${styles.cardBody}`);
    scroller?.scrollTo?.({ top: 0 });
  }, [step]);

  useEffect(() => {
    if (mode === "wizard") loadCatalog();
  }, [mode, loadCatalog]);

  // Seed the analytics choice from config the first time it lands — a render-time adjustment, not
  // an effect. A stored decision is shown; an undecided install starts with NEITHER option picked,
  // on a fresh install and on a replay alike (the product owner's call on #1009: never pre-ticked).
  const [seeded, setSeeded] = useState(false);
  if (!seeded && config) {
    setSeeded(true);
    const a = config.analytics;
    if (a?.decided) setShareAnalytics(a.enabled);
  }

  // Every way out (Skip, Close, Esc, Finish, an install) records setup as done, then closes.
  const finishNow = useCallback(async () => {
    try {
      // Any way out of a white-label setup acknowledges "Make it yours" too (#2636): its brand
      // step was offered here, so the standalone wizard must not follow straight after.
      await api.completeOnboarding(newestRelease()?.version, whiteLabel);
    } catch {
      /* non-fatal — the gate also infers; a retry happens on the next config load */
    }
    onClose();
  }, [onClose, whiteLabel]);
  // An inline sign-in terminal is live in the Agents step: closing setup would close it and
  // interrupt the vendor's sign-in, so every way of closing asks first.
  const [signinLive, setSigninLive] = useState(false);
  const [askLeave, setAskLeave] = useState(false);
  const finish = useCallback(() => {
    if (signinLive) setAskLeave(true);
    else void finishNow();
  }, [signinLive, finishNow]);

  const startTwofa = async () => {
    setTwofaBusy(true);
    setTwofaErr(null);
    try {
      setTwofaEnroll(await api.enroll2fa());
    } catch {
      setTwofaErr(t("onboarding.twofa.startFailed"));
    } finally {
      setTwofaBusy(false);
    }
  };

  const confirmTwofa = async () => {
    const code = twofaCode.trim();
    if (!code) return;
    setTwofaBusy(true);
    setTwofaErr(null);
    try {
      await api.confirm2fa(code);
      setTwofaOn(true);
      setTwofaEnroll(null);
      setTwofaCode("");
    } catch {
      setTwofaErr(t("onboarding.twofa.mismatch"));
    } finally {
      setTwofaBusy(false);
    }
  };

  // Standalone slideshow replay (operator menu) — no setup, no persistence.
  if (mode === "tour") {
    return (
      <Overlay onClose={onClose} title={t("onboarding.tour.title")}>
        <Slideshow
          onDone={onClose}
          doneLabel={t("onboarding.tour.done")}
          onRerun={onRerunSetup}
          onWhatsNew={onWhatsNew}
        />
      </Overlay>
    );
  }

  // What left the wizard (#2624), each a link to its own page. Nothing is saved here.
  if (mode === "more") {
    const analytics = config?.analytics;
    return (
      <Overlay onClose={onClose} title={t("onboarding.more.title")} wide>
        <div className={styles.pane} data-testid="setup-pane">
          <Step title={t("onboarding.more.title")} desc={t("onboarding.more.desc")}>
            <ul className={styles.more} data-testid="more-setup">
              {MORE_SETUP.filter((m) => m.id !== "analytics" || analytics?.available).map((m) => {
                const text = (
                  <>
                    <span className={styles.moreTitle}>{m.title}</span>
                    <span className={styles.moreSub}>
                      {m.id === "analytics" && analytics
                        ? t("onboarding.more.now", { setting: settingInEffect(analytics) })
                        : m.sub}
                    </span>
                    <span className={styles.moreWhere}>
                      {m.where} <ArrowRight size={13} aria-hidden="true" />
                    </span>
                  </>
                );
                return (
                  <li key={m.id}>
                    {m.to ? (
                      <Link
                        className={styles.moreRow}
                        to={m.to}
                        onClick={onClose}
                        data-testid={`more-setup-${m.id}`}
                      >
                        {text}
                      </Link>
                    ) : (
                      <button
                        type="button"
                        className={styles.moreRow}
                        onClick={onTour}
                        data-testid={`more-setup-${m.id}`}
                      >
                        {text}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            <Foot>
              {onRerunSetup && (
                <button type="button" className={styles.ghost} onClick={onRerunSetup}>
                  {t("onboarding.more.rerun")}
                </button>
              )}
              <span className={styles.grow} />
              <button type="button" className={styles.btn} onClick={onClose}>
                {t("onboarding.common.close")}
              </button>
            </Foot>
          </Step>
        </div>
      </Overlay>
    );
  }

  const idx = steps.indexOf(step);

  /** Leave Secure. A picked analytics option that differs from what is stored is saved first; no
   *  pick saves nothing, so an undecided install stays undecided (the server treats that as off). */
  const leaveSecurity = async () => {
    const a = config?.analytics;
    const unchanged = a?.decided && a.enabled === shareAnalytics;
    if (!analyticsStep || shareAnalytics === null || unchanged) {
      setStep(afterSecurity);
      return;
    }
    setAnalyticsBusy(true);
    setAnalyticsErr(null);
    const r = await saveAnalyticsConsent(shareAnalytics);
    setAnalyticsBusy(false);
    if (r.ok) {
      // The refreshed config fetch is also what lets a new install count on its first day.
      refreshConfig();
      setStep(afterSecurity);
      return;
    }
    setAnalyticsErr(
      r.state
        ? t("onboarding.analytics.retry", { error: consentSaveError(r.state) })
        : t("onboarding.analytics.check", { error: consentSaveError(null) }),
    );
  };

  const analyticsChoice = analyticsStep && (
    <fieldset className={styles.choice} data-testid="setup-analytics">
      <legend className={styles.choiceLegend}>{t("onboarding.analytics.legend")}</legend>
      <p className={styles.copy}>
        {rich(t("onboarding.analytics.what", protect({ product: brand.name })), [(s) => <b>{s}</b>])}
      </p>
      {/* Frozen while a save is in flight: the save carries the value captured when Continue
          was pressed, so an edit made meanwhile would be silently dropped. */}
      {(
        [
          [true, t("onboarding.analytics.share")],
          [false, t("onboarding.analytics.dontShare")],
        ] as const
      ).map(([value, label]) => (
        <label key={label} className={styles.choiceOption}>
          <input
            type="radio"
            name="setup-analytics"
            checked={shareAnalytics === value}
            disabled={analyticsBusy}
            onChange={() => setShareAnalytics(value)}
          />
          <span>{label}</span>
        </label>
      ))}
      <details className={styles.choiceMore}>
        <summary>{t("onboarding.analytics.where")}</summary>
        {/* Names who receives the report: the provider's own collector on a white-label install
            that points analytics elsewhere (#2551 W6), else the BattleLab team's. */}
        <p className={styles.copy}>
          {config?.analytics?.collector_host
            ? rich(t("onboarding.analytics.whereProvider", protect({ host: config.analytics.collector_host })), [
                (s) => <b>{s}</b>,
              ])
            : t("onboarding.analytics.whereBody")}
        </p>
      </details>
      <p className={styles.copy}>
        {analyticsDecided ? t("onboarding.analytics.decided") : t("onboarding.analytics.undecided")}{" "}
        {rich(t("onboarding.analytics.change"), [(s) => <b>{s}</b>])}
      </p>
      {analyticsErr && (
        <p className={styles.err} role="alert">
          {analyticsErr}
        </p>
      )}
    </fieldset>
  );

  const securityFoot = (
    <Foot>
      <button type="button" className={styles.ghost} onClick={finish} disabled={analyticsBusy}>
        {t("onboarding.common.skipSetup")}
      </button>
      <span className={styles.grow} />
      <button
        type="button"
        className={`${styles.pri} shine`}
        onClick={() => void leaveSecurity()}
        disabled={analyticsBusy}
      >
        {analyticsErr ? t("onboarding.analytics.tryAgain") : t("onboarding.analytics.continue")}{" "}
        <ArrowRight size={14} />
      </button>
    </Foot>
  );

  return (
    <Overlay onClose={() => !askLeave && finish()} title={t("onboarding.wizard.title", { product: brand.name })} wide>
      {askLeave && (
        <ConfirmDialog
          tag={t("onboarding.leave.tag")}
          title={t("onboarding.leave.title")}
          confirmLabel={t("onboarding.leave.confirm")}
          cancelLabel={t("onboarding.leave.stay")}
          role="alertdialog"
          onCancel={() => setAskLeave(false)}
          onConfirm={() => {
            setAskLeave(false);
            void finishNow();
          }}
        >
          <p>{t("onboarding.leave.body")}</p>
        </ConfirmDialog>
      )}
      <nav className={styles.rail} aria-label={t("onboarding.wizard.steps")} ref={railRef}>
        <span className={styles.railHead}>{t("onboarding.wizard.railHead")}</span>
        {steps.map((s, n) => (
          <span
            key={s}
            className={`${styles.step} ${n === idx ? styles.cur : ""} ${n < idx ? styles.done : ""}`}
            aria-current={n === idx ? "step" : undefined}
          >
            <span className={styles.stepDot}>
              {n < idx ? <Check size={11} /> : n + 1}
            </span>
            {STEP_LABEL[s]}
          </span>
        ))}
      </nav>

      <div className={styles.pane} ref={paneRef} data-testid="setup-pane">
        {step === "security" && (
          <Step
            title={t("onboarding.security.title")}
            desc={t("onboarding.security.desc", { count: steps.length })}
            aside={<LanguageSelect />}
          >
            {loginOff ? (
              <>
                <div
                  className={styles.row}
                  style={{ alignItems: "flex-start" }}
                >
                  <ShieldCheck size={16} aria-hidden="true" />
                  <div>
                    <strong>{t(config?.desktop ? "onboarding.security.desktopTitle" : "onboarding.security.loginOffTitle", { product: brand.name })}</strong>
                    <p className={styles.copy} style={{ margin: "4px 0 0" }}>
                      {t(config?.desktop ? "onboarding.security.desktopBody" : "onboarding.security.loginOffBody")}
                    </p>
                  </div>
                </div>
                {!config?.desktop && <EnableLoginDetails />}
              </>
            ) : (
              <>
                <p className={styles.copy}>{t("onboarding.security.passwordSet")}</p>
                {twofaOn ? (
                  <p className={styles.note}>
                    <Check size={13} /> {t("onboarding.twofa.on")}
                  </p>
                ) : !twofaEnroll ? (
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={startTwofa}
                    disabled={twofaBusy}
                  >
                    <ShieldCheck size={14} /> {t("onboarding.twofa.add")}
                  </button>
                ) : (
                  <div
                    className={styles.row}
                    style={{ alignItems: "flex-start" }}
                  >
                    {twofaQr && (
                      <img
                        className={styles.qr}
                        src={`data:image/svg+xml,${encodeURIComponent(twofaQr)}`}
                        alt={t("onboarding.twofa.qrAlt")}
                      />
                    )}
                    <div style={{ flex: 1 }}>
                      <p className={styles.copy} style={{ margin: "0 0 6px" }}>
                        {t("onboarding.twofa.scan")}
                      </p>
                      <p
                        className={styles.copy}
                        style={{ margin: "0 0 6px", fontSize: 11 }}
                      >
                        {t("onboarding.twofa.codes")}
                        <br />
                        <code>{twofaEnroll.recovery_codes.join("  ")}</code>
                      </p>
                      <div className={styles.inline}>
                        <input
                          className={styles.field}
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          placeholder={t("onboarding.twofa.placeholder")}
                          value={twofaCode}
                          onChange={(e) => setTwofaCode(e.target.value)}
                        />
                        <button
                          type="button"
                          className={styles.btn}
                          onClick={confirmTwofa}
                          disabled={twofaBusy || !twofaCode.trim()}
                        >
                          {t("onboarding.twofa.confirm")}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {twofaErr && <p className={styles.err}>{twofaErr}</p>}
              </>
            )}
            {analyticsChoice}
            {/* The brand's own docs (#2551 W1): none shows no docs line, never BattleLab's. */}
            {docsHome && (
              <p className={styles.copy} data-testid="setup-docs">
                {rich(t("onboarding.security.docs", protect({ host: hostOf(docsHome) })), [
                  (s) => (
                    <a href={docsHome} target="_blank" rel="noopener noreferrer">
                      {s}
                    </a>
                  ),
                ])}
              </p>
            )}
            {securityFoot}
          </Step>
        )}

        {step === "brand" && (
          <Suspense fallback={null}>
            <SetupBrandStep
              onBack={() => setStep("security")}
              onNext={() => setStep("agents")}
              onSettings={finish}
            />
          </Suspense>
        )}

        {/* Kept mounted (hidden) once visited: an inline setup keeps its operation, its polling and
            any sign-in terminal across Next / Back (#1739). */}
        {agentsSeen && (
          <div hidden={step !== "agents"} data-testid="setup-agents-step">
          <Step title={t("onboarding.agents.title")} desc={t("onboarding.agents.desc")}>
            <SetupAgents
              roster={roster}
              catalog={catalog}
              catalogError={catalogErr}
              onChanged={loadCatalog}
              onSigninLive={setSigninLive}
            />
            <Foot>
              <button type="button" className={styles.ghost} onClick={finish}>
                {t("onboarding.common.skipSetup")}
              </button>
              <span className={styles.grow} />
              <button
                type="button"
                className={styles.btn}
                onClick={() => setStep(whiteLabel ? "brand" : "security")}
              >
                <ArrowLeft size={14} /> {t("onboarding.common.back")}
              </button>
              <button
                type="button"
                className={`${styles.pri} shine`}
                onClick={() => setStep("ai")}
              >
                {t("onboarding.common.next")} <ArrowRight size={14} />
              </button>
            </Foot>
          </Step>
          </div>
        )}

        {step === "ai" && (
          <Step title={t("onboarding.ai.title")} desc={t("onboarding.ai.desc")}>
            <AiEndpointSetup variant="wizard" />
            <Foot>
              <button
                type="button"
                className={styles.ghost}
                onClick={() => setStep("workflow")}
              >
                {t("onboarding.ai.later")}
              </button>
              <span className={styles.grow} />
              <button
                type="button"
                className={styles.btn}
                onClick={() => setStep("agents")}
              >
                <ArrowLeft size={14} /> {t("onboarding.common.back")}
              </button>
              <button
                type="button"
                className={`${styles.pri} shine`}
                onClick={() => setStep("workflow")}
              >
                {t("onboarding.common.next")} <ArrowRight size={14} />
              </button>
            </Foot>
          </Step>
        )}

        {step === "workflow" && (
          <FirstWorkflowStep
            onBack={() => setStep("ai")}
            onAgents={() => setStep("agents")}
            onFinish={finish}
            onInstalled={(wf) => {
              // The install answered: setup is complete, and its page shows the first run.
              void finishNow().then(() => navigate(workflowPath(wf.id)));
            }}
          />
        )}
      </div>
    </Overlay>
  );
}
