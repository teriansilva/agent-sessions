/** HQ's ONE report back per batch (#2727) as one plain HQ message (#2494 N1/N2): HQ's lead note,
 *  one line per session with its own words quoted and labelled as unchecked, any open question
 *  asked in plain words with its options and the session's recommendation, and nothing to tap:
 *  the Commander replies. */
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, test } from "vitest";

import type { AskBatchReport } from "../../types/api";
import { BatchReport } from "./BatchReport";
import { leadLine, reportPlaces } from "./askReports";
const K1 = "claude:aaaaaaaa-0000-4000-8000-00000000000a";
const K2 = "claude:aaaaaaaa-0000-4000-8000-00000000000b";
const K3 = "claude:aaaaaaaa-0000-4000-8000-00000000000c";

function report(over: Partial<AskBatchReport> = {}): AskBatchReport {
  return {
    event_id: "e".repeat(32),
    for_turn: "t1",
    reason: "all",
    opened_at: 1,
    ts: Math.floor(Date.now() / 1000) - 60,
    more: 0,
    members: [
      {
        key: K1,
        title: "Vermietung",
        state: "done",
        said: "Filed 5 items: deposit account (€1,104.18). <b>not markup</b>",
        said_from: "report",
      },
      { key: K2, title: "Nebenkosten 2026", state: "finished" },
      {
        key: K3,
        title: "Mieterliste",
        state: "asks",
        report_id: "r".repeat(16),
        question: "Remove him now or at the end of the month?",
        options: ["Now", "At the end of the month"],
        recommended: "Now",
        answer: { live: true },
      },
    ],
    ...over,
  };
}

function view(r: AskBatchReport) {
  render(
    <MemoryRouter>
      <BatchReport report={r} textClass="t" open={(key) => <a href={`#${key}`}>Open</a>} />
    </MemoryRouter>,
  );
}

test("one plain message: HQ's note, each session's words as quoted text, labelled as its own", () => {
  view(report());
  expect(screen.getByTestId("ask-batch-lead").textContent).toMatch(
    /^Of the 3 sessions I handed work to, 1 is done, 1 finished its turn,? and 1 has a question for you\.$/,
  );
  const said = screen.getByTestId("ask-batch-said");
  expect(said.textContent).toContain("<b>not markup</b>"); // text, never HTML
  expect(said.tagName).toBe("Q");
  expect(screen.getAllByText(/its own words, unchecked/)).toHaveLength(1);
  expect(screen.getByText(/It did not report\./)).toBeTruthy();
  expect(screen.getAllByRole("link", { name: "Open" })).toHaveLength(3);
});

test("an open question is asked in plain words with the recommendation, and nothing is a button", () => {
  view(report());
  const q = screen.getByTestId("ask-batch-question");
  expect(q.textContent).toContain("Mieterliste asks: Remove him now or at the end of the month?");
  const items = within(screen.getByTestId("ask-batch-options")).getAllByRole("listitem");
  expect(items.map((li) => li.textContent)).toEqual(["Now (it recommends this)", "At the end of the month"]);
  expect(items[0].getAttribute("data-recommended")).toBe("true");
  expect(screen.getByTestId("ask-batch-reply").textContent).toBe(
    "Reply here with your answer and I’ll pass it on.",
  );
  expect(screen.queryAllByRole("button")).toHaveLength(0);
});

test("a question that moved on is a line in the past tense, with no question and no reply line", () => {
  const r = report();
  r.members[2] = { ...r.members[2], answer: { live: false } };
  view(r);
  expect(screen.queryByTestId("ask-batch-question")).toBeNull();
  expect(screen.queryByTestId("ask-batch-reply")).toBeNull();
  expect(screen.getAllByTestId("ask-batch-member")[2].textContent).toContain(
    "Mieterliste asked you something; that question has moved on",
  );
  expect(screen.getByTestId("ask-batch-lead").textContent).toMatch(/and 1 had a question for you\./);
});

test("the time bound says the rest reports later", () => {
  view(
    report({
      reason: "deadline",
      members: [
        { key: K1, title: "Bank export", state: "done" },
        { key: K2, title: "Letters", state: "working" },
      ],
    }),
  );
  expect(screen.getByText(/An hour in: I’ll report the rest when it is done/)).toBeTruthy();
  expect(screen.getAllByTestId("ask-batch-member")[1].textContent).toContain("Letters is still working");
});

test("leadLine and reportPlaces are pure: time order between turns, else its own turn, else last", () => {
  expect(leadLine([{ key: K1, title: "", state: "done" }], 3)).toBe(
    "Of the 4 sessions I handed work to, 1 is done. 3 more are not listed here.",
  );
  const asks = { key: K1, title: "", state: "asks" as const };
  const live = { live: true };
  expect(leadLine([{ ...asks, answer: live }])).toBe("The session I handed work to has a question for you.");
  expect(leadLine([asks])).toBe("The session I handed work to had a question for you.");
  expect(
    leadLine([
      { key: K1, title: "", state: "working" },
      { key: K2, title: "", state: "working" },
    ]),
  ).toBe("Of the 2 sessions I handed work to, 2 are still working.");
  const turns = [
    { id: "t1", at: 100 },
    { id: "t2", at: 200 },
  ];
  const a = report({ event_id: "a".repeat(32), for_turn: "t1", ts: 150 });
  const b = report({ event_id: "b".repeat(32), for_turn: "t1", ts: 250 });
  const c = report({ event_id: "c".repeat(32), for_turn: "t2", ts: 50 });
  const d = report({ event_id: "d".repeat(32), for_turn: "gone", ts: 10 });
  const placed = reportPlaces(turns, [a, b, c, d]);
  expect(placed.get("t1")).toEqual([a]);
  expect(placed.get("t2")).toEqual([b, c]);
  expect(placed.get("")).toEqual([d]);
});
