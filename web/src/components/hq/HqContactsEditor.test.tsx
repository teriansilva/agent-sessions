import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";

import { ApiError, api } from "../../lib/api";
import { brandRosterRaw } from "../../test/hqRoster";
import type { ContactsEditor, ContactsSaved, EditorContact } from "../../types/hqContacts";
import { HqContactsEditor } from "./HqContactsEditor";
import { useHqRoster } from "./hqRoster";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  return {
    ...actual,
    api: {
      hqContactsEditor: vi.fn(),
      hqContacts: vi.fn(),
      saveContact: vi.fn(),
      deleteContact: vi.fn(),
      orderContacts: vi.fn(),
      setGenerals: vi.fn(),
      voiceSettings: vi.fn(),
    },
  };
});

const BASE = "You are {name}, a calm and capable assistant for {user}.";

function contact(id: string, name: string, over: Partial<EditorContact> = {}): EditorContact {
  return {
    id,
    name,
    role: "",
    personality: "You are {name}.",
    voice_group: "woman",
    voice: "",
    call_style: "neutral",
    call_speed: 1,
    media: { poster: null, webm: null, mp4: null },
    source: "state",
    overridden: false,
    ...over,
  };
}

function editor(contacts: EditorContact[], over: Partial<ContactsEditor> = {}): ContactsEditor {
  return {
    contacts,
    generals: true,
    editable: true,
    managed: false,
    pack_id: "",
    default_personality: BASE,
    limits: {
      contacts_max: 12,
      contact_name_max: 60,
      contact_role_max: 80,
      personality_max: 2000,
      portrait_max_bytes: 2 * 1024 * 1024,
      loop_max_bytes: 8 * 1024 * 1024,
      call_speed_min: 0.75,
      call_speed_max: 1.5,
    },
    ...over,
  };
}

function saved(ed: ContactsEditor, generals = ed.generals): ContactsSaved {
  return {
    roster: brandRosterRaw(
      ed.contacts.map((c) => ({ id: c.id, name: c.name })),
      { generals },
    ),
    editor: ed,
  };
}

/** Shows how many contacts the app-wide roster holds, to prove a write reached every HQ face. */
function RosterSize() {
  const r = useHqRoster();
  return <span data-testid="roster-size">{r?.contacts.length ?? "none"}</span>;
}

const MIA = contact("c-mia", "Mia Keller", { role: "Operations assistant", voice: "katja", call_style: "calm" });
const SAM = contact("c-sam", "Sam", { voice_group: "man", call_speed: 1.1 });

beforeEach(() => {
  for (const f of Object.values(api)) vi.mocked(f as () => unknown).mockReset();
  vi.mocked(api.voiceSettings).mockRejectedValue(new Error("no speech server"));
  vi.mocked(api.hqContacts).mockResolvedValue(brandRosterRaw([]));
});

test("lists the brand's contacts with their voice; ↑ is disabled first and ↓ last", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([MIA, SAM]));
  render(<HqContactsEditor />);
  const rows = await screen.findAllByTestId("hq-contact-row");
  expect(rows.map((r) => r.dataset.contact)).toEqual(["c-mia", "c-sam"]);
  expect(within(rows[0]).getByText("katja · Calm · 1×")).toBeInTheDocument();
  expect(within(rows[1]).getByText("Man (fallback) · Neutral · 1.1×")).toBeInTheDocument();
  expect(within(rows[0]).getByTestId("hq-contact-up")).toHaveAttribute("aria-disabled", "true");
  expect(within(rows[1]).getByTestId("hq-contact-down")).toHaveAttribute("aria-disabled", "true");
});

test("↓ saves the new order; the answer's roster reaches every HQ face", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([MIA, SAM]));
  vi.mocked(api.orderContacts).mockResolvedValue(saved(editor([SAM, MIA])));
  render(
    <>
      <HqContactsEditor />
      <RosterSize />
    </>,
  );
  const rows = await screen.findAllByTestId("hq-contact-row");
  await userEvent.click(within(rows[0]).getByTestId("hq-contact-down"));
  expect(api.orderContacts).toHaveBeenCalledWith(["c-sam", "c-mia"]);
  await waitFor(() =>
    expect(screen.getAllByTestId("hq-contact-row").map((r) => r.dataset.contact)).toEqual([
      "c-sam",
      "c-mia",
    ]),
  );
  expect(screen.getByTestId("roster-size")).toHaveTextContent(String(13 + 2));
  // The first row's ↑ does nothing.
  await userEvent.click(within(screen.getAllByTestId("hq-contact-row")[0]).getByTestId("hq-contact-up"));
  expect(api.orderContacts).toHaveBeenCalledTimes(1);
});

test("the Generals switch turns the package off", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([MIA]));
  vi.mocked(api.setGenerals).mockResolvedValue(saved(editor([MIA], { generals: false }), false));
  render(
    <>
      <HqContactsEditor />
      <RosterSize />
    </>,
  );
  await userEvent.click(await screen.findByTestId("hq-generals-switch"));
  expect(api.setGenerals).toHaveBeenCalledWith(false);
  await waitFor(() => expect(screen.getByTestId("hq-generals-switch")).toHaveAttribute("aria-checked", "false"));
  expect(screen.getByTestId("roster-size")).toHaveTextContent("1");
});

test("remove asks once, then deletes", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([MIA, SAM]));
  vi.mocked(api.deleteContact).mockResolvedValue(saved(editor([SAM])));
  render(<HqContactsEditor />);
  const rows = await screen.findAllByTestId("hq-contact-row");
  await userEvent.click(within(rows[0]).getByTestId("hq-contact-remove"));
  expect(api.deleteContact).not.toHaveBeenCalled();
  await userEvent.click(screen.getByTestId("hq-contact-remove-confirm"));
  expect(api.deleteContact).toHaveBeenCalledWith("c-mia");
  await waitFor(() => expect(screen.getAllByTestId("hq-contact-row")).toHaveLength(1));
});

test("a pack's contact without in-app changes can't be removed; with them it resets", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(
    editor([
      contact("c-a", "Ada", { source: "pack" }),
      contact("c-b", "Bo", { source: "pack", overridden: true }),
    ]),
  );
  render(<HqContactsEditor />);
  const [a, b] = await screen.findAllByTestId("hq-contact-row");
  expect(within(a).queryByTestId("hq-contact-remove")).toBeNull();
  expect(within(b).getByTestId("hq-contact-remove")).toHaveTextContent("Reset to pack");
});

test("a managed pack: a lock line naming it, and nothing to change", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(
    editor([MIA], { editable: false, managed: true, pack_id: "northwind" }),
  );
  render(<HqContactsEditor />);
  expect(await screen.findByTestId("hq-contacts-managed")).toHaveTextContent("northwind");
  expect(screen.getByTestId("hq-generals-switch")).toBeDisabled();
  expect(screen.queryByTestId("hq-contact-new")).toBeNull();
  expect(screen.queryByTestId("hq-contact-edit")).toBeNull();
});

test("New contact starts from the neutral personality and creates the contact", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([]));
  vi.mocked(api.saveContact).mockResolvedValue({ ...saved(editor([MIA])), id: "c-mia" });
  render(<HqContactsEditor />);
  expect(await screen.findByTestId("hq-own-empty")).toBeInTheDocument();
  await userEvent.click(screen.getByTestId("hq-contact-new"));
  expect(screen.getByTestId("hq-contact-personality")).toHaveValue(BASE);
  // No portrait yet: the placeholder.
  expect(screen.getByTestId("hq-contact-form").querySelector('[data-state="placeholder"]')).not.toBeNull();
  await userEvent.type(screen.getByTestId("hq-contact-name"), "Mia Keller");
  await userEvent.type(screen.getByTestId("hq-contact-role"), "Operations assistant");
  await userEvent.click(screen.getByTestId("hq-contact-save"));
  expect(api.saveContact).toHaveBeenCalledWith(
    null,
    expect.objectContaining({ name: "Mia Keller", role: "Operations assistant", personality: BASE }),
    {},
    [],
  );
  expect(await screen.findAllByTestId("hq-contact-row")).toHaveLength(1);
});

test("a nameless contact is refused before any request", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([]));
  render(<HqContactsEditor />);
  await userEvent.click(await screen.findByTestId("hq-contact-new"));
  await userEvent.click(screen.getByTestId("hq-contact-save"));
  expect(await screen.findByText("A contact needs a name.")).toBeInTheDocument();
  expect(api.saveContact).not.toHaveBeenCalled();
});

test("the server's refusal lands on its field", async () => {
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([MIA]));
  vi.mocked(api.saveContact).mockRejectedValue(
    new ApiError(422, "is longer than 2000 characters", {
      field: "hq.contacts.c-mia.personality",
      message: "is longer than 2000 characters",
    }),
  );
  render(<HqContactsEditor />);
  await userEvent.click(await screen.findByTestId("hq-contact-edit"));
  await userEvent.click(screen.getByTestId("hq-contact-save"));
  const field = screen.getByTestId("hq-contact-personality").closest("label")!;
  expect(await within(field).findByRole("alert")).toHaveTextContent("is longer than 2000 characters");
});

test("a portrait the server refuses is let go, and the saved one is never removed by the retry", async () => {
  // Hermes on #2660: a damaged PNG passes the client's sniff and is refused by the server's
  // size-header check; the next Save must not send `remove: ["portrait"]`.
  const withFace = contact("c-mia", "Mia Keller", {
    media: { poster: "/brand/abc/hq/c-mia/portrait.webp", webm: null, mp4: null },
  });
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([withFace]));
  vi.mocked(api.saveContact).mockRejectedValueOnce(
    new ApiError(422, "is a damaged PNG", { field: "portrait", message: "is a damaged PNG" }),
  );
  render(<HqContactsEditor />);
  await userEvent.click(await screen.findByTestId("hq-contact-edit"));
  const input = screen.getByTestId("hq-contact-portrait-input") as HTMLInputElement;
  const damaged = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "f.png", {
    type: "image/png",
  });
  await act(async () => {
    await userEvent.upload(input, damaged);
  });
  await userEvent.click(screen.getByTestId("hq-contact-save"));
  expect(await screen.findByTestId("hq-contact-portrait-error")).toHaveTextContent("Image is a damaged PNG");
  const face = screen.getByTestId("hq-contact-form").querySelector("img")!;
  expect(face).toHaveAttribute("src", "/brand/abc/hq/c-mia/portrait.webp");
  vi.mocked(api.saveContact).mockResolvedValueOnce({
    editor: editor([withFace]),
    roster: null,
  } as unknown as Awaited<ReturnType<typeof api.saveContact>>);
  await userEvent.click(screen.getByTestId("hq-contact-save"));
  expect(api.saveContact).toHaveBeenLastCalledWith("c-mia", expect.anything(), {}, []);
});

test("a picked file that isn't an image is refused and the previous portrait is kept", async () => {
  const withFace = contact("c-mia", "Mia Keller", {
    media: { poster: "/brand/abc/hq/c-mia/portrait.webp", webm: null, mp4: null },
  });
  vi.mocked(api.hqContactsEditor).mockResolvedValue(editor([withFace]));
  render(<HqContactsEditor />);
  await userEvent.click(await screen.findByTestId("hq-contact-edit"));
  const input = screen.getByTestId("hq-contact-portrait-input") as HTMLInputElement;
  const notAnImage = new File(["%PDF-1.7 not an image"], "cv.pdf", { type: "image/png" });
  await act(async () => {
    await userEvent.upload(input, notAnImage, { applyAccept: false });
  });
  expect(await screen.findByTestId("hq-contact-portrait-error")).toHaveTextContent(
    "The previous portrait is kept",
  );
  const face = screen.getByTestId("hq-contact-form").querySelector("img")!;
  expect(face).toHaveAttribute("src", "/brand/abc/hq/c-mia/portrait.webp");
  await userEvent.click(screen.getByTestId("hq-contact-save"));
  expect(api.saveContact).toHaveBeenCalledWith("c-mia", expect.anything(), {}, []);
});
