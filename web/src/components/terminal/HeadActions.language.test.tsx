import { render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { HeadActions, type HeadAction } from "./HeadActions";

/** A language switch (#2614) changes every chip's label at once, so the fold is measured again
 *  from the full set: English widths are never kept for German labels, and the reverse. jsdom lays
 *  nothing out, so a chip is 10 px per character of its text and the bar is 300 px. The observer
 *  never fires: only the change of labels can make it measure again. */

const realRO = globalThis.ResizeObserver;
const realOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
const realClient = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return (this.textContent ?? "").length * 10;
    },
  });
  Object.defineProperty(Element.prototype, "clientWidth", { configurable: true, get: () => 300 });
});

afterEach(() => {
  globalThis.ResizeObserver = realRO;
  if (realOffset) Object.defineProperty(HTMLElement.prototype, "offsetWidth", realOffset);
  if (realClient) Object.defineProperty(Element.prototype, "clientWidth", realClient);
});

const actions = (labels: [string, string]): HeadAction[] =>
  (["recap", "handoff"] as const).map((id, i) => ({
    id,
    label: labels[i],
    aria: id,
    title: id,
    icon: null,
    run: () => {},
  }));

const chips = () =>
  Array.from(document.querySelectorAll("[data-head-action]")).map((b) => b.getAttribute("data-head-action"));

function head(labels: [string, string]) {
  return (
    <div>
      <HeadActions
        className="c"
        btnClassName="b"
        labelClassName="l"
        foldInto="external"
        reservePx={0}
        overflowRef={{ current: [] }}
        actions={actions(labels)}
      />
    </div>
  );
}

const SHORT: [string, string] = ["Recap", "Hand off"];
const LONG: [string, string] = ["Zusammenfassung", "Übergabe starten"];

test("labels that grow in the new language fold again", () => {
  const { rerender } = render(head(SHORT));
  expect(chips()).toEqual(["recap", "handoff"]);
  rerender(head(LONG));
  expect(chips()).toEqual(["recap"]);
});

test("labels that shrink in the new language come back out of the fold", () => {
  const { rerender } = render(head(LONG));
  expect(chips()).toEqual(["recap"]);
  rerender(head(SHORT));
  expect(chips()).toEqual(["recap", "handoff"]);
});
