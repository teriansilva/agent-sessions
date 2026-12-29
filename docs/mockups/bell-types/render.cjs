// node render.cjs <path to playwright>: one PNG per state at its real viewport, then boards via compose.py
const { chromium } = require(process.argv[2]);
const SHOTS = [
  ["d-dark", "theme=dark", { width: 452, height: 900 }],
  ["d-light", "theme=light", { width: 452, height: 900 }],
  ["p-dark", "theme=dark&vp=phone", { width: 390, height: 844 }, true],
  ["p-light", "theme=light&vp=phone", { width: 390, height: 844 }, true],
  ["p-filter", "theme=dark&vp=phone&f=problem&armed", { width: 390, height: 844 }, true],
  ["p-empty", "theme=light&vp=phone&f=info&v=empty", { width: 390, height: 500 }, true],
  ["n-long", "theme=dark&vp=phone&v=long", { width: 320, height: 640 }, true],
  ["legend", "theme=dark&v=legend", { width: 600, height: 400 }],
];
(async () => {
  const b = await chromium.launch();
  for (const [name, qs, vp, mobile] of SHOTS) {
    const ctx = await b.newContext({ viewport: vp, deviceScaleFactor: 2, isMobile: !!mobile, hasTouch: !!mobile });
    const p = await ctx.newPage();
    await p.goto(`file://${__dirname}/panel.html?${qs}`);
    await p.evaluate(() => document.fonts.ready);
    await p.screenshot({ path: `${__dirname}/shots/${name}.png`, fullPage: true });
    if (name === "p-dark") {
      const m = await p.evaluate(() => ({
        row: [...document.querySelectorAll(".row")].map((e) => Math.round(e.getBoundingClientRect().height)),
        x: (([e]) => [e.offsetWidth, e.offsetHeight])(document.querySelectorAll(".x")),
        main: (([e]) => [e.offsetWidth, e.offsetHeight])(document.querySelectorAll(".main")),
        chip: (([e]) => [e.offsetWidth, e.offsetHeight])(document.querySelectorAll(".chip")),
        tool: (([e]) => [e.offsetWidth, e.offsetHeight])(document.querySelectorAll(".toolbar button")),
        scrollW: document.documentElement.scrollWidth,
        fonts: [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family + " " + f.weight),
      }));
      console.log(JSON.stringify(m));
    }
    await ctx.close();
  }
  await b.close();
})();
