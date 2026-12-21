/** Settings → About → Services (#2551 W6): what this deck reaches beyond the machine, and who runs
 *  it. Every row comes from the server's own answer (`GET /api/brand/services`), which reads the
 *  same calls the features make, so the list never claims a service a feature doesn't use. */
import { useEffect, useState } from "react";
import { useBrand } from "../../app/brand";
import { api } from "../../lib/api";
import { formatNumber } from "../../lib/i18n/format";
import settings from "../../routes/Settings.module.css";
import type { BrandService, BrandServices } from "../../types/brandEditor";
import s from "./AboutServices.module.css";

const LABELS: Record<BrandService["key"], string> = {
  relay: "Home Free relay",
  plugin_feed: "Plugin feed",
  freshness: "Freshness",
  updates_repo: "Updates + changelog",
  manual: "In-app manual",
  gallery: "Public gallery",
  analytics: "Usage analytics",
};

const WHAT: Partial<Record<BrandService["key"], string>> = {
  relay: "the connect page and its links use it too",
  freshness: "keeps long-lived feed and gallery cuts current",
};

/** Why a brand pack's manual is refused (`docs_index.PackRefused`). */
const REFUSED: Record<NonNullable<BrandService["problem"]>, string> = {
  not_a_folder: "the pack's docs is not a folder",
  too_many_pages: "the pack's docs/ has more than 500 pages",
  too_large: "the pack's docs/ is larger than 6 MB",
  too_many_files: "the pack's docs/ holds too many files",
};

function stateText(row: BrandService, product: string): string {
  if (row.key === "manual") {
    if (row.state === "brand") return "From the brand pack";
    if (row.state === "battlelab") return "Shipped with this release";
    return "Not available";
  }
  switch (row.state) {
    case "battlelab":
    case "brand":
      return `${product} service`;
    case "install":
      return "Set by this install";
    default:
      return "Not available";
  }
}

function manualDetail(row: BrandService): string[] {
  if (row.problem) return [`refused: ${REFUSED[row.problem] ?? "the pack's docs/ can't be read"}`];
  if (row.state === "off") return ["the brand pack has no docs/ folder"];
  const out: string[] = [];
  if (typeof row.pages === "number") {
    const pages = formatNumber(row.pages);
    out.push(row.state === "brand" ? `pages from the pack's docs/ folder: ${pages}` : `pages: ${pages}`);
  }
  out.push(row.url ? `links to ${row.url}` : "its pages link nowhere: the brand names no docs site");
  return out;
}

function detail(row: BrandService): string[] {
  if (row.key === "manual") return manualDetail(row);
  if (row.state === "off") return ["the brand names no such service"];
  if (row.state === "install" && !row.url) {
    return ["Off unless this install names its own relay (AGENT_SESSIONS_RELAY_URL)."];
  }
  const out: string[] = [];
  if (row.url) out.push(row.key === "updates_repo" && row.state === "brand" ? `${row.url} releases` : row.url);
  const what = WHAT[row.key];
  if (what) out.push(what);
  for (const t of row.trust) out.push(`signed by ${t.file} · SHA-256 ${t.fingerprint}`);
  return out;
}

export function AboutServices() {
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
  }, []);

  const stock = data?.edition !== "whitelabel";
  return (
    <section className={settings.section} aria-labelledby="services-h" data-testid="about-services">
      <h2 id="services-h">Services</h2>
      <p className={settings.blurb}>
        What this deck reaches beyond this machine, and who runs it.
        {data && !stock && " A service the brand doesn't name stays off: it never falls back to another one."}
      </p>
      {failed && (
        <p className={settings.err} role="alert">
          The service list couldn&apos;t be read.
        </p>
      )}
      {data && (
        <dl className={s.list}>
          {data.services.map((row) => (
            <div key={row.key} className={s.row} data-testid={`service-${row.key}`}>
              <dt className={s.label}>{LABELS[row.key]}</dt>
              <dd className={`${s.value} ${row.state === "off" ? s.off : ""}`}>
                <b>{stateText(row, product.name)}</b>
                {detail(row).map((line) => (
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
        <p className={`${settings.hint} ${s.note}`} data-testid="about-trust-note">
          The brand&apos;s trust files (<code>trust/</code>) can be changed by the account this deck
          runs as, the same boundary as a stock install&apos;s built-in keys. To lock them, make the
          pack root-owned and read-only (<code>chown -R root:root</code>, <code>chmod -R a-w</code>)
          or mount it read-only.
        </p>
      )}
    </section>
  );
}
