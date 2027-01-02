import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { CanvasBar } from "./CanvasBar";
import { CANVAS_MAX_BYTES, canvasForMessage, measureCanvas, shareCanvas } from "./hqCanvas";

afterEach(cleanup);

describe("the canvas a message carries", () => {
  it("goes along while it is open, until the operator leaves it out", () => {
    render(<CanvasBar />);
    expect(screen.queryByTestId("ask-canvas")).toBeNull();
    expect(canvasForMessage()).toBeNull();
    let text = "one";
    let close = () => {};
    act(() => void (close = shareCanvas({ name: () => "Flow", text: () => text })));
    expect(screen.getByTestId("ask-canvas")).toHaveTextContent("HQ sees this canvas, with what you haven’t saved");
    text = "two";
    expect(canvasForMessage()).toEqual({ name: "Flow", text: "two" });
    fireEvent.click(screen.getByRole("button", { name: "Leave it out" }));
    expect(screen.getByTestId("ask-canvas")).toHaveTextContent("HQ doesn’t see this canvas");
    act(measureCanvas); // an edit does not bring it back
    expect(canvasForMessage()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Let HQ see it" }));
    expect(canvasForMessage()?.text).toBe("two");
    act(() => close());
    expect(screen.queryByTestId("ask-canvas")).toBeNull();
    expect(canvasForMessage()).toBeNull();
  });

  it("stays out while it is too large, and says so", () => {
    render(<CanvasBar />);
    let text = "é".repeat(CANVAS_MAX_BYTES / 2 + 1);
    let close = () => {};
    act(() => void (close = shareCanvas({ name: () => "Flow", text: () => text })));
    act(() => expect(canvasForMessage()).toBeNull());
    expect(screen.getByTestId("ask-canvas")).toHaveTextContent("too large for a message");
    text = "small";
    act(measureCanvas);
    expect(screen.getByTestId("ask-canvas")).toHaveAttribute("data-state", "sent");
    act(() => close());
  });

  it("belongs to the editor that opened last", () => {
    const a = shareCanvas({ name: () => "A", text: () => "a" });
    const b = shareCanvas({ name: () => "B", text: () => "b" });
    a();
    expect(canvasForMessage()?.name).toBe("B");
    b();
  });
});
