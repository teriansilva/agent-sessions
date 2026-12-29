/** One settings home for HQ (#2037). Existing controls keep their own save/lifecycle logic and
 * anchors. A hash jump is local navigation, so it never unmounts another editor with a save pending. */
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useBrand } from "../app/brand";
import { useT } from "../lib/i18n/useT";
import { HqContactGallery } from "../components/hq/HqContactGallery";
import { HqContactsEditor } from "../components/hq/HqContactsEditor";
import { ConnectorsSettings } from "./ConnectorsSettings";
import { ForgeSettings } from "./ForgeSettings";
import { HqAuthoritySettings } from "./HqAuthoritySettings";
import { HqInitiativeSettings } from "./HqInitiativeSettings";
import { HqProactiveSettings } from "./HqProactiveSettings";
import { HqCallsSettings } from "./HqCallsSettings";
import { HqReportsSettings } from "./HqReportsSettings";
import { HqRouteSettings } from "./HqRouteSettings";
import { HqSafeguardsSettings } from "./HqSafeguardsSettings";
import { HqWebsitesSettings } from "./HqWebsitesSettings";
import { HqModelsSettings } from "./HqModelsSettings";
import { MemorySearchSettings } from "./MemorySearchSettings";
import { OrchestratorSettings } from "./OrchestratorSettings";
import { PulseSettings } from "./PulseSettings";
import { settingsPath } from "./settingsTabs";
import styles from "./Settings.module.css";

type T = ReturnType<typeof useT>;

const GROUPS: readonly (readonly [string, (t: T) => string])[] = [
  ["hq-authority-h", (t) => t("hqSettings.groups.authority")],
  ["hq-initiative-h", (t) => t("hqSettings.groups.initiative")],
  ["hq-proactive-h", (t) => t("hqSettings.groups.proactive")],
  ["hq-safeguards-h", (t) => t("hqSettings.groups.safeguards")],
  ["hq-websites-h", (t) => t("hqSettings.groups.websites")],
  ["hq-contact", (t) => t("hqSettings.groups.contact")],
  ["hq-models-h", (t) => t("hqSettings.groups.models")],
  ["hq-route-h", (t) => t("hqSettings.groups.route")],
  ["memory-search-h", (t) => t("hqSettings.groups.memorySearch")],
  ["orch-h", (t) => t("hqSettings.groups.autonomy")],
  ["hq-reports-h", (t) => t("hqSettings.groups.reports")],
  ["pulse-h", (t) => t("hqSettings.groups.pulse")],
  ["hq-forge", (t) => t("hqSettings.groups.forge")],
  ["hq-calls", (t) => t("hqSettings.groups.calls")],
  ["hq-connectors", (t) => t("hqSettings.groups.connectors")],
];

export function HqSettings() {
  const t = useT();
  const { hash } = useLocation();
  // The brand's own contacts and the Generals switch (#2634): the white-label edition only.
  const ownContacts = useBrand().edition === "whitelabel";
  // Websites (#2909) are in this list once the server says this version offers them.
  const [websites, setWebsites] = useState(false);
  useEffect(() => {
    if (!hash) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [hash]);
  return (
    <>
      <nav className={styles.hqGroups} aria-label={t("hqSettings.groups.label")}>
        {GROUPS.filter(([id]) => id !== "hq-websites-h" || websites).map(([id, label]) => (
          <Link className={styles.secBtnGhost} to={settingsPath("ai-hq", id)} key={id}>
            {id === "hq-contact" && ownContacts ? t("hqSettings.groups.contacts") : label(t)}
          </Link>
        ))}
      </nav>
      <HqAuthoritySettings />
      <HqInitiativeSettings />
      <HqProactiveSettings />
      <HqSafeguardsSettings />
      <HqWebsitesSettings onOffered={setWebsites} />
      <section className={styles.section} aria-labelledby="hq-contact-h">
        {ownContacts ? (
          <>
            <h2 id="hq-contacts-h">{t("hqSettings.groups.contacts")}</h2>
            <HqContactsEditor />
          </>
        ) : null}
        <HqContactGallery subheadClass={styles.subhead} hintClass={styles.hint} />
      </section>
      <HqModelsSettings />
      <HqRouteSettings />
      <MemorySearchSettings />
      <div id="orch-h" className={styles.hqPolicies}>
        <OrchestratorSettings scope="session" />
        <OrchestratorSettings scope="mission" />
      </div>
      <HqReportsSettings />
      <PulseSettings />
      <div id="hq-forge"><ForgeSettings /></div>
      <div id="hq-calls"><HqCallsSettings /></div>
      <div id="hq-connectors"><ConnectorsSettings /></div>
    </>
  );
}
