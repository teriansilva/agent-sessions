/** Settings → Mission checks (#2534): which forge connector mission checks read through.
 *
 *  The panel no longer asks for a URL or a token — it shows the server's state and links to
 *  Connectors. Pinned: each state's words, the pick whenever there is more than one connector
 *  (and changeable once saved), and that nothing here ever sends a token.
 *
 *  `fixtures/missionChecksForge.json` is the server's real `status()` output for the pick states:
 *  `tests/test_mission_forge.py` proves the producer returns exactly it.
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

import { api } from "../lib/api";
import type { MissionChecksForge, MissionChecksForgeRow } from "../types/api";

import { ForgeSettings } from "./ForgeSettings";
import produced from "./fixtures/missionChecksForge.json";

const refresh = vi.fn();
let cfg: unknown = null;

vi.mock("../app/config", () => ({
  useConfig: () => cfg,
  useConfigRefresh: () => refresh,
}));

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, api: { setPrefs: vi.fn() } };
});

function row(over: Partial<MissionChecksForgeRow> = {}): MissionChecksForgeRow {
  return {
    id: "c_000000000001",
    label: "Forgejo",
    host: "git.example",
    login: "battlelab-hq",
    readable: true,
    read_on: true,
    tested: true,
    used: true,
    ...over,
  };
}

function state(over: Partial<MissionChecksForge> = {}): MissionChecksForge {
  return { state: "ready", connectors: [row()], pick: "", ambiguous_host: "", legacy: null, ...over };
}

function show(block: MissionChecksForge, forge: unknown = null) {
  cfg = { mission_checks_forge: block, forge };
  return render(
    <MemoryRouter>
      <ForgeSettings />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  refresh.mockReset();
  vi.mocked(api.setPrefs).mockReset().mockResolvedValue({} as never);
});

test("ready: names the connector and offers no URL or token field", () => {
  show(state());
  expect(screen.getByText("Forgejo · git.example")).toBeInTheDocument();
  expect(screen.getByText(/connector battlelab-hq · read on · tested/)).toBeInTheDocument();
  expect(screen.getByTestId("mc-forge-open")).toHaveAttribute(
    "href",
    expect.stringContaining("hq-connectors"),
  );
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.querySelector('input[type="password"]')).toBeNull();
});

test("read off: one switch, and the old connection is not used instead", () => {
  show(state({ state: "read_off", connectors: [row({ readable: false, read_on: false })] }));
  expect(screen.getByTestId("mc-forge-row")).toHaveAttribute("data-readable", "false");
  expect(screen.getByTestId("mc-forge-read-off")).toHaveTextContent("not used instead");
});

test("missing: unknown is not failed, and the way out is a connector", () => {
  show(state({ state: "missing", connectors: [] }));
  expect(screen.getByTestId("mc-forge-missing")).toHaveTextContent("forge checks answer “unknown”");
  expect(screen.getByTestId("mc-forge-add")).toHaveTextContent("Add a Forgejo connector");
});

test("ambiguous: a pick among the connectors for that host, saved as its id", async () => {
  show(
    state({
      state: "ambiguous",
      ambiguous_host: "git.example",
      connectors: [
        row({ used: false }),
        row({ id: "c_000000000002", login: "personal-bot", used: false }),
      ],
    }),
  );
  expect(screen.getByTestId("mc-forge-use")).toBeDisabled();
  await userEvent.click(screen.getByRole("radio", { name: /personal-bot/ }));
  await userEvent.click(screen.getByTestId("mc-forge-use"));
  await waitFor(() =>
    expect(api.setPrefs).toHaveBeenCalledWith({ mission_checks: { connector_id: "c_000000000002" } }),
  );
  expect(refresh).toHaveBeenCalled();
});

test("legacy: still used, labelled, and removable without ever sending a token", async () => {
  show(
    state({
      state: "legacy",
      connectors: [],
      legacy: { host: "git.example", owner: "acme", token_set: true, shadowed: false },
    }),
    { enabled: true },
  );
  expect(screen.getByTestId("mc-forge-legacy")).toHaveTextContent("Legacy connection · git.example");
  expect(screen.getByTestId("mc-forge-legacy")).toHaveTextContent("owner acme · stored token");
  await userEvent.click(screen.getByTestId("mc-forge-legacy-remove"));
  await waitFor(() =>
    expect(api.setPrefs).toHaveBeenCalledWith({ forge: { enabled: false, token: null } }),
  );
});

test("a legacy connection a connector shadows says it is no longer read", () => {
  show(
    state({ legacy: { host: "git.example", owner: "", token_set: true, shadowed: true } }),
    { enabled: true },
  );
  expect(screen.getByTestId("mc-forge-legacy-shadowed")).toHaveTextContent("no longer read");
});

test("two forges and no checkout: the producer's needs_pick shows a picker over both", async () => {
  show(produced.two_forges_no_pick as MissionChecksForge);
  expect(screen.getByTestId("mc-forge-needs-pick")).toHaveTextContent("no project checkout");
  const radios = screen.getAllByRole("radio");
  expect(radios).toHaveLength(2);
  expect(radios.every((r) => !(r as HTMLInputElement).checked)).toBe(true);
  expect(screen.getByTestId("mc-forge-use")).toBeDisabled();
  await userEvent.click(screen.getByRole("radio", { name: /git2\.example/ }));
  await userEvent.click(screen.getByTestId("mc-forge-use"));
  await waitFor(() =>
    expect(api.setPrefs).toHaveBeenCalledWith({ mission_checks: { connector_id: "c_00000000000b" } }),
  );
});

test("a saved pick on one host stays changeable to the other connector", async () => {
  show(produced.one_host_picked as MissionChecksForge);
  expect(screen.queryByTestId("mc-forge-needs-pick")).toBeNull();
  const radios = screen.getAllByRole("radio") as HTMLInputElement[];
  expect(radios.map((r) => [r.value, r.checked])).toEqual([
    ["c_00000000000a", false],
    ["c_00000000000b", true],
  ]);
  // Re-saving the saved pick is a no-op, so the button waits for a different choice.
  expect(screen.getByTestId("mc-forge-use")).toBeDisabled();
  await userEvent.click(radios[0]);
  await userEvent.click(screen.getByTestId("mc-forge-use"));
  await waitFor(() =>
    expect(api.setPrefs).toHaveBeenCalledWith({ mission_checks: { connector_id: "c_00000000000a" } }),
  );
});

test("one connector: no picker, nothing to choose", () => {
  show(state());
  expect(screen.queryByTestId("mc-forge-pick")).toBeNull();
});
