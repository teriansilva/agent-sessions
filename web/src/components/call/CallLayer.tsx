/** The call on screen (#1397 P1): the call panel (portalled to <body>, in HQ's place), the
 *  on-call bar (rendered where the shell puts it, a row of its own) and ONE polite live region
 *  that announces the phase — never every caption.
 *
 *  Focus: opening the panel moves focus into it; minimising moves it to the bar's Open button;
 *  closing the ended state returns it to the control that started the call. Escape inside the
 *  panel minimises it (the call goes on). */
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Keyboard,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RotateCcw,
  Subtitles,
  Volume2,
  X,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useBrand } from "../../app/brand";
import { useConfig } from "../../app/config";
import { formatNumber, siteLocale } from "../../lib/i18n/format";
import { useT } from "../../lib/i18n/useT";
import { useAskPanel } from "../ask/askPanel";
import { formatElapsed } from "../ask/askProcess";
import { askStepLabel, type AskStep } from "../ask/askStep";
import { Avatar } from "../chat/Avatar";
import { contactById, EMPTY_ROSTER } from "../hq/contacts";
import { useHqRoster } from "../hq/hqRoster";
import { HqPortrait } from "../hq/HqPortrait";
import b from "../ui/actionButton.module.css";
import { AudioSheet } from "./AudioSheet";
import { CallCards } from "./CallCards";
import { endedText, normalEnd, phaseAnnouncement, spokenHqCaption } from "./callClient";
import { callActive, requestAskConversation, useCall } from "./callContext";
import s from "./call.module.css";
import type { CallParty } from "../../types/voice";

type T = ReturnType<typeof useT>;

/** The server state's word with HQ; an unknown state reads as the server named it. */
function hqStateWord(t: T, state: string): string {
  switch (state) {
    case "dialing":
      return t("call.state.dialing");
    case "listening":
      return t("call.state.listening");
    case "thinking":
      return t("call.state.thinking");
    case "speaking":
      return t("call.state.speaking");
    case "ended":
      return t("call.state.ended");
    default:
      return state;
  }
}

/** The state word on a session leg (#2341): the session, not HQ, is working or speaking. */
function stateWord(t: T, state: string, party: CallParty | null): string {
  const word = () => hqStateWord(t, state);
  if (!party) return word();
  if (state === "dialing") return t("call.state.dialingParty", { title: party.title });
  if (state === "thinking") return t("call.state.working");
  if (state === "speaking") return t("call.state.speakingParty", { title: party.title });
  return word();
}

/** The session's facts on the call screen (#2341 §7): agent, project and the voice it speaks in. */
function partyFacts(t: T, party: CallParty): string {
  const voice = party.voice_shared ? t("call.party.sharedVoice") : t("call.party.voice", { voice: party.voice });
  return [party.engine, party.project, voice].filter(Boolean).join(" · ");
}

function fmt(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

/** A call's progress word as the step HQ's row names: a tool by its name, else HQ thinking. */
function callStep(step: string): AskStep {
  if (step === "busy") return { step: "busy" };
  if (step === "thinking" || step === "classify") return { step: "thinking", round: 1 };
  if (step === "catalog" || step === "content") return { step: "tool", tool: "find_sessions" };
  return { step: "tool", tool: step };
}

function useTick(on: boolean, every = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(id);
  }, [on, every]);
  return now;
}

function Pips({ level, label, testId }: { level: number; label: string; testId: string }) {
  const lit = Math.min(5, Math.round(level * 5 * 4));
  return (
    <span className={s.lvl} data-testid={testId} data-level={lit}>
      {label}
      <span className={`nj-pips ${s.pips}`} aria-hidden="true">
        {[0, 1, 2, 3, 4].map((i) => (
          <i key={i} className={i < lit ? "on" : ""} />
        ))}
      </span>
    </span>
  );
}

function CallPanel() {
  const call = useCall();
  const { snap, caps, captionsOn } = call;
  const { openAsk } = useAskPanel();
  const contact = contactById(useHqRoster() ?? EMPTY_ROSTER, snap.contact);
  const party = snap.party;
  const live = callActive(snap);
  const now = useTick(live);
  const t = useT();
  const brand = useBrand();
  // #2551 W4: the neutral wording names the operator's own lines by their display name, or "You".
  const name = useConfig()?.operator_name || null;
  // Choosing the microphone and speaker (#1670): only where the audio engine supports it.
  const devices = call.audioDevices();
  const [audioOpen, setAudioOpen] = useState(false);
  const audioId = useId();
  const [lv, setLv] = useState({ input: 0, output: 0 });
  useEffect(() => {
    if (snap.phase !== "connected") return;
    const id = window.setInterval(() => setLv(call.levels()), 150);
    return () => window.clearInterval(id);
  }, [snap.phase, call]);

  const panelRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    panelRef.current?.focus();
  }, []);
  // The newest caption stays in view; scrolling back up to read is the operator's to do.
  const capsRef = useRef<HTMLDivElement | null>(null);
  const lastCaption = snap.captions.at(-1)?.id;
  useEffect(() => {
    const el = capsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastCaption, captionsOn]);

  const hosts = { stt: caps?.destinations.stt_host ?? "", tts: caps?.destinations.tts_host ?? "" };
  const dest = caps?.destinations;
  const word = (k: string | null | undefined) =>
    k === "loopback"
      ? t("call.dest.loopback")
      : k === "lan"
        ? t("call.dest.lan")
        : k === "remote"
          ? t("call.dest.remote")
          : "—";
  const speechKind =
    dest && dest.stt === dest.tts ? word(dest.stt) : `${word(dest?.stt)} / ${word(dest?.tts)}`;
  const speechHost =
    dest && dest.stt_host === dest.tts_host ? dest.stt_host : [dest?.stt_host, dest?.tts_host].filter(Boolean).join(" · ");

  const continueInText = () => {
    const cid = snap.conversationId;
    call.dismiss();
    if (cid) requestAskConversation(cid); // before the open: a console mounting now takes it
    openAsk();
  };
  const callAgain = (e: React.MouseEvent<HTMLButtonElement>) => {
    const cid = snap.conversationId;
    const again = snap.party?.key ?? snap.requestedParty;
    call.dismiss();
    call.start(
      again ? { party: again, trigger: e.currentTarget } : { conversationId: cid, trigger: e.currentTarget },
    );
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    if (live) call.setMinimized(true);
    else call.dismiss();
  };

  const elapsed = snap.connectedAt ? fmt(now - snap.connectedAt) : fmt(0);
  const dialing = snap.phase === "starting" || snap.phase === "dialing";
  const ended = snap.phase === "ended";

  return (
    <aside
      ref={panelRef}
      className={`nj-panel ${s.panel}`}
      role="region"
      aria-label={party ? t("call.panel.withParty", { title: party.title }) : t("call.panel.withHq")}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-focus-claim="" // a drawer closing as the call opens leaves focus here (useModalDrawer)
      data-testid="call-panel"
      data-phase={snap.phase}
      data-state={snap.serverState}
      data-party={party ? "session" : "hq"}
    >
      <div className={s.head}>
        <div className="nj-callsign">
          <span className="nj-notch" />
          <span className="nj-title">{party ? t("call.label.session") : t("call.label.hq")}</span>
          <span>//</span>
          <span className="nj-value">{dialing ? t("call.label.call") : ended ? t("call.label.call") : t("call.label.onCall")}</span>
          <span className="nj-meta">
            {dialing ? t("call.panel.dialing") : ended ? t("call.panel.linkDown") : speechKind}
          </span>
        </div>
        {live ? (
          <button
            type="button"
            className={b.icon}
            aria-label={t("call.panel.minimise")}
            title={t("call.panel.minimise")}
            onClick={() => call.setMinimized(true)}
            data-testid="call-minimise"
          >
            <ChevronUp size={18} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className={b.icon}
            aria-label={t("call.panel.close")}
            onClick={call.dismiss}
            data-testid="call-close"
          >
            <X size={18} aria-hidden="true" />
          </button>
        )}
      </div>

      {dialing ? (
        <div className={s.dialing}>
          {party ? (
            <Avatar spec={{ kind: "agent" }} className={s.partyPlateBig} />
          ) : contact ? (
            <HqPortrait contact={contact} playing className={s.bigPortrait} testId="call-portrait" />
          ) : null}
          <p className={s.name}>{party ? party.title : (contact?.name ?? t("call.label.hq"))}</p>
          <span className={s.state}>
            <span className="hud-led att" aria-hidden="true" />
            {party ? t("call.state.dialingParty", { title: party.title }) : t("call.state.dialing")}
          </span>
          <p className={s.endedText}>
            {t("call.panel.micReady", { who: party ? party.title : t("call.label.hq") })}
          </p>
          <span className={s.lvl}>
            {t("call.mic.label")}{" "}
            <span className="nj-stamp" data-testid="call-mic">
              {t("call.mic.notSending")}
            </span>
          </span>
        </div>
      ) : (
        <div className={s.who} data-testid={party ? "call-party" : undefined}>
          {party ? (
            <Avatar spec={{ kind: "agent" }} className={s.partyPlate} />
          ) : contact ? (
            <HqPortrait contact={contact} playing={live} className={s.smallPortrait} testId="call-portrait" />
          ) : null}
          <div className={s.whoText}>
            <p className={s.name} data-testid={party ? "call-party-title" : undefined}>
              {party ? party.title : (contact?.name ?? t("call.label.hq"))}
            </p>
            {party ? (
              <span className={s.partyFacts} data-testid="call-party-facts">
                {partyFacts(t, party)}
              </span>
            ) : null}
            {party && live && (party.voices?.length ?? 0) > 1 ? (
              <label className={s.partyVoice}>
                {t("call.party.voiceLabel")}
                <select
                  className={s.partyVoiceSelect}
                  value={party.voice}
                  onChange={(e) => call.setVoice(e.target.value)}
                  disabled={snap.phase !== "connected"}
                  data-testid="call-party-voice"
                >
                  {party.voices!.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {party?.bypass ? (
              <span className={s.partyRisk} data-testid="call-party-bypass">
                <span className={`nj-chip ${s.skipChip}`}>{t("call.party.bypassChip")}</span>
                {t("call.party.bypassNote")}
              </span>
            ) : null}
            <span className={s.timer} data-testid="call-timer">
              {ended ? t("call.panel.endedAt", { elapsed }) : elapsed}
            </span>
            {ended ? null : (
              <>
                <span className={s.state} data-testid="call-state">
                  <span
                    className={`hud-led ${snap.serverState === "speaking" || snap.serverState === "listening" ? "up" : "att"}`}
                    aria-hidden="true"
                  />
                  {stateWord(t, snap.serverState, party)}
                </span>
                <span className={s.levels}>
                  <Pips level={snap.muted ? 0 : lv.input} label={t("call.level.you")} testId="call-level-you" />
                  <Pips level={lv.output} label={party ? t("call.level.agent") : t("call.label.hq")} testId="call-level-hq" />
                </span>
                <span className={s.lvl}>
                  {t("call.mic.label")}{" "}
                  <span className="nj-stamp" data-testid="call-mic">
                    {snap.muted ? t("call.mic.muted") : t("call.mic.sending")}
                  </span>
                </span>
              </>
            )}
          </div>
        </div>
      )}

      {ended && snap.ended ? (
        <section
          className={`nj-panel is-sm ${normalEnd(snap.ended.reason) ? "" : "is-alert"} ${s.ended}`}
          data-testid="call-ended"
          data-reason={snap.ended.reason}
        >
          <div className="nj-face">
            <span className="nj-rail" />
            <p className={`${s.endedTitle} ${normalEnd(snap.ended.reason) ? "" : s.down}`}>
              {normalEnd(snap.ended.reason) ? t("call.ended.title") : t("call.ended.dropped")}
            </p>
            <p className={s.endedText} data-testid="call-ended-text">
              {endedText(snap.ended, hosts, brand.name)}
            </p>
            <div className={s.stamps}>
              <span className="nj-stamp">{t("call.ended.micOff")}</span>
              <span className="nj-stamp">{t("call.ended.playbackStopped")}</span>
            </div>
            <div className={s.acts}>
              <button
                type="button"
                className={b.primary}
                onClick={callAgain}
                data-testid="call-again"
              >
                <RotateCcw size={15} aria-hidden="true" /> {t("call.ended.again")}
              </button>
              {party || snap.requestedParty ? null : (
                <button
                  type="button"
                  className={b.ghost}
                  onClick={continueInText}
                  data-testid="call-continue-text"
                >
                  <Keyboard size={15} aria-hidden="true" /> {t("call.ended.continueText")}
                </button>
              )}
            </div>
            <p className={s.note}>{t("call.ended.note")}</p>
          </div>
        </section>
      ) : null}

      {captionsOn && (snap.captions.length > 0 || snap.phase === "connected") ? (
        <div ref={capsRef} className={s.captions} data-testid="call-captions" aria-label={t("call.captions.label")}>
          {snap.captions.length === 0 ? (
            <p className={s.empty}>{t("call.captions.empty")}</p>
          ) : (
            snap.captions.map((c) => (
              <p
                key={c.id}
                className={`${s.cap} ${c.status === "queued" ? s.capQueued : ""} ${c.status === "cut" ? s.capCut : ""}`}
                data-testid="call-caption"
                data-who={c.who}
                data-status={c.status ?? "heard"}
              >
                <span className={s.spk}>
                  {c.who === "you"
                    ? name
                      ? t("hq.call.speaker", { name })
                      : t("hq.call.speakerNoName")
                    : c.who === "session"
                      ? (party?.title ?? t("call.label.session"))
                      : (contact?.name ?? t("call.label.hq"))}
                </span>
                {c.text}
              </p>
            ))
          )}
        </div>
      ) : null}

      {!dialing && !party ? (
        <CallCards cid={snap.conversationId} seq={snap.turnSeq + snap.cardSeq} />
      ) : null}

      {snap.phase === "connected" && party ? (
        <p className={s.note}>{t("call.note.party", { title: party.title })}</p>
      ) : null}
      {snap.phase === "connected" && !party ? (
        <>
          <p className={s.note}>{t("call.note.hq")}</p>
          <div className={s.needsRow}>
            <button
              type="button"
              className={`nj-chip ${s.needsChip}`}
              disabled={snap.serverState === "thinking"}
              onClick={call.askNeedsYou}
              data-testid="call-needs-you"
            >
              {t("call.needsYou.ask")}
            </button>
            <span className={s.voiceNote}>{t("call.needsYou.onScreen")}</span>
          </div>
        </>
      ) : null}
      {dest ? (
        <p className={s.dest} data-testid="call-destinations">
          <span>
            {t("call.dest.speech")} <b>{speechHost || "—"} · {speechKind}</b>
          </span>
          {party ? (
            <span>
              {t("call.dest.agent")} <b>{t("call.dest.ownModel", { engine: party.engine || "—" })}</b>
            </span>
          ) : (
            <span>
              {t("call.dest.hqAi")} <b>{dest.ai_host || "—"} · {word(dest.ai)}</b>
            </span>
          )}
          <span>
            {t("call.dest.audio")} <b>{t("call.dest.neverStored")}</b>
          </span>
        </p>
      ) : null}

      {live && audioOpen && devices && snap.phase === "connected" ? (
        <AudioSheet api={devices} id={audioId} />
      ) : null}
      {live ? (
        <div className={s.dock}>
        {/* THE WORKING BAND (#2076): its own band above the five call controls, never a sixth
            one. The acquire bar on its top edge, what HQ is doing, and Stop — which stops the
            turn and never the call. */}
        {snap.phase === "connected" && snap.work ? (
          <div className={s.work} data-testid="call-work">
            <div className={`nj-acquire ${s.workBar}`} aria-hidden="true" />
            <div className={s.workRow}>
              <div className={s.workText}>
                <span role="status" className={s.workNow} data-testid="call-work-step">
                  {snap.work.stopping
                    ? t("call.work.stopping")
                    : party
                      ? snap.work.step
                      : askStepLabel(callStep(snap.work.step))}
                </span>
                <span className={s.workTally} aria-hidden="true" data-testid="call-work-tally">
                  {t("call.work.steps", { count: snap.work.steps, n: formatNumber(snap.work.steps, undefined, siteLocale("US")) })}
                  {" · "}
                  {formatElapsed(Math.max(0, now - snap.work.since))}
                </span>
              </div>
              {/* A peer's share (#2518 P4): its turn is the owner's to stop, so no Stop here. */}
              {party?.remote ? null : (
                <button
                  type="button"
                  className={`${b.danger} ${s.workStop}`}
                  aria-label={party ? t("call.work.stopParty", { title: party.title }) : t("call.work.stopHq")}
                  disabled={snap.work.stopping}
                  onClick={call.stopTurn}
                  data-testid="call-stop"
                >
                  <span className={s.workSquare} aria-hidden="true" />
                  {t("call.work.stop")}
                </button>
              )}
            </div>
            <p className={s.workSay}>
              {party?.remote ? t("call.work.ownerOnly") : t("call.work.sayStop")}
            </p>
          </div>
        ) : null}
        {/* #2341 §5: HQ putting you through — the card until the session picks up. */}
        {!party && snap.transfer && snap.phase === "connected" ? (
          <div className={`nj-panel is-sm ${s.transfer}`} data-testid="call-transfer">
            <div className="nj-face">
              <span className="nj-rail" />
              <p className={s.transferRoute}>
                {t("call.label.hq")} <ArrowRight size={14} aria-hidden="true" /> {snap.transfer.title}
              </p>
              <span className={s.state}>
                <span className="hud-led att" aria-hidden="true" />
                {t("call.transfer.connecting")}
              </span>
              <span className={s.partyFacts}>{partyFacts(t, snap.transfer)}</span>
              <button
                type="button"
                className={`${b.ghost} ${s.backBtn}`}
                onClick={call.stayWithHq}
                data-testid="call-stay-hq"
              >
                {t("call.transfer.stay")}
              </button>
            </div>
          </div>
        ) : null}
        {/* #2341: Back to HQ gets its own row above the controls on a session leg. */}
        {/* A call straight to a peer's share has no HQ on it (#2518 P4): no Back to HQ row. */}
        {party && !party.remote && snap.phase === "connected" ? (
          <div className={s.backRow}>
            <button
              type="button"
              className={`${b.ghost} ${s.backBtn}`}
              disabled={!snap.hqReachable}
              onClick={call.backToHq}
              data-testid="call-back-hq"
            >
              <ArrowLeft size={16} aria-hidden="true" /> {t("call.back.hq")}
            </button>
            {!snap.hqReachable ? (
              <span className={s.voiceNote}>{t("call.back.notSetUp")}</span>
            ) : null}
          </div>
        ) : null}
        <div className={s.controls}>
          <div className={s.ctl}>
            <button
              type="button"
              className={`${b.ghost} ${s.ctlBtn}`}
              aria-pressed={snap.muted}
              aria-label={snap.muted ? t("call.ctl.unmute") : t("call.ctl.mute")}
              disabled={dialing}
              onClick={() => call.setMuted(!snap.muted)}
              data-testid="call-mute"
            >
              {snap.muted ? <MicOff size={20} aria-hidden="true" /> : <Mic size={20} aria-hidden="true" />}
            </button>
            <span className={s.ctlLabel} aria-hidden="true">
              {snap.muted ? t("call.ctl.unmute") : t("call.ctl.mute")}
            </span>
          </div>
          {party ? null : (
            <div className={s.ctl}>
              <button
                type="button"
                className={`${b.ghost} ${s.ctlBtn}`}
                aria-label={t("call.ctl.typeInstead")}
                onClick={continueInTextLive(call, openAsk, snap.conversationId)}
                data-testid="call-type"
              >
                <Keyboard size={20} aria-hidden="true" />
              </button>
              <span className={s.ctlLabel} aria-hidden="true">
                {t("call.ctl.type")}
              </span>
            </div>
          )}
          <div className={s.ctl}>
            <button
              type="button"
              className={`${b.ghost} ${s.ctlBtn}`}
              aria-pressed={captionsOn}
              aria-label={t("call.captions.label")}
              onClick={() => call.setCaptionsOn(!captionsOn)}
              data-testid="call-captions-toggle"
            >
              <Subtitles size={20} aria-hidden="true" />
            </button>
            <span className={s.ctlLabel} aria-hidden="true">
              {t("call.captions.label")}
            </span>
          </div>
          <div className={s.ctl}>
            <button
              type="button"
              className={`${b.ghost} ${s.ctlBtn}`}
              aria-expanded={audioOpen}
              aria-controls={audioId}
              aria-label={t("call.ctl.audioLabel")}
              disabled={!devices || snap.phase !== "connected"}
              onClick={() => setAudioOpen(!audioOpen)}
              data-testid="call-audio"
            >
              <Volume2 size={20} aria-hidden="true" />
            </button>
            <span className={s.ctlLabel} aria-hidden="true">
              {t("call.ctl.audio")}
            </span>
          </div>
          <div className={s.ctl}>
            <button
              type="button"
              className={`${b.dangerFilled} ${s.ctlBtn}`}
              aria-label={dialing ? t("call.ctl.cancelCall") : t("call.ctl.endCall")}
              onClick={call.end}
              data-testid="call-end"
            >
              <PhoneOff size={20} aria-hidden="true" />
            </button>
            <span className={s.ctlLabel} aria-hidden="true">
              {dialing ? t("call.ctl.cancel") : t("call.ctl.end")}
            </span>
          </div>
        </div>
        </div>
      ) : null}
    </aside>
  );
}

/** "Type" during a call: HQ's panel opens on the call's conversation; the call goes on minimised. */
function continueInTextLive(
  call: ReturnType<typeof useCall>,
  openAsk: () => void,
  cid: string | null,
) {
  return () => {
    call.setMinimized(true);
    if (cid) requestAskConversation(cid);
    openAsk();
  };
}

function CallBar() {
  const t = useT();
  const call = useCall();
  const { snap } = call;
  const contact = contactById(useHqRoster() ?? EMPTY_ROSTER, snap.contact);
  const now = useTick(snap.phase === "connected");
  const openRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    openRef.current?.focus();
  }, []);
  const last = spokenHqCaption(snap.captions);
  const party = snap.party;
  const word = stateWord(t, snap.serverState, party);
  return (
    <div
      className={s.bar}
      role="region"
      aria-label={party ? t("call.panel.withParty", { title: party.title }) : t("call.panel.withHq")}
      data-testid="call-bar"
    >
      {party ? (
        <Avatar spec={{ kind: "agent" }} className={s.barPortrait} />
      ) : contact ? (
        <HqPortrait contact={contact} playing={false} className={s.barPortrait} testId="call-bar-portrait" />
      ) : (
        <Phone size={18} aria-hidden="true" />
      )}
      <div className={s.barText}>
        <span className={s.barL1}>
          <span className={`hud-led ${snap.phase === "connected" ? "up" : "att"}`} aria-hidden="true" />
          {party ? party.title : contact ? contact.name.replace(/^General /, "Gen. ") : t("call.label.hq")} ·{" "}
          {snap.connectedAt ? fmt(now - snap.connectedAt) : t("call.bar.calling")}
          <span className={s.barHideNarrow}>
            {"\u00a0· "}
            {t("call.label.onCall")}
          </span>
        </span>
        <span className={s.barL2}>
          {word}
          {last
            ? ` · ${t("call.bar.lastLine", {
                who: last.who === "session" ? (party?.title ?? t("call.label.session")) : t("call.label.hq"),
                text: last.text,
              })}`
            : ""}
        </span>
      </div>
      <button
        type="button"
        className={`${b.icon} ${s.barBtn}`}
        aria-pressed={snap.muted}
        aria-label={snap.muted ? t("call.ctl.unmute") : t("call.ctl.mute")}
        disabled={snap.phase !== "connected"}
        onClick={() => call.setMuted(!snap.muted)}
        data-testid="call-bar-mute"
      >
        {snap.muted ? <MicOff size={18} aria-hidden="true" /> : <Mic size={18} aria-hidden="true" />}
      </button>
      <button
        ref={openRef}
        type="button"
        className={`${b.icon} ${s.barBtn}`}
        aria-label={t("call.bar.open")}
        onClick={() => call.setMinimized(false)}
        data-testid="call-bar-open"
      >
        <ChevronDown size={18} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={`${b.dangerFilled} ${b.icon} ${s.barBtn}`}
        aria-label={t("call.ctl.endCall")}
        onClick={call.end}
        data-testid="call-bar-end"
      >
        <PhoneOff size={18} aria-hidden="true" />
      </button>
    </div>
  );
}

/** The shell renders this once, in the call bar's row. */
export function CallLayer() {
  const { snap, minimized } = useCall();
  const contact = contactById(useHqRoster() ?? EMPTY_ROSTER, snap.contact);
  const announce = phaseAnnouncement(snap, contact?.name ?? "");
  const showPanel = snap.phase !== "idle" && !(minimized && callActive(snap));
  const showBar = minimized && callActive(snap);
  return (
    <>
      {/* Mounted on every page (a live region must exist before it speaks), so NOT
          role="status": a page's own status message stays the one `getByRole("status")` finds. */}
      <p className="sr-only" aria-live="polite" aria-atomic="true" data-testid="call-live">
        {announce}
      </p>
      {showBar ? <CallBar /> : null}
      {showPanel ? createPortal(<CallPanel />, document.body) : null}
    </>
  );
}
