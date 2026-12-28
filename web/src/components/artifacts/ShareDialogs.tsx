/** Sharing an artifact publicly (#1932 P2, board 3): the deliberate step, and the box that cannot.
 *
 *  - **Share publicly** is the shared ConfirmDialog (focus on Cancel). It says in plain words what a
 *    public link means, and its confirm stays off until "I checked the files" is ticked
 *    (decision 5). The link is minted by the server on confirm; nothing here guesses it.
 *  - **On a Home Free box** (`AUTH_MODE=none` with a Home Free agent, #2190) the box serves no public
 *    routes, so a public link is a COPY hosted on the BattleLab relay at its own address. The dialog
 *    says so plainly: the copy leaves this box.
 *  - **Public links are off** (`AUTH_MODE=none`, no relay): the dialog says why, keeps the private
 *    link one tap away and points at Security settings. It opens either from the config before any
 *    request, or from the server's 409 `public_off` (with the relay's reason when it refused).
 *  - **The link's options** (#2217): a password, an expiry and the BattleLab header, set when the
 *    link is made. The defaults are the link as it always was. A relay copy has none of them yet
 *    (#2219), so on a Home Free box they show disabled with the reason. */
import { useState } from "react";
import { Link } from "react-router-dom";
import { Ban, Copy, ShieldCheck, TriangleAlert } from "lucide-react";

import { serviceOf, useBrand } from "../../app/brand";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  EXPIRY_PRESETS,
  expiryFor,
  formatWhen,
  nowSeconds,
  type ExpiryPreset,
} from "../../lib/shareFormat";
import { settingsPath } from "../../routes/settingsTabs";
import type {
  Artifact,
  ArtifactDetail,
  ArtifactShareOptions,
} from "../../types/artifacts";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import { ArtifactDialog } from "./ArtifactDialog";
import {
  absoluteLink,
  breakAtHyphens,
  filesLabel,
  formatSize,
  isPublicOff,
  kindLabel,
} from "./artifactModel";
import styles from "./artifacts.module.css";

export function SharePubliclyDialog({
  artifact,
  files,
  bytes,
  onCancel,
  onShared,
  onPublicOff,
  returnFocusTo,
  viaRelay = false,
}: {
  artifact: Artifact | ArtifactDetail;
  files: number;
  bytes: number;
  /** A Home Free box (#2190): the public link is a copy hosted on the BattleLab relay. */
  viaRelay?: boolean;
  onCancel: () => void;
  onShared: (updated: Artifact) => void;
  /** The server said public links are off here (409 `public_off`), with its reason. */
  onPublicOff: (reason: string) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const brand = useBrand();
  const product = brand.name;
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [preset, setPreset] = useState<ExpiryPreset>("never");
  const [picked, setPicked] = useState("");
  const [header, setHeader] = useState(true);
  const [now, setNow] = useState(nowSeconds);
  const origin = window.location.origin;
  const expiresAt = viaRelay ? null : expiryFor(preset, now, picked);
  const badDate =
    typeof expiresAt === "number" &&
    (!Number.isFinite(expiresAt) || expiresAt <= nowSeconds());
  const withPassword = !viaRelay && password !== "";
  const confirm = async () => {
    if (badDate) return;
    setBusy(true);
    setError("");
    // A relay copy (#2219) takes no options: the call stays the option-less one it always was.
    const options: ArtifactShareOptions | undefined = viaRelay
      ? undefined
      : {
          ...(withPassword ? { password } : {}),
          expires_at: expiryFor(preset, nowSeconds(), picked),
          header,
        };
    try {
      onShared(await api.shareArtifact(artifact.id, options));
    } catch (e) {
      if (isPublicOff(e)) {
        const rec = (e as { record?: { reason?: string } }).record;
        onPublicOff(rec?.reason ?? "");
        return;
      }
      setError(e instanceof Error ? e.message : keep("artifacts.shareDialog.failed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfirmDialog
      tag={t("artifacts.shareDialog.tag", { kind: kindLabel(artifact.kind, artifact.entry) })}
      title={t("artifacts.shareDialog.title", { title: artifact.title })}
      confirmLabel={busy ? t("artifacts.shareDialog.sharing") : t("artifacts.shareDialog.confirm")}
      confirmDisabled={!checked || badDate}
      busy={busy}
      onCancel={onCancel}
      onConfirm={() => void confirm()}
      returnFocusTo={returnFocusTo}
      fallbackFocusSelector="[data-testid='artifact-share']"
      markers={{
        dialog: { "data-testid": "artifact-share-dialog" },
        confirm: { "data-testid": "artifact-share-confirm" },
      }}
    >
      <div className={styles.warn}>
        <TriangleAlert size={16} aria-hidden="true" />
        <p data-testid="artifact-share-summary">
          <b>
            {withPassword
              ? t("artifacts.shareDialog.anyoneWithPassword")
              : t("artifacts.shareDialog.anyone")}
          </b>{" "}
          {t("artifacts.shareDialog.noSignIn")}{" "}
          {expiresAt == null
            ? t("artifacts.shareDialog.noExpiry")
            : badDate
              ? ""
              : t("artifacts.shareDialog.stops", { when: formatWhen(expiresAt) })}{" "}
          {t("artifacts.shareDialog.searchEngines")}
        </p>
        <ul className={styles.bullets}>
          <li>
            <span className={styles.sq} aria-hidden="true" />
            <span>{t("artifacts.shareDialog.latest")}</span>
          </li>
          {viaRelay ? (
            <li data-testid="artifact-share-relay">
              <span className={styles.sq} aria-hidden="true" />
              <span>
                {rich(t("artifacts.shareDialog.relayCopy", { relay: serviceOf(brand, "relay") }), [(s) => <b>{s}</b>])}
              </span>
            </li>
          ) : (
            <li>
              <span className={styles.sq} aria-hidden="true" />
              <span>{t("artifacts.shareDialog.servedHere", { product })}</span>
            </li>
          )}
          <li>
            <span className={styles.sq} aria-hidden="true" />
            <span>{t("artifacts.shareDialog.sandboxed", { product })}</span>
          </li>
        </ul>
      </div>
      <fieldset
        className={styles.linkOpts}
        disabled={busy || viaRelay}
        aria-describedby={viaRelay ? "artifact-share-relay-why" : undefined}
        data-testid="artifact-share-options"
      >
        <legend className={styles.lbl}>{t("artifacts.shareOptions.legend")}</legend>
        <span className={styles.optLbl} id="artifact-share-pw-label">
          {t("artifacts.shareOptions.password")}
        </span>
        <div className={styles.optRow}>
          <input
            id="artifact-share-pw"
            aria-labelledby="artifact-share-pw-label"
            className={styles.optInput}
            type={showPw ? "text" : "password"}
            autoComplete="new-password"
            placeholder={
              viaRelay
                ? t("artifacts.shareOptions.notAvailable")
                : t("artifacts.shareOptions.optional")
            }
            maxLength={256}
            value={viaRelay ? "" : password}
            onChange={(e) => setPassword(e.target.value)}
            data-testid="artifact-share-password"
          />
          <button
            type="button"
            className={styles.ghost}
            aria-pressed={showPw}
            onClick={() => setShowPw((v) => !v)}
          >
            {showPw ? t("artifacts.shareOptions.hide") : t("artifacts.shareOptions.show")}
          </button>
        </div>
        {!viaRelay && (
          <p className={styles.note}>{t("artifacts.shareOptions.hash", { product })}</p>
        )}
        <span className={styles.optLbl} id="artifact-share-expiry">
          {t("artifacts.shareOptions.expires")}
        </span>
        <div
          className={styles.presets}
          role="group"
          aria-labelledby="artifact-share-expiry"
        >
          {(viaRelay
            ? EXPIRY_PRESETS.filter((p) => p.id === "never")
            : EXPIRY_PRESETS
          ).map((p) => (
            <button
              key={p.id}
              type="button"
              aria-pressed={viaRelay ? true : preset === p.id}
              className={styles.preset}
              onClick={() => {
                setPreset(p.id);
                setNow(nowSeconds());
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
        {!viaRelay && preset === "date" && (
          <input
            className={styles.optInput}
            type="datetime-local"
            aria-label={t("artifacts.shareOptions.endsAt")}
            value={picked}
            onChange={(e) => setPicked(e.target.value)}
          />
        )}
        {!viaRelay && (
          <p className={styles.note} data-testid="artifact-share-expiry-hint">
            {expiresAt == null
              ? t("artifacts.shareOptions.never")
              : badDate
                ? t("artifacts.shareOptions.pickFuture")
                : t("artifacts.shareOptions.ends", { when: formatWhen(expiresAt) })}
          </p>
        )}
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={viaRelay ? true : header}
            onChange={(e) => setHeader(e.target.checked)}
            data-testid="artifact-share-header"
          />
          <span>{t("artifacts.shareOptions.header", { product })}</span>
        </label>
        <p
          className={styles.note}
          id={viaRelay ? "artifact-share-relay-why" : undefined}
        >
          {viaRelay
            ? t("artifacts.shareOptions.relayWhy", { relay: serviceOf(brand, "relay") })
            : t("artifacts.shareOptions.headerOff", { product })}
        </p>
      </fieldset>
      <div className={styles.target}>
        <span className={styles.lbl}>{t("artifacts.shareDialog.publicLink")}</span>
        <span className={styles.mono}>
          {viaRelay
            ? "https://•••••••••••.artifacts.battlelabos.com/"
            : absoluteLink("/artifacts/p/•••••••••••/", origin)}
        </span>
        <span className={styles.note}>{t("artifacts.shareDialog.newLink")}</span>
      </div>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={checked}
          disabled={busy}
          onChange={(e) => setChecked(e.target.checked)}
          data-testid="artifact-share-checked"
        />
        <span>
          {t("artifacts.shareDialog.checked", {
            files: filesLabel(files),
            size: formatSize(bytes),
          })}
        </span>
      </label>
      {error && (
        <p className={styles.error} role="alert">
          {said(t, error)}
        </p>
      )}
    </ConfirmDialog>
  );
}

export function PublicOffDialog({
  artifact,
  reason,
  onClose,
  returnFocusTo,
  standalone = false,
}: {
  artifact: Artifact | ArtifactDetail;
  /** Shown outside the app (the artifact view): the Settings link loads the app's page. */
  standalone?: boolean;
  /** The server's own words, when it sent them (409 `public_off`). */
  reason?: string;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const brand = useBrand();
  const [copied, setCopied] = useState<Said>("");
  const link = absoluteLink(artifact.url, window.location.origin);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(keep("artifacts.status.copiedPrivate"));
    } catch {
      setCopied(keep("artifacts.status.copyFailedSelect"));
    }
  };
  const bold = (s: string) => <b>{s}</b>;
  return (
    <ArtifactDialog
      tag={t("artifacts.shareDialog.confirm")}
      value={t("artifacts.publicOff.unavailable")}
      title={t("artifacts.publicOff.title")}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="artifact-public-off"
      actions={
        <>
          <Link
            to={settingsPath("security")}
            reloadDocument={standalone}
            className={styles.ghost}
            onClick={onClose}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            {t("artifacts.publicOff.security")}
          </Link>
          <button
            type="button"
            className={styles.ghost}
            onClick={() => void copy()}
          >
            <Copy size={14} aria-hidden="true" />
            {t("artifacts.detail.copyPrivate")}
          </button>
          <button type="button" className={styles.ghost} onClick={onClose}>
            {t("app.dialog.common.close")}
          </button>
        </>
      }
    >
      <div className={styles.offBox}>
        <Ban size={14} aria-hidden="true" />
        <p>
          {rich(t("artifacts.publicOff.body", protect({ product: brand.name })), [
            bold,
            (s) => <span className={styles.mono}>{s}</span>,
            bold,
          ])}
        </p>
      </div>
      {reason && <p className={`${styles.note} ${styles.spaced}`}>{reason}</p>}
      <p className={`${styles.note} ${styles.spaced}`}>{t("artifacts.publicOff.keepsWorking")}</p>
      <div className={styles.target}>
        <span className={styles.lbl}>{t("artifacts.publicOff.privateLink")}</span>
        <span className={styles.mono}>{breakAtHyphens(link)}</span>
      </div>
      <p className={styles.status} role="status">
        {said(t, copied)}
      </p>
    </ArtifactDialog>
  );
}
