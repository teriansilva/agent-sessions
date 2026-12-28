/** The Memory page's "Agent access" card (#1506 P2): how each agent reaches the project's memory.
 *
 *  Built from the engine roster, never a list of its own: an agent whose manifest declares
 *  `[tools] mcp` gets BattleLab's memory tool at launch ("memory tool"); every other agent gets the
 *  two environment variables and needs the paragraph pasted into its instruction file. The
 *  paragraph sits behind a disclosure, for those agents only. Off is not revocation: the off copy
 *  says new sessions get nothing and running ones keep access until they restart or stop. */
import { Copy } from "lucide-react";
import { useEngineRoster } from "../../app/engineRoster";
import { docsUrl, useBrand } from "../../app/brand";
import { rich } from "../../lib/i18n/rich";
import buttons from "../ui/actionButton.module.css";
import { useT } from "../../lib/i18n/useT";
import { getsMemoryTool, memoryAgents, paragraphFiles } from "./agentAccess";
import styles from "./agentAccess.module.css";
import { asIs } from "../../lib/i18n/asIs";

export function AgentAccessCard({
  enabled,
  paragraph,
  onCopy,
}: {
  enabled: boolean;
  paragraph: string;
  onCopy: () => void;
}) {
  const t = useT();
  const roster = useEngineRoster();
  const product = useBrand();
  const guide = docsUrl(product, "guide/memory#which-agents-can-reach-it");
  const agents = memoryAgents(roster.engines);
  const files = paragraphFiles(agents);
  return (
    <section className={styles.card} aria-label={t("memory.access.title")}>
      <h2 className={styles.eyebrow}>{t("memory.access.title")}</h2>
      {!enabled ? (
        <p className={styles.off}>
          <span className={`hud-led idle ${styles.led}`} aria-hidden="true" />
          <span>{t("memory.access.off")}</span>
        </p>
      ) : (
        <>
          <p className={styles.lede}>{t("memory.access.lede", { product: product.name })}</p>
          {!roster.loaded ? (
            <p className={styles.note}>{t("memory.access.loading")}</p>
          ) : (
            <ul className={styles.agents} aria-label={t("memory.access.howLabel")}>
              {agents.map((e) => {
                const tool = getsMemoryTool(e);
                return (
                  <li key={e.id} className={styles.agent} data-tool={tool}>
                    <span className={styles.name}>{e.label}</span>
                    <span className={tool ? styles.toolTag : styles.paragraphTag}>
                      {tool ? t("memory.access.toolTag") : t("memory.access.paragraphTag")}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <p className={styles.note}>{t("memory.access.joinAfterRestart")}</p>
          <details className={styles.fallback}>
            <summary>{t("memory.access.withoutTool")}</summary>
            <div className={styles.fallbackBody}>
              <p className={styles.note}>
                {rich(t("memory.access.pasteOnce", { product: product.name }), [
                  () =>
                    (files.length ? files : [asIs("AGENTS.md")]).map((f, i) => (
                      <span key={f}>
                        {i > 0 && " / "}
                        <code>{f}</code>
                      </span>
                    )),
                ])}
              </p>
              <pre className={styles.paragraph}>{paragraph}</pre>
              <button type="button" className={buttons.ghost} onClick={onCopy}>
                <Copy size={14} aria-hidden="true" /> {t("memory.access.copy")}
              </button>
            </div>
          </details>
        </>
      )}
      {guide ? (
        <a className={styles.guideLink} href={guide} target="_blank" rel="noopener noreferrer">
          {t("memory.access.guide")}
        </a>
      ) : null}
    </section>
  );
}
