/** HQ connectors (#1746): the client view of `/api/connectors`, and the few rules the settings
 *  page needs to say what state a connector is in.
 *
 *  Everything here is a READING of what the server returned. The server decides every state
 *  (`status`, `enabled.read`, whether a test is current); the page never infers one the server did
 *  not report, because a page that thinks a connector is ready when the store does not would offer
 *  a switch the server then refuses. */

export type ConnectorStatus =
  "unavailable" | "needs_origin" | "needs_token" | "needs_test" | "ready";

export type ConnectorManifest = {
  id: string;
  label: string;
  publisher: string;
  version: string;
  category: string;
  adapter: string;
  origin_mode: "operator" | "fixed" | string;
  fixed_origin: string | null;
  auth: { kind: string; scopes: string[] };
  capabilities: { read: string[]; send?: string[] };
  setup: string;
};

export type ConnectorInstance = {
  id: string;
  manifest_id: string;
  origin: string;
  status: ConnectorStatus;
  token_set: boolean;
  /** A `basic` connector's account name (#1829); `null` for a token connector. Never secret. */
  account?: string | null;
  generation: number;
  tested_generation: number | null;
  tested: { login: string; repos: number; at: number } | null;
  last_test: {
    generation: number;
    ok: boolean;
    code: string | null;
    at: number;
  } | null;
  enabled: { read: boolean };
  /** A messenger's (#1832): who it may message, set only from server-listed candidates. */
  recipients?: ConnectorRecipient[];
  /** The recipients were chosen for THIS bot and origin (a different one needs a re-save). */
  recipients_bound?: boolean;
  /** The bot identity the saved recipients were chosen for. */
  recipients_chosen_for?: string | null;
  /** Whether HQ may propose messages now (the switch, and everything it needs). */
  send?: boolean;
  /** Why sending was last switched off by a change of bot or origin. */
  send_off?: {
    reason: "identity_changed" | "origin_changed";
    was: string;
    now: string;
    at: number;
  } | null;
  /** An email connector's From address (#1836): `""` until set. Absent on every other kind. */
  sender?: string;
  /** A messenger's notify route (#1841): the settings, and whether it is on NOW. */
  notify?: NotifySettings;
  /** Whether notify can be switched on now; when not, `notify_why` says why in words. */
  notify_ok?: boolean;
  notify_why?: string | null;
  created_at: number;
};

export const NOTIFY_CLASSES = [
  "needs you",
  "mission escalation",
  "automation failed",
  "hq on its own",
  "workflow trouble",
  "workflow finished",
] as const;
export type NotifyClass = (typeof NOTIFY_CLASSES)[number];
/** What a route carries before the Commander picks: HQ on its own (#2726) and a workflow's own
 *  notices (#2801) are opt-in. */
export const NOTIFY_CLASSES_DEFAULT: readonly NotifyClass[] = [
  "needs you",
  "mission escalation",
  "automation failed",
];
export const NOTIFY_WINDOWS = [0, 30, 60, 120, 300, 600] as const;

export type NotifyQuiet = { from: string; to: string; tz: string };

/** One source a route is limited to (#2801). A workflow is named by its WORKFLOW id (the id its
 *  automation carries as `made_from.install`), an automation built by hand by its own id. */
export type NotifySource = { kind: "workflow" | "automation"; id: string };
/** A picked source as the server reports it: its guarded `name`, `gone` when it no longer
 *  exists, or `unknown` when the server could not read the names just now. */
export type NotifyOnlyEntry = NotifySource & {
  name?: string;
  gone?: boolean;
  unknown?: boolean;
};
/** The most sources a route can name (`connectors.store.ONLY_MAX`). */
export const NOTIFY_ONLY_MAX = 20;

/** A messenger's notify route (#1841), as the server reports it. */
export type NotifySettings = {
  enabled: boolean;
  destination: string;
  /** What notify was pinned to when it was switched on (`member`: Matrix's other person). */
  identity: { id: string; label: string; member: string } | null;
  classes: NotifyClass[];
  window_s: number;
  quiet: NotifyQuiet | null;
  cap_per_hour: number;
  include_line: boolean;
  /** Who reads the copies (#2627 part 2): `room` is a Matrix room with other members, which the
   *  Commander picked and confirmed. Absent from an older server: read it as `private`. */
  audience?: "private" | "room";
  /** The sources this route is limited to (#2801); `null` (or absent, from an older server) for
   *  a route that carries everything. */
  only?: NotifyOnlyEntry[] | null;
  since: number | null;
  /** Why the route went back to off by itself. */
  off: {
    reason:
      | "connector_changed"
      | "needs_test"
      | "recipients_unbound"
      | "destination_removed";
    at: number;
  } | null;
};

export type NotifyBody = {
  enabled: boolean;
  destination_id: string;
  classes: NotifyClass[];
  window_s: number;
  quiet: NotifyQuiet | null;
  cap_per_hour: number;
  include_line: boolean;
  /** Sent only by a Matrix connector's panel (#2627 part 2). `confirm_members` is the number of
   *  people the page showed for the room; the server switches a room on only if it still holds. */
  audience?: "private" | "room";
  confirm_members?: number | null;
  /** ALWAYS sent (#2801): `null` says everything, a list limits the route. A body without the
   *  key is how the server recognises a page from an older build, and it refuses that on a
   *  limited route, so the key is required here on purpose. */
  only: NotifySource[] | null;
};

/** One copy a route sent, skipped or gave up (#1841): never its text. */
export type ConnectorDelivery = {
  id: string;
  state: string;
  at: number;
  settled_at: number | null;
  code: string;
  members: { label: string; link: string; sent: boolean; resolved: boolean }[];
  /** Present on a copy that went to a room with other members (#2627 part 2). */
  audience?: "room";
};

/** Talk to HQ from this chat (#2739): the switch and the newest messages, never their text. */
export type HqInboundMessage = {
  at: number;
  kind: "text" | "files" | "command" | "other";
  files: number;
  outcome: "answered" | "working" | "not_answered" | "dropped";
  /** Why a message was dropped, in words; "" otherwise. */
  reason: string;
  /** The HQ conversation it went to; "" when it went nowhere. */
  cid: string;
};

export type HqInbound = {
  readable: true;
  enabled: boolean;
  /** On, and the route still holds (same chat, notifications on, same password). */
  holds: boolean;
  /** On but not holding: why, in words. */
  why_not: string | null;
  /** Why it can't be switched on now, in words; null when it can. */
  eligible: string | null;
  since: number | null;
  recent: HqInboundMessage[];
};

/** The server's answer, checked before the page renders it: anything without the switch's
 *  fields and a list of messages is unreadable (the section says so), never a broken page. */
export function parseHqInbound(raw: unknown): HqInbound {
  const r = raw as Partial<HqInbound> | null;
  if (
    typeof r !== "object" ||
    r === null ||
    typeof r.enabled !== "boolean" ||
    typeof r.holds !== "boolean" ||
    !Array.isArray(r.recent) ||
    !r.recent.every((m) => typeof m === "object" && m !== null && typeof m.at === "number")
  )
    throw new Error("unreadable");
  return r as HqInbound;
}

/** One message, in plain words. */
export function inboundWords(m: HqInboundMessage): string {
  const what =
    m.kind === "command"
      ? "A stop"
      : m.kind === "files"
        ? `Files: ${m.files}`
        : "A message";
  switch (m.outcome) {
    case "answered":
      return `${what} · answered`;
    case "working":
      return `${what} · HQ is on it`;
    case "not_answered":
      return `${what} · the answer may not have arrived`;
    default:
      return `${what} · dropped, not answered${m.reason ? ` (${m.reason})` : ""}`;
  }
}

export const NOTIFY_CLASS_LABEL: Record<NotifyClass, string> = {
  "needs you": "Needs you — a session is waiting on you",
  "mission escalation": "Mission escalations",
  "automation failed": "Automation failures",
  "hq on its own": "HQ on its own — what HQ found itself, in its words, and the digest",
  "workflow trouble": "A workflow paused, was stopped or failed",
  "workflow finished": "A workflow finished a run",
};
/** A second line under a kind's label, where the label alone doesn't say what is sent (#2801). */
export const NOTIFY_CLASS_HELP: Partial<Record<NotifyClass, string>> = {
  "workflow trouble":
    "Fixed words and the workflow’s name. A pause or a stop is marked resolved when a later run succeeds; a failure is not.",
  "workflow finished":
    "One line per finished run. The result itself is never sent; the link opens it.",
};
/** A kind as a table row names it ("Where notifications go", #2801). */
export const NOTIFY_CLASS_ROW: Record<NotifyClass, string> = {
  "needs you": "A session needs you",
  "mission escalation": "A mission escalation",
  "automation failed": "An automation failed",
  "hq on its own": "HQ on its own",
  "workflow trouble": "A workflow paused, was stopped or failed",
  "workflow finished": "A workflow finished a run",
};
/** A kind inside a sentence ("Sent: needs you, mission escalation"). */
export const NOTIFY_CLASS_WORD: Record<NotifyClass, string> = {
  "needs you": "needs you",
  "mission escalation": "mission escalation",
  "automation failed": "automation failed",
  "hq on its own": "HQ on its own",
  "workflow trouble": "workflow paused / stopped / failed",
  "workflow finished": "workflow finished",
};

export const NOTIFY_SOURCE_KIND: Record<NotifySource["kind"], string> = {
  workflow: "Workflow",
  automation: "Automation",
};
/** The id shapes the server accepts (`connectors.store._ONLY_ID_RES`): an id of another shape is
 *  never offered, because the save would be refused. */
const SOURCE_ID: Record<NotifySource["kind"], RegExp> = {
  workflow: /^[0-9a-f]{16}$/,
  automation: /^[a-z0-9]{1,64}$/,
};

export const sourceKey = (s: NotifySource): string => `${s.kind}:${s.id}`;

/** What the picker offers, from the automations list the app already serves (#2801).
 *
 *  THE ID RULE, the server's own (`notify_source`, `automations_store.route_sources`): an
 *  automation a workflow's setup made (`made_from.kind == "workflow_gallery"`) is offered as that
 *  WORKFLOW, by `made_from.install`, because that is the source its notifications carry. Any
 *  other automation is offered as itself, by its own id. Each source once, by name. */
export function notifySourceOptions(
  automations: readonly {
    id: string;
    name: string;
    made_from?: { kind: string; install?: string } | null;
  }[],
): (NotifySource & { name: string })[] {
  const seen = new Set<string>();
  const out: (NotifySource & { name: string })[] = [];
  for (const a of automations) {
    const wf = a.made_from?.kind === "workflow_gallery";
    const src: NotifySource = wf
      ? { kind: "workflow", id: a.made_from?.install ?? "" }
      : { kind: "automation", id: a.id };
    if (typeof src.id !== "string" || !SOURCE_ID[src.kind].test(src.id)) continue;
    if (seen.has(sourceKey(src))) continue;
    seen.add(sourceKey(src));
    out.push({ ...src, name: a.name || "" });
  }
  // Workflows first, then automations; each by name.
  return out.sort(
    (a, b) =>
      (a.kind === b.kind ? 0 : a.kind === "workflow" ? -1 : 1) ||
      a.name.localeCompare(b.name),
  );
}

/** A picked source's name as the form shows it: the server's name, "No longer exists" for one
 *  that is gone, or "Name unavailable" when the server could not read it (or its guard left
 *  nothing of it). Never the id alone. */
export function notifySourceName(e: NotifyOnlyEntry): string {
  if (e.gone) return "No longer exists";
  if (e.unknown || !e.name) return "Name unavailable";
  return e.name;
}

/** The body's `only` (#2801): `null` for everything, else exactly `{kind, id}` per entry (a name
 *  is never sent or stored). */
export function notifyOnlyBody(
  limited: boolean,
  picked: readonly NotifySource[],
): NotifySource[] | null {
  return limited ? picked.map((e) => ({ kind: e.kind, id: e.id })) : null;
}

/** One sending connection in "Where notifications go" (#2801): read from `/api/connectors` as
 *  the page already has it, nothing asked again. */
export type NotifyRouteView = {
  id: string;
  /** The connector's label ("Telegram"). */
  connector: string;
  /** Who reads: "only me", or the room's saved label. */
  audience: string;
  sent: NotifyClass[];
  notSent: NotifyClass[];
  /** "Everything", or "Only 3 sources" (and how many of them no longer exist). */
  from: string;
  /** "22:00–07:00", or null for none. */
  quiet: string | null;
};

export function notifyRouteViews(
  instances: readonly ConnectorInstance[],
  manifests: ReadonlyMap<string, ConnectorManifest>,
): NotifyRouteView[] {
  return instances.flatMap((inst) => {
    const n = inst.notify;
    if (!n?.enabled) return [];
    const room = n.audience === "room";
    const label = (inst.recipients ?? []).find((r) => r.id === n.destination)?.label;
    const only = n.only ?? null;
    const gone = (only ?? []).filter((e) => e.gone).length;
    return [
      {
        id: inst.id,
        connector: manifests.get(inst.manifest_id)?.label ?? inst.manifest_id,
        audience: room ? `room · ${label ?? n.destination}` : "only me",
        sent: NOTIFY_CLASSES.filter((c) => n.classes.includes(c)),
        notSent: NOTIFY_CLASSES.filter((c) => !n.classes.includes(c)),
        from: only
          ? `Only chosen sources (${only.length})${
              gone ? ` · no longer existing: ${gone}` : ""
            }`
          : "Everything",
        quiet: n.quiet ? `${n.quiet.from}–${n.quiet.to}` : null,
      },
    ];
  });
}

/** A saved recipient a route may use: a Telegram private chat, a Matrix room (checked for just
 *  two people when switched on), or a typed address. */
export function notifyEligible(adapter: string, kind: string): boolean {
  if (adapter === "telegram-bot") return kind === "private chat";
  if (adapter === "matrix-cs") return kind === "room";
  return adapter === "smtp" && kind === "email";
}

/** Why a route went back to off by itself, in words. */
export function notifyOffLine(off: NotifySettings["off"]): string | null {
  if (!off) return null;
  return {
    connector_changed:
      "Notifications were switched off because this connector changed (its token, address or account). Switch them on again to send here.",
    needs_test:
      "Notifications were switched off because the connector’s last test failed. Test it again, then switch them on.",
    recipients_unbound:
      "Notifications were switched off because the recipients were chosen for another bot or account. Save them again, then switch notifications on.",
    destination_removed:
      "Notifications were switched off because their destination is no longer a saved recipient.",
  }[off.reason];
}

/** One delivery, in plain words: ``[what happened, detail or null]``. */
export function deliveryWords(d: ConnectorDelivery): [string, string | null] {
  const code = d.code ? ` (${d.code.replace(/_/g, " ")})` : "";
  switch (d.state) {
    case "retracted":
      return ["Sent · ✓ resolved", null];
    case "delivered":
    case "delivered_final":
    case "retract_unsupported":
      return ["Sent", null];
    case "retract_failed":
      return ["Sent", "couldn’t mark it resolved yet; trying again"];
    case "retract_gave_up":
      return ["Sent", "couldn’t mark it resolved"];
    case "retract_lost":
      return ["Sent", "can’t be marked resolved: the connector changed"];
    case "retract_window_passed":
      return ["Sent", "no longer marked when handled (after 30 days)"];
    case "retract_evicted":
      return [
        "No longer marked when handled",
        "too many recent notifications were kept",
      ];
    case "skipped_closed":
      return ["Skipped · already handled", null];
    case "skipped_quiet":
      return ["Skipped · quiet hours", null];
    case "skipped_rate":
      return ["Skipped · hourly limit", null];
    case "skipped_class":
      return ["Skipped · that kind is off", null];
    case "skipped_source":
      return ["Skipped · not from a chosen source", null];
    case "expired":
      return ["Not sent", "it couldn’t be checked in time"];
    case "unconfirmed":
      return [
        "Not confirmed",
        "no clear answer came back; it is not sent again",
      ];
    case "failed":
      if (d.code === "source_changed")
        return ["Not sent", "its sources changed while it was leaving; nothing went out"];
      return ["Not sent", `nothing went out${code}`];
    case "held_unknown":
      return ["Waiting", "couldn’t check it yet"];
    case "delivering":
      return ["Sending", null];
    default:
      return [d.state, null];
  }
}

/** A dispatch's route state (#1841), short: "sent · ✓ resolved", "skipped · quiet hours". */
export function routeWords(r: {
  state: string;
  sent: boolean;
  resolved: boolean;
}): string {
  if (r.sent) return r.resolved ? "sent · ✓ resolved" : "sent";
  const skipped: Record<string, string> = {
    skipped_closed: "skipped · already handled",
    skipped_quiet: "skipped · quiet hours",
    skipped_rate: "skipped · hourly limit",
    skipped_class: "skipped · that kind is off",
    skipped_source: "skipped · not from a chosen source",
    expired: "not sent · couldn’t check in time",
    failed: "not sent",
    unconfirmed: "not confirmed",
    held_unknown: "waiting",
    delivering: "sending",
    pending: "waiting",
  };
  return skipped[r.state] ?? r.state.replace(/_/g, " ");
}

export type ConnectorCatalog = {
  catalog: ConnectorManifest[];
  instances: ConnectorInstance[];
  disclosure: string;
};

export type ConnectorTestResult =
  | {
      status: "ok";
      login: string;
      repos: number;
      generation: number;
      /** Written by the adapter, e.g. a GitHub classic token that can also write (#1826). */
      warning?: string;
    }
  | { status: "failed"; code: string; detail: string; generation: number }
  | { status: "stale"; generation: number };

/** What a manifest's read capability names, as the page lists it. */
const READS: Record<string, string> = {
  repos: "repositories",
  issues: "issues",
  pulls: "pull requests",
  ci: "CI status",
  files: "files",
  folders: "folders",
  search: "search by name",
  documents: "text files",
};

export function readsLabel(reads: string[]): string {
  return reads.map((r) => READS[r] ?? r).join(" · ");
}

/** A failed test, said in words. The server's own `detail` wins when the page has it (it names the
 *  host and the HTTP status); this is for the stored `last_test`, which keeps only the code. */
const TEST_CODES: Record<string, string> = {
  rejected:
    "The forge refused the token. Replace it with a current one that has the scopes this connector asks for.",
  unreachable: "That address could not be reached.",
  timeout: "The forge did not answer in time.",
  not_found:
    "That address answered, but not with the API this connector reads.",
  bad_reply:
    "That address answered, but not with the API this connector reads.",
  too_large: "The forge's answer was larger than a connector accepts.",
  refused: "That address is not one a connector may reach.",
};

export function testFailure(
  code: string | null | undefined,
  detail?: string,
): string {
  if (detail) return detail;
  return (code && TEST_CODES[code]) || "The test did not pass.";
}

/** The last test failed AND it was a test of what is stored now. A failure from before an edit
 *  says nothing about the current address or token. */
export function failedNow(inst: ConnectorInstance): boolean {
  return (
    !!inst.last_test &&
    !inst.last_test.ok &&
    inst.last_test.generation === inst.generation
  );
}

export type ConnectorTone = "up" | "idle" | "draft" | "down";

/** The status line under a connector's name, with the `.hud-led` tone that means that state
 *  (`docs/design.md` §3: status colour is load-bearing). Only a connector HQ reads through is
 *  `up`; one still being set up is `draft` (steady, not the blinking `attention`: an unfinished
 *  setup is not something that needs you), a tested one with reading off is `idle`. */
export function statusLine(
  inst: ConnectorInstance,
  category = "versioning",
): { tone: ConnectorTone; text: string } {
  if (inst.status === "unavailable")
    return { tone: "down", text: "No longer in the catalog" };
  if (failedNow(inst)) return { tone: "down", text: "Test failed" };
  switch (inst.status) {
    case "needs_origin":
      return { tone: "draft", text: "Needs its address" };
    case "needs_token":
      return { tone: "draft", text: "Needs a token" };
    case "needs_test":
      return { tone: "draft", text: "Needs a test" };
    default:
      if (category === "messenger")
        return inst.send
          ? { tone: "up", text: "HQ may propose messages" }
          : { tone: "idle", text: "Tested · sending is off" };
      return inst.enabled.read
        ? { tone: "up", text: "HQ reads through it" }
        : { tone: "idle", text: "Tested · reading is off" };
  }
}

export type ConnectorRecipient = { id: string; label: string; kind: string };
export type RecipientCandidate = ConnectorRecipient & {
  allowed: boolean;
  /** Why it can't be allowed (an encrypted Matrix room), or absent. */
  unavailable?: string;
  /** How many people are in it (shown so the Commander sees who would read). */
  members?: number;
};

/** What HQ gets from a connector, in one line, from its manifest's capabilities: the setup
 *  wizard's Connect HQ tile (#1880). */
export function tileLine(m: ConnectorManifest): string {
  // `search` is how HQ finds things, not something it reads: it stays out of the sentence.
  const things = m.capabilities.read
    .filter((r) => r !== "search")
    .map((r) => readsLabel([r]));
  if (things.length) {
    const list =
      things.length === 1
        ? things[0]
        : `${things.slice(0, -1).join(", ")} and ${things[things.length - 1]}`;
    return `HQ reads your ${list}.`;
  }
  if (m.capabilities.read.length) return "HQ looks things up there for you.";
  return "HQ proposes a message; nothing is sent until you tap it.";
}

/** The instance a Connect HQ tile stands for (#1880): the one HQ works through if there is one,
 *  else the first. */
export function tileInstance(
  m: ConnectorManifest,
  instances: ConnectorInstance[],
): ConnectorInstance | undefined {
  const mine = instances.filter((i) => i.manifest_id === m.id);
  return mine.find((i) => statusLine(i, m.category).tone === "up") ?? mine[0];
}

/** Why sending was switched off by a change of bot, account or origin (#1832), in words. */
export function sendOffLine(inst: ConnectorInstance): string | null {
  const off = inst.send_off;
  if (!off) return null;
  return off.reason === "identity_changed"
    ? `Sending was switched off because this connector now signs in as ${off.now}. The recipients below were chosen for ${off.was}; check them and save again.`
    : `Sending was switched off because this connector now points at ${off.now}. Check the recipients and save them again.`;
}
