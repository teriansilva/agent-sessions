/** The website HQ is on while its turn runs (#2909): the address and a picture of the page. The
 *  picture is the operator's alone; HQ and the AI provider never get one. It is held in the server's
 *  memory while the turn runs, fetched through the app's `api` seam into an object URL (the Home Free
 *  tunnel rule, `lib/uploadObjectUrl.ts`), and gone when HQ is done. The address is a stranger's
 *  text and only ever text. */
import { useEffect, useState } from "react";

import { api } from "../../lib/api";
import { useT } from "../../lib/i18n/useT";
import type { AskPage } from "../../types/api";
import a from "./AskConsole.module.css";

export function PagePicture({ cid, page }: { cid: string | null; page: AskPage }) {
  const t = useT();
  const [shot, setShot] = useState<{ n: number; src: string | null } | null>(null);
  const [large, setLarge] = useState(false);
  const { n } = page;
  useEffect(() => {
    if (!cid || !n) return;
    const ctl = new AbortController();
    let src: string | null = null;
    void api
      .askPagePicture(cid, ctl.signal)
      .then((blob) => {
        if (ctl.signal.aborted) return;
        src = URL.createObjectURL(blob);
        setShot({ n, src });
      })
      .catch(() => {
        if (!ctl.signal.aborted) setShot({ n, src: null }); // HQ is on its way elsewhere, or done
      });
    return () => {
      ctl.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [cid, n]);
  const here = shot !== null && shot.n === n;
  const src = here ? shot.src : null;
  const none = !n || (here && src === null);
  return (
    <figure
      className={`${a.page} ${large ? a.pageLarge : ""}`}
      aria-label={t("hqSteps.page.label")}
      data-testid="ask-page"
    >
      <p className={a.pageAddress} dir="ltr">{page.address}</p>
      {src ? (
        <img className={a.pageShot} src={src} alt={t("hqSteps.page.alt", { address: page.address })} />
      ) : none ? null : (
        <div className={a.pageShot} aria-hidden="true" />
      )}
      <figcaption className={a.pageFoot}>
        <span>{none ? t("hqSteps.page.none") : t("hqSteps.page.caption")}</span>
        {src ? (
          <button
            type="button"
            className={a.pageSize}
            aria-expanded={large}
            onClick={() => setLarge((v) => !v)}
          >
            {large ? t("hqSteps.page.smaller") : t("hqSteps.page.larger")}
          </button>
        ) : null}
      </figcaption>
    </figure>
  );
}
