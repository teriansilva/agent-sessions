/** What Settings → Brand (#2551 W2) and the "Make it yours" brand steps (#2636 W5) share: the
 *  file checks a pick must pass before it is staged, and the rename rule. One copy, so the wizard
 *  and the page accept and refuse the same things (the server checks again, fully). */
import { STOCK_BRAND } from "../../app/brand";
import type { BrandDocument, BrandEditor, BrandRole } from "../../types/brandEditor";

/** The upstream product every renamed brand is based on (its attribution, its wording style). */
export const BUILTIN_NAME = STOCK_BRAND.name;

export const ROLE_LABEL: Record<BrandRole, string> = {
  lockup_dark: "Lockup for a dark ground",
  lockup_light: "Lockup for a light ground",
  mark: "Square mark · app icon",
  og: "Link preview image",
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

export const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
export const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** A refusal for a picked file, or null when it may be staged. */
export async function checkFile(role: BrandRole, file: File, ed: BrandEditor): Promise<string | null> {
  const kind = await kindOf(file);
  const { svg_max_bytes: svgMax, raster_max_bytes: rasterMax } = ed.limits;
  if (role === "og") {
    if (kind !== "png" && kind !== "jpeg") return `${file.name} isn't a PNG or JPEG image.`;
  } else if (kind !== "png" && kind !== "svg") {
    const named = /\.(png|svg)$/i.test(file.name) && kind ? ` (it is ${kind.toUpperCase()})` : "";
    return `${file.name} isn't an SVG or PNG image${named}. Use SVG or PNG.`;
  }
  const max = kind === "svg" ? svgMax : rasterMax;
  if (file.size > max)
    return `${file.name} is ${file.size > 1024 * 1024 ? mb(file.size) : kb(file.size)}; ${kind === "svg" ? "an SVG" : "the image"} can be at most ${kind === "svg" ? kb(max) : mb(max)}.`;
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
