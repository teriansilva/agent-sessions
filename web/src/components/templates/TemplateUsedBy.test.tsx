import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "../../lib/api";
import type { Automation } from "../../types/automations";
import { automationsUsing } from "../../lib/automationBlocks";
import { TemplateUsedBy } from "./TemplateUsedBy";

vi.mock("../../lib/api", () => ({ api: { automations: vi.fn() } }));

const using = (id: string, tid: string | null) =>
  ({
    id,
    name: `Automation ${id}`,
    action: tid
      ? { kind: "start_session", message: { template_id: tid, values: {} } }
      : { kind: "start_session", message: { text: "hello" } },
  }) as unknown as Automation;

describe("TemplateUsedBy (#2653)", () => {
  beforeEach(() => vi.mocked(api.automations).mockReset());

  it("picks the automations that send this template, and no other", () => {
    const all = [using("a", "t1"), using("b", "t2"), using("c", null), using("d", "t1")];
    expect(automationsUsing("t1", all).map((a) => a.id)).toEqual(["a", "d"]);
  });

  it("goes by the server's blocks, which know a mission's instruction and a plugin's message", () => {
    const mission = {
      id: "m",
      name: "Mission",
      action: { kind: "start_mission", instruction: { template_id: "t1", values: {} } },
      blocks: [{ kind: "template", id: "t1", name: "T", detail: "" }],
    } as unknown as Automation;
    const other = { ...using("o", "t1"), blocks: [{ kind: "folder", id: "/x", name: "/x", detail: "" }] } as Automation;
    expect(automationsUsing("t1", [mission, other, using("old", "t1")]).map((a) => a.id)).toEqual(["m", "old"]);
  });

  it("names them, says a save holds them up, and links to each", async () => {
    vi.mocked(api.automations).mockResolvedValue({ automations: [using("a", "t1"), using("b", "t1")] } as never);
    render(
      <MemoryRouter>
        <TemplateUsedBy templateId="t1" />
      </MemoryRouter>,
    );
    const note = await screen.findByTestId("template-used-by");
    expect(note.textContent).toContain("Automations that send this template: 2");
    expect(note.textContent).toContain("approval before its next run");
    expect(screen.getByRole("link", { name: "Automation a" }).getAttribute("href")).toBe("/mission/automations/a");
  });

  it("says nothing when no automation uses it, and nothing when the list can't be read", async () => {
    vi.mocked(api.automations).mockResolvedValue({ automations: [using("a", "other")] } as never);
    const first = render(
      <MemoryRouter>
        <TemplateUsedBy templateId="t1" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(api.automations).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("template-used-by")).toBeNull();
    first.unmount();
    // An answer that is not a list: the read "failed" as far as this note is concerned.
    vi.mocked(api.automations).mockResolvedValue({} as never);
    render(
      <MemoryRouter>
        <TemplateUsedBy templateId="t1" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(api.automations).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("template-used-by")).toBeNull();
  });
});
