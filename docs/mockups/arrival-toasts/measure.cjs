// node measure.cjs <playwright>: contrast of every text over the glass (composited on the page ground) and target sizes
const { chromium } = require(process.argv[2]);
(async () => {
  const b = await chromium.launch();
  for (const theme of ["dark", "light"]) for (const [vp, mobile] of [[{ width: 1280, height: 640 }, false], [{ width: 390, height: 760 }, true]]) for (const s of ["single", "decision", "stack", "summary"]) {
    const ctx = await b.newContext({ viewport: vp, isMobile: mobile, hasTouch: mobile });
    const p = await ctx.newPage();
    await p.goto(`file://${__dirname}/toast.html?theme=${theme}&s=${s}${mobile ? "&vp=phone" : ""}`);
    await p.evaluate(() => document.fonts.ready);
    const r = await p.evaluate(() => {
      const rgb = (c) => { const m = c.match(/[\d.]+/g).map(Number); if (c.startsWith("color(srgb")) return [m[0]*255, m[1]*255, m[2]*255, m.length > 3 ? m[3] : 1]; return [m[0], m[1], m[2], m.length > 3 ? m[3] : 1]; };
      const lum = ([r, g, b]) => [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const over = (f, bg) => [0, 1, 2].map((i) => f[i] * f[3] + bg[i] * (1 - f[3]));
      // worst case under the glass: the page's lightest (dark theme) or darkest (light theme) text colour
      const page = rgb(getComputedStyle(document.querySelector(".pane")).backgroundColor);
      const prose = rgb(getComputedStyle(document.querySelector(".prose")).color);
      let worst = 99, worstWhat = "", min = 99;
      for (const card of document.querySelectorAll(".glass")) {
        const g = rgb(getComputedStyle(card).backgroundColor);
        for (const under of [page, prose]) {
          const ground = over(g, under.slice(0, 3));
          for (const el of card.querySelectorAll(".type,.prio,.src,.age,.title,.reason,.btn,.head,.counts span,.counts b,.cmd")) {
            const own = rgb(getComputedStyle(el).backgroundColor);
            if (own[3] >= 0.99) continue; // a solid button is measured on its own plate (the app's contrast test)
            const fg = rgb(getComputedStyle(el).color);
            const L1 = lum(fg.slice(0, 3)), L2 = lum(ground);
            const cr = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
            if (cr < worst) { worst = cr; worstWhat = el.className + " '" + el.textContent.trim().slice(0, 20) + "'"; }
          }
        }
      }
      for (const el of document.querySelectorAll(".btn,.x")) min = Math.min(min, el.getBoundingClientRect().height, el.getBoundingClientRect().width);
      return { worst: worst.toFixed(2), worstWhat, minTarget: min };
    });
    console.log(theme, mobile ? "phone" : "desktop", s, JSON.stringify(r));
    await ctx.close();
  }
  await b.close();
})();
