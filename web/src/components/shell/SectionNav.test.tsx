/** Which section a route belongs to (#1058).
 *
 *  `activeSection` is the whole of the nav's highlighting, and it is the kind of function that
 *  fails quietly: a wrong answer draws the accent on the wrong entry, which reads as "you are
 *  here" and is never an error. The cases below are the ones a prefix match gets wrong.
 */
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, test, vi } from "vitest";

import { api } from "../../lib/api";
import { SectionNav } from "./SectionNav";
import { activeSection, activeSubsection, SECTIONS } from "./sections";

describe("activeSection", () => {
  test.each([
    // #1525: the landing moved to `/new`; `/` redirects to the dashboard and lights it meanwhile.
    ["/new", "sessions"],
    ["/", "ask"],
    ["/s/claude/abc-123", "sessions"],
    ["/mission", "mission"],
    // The pre-#948 path still redirects, and the nav must not flash the wrong section for the
    // render before it lands.
    ["/pulse", "mission"],
    ["/dashboard", "ask"],
    // The map is a view OF sessions since #1069: its parent section is Sessions.
    ["/overview", "sessions"],
    // Library (#1294) owns templates and playbooks.
    ["/templates", "library"],
    ["/templates/new", "library"],
    ["/templates/tpl_1", "library"],
    // Workflows (#2626) owns the workflows and the automations. None of these
    // addresses changed when the entries moved out of Library: the section is the entry's place
    // in `SECTIONS`, never the path's prefix. Automations keep `/mission/...` and are neither
    // Missions nor Library.
    ["/workflows", "workflows"],
    ["/workflows/new/watch-a-price", "workflows"],
    ["/workflows/02cdbcc4017e08eb", "workflows"],
    ["/library/artifacts", "library"],
    ["/library/artifacts/5449-5592-2107-4372", "library"],
    ["/library/artifacts/repos", "library"],
    ["/mission/automations", "workflows"],
    ["/mission/automations/abc123", "workflows"],
    ["/mission/automations/abc123/edit", "workflows"],
    ["/library/webhooks", "workflows"],
    ["/library/webhooks/new", "workflows"],
    ["/library/webhooks/0a1b2c3d4e5f6a7b", "workflows"],
    ["/library/actions", "workflows"],
    // Pages that became tabs of a Library entry (#2626).
    ["/library/mission-plans", "library"],
    ["/library/mission-plans/plan-3fa9c1d2", "library"],
    ["/library/memory", "library"],
    ["/library/specialists", "library"],
    ["/library/playbooks", "library"],
    ["/library/gallery", "library"],
    ["/library/gallery/abc", "library"],
    ["/library/gallery/playbooks", "library"],
    ["/library/gallery/skills/abc", "library"],
    ["/library/skills/my-copy", "library"],
    ["/library/galleryx", null],
    ["/library/variables", "library"],
    ["/library/mcp", "library"],
    ["/library/mcp/new", "library"],
  ])("%s → %s", (path, expected) => {
    expect(activeSection(path)).toBe(expected);
  });

  // `/ask` is only a redirect since #1294: Ask is the sidebar, not a destination.
  test.each([["/settings"], ["/settings/security"], ["/nonsense"], ["/ask"]])(
    "%s highlights NOTHING",
    (path) => {
      // Settings is a route but not a work section. Highlighting a section the operator is not in
      // is a worse answer than highlighting none.
      expect(activeSection(path)).toBeNull();
    },
  );

  test.each([
    ["/new", "sessions"],
    ["/", null],
    ["/s/claude/abc-123", "sessions"],
    ["/overview", "map"],
    // #1294: Dashboard has no sub-menu; Ask is the sidebar.
    ["/dashboard", null],
    ["/ask", null],
    ["/templates", "templates"],
    ["/templates/tpl_1", "templates"],
    ["/library/playbooks", "playbooks"],
    // #1440: the gallery is a view of Playbooks and Skills; old links light Playbooks.
    ["/library/gallery", "playbooks"],
    ["/library/gallery/abc", "playbooks"],
    ["/library/gallery/playbooks", "playbooks"],
    ["/library/gallery/playbooks/abc", "playbooks"],
    ["/library/gallery/skills", "skills"],
    ["/library/gallery/skills/abc", "skills"],
    ["/library/gallery/skillsx", "playbooks"],
    ["/library/skills/my-copy", "skills"],
    ["/library/skillsx", null],
    // #2626: Variables is a tab of Prompt Templates.
    ["/library/variables", "templates"],
    ["/library/variablesx", null],
    // #2163: MCP servers owns its subtree (the wizard and each server's page live under it).
    ["/library/mcp", "mcp"],
    ["/library/mcp/new", "mcp"],
    ["/library/mcp/0123456789abcdef", "mcp"],
    ["/library/mcpx", null],
    // #1932: Artifacts owns its subtree (one artifact's page lives under it); the hosted
    // `/artifacts/…` bytes are the server's, not a Library page.
    ["/library/artifacts", "artifacts"],
    ["/library/artifacts/5449-5592-2107-4372", "artifacts"],
    ["/library/artifactsx", null],
    ["/artifacts/5449-5592-2107-4372/", null],
    // #2604: Workflows owns its subtree (a setup form, one workflow).
    ["/workflows", "workflows"],
    ["/workflows/new/watch-a-price", "workflows"],
    ["/workflows/02cdbcc4017e08eb", "workflows"],
    ["/workflowsx", null],
    // #2626: Webhooks is a tab of Automations, and the Actions list is linked from its editor.
    ["/library/webhooks", "automations"],
    ["/library/webhooks/new", "automations"],
    ["/library/webhooks/0a1b2c3d4e5f6a7b", "automations"],
    ["/library/webhooksx", null],
    // #2248: Actions is one page (no subtree in P1).
    ["/library/actions", "automations"],
    ["/library/actions/start_session", null],
    ["/library/actionsx", null],
    // #2626: Mission plans is a tab of Playbooks.
    ["/library/mission-plans", "playbooks"],
    ["/library/mission-plans/plan-3fa9c1d2", "playbooks"],
    ["/library/mission-plansx", null],
    ["/mission", "missions"],
    ["/pulse", "missions"],
    ["/hq", "hq"],
    ["/hq/c/ask_abc", "hq"],
    ["/hq/d/d_abc", "dispatches"],
    ["/mission/msn_" + "a".repeat(32), "missions"],
    ["/overviewer", null],
    // #1201: Automations owns its subtree (one automation's runs and editor live under it).
    ["/mission/automations", "automations"],
    ["/mission/automations/new", "automations"],
    ["/mission/automations/abc123/edit", "automations"],
    ["/mission/automationsx", null],
  ])("sub-entry of %s → %s (#1069)", (path, expected) => {
    expect(activeSubsection(path)).toBe(expected);
  });

  test("a path that merely STARTS with a section's name is not that section", () => {
    // `/askew` and `/missionary` are not routes today, and a `startsWith` implementation would
    // claim them — which is how the highlight ends up on the wrong entry after someone adds a
    // route that shares a prefix.
    expect(activeSection("/dashboardx")).toBeNull();
    expect(activeSection("/missionary")).toBeNull();
    expect(activeSection("/overviewer")).toBeNull();
    // …while `/templates/<id>` genuinely IS the Templates section, so the boundary is the slash.
    expect(activeSection("/templatesx")).toBeNull();
  });
});

describe("SectionNav", () => {
  test("every entry of every menu lights its own section: the array decides (#2626)", () => {
    for (const s of SECTIONS)
      for (const c of s.children ?? []) {
        if (!c.to) continue; // the session view's target is the last session path
        expect([c.to, activeSection(c.to)]).toEqual([c.to, s.id]);
        expect([c.to, activeSubsection(c.to)]).toEqual([c.to, c.id]);
      }
  });

  test("the bar names every section, Dashboard first and Library last; the map is only in the Sessions menu (#1069, #1294)", () => {
    render(
      <MemoryRouter>
        <SectionNav
          active="ask"
          sessionsPath="/"
          onNavigate={() => {}}
        />
      </MemoryRouter>,
    );
    const top = SECTIONS.map((s) => s.label);
    expect(top).toEqual(["Dashboard", "HQ", "Sessions", "Workflows", "Library"]);
    const nav = screen.getByTestId("section-nav");
    expect(
      within(nav)
        .getAllByRole("link")
        .map((a) => a.querySelector(".section-nav-label")?.textContent),
    ).toEqual(top);
    expect(within(nav).getByRole("link", { name: "HQ" })).toHaveAttribute("href", "/hq");
    expect(nav.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(within(nav).getByRole("link", { name: "Dashboard" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  afterEach(() => vi.restoreAllMocks());

  test("HQ exposes Conversations, Missions, Notifications and Projects with Missions current (#2146, #2143)", async () => {
    vi.spyOn(api, "notifications").mockResolvedValue({ notifications: [], unread: 0 });
    render(<MemoryRouter><SectionNav active="mission" activeSub="missions" sessionsPath="/new" onNavigate={() => {}} /></MemoryRouter>);
    await userEvent.click(screen.getByRole("button", { name: "HQ menu" }));
    const menu = await screen.findByRole("menu", { name: "HQ menu" });
    expect(within(menu).getAllByRole("menuitem").map((a) => a.getAttribute("href"))).toEqual(["/hq", "/mission", "/hq/d", "/projects"]);
    expect(within(menu).getAllByRole("menuitem").map((a) => a.textContent)).toEqual(["Conversations", "Missions", "Notifications", "Projects"]);
    expect(within(menu).getByRole("menuitem", { name: "Missions" })).toHaveAttribute("aria-current", "page");
    // Nothing unread: no count.
    expect(within(menu).queryByTestId("section-sub-count")).toBeNull();
  });

  test("HQ → Notifications carries the bell's unread count, in words too (#2146)", async () => {
    vi.spyOn(api, "notifications").mockResolvedValue({ notifications: [], unread: 3 });
    render(<MemoryRouter><SectionNav active="mission" activeSub="dispatches" sessionsPath="/new" onNavigate={() => {}} /></MemoryRouter>);
    await userEvent.click(screen.getByRole("button", { name: "HQ menu" }));
    const menu = await screen.findByRole("menu", { name: "HQ menu" });
    const item = within(menu).getByRole("menuitem", { name: /^Notifications/ });
    expect(item).toHaveAttribute("aria-current", "page");
    expect(await within(item).findByTestId("section-sub-count")).toHaveTextContent("3, 3 unread");
    expect(item).toHaveAccessibleName("Notifications, 3 unread");
  });

  test("Library holds seven entries, Reports among them, and no Gallery (#1440), Checklists (#1653) or moved entry (#2626); Dashboard has no menu", async () => {
    render(
      <MemoryRouter>
        <SectionNav
          active="library"
          activeSub="skills"
          sessionsPath="/"
          onNavigate={() => {}}
        />
      </MemoryRouter>,
    );
    const bar = screen.getByTestId("section-nav");
    expect(within(bar).queryByRole("button", { name: "Dashboard menu" })).toBeNull();
    expect(within(bar).getByRole("button", { name: "HQ menu" })).toBeInTheDocument();
    const library = within(bar).getByRole("link", { name: "Library" });
    expect(library).toHaveAttribute("href", "/templates");
    // On a child that is not the section's own destination, the parent is current-in-set.
    expect(library).toHaveAttribute("aria-current", "true");
    await userEvent.click(
      within(bar).getByRole("button", { name: "Library menu" }),
    );
    const menu = await screen.findByRole("menu", { name: "Library menu" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((i) => [i.textContent, i.getAttribute("href")])).toEqual([
      ["Prompt Templates", "/templates"],
      ["Skills", "/library/skills"],
      ["Specialists", "/library/specialists"],
      ["Playbooks", "/library/playbooks"],
      ["Memory", "/library/memory"],
      // The artifacts page, named Reports (#2626): back in Library.
      ["Reports", "/library/artifacts"],
      // #2163: third-party MCP servers, named Tools in the menu (#2626).
      ["Tools", "/library/mcp"],
    ]);
    expect(items[1]).toHaveAttribute("aria-current", "page");
  });

  test("Workflows holds its list and Automations, two plain entries with no heading between them", async () => {
    render(
      <MemoryRouter>
        <SectionNav
          active="workflows"
          activeSub="automations"
          sessionsPath="/"
          onNavigate={() => {}}
        />
      </MemoryRouter>,
    );
    const bar = screen.getByTestId("section-nav");
    const section = within(bar).getByRole("link", { name: "Workflows" });
    expect(section).toHaveAttribute("href", "/workflows");
    expect(section).toHaveAttribute("aria-current", "true");
    await userEvent.click(within(bar).getByRole("button", { name: "Workflows menu" }));
    const menu = await screen.findByRole("menu", { name: "Workflows menu" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((i) => [i.textContent, i.getAttribute("href")])).toEqual([
      ["Workflows", "/workflows"],
      ["Automations", "/mission/automations"],
    ]);
    expect(items[1]).toHaveAttribute("aria-current", "page");
    // Automations sits directly beside Workflows: no heading, no group around it.
    expect(menu).not.toHaveTextContent("Building blocks");
    expect(within(menu).queryByRole("group")).toBeNull();
    expect(items[1].parentElement).toBe(items[0].parentElement);

    expect(items[0]).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(items[1]).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(items[0]).toHaveFocus();
  });

  test("Sessions points at the last session route, not always at the landing", () => {
    // Leaving Sessions for the map and coming back must land on the session you were in. The
    // shell tracks that path; the nav only has to honour it.
    render(
      <MemoryRouter>
        <SectionNav
          active="map"
          sessionsPath="/s/claude/abc"
          onNavigate={() => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Sessions" })).toHaveAttribute(
      "href",
      "/s/claude/abc",
    );
  });

  test("on the map, Sessions is current-in-set and the map entry is the page (#1069)", async () => {
    // The Sessions link goes to the last SESSION, not the map, so it must not claim to be the
    // page — only that the page lives under it. The map's own entry, in the menu and in the
    // drawer, is the one that says "page".
    render(
      <MemoryRouter>
        <SectionNav
          active="sessions"
          activeSub="map"
          sessionsPath="/s/claude/abc"
          onNavigate={() => {}}
        />
      </MemoryRouter>,
    );
    const bar = screen.getByTestId("section-nav");
    expect(
      within(bar).getByRole("link", { name: "Sessions" }),
    ).toHaveAttribute("aria-current", "true");
    await userEvent.click(
      within(bar).getByRole("button", { name: "Sessions menu" }),
    );
    const menu = await screen.findByRole("menu", { name: "Sessions menu" });
    expect(
      within(menu).getByRole("menuitem", { name: "Sessions map" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(menu).getByRole("menuitem", { name: "Sessions" }),
    ).not.toHaveAttribute("aria-current");
  });

  test("choosing a sub-menu entry closes the menu AND the drawer (#1069)", async () => {
    let navigated = 0;
    render(
      <MemoryRouter>
        <SectionNav
          active="ask"
          sessionsPath="/"
          onNavigate={() => navigated++}
        />
      </MemoryRouter>,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Sessions menu" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Sessions map" }),
    );
    expect(navigated).toBe(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  test("no section is highlighted when the route is none of them", () => {
    render(
      <MemoryRouter>
        <SectionNav active={null} sessionsPath="/" onNavigate={() => {}} />
      </MemoryRouter>,
    );
    expect(
      screen.getByTestId("section-nav").querySelectorAll("[aria-current]"),
    ).toHaveLength(0);
  });
});

/** THE PHONE FORM (#2756): at ≤800px the row is ONE switcher and the sections live in its sheet. */
describe("SectionNav on a phone", () => {
  const phoneMedia = (query: string) =>
    ({
      matches: query.includes("max-width: 800px"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const renderPhone = (active: Parameters<typeof SectionNav>[0]["active"], activeSub: Parameters<typeof SectionNav>[0]["activeSub"] = null) => {
    vi.stubGlobal("matchMedia", phoneMedia);
    vi.spyOn(api, "notifications").mockResolvedValue({ notifications: [], unread: 3 });
    return render(
      <MemoryRouter>
        <SectionNav active={active} activeSub={activeSub} sessionsPath="/s/claude/abc" onNavigate={() => {}} />
      </MemoryRouter>,
    );
  };

  test("the bar holds one switcher naming the current section, and no section links or chevrons", () => {
    renderPhone("library", "skills");
    const nav = screen.getByRole("navigation", { name: "Main sections" });
    expect(within(nav).queryAllByRole("link")).toHaveLength(0);
    const buttons = within(nav).getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName("Sections, current: Library");
    expect(buttons[0]).toHaveTextContent("Library");
    expect(buttons[0]).toHaveAttribute("aria-haspopup", "menu");
  });

  test("a route in no section (Settings) names no current section", () => {
    renderPhone(null);
    expect(screen.getByTestId("section-switcher")).toHaveAccessibleName("Sections");
  });

  test("the sheet: four sections (Dashboard is the logo's), each with its OTHER entries, and the marks of where you are", async () => {
    renderPhone("library", "skills");
    await userEvent.click(screen.getByTestId("section-switcher"));
    const menu = await screen.findByRole("menu", { name: "Go to" });
    const rows = menu.querySelectorAll("a[data-section]");
    expect([...rows].map((a) => a.textContent)).toEqual(["HQ", "Sessions", "Workflows", "Library"]);
    expect([...rows].map((a) => a.getAttribute("href"))).toEqual(["/hq", "/s/claude/abc", "/workflows", "/templates"]);
    // The section's own destination is its row, never listed twice.
    const kids = [...menu.querySelectorAll("a[data-subsection]")].map((a) => a.getAttribute("data-subsection"));
    expect(kids).toEqual(["missions", "dispatches", "projects", "map", "rooms", "automations", "skills", "specialists", "playbooks", "memory", "artifacts", "mcp"]);
    for (const own of ["hq", "sessions", "workflows", "templates"]) expect(kids).not.toContain(own);
    // Every line is a menu item; the grid wrappers are not.
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(16);
    // On Library → Skills: Skills is the page, Library is "in here", nothing else is marked.
    expect(menu.querySelector('[data-subsection="skills"]')).toHaveAttribute("aria-current", "page");
    expect(menu.querySelector('[data-section="library"]')).toHaveAttribute("aria-current", "true");
    expect(menu.querySelectorAll("[aria-current]")).toHaveLength(2);
    // The bell's unread count rides on HQ → Notifications, in words too.
    const note = within(menu).getByRole("menuitem", { name: /^Notifications/ });
    expect(await within(note).findByTestId("section-sub-count")).toHaveTextContent("3, 3 unread");
  });

  test("on a section's own destination its row is the page", async () => {
    renderPhone("mission", "hq");
    await userEvent.click(screen.getByTestId("section-switcher"));
    const menu = await screen.findByRole("menu", { name: "Go to" });
    expect(menu.querySelector('[data-section="mission"]')).toHaveAttribute("aria-current", "page");
    expect(menu.querySelectorAll("[aria-current]")).toHaveLength(1);
  });
});
