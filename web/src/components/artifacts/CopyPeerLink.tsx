/** Copy link for peers (#2709, mockup frames H1–H4): one button with one grantee, a menu of the
 *  grantees with several, a disabled button (or nothing, `hideWhenNone`) with none. Copying writes
 *  the link to the clipboard and reports through `onCopied` in words: the full link, or the path
 *  alone when that instance's browser address is not known here (relay, unknown). Where there is
 *  no clipboard (an insecure origin, a denied permission) the words carry the link itself, so it
 *  can be copied by hand. The menu is `AnchoredMenu` (a bottom sheet on a phone). */
import { Link2 } from "lucide-react";

import { AnchoredMenu } from "../ui/AnchoredMenu";
import menu from "../ui/menu.module.css";
import { copiedLabel, type PeerLink } from "./peerLinkModel";
import styles from "./artifacts.module.css";

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function CopyPeerLink({
  links,
  what,
  subject,
  className,
  testId,
  hideWhenNone = false,
  onCopied,
}: {
  links: PeerLink[];
  what: "repository" | "item";
  /** What is linked, for the accessible names ("Copy link to Load test for peers"). */
  subject: string;
  className?: string;
  testId?: string;
  hideWhenNone?: boolean;
  onCopied: (message: string, link: PeerLink) => void;
}) {
  const copy = async (link: PeerLink) => {
    const ok = await writeClipboard(link.text);
    onCopied(
      ok ? copiedLabel(link, what) : `Copy this ${link.pathOnly ? "path" : "link"} by hand: ${link.text}`,
      link,
    );
  };
  const cls = className ?? styles.rowBtn;

  if (links.length === 0) {
    if (hideWhenNone) return null;
    return (
      <button
        type="button"
        className={cls}
        disabled
        data-testid={testId}
        title="Give a paired instance access first: a link opens only where the repository is shared."
      >
        <Link2 size={14} aria-hidden="true" />
        Copy link for peers
      </button>
    );
  }
  if (links.length === 1) {
    const [link] = links;
    return (
      <button
        type="button"
        className={cls}
        data-testid={testId}
        data-path-only={link.pathOnly || undefined}
        aria-label={`Copy a link to ${subject} for ${link.peerName}`}
        onClick={() => void copy(link)}
      >
        <Link2 size={14} aria-hidden="true" />
        Copy link for {link.peerName}
      </button>
    );
  }
  return (
    <AnchoredMenu
      label={`Copy a link to ${subject} for…`}
      trigger={
        <>
          <Link2 size={14} aria-hidden="true" /> Copy link for peers
        </>
      }
      triggerClassName={cls}
      triggerTestId={testId}
      menuTestId={testId ? `${testId}-menu` : undefined}
      focus="first-item"
      portal
      classes={{ wrap: styles.linkMenuWrap, panel: styles.linkMenuPanel, items: styles.linkMenuItems }}
    >
      {(close) =>
        links.map((link) => (
          <button
            key={link.grantId}
            type="button"
            role="menuitem"
            className={menu.item}
            data-grant={link.grantId}
            onClick={() => {
              close();
              void copy(link);
            }}
          >
            <span className={menu.itemText}>
              <span>{link.peerName}</span>
              <span className={menu.itemHint}>{link.pathOnly ? "path only" : link.text}</span>
            </span>
          </button>
        ))
      }
    </AnchoredMenu>
  );
}
