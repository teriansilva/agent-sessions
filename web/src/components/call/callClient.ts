/** One call to HQ (#1397 P1), as a state machine the UI subscribes to.
 *
 *  `start()` runs on the Call tap: it acquires the microphone (kept silent), asks the server to
 *  admit a call, opens its socket (`deps.socket`) through `openAppSocket` (so a Home Free page would ride its
 *  tunnel — the server refuses calls there for now, with the reason), and proves itself with the
 *  CSRF token in its first message. Audio flows only after the server says `connected`.
 *
 *  Every way a call ends goes through `finish()`: the microphone's tracks stop, queued speech is
 *  dropped, the socket closes, and the reason is kept for the dropped state. Nothing reconnects
 *  or reopens the microphone on its own; calling again is a new tap and a new `CallClient`.
 *
 *  Captions: the operator's lines arrive as heard; HQ's arrive when HQ starts saying them, muted
 *  until playback reaches them (`speaking` on → that line is being spoken, off → spoken), and an
 *  interrupt leaves the unspoken rest muted ("cut").
 *
 *  Spoken confirmation (#1397 P2): `said` puts a marker behind the queued speech and `played` goes
 *  back only when playback reaches it (an interrupt flushes it: no ack). `challenge` names the cards
 *  a spoken "confirm" may settle and for how long; `settled` is what the card's route answered. A
 *  tap on any card during the call says `card_decided`, which voids the spoken window. */
import { STOCK_BRAND } from "../../app/brand";
import type { CallParty, CallServerMessage, CallState, CardSettlement } from "../../types/voice";
import type { CallAudio, DeviceAudio } from "./callAudio";
import { t } from "../../lib/i18n/translate";

export type CallPhase = "idle" | "starting" | "dialing" | "connected" | "ended";

export interface Caption {
  id: string;
  /** `session`: the API session the call is with spoke this line (#2341). */
  who: "you" | "hq" | "session";
  text: string;
  kind?: string;
  turnId?: string | null;
  /** The call's lines only (HQ's or the session's): where playback is. */
  status?: "queued" | "speaking" | "spoken" | "cut";
}

export interface CallEnd {
  reason: string;
  detail: string;
  endpoint: string;
}

export interface CallSnapshot {
  phase: CallPhase;
  serverState: CallState;
  callId: string | null;
  conversationId: string | null;
  contact: string | null;
  /** Who the Commander is talking to (#2341): an API session, or `null` for HQ. */
  party: CallParty | null;
  /** Back to HQ can work on this call (HQ's endpoint is set up). */
  hqReachable: boolean;
  /** The session this call was placed to (#2341), kept when admission refused it, so "Call
   *  again" calls the same session; `null` once the call is with HQ. */
  requestedParty: string | null;
  /** HQ is putting the call through to this session (#2341 §5): the transfer card, until the
   *  party changes or the hand-off is dropped (Stay with HQ, newer words). */
  transfer: CallParty | null;
  captions: Caption[];
  muted: boolean;
  userSpeaking: boolean;
  hqSpeaking: boolean;
  startedAt: number | null;
  connectedAt: number | null;
  ended: CallEnd | null;
  /** Bumped by every `turn` message: the cards on screen are re-read. */
  turnSeq: number;
  lastTurnId: string | null;
  progress: string | null;
  /** The HQ turn running on this call (#2076): the step it is on, the steps it has finished and
   *  when this page first heard of it — the call screen's process row and its Stop. `null`
   *  between turns. `stopping`: Stop was tapped and the turn has not settled yet. */
  work: { step: string; steps: number; since: number; stopping: boolean } | null;
  /** The cards a spoken "confirm" may settle, in their spoken order, and until when (ms). */
  challenge: { cards: string[]; expiresAt: number; batch?: boolean; turn?: string } | null;
  /** Cards settled by voice on this call. */
  settled: Record<string, CardSettlement>;
  /** Bumped by every `settled`: the cards on screen are re-read. */
  cardSeq: number;
}

export interface CallDeps {
  audio: () => CallAudio;
  admit: (body: { contact?: string; conversation_id?: string | null; party?: string }) => Promise<{
    id: string;
    conversation_id: string;
    party?: CallParty | null;
  }>;
  hangUp: (id: string) => Promise<unknown>;
  openSocket: (url: string) => WebSocket;
  csrf: () => string;
  now?: () => number;
  /** A screen directive arrived on the call socket (#2102): handed to the app's one executor. */
  onScreen?: (directive: unknown, meta: { title: string; turnId: string | null }) => void;
  /** Where the call's socket is and what its hello says: the operator's (`operatorSocket`), or
   *  a public link's (#2518 P3: `/api/public/voice`, where the share cookie goes, with the call
   *  named in the hello). Given, never defaulted, so the visitor's bundle names no `/ws` path. */
  socket: (callId: string, csrf: string) => { path: string; hello: Record<string, unknown> };
}

export const CAPTIONS_KEPT = 40;

export const IDLE: CallSnapshot = {
  phase: "idle",
  serverState: "dialing",
  callId: null,
  conversationId: null,
  contact: null,
  party: null,
  hqReachable: true,
  requestedParty: null,
  transfer: null,
  captions: [],
  muted: false,
  userSpeaking: false,
  hqSpeaking: false,
  startedAt: null,
  connectedAt: null,
  ended: null,
  turnSeq: 0,
  lastTurnId: null,
  progress: null,
  work: null,
  challenge: null,
  settled: {},
  cardSeq: 0,
};

/** The newest HQ line the operator actually heard (#1664): the minimised bar's one caption line
 *  never quotes a queued (not yet spoken) or cut (interrupted) line as if HQ said it, matching
 *  the expanded panel, where those lines are muted. `undefined` until HQ has finished one. */
export function spokenHqCaption(captions: Caption[]): Caption | undefined {
  return [...captions].reverse().find((c) => c.who !== "you" && c.status === "spoken");
}

function socketUrl(path: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${path}`;
}

/** The error text an admission refusal carries (an `ApiError` message is the server's detail). */
function detailOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : "the call could not start";
}

/** A refusal whose body says the session can't take calls (#2341 §6b): its FIXED line is shown
 *  as it is, not as "the call was refused". */
function unavailable(e: unknown): boolean {
  const rec = (e as { record?: { code?: unknown } } | null)?.record;
  return !!rec && rec.code === "unavailable";
}

export class CallClient {
  private snap: CallSnapshot = IDLE;
  private listeners = new Set<() => void>();
  private audio: CallAudio | null = null;
  private ws: WebSocket | null = null;
  private readonly now: () => number;
  private readonly deps: CallDeps;

  constructor(deps: CallDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  get snapshot(): CallSnapshot {
    return this.snap;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(patch: Partial<CallSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const fn of this.listeners) fn();
  }

  get active(): boolean {
    return this.snap.phase === "starting" || this.snap.phase === "dialing" || this.snap.phase === "connected";
  }

  async start(opts: {
    contact: string | null;
    conversationId?: string | null;
    /** Call an API session directly (#2341): its key. */
    party?: string | null;
  }): Promise<void> {
    if (this.active) return;
    this.set({
      ...IDLE,
      phase: "starting",
      contact: opts.contact,
      requestedParty: opts.party ?? null,
      startedAt: this.now(),
    });
    const audio = this.deps.audio();
    this.audio = audio;
    try {
      await audio.prepare();
    } catch (e) {
      if (this.hasEnded()) return; // hung up while the prompt was up: keep that reason
      const denied = e instanceof DOMException && /NotAllowed|Security/.test(e.name);
      this.finish(denied ? "mic_denied" : "mic_failed", denied ? "" : detailOf(e));
      return;
    }
    if (this.snap.phase !== "starting") return; // ended while the prompt was up
    let call: { id: string; conversation_id: string; party?: CallParty | null };
    try {
      call = await this.deps.admit({
        ...(opts.contact ? { contact: opts.contact } : {}),
        conversation_id: opts.conversationId ?? null,
        ...(opts.party ? { party: opts.party } : {}),
      });
    } catch (e) {
      if (this.hasEnded()) return; // hung up meanwhile: keep that reason
      this.finish(unavailable(e) ? "unavailable" : "refused", detailOf(e));
      return;
    }
    if (this.snap.phase !== "starting") {
      void this.deps.hangUp(call.id).catch(() => undefined);
      return;
    }
    this.set({
      phase: "dialing",
      callId: call.id,
      conversationId: call.conversation_id,
      party: call.party ?? null,
      // A call straight to a peer's share has no HQ on it (#2518 P4).
      hqReachable: !call.party?.remote,
    });
    let ws: WebSocket;
    try {
      ws = this.deps.openSocket(socketUrl(this.socketFor(call.id).path));
    } catch (e) {
      // The call is admitted: end it by id, or it holds the server's one call slot until its
      // dial timer runs out.
      void this.deps.hangUp(call.id).catch(() => undefined);
      if (this.hasEnded()) return;
      this.finish("disconnected", detailOf(e));
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify(this.socketFor(call.id).hello));
    ws.onmessage = (e: MessageEvent) => this.onMessage(e.data);
    ws.onclose = (e: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.active) {
        // Closed before the call ended (refused, dropped, never joined): end it by id too, so the
        // server's one call slot frees now (a no-op for a call the server already ended).
        if (this.snap.callId) void this.deps.hangUp(this.snap.callId).catch(() => undefined);
        this.finish(
          e.code === 4409 ? "home_free" : e.code === 4403 || e.code === 4401 ? "refused" : "disconnected",
          e.reason || "",
        );
      }
    };
  }

  private socketFor(callId: string): { path: string; hello: Record<string, unknown> } {
    return this.deps.socket(callId, this.deps.csrf());
  }

  private onMessage(data: unknown): void {
    if (!this.active) return;
    if (data instanceof ArrayBuffer) {
      if (this.snap.phase === "connected") this.audio?.play(data);
      return;
    }
    if (typeof data !== "string") return;
    let msg: CallServerMessage;
    try {
      msg = JSON.parse(data) as CallServerMessage;
    } catch {
      return;
    }
    this.handle(msg);
  }

  /** One server message. Public for the unit tests. */
  handle(msg: CallServerMessage): void {
    switch (msg.t) {
      case "state":
        if (msg.state === "ended") return;
        this.set({ serverState: msg.state, progress: msg.state === "thinking" ? this.snap.progress : null });
        return;
      case "connected":
        if (this.snap.phase !== "dialing") return;
        this.set({ phase: "connected", connectedAt: this.now(), serverState: "listening" });
        this.audio?.start((frame) => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(frame);
        });
        return;
      case "caption": {
        const cap: Caption = {
          id: msg.id,
          who: msg.who,
          text: msg.text,
          kind: msg.kind,
          turnId: msg.turn_id ?? null,
          status: msg.who === "you" ? undefined : "queued",
        };
        this.set({ captions: [...this.snap.captions, cap].slice(-CAPTIONS_KEPT) });
        return;
      }
      case "speaking": {
        const caps = this.snap.captions.map((c) => ({ ...c }));
        if (msg.on) {
          const next = caps.find((c) => c.who !== "you" && c.status === "queued");
          if (next) next.status = "speaking";
        } else {
          for (const c of caps) if (c.status === "speaking") c.status = "spoken";
        }
        this.set({ hqSpeaking: msg.on, captions: caps });
        return;
      }
      case "interrupt": {
        this.audio?.flush();
        const caps = this.snap.captions.map((c) =>
          c.who !== "you" && (c.status === "queued" || c.status === "speaking")
            ? { ...c, status: "cut" as const }
            : c,
        );
        this.set({ hqSpeaking: false, captions: caps });
        return;
      }
      case "party":
        // The same session re-described (its voice pick, review 9091): no switch, so the running
        // turn's working band, its Stop and any challenge stay.
        if (msg.update && msg.party && this.snap.party?.key === msg.party.key) {
          this.set({ party: msg.party, hqReachable: msg.hq !== false && !msg.party.remote });
          return;
        }
        // The party changed (#2341): the old party's work band and challenge go with it.
        this.set({
          party: msg.party ?? null,
          requestedParty: msg.party?.key ?? null,
          transfer: null,
          hqReachable: msg.hq !== false,
          work: null,
          progress: null,
          challenge: null,
        });
        return;
      case "transfer":
        this.set({ transfer: msg.party ?? null });
        return;
      case "leg_turn":
        this.set({ work: null, progress: null });
        return;
      case "user":
        this.set({ userSpeaking: msg.speaking });
        return;
      case "muted":
        this.set({ muted: msg.on });
        return;
      case "progress": {
        const was = this.snap.work;
        this.set({
          progress: msg.step,
          work: {
            step: msg.step,
            steps: typeof msg.steps === "number" ? msg.steps : (was?.steps ?? 0),
            since: was?.since ?? this.now(),
            stopping: was?.stopping ?? false,
          },
        });
        return;
      }
      case "screen":
        // HQ asked this call's screen to show something (#2102). The executor above the router
        // applies it once; nothing of it is kept here.
        this.deps.onScreen?.(msg.directive, {
          title: typeof msg.title === "string" ? msg.title : "",
          turnId: typeof msg.turn_id === "string" ? msg.turn_id : null,
        });
        return;
      case "turn":
        this.set({
          work: null, // the turn settled: answered, failed or stopped
          turnSeq: this.snap.turnSeq + 1,
          lastTurnId: typeof msg.turn?.turn_id === "string" ? msg.turn.turn_id : this.snap.lastTurnId,
        });
        return;
      case "ended":
        this.finish(msg.reason || "ended", msg.detail || "", msg.endpoint || "");
        return;
      case "said": {
        if (this.snap.phase !== "connected" || typeof msg.id !== "string") return;
        const ws = this.ws;
        this.audio?.mark(msg.id, (id) => {
          // Only on the socket that said it, and only while the call is still up.
          if (this.ws === ws && this.active && ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ t: "played", id }));
          }
        });
        return;
      }
      case "challenge": {
        const cards = Array.isArray(msg.cards) ? msg.cards.filter((c) => typeof c === "string") : [];
        const secs = typeof msg.expires_s === "number" && msg.expires_s > 0 ? msg.expires_s : 20;
        const batch = msg.batch === true; // #2389: one yes settles them all
        const turn = typeof msg.turn === "string" && msg.turn ? msg.turn : undefined;
        this.set({
          challenge: cards.length
            ? {
                cards,
                expiresAt: this.now() + secs * 1000,
                ...(batch ? { batch } : {}),
                ...(turn ? { turn } : {}),
              }
            : null,
        });
        return;
      }
      case "settled": {
        if (typeof msg.card !== "string") return;
        const prev = this.snap.settled[msg.card];
        const next: CardSettlement =
          "final" in msg
            ? { ok: prev?.ok ?? true, status: prev?.status ?? 202, final: msg.final }
            : {
                ok: !!msg.ok,
                status: typeof msg.status === "number" ? msg.status : 0,
                ...(msg.dismissed === true ? { dismissed: true } : {}),
                ...(msg.unknown === true ? { unknown: true } : {}),
              };
        this.set({
          settled: { ...this.snap.settled, [msg.card]: next },
          cardSeq: this.snap.cardSeq + 1,
        });
        return;
      }
    }
  }

  /** The "What needs me?" chip: the same read-out as asking it aloud (the server ignores it while
   *  an HQ turn is running). */
  askNeedsYou(): void {
    if (this.snap.phase !== "connected" || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ t: "needs_you" }));
  }

  /** A tap decided a card during the call: the spoken window for it closes (server and screen). */
  cardDecided(id: string): void {
    if (!this.active) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ t: "card_decided", id }));
    }
    if (this.snap.challenge?.cards.includes(id)) this.set({ challenge: null });
  }

  /** Stop on the call screen (#2076): the running HQ turn, never the call. HQ says "Stopped." */
  stopTurn(): void {
    if (this.snap.phase !== "connected" || this.ws?.readyState !== WebSocket.OPEN) return;
    if (!this.snap.work) return;
    this.ws.send(JSON.stringify({ t: "stop" }));
    this.set({ work: { ...this.snap.work, stopping: true } });
  }

  /** Back to HQ on a session leg (#2341): the same HQ conversation picks up. */
  backToHq(): void {
    if (this.snap.phase !== "connected" || this.ws?.readyState !== WebSocket.OPEN) return;
    if (!this.snap.party) return;
    this.ws.send(JSON.stringify({ t: "back" }));
  }

  /** Pick the voice the session on the line speaks in (#2341 §3); kept for its next calls. */
  setVoice(voice: string): void {
    if (this.snap.phase !== "connected" || this.ws?.readyState !== WebSocket.OPEN) return;
    if (!this.snap.party?.voices?.includes(voice)) return;
    this.ws.send(JSON.stringify({ t: "voice", voice }));
  }

  /** Stay with HQ (#2341): the put-through under way is dropped. */
  stayWithHq(): void {
    if (this.snap.phase !== "connected" || this.ws?.readyState !== WebSocket.OPEN) return;
    if (!this.snap.transfer) return;
    this.ws.send(JSON.stringify({ t: "stay" }));
    this.set({ transfer: null });
  }

  setMuted(on: boolean): void {
    if (!this.active) return;
    this.audio?.setMuted(on);
    this.set({ muted: on });
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ t: "mute", on }));
  }

  /** Hang up. The socket says so if it is open; otherwise the admitted call is ended by id. */
  end(): void {
    if (!this.active) return;
    const id = this.snap.callId;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ t: "end" }));
    } else if (id) {
      void this.deps.hangUp(id).catch(() => undefined);
    }
    this.finish("hung_up");
  }

  /** Read fresh (not narrowed): an `end()` may have run during an await. */
  private hasEnded(): boolean {
    return this.snap.phase === "ended";
  }

  private finish(reason: string, detail = "", endpoint = ""): void {
    this.audio?.stop();
    this.audio = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000);
      } catch {
        /* already closed */
      }
    }
    const caps = this.snap.captions.map((c) =>
      c.who !== "you" && (c.status === "queued" || c.status === "speaking") ? { ...c, status: "cut" as const } : c,
    );
    this.set({
      work: null,
      phase: "ended",
      serverState: "ended",
      hqSpeaking: false,
      userSpeaking: false,
      captions: caps,
      challenge: null,
      ended: { reason, detail, endpoint },
    });
  }

  /** Back to idle once the operator has read the ended state. */
  reset(): void {
    if (this.active) return;
    this.set(IDLE);
  }

  inputLevel(): number {
    return this.audio?.inputLevel() ?? 0;
  }

  /** The call's device controls (#1670), where the audio engine has them (a real browser). */
  deviceAudio(): DeviceAudio | null {
    const a = this.audio as Partial<DeviceAudio> | null;
    return a && typeof a.setInput === "function" ? (a as DeviceAudio) : null;
  }

  outputLevel(): number {
    return this.audio?.outputLevel() ?? 0;
  }
}

/** Ends the operator chose (#1668): the hang-up, HQ ending the call on their goodbye, or no
 *  answer to HQ's still-there question. Everything else is a dropped call. */
export function normalEnd(reason: string): boolean {
  return reason === "hung_up" || reason === "hq_ended" || reason === "no_answer" || reason === "call_back";
}

/** What the dropped state says, from the server's reason and the configured hosts. `product` is
 *  the brand's name (`useBrand()`). */
export function endedText(end: CallEnd, hosts: { stt: string; tts: string }, product: string = STOCK_BRAND.name): string {
  switch (end.reason) {
    case "hung_up":
      return t("publicPage.call.end.hungUp");
    case "hq_ended":
      return t("publicPage.call.end.hqEnded");
    case "no_answer":
      return t("publicPage.call.end.noAnswer");
    case "call_back":
      // "Call me back" (#2341 §4): a notification, never a ring, when the turn settles.
      return t("publicPage.call.end.callBack");
    case "tts_failed":
      return t("publicPage.call.end.ttsFailed", { host: hosts.tts || t("publicPage.call.end.ttsEndpoint") });
    case "stt_failed":
      return t("publicPage.call.end.sttFailed", { host: hosts.stt || t("publicPage.call.end.sttEndpoint") });
    case "worker_failed":
      return t("publicPage.call.end.workerFailed");
    case "idle":
      return t("publicPage.call.end.idle");
    case "max_duration":
      return t("publicPage.call.end.maxDuration");
    case "signed_out":
      return t("publicPage.call.end.signedOut");
    case "server_stopping":
      return t("publicPage.call.end.serverStopping", { product });
    case "mic_denied":
      return t("publicPage.call.end.micDenied");
    case "mic_failed":
      return t("publicPage.call.end.micFailed");
    case "home_free":
      return t("publicPage.call.end.homeFree");
    case "refused":
      return end.detail ? t("publicPage.call.end.refusedBecause", { detail: end.detail }) : t("publicPage.call.end.refused");
    case "unavailable":
      // The session can't take calls (#2341): its FIXED line, as the server said it.
      return end.detail || t("publicPage.call.end.unavailable");
    case "share_ended":
      return t("publicPage.call.end.shareEnded");
    default:
      return t("publicPage.call.end.dropped");
  }
}

/** What the live region says: the phase, nothing more. */
export function phaseAnnouncement(snap: CallSnapshot, name: string): string {
  const who = snap.party ? snap.party.title : name ? t("publicPage.call.announce.hqNamed", { name }) : t("publicPage.call.announce.hq");
  switch (snap.phase) {
    case "starting":
    case "dialing":
      return t("publicPage.call.announce.calling", { who });
    case "connected":
      return t("publicPage.call.announce.connected", { who });
    case "ended":
      return t("publicPage.call.end.hungUp");
    default:
      return "";
  }
}
