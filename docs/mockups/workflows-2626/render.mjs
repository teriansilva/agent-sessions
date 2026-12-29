// Renders nav.html (Workflows as a section, a Library of six, #2626) in both themes, desktop and
// phone: PLAYWRIGHT=<path to web/node_modules/playwright> node render.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
const browser = await chromium.launch();
for (const theme of ['dark', 'light']) for (const mobile of [false, true]) {
  const p = await browser.newPage({ viewport: { width: mobile ? 390 : 1360, height: 900 }, hasTouch: mobile, isMobile: mobile });
  await p.goto(new URL(`nav.html?theme=${theme}${mobile ? '&mobile=1' : ''}`, import.meta.url).href);
  await p.evaluate(() => document.fonts.ready); await p.waitForTimeout(300);
  const bad = await p.evaluate(() => ({
    small: [...document.querySelectorAll('.btn,.chip')].filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.textContent),
    wide: document.documentElement.scrollWidth - innerWidth,
  }));
  console.log(theme, mobile ? 'mobile' : 'desktop', JSON.stringify(bad));
  if (bad.small.length || bad.wide > 0) process.exitCode = 1;
  await p.screenshot({ path: fileURLToPath(new URL(`nav-${mobile ? 'phone' : 'desktop'}-${theme}.png`, import.meta.url)), fullPage: true });
  await p.close();
}
await browser.close();
