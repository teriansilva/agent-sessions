/** Sessions → Rooms: an invitation from a paired instance arrives while the list is open. */
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  api: { rooms: vi.fn(async () => ({ rooms: [] })), remoteRooms: vi.fn() },
}));
import { api } from "../lib/api";
import Rooms from "./Rooms";

const remoteRooms = vi.mocked(api.remoteRooms);
afterEach(() => vi.clearAllMocks());

test("an invitation that arrives while the list is open shows without reopening it", async () => {
  remoteRooms.mockResolvedValue({ rooms: [], unsupported: [] });
  render(
    <MemoryRouter>
      <Rooms />
    </MemoryRouter>,
  );
  await screen.findByText("No rooms yet");
  const now = Math.floor(Date.now() / 1000);
  remoteRooms.mockResolvedValue({
    rooms: [
      {
        peer_id: "id3mzf6b6e53lnobgrpbehb4mddxdhd6",
        peer_name: "alpha",
        room_id: "0123456789abcdef0123456789abcdef",
        title: "Checkout redesign",
        nick: "beta",
        expires_at: now + 86400,
        seen_at: now,
        connected: true,
      },
    ],
    unsupported: [],
  });
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  expect(await screen.findByRole("link", { name: "Checkout redesign" })).toBeInTheDocument();
});
