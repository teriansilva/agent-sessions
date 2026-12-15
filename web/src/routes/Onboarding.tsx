import encodeQR from "@paulmillr/qr";
import { ArrowLeft, ArrowRight, Check, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useConfig, useConfigRefresh } from "../app/config";
import { api } from "../lib/api";
import {
  consentSaveError,
  saveAnalyticsConsent,
  settingInEffect,
} from "../lib/analyticsConsent";
import { DOCS_HOME_URL } from "../lib/links";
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
import { MORE_SETUP, STEP_LABEL, WIZARD_STEPS, type Step as StepId } from "./onboardingSteps";
import { SlideCounter, SlideDots } from "../components/slideshow/Slideshow";
import { useSlideshow } from "../components/slideshow/useSlideshow";
import { newestRelease, whatsNewLabel } from "../whatsnew/due";
import { BrandMark } from "../components/brand/Brand";
import { isCustom, useBrand } from "../app/brand";

/** Slideshow tour slides (#1544): real captures of the app (`web/visual/promo/capture.mjs`), plus
 *  two drawn slides for surfaces a capture can't show (the relay, Settings). The copy is the durable
 *  part; re-run the capture when a surface changes. */
const publicAsset = (path: string): string =>
  `${import.meta.env.BASE_URL}${path.replace(/^\/+/, "")}`;

const SLIDES: { img: string; title: string; body: string }[] = [
  {
    img: publicAsset("onboarding/dashboard.webp"),
    title: "Welcome, Commander",
    body: "The dashboard is your start page: what needs you, what's running, your missions and how much quota each agent has left — the whole operation on one screen.",
  },
  {
    img: publicAsset("onboarding/hq.webp"),
    title: "HQ — your General on the line",
    body: "Ask HQ what needs you, have it start or nudge sessions, and follow up on what it started. Your primary contact — a General you pick — answers in their own voice. HQ runs on your own AI endpoint.",
  },
  {
    img: publicAsset("onboarding/sessions.webp"),
    title: "Every agent, one deck",
    body: "Claude Code, Codex, opencode, Gemini, Antigravity and Kimi Code each get persistent sessions, grouped by project: terminal sessions that survive reboots and deploys, or API sessions with a structured view, approvals and a message queue.",
  },
  {
    img: publicAsset("onboarding/missions.webp"),
    title: "Missions (beta)",
    body: "Open HQ → Missions and give an objective. HQ proposes a plan — a project, an agent and the objectives that define done — runs it when you say go, settles each objective on evidence and asks when it is unsure. Beta: still settling, expect changes.",
  },
  {
    img: publicAsset("onboarding/library.webp"),
    title: "The Library",
    body: "Playbooks, prompt templates, variables, memory, automations and skills — how your work gets done, reusable from every session and mission.",
  },
  {
    img: publicAsset("onboarding/files.webp"),
    title: "Files, git & editing",
    body: "Every session has a Files panel: upload files or whole folders, edit a file right where you read it, and fetch, pull, stage, commit and push from its Git tab. A save never overwrites what the agent wrote meanwhile.",
  },
  {
    img: publicAsset("onboarding/map.webp"),
    title: "Tactical map & auto-sort",
    body: "A live flowchart of every session, grouped into projects — open several agents side by side and drag a session onto a project to reassign it. AI auto-sort files new sessions for you.",
  },
  {
    img: publicAsset("onboarding/phone.webp"),
    title: "Command from your phone",
    body: "A mobile-first terminal with a real compose bar, control keys, dictation and image paste, plus scroll-up history that survives reboots and deploys. Drive the whole fleet from a phone.",
  },
  {
    img: publicAsset("onboarding/homefree.svg"),
    title: "Home Free — from anywhere",
    body: "Your deck can stream through our blind relay — open battlelabos.com/connect in any browser and enter the console name + access key from your install. End-to-end encrypted; sessions run up to 4 hours.",
  },
  {
    img: publicAsset("onboarding/settings.svg"),
    title: "Tune it in Settings",
    body: "Your AI endpoint, your HQ contact, appearance, agents, two-factor and QR sign-in — all in Settings. The operator menu at the top right brings back this tour (and a full setup re-run), the documentation and What's new, any time.",
  },
];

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
  const show = useSlideshow(SLIDES.length);
  const s = SLIDES[show.index];
  const whatsNew = onWhatsNew ? whatsNewLabel() : null;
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
          Skip
        </button>
        {onRerun && (
          <button type="button" className={styles.ghost} onClick={onRerun}>
            Re-run full setup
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
            <ArrowLeft size={14} /> Back
          </button>
        )}
        <button
          type="button"
          className={`${styles.pri} shine`}
          onClick={() => (show.last ? onDone() : show.next())}
        >
          {show.last ? doneLabel : "Next"} <ArrowRight size={14} />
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
  const config = useConfig();
  const navigate = useNavigate();
  const [step, setStep] = useState<StepId>("security");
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
      await api.completeOnboarding(newestRelease()?.version);
    } catch {
      /* non-fatal — the gate also infers; a retry happens on the next config load */
    }
    onClose();
  }, [onClose]);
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
      setTwofaErr("Couldn't start enrollment.");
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
      setTwofaErr(
        "That code didn't match — check your authenticator and try again.",
      );
    } finally {
      setTwofaBusy(false);
    }
  };

  // Standalone slideshow replay (operator menu) — no setup, no persistence.
  if (mode === "tour") {
    return (
      <Overlay onClose={onClose} title="Tour">
        <Slideshow
          onDone={onClose}
          doneLabel="Done"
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
      <Overlay onClose={onClose} title="More to set up" wide>
        <div className={styles.pane} data-testid="setup-pane">
          <Step
            title="More to set up"
            desc="None of these is needed for a workflow. Each opens its own page."
          >
            <ul className={styles.more} data-testid="more-setup">
              {MORE_SETUP.filter((m) => m.id !== "analytics" || analytics?.available).map((m) => {
                const text = (
                  <>
                    <span className={styles.moreTitle}>{m.title}</span>
                    <span className={styles.moreSub}>
                      {m.id === "analytics" && analytics
                        ? `Now: ${settingInEffect(analytics)}.`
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
                  Run setup again
                </button>
              )}
              <span className={styles.grow} />
              <button type="button" className={styles.btn} onClick={onClose}>
                Close
              </button>
            </Foot>
          </Step>
        </div>
      </Overlay>
    );
  }

  const idx = WIZARD_STEPS.indexOf(step);

  /** Leave Secure. A picked analytics option that differs from what is stored is saved first; no
   *  pick saves nothing, so an undecided install stays undecided (the server treats that as off). */
  const leaveSecurity = async () => {
    const a = config?.analytics;
    const unchanged = a?.decided && a.enabled === shareAnalytics;
    if (!analyticsStep || shareAnalytics === null || unchanged) {
      setStep("agents");
      return;
    }
    setAnalyticsBusy(true);
    setAnalyticsErr(null);
    const r = await saveAnalyticsConsent(shareAnalytics);
    setAnalyticsBusy(false);
    if (r.ok) {
      // The refreshed config fetch is also what lets a new install count on its first day.
      refreshConfig();
      setStep("agents");
      return;
    }
    setAnalyticsErr(
      r.state
        ? `${consentSaveError(r.state)} Try again, or close setup and change it in Settings.`
        : `${consentSaveError(null)} Check it in Settings → Usage analytics.`,
    );
  };

  const analyticsChoice = analyticsStep && (
    <fieldset className={styles.choice} data-testid="setup-analytics">
      <legend className={styles.choiceLegend}>Usage analytics · your choice</legend>
      <p className={styles.copy}>
        A daily report that this install is in use, on days you open BattleLab: a random install
        ID (not derived from this machine, your account or your network), the BattleLab version
        and your operating system. <b>Never sent</b>: sessions, prompts, code, file or project
        names, hostnames, account details.
      </p>
      {/* Frozen while a save is in flight: the save carries the value captured when Continue
          was pressed, so an edit made meanwhile would be silently dropped. */}
      {(
        [
          [true, "Share usage analytics"],
          [false, "Don’t share"],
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
        <summary>Where it goes</summary>
        <p className={styles.copy}>
          The BattleLab team&apos;s self-hosted Umami server. It uses your IP address to estimate
          an approximate location and does not store the address; the web server in front of it
          keeps standard access logs, which include it, for up to 52 days. Up to three delivery
          attempts a day.
        </p>
      </details>
      <p className={styles.copy}>
        {analyticsDecided
          ? "Your current setting stays in effect until you continue."
          : "Nothing is sent unless you choose Share and continue."}{" "}
        Change it any time in <b>Settings → Usage analytics</b>.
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
        Skip setup
      </button>
      <span className={styles.grow} />
      <button
        type="button"
        className={`${styles.pri} shine`}
        onClick={() => void leaveSecurity()}
        disabled={analyticsBusy}
      >
        {analyticsErr ? "Try again" : "Continue"} <ArrowRight size={14} />
      </button>
    </Foot>
  );

  return (
    <Overlay onClose={() => !askLeave && finish()} title="Set up BattleLab" wide>
      {askLeave && (
        <ConfirmDialog
          tag="SIGN-IN"
          title="Leave sign-in?"
          confirmLabel="Leave setup"
          cancelLabel="Stay"
          role="alertdialog"
          onCancel={() => setAskLeave(false)}
          onConfirm={() => {
            setAskLeave(false);
            void finishNow();
          }}
        >
          <p>
            Closing setup closes the temporary sign-in terminal and interrupts sign-in. You can
            start another attempt from Settings → Agents.
          </p>
        </ConfirmDialog>
      )}
      <nav className={styles.rail} aria-label="Setup steps">
        <span className={styles.railHead}>SETUP</span>
        {WIZARD_STEPS.map((s, n) => (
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
            title="Secure your deck"
            desc="Four short steps, then your first workflow runs. This deck starts agents on your machine — guard it like SSH."
          >
            {loginOff ? (
              <>
                <div
                  className={styles.row}
                  style={{ alignItems: "flex-start" }}
                >
                  <ShieldCheck size={16} aria-hidden="true" />
                  <div>
                    <strong>Login is off — your access key is the gate</strong>
                    <p className={styles.copy} style={{ margin: "4px 0 0" }}>
                      You installed with streaming (Home Free), so the app is
                      bound to loopback and reached only through the blind relay
                      with the access key the installer printed. No in-app
                      password is needed.
                    </p>
                  </div>
                </div>
                <EnableLoginDetails />
              </>
            ) : (
              <>
                <p className={styles.copy}>
                  Your password is set. Add two-factor authentication (TOTP) for
                  a second layer — optional, and changeable anytime in Settings.
                </p>
                {twofaOn ? (
                  <p className={styles.note}>
                    <Check size={13} /> Two-factor authentication is on.
                  </p>
                ) : !twofaEnroll ? (
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={startTwofa}
                    disabled={twofaBusy}
                  >
                    <ShieldCheck size={14} /> Add two-factor authentication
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
                        alt="Scan this QR with your authenticator app"
                      />
                    )}
                    <div style={{ flex: 1 }}>
                      <p className={styles.copy} style={{ margin: "0 0 6px" }}>
                        Scan with your authenticator, then enter a code to
                        confirm.
                      </p>
                      <p
                        className={styles.copy}
                        style={{ margin: "0 0 6px", fontSize: 11 }}
                      >
                        Recovery codes (save these once):
                        <br />
                        <code>{twofaEnroll.recovery_codes.join("  ")}</code>
                      </p>
                      <div className={styles.inline}>
                        <input
                          className={styles.field}
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          placeholder="6-digit code"
                          value={twofaCode}
                          onChange={(e) => setTwofaCode(e.target.value)}
                        />
                        <button
                          type="button"
                          className={styles.btn}
                          onClick={confirmTwofa}
                          disabled={twofaBusy || !twofaCode.trim()}
                        >
                          Confirm 2FA
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {twofaErr && <p className={styles.err}>{twofaErr}</p>}
              </>
            )}
            {analyticsChoice}
            <p className={styles.copy}>
              Every feature is documented at{" "}
              <a href={DOCS_HOME_URL} target="_blank" rel="noopener noreferrer">
                {new URL(DOCS_HOME_URL).host}
              </a>
              .
            </p>
            {securityFoot}
          </Step>
        )}

        {/* Kept mounted (hidden) once visited: an inline setup keeps its operation, its polling and
            any sign-in terminal across Next / Back (#1739). */}
        {agentsSeen && (
          <div hidden={step !== "agents"} data-testid="setup-agents-step">
          <Step
            title="Your agents"
            desc="Install and sign in to the agents you use. A workflow needs one agent whose API client is signed in; its terminal client stays available."
          >
            <SetupAgents
              roster={roster}
              catalog={catalog}
              catalogError={catalogErr}
              onChanged={loadCatalog}
              onSigninLive={setSigninLive}
            />
            <Foot>
              <button type="button" className={styles.ghost} onClick={finish}>
                Skip setup
              </button>
              <span className={styles.grow} />
              <button
                type="button"
                className={styles.btn}
                onClick={() => setStep("security")}
              >
                <ArrowLeft size={14} /> Back
              </button>
              <button
                type="button"
                className={`${styles.pri} shine`}
                onClick={() => setStep("ai")}
              >
                Next <ArrowRight size={14} />
              </button>
            </Foot>
          </Step>
          </div>
        )}

        {step === "ai" && (
          <Step
            title="Set up your AI"
            desc="Your own AI — a local model or any OpenAI-compatible endpoint — powers HQ, session reviews and auto-sort. A workflow does not need it: you can add it later."
          >
            <AiEndpointSetup variant="wizard" />
            <Foot>
              <button
                type="button"
                className={styles.ghost}
                onClick={() => setStep("workflow")}
              >
                I'll do this later
              </button>
              <span className={styles.grow} />
              <button
                type="button"
                className={styles.btn}
                onClick={() => setStep("agents")}
              >
                <ArrowLeft size={14} /> Back
              </button>
              <button
                type="button"
                className={`${styles.pri} shine`}
                onClick={() => setStep("workflow")}
              >
                Next <ArrowRight size={14} />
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

function Overlay({
  children,
  onClose,
  title,
  wide,
}: {
  children: React.ReactNode;
  onClose: () => void;
  title: string;
  wide?: boolean;
}) {
  const product = useBrand();
  // Esc closes (skips) the overlay.
  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [onClose]);
  // Focus moves INTO the overlay (#987). A frame late on purpose: opened from the Help menu in the
  // phone drawer, the menu and the drawer close in the same commit and each restores its trigger a
  // frame later — a synchronous focus here would be undone by those restores. This frame is queued
  // after theirs, so it runs after them; and it leaves focus alone if it already arrived inside.
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const card = cardRef.current;
      if (card && !card.contains(document.activeElement)) card.focus();
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <div
      className={styles.scrim}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        className={`${styles.card} ${wide ? styles.wide : ""}`}
      >
        <header className={styles.bar}>
          <span className={styles.brand}>
            <BrandMark size={18} />
            {/* One flex item: the bar's gap belongs between the mark and the word, not inside it. */}
            {isCustom(product) ? (
              <span data-testid="onboarding-brand">{product.name.toUpperCase()}</span>
            ) : (
              <span>
                BATTLE<b>LAB</b>
              </span>
            )}
          </span>
          <span className={styles.barTag}>{title.toUpperCase()}</span>
          <button
            type="button"
            className={styles.x}
            aria-label="Close"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>
        <div className={styles.cardBody}>{children}</div>
      </div>
    </div>
  );
}

function Step({
  title,
  desc,
  children,
}: {
  title: string;
  desc: string;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.stepPane}>
      <h2 className={styles.h2}>{title}</h2>
      <p className={styles.desc}>{desc}</p>
      <div className={styles.stepBody}>{children}</div>
    </div>
  );
}

function Foot({ children }: { children: React.ReactNode }) {
  return <div className={styles.footRow}>{children}</div>;
}
