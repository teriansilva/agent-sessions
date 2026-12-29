/** A card's Action row and button follow the UI's language (#2614 L2): the server's English words
 *  are shown by the operation's id, and a word with no message (a computed verb, an op a newer
 *  server added) is shown as it was sent. */
import { afterEach, expect, test } from "vitest";
import { activateLanguage, i18n, resetI18nForTests } from "../../lib/i18n/runtime";
import { opWord } from "./opWords";

afterEach(() => resetI18nForTests());

const t = (id: string, values?: Record<string, unknown>) => i18n._(id, values);

test("English shows the server's words; German its own; anything unknown as sent", async () => {
  expect(opWord(t, "session.archive", "label", "Archive")).toBe("Archive");
  expect(opWord(t, "project.delete", "verb", "Delete project")).toBe("Delete project");
  await activateLanguage("de");
  expect(opWord(t, "session.archive", "label", "Archive")).toBe("Archivieren");
  expect(opWord(t, "project.delete", "verb", "Delete project")).toBe("Projekt löschen");
  expect(opWord(t, "session.start", "label", "Start a session")).toBe("Eine Sitzung starten");
  // A verb the server computes has no message.
  expect(opWord(t, "specialist.edit", "verb", "Save as version 3")).toBe("Save as version 3");
  expect(opWord(t, "workflow.install", "verb", "Set up and run now")).toBe("Set up and run now");
  expect(opWord(t, "future.op", "label", "Something new")).toBe("Something new");
  expect(opWord(t, undefined, "label", "Plain")).toBe("Plain");
});
