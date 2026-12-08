import { render, screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import type { FederationPeer } from "../../lib/federation";
import type { SharedCopies } from "../../lib/secretShares";
import { SharedWithYou } from "./SecretShares";

const peer = (peer_id: string, name: string): FederationPeer => ({
  peer_id, name, state: "trusted", connected: true, refused: false, reachable_by: [], created_at: 1, last_seen_at: 1, revision: 1,
});
const LAB = "a".repeat(32);
const OFFICE = "b".repeat(32);
const copy = (peer_id: string) => ({
  mirror_id: `peer-${peer_id.slice(0, 8)}-${"0".repeat(32)}`, peer_id, grant_id: "G".repeat(22), variable_uid: "0".repeat(32),
  revision: 1, lease_until: 1_900_000_000, state: "live" as const, bindings: [],
});
const show = (copies: SharedCopies) =>
  render(<SharedWithYou copies={copies} peers={[peer(LAB, "Stephan's lab"), peer(OFFICE, "Office box")]} projects={[]} onChanged={() => {}} />);

test("mixed instances: a refused first delivery has its own row beside another instance's copy (Hermes 9476)", () => {
  show({ variables: [copy(OFFICE)], refusals: { [LAB]: { code: "clock_skew", at: 1 } } });
  const refused = screen.getAllByTestId("refusal-row");
  expect(refused).toHaveLength(1);
  expect(refused[0]).toHaveTextContent("From Stephan's lab");
  expect(within(screen.getByTestId("copy-row")).getByText(/From Office box/)).toBeInTheDocument();
  expect(screen.getByTestId("copy-row")).toHaveTextContent("LIVE");
});

test("an instance with copies shows its refusal on its copies, not twice", () => {
  show({ variables: [copy(LAB)], refusals: { [LAB]: { code: "clock_skew", at: 1 } } });
  expect(screen.queryByTestId("refusal-row")).toBeNull();
  expect(screen.getByTestId("copy-row")).toHaveTextContent("CLOCK SKEW");
});

test("once the next frame applies the refusal is gone, and a copy shows live", () => {
  const { rerender } = show({ variables: [], refusals: { [LAB]: { code: "clock_skew", at: 1 } } });
  expect(screen.getByTestId("refusal-row")).toBeInTheDocument();
  rerender(<SharedWithYou copies={{ variables: [copy(LAB)], refusals: {} }} peers={[peer(LAB, "Stephan's lab")]} projects={[]} onChanged={() => {}} />);
  expect(screen.queryByTestId("refusal-row")).toBeNull();
  expect(screen.getByTestId("copy-row")).toHaveTextContent("LIVE");
});
