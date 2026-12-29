/** "Where notifications go" (#2801): the rows and cards are a reading of the connectors answer
 *  the page already holds. Pinned: only connections that send are shown; each kind is "Sent" or
 *  "Not sent" in words; From and Quiet hours per connection; the empty sentence; Change names its
 *  connection and hands back its id. */
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";

import {
  notifyRouteViews,
  type ConnectorInstance,
  type ConnectorManifest,
  type NotifySettings,
} from "../lib/connectors";

import { ConnectorNotifyOverview } from "./ConnectorNotifyOverview";

function manifest(id: string, label: string): ConnectorManifest {
  return {
    id,
    label,
    publisher: "battlelab",
    version: "1",
    category: "messenger",
    adapter: id,
    origin_mode: "fixed",
    fixed_origin: null,
    auth: { kind: "token", scopes: [] },
    capabilities: { read: [], send: ["message"] },
    setup: "",
  };
}
const MANIFESTS = new Map(
  [manifest("telegram", "Telegram"), manifest("matrix", "Matrix"), manifest("smtp", "Mail")].map((m) => [m.id, m]),
);

function inst(id: string, manifestId: string, notify: Partial<NotifySettings> | null): ConnectorInstance {
  return {
    id,
    manifest_id: manifestId,
    origin: "https://example.com",
    status: "ready",
    token_set: true,
    generation: 1,
    tested_generation: 1,
    tested: null,
    last_test: null,
    enabled: { read: false },
    recipients: [{ id: "!team:example.org", label: "Team room", kind: "room" }],
    ...(notify
      ? {
          notify: {
            enabled: true,
            destination: "1",
            identity: null,
            classes: [],
            window_s: 60,
            quiet: null,
            cap_per_hour: 20,
            include_line: false,
            since: 1,
            off: null,
            ...notify,
          },
        }
      : {}),
    created_at: 1,
  };
}

const THREE = [
  inst("c_tg", "telegram", {
    classes: ["needs you", "mission escalation", "automation failed", "hq on its own", "workflow trouble"],
    quiet: { from: "22:00", to: "07:00", tz: "Europe/Berlin" },
  }),
  inst("c_mx", "matrix", {
    audience: "room",
    destination: "!team:example.org",
    classes: ["needs you", "workflow trouble"],
    only: [
      { kind: "workflow", id: "02cdbcc4017e08eb", name: "Watch a price" },
      { kind: "workflow", id: "7e1a90b35cd4f268", gone: true },
      { kind: "automation", id: "9b05c83b47d2471c", name: "Nightly backup check" },
    ],
  }),
  inst("c_off", "smtp", { enabled: false, classes: ["automation failed"] }),
  inst("c_forge", "forgejo", null),
];

test("only connections that send are read, each with its kinds, sources and quiet hours", () => {
  expect(notifyRouteViews(THREE, MANIFESTS)).toEqual([
    {
      id: "c_tg",
      connector: "Telegram",
      audience: "only me",
      sent: ["needs you", "mission escalation", "automation failed", "hq on its own", "workflow trouble"],
      notSent: ["workflow finished"],
      from: "Everything",
      quiet: "22:00–07:00",
    },
    {
      id: "c_mx",
      connector: "Matrix",
      audience: "room · Team room",
      sent: ["needs you", "workflow trouble"],
      notSent: ["mission escalation", "automation failed", "hq on its own", "workflow finished"],
      from: "Only chosen sources (3) · no longer existing: 1",
      quiet: null,
    },
  ]);
});

test("the table: six kinds, then From and Quiet hours, every state a word", () => {
  render(<ConnectorNotifyOverview instances={THREE} manifests={MANIFESTS} onChange={() => {}} />);
  const table = screen.getByTestId("notify-overview-table");
  const rows = within(table)
    .getAllByRole("row")
    .map((r) => [...r.children].map((c) => c.textContent));
  expect(rows).toEqual([
    ["Kind", "Telegramonly me", "Matrixroom · Team room"],
    ["A session needs you", "Sent", "Sent"],
    ["A mission escalation", "Sent", "Not sent"],
    ["An automation failed", "Sent", "Not sent"],
    ["HQ on its own", "Sent", "Not sent"],
    ["A workflow paused, was stopped or failed", "Sent", "Sent"],
    ["A workflow finished a run", "Not sent", "Not sent"],
    ["Fromwhich sources", "Everything", "Only chosen sources (3) · no longer existing: 1"],
    ["Quiet hours", "22:00–07:00", "None"],
    ["Open its form", "Change", "Change"],
  ]);
  // Real headers: a cell is read with its kind and its connection.
  expect(within(table).getAllByRole("columnheader")).toHaveLength(3);
  expect(within(table).getAllByRole("rowheader")).toHaveLength(9);
  expect(screen.getByTestId("notify-overview")).toHaveTextContent("Connections that send: 2.");
});

test("the cards say the same, one per connection", () => {
  render(<ConnectorNotifyOverview instances={THREE} manifests={MANIFESTS} onChange={() => {}} />);
  const cards = screen.getAllByTestId("notify-overview-card").map((c) => c.textContent);
  expect(cards).toEqual([
    "Telegram · only me" +
      "Sent: needs you, mission escalation, automation failed, HQ on its own, workflow paused / stopped / failed" +
      "Not sent: workflow finished" +
      "From: Everything · Quiet 22:00–07:00" +
      "Change",
    "Matrix · room · Team room" +
      "Sent: needs you, workflow paused / stopped / failed" +
      "Not sent: mission escalation, automation failed, HQ on its own, workflow finished" +
      "From: Only chosen sources (3) · no longer existing: 1 · No quiet hours" +
      "Change",
  ]);
});

test("Change names its connection and hands back its id", async () => {
  const onChange = vi.fn();
  const user = userEvent.setup();
  render(<ConnectorNotifyOverview instances={THREE} manifests={MANIFESTS} onChange={onChange} />);
  const table = screen.getByTestId("notify-overview-table");
  await user.click(within(table).getByRole("button", { name: "Change Matrix · room · Team room" }));
  expect(onChange).toHaveBeenCalledWith("c_mx");
  const cards = screen.getByTestId("notify-overview-cards");
  await user.click(within(cards).getByRole("button", { name: "Change Telegram · only me" }));
  expect(onChange).toHaveBeenLastCalledWith("c_tg");
});

test("no connection sends: one sentence, no table and no cards", () => {
  render(<ConnectorNotifyOverview instances={[THREE[2], THREE[3]]} manifests={MANIFESTS} onChange={() => {}} />);
  expect(screen.getByTestId("notify-overview-empty")).toHaveTextContent(
    "No connection sends notifications yet. These settings only control copies sent elsewhere: to send them to Telegram, Matrix or mail, open a connection below and switch on “Send notifications here”.",
  );
  expect(screen.queryByTestId("notify-overview-table")).toBeNull();
  expect(screen.queryByTestId("notify-overview-cards")).toBeNull();
});
