/** Settings › General › Profile (#1931): the operator's avatar.
 *
 *  It shows beside the operator's messages in API sessions and to everyone who opens one of their
 *  API share links, so the hint says so. The image is cropped and scaled here (`squareAvatar`);
 *  the server accepts only PNG/JPEG/WebP bytes under its cap and is the authority on what it
 *  stored — the preview always comes from `/api/config.avatar` (fetched through the tunnel-aware seam, so it
 *  works over the Home Free relay), never from the chosen file. */
import { useRef, useState } from "react";

import { useConfig, useConfigReload } from "../app/config";
import { Avatar } from "../components/chat/Avatar";
import { operatorAvatarSpec } from "../components/chat/avatarSpec";
import { ApiError, api } from "../lib/api";
import { AVATAR_ACCEPT, AvatarImageError, squareAvatar } from "../lib/avatarImage";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { useOperatorAvatarSrc } from "../lib/operatorAvatar";
import styles from "./Settings.module.css";

export function ProfileSettings() {
  const t = useT();
  const config = useConfig();
  const reload = useConfigReload();
  const input = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState<"upload" | "remove" | null>(null);
  const [err, setErr] = useState<Said | null>(null);
  const version = config?.avatar ?? null;
  const src = useOperatorAvatarSrc(version);
  // The display name (#1942): edited locally, saved explicitly. A config read after a save (or
  // from another tab) resets the field to what the server holds, unless the operator is mid-edit.
  const savedName = config?.operator_name ?? "";
  const [name, setName] = useState(savedName);
  const [nameDirty, setNameDirty] = useState(false);
  const [seenName, setSeenName] = useState(savedName);
  if (savedName !== seenName) {
    setSeenName(savedName);
    if (!nameDirty) setName(savedName);
  }
  const [nameBusy, setNameBusy] = useState(false);
  const [nameErr, setNameErr] = useState<Said | null>(null);
  const [nameSaved, setNameSaved] = useState(false);

  const saveName = async () => {
    setNameBusy(true);
    setNameErr(null);
    setNameSaved(false);
    try {
      const r = await api.setOperatorName(name.trim());
      setName(r.operator_name ?? "");
      setNameDirty(false);
      setNameSaved(true);
    } catch (e) {
      setNameErr(e instanceof ApiError ? e.message : keep("settings.profile.failed"));
    } finally {
      await reload();
      setNameBusy(false);
    }
  };

  const run = async (kind: "upload" | "remove", fn: () => Promise<unknown>) => {
    setBusy(kind);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(
        e instanceof AvatarImageError
          ? e.said
          : e instanceof ApiError
            ? e.message
            : keep("settings.profile.failed"),
      );
    } finally {
      await reload();
      setBusy(null);
    }
  };

  const chosen = (file: File | undefined) => {
    if (!file) return;
    void run("upload", async () => api.uploadAvatar(await squareAvatar(file)));
  };

  return (
    <section className={styles.section} aria-labelledby="profile-avatar-h" data-testid="profile-settings">
      <h2 id="profile-avatar-h">{t("settings.profile.avatar")}</h2>
      <div className={styles.avatarRow}>
        <Avatar
          spec={operatorAvatarSpec(src, savedName || config?.username)}
          className={styles.avatarPreview}
        />
        <div className={styles.avatarActions}>
          <input
            ref={input}
            type="file"
            accept={AVATAR_ACCEPT}
            hidden
            data-testid="profile-avatar-input"
            onChange={(e) => {
              chosen(e.currentTarget.files?.[0]);
              e.currentTarget.value = ""; // choosing the same file again still uploads
            }}
          />
          <button
            type="button"
            className={styles.secBtn}
            disabled={busy !== null}
            onClick={() => input.current?.click()}
          >
            {busy === "upload"
              ? t("settings.profile.uploading")
              : version
                ? t("settings.profile.replace")
                : t("settings.profile.upload")}
          </button>
          {version && (
            <button
              type="button"
              className={styles.secBtnGhost}
              disabled={busy !== null}
              onClick={() => void run("remove", () => api.deleteAvatar())}
            >
              {busy === "remove" ? t("settings.profile.removing") : t("settings.profile.remove")}
            </button>
          )}
        </div>
      </div>
      {err && (
        <p className={styles.err} role="alert">
          {said(t, err)}
        </p>
      )}
      <p className={styles.hint}>{t("settings.profile.imageHint")}</p>
      <p className={styles.hint}>
        {rich(t("settings.profile.fallbackHint"), [
          () => <Avatar spec={{ kind: "agent" }} className={styles.avatarInline} />,
        ])}
      </p>
      <h2 id="profile-name-h">{t("settings.profile.displayName")}</h2>
      <form
        className={styles.aiField}
        aria-labelledby="profile-name-h"
        onSubmit={(e) => {
          e.preventDefault();
          void saveName();
        }}
      >
        <label className={styles.aiFieldLabel} htmlFor="profile-display-name">
          {t("settings.profile.nameLabel")}
        </label>
        <div className={styles.nameRow}>
          <input
            id="profile-display-name"
            className={styles.aiInput}
            type="text"
            maxLength={40}
            autoComplete="nickname"
            placeholder={t("settings.profile.namePlaceholder")}
            value={name}
            onChange={(e) => {
              setName(e.currentTarget.value);
              setNameDirty(true);
              setNameSaved(false);
            }}
            data-testid="profile-display-name"
          />
          <button
            type="submit"
            className={styles.secBtnGhost}
            disabled={nameBusy || name.trim() === savedName}
          >
            {nameBusy ? t("settings.profile.saving") : t("settings.profile.save")}
          </button>
        </div>
      </form>
      {nameErr && (
        <p className={styles.err} role="alert" data-testid="profile-name-error">
          {said(t, nameErr)}
        </p>
      )}
      {nameSaved && (
        <p className={styles.hint} role="status">
          {t("settings.profile.saved")}
        </p>
      )}
      <p className={styles.hint}>{t("settings.profile.nameHint")}</p>
    </section>
  );
}
