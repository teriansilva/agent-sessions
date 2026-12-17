import type { ReactNode } from "react";
import { inlineMarkup } from "./inlineMarkup";

/** Block formatter for AGENT-AUTHORED text (#1168) — the NEEDS YOU details' "last words". Every
 *  engine's final message is markdown, so the structure an operator reads by (bullets, headings,
 *  code) is mapped onto React elements from a deliberately small, ENUMERATED subset:
 *
 *    `- ` / `* ` / `+ ` lines → <ul><li>     `1. ` / `1) ` lines → <ol><li>
 *    `# …` … `###### …`       → <strong> line      ``` fences      → <pre><code>
 *    blank line               → paragraph break    inline          → `inlineMarkup` (bold, italic,
 *                                                                code, http(s)/mailto links, #2685)
 *    GFM pipe table — a `|` header row, then a delimiter row (`|---|:--:|--:|`, one cell per
 *    header cell), then `|` body rows → <div data-md="table"><table> (thead/tbody, cells through
 *    `inlineMarkup`, the delimiter's alignment honoured). Outer pipes are optional, `\|` is a
 *    literal pipe, a ragged row is padded/truncated to the header's width. A `|` line without a
 *    valid delimiter row under it stays a paragraph. The wrapper scrolls sideways, so a wide table
 *    never widens the column it sits in.
 *
 *  Same rule as `inlineMarkup` (#744): there is NO html sink — no `dangerouslySetInnerHTML`, no
 *  markdown library — so an image, raw HTML, a link that is not an http(s)/mailto URL (#2685), or anything
 *  else outside the subset stays the literal characters it is. The text is a transcript the app doesn't control; prompt-injected
 *  markup must never become live markup in the app's chrome.
 *
 *  It never throws on a partial message: the server caps last words from the END (`…` + tail), so
 *  the text can open mid-list or inside a fence. An unclosed fence runs to the end as code. */
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
/** A delimiter-row cell: dashes, with an optional colon at either end for alignment. */
const DELIM_CELL = /^:?-+:?$/;

type Align = "left" | "center" | "right" | null;

type Block =
  | { kind: "p"; lines: string[] }
  | { kind: "h"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; start: number; items: string[] }
  | { kind: "code"; lines: string[] }
  | { kind: "table"; align: Align[]; head: string[]; rows: string[][] };

/** A row's cells: outer pipes dropped, split on every pipe not escaped as `\|` (which becomes a
 *  literal pipe), each cell trimmed. Null when the line has no unescaped pipe at all. */
function cells(line: string): string[] | null {
  const parts: string[] = [];
  let cur = "";
  let pipes = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      parts.push(cur);
      cur = "";
      pipes++;
    } else cur += ch;
  }
  if (!pipes) return null;
  parts.push(cur);
  if (!parts[0].trim()) parts.shift(); // a leading pipe
  if (parts.length > 1 && !parts[parts.length - 1].trim()) parts.pop(); // a trailing pipe
  return parts.map((c) => c.trim());
}

/** The header + delimiter rows starting at `i`, when they open a table: the header has a pipe, the
 *  next line is a delimiter row (with a pipe of its own) with exactly as many cells. */
function tableAt(lines: string[], i: number): { head: string[]; align: Align[] } | null {
  if (i + 1 >= lines.length) return null;
  const head = cells(lines[i]);
  const delim = cells(lines[i + 1]);
  if (!head || !delim || delim.length !== head.length || !delim.every((c) => DELIM_CELL.test(c)))
    return null;
  const align = delim.map((c): Align => {
    const l = c.startsWith(":");
    const r = c.endsWith(":");
    return l && r ? "center" : r ? "right" : l ? "left" : null;
  });
  return { head, align };
}

function parse(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1]))
        code.push(lines[i++]);
      i++; // the closing fence (or past the end when unclosed)
      blocks.push({ kind: "code", lines: code });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: "h", text: heading[1] });
      i++;
      continue;
    }
    const table = tableAt(lines, i);
    if (table) {
      const width = table.head.length;
      const rows: string[][] = [];
      i += 2;
      // Body rows run until a blank line, a line with no pipe, or another block's opener.
      while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i])) {
        const row = cells(lines[i]);
        if (!row) break;
        rows.push(Array.from({ length: width }, (_, c) => row[c] ?? ""));
        i++;
      }
      blocks.push({ kind: "table", align: table.align, head: table.head, rows });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      const items: string[] = [];
      const re = bullet ? BULLET : ORDERED;
      while (i < lines.length && lines[i].trim()) {
        const m = re.exec(lines[i]);
        if (m) items.push(bullet ? m[1] : m[2]);
        else if (/^\s/.test(lines[i]) && items.length && !FENCE.test(lines[i]))
          items[items.length - 1] += `\n${lines[i].trim()}`; // an indented continuation
        else break;
        i++;
      }
      blocks.push(
        bullet
          ? { kind: "ul", items }
          : { kind: "ol", start: Number(ordered![1]), items },
      );
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE.test(lines[i]) &&
      !HEADING.test(lines[i]) &&
      !BULLET.test(lines[i]) &&
      !ORDERED.test(lines[i]) &&
      !tableAt(lines, i) // a table directly under a line of prose (no blank between) still opens
    )
      para.push(lines[i++]);
    blocks.push({ kind: "p", lines: para });
  }
  return blocks;
}

export function blockMarkup(text: string): ReactNode[] {
  return parse(text).map((b, key) => {
    switch (b.kind) {
      case "h":
        return (
          <p key={key}>
            <strong>{inlineMarkup(b.text)}</strong>
          </p>
        );
      case "ul":
        return (
          <ul key={key}>
            {b.items.map((it, j) => (
              <li key={j}>{inlineMarkup(it)}</li>
            ))}
          </ul>
        );
      case "ol":
        return (
          <ol key={key} start={b.start}>
            {b.items.map((it, j) => (
              <li key={j}>{inlineMarkup(it)}</li>
            ))}
          </ol>
        );
      case "table": {
        const style = (c: number) =>
          b.align[c] ? { textAlign: b.align[c]! } : undefined;
        return (
          <div key={key} data-md="table">
            <table>
              <thead>
                <tr>
                  {b.head.map((h, c) => (
                    <th key={c} style={style(c)}>
                      {inlineMarkup(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              {b.rows.length ? (
                <tbody>
                  {b.rows.map((row, r) => (
                    <tr key={r}>
                      {row.map((cell, c) => (
                        <td key={c} style={style(c)}>
                          {inlineMarkup(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ) : null}
            </table>
          </div>
        );
      }
      case "code":
        return (
          <pre key={key}>
            <code>{b.lines.join("\n")}</code>
          </pre>
        );
      default:
        return <p key={key}>{inlineMarkup(b.lines.join("\n"))}</p>;
    }
  });
}
