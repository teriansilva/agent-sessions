/** What Settings → Brand (#2551 W2) and the "Make it yours" brand steps (#2636 W5) share: the
 *  file checks a pick must pass before it is staged, and the rename rule. One copy, so the wizard
 *  and the page accept and refuse the same things (the server checks again, fully). */
import { STOCK_BRAND, type BrandInfo } from "../../app/brand";
import { DEFAULT_ACCENT, normalizeAccent } from "../../theme/accent";
import { t } from "../../lib/i18n/runtime";
import { keep, type Said } from "../../lib/i18n/said";
import { BRAND_ROLES, type BrandDocument, type BrandEditor, type BrandRole } from "../../types/brandEditor";

/** The upstream product every renamed brand is based on (its attribution, its wording style). */
export const BUILTIN_NAME = STOCK_BRAND.name;

/** Each file's label, read in the active language whenever it is used. */
export const ROLE_LABEL: Record<BrandRole, string> = {
  get lockup_dark() {
    return t("brand.role.lockupDark");
  },
  get lockup_light() {
    return t("brand.role.lockupLight");
  },
  get mark() {
    return t("brand.role.mark");
  },
  get og() {
    return t("brand.role.og");
  },
};

/** The same, inside a sentence ("Upload lockup for a dark ground"). */
export const ROLE_INLINE: Record<BrandRole, string> = {
  get lockup_dark() {
    return t("brand.role.lockupDarkInline");
  },
  get lockup_light() {
    return t("brand.role.lockupLightInline");
  },
  get mark() {
    return t("brand.role.markInline");
  },
  get og() {
    return t("brand.role.ogInline");
  },
};

/** What a picked file is, by its first bytes (the server checks again, fully). */
async function kindOf(file: File): Promise<"png" | "jpeg" | "svg" | "webp" | null> {
  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
  const starts = (...b: number[]) => b.every((v, i) => head[i] === v);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "png";
  if (starts(0xff, 0xd8, 0xff)) return "jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && head[8] === 0x57 && head[9] === 0x45) return "webp";
  if (/<svg[\s>]/i.test(new TextDecoder().decode(head))) return "svg";
  return null;
}

/** The unsaved values as a brand the shared components can render (the preview). The icon is
 *  the unsaved mark, or without one the initial the server draws for the unsaved name. */
export function draftBrand(
  live: BrandInfo,
  doc: BrandDocument,
  urlOf: (r: BrandRole) => string | null,
  generatedIcon: string | null,
): BrandInfo {
  const renamed = doc.name !== BUILTIN_NAME;
  const files = BRAND_ROLES.some((r) => urlOf(r) !== null);
  const custom = renamed || files;
  return {
    ...live,
    name: doc.name,
    short_name: doc.short_name || doc.name,
    tagline: doc.tagline,
    links: { site: doc.links.site, docs: doc.links.docs, support: doc.links.support, source: doc.links.source_url },
    attribution: { based_on: renamed, upstream: BUILTIN_NAME },
    urls: {
      ...live.urls,
      lockup_dark: urlOf("lockup_dark"),
      lockup_light: urlOf("lockup_light"),
      og: urlOf("og"),
      icon: urlOf("mark") ?? (custom ? (generatedIcon ?? live.urls.icon) : live.urls.icon),
      // A brand with its own files or name renders as custom (`isCustom`), as it will once saved.
      manifest: custom ? "/brand/draft/manifest.webmanifest" : live.urls.manifest,
    },
  };
}

/** The accent a theme falls back to while its field is empty, shown in the field and its swatch:
 *  light takes the dark accent (`brand_accent.accent_of`), and with neither the stock amber. */
export function fallbackAccent(doc: BrandDocument, theme: "dark" | "light"): string {
  const dark = theme === "light" ? normalizeAccent(doc.colors?.dark?.accent ?? "") : null;
  return dark ?? DEFAULT_ACCENT;
}

export const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
export const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** A refusal for a picked file (kept, shown later), or null when it may be staged. */
export async function checkFile(role: BrandRole, file: File, ed: BrandEditor): Promise<Said | null> {
  const kind = await kindOf(file);
  const { svg_max_bytes: svgMax, raster_max_bytes: rasterMax } = ed.limits;
  const name = file.name;
  if (role === "og") {
    if (kind !== "png" && kind !== "jpeg") return keep("brand.file.notPngJpeg", { name });
  } else if (kind !== "png" && kind !== "svg") {
    return /\.(png|svg)$/i.test(file.name) && kind
      ? keep("brand.file.notSvgPngIs", { name, kind: kind.toUpperCase() })
      : keep("brand.file.notSvgPng", { name });
  }
  const max = kind === "svg" ? svgMax : rasterMax;
  if (file.size > max) {
    const size = file.size > 1024 * 1024 ? mb(file.size) : kb(file.size);
    return kind === "svg"
      ? keep("brand.file.tooBigSvg", { name, size, max: kb(max) })
      : keep("brand.file.tooBigImage", { name, size, max: mb(max) });
  }
  return null;
}

/** The identity a renamed brand must not inherit from BattleLab: the server starts a renamed
 *  brand from a neutral base, so the form does the same when the name moves off BattleLab. */
export function renameFrom(saved: BrandDocument, doc: BrandDocument, name: string): BrandDocument {
  const leaving = doc.name === BUILTIN_NAME && name !== BUILTIN_NAME && saved.name === BUILTIN_NAME;
  const returning = doc.name !== BUILTIN_NAME && name === BUILTIN_NAME && saved.name === BUILTIN_NAME;
  if (leaving) {
    const keep = (v: string, stock: string) => (v === stock ? "" : v);
    return {
      ...doc,
      name,
      short_name: keep(doc.short_name, saved.short_name),
      tagline: keep(doc.tagline, saved.tagline),
      links: {
        site: keep(doc.links.site, saved.links.site),
        docs: keep(doc.links.docs, saved.links.docs),
        support: keep(doc.links.support, saved.links.support),
        source_url: keep(doc.links.source_url, saved.links.source_url),
      },
    };
  }
  if (returning) {
    const back = (v: string, stock: string) => v || stock;
    return {
      ...doc,
      name,
      short_name: back(doc.short_name, saved.short_name),
      tagline: back(doc.tagline, saved.tagline),
      links: {
        site: back(doc.links.site, saved.links.site),
        docs: back(doc.links.docs, saved.links.docs),
        support: back(doc.links.support, saved.links.support),
        source_url: back(doc.links.source_url, saved.links.source_url),
      },
    };
  }
  return { ...doc, name };
}
