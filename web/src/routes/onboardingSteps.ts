import { NEW_PROJECT_PATH, NEW_SESSION_PATH } from "../lib/routes";
import { settingsPath } from "./settingsTabs";

/** First-run setup is four steps (#2624, epic #2603 P3). What used to follow (system size, HQ
 *  contact, Connect HQ, a first project, the tour, launching a session) is listed by
 *  `MORE_SETUP`: each kept its own page. */
export const WIZARD_STEPS = ["security", "agents", "ai", "workflow"] as const;
/** A white-label install's setup (#2636) adds "Your brand" right after Secure. */
export const WHITELABEL_WIZARD_STEPS = ["security", "brand", "agents", "ai", "workflow"] as const;
export type Step = (typeof WHITELABEL_WIZARD_STEPS)[number];
export const STEP_LABEL: Record<Step, string> = {
  security: "Secure",
  brand: "Your brand",
  agents: "Agents",
  ai: "AI",
  workflow: "First workflow",
};

/** The setup's steps in this edition. */
export function wizardSteps(edition: string | undefined): readonly Step[] {
  return edition === "whitelabel" ? WHITELABEL_WIZARD_STEPS : WIZARD_STEPS;
}

/** The steps that left the wizard, each with the page it lives on. `to: null` is the tour, which
 *  is an overlay of its own. One list: the overlay renders it and the tests walk it. */
export const MORE_SETUP: readonly {
  id: string;
  title: string;
  sub: string;
  where: string;
  to: string | null;
}[] = [
  { id: "tour", title: "Take the tour", sub: "Ten slides on the main surfaces.", where: "Start", to: null },
  {
    id: "contact",
    title: "Choose your HQ contact",
    sub: "The General who briefs you. Needs an AI endpoint.",
    where: "Settings → HQ",
    to: `${settingsPath("ai-hq")}#hq-contact-h`,
  },
  {
    id: "connectors",
    title: "Connect HQ to your services",
    sub: "Mail, chat and storage HQ can look things up in.",
    where: "Settings → HQ",
    to: `${settingsPath("ai-hq")}#hq-connectors`,
  },
  {
    id: "project",
    title: "Create a project",
    sub: "A name and a folder.",
    where: "HQ → Projects",
    to: NEW_PROJECT_PATH,
  },
  {
    id: "session",
    title: "Start a session",
    sub: "Work with an agent yourself.",
    where: "Sessions",
    to: NEW_SESSION_PATH,
  },
  {
    id: "system",
    title: "Session limit for this machine",
    sub: "How many sessions may run at once.",
    where: "Settings → Resources",
    to: settingsPath("resources"),
  },
  {
    id: "analytics",
    title: "Usage analytics",
    sub: "Whether this install reports that it is in use.",
    where: "Settings",
    to: settingsPath("analytics"),
  },
];
