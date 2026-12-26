import type { ReactNode } from "react";
import { Avatar, type AvatarSpec } from "../components/chat/Avatar";
import { ReadBy } from "../components/chat/ReadBy";
import { otherReaders, type Reader, readerRows, turnReceipt } from "../components/chat/receipt";
import { readerWords as viewerWords, receiptWord } from "./receiptWords";
import { Markdown } from "../components/structured/Markdown";
import { whoInitial } from "../lib/who";
import { imageUrl, operatorAvatarUrl, type PublicRequest, type PublicTurn } from "./publicApi";
import styles from "./ShareViewer.module.css";
import { useViewerT } from "../lib/i18n/useViewerT";

type T = (id: string, values?: Record<string, unknown>) => string;

/** The turn components of the read-only conversation (#1404 P4). The public viewer (`ApiView`)
 *  renders its turns with them, and so does the pane of a session another instance shares
 *  (`components/federation/RemotePane`, #2055): one rendering path for a projected turn, so the
 *  text policy is the same wherever untrusted turns are shown. A message, a name and a tool line
 *  are text nodes; a reply goes through `Markdown` (no raw HTML, http(s)/mailto links only with
 *  `noopener noreferrer`, images never loaded). */

/** A turn's state, in the visitor's words: approvals belong to the owner, never to them. */
function stateLabel(t: T, state: string): string | null {
  switch (state) {
    case "running":
      return t("publicPage.turn.working");
    case "queued":
      return t("publicPage.turn.state.queued");
    case "awaiting_approval":
      return t("publicPage.turn.state.awaitingApproval");
    case "interrupted":
      return t("publicPage.turn.state.interrupted");
    case "failed":
      return t("publicPage.turn.state.failed");
    case "uncertain":
      return t("publicPage.turn.state.uncertain");
    default:
      return null;
  }
}

/** The attribution of a turn a paired instance caused (#2057, #2061): the peer badge, the word
 *  PEER where an operator's turn says OPERATOR, and whether the owner changed a suggestion before
 *  approving it ("edited by you" in the owner's own pane, "edited" for everyone else).
 *
 *  THE one place this label is built: the public viewer and the remote pane get it through
 *  `ShareTurn`, and the owner's pane (`StructuredPane`'s message header) renders this component,
 *  so a peer's turn reads the same everywhere and never passes for the operator's. The name is a
 *  text node: whatever a peer is called, it is never markup. Self-contained (glyph and styles
 *  are this module's): the public viewer's bundle reaches nothing of the app. */
export function PeerAttribution({
  author,
  owner = false,
}: {
  author: { name: string; edited?: boolean };
  /** The owner's own pane: an edited suggestion was edited by THEM. */
  owner?: boolean;
}) {
  const t = useViewerT();
  return (
    <span className={styles.peerWho} data-testid="peer-attribution">
      <span className={styles.peerBadge} title={t("publicPage.turn.peerTitle", { name: author.name })}>
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
          focusable="false"
        >
          <rect x="3" y="4" width="7" height="7" />
          <rect x="14" y="13" width="7" height="7" />
          <path d="M10 7.5h4.5V13M14 16.5H9.5V11" />
        </svg>
        <span className={styles.peerName}>{author.name}</span>
      </span>
      <span aria-hidden="true">·</span>
      <span>{t("publicPage.turn.peer")}</span>
      {author.edited && (
        <>
          <span aria-hidden="true">·</span>
          <span data-testid="peer-edited">
            {owner ? t("publicPage.turn.editedByYou") : t("publicPage.turn.edited")}
          </span>
        </>
      )}
    </span>
  );
}

/** The label on a person's block. The operator's is the display name they chose (#1942), else
 *  "Operator" — never their login name, which a visitor never learns. */
function who(
  t: T,
  turn: PublicTurn,
  operatorName: string | null | undefined,
  owner: boolean,
): ReactNode {
  if (turn.author?.via === "peer") return <PeerAttribution author={turn.author} owner={owner} />;
  return turn.author?.via === "public_link"
    ? t("publicPage.turn.viaPublicLink", { name: turn.author.name })
    : operatorName || t("publicPage.turn.operator");
}

/** The disc beside a person's message (#1931). Without an image the operator's shows the first
 *  letter of the display name they chose (#1942), else `O`: a visitor never learns the operator's
 *  login name. */
function whoAvatar(
  turn: PublicTurn,
  operatorAvatar: string | null | undefined,
  operatorName: string | null | undefined,
): AvatarSpec {
  if (turn.author?.via === "peer") return { kind: "peer" };
  if (turn.author?.via === "public_link") return { kind: "who", name: turn.author.name };
  const initial = operatorName ? whoInitial(operatorName) : "O";
  return operatorAvatar
    ? { kind: "image", src: operatorAvatarUrl(operatorAvatar), fallback: initial }
    : { kind: "accent", initial };
}

/** The operator pane's working animation. */
export function Bars() {
  return (
    <span className={styles.bars} aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

function toolCount(t: T, n: number, truncated: boolean): string {
  return truncated
    ? t("publicPage.turn.toolsLatest", { count: n, n })
    : t("publicPage.turn.tools", { count: n, n });
}

/** The states a visitor reads in words; the others are the message's symbol. */
const ENDED_BADLY = new Set(["interrupted", "failed", "uncertain"]);

const NOBODY: readonly Reader[] = [];

/** One projected turn: the person's block (text, attachments, state) and the agent's (steps
 *  folded behind one line, the reply, the working row). */
export function ShareTurn({
  turn,
  operatorAvatar,
  operatorName,
  queueAction,
  images = true,
  owner = false,
  foot,
  people = NOBODY,
  readerWords,
}: {
  turn: PublicTurn;
  /** The operator's avatar version (public viewer only), else none. */
  operatorAvatar?: string | null;
  operatorName?: string | null;
  /** A control beside a queued message's state line (the public viewer's Send now). */
  queueAction?: ReactNode;
  /** `false`: an attachment is never loaded, whatever it carries; it shows as its name. */
  images?: boolean;
  /** The reader owns the session (an edited suggestion was edited by them). */
  owner?: boolean;
  /** In place of the message's symbol: what the sender knows better (the remote pane's own
   *  message that did not reach the agent). */
  foot?: ReactNode;
  /** Who else has read how far (#2866). */
  people?: readonly Reader[];
  readerWords?: Parameters<typeof ReadBy>[0]["words"];
}) {
  const t = useViewerT();
  const label = stateLabel(t, turn.state);
  const receipt = turnReceipt(turn);
  const attachments = turn.attachments ?? [];
  const tools = turn.tools ?? [];
  const own = turn.kind === "agent";
  const moreTools = turn.tools_truncated || (turn.tools_omitted ?? 0) > 0;
  return (
    <section
      className={styles.turn}
      data-turn={turn.turn_id}
      data-seq={!own && (turn.text || attachments.length > 0) ? turn.position : undefined}
    >
      {!own && (turn.text || attachments.length > 0) && (
        <div
          className={styles.block}
          data-message=""
          data-author={turn.author?.via === "peer" ? "peer" : turn.author ? "visitor" : "operator"}
        >
          <Avatar spec={whoAvatar(turn, operatorAvatar, operatorName)} className={styles.avatar} />
          <p className={styles.who}>{who(t, turn, operatorName, owner)}</p>
          {turn.text && <p className={styles.text}>{turn.text}</p>}
          {attachments.length > 0 && (
            <div className={styles.images}>
              {attachments.map((a, i) =>
                images && a.image ? (
                  <img
                    key={i}
                    className={styles.image}
                    src={imageUrl(a.image)}
                    alt={a.name || t("publicPage.turn.attachedImage")}
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span key={i} className={styles.chip}>
                    {a.name || a.mime}
                  </span>
                ),
              )}
            </div>
          )}
          {label && ENDED_BADLY.has(turn.state) && <p className={styles.state}>{label}</p>}
          {foot ?? (
            <ReadBy
              time={queueAction}
              state={receipt}
              label={turn.state === "queued" && label ? label : receiptWord(t, receipt)}
              live
              rows={
                turn.position
                  ? readerRows(turn.position, otherReaders(people, turn.author), [], (r) => r.name ?? (operatorName || t("publicPage.turn.operator")))
                  : []
              }
              words={readerWords ?? viewerWords(t)}
            />
          )}
        </div>
      )}
      {(turn.reply || tools.length > 0 || turn.state === "running" || (own && label)) && (
        <div className={styles.block} data-author="agent">
          <Avatar spec={{ kind: "agent" }} className={styles.avatar} />
          <p className={styles.who}>
            {t("publicPage.turn.agent")}
            {own ? ` · ${t("publicPage.turn.onItsOwn")}` : ""}
            {turn.state === "running" ? ` · ${t("publicPage.turn.working")}` : ""}
            {own && label && turn.state !== "running" ? ` · ${label}` : ""}
          </p>
          {tools.length > 0 && (
            // Folded behind one line, as in the operator's pane: the reply is what a
            // visitor reads; the steps are a tap away.
            <details className={styles.activity} data-testid="share-activity">
              <summary>
                {toolCount(t, tools.length, moreTools)}
                {turn.state === "running" && ` · ${t("publicPage.turn.working")}`}
                {tools.some((tool) => /failed|error/i.test(tool.outcome ?? "")) && (
                  <span className={styles.activityFailed}> · {t("publicPage.turn.failedSteps")}</span>
                )}
              </summary>
              <ul className={styles.tools}>
                {tools.map((tool, i) => (
                  <li key={i} className={styles.tool}>
                    <span className={styles.toolName}>{tool.name}</span>
                    {tool.summary && <span className={styles.toolSummary}> · {tool.summary}</span>}
                  </li>
                ))}
                {moreTools && <li className={styles.tool}>{t("publicPage.turn.moreSteps")}</li>}
              </ul>
            </details>
          )}
          {turn.reply && <Markdown text={turn.reply} />}
          {turn.state === "running" && (
            <div className={styles.wait} role="status" data-testid="share-working">
              <Bars />
              <span className={styles.waitText}>
                {t("publicPage.turn.workingRow")}
                {tools.length > 0 && (
                  <>
                    {" · "}
                    <b>{tools[tools.length - 1].name}</b>
                    {tools[tools.length - 1].summary && ` ${tools[tools.length - 1].summary}`}
                  </>
                )}
              </span>
            </div>
          )}
        </div>
      )}
      {turn.truncated && (
        // The sender cut this turn to fit its byte budget (a session another instance shares).
        <p className={styles.cut} data-testid="turn-truncated">
          {t("publicPage.turn.truncated")}
        </p>
      )}
    </section>
  );
}

/** A pending approval, as someone who cannot answer it sees it. */
export function ShareApproval({ request: q }: { request: Pick<PublicRequest, "summary"> }) {
  const t = useViewerT();
  return (
    <section className={styles.approval} data-testid="share-approval">
      <p className={styles.tag}>{t("publicPage.approval.tag")}</p>
      {q.summary && <p className={styles.text}>{q.summary}</p>}
      <p className={styles.waiting}>{t("publicPage.approval.waiting")}</p>
    </section>
  );
}
