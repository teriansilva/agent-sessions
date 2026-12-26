/** A bot's turn, live, inside the room (#2547): the bot's own session view of that one turn.
 *  It is the API chat's pane in its one-turn mode, so commands and tools, the working line, the
 *  streamed answer, a tool request with Allow / Deny, Stop, Send now and background work look
 *  and behave here exactly as they do in the bot's session. The room module itself settles
 *  nothing: every button is the session's own operation, sent by the operator. */
import { lazy, Suspense } from "react";

import { parseSessionKey } from "../../lib/format";

const StructuredPane = lazy(() =>
  import("../structured/StructuredPane").then((m) => ({ default: m.StructuredPane })),
);

export function BotTurn({ sessionKey, turn }: { sessionKey: string; turn: string }) {
  const at = parseSessionKey(sessionKey);
  if (!at) return null;
  return (
    <div data-testid="room-bot-turn" data-turn={turn}>
      <Suspense fallback={null}>
        <StructuredPane engine={at.engine} id={at.uuid} focusTurn={turn} />
      </Suspense>
    </div>
  );
}
