// Not `runtime`: an e2e spec imports this list outside Vite (see `translate.ts`).
import { t } from "../lib/i18n/translate";
import { NEW_PROJECT_PATH, NEW_SESSION_PATH } from "../lib/routes";
import { settingsPath } from "./settingsTabs";

/** First-run setup is four steps (#2624, epic #2603 P3). What used to follow (system size, HQ
 *  contact, Connect HQ, a first project, the tour, launching a session) is listed by
 *  `MORE_SETUP`: each kept its own page. */
export const WIZARD_STEPS = ["security", "agents", "ai", "workflow"] as const;
/** A white-label install's setup (#2636) adds "Your brand" right after Secure. */
export const WHITELABEL_WIZARD_STEPS = ["security", "brand", "agents", "ai", "workflow"] as const;
export type Step = (typeof WHITELABEL_WIZARD_STEPS)[number];
/** In the UI language: read at render, never kept. */
export const STEP_LABEL: Record<Step, string> = {
  get security() { return t("onboarding.step.security"); },
  get brand() { return t("onboarding.step.brand"); },
  get agents() { return t("onboarding.step.agents"); },
  get ai() { return t("onboarding.step.ai"); },
  get workflow() { return t("onboarding.step.workflow"); },
};

/** The setup's steps in this edition. */
export function wizardSteps(edition: string | undefined): readonly Step[] {
  return edition === "whitelabel" ? WHITELABEL_WIZARD_STEPS : WIZARD_STEPS;
}

/** The steps that left the wizard, each with the page it lives on. `to: null` is the tour, which
 *  is an overlay of its own. One list: the overlay renders it and the tests walk it. Its words are
 *  read in the UI language at render. */
export const MORE_SETUP: readonly {
  id: string;
  title: string;
  sub: string;
  where: string;
  to: string | null;
}[] = [
  {
    id: "tour",
    get title() { return t("onboarding.more.tour.title"); },
    get sub() { return t("onboarding.more.tour.sub"); },
    get where() { return t("onboarding.more.tour.where"); },
    to: null,
  },
  {
    id: "contact",
    get title() { return t("onboarding.more.contact.title"); },
    get sub() { return t("onboarding.more.contact.sub"); },
    get where() { return t("onboarding.where.settingsHq"); },
    to: `${settingsPath("ai-hq")}#hq-contact-h`,
  },
  {
    id: "connectors",
    get title() { return t("onboarding.more.connectors.title"); },
    get sub() { return t("onboarding.more.connectors.sub"); },
    get where() { return t("onboarding.where.settingsHq"); },
    to: `${settingsPath("ai-hq")}#hq-connectors`,
  },
  {
    id: "project",
    get title() { return t("onboarding.more.project.title"); },
    get sub() { return t("onboarding.more.project.sub"); },
    get where() { return t("onboarding.where.hqProjects"); },
    to: NEW_PROJECT_PATH,
  },
  {
    id: "session",
    get title() { return t("onboarding.more.session.title"); },
    get sub() { return t("onboarding.more.session.sub"); },
    get where() { return t("onboarding.where.sessions"); },
    to: NEW_SESSION_PATH,
  },
  {
    id: "system",
    get title() { return t("onboarding.more.system.title"); },
    get sub() { return t("onboarding.more.system.sub"); },
    get where() { return t("onboarding.where.settingsResources"); },
    to: settingsPath("resources"),
  },
  {
    id: "analytics",
    get title() { return t("onboarding.more.analytics.title"); },
    get sub() { return t("onboarding.more.analytics.sub"); },
    get where() { return t("onboarding.where.settings"); },
    to: settingsPath("analytics"),
  },
];
