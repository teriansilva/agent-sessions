import './build.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
// PLAYWRIGHT: a node_modules/playwright elsewhere, when web/ has none installed.
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || '../../../web/node_modules/playwright');
const browser = await chromium.launch();
for (const theme of ['dark', 'light']) for (const mobile of [false, true]) {
  const p = await browser.newPage({ viewport: { width: mobile ? 390 : 1360, height: 900 }, hasTouch: mobile, isMobile: mobile });
  await p.goto(new URL(`board.html?theme=${theme}${mobile ? '&mobile=1' : ''}`, import.meta.url).href);
  await p.evaluate(() => document.fonts.ready); await p.waitForTimeout(400);
  const bad = await p.evaluate(() => ({
    small: [...document.querySelectorAll('button')].filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.textContent),
    wide: document.documentElement.scrollWidth - innerWidth,
    clipped: [...document.querySelectorAll('button,.s-w,.c-st')].filter((e) => e.scrollWidth > e.clientWidth + 1 && e.clientWidth).map((e) => e.textContent),
  }));
  // Contrast of the proposed texts against what is really behind them.
  const cr = await p.evaluate(() => {
    const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const px = (layers) => { c.clearRect(0, 0, 1, 1); for (const l of layers) { c.fillStyle = l; c.fillRect(0, 0, 1, 1); } return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const lum = (r) => { const [a, b, d] = r.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * a + 0.7152 * b + 0.0722 * d; };
    const out = {};
    for (const s of ['.lead', '.say', '.err', '.nocard .s-w', '.s-row_held .s-w', '.create']) {
      const e = document.querySelector(s); const stack = [];
      for (let n = e; n; n = n.parentElement) { const g = getComputedStyle(n); stack.unshift(g.backgroundColor); }
      const bg = px(stack), fg = px([...stack, getComputedStyle(e).color]);
      const [x, y] = [lum(fg), lum(bg)].sort((a, b) => b - a); out[s] = +((x + 0.05) / (y + 0.05)).toFixed(2);
    }
    return out;
  });
  console.log(theme, mobile ? 'mobile' : 'desktop', JSON.stringify(bad), JSON.stringify(cr));
  if (bad.small.length || bad.wide > 0 || bad.clipped.length) process.exitCode = 1;
  await p.screenshot({ path: fileURLToPath(new URL(`board-${mobile ? 'mobile' : 'desktop'}-${theme}.png`, import.meta.url)), fullPage: true });
  await p.close();
}
await browser.close();
