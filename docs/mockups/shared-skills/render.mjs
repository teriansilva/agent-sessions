// Renders index.html, each board in both themes, desktop and phone:
// PLAYWRIGHT=<path to web/node_modules/playwright> node render.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
const browser = await chromium.launch();
for (const board of ['session', 'outside']) for (const theme of ['dark', 'light']) for (const mobile of [false, true]) {
  const p = await browser.newPage({ viewport: { width: mobile ? 390 : 1360, height: 900 }, hasTouch: mobile, isMobile: mobile });
  await p.goto(new URL(`index.html?board=${board}&theme=${theme}${mobile ? '&mobile=1' : ''}`, import.meta.url).href);
  await p.evaluate(() => document.fonts.ready);
  const bad = await p.evaluate(() => ({
    small: [...document.querySelectorAll('.btn,.chip,.opt,.in,.tabs span')].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 44).map((e) => e.textContent),
    wide: document.documentElement.scrollWidth - innerWidth,
  }));
  console.log(board, theme, mobile ? 'phone' : 'desktop', JSON.stringify(bad));
  if (bad.small.length || bad.wide > 0) process.exitCode = 1;
  await p.screenshot({ path: fileURLToPath(new URL(`${board}-${mobile ? 'phone' : 'desktop'}-${theme}.png`, import.meta.url)), fullPage: true });
  await p.close();
}
await browser.close();
