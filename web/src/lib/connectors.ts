/** HQ connectors (#1746): the client view of `/api/connectors`, and the few rules the settings
 *  page needs to say what state a connector is in.
 *
 *  Everything here is a READING of what the server returned. The server decides every state
 *  (`status`, `enabled.read`, whether a test is current); the page never infers one the server did
 *  not report, because a page that thinks a connector is ready when the store does not would offer
 *  a switch the server then refuses.
 *
 *  Its words are the `connectors` catalog's (#2614), read when a helper is called, so they follow
 *  the language. */
import { t } from "./i18n/runtime";
import { keep, said, type Said } from "./i18n/said";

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
  /** Matrix (#3016): whether encrypted rooms work with the bot's session; null when not tried. */
  encryption?: "ready" | "unsigned" | "foreign_keys" | "no_device" | "unreadable" | null;
  /** A mailbox's folders HQ may read (#2869), by the name its server lists them under. Absent on
   *  every other kind. `wake`: new mail there may start HQ. */
  folders?: (MailFolder & { wake: boolean })[];
  /** The calendars and address books HQ reads (#2881), and with `write` also changes. Absent on
   *  every other kind. `may_change`: whether changing is available on this installation. */
  collections?: { path: string; name: string; write: boolean }[];
  may_change?: boolean;
  /** A messenger's notify route (#1841): the settings, and whether it is on NOW. */
  notify?: NotifySettings;
  /** Whether notify can be switched on now; when not, `notify_why` says why in words. */
  notify_ok?: boolean;
  notify_why?: string | null;
  created_at: number;
};

/** One mail folder (#2869): the server's own name for it, and the name people see. */
export type MailFolder = { name: string; label: string };

/** One calendar (`calendars/…`) or address book (`books/…`) of the account (#2881): `write` when the
 *  server lets the account change it, `shared` when others see it, or that can't be told. */
export type Collection = { path: string; name: string; write: boolean; shared: boolean };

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

/** One Matrix room HQ's bot is in, who is in it, and whom HQ answers there (#2991). */
export type HqRoom = {
  id: string;
  label: string;
  /** Why HQ can't answer in it, in words; null when it can. */
  unavailable: string | null;
  enabled: boolean;
  holds: boolean;
  why_not: string | null;
  guardrails: string;
  people: { id: string; name: string; picked: boolean; guardrails: string }[];
  /** People of a very large room who aren't listed. */
  more_people: number;
  recent: (HqInboundMessage & { name: string })[];
};

/** Checked before the page renders it, as `parseHqInbound`. */
export function parseHqRooms(raw: unknown): { rooms: HqRoom[]; next_offset: number | null } {
  const r = raw as { rooms?: Partial<HqRoom>[]; next_offset?: unknown } | null;
  if (
    typeof r !== "object" ||
    r === null ||
    !Array.isArray(r.rooms) ||
    !r.rooms.every(
      (x) =>
        typeof x?.id === "string" &&
        typeof x.enabled === "boolean" &&
        Array.isArray(x.people) &&
        Array.isArray(x.recent),
    )
  )
    throw new Error("unreadable");
  return {
    rooms: r.rooms as HqRoom[],
    next_offset: typeof r.next_offset === "number" ? r.next_offset : null,
  };
}

/** One message, in plain words. */
export function inboundWords(m: HqInboundMessage): string {
  const what =
    m.kind === "command"
      ? t("connectors.inbound.stop")
      : m.kind === "files"
        ? t("connectors.inbound.files", { n: m.files })
        : t("connectors.inbound.message");
  switch (m.outcome) {
    case "answered":
      return t("connectors.inbound.answered", { what });
    case "working":
      return t("connectors.inbound.working", { what });
    case "not_answered":
      return t("connectors.inbound.notAnswered", { what });
    default:
      return m.reason
        ? t("connectors.inbound.droppedWhy", { what, reason: m.reason })
        : t("connectors.inbound.dropped", { what });
  }
}

/* Each label is a getter, so it is read in the active language every time (#2614) and
 * `NOTIFY_CLASS_LABEL[c]` stays a string. */
export const NOTIFY_CLASS_LABEL: Record<NotifyClass, string> = {
  get "needs you"() {
    return t("connectors.classLabel.needsYou");
  },
  get "mission escalation"() {
    return t("connectors.classLabel.missionEscalation");
  },
  get "automation failed"() {
    return t("connectors.classLabel.automationFailed");
  },
  get "hq on its own"() {
    return t("connectors.classLabel.hqOnItsOwn");
  },
  get "workflow trouble"() {
    return t("connectors.classLabel.workflowTrouble");
  },
  get "workflow finished"() {
    return t("connectors.classLabel.workflowFinished");
  },
};
/** A second line under a kind's label, where the label alone doesn't say what is sent (#2801). */
export const NOTIFY_CLASS_HELP: Partial<Record<NotifyClass, string>> = {
  get "workflow trouble"() {
    return t("connectors.classHelp.workflowTrouble");
  },
  get "workflow finished"() {
    return t("connectors.classHelp.workflowFinished");
  },
};
/** A kind as a table row names it ("Where notifications go", #2801). */
export const NOTIFY_CLASS_ROW: Record<NotifyClass, string> = {
  get "needs you"() {
    return t("connectors.classRow.needsYou");
  },
  get "mission escalation"() {
    return t("connectors.classRow.missionEscalation");
  },
  get "automation failed"() {
    return t("connectors.classRow.automationFailed");
  },
  get "hq on its own"() {
    return t("connectors.classRow.hqOnItsOwn");
  },
  get "workflow trouble"() {
    return t("connectors.classRow.workflowTrouble");
  },
  get "workflow finished"() {
    return t("connectors.classRow.workflowFinished");
  },
};
/** A kind inside a sentence ("Sent: needs you, mission escalation"). */
export const NOTIFY_CLASS_WORD: Record<NotifyClass, string> = {
  get "needs you"() {
    return t("connectors.classWord.needsYou");
  },
  get "mission escalation"() {
    return t("connectors.classWord.missionEscalation");
  },
  get "automation failed"() {
    return t("connectors.classWord.automationFailed");
  },
  get "hq on its own"() {
    return t("connectors.classWord.hqOnItsOwn");
  },
  get "workflow trouble"() {
    return t("connectors.classWord.workflowTrouble");
  },
  get "workflow finished"() {
    return t("connectors.classWord.workflowFinished");
  },
};

export const NOTIFY_SOURCE_KIND: Record<NotifySource["kind"], string> = {
  get workflow() {
    return t("connectors.sourceKind.workflow");
  },
  get automation() {
    return t("connectors.sourceKind.automation");
  },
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
  if (e.gone) return t("connectors.sourceName.gone");
  if (e.unknown || !e.name) return t("connectors.sourceName.unknown");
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
        audience: room
          ? t("connectors.route.room", { label: label ?? n.destination })
          : t("connectors.route.onlyMe"),
        sent: NOTIFY_CLASSES.filter((c) => n.classes.includes(c)),
        notSent: NOTIFY_CLASSES.filter((c) => !n.classes.includes(c)),
        from: only
          ? gone
            ? t("connectors.route.onlyGone", { n: only.length, gone })
            : t("connectors.route.only", { n: only.length })
          : t("connectors.route.everything"),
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
  switch (off.reason) {
    case "connector_changed":
      return t("connectors.off.connectorChanged");
    case "needs_test":
      return t("connectors.off.needsTest");
    case "recipients_unbound":
      return t("connectors.off.recipientsUnbound");
    case "destination_removed":
      return t("connectors.off.destinationRemoved");
    default:
      // A reason this build doesn't know reads as no line, as before.
      return null;
  }
}

/** One delivery, in plain words: ``[what happened, detail or null]``. */
export function deliveryWords(d: ConnectorDelivery): [string, string | null] {
  switch (d.state) {
    case "retracted":
      return [t("connectors.delivery.resolved"), null];
    case "delivered":
    case "delivered_final":
    case "retract_unsupported":
      return [t("connectors.delivery.sent"), null];
    case "retract_failed":
      return [t("connectors.delivery.sent"), t("connectors.delivery.retryMark")];
    case "retract_gave_up":
      return [t("connectors.delivery.sent"), t("connectors.delivery.markGaveUp")];
    case "retract_lost":
      return [t("connectors.delivery.sent"), t("connectors.delivery.markLost")];
    case "retract_window_passed":
      return [t("connectors.delivery.sent"), t("connectors.delivery.markWindow")];
    case "retract_evicted":
      return [t("connectors.delivery.unmarked"), t("connectors.delivery.evicted")];
    case "skipped_closed":
      return [t("connectors.delivery.skippedClosed"), null];
    case "skipped_quiet":
      return [t("connectors.delivery.skippedQuiet"), null];
    case "skipped_rate":
      return [t("connectors.delivery.skippedRate"), null];
    case "skipped_class":
      return [t("connectors.delivery.skippedClass"), null];
    case "skipped_source":
      return [t("connectors.delivery.skippedSource"), null];
    case "expired":
      return [t("connectors.delivery.notSent"), t("connectors.delivery.expired")];
    case "unconfirmed":
      return [t("connectors.delivery.unconfirmed"), t("connectors.delivery.unconfirmedWhy")];
    case "failed":
      if (d.code === "source_changed") return [t("connectors.delivery.notSent"), t("connectors.delivery.sourceChanged")];
      return [
        t("connectors.delivery.notSent"),
        d.code
          ? t("connectors.delivery.nothingOutCode", { code: d.code.replace(/_/g, " ") })
          : t("connectors.delivery.nothingOut"),
      ];
    case "held_unknown":
      return [t("connectors.delivery.waiting"), t("connectors.delivery.unchecked")];
    case "delivering":
      return [t("connectors.delivery.sending"), null];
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
  if (r.sent) return r.resolved ? t("connectors.routeState.resolved") : t("connectors.routeState.sent");
  switch (r.state) {
    case "skipped_closed":
      return t("connectors.routeState.skippedClosed");
    case "skipped_quiet":
      return t("connectors.routeState.skippedQuiet");
    case "skipped_rate":
      return t("connectors.routeState.skippedRate");
    case "skipped_class":
      return t("connectors.routeState.skippedClass");
    case "skipped_source":
      return t("connectors.routeState.skippedSource");
    case "expired":
      return t("connectors.routeState.expired");
    case "failed":
      return t("connectors.routeState.failed");
    case "unconfirmed":
      return t("connectors.routeState.unconfirmed");
    case "held_unknown":
    case "pending":
      return t("connectors.routeState.waiting");
    case "delivering":
      return t("connectors.routeState.sending");
    default:
      return r.state.replace(/_/g, " ");
  }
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
function readLabel(r: string): string {
  switch (r) {
    case "repos":
      return t("connectors.reads.repos");
    case "issues":
      return t("connectors.reads.issues");
    case "pulls":
      return t("connectors.reads.pulls");
    case "ci":
      return t("connectors.reads.ci");
    case "files":
      return t("connectors.reads.files");
    case "folders":
      return t("connectors.reads.folders");
    case "search":
      return t("connectors.reads.search");
    case "documents":
      return t("connectors.reads.documents");
    case "mail_folders":
      return t("connectors.reads.mailFolders");
    case "messages":
      return t("connectors.reads.messages");
    case "attachments":
      return t("connectors.reads.attachments");
    default:
      return r;
  }
}

export function readsLabel(reads: string[]): string {
  return reads.map(readLabel).join(" · ");
}

/** A failed test, said in words. The server's own `detail` wins when the page has it (it names the
 *  host and the HTTP status); this is for the stored `last_test`, which keeps only the code. */
/** {@link testFailure} as a message to keep in state: the server's `detail` as it came, else the
 *  catalog's words for the code, read when shown. */
export function testFailureSaid(code: string | null | undefined, detail?: string): Said {
  if (detail) return detail;
  switch (code) {
    case "rejected":
      return keep("connectors.testCode.rejected");
    case "unreachable":
      return keep("connectors.testCode.unreachable");
    case "timeout":
      return keep("connectors.testCode.timeout");
    case "not_found":
    case "bad_reply":
      return keep("connectors.testCode.wrongApi");
    case "too_large":
      return keep("connectors.testCode.tooLarge");
    case "refused":
      return keep("connectors.testCode.refused");
    default:
      return keep("connectors.testCode.other");
  }
}

export function testFailure(
  code: string | null | undefined,
  detail?: string,
): string {
  return said(t, testFailureSaid(code, detail));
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
    return { tone: "down", text: t("connectors.status.unavailable") };
  if (failedNow(inst)) return { tone: "down", text: t("connectors.status.testFailed") };
  switch (inst.status) {
    case "needs_origin":
      return { tone: "draft", text: t("connectors.status.needsOrigin") };
    case "needs_token":
      return { tone: "draft", text: t("connectors.status.needsToken") };
    case "needs_test":
      return { tone: "draft", text: t("connectors.status.needsTest") };
    default:
      if (category === "messenger")
        return inst.send
          ? { tone: "up", text: t("connectors.status.mayPropose") }
          : { tone: "idle", text: t("connectors.status.sendingOff") };
      return inst.enabled.read
        ? { tone: "up", text: t("connectors.status.reading") }
        : { tone: "idle", text: t("connectors.status.readingOff") };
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

/** A room the bot is invited to and hasn't answered. */
export type RoomInvite = {
  id: string;
  /** Empty when the invitation names none. */
  name: string;
  inviter: string;
  /** True, or null when the invitation doesn't say. */
  encrypted: true | null;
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
        : t("connectors.tile.list", {
            first: things.slice(0, -1).join(", "),
            last: things[things.length - 1],
          });
    return t("connectors.tile.reads", { list });
  }
  if (m.capabilities.read.length) return t("connectors.tile.lookup");
  return t("connectors.tile.propose");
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
    ? t("connectors.sendOff.identity", { now: off.now, was: off.was })
    : t("connectors.sendOff.origin", { now: off.now });
}
