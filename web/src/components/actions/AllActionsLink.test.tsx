import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, test } from "vitest";

import { ACTIONS_PATH } from "../../lib/routes";
import { AllActionsLink } from "./AllActionsLink";

function hrefUnder(basename: string): string | null {
  const { unmount } = render(
    <MemoryRouter basename={basename} initialEntries={[`${basename}/mission/automations/new`]}>
      <AllActionsLink />
    </MemoryRouter>,
  );
  const link = screen.getByTestId("see-all-actions");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  const href = link.getAttribute("href");
  unmount();
  return href;
}

test("the link stays inside the app's base behind the relay", () => {
  expect(hrefUnder("/connect")).toBe(`/connect${ACTIONS_PATH}`);
});

test("at the root it is the plain path", () => {
  expect(hrefUnder("")).toBe(ACTIONS_PATH);
});
