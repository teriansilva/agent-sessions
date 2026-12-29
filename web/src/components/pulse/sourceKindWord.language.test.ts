/** A bell row's source word follows the UI's language (#2614 L2), by the kind the server sends;
 *  the product's own kind and an unknown kind read as sent. */
import { afterEach, expect, test } from "vitest";
import { activateLanguage, i18n, resetI18nForTests } from "../../lib/i18n/runtime";
import type { NotificationSource } from "../../types/api";
import { sourceKindWord } from "./sourceKindWord";

afterEach(() => resetI18nForTests());

const t = (id: string) => i18n._(id);
const src = (kind: string, label: string) => ({ kind, id: "x", name: "n", label }) as unknown as NotificationSource;

test("English as the server says it, German its own", async () => {
  expect(sourceKindWord(t, src("session", "Session"))).toBe("Session");
  expect(sourceKindWord(t, src("instance", "Paired instance"))).toBe("Paired instance");
  await activateLanguage("de");
  expect(sourceKindWord(t, src("session", "Session"))).toBe("Sitzung");
  expect(sourceKindWord(t, src("instance", "Paired instance"))).toBe("Gekoppelte Instanz");
  expect(sourceKindWord(t, src("battlelab", "BattleLab"))).toBe("BattleLab");
  expect(sourceKindWord(t, src("future", "Something"))).toBe("Something");
});
