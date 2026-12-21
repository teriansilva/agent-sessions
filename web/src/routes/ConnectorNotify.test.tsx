/** A notify route's form (#2801): the body it saves and the "From" section.
 *
 *  Pinned: every save carries `only` (`null` for Everything, the list for "Only these"), because
 *  a body without the key is how the server recognises a page from an older build; a workflow is
 *  picked by its WORKFLOW id (`made_from.install`) and a hand-built automation by its own id; at
 *  most 20; "Only these" with nothing chosen cannot be saved and says why; a source that no
 *  longer exists, and one whose name the server could not read, are said in words. */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";

import { api } from "../lib/api";
import type { ConnectorInstance, NotifyOnlyEntry } from "../lib/connectors";

import { ConnectorNotify } from "./ConnectorNotify";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return {
    ...actual,
    api: {
      setConnectorNotify: vi.fn(),
      connectorDeliveries: vi.fn(),
      connectorCandidates: vi.fn(),
      automations: vi.fn(),
    },
  };
});

const WID = "02cdbcc4017e08eb"; // a workflow (install) id
const A_WF = "5f0c2e91a7b3d684"; // the automation that workflow set up
const A1 = "9b05c83b47d2471c"; // an automation built by hand

const AUTOMATIONS = [
  {
    id: A_WF,
    name: "Watch a price",
    made_from: { kind: "workflow_gallery", item: "watch", title: "Watch", install: WID, at: 1 },
  },
  { id: A1, name: "Nightly backup check", made_from: null },
];

function inst(only: NotifyOnlyEntry[] | null = null): ConnectorInstance {
  return {
    id: "c_111111111111",
    manifest_id: "telegram",
    origin: "https://api.telegram.org",
    status: "ready",
    token_set: true,
    generation: 2,
    tested_generation: 2,
    tested: { login: "hq_bot", repos: 0, at: 1 },
    last_test: { generation: 2, ok: true, code: null, at: 1 },
    enabled: { read: false },
    recipients: [{ id: "4211", label: "Commander", kind: "private chat" }],
    notify: {
      enabled: true,
      destination: "4211",
      identity: { id: "4211", label: "Commander", member: "" },
      classes: ["needs you", "automation failed"],
      window_s: 60,
      quiet: null,
      cap_per_hour: 20,
      include_line: false,
      audience: "private",
      only,
      since: 1,
      off: null,
    },
    notify_ok: true,
    notify_why: null,
    created_at: 1,
  };
}

const onChanged = vi.fn(async () => {});

function show(i: ConnectorInstance) {
  return render(
    <ConnectorNotify inst={i} adapter="telegram-bot" connector="Telegram" busy={false} onChanged={onChanged} />,
  );
}

const save = () => screen.getByTestId("connector-notify-save");
const body = () => vi.mocked(api.setConnectorNotify).mock.calls.at(-1)![1];

async function add(user: ReturnType<typeof userEvent.setup>, name: string) {
  const pick = screen.getByTestId("connector-notify-source-pick");
  await waitFor(() => expect(pick).toBeEnabled());
  await user.selectOptions(pick, name);
  await user.click(screen.getByTestId("connector-notify-source-add"));
}

beforeEach(() => {
  onChanged.mockClear();
  vi.mocked(api.setConnectorNotify).mockReset().mockResolvedValue({} as never);
  vi.mocked(api.connectorDeliveries).mockReset().mockResolvedValue({ deliveries: [] });
  vi.mocked(api.automations).mockReset().mockResolvedValue({ automations: AUTOMATIONS } as never);
});

test("Everything is saved as `only: null`, never as a body without the key", async () => {
  const user = userEvent.setup();
  show(inst());
  expect(screen.getByRole("radio", { name: "Everything" })).toBeChecked();
  await user.click(save());
  await waitFor(() => expect(api.setConnectorNotify).toHaveBeenCalledTimes(1));
  expect(body()).toEqual({
    enabled: true,
    destination_id: "4211",
    classes: ["needs you", "automation failed"],
    window_s: 60,
    quiet: null,
    cap_per_hour: 20,
    include_line: false,
    only: null,
  });
  expect("only" in body()).toBe(true);
  // A route that carries everything never asks for the automations list.
  expect(api.automations).not.toHaveBeenCalled();
});

test("a workflow is picked by its workflow id, a hand-built automation by its own", async () => {
  const user = userEvent.setup();
  show(inst());
  await user.click(screen.getByRole("radio", { name: /^Only these/ }));
  const pick = screen.getByTestId("connector-notify-source-pick");
  await waitFor(() => expect(pick).toBeEnabled());
  // Offered by name, under its kind; the workflow's automation is not offered a second time.
  expect(within(pick).getAllByRole("option").map((o) => o.textContent)).toEqual([
    "Add a workflow or an automation…",
    "Watch a price",
    "Nightly backup check",
  ]);
  expect(within(pick).getByRole("group", { name: "Workflows" })).toHaveTextContent("Watch a price");
  // Choosing in the select changes nothing by itself: Add does.
  await user.selectOptions(pick, "Watch a price");
  expect(screen.queryAllByTestId("connector-notify-source")).toHaveLength(0);
  await user.click(screen.getByTestId("connector-notify-source-add"));
  expect(pick).toHaveFocus();
  await add(user, "Nightly backup check");
  const rows = screen.getAllByTestId("connector-notify-source");
  expect(rows.map((r) => r.textContent)).toEqual([
    "WorkflowWatch a priceRemove",
    "AutomationNightly backup checkRemove",
  ]);
  // A chosen source is no longer offered.
  expect(within(pick).getAllByRole("option")).toHaveLength(1);
  expect(pick).toHaveTextContent("Nothing more to add");
  await user.click(save());
  await waitFor(() => expect(api.setConnectorNotify).toHaveBeenCalledTimes(1));
  expect(body().only).toEqual([
    { kind: "workflow", id: WID },
    { kind: "automation", id: A1 },
  ]);
});

test("the list a route already has is saved as it is, names never sent", async () => {
  const user = userEvent.setup();
  show(inst([{ kind: "workflow", id: WID, name: "Watch a price" }]));
  expect(screen.getByRole("radio", { name: /^Only these/ })).toBeChecked();
  await user.click(save());
  await waitFor(() => expect(api.setConnectorNotify).toHaveBeenCalledTimes(1));
  expect(body().only).toEqual([{ kind: "workflow", id: WID }]);
  // Back to Everything is said as null.
  await user.click(screen.getByRole("radio", { name: "Everything" }));
  await user.click(save());
  await waitFor(() => expect(api.setConnectorNotify).toHaveBeenCalledTimes(2));
  expect(body().only).toBeNull();
});

test("Only these with nothing chosen can't be saved, and the page says why", async () => {
  const user = userEvent.setup();
  show(inst([{ kind: "automation", id: A1, name: "Nightly backup check" }]));
  expect(save()).toBeEnabled();
  expect(screen.queryByTestId("connector-notify-save-why")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Remove Automation: Nightly backup check" }));
  expect(screen.queryAllByTestId("connector-notify-source")).toHaveLength(0);
  // Focus goes to the picker, not to nowhere.
  expect(screen.getByTestId("connector-notify-source-pick")).toHaveFocus();
  expect(save()).toBeDisabled();
  expect(screen.getByTestId("connector-notify-save-why")).toHaveTextContent(
    "Choose at least one source, or choose Everything, to save. An empty list is never saved as “everything”.",
  );
  expect(save()).toHaveAccessibleDescription(/Choose at least one source/);
  await user.click(save());
  expect(api.setConnectorNotify).not.toHaveBeenCalled();
  // Everything is a way out, and so is choosing one again.
  await user.click(screen.getByRole("radio", { name: "Everything" }));
  expect(save()).toBeEnabled();
});

test("at most 20 sources: the picker goes off and says so", async () => {
  const twenty: NotifyOnlyEntry[] = Array.from({ length: 20 }, (_, i) => ({
    kind: "automation",
    id: i.toString(16).padStart(16, "0"),
    name: `Automation ${i + 1}`,
  }));
  const user = userEvent.setup();
  show(inst(twenty));
  expect(screen.getAllByTestId("connector-notify-source")).toHaveLength(20);
  expect(screen.getByTestId("connector-notify-source-pick")).toBeDisabled();
  expect(screen.getByTestId("connector-notify-source-add")).toBeDisabled();
  expect(screen.getByTestId("connector-notify-source-full")).toHaveTextContent(
    "20 is the most a connection can name. Remove one to add another.",
  );
  await user.click(save());
  await waitFor(() => expect(api.setConnectorNotify).toHaveBeenCalledTimes(1));
  expect(body().only).toHaveLength(20);
  // One removed: the picker is back (and holds focus), and a 20th can be added but not a 21st.
  await user.click(screen.getByRole("button", { name: "Remove Automation: Automation 1" }));
  expect(screen.queryByTestId("connector-notify-source-full")).toBeNull();
  await waitFor(() => expect(screen.getByTestId("connector-notify-source-pick")).toHaveFocus());
  await add(user, "Watch a price");
  expect(screen.getAllByTestId("connector-notify-source")).toHaveLength(20);
  expect(screen.getByTestId("connector-notify-source-pick")).toBeDisabled();
  // The picker went off with the 20th, so focus is on "Only these", never on nothing.
  expect(screen.getByRole("radio", { name: /^Only these/ })).toHaveFocus();
});

test("a source that no longer exists, and a name that couldn't be read, are said in words", () => {
  show(
    inst([
      { kind: "workflow", id: WID, gone: true },
      { kind: "automation", id: A1, name: "", unknown: true },
    ]),
  );
  const [gone, unknown] = screen.getAllByTestId("connector-notify-source");
  expect(gone).toHaveAttribute("data-state", "gone");
  expect(gone).toHaveTextContent("WorkflowNo longer exists");
  expect(unknown).toHaveAttribute("data-state", "unknown");
  expect(unknown).toHaveTextContent("AutomationName unavailable");
  expect(screen.getByTestId("connector-notify-source-gone")).toHaveTextContent(
    "Chosen sources that no longer exist: 1. Nothing is sent for them.",
  );
  expect(screen.getByTestId("connector-notify-source-unknown")).toBeInTheDocument();
  // Neither is dropped by the page: a save sends both ids back.
  expect(save()).toBeEnabled();
});

test("the automations list that can't be read is said, and can be read again", async () => {
  vi.mocked(api.automations).mockRejectedValueOnce(new Error("down"));
  const user = userEvent.setup();
  show(inst());
  await user.click(screen.getByRole("radio", { name: /^Only these/ }));
  expect(await screen.findByTestId("connector-notify-sources-error")).toHaveTextContent(
    "Couldn’t read your workflows and automations.",
  );
  expect(screen.getByTestId("connector-notify-source-pick")).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Read them again" }));
  await waitFor(() => expect(screen.getByTestId("connector-notify-source-pick")).toBeEnabled());
  expect(screen.queryByTestId("connector-notify-sources-error")).toBeNull();
});

test("the two workflow kinds are offered, off until ticked, each with what a copy holds", async () => {
  const user = userEvent.setup();
  show(inst());
  const trouble = screen.getByRole("checkbox", { name: /^A workflow paused, was stopped or failed/ });
  const finished = screen.getByRole("checkbox", { name: /^A workflow finished a run/ });
  expect(trouble).not.toBeChecked();
  expect(finished).not.toBeChecked();
  expect(
    screen.getByText(
      "Fixed words and the workflow’s name. A pause or a stop is marked resolved when a later run succeeds; a failure is not.",
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByText("One line per finished run. The result itself is never sent; the link opens it."),
  ).toBeInTheDocument();
  await user.click(trouble);
  await user.click(save());
  await waitFor(() => expect(api.setConnectorNotify).toHaveBeenCalledTimes(1));
  expect(body().classes).toEqual(["needs you", "automation failed", "workflow trouble"]);
});
