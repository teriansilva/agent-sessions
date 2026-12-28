import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { ArtifactMarkdown } from "./ArtifactMarkdown";
import { ENGLISH_WORDS, fillWords, readWords } from "./markdownWords";

/** The hosted renderer's words (#2970): English is the catalog's, the page's `data-words` replace
 *  them word by word, and a broken attribute is English. */

const GERMAN = {
  copyCode: "Code kopieren",
  copy: "Kopieren",
  copied: "Kopiert",
  image: "[Bild]",
  imageAlt: "[Bild: {alt}]",
  text: "Text",
  frontMatter: "Front Matter",
  remoteImage: "Externes Bild",
  remoteFrom: "von {host}, hier nicht geladen.",
  remoteFromAlt: "{alt} — von {host}, hier nicht geladen.",
  openLink: "Link öffnen ↗",
};

test("the English fallback is the catalog's English, on the server and in the file viewer", () => {
  // Read as files: a catalog import is compiled by the i18n plugin.
  const read = (ns: string) =>
    JSON.parse(readFileSync(resolve(__dirname, `../../../locales/en/${ns}.json`), "utf8")) as Record<string, string>;
  const server = read("server");
  const files = read("files");
  for (const [key, english] of Object.entries(ENGLISH_WORDS)) {
    expect(server[`markdown.${key}`], key).toBe(english);
  }
  for (const key of ["copyCode", "copy", "copied", "frontMatter", "remoteImage", "remoteFrom", "remoteFromAlt", "openLink"] as const) {
    expect(files[`markdown.${key}`], key).toBe(ENGLISH_WORDS[key]);
  }
});

test("readWords takes each known string and keeps English for the rest", () => {
  expect(readWords(undefined)).toBe(ENGLISH_WORDS);
  expect(readWords("{not json")).toBe(ENGLISH_WORDS);
  expect(readWords("[1]")).toBe(ENGLISH_WORDS);
  const w = readWords(JSON.stringify({ copy: "Kopieren", copied: 3, extra: "x", openLink: "" }));
  expect(w.copy).toBe("Kopieren");
  expect(w.copied).toBe("Copied");
  expect(w.openLink).toBe("Open link ↗");
  expect("extra" in w).toBe(false);
});

test("fillWords fills in one pass: a value is never read again", () => {
  expect(fillWords("{alt} — from {host}", { alt: "{host}", host: "h.example" })).toBe("{host} — from h.example");
});

test("the renderer shows the page's words", () => {
  const text = "---\na: 1\n---\n\n```\nx\n```\n\n![pic](https://img.example/a.png)\n\n![](data:x)\n";
  render(<ArtifactMarkdown path="/r.md" text={text} words={GERMAN} />);
  expect(screen.getAllByRole("button", { name: "Code kopieren" })).toHaveLength(2);
  expect(screen.getAllByText("Kopieren")).toHaveLength(2);
  expect(screen.getByText("Front Matter")).toBeTruthy();
  expect(screen.getByText("Text")).toBeTruthy();
  expect(screen.getByText("Externes Bild")).toBeTruthy();
  expect(screen.getByText("pic — von img.example, hier nicht geladen.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Link öffnen ↗" })).toBeTruthy();
  expect(screen.getByText("[Bild]")).toBeTruthy();
});
