/** The artifact preview on a relay-only (Home Free) box (#2508).
 *
 *  Through the relay only the app's own `/api` requests reach the box: a frame's `src` would be
 *  asked of the connect page's host instead, which answers with its own page. So the box folds the
 *  artifact into ONE self-contained document (`GET /api/artifacts/<ref>/inline`) and it is shown as
 *  `srcdoc` in the SAME sandbox as the hosted preview: no `allow-same-origin`, so the artifact is an
 *  opaque origin that cannot reach this page, its storage or the tunnel.
 *
 *  A change of artifact, revision or file aborts the fetch in flight and clears the frame first, so
 *  a slow answer can never show the previous artifact; a refusal shows its reason, never old
 *  content. */
import { useEffect, useState } from "react";

import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { Loader } from "../hud/Loader";
import { PREVIEW_SANDBOX } from "./artifactModel";
import styles from "./artifacts.module.css";

type State =
  | { kind: "loading" }
  | { kind: "ready"; doc: string }
  | { kind: "failed"; status: number; text: Said };

/** What a fetch settled to, tagged with the ref it was for: an answer for another ref is never
 *  shown, so a change of ref reads as loading at once, before any effect runs. */
type Settled = { ref: string; state: State };

export function TunneledPreview({
  id,
  revision,
  title,
}: {
  id: string;
  revision: number | null;
  title: string;
}) {
  const t = useT();
  const ref = revision ? `${id}@${revision}` : id;
  const [settled, setSettled] = useState<Settled | null>(null);
  const state: State =
    settled?.ref === ref ? settled.state : { kind: "loading" };

  useEffect(() => {
    const ctl = new AbortController();
    api.artifactInline(ref, "", ctl.signal).then(
      (doc) => {
        if (!ctl.signal.aborted)
          setSettled({ ref, state: { kind: "ready", doc } });
      },
      (e: unknown) => {
        if (ctl.signal.aborted) return;
        const status = e instanceof ApiError ? e.status : 0;
        const text: Said =
          status === 413
            ? (e as ApiError).message
            : status === 404
              ? keep("artifacts.preview.noFile")
              : keep("artifacts.preview.relayFailed");
        setSettled({ ref, state: { kind: "failed", status, text } });
      },
    );
    return () => ctl.abort();
  }, [ref]);

  if (state.kind === "ready")
    return (
      <iframe
        className={styles.frame}
        srcDoc={state.doc}
        title={t("artifacts.preview.title", { title })}
        sandbox={PREVIEW_SANDBOX}
        referrerPolicy="no-referrer"
        data-testid="artifact-preview"
        data-preview="relay"
      />
    );
  return (
    <div
      className={`${styles.frame} ${styles.frameState}`}
      data-testid="artifact-preview-state"
      data-state={state.kind}
      role={state.kind === "failed" ? "alert" : undefined}
    >
      {state.kind === "loading" ? (
        <Loader kind="acquire" label={t("artifacts.preview.bringing")} />
      ) : (
        <p className={styles.frameNote}>{said(t, state.text)}</p>
      )}
    </div>
  );
}
