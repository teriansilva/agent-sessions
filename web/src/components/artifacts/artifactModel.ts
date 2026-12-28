/** Artifacts (#1932 P2): the pure decisions the Library page, the detail, the session tab and the
 *  activation dialogs share, so they say the same thing everywhere and a unit test can hold them.
 *  Nothing here reads the DOM or the network. */
import type { EngineInfo } from "../../types/api";
import type { ArtifactMode, ArtifactKind } from "../../types/artifacts";
import { STOCK_BRAND } from "../../app/brand";
import { formatNumber, siteLocale } from "../../lib/i18n/format";
import { t as tr } from "../../lib/i18n/runtime";

/** The preview frame's sandbox (#1932): scripts, forms, popups and downloads, NEVER
 *  `allow-same-origin` — agent-written HTML must stay an opaque origin that cannot read BattleLab's
 *  cookies or any same-origin `/api` answer. The server sends the same sandbox as a CSP header. */
export const PREVIEW_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads";

/** The kind tag: SITE for a site, else the entry file's extension (PNG, PDF, MD…), else FILE. */
export function kindLabel(kind: ArtifactKind, entry?: string | null): string {
  if (kind === "site") return tr("artifactPanel.kind.site");
  const name = (entry ?? "").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  return /^[a-z0-9]{1,6}$/i.test(ext) ? ext.toUpperCase() : tr("artifactPanel.kind.file");
}

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"]);
/** Whether a FILE artifact's entry is an image the session tab may show as a thumbnail. */
export function isImageEntry(
  kind: ArtifactKind,
  entry?: string | null,
): boolean {
  if (kind !== "file" || !entry) return false;
  const ext = entry.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXT.has(ext);
}

/** The archive suffixes the server serves only as a download (`artifact_store.ARCHIVE_SUFFIXES`,
 *  #2956). A preview frame would start a download each time the page opens, so the detail shows a
 *  download row for one instead. */
const ARCHIVE_SUFFIXES = [
  ".zip", ".tar", ".tgz", ".gz", ".bz2", ".xz", ".zst", ".7z", ".rar", ".jar", ".war",
];
/** Whether a FILE artifact's entry is an archive (always a download, never previewed). */
export function isArchiveEntry(kind: ArtifactKind, entry?: string | null): boolean {
  if (kind !== "file" || !entry) return false;
  const name = entry.toLowerCase();
  return ARCHIVE_SUFFIXES.some((s) => name.endsWith(s));
}

/** Bytes as the boards write them: `14 KB`, `2.4 MB`, `5 GB`, one decimal under 10. Binary steps,
 *  like the server's caps (200 MB is 200 × 2^20 bytes), so a cap reads as the round number it is. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)} ${units[i]}`;
}

export const filesLabel = (n: number) =>
  tr("artifactPanel.files", { count: n, n: formatNumber(n, undefined, siteLocale("US")) });

/** A revision's label, lower-case everywhere (Hermes on the P0 boards). */
export const revLabel = (n: number) => `r${n}`;

/** The three activation modes as the control words them (board 4, revision 3). */
export const MODES: readonly {
  value: ArtifactMode;
  readonly label: string;
  readonly text: string;
}[] = [
  {
    value: "off",
    get label() {
      return tr("artifactMode.off.label");
    },
    get text() {
      return tr("artifactMode.off.text");
    },
  },
  {
    value: "private",
    get label() {
      return tr("artifactMode.private.label");
    },
    get text() {
      return tr("artifactMode.private.text");
    },
  },
  {
    value: "public",
    get label() {
      return tr("artifactMode.public.label");
    },
    get text() {
      return tr("artifactMode.public.text");
    },
  },
];

export const modeLabel = (m: ArtifactMode) =>
  MODES.find((x) => x.value === m)?.label ?? m;

/** Whether an agent has a BattleLab tool channel: its manifest declares `tools.mcp`. `undefined`
 *  when the roster does not know the engine (or is not loaded): then nothing is claimed either
 *  way, and the control stays usable — the server's broker is the boundary. */
export function hasToolChannel(
  info: EngineInfo | undefined,
): boolean | undefined {
  if (!info) return undefined;
  if (info.tools === undefined) return undefined; // an older server: the fact is not exposed
  return typeof info.tools.mcp === "string" && info.tools.mcp.length > 0;
}

export type RestartChange = "on" | "mode" | "off";

/** What a running agent's restart changes, from its effective mode before and after an edit. Off →
 *  on: it has no tool yet. Private ↔ Public: it has the tool, the new mode applies at restart. On →
 *  off: it keeps the tool until it restarts. `null`: nothing changes for it. */
export function restartChange(
  before: ArtifactMode,
  after: ArtifactMode,
): RestartChange | null {
  if (before === after) return null;
  if (before === "off") return "on";
  if (after === "off") return "off";
  return "mode";
}

/** The restart notice's second line, naming the agent (`claude`, `codex`…). */
export function restartLine(change: RestartChange, who: string): string {
  if (change === "on") return tr("artifactPanel.restart.on", { who });
  if (change === "mode") return tr("artifactPanel.restart.mode", { who });
  return tr("artifactPanel.restart.off", { who });
}

/** Where a session's effective mode comes from, in words, for the line under the control.
 *  `product`: the product's name as the page shows it (`useBrand().name`). */
export function sourceWords(source: string, product: string = STOCK_BRAND.name): string {
  switch (source) {
    case "session":
      return tr("artifactPanel.source.session");
    case "mission":
      return tr("artifactPanel.source.mission");
    case "project":
      return tr("artifactPanel.source.project");
    case "global":
      return tr("artifactPanel.source.global");
    case "unreadable":
      return tr("artifactPanel.source.unreadable", { product });
    default:
      return tr("artifactPanel.source.default");
  }
}

/** Is an error the server's "public links are off on this box" (409 `public_off`)? */
export function isPublicOff(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const rec = (e as { record?: unknown; status?: number }).record;
  return (
    (e as { status?: number }).status === 409 &&
    !!rec &&
    typeof rec === "object" &&
    (rec as { detail?: unknown }).detail === "public_off"
  );
}

/** Public links exist only with a login, or, without one, as a copy hosted on the BattleLab relay
 *  (a Home Free box, #2190). `auth_mode` undefined (config not read yet) claims nothing. */
export function publicLinksOff(
  authMode: string | undefined,
  relay?: boolean,
): boolean {
  return authMode === "none" && !relay;
}

/** Whether a public link here is a copy hosted on the BattleLab relay (#2190). */
export function sharesViaRelay(
  authMode: string | undefined,
  relay?: boolean,
): boolean {
  return authMode === "none" && relay === true;
}

/** An absolute link to show and copy: the server's own (absolute when it knows its origin), else
 *  this page's origin plus the path. */
export function absoluteLink(url: string, origin: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  return `${origin.replace(/\/$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
}

/** The id's hyphens become break opportunities, so a phone wraps the link only there. */
export function breakAtHyphens(url: string): string {
  return url.replace(/-/g, "-​");
}

/** "12 min ago" — the boards' short form of the app's relative time. */
export function ago(epoch: number, now = Date.now() / 1000): string {
  const s = Math.max(0, Math.floor(now - epoch));
  if (s < 60) return tr("artifactPanel.ago.now");
  if (s < 3600) return tr("artifactPanel.ago.min", { n: Math.floor(s / 60) });
  if (s < 86400) return tr("artifactPanel.ago.h", { n: Math.floor(s / 3600) });
  const d = Math.floor(s / 86400);
  if (d < 2) return tr("artifactPanel.ago.yesterday");
  return tr("artifactPanel.ago.days", { count: d, n: d });
}
