/** HQ's forge cards (#2998), in a real browser, desktop and mobile: the whole text it posts is on the
 *  card before the tap, folded behind "Show all" when long; Post it stays off until the text is
 *  there; and what it wrote is one tap away, on the card and on the line of an act of HQ's own. */
import { expect, test } from "@playwright/test";

import { openAsk, pickConversation } from "./askSidebar";
import { decideRoute, minTarget, noSidewaysScroll, open, PID, shell } from "./askOperationShell";

const URL = "https://git.example.com/ops/app/issues/12#issuecomment-901";
const card = (over: Record<string, unknown> = {}) => ({
  action_id: PID,
  kind: "operation",
  op: "forge.comment",
  risk: "external",
  label: "Comment on the forge",
  verb: "Post it",
  title: "ops/app#12",
  text: "Comments on ops/app#12, as “jordan” on git.example.com.",
  needs: [],
  state: "pending",
  summary: "",
  reason: "",
  can_confirm: true,
  can_dismiss: true,
  content: true,
  ...over,
});
const SAID = "Commented on ops/app#12, as “jordan” on git.example.com.";

test("the comment is on the card in full before it is posted, and its page after", async ({ page }) => {
  const fake = await shell(page, card());
  let show = () => {};
  const held = new Promise<void>((go) => (show = go));
  const text = [...Array.from({ length: 30 }, (_, i) => `line ${i + 1}`), "<b>last</b>"].join("\n");
  await page.route(`**/api/ask/proposals/${PID}/content`, async (r) => {
    await held;
    await r.fulfill({ json: { kind: "text", text } });
  });
  await decideRoute(fake, page, { state: "done", summary: SAID, forge_url: URL });
  const c = await open(page);
  await expect(c).toContainText("as “jordan” on git.example.com");
  await expect(c).toContainText("ProposalForge");
  await expect(c.getByTestId("ask-operation-confirm")).toBeDisabled();
  show();
  const said = c.getByTestId("ask-forge-text");
  await expect(said).toContainText("line 12");
  await expect(said).not.toContainText("line 13");
  await c.getByTestId("ask-library-more").click();
  await expect(said).toContainText("<b>last</b>"); // text, never markup
  await noSidewaysScroll(page);
  await c.getByTestId("ask-operation-confirm").click();
  const link = c.getByTestId("ask-open-forge");
  await expect(link).toHaveAttribute("href", URL, { timeout: 20_000 });
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await minTarget(link);
  await noSidewaysScroll(page);
});

test("what HQ posted itself is one line with its page", async ({ page }) => {
  await shell(
    page,
    card({ state: "done", summary: SAID, forge_url: URL, line: true, decided_by: "hq",
      can_confirm: false, can_dismiss: false }), // prettier-ignore
  );
  await page.goto("/dashboard");
  const panel = await openAsk(page);
  await pickConversation(panel);
  const line = panel.getByTestId("ask-act-line");
  await expect(line).toContainText(SAID);
  await expect(panel.getByTestId("ask-operation")).toHaveCount(0);
  const link = line.getByTestId("ask-open-forge");
  await expect(link).toHaveAttribute("href", URL);
  await minTarget(link);
  await noSidewaysScroll(page);
});
