/** Where a notification row's Open goes, and what it says (#2146: shared by the bell's rows and
 *  HQ's Notifications view, so both point at the same place). */
import { remotePath } from "../../lib/federation";
import { NOTES_QUERY, peerNotice } from "../../lib/federationTogether";
import { t } from "../../lib/i18n/runtime";
import { MISSION_PATH } from "../../lib/missionLink";
import {
  ASK_CID_RE,
  automationPath,
  hqConversationPath,
  workflowPath,
  WORKFLOWS_PATH,
} from "../../lib/routes";
import type { PulseNotification } from "../../types/api";

/** An automation's failure episode (`automation:<id>:<run>`, #1201) or a "Tell HQ" message
 *  (`automsg:<id>:<run>`, #2221) opens that automation's run history — the same link the server
 *  puts in its push (`notifications._link`). */
const AUTOMATION_ACTION_RE = /^(?:automation|automsg):([a-z0-9]{1,64}):/;

/** A workflow's own notice (#2627: paused, stopped, finished), `workflow:<id>:<what>:<run>`,
 *  opens the workflow's page — the same link the server puts in its push. */
const WORKFLOW_ACTION_RE = /^workflow:([0-9a-f]{16}):/;

/** Deep link for a notification: the session it concerns, an automation's run history, a session
 *  another instance shares (#2062: the row names the peer and the grant, as the server's own push
 *  link does, `notifications._link`), or mission control when it has none of them. A row about a
 *  note opens that grant's thread. */
export function targetPath(n: PulseNotification): string {
  // An HQ conversation (#2103: a settled turn nobody saw) opens that conversation — the same
  // link the server puts in its push.
  if (n.hq_conversation && ASK_CID_RE.test(n.hq_conversation))
    return hqConversationPath(n.hq_conversation);
  const auto = !n.session_id && AUTOMATION_ACTION_RE.exec(n.action_id ?? "");
  if (auto) return automationPath(auto[1]);
  const wf = !n.session_id && WORKFLOW_ACTION_RE.exec(n.action_id ?? "");
  if (wf) return workflowPath(wf[1]);
  const peer = peerNotice(n);
  if (!n.session_id && peer?.kind === "remote")
    return `${remotePath(peer.peerId, peer.grantId)}${peer.what === "note" ? `?${NOTES_QUERY}=1` : ""}`;
  if (!n.session_id) return MISSION_PATH;
  const uuid = n.session_id.slice(n.session_id.indexOf(":") + 1);
  const path = `/s/${encodeURIComponent(n.engine)}/${encodeURIComponent(uuid)}`;
  return peer?.kind === "note" ? `${path}?${NOTES_QUERY}=${encodeURIComponent(peer.grantId)}` : path;
}

/** The long Open label for a target, as HQ's dispatches have always said it. */
export function openLabel(link: string): string {
  if (link.startsWith("/s/") || link.startsWith("/remote/")) return t("shell.bell.open.session");
  if (link.startsWith("/mission/automations/")) return t("shell.bell.open.automation");
  if (link.startsWith("/hq/c/")) return t("shell.bell.open.conversation");
  if (link.startsWith(`${WORKFLOWS_PATH}/`)) return t("shell.bell.open.workflow");
  return t("shell.bell.open.mission");
}
