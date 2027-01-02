/** The words for the step a pending ask is on (#1171) — from the server's own progress events, so
 *  they say what is actually happening. Its own module for the fast-refresh rule: `AskWorking.tsx`
 *  exports a component and nothing else. */
import { t } from "../../lib/i18n/runtime";

export type AskStep =
  // `hits`: keyword hits among the sessions searched (#2028); absent from older servers.
  | { step: "catalog"; sessions: number; missions: number; hits?: number; missionHits?: number }
  | { step: "content"; candidates: number }
  // A mission turn's own steps (#1224): what it is deciding, and what an instruction reads.
  | { step: "classify" }
  | { step: "instruct"; sessions: number }
  // A durable Ask turn's own steps (#1443): the model reading, and the read tool it is calling.
  | { step: "thinking"; round: number }
  | { step: "tool"; tool: string }
  // The turn watcher changed HQ's approach (#2136): its new strategy, in its own words.
  | { step: "replan"; text: string }
  // The AI endpoint is at its limit and HQ waits for it (#2480). `limit`: a closed word of the
  // server's, never the endpoint's text; absent on the call screen.
  | { step: "busy"; limit?: string };

/** What each HQ tool does, in the operator's words (#2076): ONE table for the running row
 *  ("Reading a session's status…") and for the step list ("Reading a session's status"), covering
 *  EVERY tool the server offers — `tests/test_ask_stop.py` pins the keys against the server's tool
 *  list, one line per tool. `label` reads in the active language (written in the table as its
 *  catalog id, made a getter below); `noun`: the catalog id of what the step's stored count counts,
 *  a plural message taking `count` and the formatted number `n`. */
export const TOOL_LABELS: Record<string, { readonly label: string; noun?: string }> = {
  find_sessions: { label: "hqSteps.tool.findSessions", noun: "hqSteps.noun.match" },
  artifacts_find: { label: "hqSteps.tool.artifactsFind", noun: "hqSteps.noun.artifact" },
  session_status: { label: "hqSteps.tool.sessionStatus", noun: "hqSteps.noun.session" },
  session_report: { label: "hqSteps.tool.sessionReport", noun: "hqSteps.noun.report" },
  session_brief: { label: "hqSteps.tool.sessionBrief", noun: "hqSteps.noun.session" },
  // #2397: driving an API session. Each is one "Reply read" step in the list.
  session_turns: { label: "hqSteps.tool.sessionTurns", noun: "hqSteps.noun.turn" },
  wait_session: { label: "hqSteps.tool.waitSession", noun: "hqSteps.noun.turn" },
  // #2398: HQ's subagents.
  spawn: { label: "hqSteps.tool.spawn", noun: "hqSteps.noun.subagent" },
  steer: { label: "hqSteps.tool.steer", noun: "hqSteps.noun.subagent" },
  wait: { label: "hqSteps.tool.wait", noun: "hqSteps.noun.subagent" },
  collect: { label: "hqSteps.tool.collect", noun: "hqSteps.noun.result" },
  stop: { label: "hqSteps.tool.stop", noun: "hqSteps.noun.subagent" },
  list_sessions: { label: "hqSteps.tool.listSessions", noun: "hqSteps.noun.session" },
  list_missions: { label: "hqSteps.tool.listMissions", noun: "hqSteps.noun.mission" },
  mission_status: { label: "hqSteps.tool.missionStatus", noun: "hqSteps.noun.objective" },
  list_projects: { label: "hqSteps.tool.listProjects", noun: "hqSteps.noun.project" },
  route_options: { label: "hqSteps.tool.routeOptions", noun: "hqSteps.noun.project" },
  ask_where: { label: "hqSteps.tool.askWhere" },
  my_work: { label: "hqSteps.tool.myWork", noun: "hqSteps.noun.session" },
  // #2792: follow-ups HQ leaves itself.
  followup_add: { label: "hqSteps.tool.followupAdd" },
  followup_update: { label: "hqSteps.tool.followupUpdate" },
  followup_close: { label: "hqSteps.tool.followupClose" },
  followup_list: { label: "hqSteps.tool.followupList", noun: "hqSteps.noun.followUp" },
  list_folders: { label: "hqSteps.tool.listFolders", noun: "hqSteps.noun.folder" },
  list_agents: { label: "hqSteps.tool.listAgents", noun: "hqSteps.noun.agent" },
  list_agent_models: { label: "hqSteps.tool.listAgentModels", noun: "hqSteps.noun.model" },
  list_specialists: { label: "hqSteps.tool.listSpecialists", noun: "hqSteps.noun.specialist" },
  specialist_detail: { label: "hqSteps.tool.specialistDetail" },
  // #1554: the read-only usage, fleet and settings views.
  agent_usage: { label: "hqSteps.tool.agentUsage", noun: "hqSteps.noun.agent" },
  fleet_status: { label: "hqSteps.tool.fleetStatus" },
  read_settings: { label: "hqSteps.tool.readSettings", noun: "hqSteps.noun.setting" },
  // #1950: a mission's team.
  read_plan: { label: "hqSteps.tool.readPlan", noun: "hqSteps.noun.step" },
  read_pool: { label: "hqSteps.tool.readPool", noun: "hqSteps.noun.choice" },
  assemble: { label: "hqSteps.tool.assemble" },
  assign: { label: "hqSteps.tool.assign" },
  set_override: { label: "hqSteps.tool.setOverride" },
  clear_override: { label: "hqSteps.tool.clearOverride" },
  // HQ memory.
  list_memory_notebooks: { label: "hqSteps.tool.listMemoryNotebooks", noun: "hqSteps.noun.notebook" },
  search_memory: { label: "hqSteps.tool.searchMemory", noun: "hqSteps.noun.note" },
  read_memory: { label: "hqSteps.tool.readMemory", noun: "hqSteps.noun.note" },
  remember_hq_memory: { label: "hqSteps.tool.rememberHqMemory" },
  propose_hq_memory_change: { label: "hqSteps.tool.proposeHqMemoryChange" },
  // #2729: keeping the Commander's correction as a standing rule or a note.
  learn_from_correction: { label: "hqSteps.tool.learnFromCorrection" },
  // #2249: the manual installed with this BattleLab.
  docs_search: { label: "hqSteps.tool.docsSearch", noun: "hqSteps.noun.section" },
  docs_read: { label: "hqSteps.tool.docsRead" },
  // #1611: the Library.
  list_playbooks: { label: "hqSteps.tool.listPlaybooks", noun: "hqSteps.noun.playbook" },
  list_procedures: { label: "hqSteps.tool.listProcedures", noun: "hqSteps.noun.procedure" },
  playbook_detail: { label: "hqSteps.tool.playbookDetail" },
  playbook_schema: { label: "hqSteps.tool.playbookSchema" },
  list_skills: { label: "hqSteps.tool.listSkills", noun: "hqSteps.noun.skill" },
  skill_detail: { label: "hqSteps.tool.skillDetail" },
  use_skill: { label: "hqSteps.tool.useSkill" },
  browse_skill_library: { label: "hqSteps.tool.browseSkillLibrary", noun: "hqSteps.noun.skill" },
  inspect_skill_repo: { label: "hqSteps.tool.inspectSkillRepo", noun: "hqSteps.noun.skill" },
  list_automations: { label: "hqSteps.tool.listAutomations", noun: "hqSteps.noun.automation" },
  automation_detail: { label: "hqSteps.tool.automationDetail" },
  list_secrets: { label: "hqSteps.tool.listSecrets", noun: "hqSteps.noun.secret" },
  // #3047: the playbook open on the canvas, and what a flow can be built from.
  flow_on_canvas: { label: "hqSteps.tool.flowOnCanvas" },
  flow_parts: { label: "hqSteps.tool.flowParts", noun: "hqSteps.noun.part" },
  propose_library: { label: "hqSteps.tool.proposeLibrary" },
  propose_secret: { label: "hqSteps.tool.proposeSecret" },
  // #2163: project MCP servers.
  list_mcp_servers: { label: "hqSteps.tool.listMcpServers", noun: "hqSteps.noun.mcpServer" },
  propose_mcp: { label: "hqSteps.tool.proposeMcp" },
  // #2731: the workflow gallery.
  list_workflows: { label: "hqSteps.tool.listWorkflows", noun: "hqSteps.noun.item" },
  propose_workflow: { label: "hqSteps.tool.proposeWorkflow" },
  // #2738: HQ looking for ways to help sets when it looks again.
  set_next_look: { label: "hqSteps.tool.setNextLook" },
  suggest: { label: "hqSteps.tool.suggest" },
  // #1750, #1833: connected services.
  list_connectors: { label: "hqSteps.tool.listConnectors", noun: "hqSteps.noun.connector" },
  connector_search: { label: "hqSteps.tool.connectorSearch", noun: "hqSteps.noun.result" },
  connector_read: { label: "hqSteps.tool.connectorRead" },
  connector_list: { label: "hqSteps.tool.connectorList", noun: "hqSteps.noun.item" },
  connector_take_file: { label: "hqSteps.tool.connectorTakeFile" }, // #2869
  web_open: { label: "hqSteps.tool.webOpen" }, // #2909
  web_act: { label: "hqSteps.tool.webAct" },
  web_save: { label: "hqSteps.tool.webSave" },
  web_site: { label: "hqSteps.tool.webSite" },
  web_fill_login: { label: "hqSteps.tool.webFillLogin" },
  propose_storage: { label: "hqSteps.tool.proposeStorage" }, // #2875
  propose_forge: { label: "hqSteps.tool.proposeForge" }, // #2998
  calendar_events: { label: "hqSteps.tool.calendarEvents" }, // #2881
  propose_calendar: { label: "hqSteps.tool.proposeCalendar" },
  list_recipients: { label: "hqSteps.tool.listRecipients", noun: "hqSteps.noun.recipient" },
  propose_message: { label: "hqSteps.tool.proposeMessage" },
  withdraw_card: { label: "hqSteps.tool.withdrawCard" },
  // #2251: HQ's step list for a multi-part request.
  propose_steps: { label: "hqSteps.tool.proposeSteps", noun: "hqSteps.noun.step" },
  revise_steps: { label: "hqSteps.tool.reviseSteps" },
  note: { label: "hqSteps.tool.note", noun: "hqSteps.noun.note" },
  list_cards: { label: "hqSteps.tool.listCards", noun: "hqSteps.noun.card" },
  list_acts: { label: "hqSteps.tool.listActs", noun: "hqSteps.noun.act" },
  // #2137: what waits on the Commander, and the bell.
  needs_you: { label: "hqSteps.tool.needsYou", noun: "hqSteps.noun.item" },
  notifications: { label: "hqSteps.tool.notifications", noun: "hqSteps.noun.notification" },
  // #1559: staging a change for the operator to confirm.
  propose_session: { label: "hqSteps.tool.proposeSession" },
  propose_session_change: { label: "hqSteps.tool.proposeSessionChange" },
  propose_project_change: { label: "hqSteps.tool.proposeProjectChange" },
  propose_mission: { label: "hqSteps.tool.proposeMission" },
  propose_relay: { label: "hqSteps.tool.proposeRelay" },
  // #2404: HQ's own shell, files and scripts.
  file_list: { label: "hqSteps.tool.fileList", noun: "hqSteps.noun.entry" },
  file_read: { label: "hqSteps.tool.fileRead", noun: "hqSteps.noun.line" },
  shell_run: { label: "hqSteps.tool.shellRun" },
  file_write: { label: "hqSteps.tool.fileWrite" },
  read_command_output: { label: "hqSteps.tool.readCommandOutput" },
  // What HQ does itself, and how a turn ends.
  send_nudge: { label: "hqSteps.tool.sendNudge", noun: "hqSteps.noun.session" },
  // #2102: HQ asks this screen to show something; what the screen did is the line under the answer.
  show: { label: "hqSteps.tool.show" },
  ask_operator: { label: "hqSteps.tool.askOperator" },
  end_call: { label: "hqSteps.tool.endCall" },
  // #2137: on a call, the decisions read back for the Commander to answer aloud.
  offer_decisions: { label: "hqSteps.tool.offerDecisions" },
  offer_cards: { label: "hqSteps.tool.offerCards" }, // #2389
  put_through: { label: "hqSteps.tool.putThrough" }, // #2341
};
for (const words of Object.values(TOOL_LABELS)) {
  const id = words.label;
  Object.defineProperty(words, "label", { get: () => t(id), enumerable: true });
}

/** A step's words in the list: the tool's label, or a lookup for a tool this build does not know
 *  (a newer server). */
export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool]?.label ?? t("hqSteps.step.lookingItUp");
}

/** `count` and its printed form `n`, for a plural message. */
const counted = (n: number) => ({ count: n, n: String(n) });

export function askStepLabel(step: AskStep | null): string {
  if (!step || step.step === "classify") return t("hqSteps.step.reading");
  if (step.step === "thinking")
    return step.round === 0 ? t("hqSteps.step.reading") : t("hqSteps.step.answering");
  if (step.step === "tool") return t("hqSteps.step.tool", { label: toolLabel(step.tool) });
  if (step.step === "busy") {
    // Short: the process row is one line, cut with an ellipsis in the sidebar and on a phone.
    if (step.limit === "tokens") return t("hqSteps.step.busyTokens");
    if (step.limit === "requests" || step.limit === "rate") return t("hqSteps.step.busyRate");
    if (step.limit === "second") return t("hqSteps.step.busySecond");
    return t("hqSteps.step.busy");
  }
  if (step.step === "replan") return t("hqSteps.step.replan", { text: step.text });
  if (step.step === "instruct") {
    return step.sessions
      ? t("hqSteps.step.instructSessions", counted(step.sessions))
      : t("hqSteps.step.instruct");
  }
  if (step.step === "catalog" && step.hits !== undefined) {
    // What was actually searched (#2028): the slice is keyword hits padded with recent sessions
    // up to a cap, so its size is never "N matching sessions".
    const hits = step.hits;
    const missionHits = step.missionHits ?? 0;
    if (hits <= 0 && missionHits <= 0) return t("hqSteps.step.searchRecent");
    const padded = step.sessions > hits || step.missions > missionHits;
    const values = { ...counted(hits), missions: missionHits, missionsN: String(missionHits) };
    if (hits > 0 && missionHits > 0)
      return t(padded ? "hqSteps.step.searchHitsBothPadded" : "hqSteps.step.searchHitsBoth", values);
    if (hits > 0)
      return t(padded ? "hqSteps.step.searchHitsPadded" : "hqSteps.step.searchHits", values);
    return t(
      padded ? "hqSteps.step.searchMissionHitsPadded" : "hqSteps.step.searchMissionHits",
      { ...counted(missionHits) },
    );
  }
  if (step.step === "catalog") {
    const values = { ...counted(step.sessions), missions: step.missions, missionsN: String(step.missions) };
    if (step.sessions && step.missions) return t("hqSteps.step.searchBoth", values);
    if (step.sessions) return t("hqSteps.step.searchSessions", values);
    if (step.missions) return t("hqSteps.step.searchMissions", counted(step.missions));
    return t("hqSteps.step.searchWork");
  }
  return step.candidates
    ? t("hqSteps.step.checkTranscripts", counted(step.candidates))
    : t("hqSteps.step.checkAllTranscripts");
}
