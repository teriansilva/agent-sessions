/** Share in the header of the operator's own artifact view (`/artifacts/o/<view token>/`).
 *
 *  - **Only for a signed-in browser.** The view token in the address opens the page for whoever
 *    holds it; sharing needs the session. So the button appears only once `/api/config` answered
 *    this browser and the artifact was read; signed out, the page is exactly what it was.
 *  - **The app's own dialogs.** Share publicly, "public links are off" and the revoke confirm are
 *    the artifact page's (`ShareDialogs.tsx`, `PublicLinkPanel.tsx`): the same options, the same
 *    "I checked the files" step, the same server route.
 *  - A repository item, and a copy from a peer's repository, can't be shared publicly: no button. */
import { useCallback, useEffect, useState } from "react";
import { Globe } from "lucide-react";

import { BrandCtx, parseBrand, useBrand } from "../app/brand";
import { ArtifactDialog } from "../components/artifacts/ArtifactDialog";
import { publicLinksOff, sharesViaRelay } from "../components/artifacts/artifactModel";
import styles from "../components/artifacts/artifacts.module.css";
import { PublicLinkPanel } from "../components/artifacts/PublicLinkPanel";
import { PublicOffDialog, SharePubliclyDialog } from "../components/artifacts/ShareDialogs";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { api, setCsrfToken, setLoginReturn } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { hostedArtifactPath } from "../lib/routes";
import type { AppConfig } from "../types/api";
import type { Artifact, ArtifactDetail } from "../types/artifacts";
import { artifactIdFromBack } from "./artifactId";

type Dialog = "share" | "link" | "revoke" | { off: string };

export function OwnShare({ back }: { back?: string }) {
  const id = artifactIdFromBack(back);
  const pageBrand = useBrand();
  const [ready, setReady] = useState<{ config: AppConfig; artifact: ArtifactDetail } | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    // Signing in again returns to the stable link: this page's address holds a view token.
    setLoginReturn(hostedArtifactPath(id));
    void (async () => {
      const config = await api.configIfSignedIn();
      if (!config || config.must_change_password || !live) return;
      setCsrfToken(config.csrf);
      const artifact = await api.artifact(id);
      if (live) setReady({ config, artifact });
    })().catch(() => {}); // the artifact is still there to read; only Share is missing
    return () => {
      live = false;
      setLoginReturn(null);
    };
  }, [id]);
  if (!ready || ready.artifact.provenance) return null;
  return (
    // The page's own meta carries the brand's identity only; the config's also says whose relay.
    <BrandCtx.Provider value={parseBrand(ready.config.brand) ?? pageBrand}>
      <ShareControl config={ready.config} initial={ready.artifact} />
    </BrandCtx.Provider>
  );
}

function ShareControl({ config, initial }: { config: AppConfig; initial: ArtifactDetail }) {
  const t = useT();
  const [a, setA] = useState(initial);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [status, setStatus] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  /** Share itself: where focus returns when a dialog closes. */
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const isPublic = a.visibility === "public" && !!a.public_url;
  const latest = a.revisions[0];

  const merge = (next: Artifact) =>
    setA((cur) => ({ ...cur, ...next, files: cur.files, revisions: cur.revisions }));
  const close = useCallback(() => setDialog(null), []);

  const open = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("");
    // Read again first: a tab left open may predate a share, a revoke or a new revision.
    const now = await api.artifact(a.id).catch(() => a);
    setBusy(false);
    setA(now);
    if (now.relay_uncertain || (now.visibility === "public" && now.public_url)) setDialog("link");
    else if (publicLinksOff(config.auth_mode, config.artifact_relay)) setDialog({ off: "" });
    else setDialog("share");
  };
  const copy = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      setStatus(keep("artifacts.status.copiedPublic"));
    } catch {
      setStatus(keep("artifacts.status.copyFailedSelect"));
    }
  };
  const revoke = async () => {
    setBusy(true);
    try {
      merge(await api.revokeArtifact(a.id));
      setDialog(null);
    } catch (e) {
      setStatus(e instanceof Error ? e.message : keep("artifacts.failed"));
      setDialog("link");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        ref={setButton}
        type="button"
        className={styles.ghost}
        aria-haspopup="dialog"
        onClick={() => void open()}
        data-testid="artifact-share"
        data-public={isPublic}
      >
        <Globe size={14} aria-hidden="true" />
        {isPublic ? t("artifacts.view.shared") : t("artifacts.view.share")}
      </button>
      {dialog === "share" && (
        <SharePubliclyDialog
          artifact={a}
          viaRelay={sharesViaRelay(config.auth_mode, config.artifact_relay)}
          files={latest?.files ?? a.files?.length ?? 0}
          bytes={latest?.bytes ?? 0}
          returnFocusTo={button}
          onCancel={close}
          onShared={(next) => {
            merge(next);
            setStatus(keep("artifacts.status.shared"));
            setDialog("link");
          }}
          onPublicOff={(reason) => setDialog({ off: reason })}
        />
      )}
      {dialog === "link" && (
        <ArtifactDialog
          tag={t("artifacts.view.tag")}
          title={
            isPublic ? t("artifacts.view.title", { title: a.title }) : t("artifacts.sharing.unconfirmed")
          }
          onClose={close}
          returnFocusTo={button}
          testId="artifact-link-dialog"
          actions={
            <>
              {/* An upload the relay didn't confirm: sharing again settles it. */}
              {!isPublic && (
                <button type="button" className={styles.ghost} onClick={() => setDialog("share")}>
                  <Globe size={14} aria-hidden="true" />
                  {t("artifacts.detail.share")}
                </button>
              )}
              <button type="button" className={styles.ghost} onClick={close}>
                {t("app.dialog.common.close")}
              </button>
            </>
          }
        >
          <div className={styles.section}>
            <PublicLinkPanel
              artifact={a}
              onCopy={(link) => void copy(link)}
              onRevoke={() => setDialog("revoke")}
            />
          </div>
          <p className={`${styles.status} ${styles.spaced}`} role="status">
            {said(t, status)}
          </p>
        </ArtifactDialog>
      )}
      {dialog === "revoke" && (
        <ConfirmDialog
          tag={t("artifacts.menu.revoke")}
          title={t("artifacts.confirm.revokeTitle", { title: a.title })}
          confirmLabel={t("artifacts.confirm.revoke")}
          busy={busy}
          onCancel={() => setDialog("link")}
          onConfirm={() => void revoke()}
          returnFocusTo={button}
          markers={{ confirm: { "data-testid": "artifact-revoke-confirm" } }}
        >
          <p className={styles.note}>{t("artifacts.confirm.revokeBody")}</p>
        </ConfirmDialog>
      )}
      {typeof dialog === "object" && dialog && (
        <PublicOffDialog
          artifact={a}
          reason={dialog.off}
          standalone
          returnFocusTo={button}
          onClose={close}
        />
      )}
    </>
  );
}
