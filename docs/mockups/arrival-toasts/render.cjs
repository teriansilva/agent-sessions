const { chromium } = require(process.argv[2]);
const SHOTS = [];
for (const theme of ["dark", "light"]) for (const s of ["single", "decision", "stack", "summary"]) {
  SHOTS.push([`d-${theme}-${s}`, `theme=${theme}&s=${s}`, { width: 1280, height: 640 }, false]);
  SHOTS.push([`p-${theme}-${s}`, `theme=${theme}&vp=phone&s=${s}`, { width: 390, height: 760 }, true]);
}
(async () => {
  const b = await chromium.launch();
  for (const [name, qs, vp, mobile] of SHOTS) {
    const ctx = await b.newContext({ viewport: vp, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
    const p = await ctx.newPage();
    await p.goto(`file://${__dirname}/toast.html?${qs}`);
    await p.evaluate(() => document.fonts.ready);
    await p.waitForTimeout(150);
    await p.screenshot({ path: `${__dirname}/shots/${name}.png` });
    if (name === "p-dark-decision" || name === "d-dark-stack") console.log(name, JSON.stringify(await p.evaluate(() => ({
      fonts: [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family).filter((v, i, a) => a.indexOf(v) === i),
      btn: [...document.querySelectorAll(".btn,.x")].map((e) => Math.round(e.getBoundingClientRect().height)),
      overflow: document.documentElement.scrollWidth - innerWidth,
    }))));
    await ctx.close();
  }
  await b.close();
})();
