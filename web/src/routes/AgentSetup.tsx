import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AgentSetupFlow, type SetupFrame } from "../components/plugins/AgentSetupFlow";
import { AGENTS_PATH } from "../components/plugins/model";
import { WizardShell } from "../components/wizard/WizardShell";

/** Settings → Agents → Add agent (`/settings/agents/setup/new`). The flow itself is
 *  `AgentSetupFlow` (#1739, one bar since #2619), shared with the setup wizard; this route adds
 *  what only a page has: the URL holds the setup query (so a reload or Back reads the same
 *  operation, never replays it), and `WizardShell` — without a step rail — guards leaving while
 *  something would be lost. */
export default function AgentSetup() {
  const location = useLocation();
  const navigate = useNavigate();
  const replace = useCallback((path: string) => navigate(path, { replace: true }), [navigate]);
  return <AgentSetupFlow search={location.search} onNavigate={replace} exitTo={AGENTS_PATH} frame={PageFrame} />;
}

const NO_STEPS: [] = [];

function PageFrame(f: SetupFrame) {
  return (
    <WizardShell
      kicker="ADD AGENT"
      steps={NO_STEPS}
      current={f.at}
      heading={f.heading}
      leaveGuard={f.dirty}
      leaveTitle={f.leaveTitle}
      leaveMessage={f.leaveMessage}
      leaveConfirmLabel="Leave setup"
    >
      {f.body}
    </WizardShell>
  );
}
