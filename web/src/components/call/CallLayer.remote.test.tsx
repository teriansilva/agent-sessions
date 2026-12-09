/** The call screen on a session a peer shares (#2518 P4): the turn is the owner's to stop and the
 *  call has no HQ on it, so neither Stop nor Back to HQ is drawn. A local session keeps both. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

import type { CallParty } from "../../types/voice";
import { IDLE, type CallSnapshot } from "./callClient";
import { CallContext, type CallContextValue } from "./callContext";
import { CallLayer } from "./CallLayer";

const noop = () => undefined;

const local: CallParty = {
  key: "claude-api:11111111-2222-4333-8444-555555555555",
  title: "docs-refresh",
  engine: "Claude",
  project: "agent-sessions",
  voice: "sol",
  voice_shared: false,
  bypass: false,
};
const shared: CallParty = {
  ...local,
  key: "peer:m5tr2kxwq7ahd3ny6bpev4czj2osu7fl/claude-api:11111111-2222-4333-8444-555555555555",
  project: "gpu-box",
  remote: true,
};

afterEach(cleanup);

function panel(party: CallParty) {
  const snap: CallSnapshot = {
    ...IDLE,
    phase: "connected",
    serverState: "thinking",
    connectedAt: Date.now(),
    party,
    hqReachable: !party.remote,
    work: { step: "Running a command.", steps: 1, since: Date.now(), stopping: false },
  };
  const value: CallContextValue = {
    snap,
    caps: null,
    refreshCaps: noop,
    start: noop,
    end: noop,
    setMuted: noop,
    cardDecided: noop,
    askNeedsYou: noop,
    stopTurn: noop,
    backToHq: noop,
    stayWithHq: noop,
    setVoice: noop,
    dismiss: noop,
    minimized: false,
    setMinimized: noop,
    captionsOn: true,
    setCaptionsOn: noop,
    levels: () => ({ input: 0, output: 0 }),
    audioDevices: () => null,
  };
  render(
    <CallContext.Provider value={value}>
      <CallLayer />
    </CallContext.Provider>,
  );
}

test("a peer's share: no Stop and no Back to HQ, and the band says whose turn it is", () => {
  panel(shared);
  expect(screen.getByTestId("call-work")).toHaveTextContent("Only the owner can stop it.");
  expect(screen.queryByTestId("call-stop")).toBeNull();
  expect(screen.queryByTestId("call-back-hq")).toBeNull();
});

test("a local session keeps Stop and Back to HQ", () => {
  panel(local);
  expect(screen.getByTestId("call-stop")).toBeInTheDocument();
  expect(screen.getByTestId("call-back-hq")).toBeInTheDocument();
});
