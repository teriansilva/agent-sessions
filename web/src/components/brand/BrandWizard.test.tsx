import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

import { BrandCtx, STOCK_BRAND } from "../../app/brand";
import { ConfigReloadCtx } from "../../app/config";
import { api, ApiError } from "../../lib/api";
import type { BrandEditor } from "../../types/brandEditor";
import BrandWizard from "./BrandWizard";

vi.mock("../../lib/api", () => ({
  api: { brandEditor: vi.fn(), brandPreview: vi.fn(), saveBrand: vi.fn() },
  ApiError: class ApiError extends Error {
    status: number;
    record?: unknown;
    constructor(status: number, message: string, record?: unknown) {
      super(message);
      this.status = status;
      this.record = record;
    }
  },
}));
// The contacts step IS the Settings editor; its own tests cover it.
vi.mock("../hq/HqContactsEditor", () => ({
  HqContactsEditor: () => <div data-testid="hq-contacts-editor" />,
}));

const file = { present: false, source: null, type: null, bytes: 0, beneath: false };
function editor(over: Partial<BrandEditor> = {}, doc: Partial<BrandEditor["document"]> = {}): BrandEditor {
  return {
    document: {
      id: "",
      name: "BattleLab",
      short_name: "BattleLab",
      tagline: "Command & Code",
      links: { site: "", docs: "", support: "", source_url: "https://github.com/teriansilva/agent-sessions" },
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
      name_max: 40, tagline_max: 80, svg_max_bytes: 262144, raster_max_bytes: 2097152,
      brand_max_bytes: 8388608, import_max_bytes: 8388608, import_max_entries: 64,
    },
    ...over,
  };
}
const MANAGED = editor(
  { editable: false, managed: true, pack_id: "northwind-ops" },
  { name: "Northwind Ops", short_name: "Northwind", links: { site: "", docs: "", support: "", source_url: "https://e.test/src" } },
);

function renderWizard(onClose = vi.fn(), reload = vi.fn(async () => true)) {
  render(
    <MemoryRouter>
      <BrandCtx.Provider value={{ ...STOCK_BRAND, edition: "whitelabel" }}>
        <ConfigReloadCtx.Provider value={reload}>
          <BrandWizard onClose={onClose} />
        </ConfigReloadCtx.Provider>
      </BrandCtx.Provider>
    </MemoryRouter>,
  );
  return { onClose, reload };
}
const step = () => screen.getByTestId("brand-wizard").dataset.step;
const next = () => userEvent.click(screen.getByTestId("brand-wizard-next"));

beforeEach(() => {
  vi.mocked(api.brandEditor).mockReset().mockResolvedValue(editor());
  vi.mocked(api.brandPreview)
    .mockReset()
    .mockResolvedValue({ problem: null, themes: { dark: null, light: null }, generated_icon: "" });
  vi.mocked(api.saveBrand).mockReset();
});

test("Welcome says where everything lives, and Later closes it", async () => {
  const { onClose } = renderWizard();
  expect(screen.getByRole("heading", { name: "Make BattleLab yours" })).toBeInTheDocument();
  for (const where of ["Settings → Brand", "Settings → HQ → Contacts", "Settings → Brand → Wording", "Settings → Appearance → Language"])
    expect(screen.getByText(where)).toBeInTheDocument();
  await userEvent.click(screen.getByTestId("brand-wizard-later"));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("Escape and the close button are Later", async () => {
  const { onClose } = renderWizard();
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledTimes(2);
});

test("a walk through every step: per-step saves, the Coming step writes nothing, Done sums it up", async () => {
  const { onClose, reload } = renderWizard();
  await userEvent.click(screen.getByTestId("brand-wizard-start"));
  expect(step()).toBe("name");
  await screen.findByLabelText("Product name");
  // Unchanged: Next saves nothing.
  await next();
  expect(step()).toBe("colours");
  expect(api.saveBrand).not.toHaveBeenCalled();

  vi.mocked(api.saveBrand).mockResolvedValueOnce({
    brand: {},
    editor: editor({}, { colors: { dark: { accent: "#2ec4b6" } } }),
  });
  await userEvent.type(screen.getByLabelText("Accent colour, dark mode"), "#2EC4B6");
  await next();
  expect(step()).toBe("contacts");
  expect(vi.mocked(api.saveBrand).mock.calls[0][0].colors).toEqual({ dark: { accent: "#2ec4b6" } });
  expect(reload).toHaveBeenCalledTimes(1);

  expect(screen.getByTestId("hq-contacts-editor")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /^skip$/i }));
  expect(step()).toBe("wording");
  // #2551 W4: the wording style is chosen here, through the same save as Settings → Brand.
  expect(screen.queryByTestId("brand-wizard-coming")).not.toBeInTheDocument();
  expect(screen.getByRole("radio", { name: /BattleLab/ })).toHaveAttribute("aria-checked", "true");
  vi.mocked(api.saveBrand).mockResolvedValueOnce({ brand: {}, editor: editor({}, { wording: { style: "neutral" } }) });
  await userEvent.click(screen.getByRole("radio", { name: /Neutral/ }));
  await next();
  expect(step()).toBe("language");
  expect(vi.mocked(api.saveBrand).mock.calls[1][0].wording).toEqual({ style: "neutral" });
  // Only the wording changes: the rest is the brand as saved (the colours from two steps back).
  expect(vi.mocked(api.saveBrand).mock.calls[1][0].colors).toEqual({ dark: { accent: "#2ec4b6" } });
  expect(reload).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId("brand-wizard-coming")).toHaveTextContent(/Nothing to set here yet/);
  await next();
  expect(step()).toBe("done");
  const summary = screen.getByTestId("brand-wizard-summary");
  expect([...summary.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
    "Name & logoUnchanged",
    "ColoursSaved",
    "HQ contactsSkipped",
    "WordingSaved",
    "LanguageComing",
  ]);
  expect(api.saveBrand).toHaveBeenCalledTimes(2);
  await userEvent.click(screen.getByTestId("brand-wizard-done"));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("a refused save keeps the draft, says so and doesn't advance", async () => {
  renderWizard();
  await userEvent.click(screen.getByTestId("brand-wizard-start"));
  const name = await screen.findByLabelText("Product name");
  await userEvent.clear(name);
  await userEvent.type(name, "Northwind Ops");
  vi.mocked(api.saveBrand).mockRejectedValueOnce(
    new ApiError(422, "refused", { field: "links.source_url", message: "is required once the name is not BattleLab" }),
  );
  await next();
  expect(step()).toBe("name");
  expect(await screen.findByText("Source code is required once the name is not BattleLab")).toBeInTheDocument();
  expect(screen.getByTestId("brand-wizard-kept")).toHaveTextContent("What you saved in earlier steps stays.");
  expect(screen.getByLabelText("Product name")).toHaveValue("Northwind Ops");
});

test("a managed pack: the brand steps are read-only guidance and save nothing", async () => {
  vi.mocked(api.brandEditor).mockResolvedValue(MANAGED);
  renderWizard();
  await userEvent.click(screen.getByTestId("brand-wizard-start"));
  expect(await screen.findByTestId("brand-quick-managed")).toHaveTextContent("northwind-ops");
  expect(screen.queryByLabelText("Product name")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^skip$/i })).not.toBeInTheDocument();
  await next();
  expect(step()).toBe("colours");
  expect(screen.getByTestId("brand-quick-managed")).toBeInTheDocument();
  expect(api.saveBrand).not.toHaveBeenCalled();
});

test("the lock appearing mid-wizard (409) turns the step into guidance instead of advancing", async () => {
  renderWizard();
  await userEvent.click(screen.getByTestId("brand-wizard-start"));
  const short = await screen.findByLabelText("Short name");
  await userEvent.type(short, "!");
  vi.mocked(api.saveBrand).mockRejectedValueOnce(new ApiError(409, "managed"));
  vi.mocked(api.brandEditor).mockResolvedValueOnce(MANAGED);
  await next();
  expect(await screen.findByTestId("brand-quick-managed")).toBeInTheDocument();
  expect(step()).toBe("name");
});

// ---- Skip drops the skipped step's edits (Hermes review 9864) ----

const PNG = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "logo.png", { type: "image/png" });

async function toColoursSkippingName(rename: string, source?: string, logo = false) {
  await userEvent.click(screen.getByTestId("brand-wizard-start"));
  const name = await screen.findByLabelText("Product name");
  await userEvent.clear(name);
  await userEvent.type(name, rename);
  if (source !== undefined) await userEvent.type(screen.getByRole("textbox", { name: /source code/i }), source);
  if (logo) {
    await userEvent.upload(screen.getByLabelText("Upload square mark · app icon"), PNG());
    expect(await screen.findByText(/logo\.png · .* · unsaved/)).toBeInTheDocument();
  }
  await userEvent.click(screen.getByRole("button", { name: /^skip$/i }));
  expect(step()).toBe("colours");
}

test.each([
  ["a valid rename and a staged logo", "Northwind Ops", "https://e.test/src", true],
  ["a rename without its Source", "Northwind Ops", undefined, false],
])("Skip on Name & logo drops %s: Colours → Next saves only the colour", async (_what, rename, source, logo) => {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
  renderWizard();
  await toColoursSkippingName(rename, source, logo);
  vi.mocked(api.saveBrand).mockResolvedValueOnce({
    brand: {},
    editor: editor({}, { colors: { dark: { accent: "#2ec4b6" } } }),
  });
  await userEvent.type(screen.getByLabelText("Accent colour, dark mode"), "#2EC4B6");
  await next();
  expect(step()).toBe("contacts");
  expect(api.saveBrand).toHaveBeenCalledTimes(1);
  const [doc, files] = vi.mocked(api.saveBrand).mock.calls[0];
  expect(doc.name).toBe("BattleLab");
  expect(doc.links.source_url).toBe("https://github.com/teriansilva/agent-sessions");
  expect(doc.colors).toEqual({ dark: { accent: "#2ec4b6" } });
  expect(files).toEqual({});
});

test("Skip on Name & logo, then Colours → Next unchanged: nothing is saved", async () => {
  renderWizard();
  await toColoursSkippingName("Northwind Ops", "https://e.test/src");
  await next();
  expect(step()).toBe("contacts");
  expect(api.saveBrand).not.toHaveBeenCalled();
});

test("Next on Name & logo saves only its own part; a colour typed before Back stays unsaved", async () => {
  renderWizard();
  await userEvent.click(screen.getByTestId("brand-wizard-start"));
  await screen.findByLabelText("Product name");
  await next();
  await userEvent.type(screen.getByLabelText("Accent colour, dark mode"), "#2EC4B6");
  await userEvent.click(screen.getByRole("button", { name: /back/i }));
  expect(step()).toBe("name");
  vi.mocked(api.saveBrand).mockResolvedValueOnce({ brand: {}, editor: editor({}, { short_name: "BL!" }) });
  await userEvent.type(screen.getByLabelText("Short name"), "!");
  await next();
  expect(step()).toBe("colours");
  const [doc] = vi.mocked(api.saveBrand).mock.calls[0];
  expect(doc.short_name).toBe("BattleLab!");
  expect(doc.colors).toBeUndefined();
  // The colour typed before Back is still in the draft, waiting for its own Next.
  expect(screen.getByLabelText("Accent colour, dark mode")).toHaveValue("#2ec4b6");
});
