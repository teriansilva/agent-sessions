import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { ReadBy } from "./ReadBy";
import type { ReaderRow } from "./receipt";

const words = { list: "Who has read it", bot: "bot", note: (r: ReaderRow) => r.note, more: (n: number) => `and ${n} more` };
const row = (name: string, state: ReaderRow["state"] = "read", bot = false): ReaderRow => ({
  key: name, name, bot, state, note: state === "read" ? "read" : "not read yet", at: null,
});

test("the symbol opens the readers and Escape closes them, keeping the key to itself", () => {
  const outside = vi.fn();
  render(
    <div onKeyDown={outside}>
      <ReadBy state="delivered" label="Read by some" more={2} words={words}
        rows={[row("Jana"), row("Tom", "sent"), row("pixel", "read", true)]} />
    </div>,
  );
  const button = screen.getByRole("button", { name: "Read by some · Who has read it" });
  expect(button).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("list")).toBeNull();
  expect(screen.getByTestId("read-faces")).toHaveTextContent("JP");
  fireEvent.click(button);
  expect(screen.getByRole("list", { name: "Who has read it" })).toHaveTextContent(
    "JanareadTomnot read yetpixelbotreadand 2 more",
  );
  expect(button).toHaveFocus();
  fireEvent.keyDown(button, { key: "Escape" });
  expect(screen.queryByRole("list")).toBeNull();
  expect(button).toHaveFocus();
  expect(outside).not.toHaveBeenCalled(); // a room's Escape must not also stop a bot
  fireEvent.keyDown(button, { key: "Escape" });
  expect(outside).toHaveBeenCalledTimes(1);
});

test("at most three faces, and with nobody to list it is the plain symbol", () => {
  const { rerender } = render(
    <ReadBy state="read" label="Read by everyone" words={words} rows={["Ann", "Bo", "Cy", "Di", "Ed"].map((n) => row(n))} />,
  );
  expect(screen.getByTestId("read-faces")).toHaveTextContent("ABC+2");
  rerender(<ReadBy state="sent" label="Sent" words={words} rows={[]} />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByText("Sent")).toBeInTheDocument();
});
