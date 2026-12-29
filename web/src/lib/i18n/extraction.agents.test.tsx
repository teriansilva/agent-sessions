/** L1 batch 5 (#2614, #2814): Settings → Agents, the HQ settings and the connectors read from
 *  catalogs. Pinned here, where the existing tests don't reach: a status keeps its English
 *  `data-status` marker in every language, and plural boundaries in the connector and agent
 *  copy, with no grouping separator where the old code printed none. */
import { afterEach, expect, test } from "vitest";
import { PROBLEM_STATUS } from "../../components/agents/agentStatus";
import { activateLanguage, resetI18nForTests, t } from "./runtime";

afterEach(() => resetI18nForTests());

test("a status's word follows the language; its marker stays the English word", async () => {
  expect(PROBLEM_STATUS.word).toBe(PROBLEM_STATUS.marker);
  const english = PROBLEM_STATUS.word;
  await activateLanguage("de");
  expect(PROBLEM_STATUS.marker).toBe(english);
  expect(PROBLEM_STATUS.word).not.toBe(english);
});

test("connector and agent counts read one and many", () => {
  expect(t("connectors.notify.roomOk", { count: 1, n: "1" })).toBe("1 person · not encrypted");
  expect(t("connectors.notify.roomOk", { count: 2, n: "2" })).toBe("2 people · not encrypted");
  expect(t("connectors.notify.window.minutes", { count: 1, m: "1" })).toBe("1 minute");
  expect(t("agents.providers.keys", { count: 0, n: "0" })).toBe("0 keys");
  expect(t("agents.providers.keys", { count: 1234, n: "1234" })).toBe("1234 keys");
});

test("with German active the counts read German", async () => {
  await activateLanguage("de");
  expect(t("connectors.notify.roomOk", { count: 1, n: "1" })).toMatch(/^1 Person /);
  expect(t("connectors.notify.roomOk", { count: 3, n: "3" })).toMatch(/^3 Personen /);
});
