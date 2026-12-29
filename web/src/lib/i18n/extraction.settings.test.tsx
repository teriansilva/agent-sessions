/** L1 batch 4 (#2614, #2814): Settings reads from catalogs. English is pinned where the existing
 *  tests don't reach: plural boundaries in the maintenance cards (where a count keeps the
 *  `toLocaleString()` grouping the old `plural()` helper printed), two counts in one sentence,
 *  and German for the section list, whose labels are getters read when shown. */
import { afterEach, expect, test } from "vitest";
import { SETTINGS_GROUPS, SETTINGS_SECTIONS } from "../../routes/settingsTabs";
import { activateLanguage, resetI18nForTests, t } from "./runtime";

afterEach(() => resetI18nForTests());

const pl = (n: number) => ({ count: n, n: n.toLocaleString() });

test("maintenance counts read one and many, and keep the grouping the old helper printed", () => {
  expect(t("maintenance.archive.none", pl(1))).toBe("No finished missions older than 1 day.");
  expect(t("maintenance.archive.none", pl(30))).toBe("No finished missions older than 30 days.");
  expect(t("maintenance.prune.removed", { ...pl(0), bytes: "0 B" })).toBe("Removed 0 items (0 B freed).");
  expect(t("maintenance.prune.removed", { ...pl(1), bytes: "4 KB" })).toBe("Removed 1 item (4 KB freed).");
  expect(t("maintenance.prune.removed", { ...pl(1234), bytes: "2 MB" })).toBe(
    `Removed ${(1234).toLocaleString()} items (2 MB freed).`,
  );
});

test("a sentence with two counts chooses each count's form on its own", () => {
  expect(t("maintenance.archive.confirm", { ...pl(1), days: 2, daysN: "2" })).toBe(
    "Archive 1 mission older than 2 days?",
  );
  expect(t("maintenance.archive.confirm", { ...pl(2), days: 1, daysN: "1" })).toBe(
    "Archive 2 missions older than 1 day?",
  );
  expect(t("maintenance.run.missionsArchived", { ...pl(1), sessions: 0, sessionsN: "0" })).toBe(
    "Archived 1 mission and 0 sessions.",
  );
});

test("the section list reads the active language each time a label is shown", async () => {
  const label = (id: string) => SETTINGS_SECTIONS.find((s) => s.id === id)!.label;
  const group = (id: string) => SETTINGS_GROUPS.find((g) => g.id === id)!.label;
  expect(label("maintenance")).toBe("Maintenance");
  expect(group("general")).toBe("General");
  await activateLanguage("de");
  expect(label("maintenance")).toBe("Wartung");
  expect(group("general")).toBe("Allgemein");
  expect(t("maintenance.archive.confirm", { ...pl(1), days: 30, daysN: "30" })).toBe(
    "1 Mission archivieren, die älter als 30 Tage ist?",
  );
});
