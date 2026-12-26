/* Renders every panel in boards.json with headless Chromium, then compose.py lays them out.
 *   PLAYWRIGHT=/path/to/web/node_modules/playwright node render.cjs [board-id…]
 *   python3 compose.py [board-id…] */
const path = require("path");
const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
const boards = require("./boards.json");
const OUT = process.env.PANEL_DIR || "/tmp/wl-panels";
require("fs").mkdirSync(OUT, { recursive: true });
(async () => {
  const want = process.argv.slice(2);
  const browser = await chromium.launch();
  for (const b of boards) {
    if (want.length && !want.includes(b.id)) continue;
    let n = 0;
    for (const row of b.rows)
      for (const p of row) {
        const page = await browser.newPage({ viewport: { width: p.width, height: p.height || 800 }, deviceScaleFactor: 1 });
        const url = "file://" + path.join(__dirname, p.file) + "?" + (p.query || "");
        await page.goto(url);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(150);
        await page.screenshot({ path: path.join(OUT, `${b.id}-${n++}.png`), fullPage: !p.height });
        await page.close();
      }
    console.log("rendered", b.id, n);
  }
  await browser.close();
})();
