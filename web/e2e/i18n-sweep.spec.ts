import { expect, test } from "@playwright/test";
import { findOverflow, findUntranslated } from "./i18nSweep";

// #2614 L0: the sweep harness proves itself on a fixed page before any screen relies on it.
// No server: page.setContent. Runs on both projects.

const PAGE = `<!doctype html><html><body style="font: 16px sans-serif">
  <button id="cut" style="width:80px; overflow:hidden; white-space:nowrap">[Ŝéçúŕé ýóúŕ áççóúñţ ẋẋẋẋ]</button>
  <button id="ellipsis" style="width:80px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis">[Ŝéçúŕé ýóúŕ áççóúñţ ẋẋẋẋ]</button>
  <span id="spill" style="display:inline-block; width:60px; white-space:nowrap">[Ŝéçúŕé ýóúŕ ẋẋẋ]</span>
  <p id="wraps" style="width:80px">[Ŝéçúŕé ýóúŕ áççóúñţ ẋẋẋẋ]</p>
  <div style="width:80px; overflow-x:auto"><span style="white-space:nowrap">[Ŝçŕóĺĺš ţó šéé ẋẋẋ]</span></div>
  <p id="plain">Secure your account</p>
  <p>[Ĥéĺĺó ẋẋ <b>Ada</b>]</p>
  <p>[Ĥéĺĺó] Untranslated tail</p>
  <div><span>[Šéššíóñš]</span> Untranslated sibling</div>
  <p>[Ŝţéṕ <b>[Ńéšţéð]</b> ẋẋ] <a href="#">Plain link</a></p>
  <p>12:05 · 3/4</p>
  <p>~/agentwork/project</p>
</body></html>`;

test("overflow: a cut or spilling label is found; ellipsis, wrapping and scrollers are not", async ({ page }) => {
  await page.setContent(PAGE);
  const found = await findOverflow(page);
  expect(found.map((f) => f.path)).toEqual(["button", "span"]);
  expect(found[0].scrollWidth).toBeGreaterThan(found[0].clientWidth);
});

test("untranslated: plain English is found; bracketed text, numbers and ignored data are not", async ({ page }) => {
  await page.setContent(PAGE);
  expect(await findUntranslated(page, "body", [/^~\//])).toEqual([
    "Secure your account",
    "Untranslated tail",
    "Untranslated sibling",
    "Plain link",
  ]);
});
