import { render } from "@testing-library/react";
import { expect, test } from "vitest";
import { blockMarkup } from "./blockMarkup";

/** #1168: the NEEDS YOU last words render their markdown structure — and nothing outside the
 *  enumerated subset becomes markup, because the input is agent text nobody here controls. */

function html(text: string): string {
  const { container } = render(<div>{blockMarkup(text)}</div>);
  return (container.firstChild as HTMLElement).innerHTML;
}

test("a bulleted report with bold labels and code renders as a list (#1168)", () => {
  const out = html(
    "Status:\n\n- **Checkouts:** under `~/agentwork/`.\n- **Next phases:** P5 waits on #832.",
  );
  expect(out).toBe(
    "<p>Status:</p><ul>" +
      "<li><strong>Checkouts:</strong> under <code>~/agentwork/</code>.</li>" +
      "<li><strong>Next phases:</strong> P5 waits on #832.</li></ul>",
  );
});

test("ordered lists keep their start, and indented lines continue an item", () => {
  expect(html("3. one\n   more\n4. two")).toBe(
    '<ol start="3"><li>one\nmore</li><li>two</li></ol>',
  );
});

test("headings become a bold line, fences a code block — closed or not", () => {
  expect(html("## Done\n```sh\nrm **x**\n```\nafter")).toBe(
    "<p><strong>Done</strong></p><pre><code>rm **x**</code></pre><p>after</p>",
  );
  expect(html("```\nunclosed")).toBe("<pre><code>unclosed</code></pre>");
});

test("a tail-capped message that opens mid-sentence is a plain paragraph", () => {
  expect(html("…nd the fix is in.\n- next")).toBe(
    "<p>…nd the fix is in.</p><ul><li>next</li></ul>",
  );
});

test("unsafe-scheme links, images and raw HTML stay literal text — no html sink (#1168)", () => {
  const out = html(
    '- [click](javascript:alert(1)) ![x](y) <img src=x onerror="1"><script>1</script>',
  );
  expect(out).not.toContain("<a");
  expect(out).not.toContain("<img");
  expect(out).not.toContain("<script");
  expect(out).toContain("&lt;script&gt;");
});

test("an answer's markdown link renders as a link — the reported issue link (#2685)", () => {
  const out = html(
    "See [BattleLab for Windows (#2078)](https://forge.example/agent-sessions/issues/2078).",
  );
  expect(out).toBe(
    '<p>See <a href="https://forge.example/agent-sessions/issues/2078" target="_blank" rel="noopener noreferrer">BattleLab for Windows (#2078)</a>.</p>',
  );
});

test("plain text passes through as one paragraph", () => {
  expect(html("Which option do you want?")).toBe(
    "<p>Which option do you want?</p>",
  );
});

/** HQ answers carry GFM pipe tables; each row read as a literal `| … |` line. */
const HQ_TABLE =
  "Forgejo lists **14 open PRs**. **No merges are confirmed.**\n\n" +
  "| PRs | Subagent status |\n" +
  "|---|---|\n" +
  "| #1979, #1971, #1964 | Worker started; waiting for permission in its session. |\n" +
  "| #1956, #1957 | Launch card awaits your approval. |\n\n" +
  "Approve the pending launch card.";

test("a GFM pipe table renders as a table, cells through inlineMarkup", () => {
  expect(html(HQ_TABLE)).toBe(
    "<p>Forgejo lists <strong>14 open PRs</strong>. <strong>No merges are confirmed.</strong></p>" +
      '<div data-md="table"><table>' +
      "<thead><tr><th>PRs</th><th>Subagent status</th></tr></thead><tbody>" +
      "<tr><td>#1979, #1971, #1964</td><td>Worker started; waiting for permission in its session.</td></tr>" +
      "<tr><td>#1956, #1957</td><td>Launch card awaits your approval.</td></tr>" +
      "</tbody></table></div>" +
      "<p>Approve the pending launch card.</p>",
  );
});

test("outer pipes are optional, alignment is honoured, `\\|` stays a literal pipe", () => {
  const out = html("a | b | c\n:-- | :-: | --:\n`x\\|y` | **2** | 3");
  expect(out).toBe(
    '<div data-md="table"><table><thead><tr>' +
      '<th style="text-align: left;">a</th><th style="text-align: center;">b</th>' +
      '<th style="text-align: right;">c</th></tr></thead><tbody><tr>' +
      '<td style="text-align: left;"><code>x|y</code></td>' +
      '<td style="text-align: center;"><strong>2</strong></td>' +
      '<td style="text-align: right;">3</td></tr></tbody></table></div>',
  );
});

test("ragged rows are padded or truncated to the header's width", () => {
  const out = html("| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |");
  expect(out).toContain("<tr><td>1</td><td></td></tr><tr><td>1</td><td>2</td></tr>");
  expect(out).not.toContain(">3<");
});

test("a table directly under prose opens, and ends at a line without a pipe", () => {
  expect(html("Here:\n| a |\n|---|\n| 1 |\nAfter")).toBe(
    "<p>Here:</p>" +
      '<div data-md="table"><table><thead><tr><th>a</th></tr></thead>' +
      "<tbody><tr><td>1</td></tr></tbody></table></div><p>After</p>",
  );
});

test("pipe lines without a valid delimiter row stay a paragraph", () => {
  expect(html("| a | b |\n| 1 | 2 |")).toBe("<p>| a | b |\n| 1 | 2 |</p>");
  // A delimiter with the wrong cell count is no delimiter.
  expect(html("| a | b |\n|---|\n| 1 | 2 |")).toBe("<p>| a | b |\n|---|\n| 1 | 2 |</p>");
  expect(html("a | b\n---")).toBe("<p>a | b\n---</p>");
});

test("a safe link inside a table cell is an anchor (#2685)", () => {
  const out = html(
    "| PR | Link |\n|---|---|\n| #2078 | [BattleLab for Windows (#2078)](https://forge.example/agent-sessions/issues/2078) |",
  );
  expect(out).toContain(
    '<a href="https://forge.example/agent-sessions/issues/2078" target="_blank" rel="noopener noreferrer">BattleLab for Windows (#2078)</a>',
  );
});

test("markup inside table cells stays literal text — no html sink", () => {
  const out = html(
    '| x |\n|---|\n| <img src=x onerror="1"> [y](javascript:alert(1)) <script>1</script> |',
  );
  expect(out).not.toContain("<img");
  expect(out).not.toContain("<a");
  expect(out).not.toContain("<script");
  expect(out).toContain("&lt;script&gt;");
});
