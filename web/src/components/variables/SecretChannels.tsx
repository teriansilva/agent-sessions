import { useEngineRoster } from "../../app/engineRoster";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { getsMemoryTool, memoryAgents } from "../memory/agentAccess";
import styles from "../../routes/Variables.module.css";
import { HELPER_TAG, SECRETS_TOOL_TAG } from "./secretChannelTags";

/** The two channel chips' ENGLISH words (`variables.channels.secretsTool` / `.helper`), for tests
 *  that name a chip in English: a catalog edit that changed them shows up there. The chips render
 *  `t()`, so they follow the language. */
export { HELPER_TAG, SECRETS_TOOL_TAG };

/** Which agents reach a secret through the secrets tool and which through the helper command
 *  (#1786), derived from the engine roster only: the tool rides the same `tools.mcp` channel as
 *  the memory tool, so an agent without it gets `$BATTLELAB_SECRETS_HELPER` instead. */
export function SecretChannels() {
  const t = useT();
  const { engines, loaded } = useEngineRoster();
  const agents = memoryAgents(engines);
  if (!loaded || agents.length === 0) return null;
  return <details className={styles.channels}>
    <summary>{t("variables.channels.summary")}</summary>
    <ul aria-label={t("variables.channels.list")}>
      {agents.map(e => <li key={e.id}>
        <span>{e.label}</span>
        <span className={styles.chip}>{getsMemoryTool(e) ? t("variables.channels.secretsTool") : t("variables.channels.helper")}</span>
      </li>)}
    </ul>
    <p className={styles.help}>{rich(
      t("variables.channels.help", protect({ list: "$BATTLELAB_SECRETS_HELPER list", path: "$BATTLELAB_SECRETS_HELPER path NAME" })),
      [(s) => <code>{s}</code>, (s) => <code>{s}</code>],
    )}</p>
  </details>;
}
