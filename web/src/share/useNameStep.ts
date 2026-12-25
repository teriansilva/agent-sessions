import { useCallback, useEffect, useRef, useState } from "react";
import { PublicError, publicApi, type VisitorShare } from "./publicApi";
import { keep, type Said } from "../lib/i18n/said";

/** The name step's state (#2759), shared by the session composer and the room's. The dialog and the
 *  guest bar are `NameDialog.tsx`; the contract (focus after every save, a stale save after Cancel,
 *  no request on open or cancel) is described there. */

/** The composer's side of the name step. `refused` is the viewer's link-ended check (it owns that
 *  screen); `onRecheck` re-reads the view when another tab replaced this tab's CSRF token. */
export function useNameStep({
  csrf,
  share,
  onShare,
  refused,
  onRecheck,
}: {
  csrf: string;
  share: VisitorShare;
  onShare: (share: VisitorShare) => void;
  refused: (e: unknown) => boolean;
  onRecheck: () => Promise<void>;
}) {
  const [open, setOpen] = useState<"join" | "rename" | null>(null);
  const [name, setName] = useState(share.name ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  /** Bumped once per successful save that was still wanted: the composer focuses its box. */
  const [focusTick, setFocusTick] = useState(0);
  /** The save in flight's generation: closing the dialog moves it on, so a late answer is stale. */
  const gen = useRef(0);
  /** Where focus goes back to on Cancel / Escape. */
  const opener = useRef<HTMLElement | null>(null);
  const [restore, setRestore] = useState(0);

  const openDialog = useCallback(
    (kind: "join" | "rename") => {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (kind === "rename") setName(share.name ?? "");
      setError(null);
      setSaving(false);
      setOpen(kind);
    },
    [share.name],
  );

  const cancel = useCallback(() => {
    gen.current += 1;
    setOpen(null);
    setSaving(false);
    setError(null);
    setRestore((n) => n + 1);
  }, []);

  // After the dialog has left the DOM: back to its opener, if that is still on the page.
  useEffect(() => {
    if (!restore) return;
    const el = opener.current;
    if (el && el.isConnected) el.focus();
  }, [restore]);

  const save = async () => {
    const n = name.trim();
    if (!n || saving) return;
    const mine = ++gen.current;
    setSaving(true);
    setError(null);
    try {
      const r = await publicApi.setName(csrf, n);
      onShare(r.share);
      if (mine !== gen.current) return;
      setOpen(null);
      setFocusTick((t) => t + 1);
    } catch (e) {
      if (mine !== gen.current) return;
      if (refused(e)) return;
      if (e instanceof PublicError && e.status === 403 && e.message === "bad csrf") {
        void onRecheck();
        setError(keep("shareViewer.name.reopened"));
        return;
      }
      setError(e instanceof PublicError && e.status > 0 ? e.message : keep("shareViewer.name.saveFailed"));
    } finally {
      if (mine === gen.current) setSaving(false);
    }
  };

  return { open, name, setName, saving, error, focusTick, openDialog, cancel, save };
}
