import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import type { PublicSnapshot, VisitorShare } from "./publicApi";

// The two send refusals the viewer acts on (#2969, release N): by their `code`, whatever the
// detail says (it is translated one release later), and by the English of a server from before
// the codes.
const api = vi.hoisted(() => ({ turn: vi.fn(), share: vi.fn() }));
vi.mock("./publicApi", async (orig) => ({
  ...(await orig<typeof import("./publicApi")>()),
  publicApi: api,
}));

const { PublicError, isBadCsrf, isNameRequired } = await import("./publicApi");
const { Composer } = await import("./Composer");

beforeEach(() => Object.values(api).forEach((f) => f.mockReset()));

const share: VisitorShare = {
  link: "LINK-A",
  kind: "api",
  mode: "send",
  title: "Fix the auth redirect loop",
  expires_at: null,
  name: "Alex",
  name_required: false,
};
const snap = {
  link: "LINK-A",
  revision: 1,
  event_cursor: 1,
  state: "idle",
  active_turn: null,
  turns: [],
  omitted_turns: 0,
  pending_requests: [],
  read_only: false,
  images: false,
  can_send: true,
  mission_held: false,
} as PublicSnapshot;

test("the code decides, in any wording; the old English still does; nothing else does", () => {
  expect(isBadCsrf(new PublicError(403, "Token abgelaufen", { code: "bad_csrf" }))).toBe(true);
  expect(isBadCsrf(new PublicError(403, "bad csrf"))).toBe(true);
  expect(isBadCsrf(new PublicError(403, "forbidden", { code: "name_required" }))).toBe(false);
  expect(isBadCsrf(new PublicError(401, "x", { code: "bad_csrf" }))).toBe(false);
  expect(isNameRequired(new PublicError(403, "Bitte zuerst deinen Namen", { code: "name_required" }))).toBe(true);
  expect(isNameRequired(new PublicError(403, "enter your name first"))).toBe(true);
  expect(isNameRequired(new PublicError(403, "this link is view only"))).toBe(false);
  expect(isNameRequired(new Error("enter your name first"))).toBe(false);
});

test("a coded refusal in another language brings the name form back, then re-reads the link", async () => {
  const onShare = vi.fn();
  const onRecheck = vi.fn(async () => {});
  render(
    <Composer share={share} csrf="c1" snap={snap} onShare={onShare} onSent={vi.fn(async () => {})} onRecheck={onRecheck} refused={() => false} />,
  );
  await userEvent.type(screen.getByLabelText("Message the agent"), "hi");
  api.turn.mockRejectedValueOnce(new PublicError(403, "Gib zuerst deinen Namen ein", { code: "name_required" }));
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(onShare).toHaveBeenCalledWith(expect.objectContaining({ name_required: true })));
  api.turn.mockRejectedValueOnce(new PublicError(403, "Sitzungsschlüssel ungültig", { code: "bad_csrf" }));
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(onRecheck).toHaveBeenCalled());
});
