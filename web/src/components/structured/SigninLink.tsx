import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import { useT } from "../../lib/i18n/useT";
import { accountSignIn } from "../agents/accountSignIn";
import { setupPath } from "../plugins/model";
import { agentPath } from "../../routes/settingsTabs";
import { SignInTerminal } from "../plugins/SignInTerminal";
import chat from "../chat/ChatPane.module.css";
import button from "../ui/actionButton.module.css";

type Login = { account: string; label: string };
/** Where an agent without accounts is signed in: its setup page, or its Providers section. */
type Elsewhere = "none" | "providers";
/** What happened once the vendor's sign-in ended: still asking, signed in and the session's worker
 *  ended (its next message starts a new one on the new login), signed in but the worker still
 *  runs something, or not signed in. */
type After = "checking" | "restarted" | "busy" | "failed";

/** Sign in, on a turn that failed because the agent's login is missing or expired (`remedy:
 *  signin`, #2515): the vendor's own sign-in for exactly the login THIS session runs on (one of
 *  `agent`'s accounts, or its default login), right here, in the small terminal the account list
 *  uses. No plugin setup, no new copy to review. An agent that holds no accounts (the lookup
 *  answers 404) still gets its setup page, the only sign-in it has.
 *
 *  A running agent keeps the login it was started with, so once the sign-in took (the vendor's
 *  status says so), THIS session's worker is stopped with the confirmation that nothing runs: the
 *  worker refuses if something does, and nothing else is touched. Its next message starts a new
 *  generation on the new login, history kept. */
export function SigninLink({ agent, label, sessionKey }: { agent: string; label: string; sessionKey: string }) {
  const t = useT();
  const [login, setLogin] = useState<Login | Elsewhere | null>(null);
  const [open, setOpen] = useState(false);
  const [after, setAfter] = useState<After | null>(null);
  useEffect(() => {
    let alive = true;
    api
      .agentSessionAccount(agent, sessionKey)
      .then((value) => alive && setLogin(value))
      // No accounts: an agent whose providers live on its settings page (#2591) is set up there;
      // any other has its setup page, the only sign-in it has.
      .catch(() =>
        api
          .engineDetail(agent)
          .then((d) => alive && setLogin(d.providers ? "providers" : "none"))
          .catch(() => alive && setLogin("none")),
      );
    return () => {
      alive = false;
    };
  }, [agent, sessionKey]);

  if (login === "providers") {
    return (
      <Link className={chat.send} to={`${agentPath(agent)}#providers`} data-testid="structured-signin">
        {t("structuredRail.signin.provider", { label })}
      </Link>
    );
  }
  if (login === "none") {
    return (
      <Link className={chat.send} to={setupPath({ plugin: agent })} data-testid="structured-signin">
        {t("structuredRail.signin.signIn", { label })}
      </Link>
    );
  }
  if (!open) {
    return (
      <button
        className={chat.send}
        type="button"
        disabled={login === null}
        onClick={() => {
          setAfter(null);
          setOpen(true);
        }}
        data-testid="structured-signin"
      >
        {t("structuredRail.signin.signIn", { label })}
      </button>
    );
  }
  const who = login ? (login.account === "default" ? t("structuredRail.signin.defaultLogin", { label }) : login.label) : label;
  const ended = async (account: string) => {
    setAfter("checking");
    try {
      const status = await api.agentAccountStatus(agent, account);
      if (status.signed_in !== true) {
        setAfter("failed");
        return;
      }
    } catch {
      setAfter("failed");
      return;
    }
    try {
      await api.structuredStop(sessionKey);
      setAfter("restarted");
    } catch {
      setAfter("busy");
    }
  };
  return (
    <div data-testid="structured-signin-terminal">
      <p className={chat.note}>{t("structuredRail.signin.signingIn", { who })}</p>
      {login && (
        <SignInTerminal target={accountSignIn(agent, login.account)} onEnded={() => void ended(login.account)} />
      )}
      {after && (
        <p className={chat.note} role="status" data-testid="structured-signin-after">
          {after === "checking"
            ? t("structuredRail.signin.checking")
            : after === "restarted"
              ? t("structuredRail.signin.restarted")
              : after === "busy"
                ? t("structuredRail.signin.busy")
                : t("structuredRail.signin.failed")}
        </p>
      )}
      <button className={button.ghost} type="button" onClick={() => setOpen(false)}>
        {t("structuredRail.signin.close")}
      </button>
    </div>
  );
}
