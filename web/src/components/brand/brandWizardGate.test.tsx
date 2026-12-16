import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";

import { api } from "../../lib/api";
import type { AppConfig } from "../../types/api";
import { DISMISSED_KEY, useBrandWizardGate } from "./brandWizardGate";

vi.mock("../../lib/api", () => ({ api: { ackBrandWizard: vi.fn() } }));

const cfg = (over: Partial<AppConfig> = {}) =>
  ({ csrf: "t", terminal_backend: "ws", onboarded: true, brand_wizard_due: true, ...over }) as AppConfig;

type Props = Parameters<typeof useBrandWizardGate>[0];
function gate(over: Partial<Props> = {}) {
  const props: Props = { config: cfg(), setupOpen: false, setupClosedHere: false, refreshConfig: vi.fn(), ...over };
  const hook = renderHook((p: Props) => useBrandWizardGate(p), { initialProps: props });
  return { ...hook, props };
}

beforeEach(() => {
  sessionStorage.clear();
  vi.mocked(api.ackBrandWizard).mockReset().mockResolvedValue({});
});

test("shows when due and nothing else holds the screen", () => {
  expect(gate().result.current.open).toBe(true);
});

test.each([
  ["not due (stock, or acknowledged)", { config: cfg({ brand_wizard_due: false }) }],
  ["a server without the key", { config: cfg({ brand_wizard_due: undefined }) }],
  ["first-run setup is pending", { config: cfg({ onboarded: false }) }],
  ["setup is open", { setupOpen: true }],
  ["setup just closed in this tab (it acknowledged)", { setupClosedHere: true }],
  ["the password change comes first", { config: cfg({ must_change_password: true }) }],
])("stays shut when %s", (_why, over) => {
  expect(gate(over as Partial<Props>).result.current.open).toBe(false);
});

test("closing acknowledges once, then config is re-read", async () => {
  const { result, props } = gate();
  act(() => result.current.close());
  expect(result.current.open).toBe(false);
  expect(api.ackBrandWizard).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(props.refreshConfig).toHaveBeenCalledTimes(1));
  expect(sessionStorage.getItem(DISMISSED_KEY)).toBeNull();
});

test("a failed acknowledgement keeps this tab dismissed; the next load retries instead of showing", async () => {
  vi.mocked(api.ackBrandWizard).mockRejectedValueOnce(new Error("offline"));
  const first = gate();
  act(() => first.result.current.close());
  await waitFor(() => expect(sessionStorage.getItem(DISMISSED_KEY)).toBe("1"));
  expect(first.result.current.open).toBe(false);
  first.unmount();

  // The next load (same tab: a reload keeps session storage): still due on the server.
  const second = gate();
  expect(second.result.current.open).toBe(false);
  await waitFor(() => expect(api.ackBrandWizard).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(second.props.refreshConfig).toHaveBeenCalledTimes(1));
  expect(sessionStorage.getItem(DISMISSED_KEY)).toBeNull();
  second.rerender({ ...second.props });
  expect(api.ackBrandWizard).toHaveBeenCalledTimes(2); // retried once, never in a loop
});

test("the operator menu replays it whatever the pref says", () => {
  const { result } = gate({ config: cfg({ brand_wizard_due: false }) });
  act(() => result.current.replay());
  expect(result.current.open).toBe(true);
  act(() => result.current.close());
  expect(result.current.open).toBe(false);
});
