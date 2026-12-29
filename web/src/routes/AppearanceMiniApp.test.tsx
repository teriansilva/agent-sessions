import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { BrandCtx, STOCK_BRAND } from "../app/brand";
import { MiniApp } from "./AppearanceInterface";

// #2551 (Hermes on #2633): the Appearance miniatures show what each mode would really get.
const BRANDED = {
  ...STOCK_BRAND,
  name: "Acme Ops",
  colors: { dark: { accent: "#2ec4b6" }, light: { accent: "#0f8b80" } },
};

function mini(own: string | null, mode: "dark" | "light", brand = BRANDED) {
  render(
    <BrandCtx.Provider value={brand}>
      <MiniApp mode={mode} own={own} />
    </BrandCtx.Provider>,
  );
  return screen.getByTestId("mini-app");
}

test("an explicit amber over a brand is set inline in each mode, as the app sets it", () => {
  expect(mini("#ffb000", "dark").style.getPropertyValue("--accent")).toBe("#ffb000");
});

test("the opposite mode's miniature derives the operator's accent for its own mode", () => {
  const el = mini("#ffb000", "light");
  expect(el.style.getPropertyValue("--accent")).toBe("#ffb000");
  expect(el.style.getPropertyValue("--accent-text")).toBe("#825e0e"); // amber's light text
});

test("no choice of the operator's own: nothing inline, the brand's sheet styles each mode", () => {
  expect(mini(null, "light").getAttribute("style")).toBeNull();
});

test("on the stock brand the default amber stays the stylesheet's", () => {
  expect(mini("#ffb000", "dark", STOCK_BRAND).getAttribute("style")).toBeNull();
});
