import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { BrandCtx, STOCK_BRAND } from "../../app/brand";
import { api } from "../../lib/api";
import { brandRosterRaw, STOCK_HQ_ROSTER_RAW } from "../../test/hqRoster";
import { HQ_ROSTER_CACHE_KEY, primeHqRoster, useHqRoster } from "./hqRoster";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  return { ...actual, api: { hqContacts: vi.fn() } };
});

function Names() {
  const r = useHqRoster();
  return <span data-testid="names">{r ? r.contacts.map((c) => c.id).join(",") : "none"}</span>;
}

const brand = (hash: string) => ({ ...STOCK_BRAND, hash, edition: "whitelabel" });
const ONLY_SAM = brandRosterRaw([{ id: "c-sam", name: "Sam" }], { generals: false });

beforeEach(() => {
  localStorage.clear();
  vi.mocked(api.hqContacts).mockReset();
  primeHqRoster(null, "unused"); // nothing held for any brand under test
});

afterEach(() => {
  vi.useRealTimers();
  primeHqRoster(STOCK_HQ_ROSTER_RAW);
});

test("a brand's roster is read once and cached under its hash", async () => {
  vi.mocked(api.hqContacts).mockResolvedValue(ONLY_SAM);
  const { rerender } = render(
    <BrandCtx.Provider value={brand("h1")}>
      <Names />
    </BrandCtx.Provider>,
  );
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-sam"));
  expect(JSON.parse(localStorage.getItem(HQ_ROSTER_CACHE_KEY)!).hash).toBe("h1");
  rerender(
    <BrandCtx.Provider value={brand("h1")}>
      <Names />
    </BrandCtx.Provider>,
  );
  expect(api.hqContacts).toHaveBeenCalledTimes(1);
});

test("a returning browser shows the cached roster for the SAME hash at once", () => {
  localStorage.setItem(HQ_ROSTER_CACHE_KEY, JSON.stringify({ hash: "h1", roster: ONLY_SAM }));
  vi.mocked(api.hqContacts).mockReturnValue(new Promise(() => undefined));
  render(
    <BrandCtx.Provider value={brand("h1")}>
      <Names />
    </BrandCtx.Provider>,
  );
  expect(screen.getByTestId("names")).toHaveTextContent("c-sam");
});

test("at boot, another brand's cached roster never shows: nothing until the server answers", async () => {
  localStorage.setItem(HQ_ROSTER_CACHE_KEY, JSON.stringify({ hash: "h1", roster: ONLY_SAM }));
  let answer: (v: unknown) => void = () => undefined;
  vi.mocked(api.hqContacts).mockReturnValue(new Promise((r) => (answer = r)));
  render(
    <BrandCtx.Provider value={brand("h2")}>
      <Names />
    </BrandCtx.Provider>,
  );
  expect(screen.getByTestId("names")).toHaveTextContent("none");
  await act(async () => answer(brandRosterRaw([{ id: "c-ada", name: "Ada" }], { generals: false })));
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-ada"));
});

test("within a page, a new brand hash keeps the held roster until its read lands", async () => {
  vi.mocked(api.hqContacts).mockResolvedValueOnce(ONLY_SAM);
  const { rerender } = render(
    <BrandCtx.Provider value={brand("h1")}>
      <Names />
    </BrandCtx.Provider>,
  );
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-sam"));
  let answer: (v: unknown) => void = () => undefined;
  vi.mocked(api.hqContacts).mockReturnValue(new Promise((r) => (answer = r)));
  rerender(
    <BrandCtx.Provider value={brand("h2")}>
      <Names />
    </BrandCtx.Provider>,
  );
  expect(screen.getByTestId("names")).toHaveTextContent("c-sam"); // no empty frame after a save
  await act(async () => answer(brandRosterRaw([{ id: "c-ada", name: "Ada" }], { generals: false })));
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-ada"));
});

test("a return to an earlier brand hash shows that hash's own roster, never the other one", async () => {
  // Hermes on #2660: A, then B, then A again (an import restoring the earlier pack).
  const ONLY_ADA = brandRosterRaw([{ id: "c-ada", name: "Ada" }], { generals: false });
  vi.mocked(api.hqContacts).mockResolvedValueOnce(ONLY_SAM).mockResolvedValueOnce(ONLY_ADA);
  const at = (hash: string) => (
    <BrandCtx.Provider value={brand(hash)}>
      <Names />
    </BrandCtx.Provider>
  );
  const { rerender } = render(at("hA"));
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-sam"));
  rerender(at("hB"));
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-ada"));
  rerender(at("hA"));
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-sam"));
  expect(api.hqContacts).toHaveBeenCalledTimes(2); // A's roster was held: no third read
});

test("an answer that isn't a roster keeps what is held and tries again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.setItem(HQ_ROSTER_CACHE_KEY, JSON.stringify({ hash: "h1", roster: ONLY_SAM }));
  vi.mocked(api.hqContacts).mockResolvedValueOnce({ detail: "nope" }).mockResolvedValueOnce(
    brandRosterRaw([{ id: "c-ada", name: "Ada" }], { generals: false }),
  );
  render(
    <BrandCtx.Provider value={brand("h1")}>
      <Names />
    </BrandCtx.Provider>,
  );
  await waitFor(() => expect(api.hqContacts).toHaveBeenCalledTimes(1));
  expect(screen.getByTestId("names")).toHaveTextContent("c-sam");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_500);
  });
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-ada"));
});

/** A roster answer that says which brand it was read from, as the server's does (#2660). */
const tagged = (raw: object, hash: string) => ({ ...raw, brand_hash: hash });
const ONLY_ADA = brandRosterRaw([{ id: "c-ada", name: "Ada" }], { generals: false });

function deferred() {
  let resolve: (v: unknown) => void = () => undefined;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

test.each([
  ["A's answer first", ["A", "B"]],
  ["B's answer first", ["B", "A"]],
])(
  "A → B → A before either read lands, %s: A shows its own roster (Hermes on #2660)",
  async (_order, order) => {
    const reads = { A: deferred(), B: deferred() };
    vi.mocked(api.hqContacts).mockReturnValueOnce(reads.A.promise as never).mockReturnValueOnce(reads.B.promise as never);
    const view = (hash: string) => (
      <BrandCtx.Provider value={brand(hash)}>
        <Names />
      </BrandCtx.Provider>
    );
    const { rerender } = render(view("A"));
    rerender(view("B"));
    rerender(view("A"));
    const answers = { A: tagged(ONLY_SAM, "A"), B: tagged(ONLY_ADA, "B") };
    for (const h of order as ("A" | "B")[]) await act(async () => reads[h].resolve(answers[h]));
    await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-sam"));
    expect(api.hqContacts).toHaveBeenCalledTimes(2);
    // B's answer was kept for B: going there shows it without another read.
    rerender(view("B"));
    expect(screen.getByTestId("names")).toHaveTextContent("c-ada");
    expect(api.hqContacts).toHaveBeenCalledTimes(2);
  },
);

test("an answer read from a brand this page has moved off is filed under that brand, and the wanted one is read again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  // Asked for A, but the server had already moved to B when it answered.
  vi.mocked(api.hqContacts)
    .mockResolvedValueOnce(tagged(ONLY_ADA, "B"))
    .mockResolvedValueOnce(tagged(ONLY_SAM, "A"));
  render(
    <BrandCtx.Provider value={brand("A")}>
      <Names />
    </BrandCtx.Provider>,
  );
  await waitFor(() => expect(api.hqContacts).toHaveBeenCalledTimes(1));
  await act(async () => undefined);
  expect(screen.getByTestId("names")).not.toHaveTextContent("c-ada");
  await act(async () => vi.advanceTimersByTime(2_000));
  await waitFor(() => expect(screen.getByTestId("names")).toHaveTextContent("c-sam"));
  expect(api.hqContacts).toHaveBeenCalledTimes(2);
});
