// Renders share1-3.html to PNG with the repo's Playwright (run from this directory after `npm ci` in web/).
const path = require("path");
const { chromium } = require(path.join(__dirname, "../../../web/node_modules/playwright"));
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1.5 });
  for (const n of ["share1", "share2", "share3"]) {
    await p.goto("file://" + path.join(__dirname, n + ".html"));
    await p.screenshot({ path: path.join(__dirname, n + ".png"), fullPage: true });
  }
  await b.close();
})();
