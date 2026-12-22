import { Globe, Share2 } from "lucide-react";
import { STOCK_BRAND } from "../../app/brand";
import { t } from "../../lib/i18n/runtime";
import { PeerGlyph } from "../federation/PeerBadge";
import type { RowMenuEntry } from "../sidebar/RowMenu";
import type { HeadAction } from "../terminal/HeadActions";

/** Share (#2173): ONE entry with two choices, Public and Peer, built here for every surface that
 *  offers it: the terminal and API pane heads (a chip with a menu, or a labelled group once folded)
 *  and the session ⋯ menu (sidebar row, map chip, map window). One module, so the names, their
 *  order and the reason Public is off cannot drift between a header and a menu. */

/** What is being shared: an API session's conversation, or a terminal session's screen. */
export type ShareSubject = "api" | "terminal";

/** Public links cover API sessions only (#1404), so a terminal lists Public with this reason.
 *  The English text, read once at import (tests compare against it); the menus below read the
 *  active language's at use time. */
export const SHARE_PUBLIC_UNAVAILABLE = t("sessions.share.publicUnavailable");

const peerAria = (subject: ShareSubject) =>
  subject === "terminal" ? t("sessions.share.peerAriaTerminal") : t("sessions.share.peerAria");
/** No brand reaches these plain builders: the stock name, as before (#2551 W1). */
const product = STOCK_BRAND.name;

/** The pane head's `share` action. `onPublic` is never called for a terminal: its Public item is
 *  listed, disabled, with the reason. Each handler gets the element focus returns to. */
export function shareHeadAction({
  subject,
  onPublic,
  onPeer,
  menuFirst,
}: {
  subject: ShareSubject;
  onPublic?: (trigger: HTMLElement | null) => void;
  onPeer: (trigger: HTMLElement | null) => void;
  menuFirst?: boolean;
}): HeadAction {
  const terminal = subject === "terminal";
  const opener = (trigger?: HTMLElement | null) =>
    trigger ?? (document.activeElement as HTMLElement | null);
  return {
    id: "share",
    label: t("sessions.share.label"),
    aria: t("sessions.share.aria"),
    title: t("sessions.share.title", { product }),
    icon: <Share2 size={13} aria-hidden="true" />,
    menuFirst,
    // Never runs: an action with `menu` opens its menu (a chip) or is drawn as a group (folded).
    run: () => {},
    menu: [
      {
        id: "share-public",
        label: t("sessions.share.public"),
        aria: t("sessions.share.publicAria"),
        title: terminal
          ? t("sessions.share.publicUnavailable")
          : t("sessions.share.publicTitle", { product }),
        icon: <Globe size={13} aria-hidden="true" />,
        disabled: terminal || !onPublic,
        hint: terminal ? t("sessions.share.publicUnavailable") : undefined,
        run: (trigger) => {
          if (!terminal) onPublic?.(opener(trigger));
        },
      },
      {
        id: "share-peer",
        label: t("sessions.share.peer"),
        aria: peerAria(subject),
        title: terminal
          ? t("sessions.share.peerTitleTerminal", { product })
          : t("sessions.share.peerTitle", { product }),
        icon: <PeerGlyph size={13} />,
        run: (trigger) => onPeer(opener(trigger)),
      },
    ],
  };
}

/** The session ⋯ menu's Share group: its label, then the same two entries under the same keys.
 *  Empty when `omit` drops both (a window whose pane already offers `share`, #1329). */
export function shareMenuEntries({
  subject,
  onPublic,
  onPeer,
  omit,
}: {
  subject: ShareSubject;
  onPublic: () => void;
  onPeer: () => void;
  omit?: ReadonlySet<string>;
}): RowMenuEntry[] {
  const terminal = subject === "terminal";
  const entries: RowMenuEntry[] = [];
  if (!omit?.has("share-public")) {
    entries.push({
      key: "share-public",
      label: t("sessions.share.public"),
      ariaLabel: t("sessions.share.publicAria"),
      icon: <Globe size={15} />,
      disabled: terminal,
      hint: terminal ? t("sessions.share.publicUnavailable") : undefined,
      onSelect: onPublic,
    });
  }
  if (!omit?.has("share-peer")) {
    entries.push({
      key: "share-peer",
      label: t("sessions.share.peer"),
      ariaLabel: peerAria(subject),
      icon: <PeerGlyph size={15} />,
      onSelect: onPeer,
    });
  }
  return entries.length ? [{ group: t("sessions.share.label") }, ...entries] : [];
}
