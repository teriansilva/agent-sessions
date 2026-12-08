import { chromium } from '../../../web/node_modules/@playwright/test/index.mjs';
import { fileURLToPath } from 'node:url';
const browser = await chromium.launch();
const shots = [['desktop', 1360, false], ['mobile', 420, true], ['mobile-320', 320, true]];
for (const theme of ['dark', 'light']) for (const [name, width, mobile] of shots) {
  const p = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: mobile, isMobile: mobile });
  await p.goto(new URL(`clone.html?theme=${theme}${mobile ? '&mobile=1' : ''}`, import.meta.url).href);
  await p.waitForTimeout(300);
  const small = await p.$$eval('button, .seg, .select, .input', (els) =>
    els.filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.textContent.trim()));
  if (small.length) throw new Error(`${theme} ${name}: under 44px: ${small.join(' | ')}`);
  const wide = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  if (wide) throw new Error(`${theme} ${name}: sideways scroll`);
  await p.screenshot({ path: fileURLToPath(new URL(`clone-${name}-${theme}.png`, import.meta.url)), fullPage: true });
  await p.close();
}
await browser.close();
