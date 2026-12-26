import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { newestOnScreen, SEEN_EVERY_MS, SESSION_ROWS, useSeen } from "./useSeen";

/** Ten 100px messages in a 300px box: `scroll` px of them are above it. */
let scroll = 0;
let hidden = false;
const rect = (top: number, height: number) =>
  ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top }) as DOMRect;

beforeEach(() => {
  scroll = 0;
  hidden = false;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const seq = Number(this.dataset.seq);
    return seq ? rect((seq - 1) * 100 - scroll, 100) : rect(0, 300);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Page({ count, report, reader }: { count: number; report: ((n: number) => Promise<unknown>) | null; reader?: string }) {
  const root = useRef<HTMLDivElement>(null);
  useSeen(root, count, report, reader);
  return (
    <div ref={root}>
      {Array.from({ length: count }, (_, i) => (
        <p key={i} data-seq={i + 1}>
          <span data-seq={99}>nested</span>
        </p>
      ))}
    </div>
  );
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

test("reports the newest message whose end is on screen, once, and again only when it moved", async () => {
  const report = vi.fn(async () => undefined);
  render(<Page count={10} report={report} />);
  await pass(200);
  expect(report.mock.calls).toEqual([[3]]); // not 10: those were only fetched
  await pass(SEEN_EVERY_MS * 4);
  expect(report).toHaveBeenCalledTimes(1);
  scroll = 250; // message 5 ends inside, 6 does not
  await pass(SEEN_EVERY_MS + 200);
  expect(report).toHaveBeenLastCalledWith(5);
  scroll = 0; // back up: never backwards
  await pass(SEEN_EVERY_MS * 2);
  expect(report).toHaveBeenCalledTimes(2);
});

test("a hidden tab reports nothing until it is back", async () => {
  hidden = true;
  const report = vi.fn(async () => undefined);
  render(<Page count={2} report={report} />);
  await pass(SEEN_EVERY_MS * 3);
  expect(report).not.toHaveBeenCalled();
  hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  await pass(200);
  expect(report.mock.calls).toEqual([[2]]);
});

test("at most one report per poll however much moves, and a failed one is made again", async () => {
  const report = vi.fn((seq: number): Promise<unknown> => Promise.resolve(seq));
  report.mockRejectedValueOnce(new Error("offline"));
  const { rerender, unmount } = render(<Page count={1} report={report} />);
  await pass(200);
  rerender(<Page count={2} report={report} />);
  rerender(<Page count={3} report={report} />);
  await pass(1_000);
  expect(report.mock.calls).toEqual([[1]]);
  await pass(SEEN_EVERY_MS);
  expect(report.mock.calls).toEqual([[1], [3]]);
  unmount();
  await pass(SEEN_EVERY_MS * 2);
  expect(report).toHaveBeenCalledTimes(2);
});

test("someone who is not recorded reports nothing", async () => {
  render(<Page count={3} report={null} />);
  await pass(SEEN_EVERY_MS * 2);
  expect(vi.getTimerCount()).toBe(0);
});

test("a conversation under a dialog is not read until the dialog is gone", async () => {
  const report = vi.fn(async () => undefined);
  const dialog = document.createElement("div");
  let top: Element | null = dialog;
  document.elementFromPoint = () => top;
  try {
    const { container } = render(<Page count={2} report={report} />);
    await pass(SEEN_EVERY_MS * 2);
    expect(report).not.toHaveBeenCalled();
    top = container.querySelector("p");
    await pass(SEEN_EVERY_MS + 200);
    expect(report.mock.calls).toEqual([[2]]);
  } finally {
    Reflect.deleteProperty(document, "elementFromPoint");
  }
});

test("a late answer to the reader before says nothing about the new one", async () => {
  let answer!: () => void;
  const report = vi.fn((seq: number): Promise<unknown> => Promise.resolve(seq));
  report.mockImplementationOnce(() => new Promise<void>((done) => (answer = done)));
  const { rerender } = render(<Page count={2} report={report} reader="Alex" />);
  await pass(200);
  expect(report.mock.calls).toEqual([[2]]);
  rerender(<Page count={2} report={report} reader="Tom" />);
  await pass(SEEN_EVERY_MS);
  expect(report).toHaveBeenCalledTimes(1); // one at a time
  answer(); // Alex's
  await pass(SEEN_EVERY_MS * 2);
  expect(report.mock.calls).toEqual([[2], [2]]);
  await pass(SEEN_EVERY_MS * 3);
  expect(report).toHaveBeenCalledTimes(2);
});

test("in a session a grouped message counts once it was passed, however long its answer is", () => {
  const { container } = render(
    <section>
      <div data-seq={1}>
        <p data-message>
          asked
        </p>
      </div>
    </section>,
  );
  const root = container; // the section groups them
  const row = root.querySelector<HTMLElement>("[data-seq]")!;
  const message = root.querySelector<HTMLElement>("[data-message]")!;
  row.getBoundingClientRect = () => rect(-50, 2_000); // the answer runs far below the screen
  message.getBoundingClientRect = () => rect(-50, 40);
  expect(newestOnScreen(root)).toBe(0); // a room's rows are direct children only
  expect(newestOnScreen(root, SESSION_ROWS)).toBe(1);
  message.getBoundingClientRect = () => rect(280, 40); // its end is not on screen yet
  expect(newestOnScreen(root, SESSION_ROWS)).toBe(0);
});
