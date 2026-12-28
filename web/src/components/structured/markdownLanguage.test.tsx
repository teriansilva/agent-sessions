import { I18nProvider } from "@lingui/react";
import { compileMessage } from "@lingui/message-utils/compileMessage";
import { act, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { resetI18nForTests } from "../../lib/i18n/runtime";
import { i18n, startVisitorLanguage } from "../../lib/i18n/viewer";
import { Markdown } from "./Markdown";
import { markdownTree } from "./markdownTree";

// Agent text painted in English before the reader's language lands (a public viewer renders first
// and fetches its catalogs after) follows the language without the text changing (Hermes on
// #2971): the image placeholder and the code block's copy button re-render, while the parse and
// the retained tree stay as they are.

afterEach(() => {
  resetI18nForTests();
  document.documentElement.lang = "en";
});

const GERMAN = {
  "de/publicPage.json": () =>
    Promise.resolve({
      "markdown.image": compileMessage("[Bild]"),
      "markdown.imageAlt": compileMessage("[Bild: {alt}]"),
      "markdown.copyCode": compileMessage("Code kopieren"),
      "markdown.copy": compileMessage("kopieren"),
      "markdown.copied": compileMessage("kopiert"),
    }),
};

const TEXT = "![a diagram](https://example.invalid/x.png) ![](https://example.invalid/y.png)\n\n```ts\nx\n```";

async function german() {
  await act(async () => {
    await startVisitorLanguage(["publicPage"], ["de-DE"], GERMAN);
  });
}

test("Markdown's placeholders and copy button follow a language that lands after them", async () => {
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <Markdown text={TEXT} />
    </I18nProvider>,
  );
  expect(container).toHaveTextContent("[image: a diagram] [image]");
  expect(container.querySelector("button")).toHaveAccessibleName("Copy code");
  await german();
  expect(container).toHaveTextContent("[Bild: a diagram] [Bild]");
  expect(container.querySelector("button")).toHaveAccessibleName("Code kopieren");
  expect(container.querySelector("img")).toBeNull();
});

test("a retained markdownTree follows it too, and is still the same tree", async () => {
  const tree = markdownTree(TEXT);
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <div>{tree}</div>
    </I18nProvider>,
  );
  expect(container).toHaveTextContent("[image: a diagram] [image]");
  await german();
  expect(markdownTree(TEXT)).toBe(tree);
  expect(container).toHaveTextContent("[Bild: a diagram] [Bild]");
  expect(container.querySelector("button")).toHaveAccessibleName("Code kopieren");
});
