// Renders home.html's views at real viewports, in parallel, and checks touch height and width.
// PLAYWRIGHT=<path to web/node_modules/playwright> node render.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
const D = [1360, 860], P = [390, 844];
const shots = [
  ['desktop-dark', 'home', 'dark', D], ['desktop-light', 'home', 'light', D],
  ['phone-dark', 'home', 'dark', P], ['phone-light', 'home', 'light', P],
  ['rail-desktop', 'rail', 'dark', D], ['rail-phone', 'rail', 'light', P],
  ['quiet-desktop', 'quiet', 'dark', D], ['quiet-phone', 'quiet', 'dark', P],
  ['own-desktop', 'own', 'light', D], ['own-phone', 'own', 'dark', P],
  ['setup-desktop', 'setup', 'dark', D], ['setup-phone', 'setup', 'light', P],
  ['menu-desktop', 'menu', 'dark', D], ['thread-desktop', 'thread', 'dark', D],
  ['whitelabel-desktop', 'whitelabel', 'light', D], ['whitelabel-phone', 'whitelabel', 'light', P],
  ['fail-desktop', 'fail', 'dark', D], ['fail-phone', 'fail', 'light', P], ['menu-phone', 'menu', 'dark', P],
  ['narrow-320', 'home', 'dark', [320, 700]],
];
const tops = {}; // the composer's top edge per viewport: the same with and without needs-you
const browser = await chromium.launch();
const one = async ([name, view, theme, [width, height]]) => {
  const p = await browser.newPage({ viewport: { width, height }, isMobile: width < 800, hasTouch: width < 800 });
  await p.goto(new URL(`home.html?view=${view}&theme=${theme}`, import.meta.url).href);
  await p.evaluate(() => document.fonts.ready);
  const r = await p.evaluate(() => ({
    small: [...document.querySelectorAll('.main a,.main button,.top a:not(.op)')].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 44).map((e) => e.textContent.trim() || e.title),
    wide: document.documentElement.scrollWidth - innerWidth,
    out: [...document.querySelectorAll('.home *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).length,
    img: [...document.images].filter((x) => !x.naturalWidth).map((x) => x.src),
    top: Math.round(document.querySelector('.box')?.getBoundingClientRect().top ?? -1),
    scroll: document.querySelector('.home').scrollHeight - document.querySelector('.home').clientHeight,
  }));
  if (['home', 'quiet', 'fail', 'own'].includes(view) && width !== 320) (tops[width] ??= new Set()).add(r.top);
  console.log(name, JSON.stringify(r));
  if (r.small.length || r.wide > 0 || r.out || r.img.length) process.exitCode = 1;
  await p.screenshot({ path: fileURLToPath(new URL(`${name}.png`, import.meta.url)) });
  await p.close();
};
for (let k = 0; k < shots.length; k += 4) await Promise.all(shots.slice(k, k + 4).map(one));
for (const [w, t] of Object.entries(tops)) { console.log('composer top', w, [...t]); if (t.size !== 1) process.exitCode = 1; }
await browser.close();
