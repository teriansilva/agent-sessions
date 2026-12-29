/** A room's bot (#2527): the session says it is in a room and links to it; a room a paired
 *  instance hosts (#2597) opens as that host's room, never as a local one. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, test } from "vitest";

import type { StructuredDriver } from "../../types/api";
import { DriverBar, DriverChip, DriverHint } from "./DriverBanner";

const RID = "0123456789abcdef0123456789abcdef";
// A real peer id: lowercase base32 (federation/identity.peer_id), never hex. "a".repeat(32)
// passes a hex check too, which hid #2527's wrong pattern.
const PEER = "id3mzf6b6e53lnobgrpbehb4mddxdhd6";
const driver = { who: "room", generation: 1, can_hand_back: false } as StructuredDriver;

test("a bot in a room hosted here links to /rooms/<id>", () => {
  render(
    <MemoryRouter>
      <DriverChip driver={driver} room={{ id: RID, title: "Checkout", nickname: "pixel" }} />
    </MemoryRouter>,
  );
  const chip = screen.getByTestId("structured-driver");
  expect(chip).toHaveTextContent("In a room · Checkout");
  expect(chip).toHaveAttribute("href", `/rooms/${RID}`);
});

test("a bot in a paired instance's room links to that host's room", () => {
  render(
    <MemoryRouter>
      <DriverBar
        sessionKey="claude-api:1"
        driver={driver}
        room={{ id: `peer/${PEER}/${RID}`, title: "A room on a paired instance", nickname: "scout" }}
        onChanged={() => undefined}
      />
    </MemoryRouter>,
  );
  expect(screen.getByTestId("structured-driver-bar")).toHaveTextContent(
    "hosted by a paired instance; this session runs here and asks before every tool",
  );
  expect(screen.getByTestId("structured-room-link")).toHaveAttribute(
    "href",
    `/rooms/peer/${PEER}/${RID}`,
  );
});

// The plain "you drive it, HQ never did" case says nothing above the composer: its hint sits in
// Properties → Session under the chip.
const mine = { who: "commander", generation: 1, can_hand_back: false } as StructuredDriver;

test("a session you drive that HQ never drove shows no bar above the composer", () => {
  render(
    <MemoryRouter>
      <DriverBar sessionKey="claude-api:1" driver={mine} onChanged={() => undefined} />
    </MemoryRouter>,
  );
  expect(screen.queryByTestId("structured-driver-bar")).toBeNull();
});

test("its Ask HQ to take it over hint renders in Properties, and only for that case", () => {
  const { rerender } = render(<DriverHint driver={mine} />);
  expect(screen.getByTestId("structured-driver-hint")).toHaveTextContent("Ask HQ to take it over.");
  rerender(<DriverHint driver={{ ...mine, can_hand_back: true }} />);
  expect(screen.queryByTestId("structured-driver-hint")).toBeNull();
  rerender(<DriverHint driver={driver} />);
  expect(screen.queryByTestId("structured-driver-hint")).toBeNull();
});

test("the taken-over line stays closed until the driver changes again", async () => {
  localStorage.clear();
  const took = { who: "commander", generation: 3, can_hand_back: true } as StructuredDriver;
  const bar = (d: StructuredDriver) => <DriverBar sessionKey="claude-api:1" driver={d} onChanged={() => undefined} />;
  const { unmount } = render(bar(took));
  await userEvent.click(screen.getByTestId("structured-driver-hide"));
  expect(screen.queryByTestId("structured-driver-bar")).toBeNull();
  unmount();
  const again = render(bar(took));
  expect(screen.queryByTestId("structured-driver-bar")).toBeNull();
  again.rerender(bar({ ...took, generation: 5 }));
  expect(screen.getByTestId("structured-driver-bar")).toBeInTheDocument();
});
