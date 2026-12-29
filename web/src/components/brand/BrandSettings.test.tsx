/** Settings → Brand's Source field links the white-label guide's licence duties (#2809's
 *  follow-up), but only while the deck is still BattleLab: a renamed deck's docs are its own
 *  (#2551 W1). */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

import { BrandCtx, STOCK_BRAND, type BrandInfo } from "../../app/brand";
import { ConfigReloadCtx } from "../../app/config";
import { api } from "../../lib/api";
import type { BrandEditor } from "../../types/brandEditor";
import { BrandSettings } from "./BrandSettings";

vi.mock("../../lib/api", () => ({
  api: {
    brandEditor: vi.fn(),
    brandPreview: vi.fn(),
    brandBeneath: vi.fn(),
    saveBrand: vi.fn(),
    importBrand: vi.fn(),
    exportBrand: vi.fn(),
  },
  ApiError: class ApiError extends Error {},
}));

const file = { present: false, source: null, type: null, bytes: 0, beneath: false };
function editor(doc: Partial<BrandEditor["document"]> = {}): BrandEditor {
  return {
    document: {
      id: "",
      name: "BattleLab",
      short_name: "BattleLab",
      tagline: "Command & Code",
      links: {
        site: "",
        docs: "",
        support: "",
        source_url: "https://github.com/teriansilva/agent-sessions",
      },
      wording: { style: "battlelab" },
      hq: { generals: true, default_contact: "" },
      ...doc,
    },
    files: { lockup_dark: file, lockup_light: file, mark: file, og: file },
    editable: true,
    managed: false,
    pack_id: "",
    layers: [],
    problem: "",
    limits: {
      name_max: 40,
      tagline_max: 80,
      svg_max_bytes: 262144,
      raster_max_bytes: 2097152,
      brand_max_bytes: 8388608,
      import_max_bytes: 8388608,
      import_max_entries: 64,
    },
  };
}

function renderBrand(live: BrandInfo) {
  render(
    <MemoryRouter>
      <BrandCtx.Provider value={live}>
        <ConfigReloadCtx.Provider value={vi.fn(async () => true)}>
          <BrandSettings />
        </ConfigReloadCtx.Provider>
      </BrandCtx.Provider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.mocked(api.brandPreview).mockReset().mockReturnValue(new Promise(() => {}));
  vi.mocked(api.brandBeneath).mockReset().mockReturnValue(new Promise(() => {}));
});

test("renaming a BattleLab deck links the licence duties beside the Source field", async () => {
  vi.mocked(api.brandEditor).mockReset().mockResolvedValue(editor());
  renderBrand({ ...STOCK_BRAND, edition: "whitelabel" });
  const name = await screen.findByLabelText("Product name");
  expect(screen.queryByTestId("brand-licence-guide")).toBeNull();
  await userEvent.clear(name);
  await userEvent.type(name, "Northwind Ops");
  const link = await screen.findByTestId("brand-licence-guide");
  expect(link).toHaveAttribute(
    "href",
    "https://docs.battlelabos.com/guide/white-label#licence-duties",
  );
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  expect(link).toHaveTextContent("Licence duties");
});

test("a renamed deck shows the Source field without a link to BattleLab's manual", async () => {
  const source = "https://git.northwind.example/ops";
  vi.mocked(api.brandEditor)
    .mockReset()
    .mockResolvedValue(
      editor({
        name: "Northwind Ops",
        short_name: "Northwind",
        links: {
          site: "",
          docs: "https://help.northwind.example/",
          support: "",
          source_url: source,
        },
      }),
    );
  renderBrand({
    ...STOCK_BRAND,
    edition: "whitelabel",
    name: "Northwind Ops",
    short_name: "Northwind",
    links: { site: "", docs: "https://help.northwind.example/", support: "", source },
    attribution: { based_on: true, upstream: "BattleLab" },
  });
  expect(await screen.findByLabelText(/^Source code \(required\)/)).toHaveValue(source);
  expect(screen.queryByTestId("brand-licence-guide")).toBeNull();
});

test("an empty slot shows the default it falls back to: BattleLab's kit and amber, then the name", async () => {
  vi.mocked(api.brandEditor).mockReset().mockResolvedValue(editor());
  renderBrand({ ...STOCK_BRAND, edition: "whitelabel" });
  const dark = await screen.findByTestId("brand-file-lockup_dark");
  // The stock kit's own files stand in, labelled as the default, not as "No file".
  expect(dark.querySelector("img")).not.toBeNull();
  expect(dark).toHaveTextContent("Default");
  expect(dark).not.toHaveTextContent("No file");
  expect(screen.getByTestId("brand-file-mark").querySelector("img")).not.toBeNull();
  expect(screen.getByTestId("brand-file-og").querySelector("img")).toHaveAttribute("src", "/og-image.png");
  // An empty accent shows the accent it uses: the stock amber, the light one the dark one's.
  const darkAccent = screen.getByLabelText("Accent colour, dark mode");
  const lightAccent = screen.getByLabelText("Accent colour, light mode");
  expect(darkAccent).toHaveAttribute("placeholder", "#ffb000");
  expect(lightAccent).toHaveAttribute("placeholder", "#ffb000");
  await userEvent.type(darkAccent, "#2EC4B6");
  expect(lightAccent).toHaveAttribute("placeholder", "#2ec4b6");

  // A renamed brand never falls back to BattleLab's kit: its lockup is its name, and a link
  // preview it doesn't bring is none.
  const name = screen.getByLabelText("Product name");
  await userEvent.clear(name);
  await userEvent.type(name, "Northwind Ops");
  const renamed = screen.getByTestId("brand-file-lockup_dark");
  expect(renamed).toHaveTextContent("Northwind Ops");
  expect(screen.getByTestId("brand-file-og")).toHaveTextContent("No file");
});
