import { expect, test, type Page, type Route } from "@playwright/test";
import { TOUCH_FLOOR } from "./touchTarget";
import { CSRF, GPU, LAPTOP, isMobile, noHorizontalOverflow, setup, type FakeShare } from "./shareFixture";
import { SKILLS_PATH, SPECIALISTS_PATH, TEMPLATES_PATH } from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";

// Library items shared with a paired instance (#2128 P2, P3), in a real browser on both projects,
// against a small in-test model of `routes/federation_library.py`. Four surfaces: the Library's
// Shared with me (board 2) and its update review (board 3), the share dialog (board 1), and
// Settings → Peers' library rows (board 5); under Edit (P3) the proposer's editor and the owner's
// review of a proposed change (board 4). What only a browser shows is asserted here: real
// fonts wrapping in the cards and rows, the 44 px floor, the phone sheet keeping Accept on screen
// under a long diff, and no horizontal overflow. The two real servers are
// `appmode-federation-library.spec.ts`.

type Json = Record<string, unknown>;

const MIRROR = `peer-${GPU.slice(0, 8)}-changelog-writer`;
const MIRROR2 = `peer-${GPU.slice(0, 8)}-semver-check`;
const DIGEST = "d".repeat(64);
const G1 = "g7Jx9aBcDeFgHiJkLmNoPq";
const G2 = "h8Ky0bCdEfGhIjKlMnOpQr";
const G3 = "j9Lz1cDeFgHiJkLmNoPqRs";
const G4 = "k1Ma2dEfGhIjKlMnOpQrSt";
const OUT = "m2Nb3eFgHiJkLmNoPqRsTu";
const NOW = () => Math.floor(Date.now() / 1000);
const R7 = "7a1b2c3" + "0".repeat(57);
const R9 = "9f8e7d6" + "0".repeat(57);
const OP = "p3Oc4fGhIjKlMnOpQrStUv";
const SKILL_TEXT = "# Changelog writer\n\n## Style\n- One line per change, starting with a verb.\n- Link the PR at the end of the line.\n";

/** A long, realistic diff, so the phone sheet has to scroll above its pinned action row. */
const DIFF =
  "--- \n+++ \n@@ -6,4 +6,30 @@\n ## Steps\n 1. Read the PRs merged since the last tag.\n-2. Group them by label.\n+2. Group them by label: feat, fix, chore.\n+3. Skip any PR labelled `no-changelog`.\n" +
  Array.from({ length: 24 }, (_, i) => `+${i + 4}. Write the line for an entry in the imperative mood, with its PR number and a link.\n`).join("") +
  " ## Before you finish\n";

class FakeLibrary {
  shared: Json[] = [];
  grants: Json[] = [];
  writes: { path: string; body: Json | null; csrf?: string }[] = [];
  owner = true;
  previewRefusal: string | null = null;
  acceptAnswer: { status: number; json: Json } = { status: 200, json: { applied: true } };
  proposals: Json[] = [];
  proposalAccept: { status: number; json: Json } = { status: 200, json: { applied: true, revision: R9 } };
  sharedDelayMs = 0;

  constructor() {
    const base = {
      peer_id: GPU,
      peer_name: "gpu-box",
      kind: "skill",
      level: "use",
      state: "shared",
      end_reason: null,
      apply_mode: "review",
      rejected: false,
      owner_online: true,
    };
    this.shared = [
      { ...base, grant_id: G1, owner_item_id: "changelog-writer", title: "Changelog writer", local_id: MIRROR, in_sync: true, update: null, level: "edit", proposal: null },
      {
        ...base,
        grant_id: G2,
        owner_item_id: "semver-check",
        title: "Semver check — a longer title that has to wrap on a phone",
        local_id: MIRROR2,
        in_sync: false,
        update: { content: "c".repeat(64), digest: DIGEST, size: 4000, staged_at: NOW() - 600 },
      },
      { ...base, grant_id: G3, owner_item_id: "release-notes", title: "Release notes style", local_id: `peer-${GPU.slice(0, 8)}-release-notes`, in_sync: true, update: null, owner_online: false, apply_mode: "auto" },
      { ...base, grant_id: G4, owner_item_id: "pr-triage", title: "PR triage", local_id: "pr-triage", in_sync: false, update: null, state: "detached", end_reason: "ended" },
    ];
    this.grants = [
      { grant_id: OUT, kind: "playbook", id: "research-brief", peer_id: GPU, level: "edit", apply_mode: "review", expires_at: null, revision: 1, state: "live", created_at: NOW() - 86400, ended_at: null, end_reason: null, title: "Research brief", along: 2 },
    ];
  }

  list() {
    return {
      shared: this.shared.map((s) => ({ ...s, owner_online: this.owner ? s.owner_online : null })),
      mirrored: this.shared
        .filter((s) => s.state === "shared" && s.local_id)
        .map((s) => ({ peer_id: s.peer_id, peer_name: s.peer_name, kind: s.kind, local_id: s.local_id, owner_item_id: s.owner_item_id })),
      owner: this.owner,
    };
  }

  async handle(route: Route) {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace("/api/federation/library", "");
    const body = req.method() === "POST" ? ((req.postDataJSON() as Json | null) ?? null) : null;
    if (req.method() === "POST") this.writes.push({ path, body, csrf: req.headers()["x-csrf-token"] });
    if (req.method() === "GET" && path === "/shared") {
      // Later than the peer rows, as on a busy server: the list must open when it arrives.
      if (this.sharedDelayMs) await new Promise((r) => setTimeout(r, this.sharedDelayMs));
      return route.fulfill({ json: this.list() });
    }
    if (req.method() === "GET" && path === "/grants") {
      const peer = url.searchParams.get("peer");
      return route.fulfill({ json: { grants: this.grants.filter((g) => !peer || g.peer_id === peer) } });
    }
    if (req.method() === "GET" && path === "/preview") {
      if (this.previewRefusal)
        return route.fulfill({ status: 422, json: { detail: this.previewRefusal, code: "refused" } });
      return route.fulfill({
        json: {
          kind: url.searchParams.get("kind"),
          id: url.searchParams.get("id"),
          title: "Tidy commits",
          items: [{ kind: "skill", id: url.searchParams.get("id"), title: "Tidy commits" }],
        },
      });
    }
    if (req.method() === "POST" && path === "/grants") {
      const g = { grant_id: "n3Oc4fGhIjKlMnOpQrStUv", kind: body?.kind, id: body?.id, peer_id: body?.peer_id, level: "use", expires_at: null, revision: 1, state: "live", created_at: NOW(), ended_at: null, end_reason: null, title: "Tidy commits", along: 0 };
      this.grants.push(g);
      return route.fulfill({ status: 201, json: g });
    }
    if (req.method() === "GET" && path === "/proposals") return route.fulfill({ json: { proposals: this.proposals } });
    const prop = path.match(/^\/proposals\/([^/]+)\/([^/]+)(\/accept|\/reject)?$/);
    if (prop) {
      const p = this.proposals.find((x) => x.operation_id === prop[2]);
      if (!p) return route.fulfill({ status: 404, json: { detail: "unknown proposed change", code: "not_found" } });
      if (!prop[3]) return route.fulfill({ json: this.proposalReview(p) });
      if (prop[3] === "/reject") {
        Object.assign(p, { state: "rejected" });
        return route.fulfill({ json: { rejected: true } });
      }
      if (this.proposalAccept.status === 200) Object.assign(p, { state: "applied" });
      else Object.assign(p, { state: "stale", stale: true, current_revision: R9 });
      return route.fulfill(this.proposalAccept);
    }
    const editsMode = path.match(/^\/grants\/([^/]+)\/apply-mode$/);
    if (editsMode) {
      const g = this.grants.find((x) => x.grant_id === editsMode[1]);
      if (g) Object.assign(g, { apply_mode: body?.mode });
      return route.fulfill({ json: g ?? {} });
    }
    const revoke = path.match(/^\/grants\/([^/]+)\/revoke$/);
    if (revoke) {
      this.grants = this.grants.filter((g) => g.grant_id !== revoke[1]);
      return route.fulfill({ json: { grant_id: revoke[1], state: "revoked" } });
    }
    const m = path.match(/^\/shared\/([^/]+)\/([^/]+)\/(update|update\/accept|update\/reject|apply-mode|stop|files|propose)$/);
    if (m) {
      const row = this.shared.find((s) => s.grant_id === m[2]);
      if (!row) return route.fulfill({ status: 404, json: { detail: "unknown shared item", code: "not_found" } });
      if (m[3] === "files")
        return route.fulfill({
          json: {
            peer_id: row.peer_id,
            grant_id: row.grant_id,
            kind: row.kind,
            local_id: row.local_id,
            title: row.title,
            base_revision: R7,
            files: [
              { path: "SKILL.md", text: SKILL_TEXT },
              { path: "references/style-guide-for-long-release-notes.md", text: "Keep it plain.\n" },
            ],
          },
        });
      if (m[3] === "propose") {
        const made = { operation_id: "q4Pd5gHiJkLmNoPqRsTuVw", state: "sending", detail: null, created_at: NOW(), updated_at: NOW() };
        Object.assign(row, { proposal: made });
        return route.fulfill({ status: 202, json: made });
      }
      if (m[3] === "update") return route.fulfill({ json: this.review(row) });
      if (m[3] === "update/accept") {
        if (this.acceptAnswer.status === 200) Object.assign(row, { update: null, in_sync: true });
        return route.fulfill(this.acceptAnswer);
      }
      if (m[3] === "update/reject") {
        Object.assign(row, { update: null, rejected: true });
        return route.fulfill({ json: { rejected: true } });
      }
      if (m[3] === "apply-mode") {
        Object.assign(row, { apply_mode: body?.mode });
        return route.fulfill({ json: row });
      }
      Object.assign(row, { state: "detached", end_reason: "stopped", update: null });
      return route.fulfill({ json: row });
    }
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  }

  proposalReview(p: Json) {
    const open = p.state === "pending";
    return {
      ...p,
      files: [{ path: "SKILL.md", change: "changed", diff: DIFF, cut: false }],
      scan: open || p.state === "stale" ? { ok: true } : null,
      shared_with: ["gpu-box", "ci-box"],
    };
  }

  review(row: Json) {
    if (row.kind === "specialist") return this.specialistReview(row);
    if (row.kind === "template") return this.templateReview(row);
    return {
      peer_id: row.peer_id,
      grant_id: row.grant_id,
      content: "c".repeat(64),
      digest: DIGEST,
      size: 4000,
      staged_at: NOW() - 600,
      items: [
        { kind: "skill", owner_id: row.owner_item_id, local_id: row.local_id, title: row.title, change: "changed", files: [{ path: "SKILL.md", change: "changed", diff: DIFF, cut: false }] },
      ],
      pinned: [
        { kind: "specialist", id: "release-captain", title: "Release captain", version: 4, skills: [row.local_id], in_share: false },
      ],
    };
  }

  /** A shared template's update (#2128 P4b): its body changed, and so did what its secret
   *  variable accepts, which clears the value this instance set for it. */
  templateReview(row: Json) {
    const token = `peer_${GPU.slice(0, 8)}_deploy_token`;
    return {
      peer_id: row.peer_id,
      grant_id: row.grant_id,
      content: "c".repeat(64),
      digest: DIGEST,
      size: 1500,
      staged_at: NOW() - 600,
      items: [
        {
          kind: "variable",
          owner_id: "deploy_token",
          local_id: token,
          title: "deploy_token",
          change: "changed",
          files: [{ path: "variable.json", change: "changed", diff: '@@ -1 +1 @@\n-{"pattern": null}\n+{"pattern": "^dt_[a-z0-9]+$"}\n', cut: false }],
          variable: { kind: "secret", arrives_empty: true, contract_changed: true, clears_value: true },
        },
        {
          kind: "template",
          owner_id: row.owner_item_id,
          local_id: row.local_id,
          title: row.title,
          change: "changed",
          files: [{ path: "template.json", change: "changed", diff: DIFF, cut: false }],
        },
      ],
      pinned: [],
      in_use: [],
      refused: null,
    };
  }

  /** A shared specialist's first update (#2128 P4): its pinned skill, and the job with no agent
   *  settled yet, because the owner's suggestion cannot run here. */
  specialistReview(row: Json) {
    return {
      peer_id: row.peer_id,
      grant_id: row.grant_id,
      content: "c".repeat(64),
      digest: DIGEST,
      size: 2000,
      staged_at: NOW() - 600,
      items: [
        { kind: "skill", owner_id: "changelog-writer", local_id: MIRROR, title: "Changelog writer", change: "unchanged", files: [] },
        {
          kind: "specialist",
          owner_id: row.owner_item_id,
          local_id: row.local_id,
          title: row.title,
          change: "new",
          files: [{ path: "specialist.json", change: "added", diff: '@@ -0,0 +1 @@\n+{"title": "Release captain"}\n', cut: false }],
          specialist: {
            title: row.title,
            summary: "Ships the release.",
            capacity: 2,
            skills: [MIRROR],
            suggests: { engine: "gemini", model: "gemini-pro", effort: null },
            kept: null,
            settled: null,
            settle_reason: "The owner suggests gemini · gemini-pro, but gemini cannot load skills. Choose what it runs on here.",
            grade: null,
          },
        },
      ],
      pinned: [{ kind: "specialist", id: row.local_id, title: row.title, version: 1, skills: [MIRROR], in_share: true }],
    };
  }
}

const SKILL = (id: string, body = "# skill\n\nDo it well.\n") => ({
  id,
  revision: "r".repeat(64),
  files: { "SKILL.md": body },
  gallery_origin: null,
  repo_origin: null,
});

async function prepare(page: Page, theme: "dark" | "light" = "dark"): Promise<{ fake: FakeShare; lib: FakeLibrary }> {
  const fake = await setup(page, undefined, theme);
  const lib = new FakeLibrary();
  // Registered after the fixture's catch-all federation route: Playwright asks the newest first.
  await page.route(/\/api\/federation\/library\//, (r) => lib.handle(r));
  await page.route(/\/api\/share\/imports$/, (r) => r.fulfill({ json: { imports: {} } }));
  const skills = [SKILL("tidy-commits"), SKILL(MIRROR), SKILL(MIRROR2), SKILL("pr-triage")];
  await page.route(/\/api\/library\/skills(\?.*)?$/, (r) => r.fulfill({ json: { skills } }));
  for (const s of skills)
    await page.route(new RegExp(`/api/library/skills/${s.id}$`), (r) => r.fulfill({ json: s }));
  return { fake, lib };
}

/** Every visible button and link in `scope` meets the 44 px floor on a phone (docs/design.md §8). */
async function phoneTargets(page: Page, scope: ReturnType<Page["locator"]>) {
  if (!isMobile(page)) return;
  const controls = scope.locator("button:visible, a[href]:visible");
  const n = await controls.count();
  for (let i = 0; i < n; i++) {
    const box = (await controls.nth(i).boundingBox())!;
    const what = (await controls.nth(i).getAttribute("aria-label")) || (await controls.nth(i).innerText()).trim();
    expect(box.height, `${what} height`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(box.width, `${what} width`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

test("Shared with me: one card per shared skill, its state in words, and no overflow", async ({ page }) => {
  await prepare(page);
  await page.goto(`${SKILLS_PATH}?view=shared`);
  const tabs = page.getByRole("navigation", { name: "Skill views" });
  await expect(tabs.getByRole("link", { name: "Shared with me" })).toHaveAttribute("aria-current", "page");
  const cards = page.getByTestId("shared-card");
  await expect(cards).toHaveCount(4);
  await expect(cards.nth(0)).toHaveAttribute("data-state", "in_sync");
  await expect(cards.nth(1)).toHaveAttribute("data-state", "waiting");
  await expect(cards.nth(2)).toHaveAttribute("data-state", "offline");
  await expect(cards.nth(3)).toHaveAttribute("data-state", "detached");
  await expect(page.getByTestId("shared-waiting")).toHaveText("1 update waiting for your review");
  // An origin is never a status hue: the shared-by badge is the same ink on every card.
  const badgeInk = (i: number) =>
    cards.nth(i).getByTestId("peer-badge").evaluate((el) => getComputedStyle(el).color);
  expect(await badgeInk(0)).toBe(await badgeInk(1));
  await noHorizontalOverflow(page);
  await phoneTargets(page, page.getByTestId("shared-grid"));
});

test("an update is reviewed with its diff, nothing changes before Accept, and Accept names the digest", async ({ page }) => {
  const { lib } = await prepare(page);
  await page.goto(`${SKILLS_PATH}?view=shared`);
  const waiting = page.getByTestId("shared-card").nth(1);
  await waiting.getByTestId("shared-review").click();
  const sheet = page.getByRole("dialog", { name: "Review shared update" });
  await expect(sheet.getByTestId("library-review-diff")).toContainText("Skip any PR labelled");
  await expect(sheet.getByTestId("library-review-pinned")).toContainText("your item · not in this share");
  // Reading the review wrote nothing.
  expect(lib.writes).toEqual([]);
  // The action row stays on screen under a long diff (the phone's pinned sheet).
  const accept = sheet.getByTestId("library-review-accept");
  if (isMobile(page)) await expect(accept).toBeInViewport();
  const box = (await accept.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await noHorizontalOverflow(page);
  await accept.click();
  await expect(sheet.getByTestId("library-review-done")).toContainText("Accepted.");
  expect(lib.writes).toEqual([{ path: `/shared/${GPU}/${G2}/update/accept`, body: { digest: DIGEST }, csrf: CSRF }]);
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(page.getByTestId("shared-card").nth(1)).toHaveAttribute("data-state", "in_sync");
});

test("a stale accept writes nothing and says so; Accept is semantically off for a non-owner process", async ({ page }) => {
  const { lib } = await prepare(page);
  lib.acceptAnswer = { status: 409, json: { detail: "that update is no longer waiting", code: "gone" } };
  await page.goto(`${SKILLS_PATH}?view=shared`);
  await page.getByTestId("shared-card").nth(1).getByTestId("shared-review").click();
  const sheet = page.getByRole("dialog", { name: "Review shared update" });
  await sheet.getByTestId("library-review-accept").click();
  await expect(sheet.getByTestId("library-review-error")).toContainText("Nothing was written");
  await expect(sheet.getByTestId("library-review-done")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);

  lib.owner = false;
  await page.reload();
  await page.getByTestId("shared-card").nth(1).getByTestId("shared-review").click();
  const again = page.getByRole("dialog", { name: "Review shared update" });
  const accept = again.getByTestId("library-review-accept");
  await expect(accept).toBeDisabled();
  // Not from the keyboard either.
  await accept.focus().catch(() => {});
  await page.keyboard.press("Enter");
  expect(lib.writes.filter((w) => w.path.endsWith("/accept"))).toHaveLength(1);
});

test("Share with a peer… from a skill: Use, Never, what goes along, the secrets statement, and a scan refusal", async ({ page }) => {
  const { lib } = await prepare(page);
  await page.goto(`${SKILLS_PATH}/tidy-commits`);
  await page.getByTestId("library-more").click();
  await page.getByTestId("library-share-open").click();
  const dialog = page.getByRole("dialog", { name: "Share with a peer" });
  const access = dialog.getByRole("radiogroup", { name: "Access" });
  await expect(access.getByRole("radio", { name: /^Use/ })).toHaveAttribute("aria-checked", "true");
  await expect(access.getByRole("radio", { name: /^Edit/ })).toBeEnabled();
  await expect(dialog.getByRole("radio", { name: "Never" })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByTestId("library-share-secrets")).toContainText("Known secret values never travel.");
  await expect(dialog.getByTestId("library-share-items")).toContainText("Tidy commits");
  // The action row is reachable on a phone (the sheet pins it).
  const go = dialog.getByTestId("library-share-go");
  if (isMobile(page)) await expect(go).toBeInViewport();
  await phoneTargets(page, dialog.locator('[data-testid="library-share-body"] [role="radiogroup"]'));
  await noHorizontalOverflow(page);
  await go.click();
  await expect(dialog.getByTestId("library-share-done")).toContainText("Shared with gpu-box (Use) · no expiry");
  const made = lib.writes.find((w) => w.path === "/grants");
  expect(made?.body).toEqual({ level: "use", kind: "skill", id: "tidy-commits", peer_id: GPU, expires_in: null });
  await expect(dialog.getByTestId("library-share-grant")).toContainText("gpu-box");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  lib.previewRefusal = 'Skill tidy-commits: "SKILL.md" line 3 holds one of your stored secrets';
  await page.getByTestId("library-more").click();
  await page.getByTestId("library-share-open").click();
  const refused = page.getByRole("dialog", { name: "Share with a peer" }).getByTestId("library-share-refused");
  await expect(refused).toContainText('"SKILL.md" line 3');
  await expect(page.getByTestId("library-share-go")).toBeDisabled();
});

test("a synced copy's page says who shares it, offers a local copy, and is not shared onward", async ({ page }) => {
  await prepare(page);
  await page.goto(`${SKILLS_PATH}/${MIRROR}`);
  await expect(page.getByTestId("mirror-note")).toContainText("Shared by gpu-box");
  await page.getByTestId("library-more").click();
  await expect(page.getByRole("menuitem", { name: "Make a local copy" })).toBeVisible();
  await expect(page.getByTestId("library-share-open")).toHaveCount(0);
});

test("Settings → Peers lists library shares in both directions; revoke and stop are confirmed", async ({ page }) => {
  const { lib } = await prepare(page);
  lib.sharedDelayMs = 1_500;
  await page.goto(settingsPath("peers"));
  const row = page.locator(`[data-testid="peer-row"][data-peer="${GPU}"]`);
  const shares = row.getByTestId("peer-library-shares");
  // An update waits, so the list opens by itself, also though the shared list arrives on its own
  // request after the row.
  await expect(shares.getByTestId("peer-library-counts")).toContainText("1 shared · 4 received · update waiting");
  const toggle = shares.getByRole("button", { name: /^Library/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(shares.getByTestId("peer-library-grant")).toBeVisible();
  await expect(shares.getByTestId("peer-library-grant")).toContainText("+ 2 skills · Never");
  const received = shares.getByTestId("peer-library-received");
  await expect(received).toHaveCount(4);
  await expect(received.nth(3)).toContainText("No longer shared");
  await phoneTargets(page, shares.getByTestId("peer-library-in"));
  await noHorizontalOverflow(page);

  await shares.getByRole("button", { name: "Revoke Research brief for gpu-box" }).click();
  const confirm = page.getByRole("dialog", { name: "Revoke “Research brief” for gpu-box?" });
  await expect(confirm).toContainText("Nothing is deleted on either side.");
  await confirm.getByRole("button", { name: "Revoke", exact: true }).click();
  await expect(shares.getByTestId("peer-library-counts")).toContainText("0 shared");
  expect(lib.writes.map((w) => w.path)).toContain(`/grants/${OUT}/revoke`);

  await shares.getByRole("button", { name: "Stop syncing Changelog writer" }).click();
  const stop = page.getByRole("dialog", { name: "Stop syncing “Changelog writer”?" });
  await expect(stop).toContainText("Your copy stays and becomes an ordinary skill you can edit.");
  await stop.getByRole("button", { name: "Stop syncing" }).click();
  await expect(received.nth(0)).toHaveAttribute("data-state", "detached");
  // An automatic share goes back to review in one tap, with nothing waiting to accept.
  await shares.getByRole("button", { name: "Review each update of Release notes style" }).click();
  await expect.poll(() => lib.writes.map((w) => w.path)).toContain(`/shared/${GPU}/${G3}/apply-mode`);
  expect(lib.writes.find((w) => w.path.endsWith(`${G3}/apply-mode`))?.body).toEqual({ mode: "review" });
  await expect(received.nth(2)).toContainText("updates: Reviewed");
  // A peer that shares nothing and is shared nothing says so.
  const quiet = page.locator(`[data-testid="peer-row"][data-peer="${LAPTOP}"]`).getByTestId("peer-library-shares");
  await expect(quiet.getByTestId("peer-library-counts")).toContainText("0 shared · 0 received");
  // Nothing waits there: it stays closed until the operator opens it.
  const quietToggle = quiet.getByRole("button", { name: /^Library/ });
  await expect(quietToggle).toHaveAttribute("aria-expanded", "false");
  await quietToggle.click();
  await expect(quietToggle).toHaveAttribute("aria-expanded", "true");
  await expect(quiet.getByTestId("peer-library-out")).toBeVisible();
});

test("an Edit share: Propose a change opens an editor, and Send writes every text file (#2128 P3)", async ({ page }) => {
  const { lib } = await prepare(page);
  await page.goto(`${SKILLS_PATH}?view=shared`);
  const card = page.getByTestId("shared-card").nth(0);
  await card.getByTestId("shared-more").click();
  await page.getByTestId("shared-propose").click();
  const sheet = page.getByRole("dialog", { name: "Propose a change" });
  await expect(sheet.getByTestId("library-propose-lead")).toContainText("nothing changes here until gpu-box accepts it");
  const text = sheet.getByTestId("library-propose-text");
  await expect(text).toHaveValue(SKILL_TEXT);
  const send = sheet.getByTestId("library-propose-send");
  await expect(send).toBeDisabled();
  await text.fill(SKILL_TEXT.replace("end of the line.", "end of the line: (#123)."));
  await expect(sheet.getByTestId("library-propose-file").first()).toContainText("edited");
  if (isMobile(page)) await expect(send).toBeInViewport();
  expect((await send.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await phoneTargets(page, sheet.locator('[aria-label="Files"]'));
  await noHorizontalOverflow(page);
  await send.click();
  await expect(sheet.getByTestId("library-propose-done")).toContainText("Your copy stays as it is until gpu-box accepts");
  const w = lib.writes.find((x) => x.path.endsWith("/propose"));
  expect(w).toEqual({
    path: `/shared/${GPU}/${G1}/propose`,
    body: {
      files: {
        "SKILL.md": SKILL_TEXT.replace("end of the line.", "end of the line: (#123)."),
        "references/style-guide-for-long-release-notes.md": "Keep it plain.\n",
      },
      base_revision: R7,
    },
    csrf: CSRF,
  });
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(card.getByTestId("shared-proposal")).toContainText("Sending your change to gpu-box");
});

test("the owner reviews a proposed change (board 4): base, current, the re-scan, the diff, and a stale one", async ({ page }) => {
  const { lib } = await prepare(page);
  const proposal = {
    peer_id: GPU,
    peer_name: "gpu-box",
    operation_id: OP,
    grant_id: OUT,
    kind: "skill",
    id: "changelog-writer",
    title: "Changelog writer",
    state: "pending",
    detail: null,
    received_at: NOW() - 300,
    decided_at: null,
    base_revision: R7,
    current_revision: R7,
    stale: false,
  };
  lib.proposals = [proposal];
  await page.goto(settingsPath("peers"));
  const shares = page.locator(`[data-testid="peer-row"][data-peer="${GPU}"]`).getByTestId("peer-library-shares");
  await expect(shares.getByTestId("peer-library-proposed-count")).toContainText("1 change proposed");
  await expect(shares.getByTestId("peer-library-edits-mode")).toHaveText("Apply their changes automatically…");
  await shares.getByTestId("peer-library-proposal-review").click();
  const sheet = page.getByRole("dialog", { name: "Review proposed change" });
  await expect(sheet.getByTestId("library-proposal-meta")).toContainText("Based on 7a1b2c3");
  await expect(sheet.getByTestId("library-proposal-scan")).toHaveText("Checked for your stored secrets: none found");
  await expect(sheet.getByTestId("library-proposal-diff")).toContainText("Skip any PR labelled");
  await expect(sheet.getByTestId("library-proposal-reach")).toContainText("(gpu-box, ci-box)");
  // Reading the proposal wrote nothing.
  expect(lib.writes).toEqual([]);
  const accept = sheet.getByTestId("library-proposal-accept");
  if (isMobile(page)) await expect(accept).toBeInViewport();
  expect((await accept.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await noHorizontalOverflow(page);
  // The owner saved in between: the accept is refused and the change reads stale.
  lib.proposalAccept = { status: 409, json: { detail: "the item changed since this change was made", code: "stale" } };
  await accept.click();
  await expect(sheet.getByTestId("library-proposal-error")).toContainText("Nothing was written");
  await expect(sheet.getByTestId("library-proposal-stale")).toContainText("Changed since they wrote this");
  await expect(accept).toBeDisabled();
  await sheet.getByText("Close", { exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(shares.getByTestId("peer-library-proposal")).toHaveAttribute("data-state", "stale");
});

test("a shared specialist (#2128 P4): its own Shared with me, and the review asks what it runs on here", async ({ page }) => {
  const { lib } = await prepare(page);
  lib.shared.push({
    ...lib.shared[1],
    grant_id: "r5Qe6hIjKlMnOpQrStUvWx",
    kind: "specialist",
    owner_item_id: "release-captain",
    title: "Release captain",
    local_id: null,
  });
  await page.goto(`${SPECIALISTS_PATH}?view=shared`);
  const tabs = page.getByRole("navigation", { name: "Specialist views" });
  await expect(tabs.getByRole("link", { name: "Shared with me" })).toHaveAttribute("aria-current", "page");
  const cards = page.getByTestId("shared-card");
  await expect(cards).toHaveCount(1);
  await cards.first().getByTestId("shared-review").click();
  const sheet = page.getByRole("dialog", { name: "Review shared update" });
  const runs = sheet.getByTestId("library-review-runs");
  await expect(runs).toContainText("Choose what it runs on here.");
  // Its own mirror is re-pinned by the same apply: never listed as an item to re-save.
  await expect(sheet.getByTestId("library-review-pinned")).toHaveCount(0);
  const accept = sheet.getByTestId("library-review-accept");
  await expect(accept).toBeDisabled();
  const agent = runs.getByLabel("Agent for Release captain");
  if (isMobile(page)) expect((await agent.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await agent.selectOption("claude");
  await expect(accept).toBeEnabled();
  await noHorizontalOverflow(page);
  expect(lib.writes).toEqual([]);
  await accept.click();
  await expect(sheet.getByTestId("library-review-done")).toContainText("Accepted.");
  expect(lib.writes).toEqual([
    {
      path: `/shared/${GPU}/r5Qe6hIjKlMnOpQrStUvWx/update/accept`,
      body: { digest: DIGEST, settle: { engine: "claude", model: "default", effort: null } },
      csrf: CSRF,
    },
  ]);
});

test("a shared template (#2128 P4b): Templates › Shared with me, and the review says a secret's value will be cleared", async ({ page }) => {
  const { lib } = await prepare(page);
  await page.route(/\/api\/templates$/, (r) => r.fulfill({ json: { templates: [], limits: { name_max: 120 } } }));
  lib.shared.push({
    ...lib.shared[1],
    grant_id: "s6Rf7iJkLmNoPqRsTuVwXy",
    kind: "template",
    owner_item_id: "deploy-note",
    title: "Deploy note",
    local_id: `peer-${GPU.slice(0, 8)}-deploy-note`,
  });
  await page.goto(`${TEMPLATES_PATH}?view=shared`);
  await expect(page.getByRole("tab", { name: "Shared with me" })).toHaveAttribute("aria-selected", "true");
  const cards = page.getByTestId("shared-card");
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("Template");
  await cards.first().getByTestId("shared-review").click();
  const sheet = page.getByRole("dialog", { name: "Review shared update" });
  const vars = sheet.getByTestId("library-review-variables");
  await expect(vars).toContainText("Value will be cleared");
  await expect(vars).toContainText("accepting clears the value you set for it");
  const accept = sheet.getByTestId("library-review-accept");
  await expect(accept).toBeEnabled();
  if (isMobile(page)) {
    await accept.scrollIntoViewIfNeeded();
    await expect(accept).toBeInViewport();
    expect((await accept.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
  await noHorizontalOverflow(page);
  expect(lib.writes).toEqual([]);
  await accept.click();
  await expect(sheet.getByTestId("library-review-done")).toContainText("Accepted.");
  expect(lib.writes).toEqual([
    { path: `/shared/${GPU}/s6Rf7iJkLmNoPqRsTuVwXy/update/accept`, body: { digest: DIGEST }, csrf: CSRF },
  ]);
});
