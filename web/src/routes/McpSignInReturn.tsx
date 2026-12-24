/** Library → MCP servers: where a provider sends the browser back after a sign-in (#2472).
 *
 *  The provider's redirect is a GET, and a GET never changes anything here. So this page reads
 *  `state` and `code` (or `error`) from its address, takes them OUT of the address at once, and
 *  posts them to the server, which completes the sign-in under the same CSRF + Origin guard as
 *  every other mutation. Then it goes to the server's page with the outcome as one fixed word.
 *  It runs once per arrival: a reload has nothing left in the address to send again. */
import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { MCP_ID_RE, MCP_PATH, mcpServerPath } from "../lib/routes";
import { Loader } from "../components/hud/Loader";
import { signInOutcomeSaid } from "../components/mcp/mcpModel";
import styles from "../components/mcp/mcp.module.css";

export default function McpSignInReturn() {
  const t = useT();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const sent = useRef(false);
  const [words, setWords] = useState<Said>("");

  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    const state = params.get("state");
    const code = params.get("code");
    const error = params.get("error");
    setParams({}, { replace: true }); // the code never stays in the address or the history
    const lost = (word: string) => setWords((signInOutcomeSaid(word) ?? signInOutcomeSaid("expired")!).words);
    if (!state) {
      lost("expired");
      return;
    }
    api.completeMcpSignIn({ state, ...(code ? { code } : {}), ...(error ? { error } : {}) }).then(
      (r) => {
        if (r.server_id && MCP_ID_RE.test(r.server_id))
          navigate(`${mcpServerPath(r.server_id)}?sign_in=${encodeURIComponent(r.outcome)}`, { replace: true });
        else lost(r.outcome);
      },
      () => setWords(keep("mcp.signInReturn.failed")),
    );
    // Once per arrival, with what the address carried then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={styles.page} data-testid="mcp-sign-in-return">
      <div className={styles.wrap}>
        <Link className={styles.back} to={MCP_PATH}>
          <ArrowLeft size={14} aria-hidden="true" /> {t("mcp.back.servers")}
        </Link>
        {words ? (
          <div className={styles.alert} role="alert" data-testid="mcp-sign-in-return-error">
            <h2>{t("mcp.signInReturn.title")}</h2>
            <p>{said(t, words)}</p>
          </div>
        ) : (
          <Loader kind="skeleton" label={t("mcp.signInReturn.loading")} rows={2} />
        )}
      </div>
    </div>
  );
}
