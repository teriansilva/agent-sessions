/** What's new on the Updates card (#1085): bundled notes, and a GitHub link only on stable. */
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";

import { BrandCtx, STOCK_BRAND, type BrandInfo } from "../../app/brand";
import { releaseNotesUrl } from "../../lib/links";
import type { WhatsNewRelease } from "../../whatsnew/releases";

import { UpdateWhatsNew } from "./UpdateWhatsNew";

const RELEASES: WhatsNewRelease[] = [
  {
    version: "0.21.0",
    assetDir: "x",
    slides: [
      {
        id: "intro",
        eyebrow: "Version 0.21",
        title: "Ask answers about missions.",
        body: "b",
        tiles: [{ label: "Ask", text: "missions too", slide: "ask" }],
      },
    ],
  },
];

test("stable links the AVAILABLE release's notes when an update is offered", async () => {
  const onOpen = vi.fn();
  render(
    <UpdateWhatsNew
      channel="stable"
      current="0.20.3"
      available="v0.21.0"
      onOpen={onOpen}
      releases={RELEASES}
    />,
  );
  expect(screen.getByRole("heading", { name: "What's new in 0.21" })).toBeInTheDocument();
  expect(screen.getByText("Ask answers about missions.")).toBeInTheDocument();
  const link = screen.getByTestId("update-release-notes");
  expect(link).toHaveAttribute(
    "href",
    "https://github.com/teriansilva/agent-sessions/releases/tag/v0.21.0",
  );
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await userEvent.click(screen.getByRole("button", { name: /show what's new/i }));
  expect(onOpen).toHaveBeenCalled();
});

test("stable with no update links the installed release", () => {
  render(<UpdateWhatsNew channel="stable" current="0.20.3" available={null} releases={RELEASES} />);
  expect(screen.getByTestId("update-release-notes")).toHaveAttribute(
    "href",
    "https://github.com/teriansilva/agent-sessions/releases/tag/v0.20.3",
  );
});

test("main has no release, so no link — it says why", () => {
  render(
    <UpdateWhatsNew channel="main" current="0.20.3" available="64f301f" releases={RELEASES} />,
  );
  expect(screen.queryByTestId("update-release-notes")).toBeNull();
  expect(screen.getByTestId("update-main-notes")).toHaveTextContent("development branch");
});

test("the shipped build bundles no release notes: no 0.20 summary and nothing to open (#2013)", () => {
  render(<UpdateWhatsNew channel="main" current="0.20.3" available={null} onOpen={vi.fn()} />);
  expect(screen.getByRole("heading", { name: "What's new" })).toBeInTheDocument();
  expect(screen.getByText("No release notes are bundled with this build.")).toBeInTheDocument();
  expect(screen.queryByText(/0\.20/)).toBeNull();
  expect(screen.queryByRole("button", { name: /show what's new/i })).toBeNull();
});

test.each([
  ["v1.2.3", "https://github.com/teriansilva/agent-sessions/releases/tag/v1.2.3"],
  ["1.2.3", "https://github.com/teriansilva/agent-sessions/releases/tag/v1.2.3"],
  ["64f301f", null],
  ["v1.2.3/../../evil", null],
  ["dev", null],
  [null, null],
])("releaseNotesUrl(%s) → %s", (v, want) => {
  expect(releaseNotesUrl(v)).toBe(want);
});

/** A renamed deck (#2551 W1): `brand.links` has no release notes, so absent means hidden. */
const NORTHWIND: BrandInfo = {
  ...STOCK_BRAND,
  name: "Northwind Ops",
  short_name: "Northwind",
  links: { site: "", docs: "", support: "", source: "https://git.northwind.example/ops" },
  attribution: { based_on: true, upstream: "BattleLab" },
  hash: "abc123",
};

function renamed(ui: ReactElement) {
  return render(<BrandCtx.Provider value={NORTHWIND}>{ui}</BrandCtx.Provider>);
}

test("a renamed deck shows no BattleLab notes, button or GitHub link, only what it is based on", () => {
  renamed(
    <UpdateWhatsNew
      channel="stable"
      current="0.24.1"
      available="v0.25.0"
      onOpen={vi.fn()}
      releases={RELEASES}
    />,
  );
  expect(screen.getByTestId("update-based-on")).toHaveTextContent("Based on BattleLab 0.24.");
  expect(screen.queryByText("Ask answers about missions.")).toBeNull();
  expect(screen.queryByRole("button", { name: /show what's new/i })).toBeNull();
  expect(screen.queryByTestId("update-release-notes")).toBeNull();
  expect(screen.queryByRole("heading", { name: /0\.21/ })).toBeNull();
});

test("a renamed deck on main says based on, without a version or the main-channel note", () => {
  renamed(<UpdateWhatsNew channel="main" current="64f301f" available={null} releases={RELEASES} />);
  expect(screen.getByTestId("update-based-on")).toHaveTextContent(/^Based on BattleLab\.$/);
  expect(screen.queryByTestId("update-main-notes")).toBeNull();
});
