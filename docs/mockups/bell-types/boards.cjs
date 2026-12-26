const { chromium } = require(process.argv[2]);
(async () => {
  const b = await chromium.launch();
  for (const name of ["desktop", "phone", "states"]) {
    const p = await b.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
    await p.goto(`file://${__dirname}/board.html?b=${name}`);
    await p.waitForFunction(() => [...document.images].every((i) => i.complete && i.style.width.endsWith("px")));
    const w = await p.evaluate(() => document.body.scrollWidth);
    await p.setViewportSize({ width: w, height: 600 });
    await p.screenshot({ path: `${__dirname}/board-${name}.png`, fullPage: true });
  }
  await b.close();
})();
