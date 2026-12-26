import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { activateLanguage, resetI18nForTests } from "../../lib/i18n/runtime";
import { TemplatePickerModal } from "../templates/TemplatePickerModal";
import { KeyBar, type KeyAction } from "./KeyBar";
import { SentMessagesModal } from "./SentMessagesModal";

/** A dialog opened from a chip in the key bar's "…" menu hands focus back to the bar's "…"
 *  trigger when it closes: the menu item that opened it is gone by then. The trigger is found by
 *  its `data-keybar-more` marker, so this holds in every language, not only while its label reads
 *  "More keys" (#2614, review on #2815). jsdom lays nothing out: the bar is 100 px and every key
 *  40 px, so two of three keys fold. */

const realOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
const realClient = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 40 });
  Object.defineProperty(Element.prototype, "clientWidth", { configurable: true, get: () => 100 });
});

afterEach(() => {
  if (realOffset) Object.defineProperty(HTMLElement.prototype, "offsetWidth", realOffset);
  if (realClient) Object.defineProperty(Element.prototype, "clientWidth", realClient);
  resetI18nForTests();
});

const KEYS: KeyAction[] = ["one", "two", "three"].map((id) => ({ id, aria: id, title: id, text: id, run: () => {} }));

async function barInGerman() {
  await activateLanguage("de");
  render(<KeyBar actions={KEYS} />);
  // The fold is measured after paint.
  await act(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));
  const more = document.querySelector<HTMLButtonElement>("button[data-keybar-more]");
  expect(more, "the bar folds behind its marked trigger").not.toBeNull();
  expect(more!.getAttribute("aria-label")).not.toBe("More keys");
  return more!;
}

/** The menu item that opened the dialog: removed from the page when the menu closed. */
function goneItem() {
  const item = document.createElement("button");
  document.body.append(item);
  item.remove();
  return item;
}

test("closing Sent messages returns focus to the key bar's trigger in German", async () => {
  const more = await barInGerman();
  const { unmount } = render(
    <SentMessagesModal entries={[]} currentSession={null} onRestore={() => {}} onClose={() => {}} returnFocusTo={goneItem()} />,
  );
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  unmount();
  expect(document.activeElement).toBe(more);
});

test("closing the template picker returns focus to the key bar's trigger in German", async () => {
  const more = await barInGerman();
  const { unmount } = render(
    <TemplatePickerModal onClose={() => {}} onInsert={() => {}} returnFocusTo={goneItem()} />,
  );
  unmount();
  expect(document.activeElement).toBe(more);
});
