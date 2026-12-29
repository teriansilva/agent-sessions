import { useEffect } from "react";

/** The page behind an `aria-modal` dialog is inert while it is open — nothing behind it can be
 *  focused or activated, so Tab cannot walk out of the dialog (the ConfirmDialog rule). The
 *  dialog itself is portalled to <body>, outside the app root, so it stays live.
 *
 *  On close the root is released FIRST and focus returns AFTER: a restore attempted while the
 *  root is still inert is refused by the browser and lands on document.body (Hermes on #908,
 *  round 7 — jsdom never enforces inert, so only a real browser showed it). A trigger that
 *  unmounted meanwhile (a KeyBar "…" overflow item goes the moment it is clicked) cannot take
 *  focus either; the composer's stable "More keys" trigger stands in for it, found by its
 *  `data-keybar-more` marker (its label is in the UI language). */
export function useInertBehind(
  returnFocusTo?: HTMLElement | null,
  /** Where focus goes when the trigger is gone (default: the composer's "More keys"). */
  // The marker holds in every language; the English label form is what older callers' stand-ins
  // carry, and only ever matches the same button.
  fallbackSelector: string = 'button[data-keybar-more], button[aria-label="More keys"]',
) {
  useEffect(() => {
    const root = document.getElementById("root");
    const mine = !!root && !root.hasAttribute("inert"); // a nested dialog leaves the outer one's mark
    if (mine) root.setAttribute("inert", "");
    return () => {
      if (mine) root.removeAttribute("inert");
      const el = returnFocusTo?.isConnected
        ? returnFocusTo
        : document.querySelector<HTMLElement>(fallbackSelector);
      el?.focus?.();
    };
  }, [returnFocusTo, fallbackSelector]);
}
