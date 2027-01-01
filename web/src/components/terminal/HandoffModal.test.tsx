import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { ConfigCtx } from "../../app/config";
import { api, ApiError } from "../../lib/api";
import { HandoffModal } from "./HandoffModal";
import rosterFixture from "../../test/roster.fixture.json";
import type { AppConfig, EngineInfo } from "../../types/api";

// Hand-off modal (#597, Phase 1): tiles come from /api/engines' supports_seed_start (the
// server-shared capability source), prepare backs the preview, commit navigates to the
// fresh-launch route. jsdom covers the component logic; the real-browser interaction is
// pinned by web/e2e/handoff.spec.ts.

vi.mock("../../lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../lib/api")>();
  return {
    ApiError: orig.ApiError,
    api: {
      engines: vi.fn(),
      prepareHandoff: vi.fn(),
      commitHandoff: vi.fn(),
      archive: vi.fn(),
      structuredStart: vi.fn(),
    },
  };
});

const mockHandStart = vi.fn();
vi.mock("../structured/startHandoff", () => ({
  handStart: (...a: unknown[]) => mockHandStart(...a),
}));

const mockNavigate = vi.fn();
vi.mock("react-router-dom", async (importOriginal) => {
  const orig = await importOriginal<typeof import("react-router-dom")>();
  return { ...orig, useNavigate: () => mockNavigate };
});

// The roster GENERATED from the manifests (#853 P4) — never a hand-written copy — narrowed to the
// four engines these tests drive: two seed-capable agents, one agent without a seed start, and
// the agentless shell.
const ENGINES = {
  engines: (rosterFixture.engines as EngineInfo[]).filter((e) =>
    ["claude", "codex", "gemini", "shell"].includes(e.id),
  ),
};

const PREPARED = {
  handle: "h-1",
  preview: "# Handoff — continued from a claude session\n[user] do the thing",
  meta: { mode: "quick", turns: 2, bytes: 60, cap: 8192 },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.engines).mockResolvedValue(ENGINES as never);
  vi.mocked(api.prepareHandoff).mockResolvedValue(PREPARED as never);
  vi.mocked(api.archive).mockResolvedValue({
    id: "claude:11111111-1111-1111-1111-111111111111",
    archived: true,
  } as never);
});

function renderModal() {
  return render(
    <MemoryRouter>
      <HandoffModal
        sessionId="claude:11111111-1111-1111-1111-111111111111"
        engine="claude"
        title="Fix the auth race"
        onClose={() => {}}
      />
    </MemoryRouter>,
  );
}

test("renders capability-driven tiles, defaults to a non-source engine, shows the preview", async () => {
  renderModal();
  // shell is never offered; gemini renders disabled with its server-supplied reason.
  const codex = await screen.findByRole("radio", { name: /codex/i });
  await waitFor(() => expect(codex).toHaveAttribute("aria-checked", "true"));
  expect(screen.queryByRole("radio", { name: /shell/i })).toBeNull();
  const gemini = screen.getByRole("radio", { name: /gemini/i });
  expect(gemini).toBeDisabled();
  expect(gemini.textContent).toMatch(/no seed-capable start yet/i);
  // The prepared seed backs the editable preview; both modes are selectable (Phase 2).
  expect(api.prepareHandoff).toHaveBeenCalledWith(
    "claude:11111111-1111-1111-1111-111111111111",
    "codex",
    "quick",
    false,
  );
  const preview = await screen.findByLabelText(/seed preview/i);
  expect(preview).toHaveValue(PREPARED.preview);
  expect(preview).not.toHaveAttribute("readonly");
  expect(screen.getByRole("radio", { name: /ai summary/i })).toBeEnabled();
});

test("switching tiles re-prepares against the new target", async () => {
  renderModal();
  const claude = await screen.findByRole("radio", { name: /claude/i });
  await userEvent.click(claude); // same-engine handoff is allowed
  await waitFor(() =>
    expect(api.prepareHandoff).toHaveBeenLastCalledWith(
      "claude:11111111-1111-1111-1111-111111111111",
      "claude",
      "quick",
      false,
    ),
  );
});

test("confirm commits the handle and navigates to the fresh-launch route", async () => {
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  } as never);
  renderModal();
  const go = await screen.findByRole("button", {
    name: /hand off session|^hand off$/i,
  });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  expect(api.commitHandoff).toHaveBeenCalledWith("h-1", undefined);
  expect(mockNavigate).toHaveBeenCalledWith("/s/codex/new-9", {
    state: { fresh: { cwd: "/repo", bypass: true } },
  });
});

test("prepare failure surfaces the server detail (empty transcript case)", async () => {
  vi.mocked(api.prepareHandoff).mockRejectedValue(
    new ApiError(409, "source transcript is empty — nothing to hand off"),
  );
  renderModal();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/transcript is empty/i);
  const go = screen.getByRole("button", { name: /^hand off$/i });
  expect(go).toBeDisabled();
});

// --- Phase 2 ---------------------------------------------------------------------------

test("AI mode re-prepares in ai mode and surfaces a degrade notice", async () => {
  vi.mocked(api.prepareHandoff).mockResolvedValue({
    ...PREPARED,
    preview: "# Handoff\n## State\nlocal tail instead",
    meta: {
      mode: "quick",
      turns: 2,
      bytes: 30,
      cap: 8192,
      requested_mode: "ai",
      degraded: true,
      notice: "AI review isn't configured — using the local quick tail.",
    },
  } as never);
  renderModal();
  await userEvent.click(
    await screen.findByRole("radio", { name: /ai summary/i }),
  );
  await waitFor(() =>
    expect(api.prepareHandoff).toHaveBeenLastCalledWith(
      "claude:11111111-1111-1111-1111-111111111111",
      "codex",
      "ai",
      false,
    ),
  );
  // The server degraded to quick — the modal says so rather than pretending it's an AI brief.
  expect(
    await screen.findByText(/isn't configured — using the local quick tail/i),
  ).toBeVisible();
});

test("an edited preview is what gets committed", async () => {
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  } as never);
  renderModal();
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "hand-written brief");
  await userEvent.click(screen.getByRole("button", { name: /^hand off$/i }));
  expect(api.commitHandoff).toHaveBeenCalledWith("h-1", "hand-written brief");
});

test("switching target asks before discarding a dirty edit, and honours both answers", async () => {
  renderModal();
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "edit for codex");
  // #703 review: a switch must not silently throw away typed prose.
  await userEvent.click(screen.getByRole("radio", { name: /claude/i }));
  expect(
    await screen.findByRole("alertdialog", { name: /discard your edits/i }),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
  expect(screen.getByLabelText(/seed preview/i)).toHaveValue("edit for codex");
  expect(screen.getByRole("radio", { name: /codex/i })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  // Confirming does switch, and the edit goes with the seed it belonged to.
  await userEvent.click(screen.getByRole("radio", { name: /claude/i }));
  await userEvent.click(
    await screen.findByRole("button", { name: /discard & rebuild/i }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText(/seed preview/i)).toHaveValue(
      PREPARED.preview,
    ),
  );
});

test("a clean preview switches target with no confirmation", async () => {
  renderModal();
  await screen.findByLabelText(/seed preview/i);
  await userEvent.click(screen.getByRole("radio", { name: /claude/i }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await waitFor(() =>
    expect(api.prepareHandoff).toHaveBeenLastCalledWith(
      "claude:11111111-1111-1111-1111-111111111111",
      "claude",
      "quick",
      false,
    ),
  );
});

test("an expired handle re-prepares in place instead of dead-ending", async () => {
  vi.mocked(api.commitHandoff).mockRejectedValue(
    new ApiError(404, "unknown or expired handoff handle"),
  );
  renderModal();
  const go = await screen.findByRole("button", { name: /^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  // The "re-prepared" line is an info NOTICE (role=status), not an alert — so a failed
  // re-prepare can surface its own error instead of being masked (#703 review follow-up).
  expect(
    await screen.findByText(/a fresh seed is being prepared/i),
  ).toBeVisible();
  // A fresh prepare ran (nonce bump), so the retry can't reuse the dead handle.
  await waitFor(() => expect(api.prepareHandoff).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("button", { name: /^hand off$/i })).toBeEnabled();
});

test("renewing an expired handle PRESERVES the user's edited brief (#703 review)", async () => {
  vi.mocked(api.commitHandoff).mockRejectedValueOnce(
    new ApiError(404, "unknown or expired handoff handle"),
  );
  renderModal();
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "brief I typed by hand");
  await userEvent.click(screen.getByRole("button", { name: /^hand off$/i }));
  await screen.findByText(/a fresh seed is being prepared/i);
  await waitFor(() => expect(api.prepareHandoff).toHaveBeenCalledTimes(2));
  // The renewal rebuilt the handle, NOT the user's prose.
  expect(screen.getByLabelText(/seed preview/i)).toHaveValue(
    "brief I typed by hand",
  );
  // …and the retry commits that same text against the fresh handle.
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  } as never);
  await userEvent.click(screen.getByRole("button", { name: /^hand off$/i }));
  expect(api.commitHandoff).toHaveBeenLastCalledWith(
    "h-1",
    "brief I typed by hand",
  );
});

test("an over-cap edit is blocked client-side against the server's meta.cap (#703 review)", async () => {
  vi.mocked(api.prepareHandoff).mockResolvedValue({
    ...PREPARED,
    meta: { ...PREPARED.meta, cap: 64 },
  } as never);
  renderModal();
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "z".repeat(120));
  // The CTA is gated on the SAME cap the server enforces — no silent truncation, and no
  // inviting an edit that commit would reject.
  expect(screen.getByRole("button", { name: /^hand off$/i })).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent(/over the .* KB limit/i);
  expect(api.commitHandoff).not.toHaveBeenCalled();
});

test("every dismissal path is locked while a commit is in flight", async () => {
  let release: (v: unknown) => void = () => {};
  vi.mocked(api.commitHandoff).mockReturnValue(
    new Promise((r) => {
      release = r;
    }) as never,
  );
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <HandoffModal
        sessionId="claude:11111111-1111-1111-1111-111111111111"
        engine="claude"
        title="Fix the auth race"
        onClose={onClose}
      />
    </MemoryRouter>,
  );
  const go = await screen.findByRole("button", { name: /^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  // Commit pending: cancel/close/tiles are disabled and Escape is inert, so a late
  // response can't redirect a user who thought they'd left.
  expect(screen.getByRole("button", { name: /cancel/i })).toBeDisabled();
  expect(
    screen.getByRole("button", { name: /close hand-off/i }),
  ).toBeDisabled();
  expect(screen.getByRole("radio", { name: /codex/i })).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  release({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  });
});

test("a pending discard decision suspends the handoff action (#703 review r3)", async () => {
  renderModal();
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "half-written brief");
  // Open the discard confirmation by asking to switch target…
  await userEvent.click(screen.getByRole("radio", { name: /claude/i }));
  await screen.findByRole("alertdialog", { name: /discard your edits/i });
  // …while it's open, Hand off must NOT commit the handle/target being abandoned.
  const go = screen.getByRole("button", { name: /^hand off$/i });
  expect(go).toBeDisabled();
  await userEvent.click(go);
  expect(api.commitHandoff).not.toHaveBeenCalled();
  // Resolving the decision restores the action.
  await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^hand off$/i })).toBeEnabled(),
  );
});

test("the discard confirmation locks while a commit is in flight (#703 review r3)", async () => {
  let release: (v: unknown) => void = () => {};
  vi.mocked(api.commitHandoff).mockReturnValue(
    new Promise((r) => {
      release = r;
    }) as never,
  );
  renderModal();
  const go = await screen.findByRole("button", { name: /^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go); // commit in flight
  // A switch requested mid-commit can't rebuild the modal underneath the navigation.
  expect(screen.getByRole("radio", { name: /claude/i })).toBeDisabled();
  release({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  });
});

test("a switch DURING an expired-handle renewal still guards the dirty edit (#703 review r4)", async () => {
  // Reproduction: edit → commit 404s → the 2nd prepare is held pending (prep === null) →
  // switch target. The discard guard must still fire even though prep is momentarily null.
  let releasePrepare: (v: unknown) => void = () => {};
  vi.mocked(api.commitHandoff).mockRejectedValueOnce(
    new ApiError(404, "unknown or expired handoff handle"),
  );
  renderModal();
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "authoritative brief");
  // Hold the renewal's prepare pending so prep stays null through the switch.
  vi.mocked(api.prepareHandoff).mockImplementationOnce(
    () =>
      new Promise((res) => {
        releasePrepare = res;
      }) as never,
  );
  await userEvent.click(screen.getByRole("button", { name: /^hand off$/i }));
  await screen.findByText(/a fresh seed is being prepared/i);
  // The 2nd prepare is in flight (prep === null). Switching target must NOT silently drop
  // the brief — the confirmation appears.
  await userEvent.click(screen.getByRole("radio", { name: /claude/i }));
  expect(
    await screen.findByRole("alertdialog", { name: /discard your edits/i }),
  ).toBeVisible();
  // Keeping the edit preserves it and the renewal's target.
  await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
  expect(screen.getByLabelText(/seed preview/i)).toHaveValue(
    "authoritative brief",
  );
  releasePrepare({
    handle: "h-renewed",
    preview: PREPARED.preview,
    meta: PREPARED.meta,
  });
});

test("a FAILED expired-handle renewal surfaces the real error and offers retry (#703 review follow-up)", async () => {
  // Commit 404 → re-prepare, but the re-prepare itself fails. The authoritative prepare
  // error must show (not be masked by the reassuring 'fresh seed' notice), with a retry.
  vi.mocked(api.commitHandoff).mockRejectedValueOnce(
    new ApiError(404, "unknown or expired handoff handle"),
  );
  // First prepare (initial) succeeds; the renewal prepare (2nd call) fails hard.
  vi.mocked(api.prepareHandoff)
    .mockResolvedValueOnce(PREPARED as never)
    .mockRejectedValueOnce(
      new ApiError(422, "target engine unavailable: not installed"),
    );
  renderModal();
  const go = await screen.findByRole("button", { name: /^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  // The real prepare failure shows — NOT the "fresh seed is being prepared" notice.
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/target engine unavailable/i);
  expect(screen.queryByText(/a fresh seed is being prepared/i)).toBeNull();
  // …and a Retry recovers the same selection.
  vi.mocked(api.prepareHandoff).mockResolvedValueOnce(PREPARED as never);
  await userEvent.click(within(alert).getByRole("button", { name: /retry/i }));
  await waitFor(() =>
    expect(screen.getByLabelText(/seed preview/i)).toHaveValue(
      PREPARED.preview,
    ),
  );
  expect(screen.getByRole("button", { name: /^hand off$/i })).toBeEnabled();
});

test("an initial prepare failure offers a retry (#703 review follow-up)", async () => {
  vi.mocked(api.prepareHandoff).mockRejectedValueOnce(
    new ApiError(502, "endpoint blew up"),
  );
  renderModal();
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/endpoint blew up/i);
  vi.mocked(api.prepareHandoff).mockResolvedValueOnce(PREPARED as never);
  await userEvent.click(within(alert).getByRole("button", { name: /retry/i }));
  await waitFor(() =>
    expect(screen.getByLabelText(/seed preview/i)).toHaveValue(
      PREPARED.preview,
    ),
  );
});

test("Escape cancels the discard-confirm first, not the parent modal (#703 review 2586)", async () => {
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <HandoffModal
        sessionId="claude:11111111-1111-1111-1111-111111111111"
        engine="claude"
        title="Fix the auth race"
        onClose={onClose}
      />
    </MemoryRouter>,
  );
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "precious edit");
  await userEvent.click(screen.getByRole("radio", { name: /claude/i })); // opens the confirm
  const confirm = await screen.findByRole("alertdialog", {
    name: /discard your edits/i,
  });
  // Focus moved into the confirm (onto the safe default).
  expect(
    within(confirm).getByRole("button", { name: /keep editing/i }),
  ).toHaveFocus();
  // Escape cancels the CONFIRM, not the whole modal — the edit is preserved.
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByLabelText(/seed preview/i)).toHaveValue("precious edit");
});

test("a backdrop click cancels the discard-confirm first, not the parent (#703 review 2586)", async () => {
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <HandoffModal
        sessionId="claude:11111111-1111-1111-1111-111111111111"
        engine="claude"
        title="Fix the auth race"
        onClose={onClose}
      />
    </MemoryRouter>,
  );
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "still here");
  await userEvent.click(screen.getByRole("radio", { name: /claude/i }));
  const dialog = await screen.findByRole("dialog");
  await screen.findByRole("alertdialog");
  // The backdrop is the dialog's parent; a mousedown on it (outside the dialog) dismisses.
  fireEvent.mouseDown(dialog.parentElement as Element);
  expect(screen.queryByRole("alertdialog")).toBeNull(); // confirm cancelled
  expect(onClose).not.toHaveBeenCalled(); // parent NOT closed
  expect(screen.getByLabelText(/seed preview/i)).toHaveValue("still here");
});

test("a commit that resolves after the modal unmounts does not navigate (#703 review 2586)", async () => {
  let release: (v: unknown) => void = () => {};
  vi.mocked(api.commitHandoff).mockReturnValue(
    new Promise((r) => {
      release = r;
    }) as never,
  );
  const { unmount } = render(
    <MemoryRouter>
      <HandoffModal
        sessionId="claude:11111111-1111-1111-1111-111111111111"
        engine="claude"
        title="Fix the auth race"
        onClose={() => {}}
      />
    </MemoryRouter>,
  );
  const go = await screen.findByRole("button", { name: /^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go); // commit in flight
  unmount(); // browser Back / external route change tears the modal down
  release({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  });
  await Promise.resolve();
  // The stale continuation must NOT override the user's newer location.
  expect(mockNavigate).not.toHaveBeenCalled();
});

// --- source reference (#716) ---------------------------------------------------------------
// The transcript locator is opt-in. Because it changes the GENERATED seed, the flag has to key
// the prepared result and the edit exactly like target/mode do — otherwise a toggle can leave a
// stale handle on screen or silently discard typed prose.

/** Archive is on by default (#1274) and makes the source reference unavailable, so the
 *  reference tests turn it off first. */
async function uncheckArchive() {
  await userEvent.click(
    screen.getByRole("checkbox", { name: /archive current session after handoff/i }),
  );
}

test("toggling the source reference re-prepares with the flag set", async () => {
  renderModal();
  await screen.findByLabelText(/seed preview/i);
  await uncheckArchive();
  const opt = screen.getByRole("checkbox", {
    name: /reference the source session/i,
  });
  expect(opt).not.toBeChecked(); // opt-in: off by default
  await userEvent.click(opt);
  await waitFor(() =>
    expect(api.prepareHandoff).toHaveBeenLastCalledWith(
      "claude:11111111-1111-1111-1111-111111111111",
      "codex",
      "quick",
      true,
    ),
  );
  expect(opt).toBeChecked();
});

test("the extra privacy disclosure appears only while the source reference is on", async () => {
  renderModal();
  await screen.findByLabelText(/seed preview/i);
  await uncheckArchive();
  expect(screen.queryByText(/a local path that can reveal/i)).toBeNull();
  await userEvent.click(
    screen.getByRole("checkbox", { name: /reference the source session/i }),
  );
  expect(
    await screen.findByText(/a local path that can reveal/i),
  ).toBeVisible();
  expect(
    screen.getByText(/no transcript contents are included/i),
  ).toBeVisible();
});

test("a late prepare for the previous flag value cannot overwrite the current preview", async () => {
  // Rapid toggle: the OFF request resolves after the ON one. Keyed results mean the stale
  // response is dropped rather than repainting the preview with the wrong seed.
  let resolveOff!: (v: unknown) => void;
  vi.mocked(api.prepareHandoff).mockImplementation((_s, _t, _m, ref) =>
    ref
      ? (Promise.resolve({
          ...PREPARED,
          handle: "h-on",
          preview: "WITH LOCATOR",
        }) as never)
      : (new Promise((res) => {
          resolveOff = res;
        }) as never),
  );
  renderModal();
  const opt = await screen.findByRole("checkbox", {
    name: /reference the source session/i,
  });
  await uncheckArchive();
  await userEvent.click(opt); // → ON, resolves immediately
  await waitFor(() =>
    expect(screen.getByLabelText(/seed preview/i)).toHaveValue("WITH LOCATOR"),
  );
  // The earlier OFF request lands late; it belongs to a key nobody is showing any more.
  resolveOff({ ...PREPARED, handle: "h-off", preview: "STALE NO LOCATOR" });
  await waitFor(() =>
    expect(screen.getByLabelText(/seed preview/i)).toHaveValue("WITH LOCATOR"),
  );
});

test("toggling the source reference asks before discarding a dirty edit", async () => {
  renderModal();
  const preview = await screen.findByLabelText(/seed preview/i);
  await uncheckArchive();
  await userEvent.clear(preview);
  await userEvent.type(preview, "hand-written brief");
  await userEvent.click(
    screen.getByRole("checkbox", { name: /reference the source session/i }),
  );
  expect(
    await screen.findByRole("alertdialog", { name: /discard your edits/i }),
  ).toBeVisible();
  // Keeping the edit also keeps the toggle where it was — the switch never happened.
  await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
  expect(screen.getByLabelText(/seed preview/i)).toHaveValue(
    "hand-written brief",
  );
  expect(
    screen.getByRole("checkbox", { name: /reference the source session/i }),
  ).not.toBeChecked();
});

// --- archive the source after handoff (#1274) ------------------------------------------------
// The checkbox is on by default and fires the existing archive route after a successful commit.
// It is best-effort (a refusal never blocks the navigation) and mutually exclusive with the
// source reference (archiving can move the transcript the reference points at).

function archiveBox() {
  return screen.getByRole("checkbox", {
    name: /archive current session after handoff/i,
  });
}

test("archive after handoff is on by default, and the source reference is unavailable", async () => {
  renderModal();
  await screen.findByLabelText(/seed preview/i);
  expect(archiveBox()).toBeChecked();
  const ref = screen.getByRole("checkbox", {
    name: /reference the source session/i,
  });
  expect(ref).toBeDisabled();
  expect(screen.getByText(/not available while archiving/i)).toBeVisible();
});

test("a handoff with archive checked archives the source, at commit not launch", async () => {
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  } as never);
  renderModal();
  const go = await screen.findByRole("button", { name: /^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  expect(api.archive).toHaveBeenCalledWith(
    "claude:11111111-1111-1111-1111-111111111111",
  );
  // The commit only mints/binds the target; its launch happens after navigation, so the
  // archive firing here pins the commit-not-launch decision.
  expect(vi.mocked(api.archive).mock.invocationCallOrder[0]).toBeLessThan(
    mockNavigate.mock.invocationCallOrder[0],
  );
  expect(mockNavigate).toHaveBeenCalledWith("/s/codex/new-9", {
    state: { fresh: { cwd: "/repo", bypass: true } },
  });
});

test("unchecking archive leaves the source session alone", async () => {
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  } as never);
  renderModal();
  await screen.findByLabelText(/seed preview/i);
  await userEvent.click(archiveBox()); // off
  expect(archiveBox()).not.toBeChecked();
  const go = await screen.findByRole("button", { name: /^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  expect(api.archive).not.toHaveBeenCalled();
  expect(mockNavigate).toHaveBeenCalledWith("/s/codex/new-9", {
    state: { fresh: { cwd: "/repo", bypass: true } },
  });
});

test("a refused archive (mission-owned / background agent) does not block the handoff", async () => {
  // A mission reservation (#846), a live background Claude agent (#631) or an unresolvable
  // runtime key (#994) refuses the archive (409/503). The handoff already succeeded, so the
  // operator still navigates; the source is archived from its row menu instead.
  vi.mocked(api.archive).mockRejectedValue(
    new ApiError(409, "session is a running background agent — not archivable"),
  );
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: "codex:new-9",
    engine: "codex",
    native: "new-9",
    cwd: "/repo",
  } as never);
  renderModal();
  const go = await screen.findByRole("button", { name: /^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  await waitFor(() =>
    expect(mockNavigate).toHaveBeenCalledWith("/s/codex/new-9", {
      state: { fresh: { cwd: "/repo", bypass: true } },
    }),
  );
});

test("checking archive with a dirty reference asks first, and Keep editing leaves it off", async () => {
  renderModal();
  await screen.findByLabelText(/seed preview/i);
  await uncheckArchive(); // reference now available
  await userEvent.click(
    screen.getByRole("checkbox", { name: /reference the source session/i }),
  );
  // The reference re-prepare swaps the textarea out; edit the NEW one.
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "keep me");
  // Turning archive back on clears the reference (its seed changes), so the dirty-edit
  // guard must fire — same atomic switch as a target/mode change.
  await userEvent.click(archiveBox());
  expect(
    await screen.findByRole("alertdialog", { name: /discard your edits/i }),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
  expect(archiveBox()).not.toBeChecked(); // the switch never happened
  expect(
    screen.getByRole("checkbox", { name: /reference the source session/i }),
  ).toBeChecked();
  expect(screen.getByLabelText(/seed preview/i)).toHaveValue("keep me");
});

test("Discard & rebuild turns archive on and clears the source reference", async () => {
  renderModal();
  await screen.findByLabelText(/seed preview/i);
  await uncheckArchive();
  await userEvent.click(
    screen.getByRole("checkbox", { name: /reference the source session/i }),
  );
  const preview = await screen.findByLabelText(/seed preview/i);
  await userEvent.clear(preview);
  await userEvent.type(preview, "rebuild me");
  await userEvent.click(archiveBox());
  await userEvent.click(
    await screen.findByRole("button", { name: /discard & rebuild/i }),
  );
  await waitFor(() => expect(archiveBox()).toBeChecked());
  expect(
    screen.getByRole("checkbox", { name: /reference the source session/i }),
  ).not.toBeChecked();
  await waitFor(() =>
    expect(api.prepareHandoff).toHaveBeenLastCalledWith(
      "claude:11111111-1111-1111-1111-111111111111",
      "codex",
      "quick",
      false,
    ),
  );
});

// ---- the stored default agent (#1128) ---------------------------------------------------------------

function renderWithDefault(defaultEngine: string) {
  vi.mocked(api.engines).mockResolvedValue({
    engines: (rosterFixture.engines as EngineInfo[]).filter((e) =>
      ["claude", "codex", "gemini", "kimi", "shell"].includes(e.id),
    ),
  } as never);
  const config = {
    csrf: "x",
    new_session_engines: [],
    terminal_backend: "ws",
    agent_defaults: { default_engine: defaultEngine, bypass: true },
  } as AppConfig;
  return render(
    <ConfigCtx.Provider value={config}>
      <MemoryRouter>
        <HandoffModal
          sessionId="claude:11111111-1111-1111-1111-111111111111"
          engine="claude"
          title="Fix the auth race"
          onClose={() => {}}
        />
      </MemoryRouter>
    </ConfigCtx.Provider>,
  );
}

test("the stored default agent is the default target when it can take a handoff (#1128)", async () => {
  renderWithDefault("kimi");
  const kimi = await screen.findByRole("radio", { name: /kimi/i });
  await waitFor(() => expect(kimi).toHaveAttribute("aria-checked", "true"));
});

test("a config refresh while the dialog is open never swaps the chosen target (Hermes on #1163)", async () => {
  const view = renderWithDefault("kimi");
  const codex = await screen.findByRole("radio", { name: /codex/i });
  await waitFor(() =>
    expect(screen.getByRole("radio", { name: /kimi/i })).toHaveAttribute("aria-checked", "true"),
  );
  await userEvent.click(codex);
  await waitFor(() => expect(codex).toHaveAttribute("aria-checked", "true"));
  const discoveries = vi.mocked(api.engines).mock.calls.length;
  // A Defaults save elsewhere lands: the stored default is now gemini.
  view.rerender(
    <ConfigCtx.Provider
      value={
        {
          csrf: "x",
          new_session_engines: [],
          terminal_backend: "ws",
          agent_defaults: { default_engine: "gemini", bypass: true },
        } as AppConfig
      }
    >
      <MemoryRouter>
        <HandoffModal
          sessionId="claude:11111111-1111-1111-1111-111111111111"
          engine="claude"
          title="Fix the auth race"
          onClose={() => {}}
        />
      </MemoryRouter>
    </ConfigCtx.Provider>,
  );
  await new Promise((r) => setTimeout(r, 50));
  expect(vi.mocked(api.engines).mock.calls.length).toBe(discoveries);
  expect(screen.getByRole("radio", { name: /codex/i })).toHaveAttribute("aria-checked", "true");
});

test.each([
  // Not defaulting to the source is by design, so it is not announced as an unavailable default.
  ["it is the source", "claude", false],
  ["it cannot take a handoff", "gemini", true],
  ["it is not loaded at all", "retired-agent", true],
])(
  "the default target falls back to today's rule when %s, and says so only when it is unavailable (#1128)",
  async (_why, stored, announced) => {
    renderWithDefault(stored);
    const codex = await screen.findByRole("radio", { name: /codex/i });
    await waitFor(() => expect(codex).toHaveAttribute("aria-checked", "true"));
    const notice = screen.queryByText(/your default, .* handoffs use .* until it is/i);
    if (announced) expect(notice).toBeInTheDocument();
    else expect(screen.queryByText(/your default/i)).toBeNull();
  },
);


// --- API targets (#2141) -------------------------------------------------------------------------

const API_NATIVE = "22222222-2222-2222-2222-222222222222";

function renderApi(opts: { bypass?: boolean; ready?: string[]; cannotSkip?: string } = {}) {
  const ready = opts.ready ?? ["codex", "claude-api", "opencode2-api"];
  vi.mocked(api.engines).mockResolvedValue({
    engines: (rosterFixture.engines as EngineInfo[])
      .filter((e) => ["claude", "claude-api", "codex", "opencode2-api", "shell"].includes(e.id))
      .map((e) => ({
        ...e,
        ...(e.id === opts.cannotSkip && e.api ? { api: { ...e.api, can_bypass: false } } : {}),
        supports_seed_start: ready.includes(e.id),
        seed_reason: ready.includes(e.id) ? null : e.seed_reason,
      })),
    families: [
      {
        family: "claude",
        clients: ["claude", "claude-api"],
        interactive_default: { engine: "claude-api", reason: "api_ready" },
        unattended_admitted: [],
        reasons: {},
      },
    ],
  } as never);
  const config = {
    csrf: "x",
    new_session_engines: [],
    terminal_backend: "ws",
    agent_defaults: { default_engine: null, bypass: opts.bypass ?? false },
  } as unknown as AppConfig;
  return render(
    <ConfigCtx.Provider value={config}>
      <MemoryRouter>
        <HandoffModal
          sessionId="claude:11111111-1111-1111-1111-111111111111"
          engine="claude"
          title="Fix the auth race"
          onClose={() => {}}
        />
      </MemoryRouter>
    </ConfigCtx.Provider>,
  );
}

async function handOff() {
  const go = await screen.findByRole("button", { name: /hand off session|^hand off$/i });
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
}

test("a terminal source preselects its own agent's API client (#2141)", async () => {
  renderApi();
  const tile = await screen.findByRole("radio", { name: /^claude-api$/i });
  await waitFor(() => expect(tile).toHaveAttribute("aria-checked", "true"));
  expect(api.prepareHandoff).toHaveBeenCalledWith(
    "claude:11111111-1111-1111-1111-111111111111",
    "claude-api",
    "quick",
    false,
  );
});

test("an API target commits its options, lets the server archive, and opens the session", async () => {
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: `claude-api:${API_NATIVE}`,
    engine: "claude-api",
    native: API_NATIVE,
    cwd: "/repo",
    api: true,
    bypass: false,
    delivery: "sent",
  } as never);
  renderApi();
  const skip = await screen.findByRole("checkbox", { name: /skip permission prompts/i });
  expect(skip).not.toBeChecked(); // the stored default (false) — fail closed
  expect(skip).toBeEnabled();
  await handOff();
  expect(api.commitHandoff).toHaveBeenCalledWith("h-1", undefined, {
    bypass: false,
    archive_source: true,
  });
  expect(api.archive).not.toHaveBeenCalled(); // the server archives once the brief is accepted
  expect(mockHandStart).not.toHaveBeenCalled();
  expect(mockNavigate).toHaveBeenCalledWith(`/s/claude-api/${API_NATIVE}`);
});

test("a skip handoff is started only after the commit answered, like New session (#1339)", async () => {
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: `claude-api:${API_NATIVE}`,
    engine: "claude-api",
    native: API_NATIVE,
    cwd: "/repo",
    api: true,
    bypass: true,
    delivery: "pending_start",
  } as never);
  vi.mocked(api.structuredStart).mockResolvedValue({} as never);
  renderApi({ bypass: true });
  const skip = await screen.findByRole("checkbox", { name: /skip permission prompts/i });
  await waitFor(() => expect(skip).toBeChecked()); // stored default true
  expect(api.structuredStart).not.toHaveBeenCalled();
  await handOff();
  expect(api.commitHandoff).toHaveBeenCalledWith("h-1", undefined, {
    bypass: true,
    archive_source: true,
  });
  expect(api.structuredStart).toHaveBeenCalledWith(`claude-api:${API_NATIVE}`);
  expect(mockHandStart).toHaveBeenCalledWith(`claude-api:${API_NATIVE}`, expect.any(Promise));
  expect(mockNavigate).toHaveBeenCalledWith(`/s/claude-api/${API_NATIVE}`);
});

test("a brief the new session did not take yet keeps the dialog open to hand off again", async () => {
  vi.mocked(api.commitHandoff).mockResolvedValue({
    id: `claude-api:${API_NATIVE}`,
    engine: "claude-api",
    native: API_NATIVE,
    cwd: "/repo",
    api: true,
    delivery: null,
    detail: "the new session did not take the brief yet; hand off again to retry",
  } as never);
  renderApi();
  await handOff();
  expect(await screen.findByText(/did not take the brief yet/i)).toBeInTheDocument();
  expect(mockNavigate).not.toHaveBeenCalled();
});

test("a client that cannot skip shows the row disabled with its reason", async () => {
  renderApi({ cannotSkip: "opencode2-api" });
  const oc2 = await screen.findByRole("radio", { name: /^opencode2-api$/i });
  await userEvent.click(oc2);
  const skip = await screen.findByRole("checkbox", { name: /skip permission prompts/i });
  expect(skip).toBeDisabled();
  expect(skip).not.toBeChecked();
  expect(screen.getByText(/can't skip prompts yet/i)).toBeInTheDocument();
});

test("a console target shows no Permissions row and commits as before", async () => {
  renderApi({ ready: ["codex"] });
  const codex = await screen.findByRole("radio", { name: /^codex$/i });
  await waitFor(() => expect(codex).toHaveAttribute("aria-checked", "true"));
  expect(screen.queryByRole("checkbox", { name: /skip permission prompts/i })).toBeNull();
});

test("a lost API answer freezes the request: options lock and a retry resends it unchanged (Hermes on #2149)", async () => {
  vi.mocked(api.commitHandoff)
    .mockRejectedValueOnce(new TypeError("network down")) // delivered, but the answer was lost
    .mockResolvedValueOnce({
      id: `claude-api:${API_NATIVE}`,
      engine: "claude-api",
      native: API_NATIVE,
      cwd: "/repo",
      api: true,
      delivery: "sent",
    } as never);
  renderApi();
  await handOff();
  expect(await screen.findByText(/retries the same one/i)).toBeInTheDocument();
  // Nothing that shapes the request can change now; no silent re-prepare happened.
  const archive = screen.getByRole("checkbox", { name: /archive current session/i });
  expect(archive).toBeDisabled();
  await userEvent.click(archive); // ignored
  expect(screen.getByRole("checkbox", { name: /skip permission prompts/i })).toBeDisabled();
  expect(screen.getByRole("radio", { name: /^codex$/i })).toBeDisabled();
  expect(screen.getByLabelText(/seed preview/i)).toBeDisabled();
  expect(api.prepareHandoff).toHaveBeenCalledTimes(1);
  await handOff();
  expect(api.commitHandoff).toHaveBeenCalledTimes(2);
  expect(vi.mocked(api.commitHandoff).mock.calls[1]).toEqual(
    vi.mocked(api.commitHandoff).mock.calls[0],
  );
  expect(vi.mocked(api.commitHandoff).mock.calls[1]).toEqual(["h-1", undefined, {
    bypass: false,
    archive_source: true,
  }]);
  expect(mockNavigate).toHaveBeenCalledWith(`/s/claude-api/${API_NATIVE}`);
});

test("an API binding conflict never re-prepares silently; New handoff is the explicit way out", async () => {
  vi.mocked(api.commitHandoff).mockRejectedValueOnce(
    new ApiError(409, "this handoff was already committed with other options"),
  );
  renderApi();
  await handOff();
  expect(await screen.findByText(/already committed with other options/i)).toBeInTheDocument();
  expect(api.prepareHandoff).toHaveBeenCalledTimes(1); // no automatic renewal
  await userEvent.click(screen.getByRole("button", { name: /new handoff/i }));
  await waitFor(() => expect(api.prepareHandoff).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(screen.getByRole("checkbox", { name: /archive current session/i })).toBeEnabled(),
  );
});
