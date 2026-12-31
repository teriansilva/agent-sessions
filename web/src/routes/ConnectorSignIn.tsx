/** Signing a Matrix bot in (#3016): its name and password go to the homeserver once and are kept
 *  nowhere, here included. The bot gets a session of its own, which encrypted rooms need; a pasted
 *  token is another program's session, or has none. */
import { useId, useState } from "react";

import { useT } from "../lib/i18n/useT";
import type { ConnectorInstance } from "../lib/connectors";

import settings from "./Settings.module.css";

export function ConnectorSignIn({
  origin,
  busy,
  onSignIn,
  onToken,
}: {
  origin: string;
  busy: "save" | "other" | null;
  onSignIn: (user: string, password: string) => Promise<void>;
  onToken: () => void;
}) {
  const t = useT();
  const id = useId();
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const ready = busy === null && origin !== "" && user.trim() !== "" && password !== "";
  return (
    <form
      data-testid="connector-sign-in"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        const typed = password;
        setPassword("");
        void onSignIn(user.trim(), typed);
      }}
    >
      <div className={settings.aiField}>
        <label className={settings.aiFieldLabel} htmlFor={`${id}-user`}>
          {t("connectors.signIn.user")}
        </label>
        <input
          id={`${id}-user`}
          className={settings.aiInput}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          placeholder={t("connectors.signIn.userPlaceholder")}
          value={user}
          onChange={(e) => setUser(e.target.value)}
        />
      </div>
      <div className={settings.aiField}>
        <label className={settings.aiFieldLabel} htmlFor={`${id}-password`}>
          {t("connectors.signIn.password")}
        </label>
        <input
          id={`${id}-password`}
          className={settings.aiInput}
          type="password"
          autoComplete="new-password"
          data-1p-ignore="true"
          data-lpignore="true"
          data-bwignore="true"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <p className={settings.hint}>{t("connectors.signIn.hint")}</p>
      </div>
      <div className={settings.aiKeyRow}>
        <button type="submit" className={settings.secBtn} disabled={!ready}>
          {busy === "save" ? t("connectors.signIn.signingIn") : t("connectors.signIn.signIn")}
        </button>
        <button
          type="button"
          className={settings.secBtnGhost}
          disabled={busy !== null}
          onClick={onToken}
        >
          {t("connectors.signIn.useToken")}
        </button>
      </div>
    </form>
  );
}

/** Whether encrypted rooms work with this session, and what to do when they don't. */
export function EncryptionLine({ state }: { state: ConnectorInstance["encryption"] }) {
  const t = useT();
  if (!state) return null;
  const words =
    state === "ready"
      ? t("connectors.encryption.ready")
      : state === "unsigned"
        ? t("connectors.encryption.unsigned")
        : state === "unreadable"
          ? t("connectors.encryption.unreadable")
          : t("connectors.encryption.signIn");
  return (
    <p
      className={state === "ready" ? settings.ok : settings.hint}
      data-testid="connector-encryption"
      data-state={state}
    >
      {words}
    </p>
  );
}
