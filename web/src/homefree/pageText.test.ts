import { expect, test } from "vitest";

import { applyPageText, fillText } from "./pageText";

const host = (html: string): HTMLElement => {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
};

test("a message's tags become copies of the element's own child elements", () => {
  const root = host('<p data-i18n="x.a">Home Free <b class="k">// Blind relay sign-in</b></p>');
  applyPageText(root, () => "Home Free <0>// Anmeldung</0>");
  const p = root.querySelector("p")!;
  expect(p.textContent).toBe("Home Free // Anmeldung");
  expect(p.querySelector("b.k")?.textContent).toBe("// Anmeldung");
  // Applied again (the language changed back): the HTML's child is still the model.
  applyPageText(root, () => "Home Free <0>// Blind relay sign-in</0>");
  expect(p.innerHTML).toBe('Home Free <b class="k">// Blind relay sign-in</b>');
});

test("a catalog's text never becomes markup", () => {
  const el = host("<p>x</p>").querySelector("p")!;
  fillText(el, '<img src=x onerror="alert(1)"> <1>no such child</1>');
  expect(el.children).toHaveLength(0);
  expect(el.textContent).toBe('<img src=x onerror="alert(1)"> no such child');
});

test("marked attributes take their message, unmarked ones stay", () => {
  const root = host(
    '<input placeholder="access password" data-i18n-placeholder="x.p" />' +
      '<section aria-label="Streaming session" data-i18n-aria-label="x.s" title="keep"></section>',
  );
  applyPageText(root, (id) => `[${id}]`);
  expect(root.querySelector("input")?.getAttribute("placeholder")).toBe("[x.p]");
  expect(root.querySelector("section")?.getAttribute("aria-label")).toBe("[x.s]");
  expect(root.querySelector("section")?.getAttribute("title")).toBe("keep");
});
