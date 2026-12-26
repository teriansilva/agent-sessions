// PLAYWRIGHT=<web/node_modules/playwright> node render.mjs — every board, both themes, desktop + phone.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "../../../web/node_modules/playwright");
const browser = await chromium.launch();
for (const board of ["editor", "refused", "states", "rail"])
  for (const theme of ["dark", "light"])
    for (const mobile of [false, true]) {
      const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1100, height: 400 }, isMobile: mobile, deviceScaleFactor: mobile ? 2 : 1 });
      await page.goto(new URL(`index.html?board=${board}&theme=${theme}`, import.meta.url).href);
      await page.evaluate(() => document.fonts.ready);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      const out = `${board}-${theme}-${mobile ? "phone" : "desktop"}`;
      console.log(over > 0 ? `FAIL overflow ${over}` : "ok  ", out);
      await page.screenshot({ path: fileURLToPath(new URL(`${out}.png`, import.meta.url)), fullPage: true });
      await page.close();
    }
await browser.close();
