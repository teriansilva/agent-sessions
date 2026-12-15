/** API route paths named in more than one file: the client and the browser tests that mock it.
 *
 *  One exported string per route, so a renamed route is one edit and a spec can never mock a path
 *  the app no longer calls. Kept free of imports so a Playwright spec can load it without pulling in
 *  the browser-only client. */

/** `POST` — what a direction would type, filled with example facts (#983 P2). Read-only. */
export const DIRECTION_PREVIEW_PATH = "/api/mission-directions/preview";

/** The automations API (#1201): list/create at the root, one automation at `/{id}`. */
export const AUTOMATIONS_API = "/api/automations";

/** `GET` — `{origins: {key: {automation_id, name, …}}}`: which sessions and missions an automation
 *  started, for the origin badges. */
export const AUTOMATION_ORIGINS_API = `${AUTOMATIONS_API}/origins`;

/** Sessions → Rooms (#2527): list/create at the root, one room at `roomApiPath(id)`. */
export const ROOMS_API = "/api/rooms";
export const roomApiPath = (id: string) => `${ROOMS_API}/${encodeURIComponent(id)}`;
/** Invite a paired instance into a room, and end its access (#2594). */
export const roomPeersPath = (id: string) => `${roomApiPath(id)}/peers`;
/** How many of its own bots a peer member may bring (#2597). */
export const roomPeerBotsPath = (id: string, grantId: string) =>
  `${roomPeersPath(id)}/${encodeURIComponent(grantId)}/bots`;
/** Rooms paired instances invited this one into (#2594): the list, and one room by host + id. */
export const REMOTE_ROOMS_API = "/api/federation/remote-rooms";
export const remoteRoomApiPath = (peerId: string, roomId: string) =>
  `${REMOTE_ROOMS_API}/${encodeURIComponent(peerId)}/${encodeURIComponent(roomId)}`;
/** This operator's own bots in such a room (#2597): they run on this instance. */
export const remoteRoomBotsPath = (peerId: string, roomId: string) =>
  `${remoteRoomApiPath(peerId, roomId)}/bots`;
export const remoteRoomBotPath = (peerId: string, roomId: string, botId: string) =>
  `${remoteRoomBotsPath(peerId, roomId)}/${encodeURIComponent(botId)}`;

/** Library → Webhooks (#2221): list/create at the root, one webhook at `webhookApiPath(id)`. */
export const WEBHOOKS_API = "/api/webhooks";
export const webhookApiPath = (id: string) => `${WEBHOOKS_API}/${encodeURIComponent(id)}`;
/** Workflows (#2604): definitions, a no-write preview and install at the root; one workflow at
 *  `workflowApiPath(id)`. */
export const WORKFLOWS_API = "/api/workflows";
export const WORKFLOW_DEFINITIONS_API = `${WORKFLOWS_API}/definitions`;
export const WORKFLOW_PREVIEW_API = `${WORKFLOWS_API}/preview`;
export const workflowApiPath = (id: string) => `${WORKFLOWS_API}/${encodeURIComponent(id)}`;

/** `GET` — Library → Actions (#2248 P1): every action an automation can take, with its manifest
 *  facts, what it needs and how many automations use it. Read-only; the wizard picks from it too. */
export const ACTIONS_API = "/api/actions";
/** `GET ?project_id=` — the files a "Run a script" action could pick in a project's folder (#2248
 *  P3): `#!` files inside it, never hidden, never a link. Read-only; the save checks the pick. */
export const ACTION_SCRIPTS_API = "/api/actions/scripts";
export const ACTION_PROCEDURES_API = "/api/actions/procedures";

/** `POST` — stop one running HQ turn (#2076). It names the turn, so it can never end another. */
export const askStopTurnPath = (cid: string, turnId: string) =>
  `/api/ask/conversations/${encodeURIComponent(cid)}/turns/${encodeURIComponent(turnId)}/stop`;

/** Project MCP servers (#2163). A review and an install are operations (P1b): the POST names the
 *  operation (`request_id`) and answers 202; the client polls `mcpOperationPath` until it ends. */
export const MCP_SERVERS_API = "/api/mcp/servers";
export const mcpReviewPath = (sid: string) => `${MCP_SERVERS_API}/${encodeURIComponent(sid)}/review`;
export const mcpInstallPath = (sid: string) => `${MCP_SERVERS_API}/${encodeURIComponent(sid)}/install`;
/** Duplicate (#2430): a copy under a new name, its credentials remapped to Variables secrets. */
export const mcpDuplicatePath = (sid: string) => `${MCP_SERVERS_API}/${encodeURIComponent(sid)}/duplicate`;
/** Check for updates (#2431): starts a registry read in the background and answers at once. */
export const mcpUpdatesCheckPath = (sid: string) => `${MCP_SERVERS_API}/${encodeURIComponent(sid)}/updates/check`;
export const MCP_OPERATIONS_API = "/api/mcp/operations";
export const mcpOperationPath = (requestId: string) => `${MCP_OPERATIONS_API}/${encodeURIComponent(requestId)}`;
/** Reading a repository link (#2353): an operation with no server, and its Stop. */
export const MCP_RESOLVE_LINK_API = `${MCP_SERVERS_API}/resolve-link`;
export const mcpOperationStopPath = (requestId: string) => `${mcpOperationPath(requestId)}/stop`;

/** `POST` — take back one queued HQ question (#2103). It names the turn, like Stop. */
export const askWithdrawTurnPath = (cid: string, turnId: string) =>
  `/api/ask/conversations/${encodeURIComponent(cid)}/turns/${encodeURIComponent(turnId)}/withdraw`;

/** `GET` — HQ's tasks (#2103): the turns running and waiting, the ones parked on a question and
 *  the last settled ones. Stored first lines only. */
export const HQ_TASKS_API = "/api/hq/tasks";

/** `POST` — stop every running HQ turn and withdraw every queued question (#2103). */
export const HQ_TASKS_STOP_ALL_API = "/api/hq/tasks/stop-all";
