import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

// The dialog holds the link's ONLY copy once the create answers (#1404 P4). Hermes on #1444:
// closing it while the create is in flight left a live link nobody could ever copy.
const api = vi.hoisted(() => ({
  shares: vi.fn(),
  createShare: vi.fn(),
  revokeShare: vi.fn(),
  editShareGuardrails: vi.fn(),
  editShareCalls: vi.fn(),
  templates: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api,
}));

const { SharePubliclyModal } = await import("./SharePubliclyModal");

const SHARE = {
  share_id: "s1",
  session_key: "codex-api:1",
  kind: "api",
  mode: "view",
  title: "T",
  has_password: false,
  expires_at: null,
  created_at: 1_800_000_000,
  revoked_at: null,
  revoked_reason: null,
  open_count: 0,
  last_opened_at: null,
};

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.shares.mockResolvedValue({ available: true, reason: null, shares: [] });
  api.templates.mockResolvedValue({ templates: [] });
});

test("the dialog can't be dismissed while the create is in flight, then shows the link", async () => {
  let settle!: (v: unknown) => void;
  api.createShare.mockReturnValueOnce(new Promise((r) => (settle = r)));
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <SharePubliclyModal sessionKey="codex-api:1" title="T" agent="Codex — API" onClose={onClose} />
    </MemoryRouter>,
  );
  const create = await screen.findByRole("button", { name: /Create public link/ });
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
  await waitFor(() => expect(api.createShare).toHaveBeenCalledTimes(1));

  // Every way out is shut while the answer is pending.
  expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.mouseDown(screen.getByTestId("share-publicly").parentElement!);
  expect(onClose).not.toHaveBeenCalled();

  await act(async () => settle({ share: SHARE, url: "https://lab.example/p/tok" }));
  expect(await screen.findByTestId("share-url")).toHaveValue("https://lab.example/p/tok");
  // Once it is on screen: a stray click outside still doesn't lose it; Close does close.
  fireEvent.mouseDown(screen.getByTestId("share-publicly").parentElement!);
  expect(onClose).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("a send link is created with the risk accepted; a view link never sends it", async () => {
  api.createShare.mockResolvedValue({ share: SHARE, url: "https://lab.example/p/tok" });
  render(
    <MemoryRouter>
      <SharePubliclyModal sessionKey="codex-api:1" title="T" agent="Codex — API" onClose={vi.fn()} />
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole("radio", { name: /Can send messages/ }));
  expect(screen.getByTestId("share-risk")).toHaveTextContent("saved secret values the agent can see");
  const create = screen.getByRole("button", { name: /Create public link/ });
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
  await waitFor(() => expect(api.createShare).toHaveBeenCalledTimes(1));
  expect(api.createShare.mock.calls[0][0]).toMatchObject({ mode: "send", accept_risk: true });
});

// Guardrails (#2518): the owner's agent-only instructions for a send link.
const TEMPLATE = {
  id: "t1",
  name: "Workshop rules",
  description: "",
  tags: [],
  body: "Only touch {{dir}}. Never read {{token}}.",
  fields: [
    { name: "dir", default: "./workshop" },
    { name: "token", source: "library" },
  ],
  images: [],
  created_at: 1,
  updated_at: 1,
  used_count: 0,
  last_used_at: null,
};

function openDialog() {
  return render(
    <MemoryRouter>
      <SharePubliclyModal sessionKey="codex-api:1" title="T" agent="Codex — API" onClose={vi.fn()} />
    </MemoryRouter>,
  );
}

test("a view link offers no guardrails and sends none", async () => {
  api.createShare.mockResolvedValue({ share: SHARE, url: "https://lab.example/p/tok" });
  openDialog();
  const create = await screen.findByRole("button", { name: /Create public link/ });
  expect(screen.queryByTestId("share-guardrails")).toBeNull();
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
  await waitFor(() => expect(api.createShare).toHaveBeenCalledTimes(1));
  expect(api.createShare.mock.calls[0][0]).not.toHaveProperty("guardrails");
});

test("a send link takes typed guardrails, the default and a template, and sends them", async () => {
  api.templates.mockResolvedValue({ templates: [TEMPLATE] });
  api.createShare.mockResolvedValue({
    share: { ...SHARE, mode: "send", guardrails: "x" },
    url: "https://lab.example/p/tok",
  });
  openDialog();
  await userEvent.click(await screen.findByRole("radio", { name: /Can send messages/ }));
  const field = screen.getByTestId("share-guardrails");
  expect(field).toHaveTextContent("Guardrails for the agent · hidden from visitors");
  expect(field).toHaveTextContent("Guidance for the agent, not a sandbox");
  const text = screen.getByTestId("share-guardrails-text");
  await userEvent.type(text, "Be brief.");
  await userEvent.click(screen.getByTestId("share-guardrails-default"));
  expect((text as HTMLTextAreaElement).value).toMatch(/^Be brief\.\n\n\S/);
  const select = screen.getByTestId("share-guardrails-template");
  await waitFor(() => expect(select).toBeEnabled());
  await userEvent.selectOptions(select, "t1");
  // A field's default fills in; a library variable stays a token (its value never lands here).
  expect((text as HTMLTextAreaElement).value).toMatch(/Only touch \.\/workshop\. Never read \{\{token\}\}\.$/);
  expect(select).toHaveValue("");

  const create = screen.getByRole("button", { name: /Create public link/ });
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
  await waitFor(() => expect(api.createShare).toHaveBeenCalledTimes(1));
  expect(api.createShare.mock.calls[0][0]).toMatchObject({
    mode: "send",
    guardrails: (text as HTMLTextAreaElement).value,
  });
  expect(await screen.findByTestId("share-created")).toHaveTextContent("GUARDRAILS");
});

test("a listed send link's guardrails are edited in its row; a view link has no such action", async () => {
  const send = { ...SHARE, share_id: "s2", mode: "send", guardrails: "Old rules." };
  api.shares.mockResolvedValue({ available: true, reason: null, shares: [SHARE, send] });
  api.editShareGuardrails.mockResolvedValue({ share: { ...send, guardrails: "New rules." } });
  openDialog();
  const rows = await screen.findAllByRole("listitem");
  expect(within(rows[0]).queryByTestId("share-row-guardrails")).toBeNull();
  expect(within(rows[1]).getByTestId("share-row-guarded")).toHaveTextContent("GUARDRAILS");
  await userEvent.click(within(rows[1]).getByTestId("share-row-guardrails"));
  const text = within(rows[1]).getByTestId("share-guardrails-text");
  expect(text).toHaveValue("Old rules.");
  await userEvent.clear(text);
  await userEvent.type(text, "New rules.");
  await userEvent.click(within(rows[1]).getByTestId("share-guardrails-save"));
  await waitFor(() => expect(api.editShareGuardrails).toHaveBeenCalledWith("s2", "New rules."));
  // Saved: the editor closes and the list is read again.
  await waitFor(() => expect(within(rows[1]).queryByTestId("share-guardrails-text")).toBeNull());
  expect(api.shares).toHaveBeenCalledTimes(2);
});

test("a refused guardrails save keeps the editor open with the server's words", async () => {
  const send = { ...SHARE, share_id: "s2", mode: "send", guardrails: "" };
  api.shares.mockResolvedValue({ available: true, reason: null, shares: [send] });
  const { ApiError } = await import("../../lib/api");
  api.editShareGuardrails.mockRejectedValue(new ApiError(409, "this link has ended"));
  openDialog();
  await userEvent.click(await screen.findByTestId("share-row-guardrails"));
  await userEvent.type(screen.getByTestId("share-guardrails-text"), "x");
  await userEvent.click(screen.getByTestId("share-guardrails-save"));
  expect(await screen.findByRole("alert")).toHaveTextContent("this link has ended");
  expect(screen.getByTestId("share-guardrails-text")).toBeInTheDocument();
});

test("a send link can allow calls, off by default, with the cost said", async () => {
  api.createShare.mockResolvedValue({ share: { ...SHARE, mode: "send", allow_calls: true }, url: "https://lab.example/p/tok" });
  openDialog();
  expect(screen.queryByTestId("share-allow-calls")).toBeNull(); // a view link: no switch
  await userEvent.click(await screen.findByRole("radio", { name: /Can send messages/ }));
  const sw = screen.getByTestId("share-allow-calls");
  expect(sw).toHaveAttribute("aria-checked", "false");
  expect(screen.getByText(/A call uses your speech-to-text, text-to-speech and the session's AI/)).toBeInTheDocument();
  await userEvent.click(sw);
  expect(sw).toHaveAttribute("aria-checked", "true");
  const create = screen.getByRole("button", { name: /Create public link/ });
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
  await waitFor(() => expect(api.createShare).toHaveBeenCalledTimes(1));
  expect(api.createShare.mock.calls[0][0]).toMatchObject({ mode: "send", allow_calls: true });
});

test("a send link left with calls off sends no allow_calls", async () => {
  api.createShare.mockResolvedValue({ share: { ...SHARE, mode: "send" }, url: "https://lab.example/p/tok" });
  openDialog();
  await userEvent.click(await screen.findByRole("radio", { name: /Can send messages/ }));
  const create = screen.getByRole("button", { name: /Create public link/ });
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
  await waitFor(() => expect(api.createShare).toHaveBeenCalledTimes(1));
  expect(api.createShare.mock.calls[0][0]).not.toHaveProperty("allow_calls");
});

test("a listed send link's calls switch saves at once; a view link has none", async () => {
  const send = { ...SHARE, share_id: "s2", mode: "send", allow_calls: false };
  api.shares.mockResolvedValue({ available: true, reason: null, shares: [SHARE, send] });
  api.editShareCalls.mockResolvedValue({ share: { ...send, allow_calls: true } });
  openDialog();
  const rows = await screen.findAllByRole("listitem");
  expect(within(rows[0]).queryByTestId("share-row-calls")).toBeNull();
  const sw = within(rows[1]).getByTestId("share-row-calls");
  expect(sw).toHaveAttribute("aria-checked", "false");
  await userEvent.click(sw);
  await waitFor(() => expect(api.editShareCalls).toHaveBeenCalledWith("s2", true));
  await waitFor(() => expect(within(rows[1]).getByTestId("share-row-calls")).toHaveAttribute("aria-checked", "true"));
  expect(within(rows[1]).getByTestId("share-row-calls-chip")).toHaveTextContent("CALLS");
});
