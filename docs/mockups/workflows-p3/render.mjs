// Renders first-run.html and new-project.html (Workflows P3) in both themes, desktop and phone:
// PLAYWRIGHT=<path to web/node_modules/playwright> node render.mjs
// Fails when a control is under 44 px high or a page scrolls sideways.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
const browser = await chromium.launch();
for (const name of ['first-run', 'new-project']) for (const theme of ['dark', 'light']) for (const mobile of [false, true]) {
  const p = await browser.newPage({ viewport: { width: mobile ? 390 : 1360, height: 900 }, hasTouch: mobile, isMobile: mobile });
  await p.goto(new URL(`${name}.html?theme=${theme}${mobile ? '&mobile=1' : ''}`, import.meta.url).href);
  await p.evaluate(() => document.fonts.ready); await p.waitForTimeout(300);
  const bad = await p.evaluate(() => ({
    small: [...document.querySelectorAll('.btn,.opt,.seg span,.in,.adv,.links li,.card')].filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.textContent),
    wide: document.documentElement.scrollWidth - innerWidth,
  }));
  console.log(name, theme, mobile ? 'phone' : 'desktop', JSON.stringify(bad));
  if (bad.small.length || bad.wide > 0) process.exitCode = 1;
  await p.screenshot({ path: fileURLToPath(new URL(`${name}-${mobile ? 'phone' : 'desktop'}-${theme}.png`, import.meta.url)), fullPage: true });
  await p.close();
}
await browser.close();
