/** Settings → About → Services (#2551 W6): what this deck reaches beyond the machine, and who runs
 *  it. Every row comes from the server's own answer (`GET /api/brand/services`), which reads the
 *  same calls the features make, so the list never claims a service a feature doesn't use. */
import { useEffect, useState } from "react";
import { useBrand } from "../../app/brand";
import { api } from "../../lib/api";
import { formatNumber } from "../../lib/i18n/format";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import page from "../../routes/Settings.module.css";
import type { BrandService, BrandServices } from "../../types/brandEditor";
import s from "./AboutServices.module.css";

type T = ReturnType<typeof useT>;

const LABELS: Record<BrandService["key"], (t: T) => string> = {
  relay: (t) => t("settings.about.services.label.relay"),
  plugin_feed: (t) => t("settings.about.services.label.pluginFeed"),
  freshness: (t) => t("settings.about.services.label.freshness"),
  updates_repo: (t) => t("settings.about.services.label.updatesRepo"),
  manual: (t) => t("settings.about.services.label.manual"),
  gallery: (t) => t("settings.about.services.label.gallery"),
  analytics: (t) => t("settings.about.services.label.analytics"),
};

const WHAT: Partial<Record<BrandService["key"], (t: T) => string>> = {
  relay: (t) => t("settings.about.services.what.relay"),
  freshness: (t) => t("settings.about.services.what.freshness"),
};

/** Why a brand pack's manual is refused (`docs_index.PackRefused`). */
const REFUSED: Record<NonNullable<BrandService["problem"]>, (t: T) => string> = {
  not_a_folder: (t) => t("settings.about.services.refused.notAFolder"),
  too_many_pages: (t) => t("settings.about.services.refused.tooManyPages"),
  too_large: (t) => t("settings.about.services.refused.tooLarge"),
  too_many_files: (t) => t("settings.about.services.refused.tooManyFiles"),
};

function stateText(t: T, row: BrandService, product: string): string {
  if (row.key === "manual") {
    if (row.state === "brand") return t("settings.about.services.state.fromPack");
    if (row.state === "battlelab") return t("settings.about.services.state.shipped");
    return t("settings.about.services.state.unavailable");
  }
  switch (row.state) {
    case "battlelab":
    case "brand":
      return t("settings.about.services.state.service", { product });
    case "install":
      return t("settings.about.services.state.install");
    default:
      return t("settings.about.services.state.unavailable");
  }
}

function manualDetail(t: T, row: BrandService): string[] {
  if (row.problem) {
    const reason = REFUSED[row.problem]?.(t) ?? t("settings.about.services.refused.unreadable");
    return [t("settings.about.services.detail.refused", { reason })];
  }
  if (row.state === "off") return [t("settings.about.services.detail.noDocs")];
  const out: string[] = [];
  if (typeof row.pages === "number") {
    const pages = formatNumber(row.pages);
    out.push(
      row.state === "brand"
        ? t("settings.about.services.detail.packPages", { pages })
        : t("settings.about.services.detail.pages", { pages }),
    );
  }
  out.push(
    row.url
      ? t("settings.about.services.detail.linksTo", { url: row.url })
      : t("settings.about.services.detail.linksNowhere"),
  );
  return out;
}

function detail(t: T, row: BrandService): string[] {
  if (row.key === "manual") return manualDetail(t, row);
  if (row.state === "off") return [t("settings.about.services.detail.noSuchService")];
  if (row.state === "install" && !row.url) {
    return [t("settings.about.services.detail.relayOff")];
  }
  const out: string[] = [];
  if (row.url) {
    out.push(
      row.key === "updates_repo" && row.state === "brand"
        ? t("settings.about.services.detail.releases", { url: row.url })
        : row.url,
    );
  }
  const what = WHAT[row.key];
  if (what) out.push(what(t));
  for (const k of row.trust) {
    out.push(t("settings.about.services.detail.signedBy", { file: k.file, fingerprint: k.fingerprint }));
  }
  return out;
}

export function AboutServices() {
  const t = useT();
  const product = useBrand();
  const [data, setData] = useState<BrandServices | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const r = await api.brandServices();
        // A malformed answer reads as unreadable, never as a crash of the whole About tab.
        if (!Array.isArray(r?.services)) throw new Error("malformed");
        if (live) setData(r);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
    // Again after a brand change (Settings → About → Edition, a save): the services follow it.
  }, [product.hash]);

  const stock = data?.edition !== "whitelabel";
  return (
    <section className={page.section} aria-labelledby="services-h" data-testid="about-services">
      <h2 id="services-h">{t("settings.about.services.title")}</h2>
      <p className={page.blurb}>
        {t("settings.about.services.blurb")}
        {data && !stock && ` ${t("settings.about.services.noFallback")}`}
      </p>
      {failed && (
        <p className={page.err} role="alert">
          {t("settings.about.services.unreadable")}
        </p>
      )}
      {data && (
        <dl className={s.list}>
          {data.services.map((row) => (
            <div key={row.key} className={s.row} data-testid={`service-${row.key}`}>
              <dt className={s.label}>{LABELS[row.key]?.(t)}</dt>
              <dd className={`${s.value} ${row.state === "off" ? s.off : ""}`}>
                <b>{stateText(t, row, product.name)}</b>
                {detail(t, row).map((line) => (
                  <span key={line}>
                    {" · "}
                    {line}
                  </span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {data?.trust_note && (
        <p className={`${page.hint} ${s.note}`} data-testid="about-trust-note">
          {rich(t("settings.about.services.trustNote"), [
            (c) => <code>{c}</code>,
            (c) => <code>{c}</code>,
            (c) => <code>{c}</code>,
          ])}
        </p>
      )}
    </section>
  );
}
