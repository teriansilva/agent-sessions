// From the repo root: NODE_PATH=web/node_modules node docs/mockups/phone-topbar/shot.cjs
const { chromium } = require("playwright");
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1.5 });
  for (const n of ["board1", "board2"]) {
    await p.goto("file:///tmp/claude-1000/mock/" + n + ".html");
    await p.screenshot({ path: "/tmp/claude-1000/mock/" + n + ".png", fullPage: true });
  }
  await b.close();
})();
