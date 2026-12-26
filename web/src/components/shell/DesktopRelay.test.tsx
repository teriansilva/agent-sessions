import { afterEach, expect, test, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { DesktopRelay } from "./DesktopRelay";
import { api } from "../../lib/api";

afterEach(() => {
  cleanup();
  delete window.battlelabDesktop;
  vi.restoreAllMocks();
});

test("no control or polling in browsers, through the relay, or with a marker alone", () => {
  const read = vi.spyOn(api, "desktopRelay");
  const { rerender } = render(<DesktopRelay desktop />);
  window.battlelabDesktop = { action: vi.fn() };
  rerender(<DesktopRelay desktop={false} />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

test("only the Windows window lists viewers and hands Show login to the host", async () => {
  const action = vi.fn().mockResolvedValue(undefined);
  window.battlelabDesktop = { action };
  vi.spyOn(api, "desktopRelay").mockResolvedValue({ configured: true, online: true, running: true,
    viewers: [{ id: "a".repeat(24), since: 1234 }] });
  render(<DesktopRelay desktop />);
  fireEvent.click(await screen.findByRole("button", { name: /1 connected/ }));
  expect(screen.getByText("Disconnect all (1)")).toBeTruthy();
  fireEvent.click(screen.getByText("Show login"));
  expect(action).toHaveBeenCalledWith("login");
});
