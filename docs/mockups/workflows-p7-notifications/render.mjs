// Renders every board of index.html in both themes, desktop (1360) and phone (390), and checks
// each page before the screenshot. Any violation exits non-zero.
//
//   PLAYWRIGHT=<path to web/node_modules/playwright> node render.mjs
//
// Checks, on every page:
//   1. no horizontal overflow;
//   2. every link, button and field is a marked hit box (or sits inside one), and on the phone each
//      hit box is at least 44 px high (icon-only ones 44 px wide too); on the desktop a source-chip
//      link is at least 36 px high;
//   3. no marked text is clipped or leaves its container;
//   4. WCAG AA (4.5:1) for all marked text against the background it is painted on, computed from
//      computed styles (semi-transparent layers are composited down to the first opaque one).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "../../../web/node_modules/playwright");

const PAGES = [];
for (const theme of ["dark", "light"]) {
  PAGES.push({ q: `board=bell&theme=${theme}`, mobile: false, out: `bell-${theme}-desktop` });
  for (const part of ["1", "2"])
    PAGES.push({ q: `board=bell&theme=${theme}&part=${part}`, mobile: true, out: `bell-${part}-${theme}-phone` });
  for (const board of ["push", "copy"])
    for (const mobile of [false, true])
      PAGES.push({ q: `board=${board}&theme=${theme}`, mobile, out: `${board}-${theme}-${mobile ? "phone" : "desktop"}` });
  for (const state of ["a", "b", "c"])
    for (const mobile of [false, true])
      PAGES.push({
        q: `board=rooms&theme=${theme}&state=${state}`,
        mobile,
        out: `rooms-${state}-${theme}-${mobile ? "phone" : "desktop"}`,
      });
}

const BANNED = /version|switch|failure|fail|block|power/;
for (const p of PAGES)
  if (!/^[a-z0-9-]+$/.test(p.out) || BANNED.test(p.out)) throw new Error(`bad file name: ${p.out}`);

function check(mobile) {
  const out = { overflow: 0, unmarked: [], small: [], clipped: [], contrast: [], counted: {} };
  const label = (e) =>
    `${e.tagName.toLowerCase()}.${String(e.className).split(" ")[0]} "${(e.getAttribute("aria-label") || e.textContent || "").trim().slice(0, 40)}"`;

  // 1
  out.overflow = Math.max(0, document.documentElement.scrollWidth - innerWidth);

  // 2
  for (const e of document.querySelectorAll("a,button,select,input,textarea"))
    if (!e.closest("[data-hit]")) out.unmarked.push(label(e));
  const hits = [...document.querySelectorAll("[data-hit]")];
  for (const e of hits) {
    const r = e.getBoundingClientRect();
    if (mobile) {
      if (r.height < 44) out.small.push(`${label(e)} height ${r.height}`);
      if (e.hasAttribute("data-icon") && r.width < 44) out.small.push(`${label(e)} width ${r.width}`);
    } else if (e.matches("a.srcLink") && r.height < 36) {
      out.small.push(`${label(e)} height ${r.height}`);
    }
  }

  // 3
  const clips = [...document.querySelectorAll("[data-clip]")];
  for (const e of clips) {
    if (e.clientWidth > 0 && e.scrollWidth > e.clientWidth)
      out.clipped.push(`${label(e)} scrollWidth ${e.scrollWidth} > clientWidth ${e.clientWidth}`);
    if (e.clientHeight > 0 && e.scrollHeight > e.clientHeight + 1)
      out.clipped.push(`${label(e)} scrollHeight ${e.scrollHeight} > clientHeight ${e.clientHeight}`);
    const box = e.closest("[data-box]");
    if (!box) {
      out.clipped.push(`${label(e)} has no data-box`);
      continue;
    }
    const r = e.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) out.clipped.push(`${label(e)} has no size`);
    if (r.left < b.left - 0.5 || r.right > b.right + 0.5)
      out.clipped.push(`${label(e)} leaves its container (${r.left}..${r.right} vs ${b.left}..${b.right})`);
  }

  // 4
  const cv = document.createElement("canvas");
  cv.width = cv.height = 1;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  const rgba = (css) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const over = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3]));
  const backdrop = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 0.999) break;
    }
    let base = [255, 255, 255];
    for (const l of layers.reverse()) base = over(l, base);
    return base;
  };
  const lum = (c) => {
    const [r, g, b] = c.map((v) => {
      v /= 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const texts = new Set();
  for (const root of document.querySelectorAll("[data-aa]"))
    for (const e of [root, ...root.querySelectorAll("*")])
      if ([...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) texts.add(e);
  for (const e of texts) {
    const cs = getComputedStyle(e);
    let opacity = 1;
    for (let n = e; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    const bg = backdrop(e);
    const fgRaw = rgba(cs.color);
    fgRaw[3] *= opacity;
    const fg = over(fgRaw, bg);
    const a = lum(fg);
    const b = lum(bg);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) out.contrast.push(`${label(e)} ${ratio.toFixed(2)}:1 (${cs.color} on rgb(${bg.map(Math.round)}))`);
  }
  out.counted = { hits: hits.length, clips: clips.length, texts: texts.size };
  // Guard against a blank render: the fonts must have laid text out.
  if (!texts.size || !clips.length) out.clipped.push("nothing to check: the page is empty");
  return out;
}

const browser = await chromium.launch();
let bad = 0;
for (const p of PAGES) {
  const page = await browser.newPage({
    viewport: { width: p.mobile ? 390 : 1360, height: 480 },
    hasTouch: p.mobile,
    isMobile: p.mobile,
    deviceScaleFactor: p.mobile ? 2 : 1,
  });
  await page.goto(new URL(`index.html?${p.q}`, import.meta.url).href);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  const r = await page.evaluate(check, p.mobile);
  const problems = [
    ...(r.overflow ? [`horizontal overflow ${r.overflow}px`] : []),
    ...r.unmarked.map((s) => `unmarked control: ${s}`),
    ...r.small.map((s) => `too small: ${s}`),
    ...r.clipped.map((s) => `clipped: ${s}`),
    ...r.contrast.map((s) => `contrast: ${s}`),
  ];
  const c = r.counted;
  console.log(
    `${problems.length ? "FAIL" : "ok  "} ${p.out}.png  hit boxes ${c.hits}, clip checks ${c.clips}, contrast checks ${c.texts}`,
  );
  for (const s of problems) console.log(`       ${s}`);
  bad += problems.length;
  await page.screenshot({ path: fileURLToPath(new URL(`${p.out}.png`, import.meta.url)), fullPage: true });
  await page.close();
}
await browser.close();
console.log(bad ? `${bad} violation(s)` : `all ${PAGES.length} pages pass`);
if (bad) process.exitCode = 1;
