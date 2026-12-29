/** One thinking vocabulary; `hq` inherits a field, `auto` selects provider policy. */
export type HqThinking = "hq" | "auto" | "off" | "low" | "medium" | "high";
export interface HqModelChoice { model: string; thinking: HqThinking }
export interface HqModelSettings { typed: HqModelChoice; mission: HqModelChoice; second?: HqModelChoice }

/** Settings → AI → HQ → Authority (#2390, epic #2070 §1). */
export type HqAuthorityClass =
  | "reversible"
  | "starts"
  | "destructive"
  | "external"
  | "widens"
  | "runs_commands";
export type HqAuthorityValue = "ask" | "act";
export type HqAuthorityPreset = "ask_first" | "standard" | "full" | "custom";
/** #2768: "console" = HQ does it (no cards, no taps); "advanced" = the presets and the grid. */
export type HqAuthorityMode = "console" | "advanced";
export interface HqAuthority {
  classes: Record<HqAuthorityClass, HqAuthorityValue>;
  /** Derived from `classes`: a mix that matches no preset is `custom`. */
  preset: HqAuthorityPreset;
  /** #2768: absent on an older server, which reads as advanced. */
  mode?: HqAuthorityMode;
  default_mode?: HqAuthorityMode;
  /** #2768: false while "HQ does it" waits for the Commander's approval on this install. */
  console_available?: boolean;
  revision: number;
  /** The classes HQ can act on in this version; a stored `act` for any other is kept, not run. */
  actable: HqAuthorityClass[];
  risky: HqAuthorityClass[];
  /** D4 (#2391): "also after HQ read untrusted text" per class; off unless switched on. Absent
   *  from an older server: no switch is drawn. */
  untrusted?: Partial<Record<HqAuthorityClass, boolean>>;
  /** The classes that have that switch in this version. */
  untrusted_classes?: HqAuthorityClass[];
  /** B3 (#2404): whether HQ's shell can be contained on this host, and why not. */
  shell_host?: { available: boolean; reason: string };
}
export type HqAuthorityPatch =
  | { revision: number; preset: Exclude<HqAuthorityPreset, "custom"> }
  | { revision: number; classes: Partial<Record<HqAuthorityClass, HqAuthorityValue>> }
  | { revision: number; untrusted: Partial<Record<HqAuthorityClass, boolean>> }
  | { revision: number; mode: HqAuthorityMode };
/** Settings → AI → HQ → Safeguards (#2740, epic #2494 N5/N6): Stop, the runaway pause, Ask me before. */
export type HqLimit =
  | "turns_hour"
  | "sends_hour"
  | "starts_hour"
  | "acts_10min"
  | "repeats_hour"
  | "model_calls_day";
export interface HqPause {
  at: number;
  reason: string;
  by: string;
}
export interface HqSafeguards {
  revision: number;
  /** Each limit on HQ's own work (0: off), its default and the count in its window now. */
  limits: Record<HqLimit, number>;
  limit_defaults: Record<HqLimit, number>;
  limit_max: number;
  usage: Partial<Record<HqLimit, number>>;
  /** What HQ checks with the Commander first, in plain words. */
  ask_before: string[];
  ask_before_max: number;
  ask_before_chars: number;
  /** Set while HQ's own work is paused. */
  paused: HqPause | null;
  /** The stored document could not be read: HQ does nothing on its own. */
  unreadable: boolean;
}
export interface HqSafeguardsPatch {
  revision: number;
  limits?: Partial<Record<HqLimit, number>>;
  ask_before?: string[];
}
/** One act HQ made on its own (#2390): read back from the acts log. */
export interface HqAct {
  ts: number;
  op: string;
  label: string;
  title: string;
  state: string;
  outcome: string;
  via: "typed" | "call" | "initiative";
  conversation: string;
  /** #2726: the standing instruction a turn HQ started itself ran under. */
  instruction?: string;
  /** #2738: an act of HQ looking for ways to help. */
  proactive?: boolean;
}

/** Settings → AI → HQ → On its own (#2726, epic #2494 P13): the switch, the optional stricter row
 *  for turns HQ starts itself (R2, off by default), the optional digest and the standing
 *  instructions. */
export type HqInitiativeClass = "reversible" | "starts" | "destructive";
export type HqInitiativeState = "off" | "on" | "needs_consent";
export type HqTriggerKind = "schedule" | "session_finished" | "session_needs_you" | "notification" | "mail";
export type HqScheduleEvery = "day" | "weekday" | "week" | "month" | "hours";
export interface HqTrigger {
  kind: HqTriggerKind;
  /** A `mail` trigger's mailbox connector and folder (#2869), by the name its server lists. */
  connector?: string;
  folder?: string;
  every?: HqScheduleEvery;
  at?: string;
  day?: number;
  hours?: number;
}
export interface HqInstruction {
  id: string;
  title: string;
  text: string;
  triggers: HqTrigger[];
  projects: string[];
  paused: boolean;
  revision: number;
  created_at: number;
  updated_at: number;
  /** When its next schedule falls due (epoch seconds); null without a schedule. */
  next_due?: number | null;
}
/** A follow-up HQ left itself (#2792). `why` is HQ's own note, never the Commander's words. */
export type HqFollowupRepeat =
  | { every_days: number; at: string }
  | { weekdays: ("mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun")[]; at: string };
export interface HqFollowup {
  id: string;
  title: string;
  why: string;
  /** Epoch seconds; null when a look was interrupted, stopped or failed and none is set yet. */
  next_look: number | null;
  /** #2792 phase 2: null = looked at once; else its next look moves by this after each look. */
  repeat: HqFollowupRepeat | null;
  /** Its time passed while HQ on its own was off, paused or down: one late look when it's on. */
  late: boolean;
  projects: string[];
  /** The conversation HQ left it in. */
  cid: string | null;
  /** Left after HQ read untrusted text: its look starts with that care. */
  tainted: boolean;
  last: { outcome: "done" | "stopped" | "failed" | "interrupted"; at: number } | null;
  /** A look at it runs now. */
  looking: boolean;
  revision: number;
  created_at: number;
}
export interface HqFollowups {
  unreadable: boolean;
  open_max: number;
  followups: HqFollowup[];
}
export interface HqInitiative {
  enabled: boolean;
  /** `needs_consent`: on, but the password changed since it was turned on (I7). */
  state: HqInitiativeState;
  /** R2: off = a turn HQ starts itself follows the Commander's Authority block; on = `classes`. */
  strict: boolean;
  /** The stricter row, used only while `strict` is on. */
  classes: Record<HqInitiativeClass, HqAuthorityValue>;
  /** Classes that are always a card while the stricter row is on. */
  locked: string[];
  /** The optional daily digest's time; null = no digest (R10). */
  digest_at: string | null;
  revision: number;
  unreadable: boolean;
  /** Whether this version starts turns on its own at all (slice 2 of #2726). */
  runs?: boolean;
  instructions: HqInstruction[];
  limits: {
    instructions: number;
    title: number;
    text: number;
    triggers: number;
    projects: number;
  };
}
/** HQ looks for ways to help (#2738): its switch and settings (`GET /api/hq/proactive`). */
export interface HqProactive {
  enabled: boolean;
  /** `needs_consent`: on, but the password changed since it was turned on. */
  state: HqInitiativeState;
  settle_min: number;
  quiet_look_h: number;
  turn_min: number;
  revision: number;
  unreadable: boolean;
  last_wake: number | null;
  /** The next time HQ looks on its own, and the reason HQ gave (empty: the quiet period). */
  next_look: { at: number; reason: string } | null;
  conversation: string | null;
  /** Turns it started today. */
  today: number;
  limits: { settle_min: number; quiet_look_h: number; turn_min: number };
}
/** Whether HQ opens public websites (#2909, `GET /api/hq/websites`). `approved: false` and nothing
 *  else while the server's version doesn't offer it. */
export type HqWebsites =
  | { approved: false }
  | {
      approved: true;
      enabled: boolean;
      state: HqInitiativeState;
      revision: number;
      unreadable: boolean;
      /** What this computer lacks to close the browser off. */
      blocked: "" | "bwrap" | "container";
      browser: {
        version: string;
        state: "none" | "downloading" | "ready" | "failed" | "unsupported";
        /** Bytes. */
        size: number;
        done: number;
        error: "" | "network" | "checksum" | "space" | "failed";
      };
    };
/** A website HQ may sign in to (#2909). Its password is in no answer. */
export interface HqWebsiteLogin {
  id: string;
  name: string;
  /** Its sign-in page: the password goes to this address only. */
  url: string;
  account: string;
  /** The website's other addresses, where HQ may go while signed in. */
  also: string[];
  /** The saved password doesn't open any more. */
  needs_password: boolean;
}
/** `GET /api/hq/websites/logins`. `approved: false` while signing in isn't offered. */
export type HqWebsiteLogins =
  | { approved: false }
  | { approved: true; revision: number; unreadable: boolean; sites: HqWebsiteLogin[] };
/** `password: null` keeps the saved one. */
export interface HqWebsiteLoginDraft {
  name: string;
  url: string;
  account: string;
  also: string[];
  password: string | null;
}
/** One of HQ's own suggestions for home (#2850, `GET /api/hq/suggestions`): a request the operator
 *  could send, and why. Its id goes with the message written from it. */
export interface HqSuggestion {
  id: string;
  text: string;
  reason: string;
}
export type HqProactivePatch = {
  revision: number;
  enabled?: boolean;
  settle_min?: number;
  quiet_look_h?: number;
  turn_min?: number;
};
export type HqInitiativePatch = {
  revision: number;
  enabled?: boolean;
  strict?: boolean;
  classes?: Partial<Record<HqInitiativeClass, HqAuthorityValue>>;
  digest_at?: string | null;
};
export interface HqInstructionDraft {
  title: string;
  text: string;
  triggers: HqTrigger[];
  projects: string[];
  paused: boolean;
}
