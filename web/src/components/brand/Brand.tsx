import lockupDark from "../../brand/logo-horizontal-on-dark.svg";
import lockupLight from "../../brand/logo-horizontal-on-light.svg";
import mark from "../../brand/mark-amber.svg";
import markDark from "../../brand/mark-dark.svg";
import notagDark from "../../brand/logo-horizontal-notag-on-dark.svg";
import notagLight from "../../brand/logo-horizontal-notag-on-light.svg";
import wordDark from "../../brand/wordmark-on-dark.svg";
import wordLight from "../../brand/wordmark-on-light.svg";

import type { ReactNode } from "react";

import { STOCK_BRAND, isCustom, useBrand, type BrandInfo } from "../../app/brand";
import s from "./Brand.module.css";

/** The BattleLab logo from the brand kit (web/src/brand, #1590): the "Chevron Plate" mark and the
 *  horizontal lockup. Bundled SVG files (served from /assets/, which even the public share viewer
 *  may load), never redrawn: the kit's rules forbid recolouring, rounding, outlining or stretching
 *  it, so it is an image with a fixed aspect ratio, and the user's accent never touches it. */

/** The mark alone (min 16 px by the kit's rules). Decorative beside a visible name. The amber
 *  plate is the primary icon; `themed` gives the light theme the kit's dark plate instead. */
export function BrandMark({
  size = 20,
  className = "",
  themed = false,
}: {
  size?: number;
  className?: string;
  themed?: boolean;
}) {
  const brand = useBrand();
  const px = Math.max(16, size);
  if (isCustom(brand)) {
    // A custom brand's icon (its mark, or the generated initial): one image, both themes.
    return (
      <img className={`${s.mark} ${className}`} src={brand.urls.icon} width={px} height={px} alt="" aria-hidden="true" draggable={false} />
    );
  }
  const img = (src: string, cls: string) => (
    <img className={`${s.mark} ${cls} ${className}`} src={src} width={px} height={px} alt="" aria-hidden="true" draggable={false} />
  );
  if (!themed) return img(mark, "");
  return (
    <>
      {img(mark, s.onDark)}
      {img(markDark, s.onLight)}
    </>
  );
}

/** The wordmark alone (BATTLE white + LAB amber on dark, all black on light), outlined: no font.
 *  Its height sets its size; `label` names it when no visible text does. */
export function BrandWordmark({
  height = 16,
  className = "",
  label,
}: {
  height?: number;
  className?: string;
  label?: string;
}) {
  const brand = useBrand();
  const w = Math.round((height * 284) / 32);
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
  if (isCustom(brand)) return <CustomName brand={brand} height={height} className={className} a11y={a11y} />;
  return (
    <span className={`${s.lockup} ${className}`} {...a11y} data-brand-wordmark>
      <img className={s.onDark} src={wordDark} width={w} height={height} alt="" draggable={false} />
      <img className={s.onLight} src={wordLight} width={w} height={height} alt="" draggable={false} />
    </span>
  );
}

/** The horizontal lockup: mark + wordmark (+ the `// COMMAND & CODE` tagline when `tagline`).
 *  Dark grounds get the on-dark lockup, the light theme the on-light one (the wordmark goes black,
 *  the plate stays amber). The kit's minimum is 120 px wide (200 px with the tagline), so the
 *  height is clamped to keep it. */
export function BrandLockup({
  height = 32,
  tagline = false,
  className = "",
  label,
}: {
  height?: number;
  tagline?: boolean;
  className?: string;
  label?: string;
}) {
  const brand = useBrand();
  if (isCustom(brand)) {
    return <CustomLockup brand={brand} height={height} tagline={tagline} className={className} label={label ?? brand.name} />;
  }
  label ??= brand.name; // the stock kit: the brand is BattleLab here
  const h = Math.max(height, tagline ? 35 : 21); // 368 × 64 lockups: 200 / 120 px wide minimum
  const w = Math.round((h * 368) / 64);
  return (
    <span className={`${s.lockup} ${className}`} role="img" aria-label={label} data-brand-lockup>
      <img className={s.onDark} src={tagline ? lockupDark : notagDark} width={w} height={h} alt="" draggable={false} />
      <img className={s.onLight} src={tagline ? lockupLight : notagLight} width={w} height={h} alt="" draggable={false} />
    </span>
  );
}

/** What a brand shows for a logo file it doesn't have (#2551): Settings → Brand and the "Make it
 *  yours" form draw it in an empty slot, so an empty slot reads as the default it falls back to,
 *  not as nothing. The stock brand falls back to the bundled kit (the on-dark or on-light lockup,
 *  the amber mark, the stock link preview); a custom one (renamed, or with any file of its own) to
 *  what `BrandLockup` / `BrandMark` render for it: its other lockup, else its icon beside its
 *  name; its icon (its mark, or the initial the server draws). A custom brand without a link
 *  preview image has none, so `og` there is `null`. `brand` is the brand being edited. */
export function FallbackLogo({
  brand,
  role,
}: {
  brand: BrandInfo;
  role: "lockup_dark" | "lockup_light" | "mark" | "og";
}): ReactNode {
  const img = (src: string) => <img src={src} alt="" draggable={false} />;
  if (!isCustom(brand)) {
    if (role === "mark") return img(mark);
    if (role === "og") return STOCK_BRAND.urls.og ? img(STOCK_BRAND.urls.og) : null;
    return img(role === "lockup_dark" ? notagDark : notagLight);
  }
  if (role === "mark") return img(brand.urls.icon);
  if (role === "og") return null;
  const other = role === "lockup_dark" ? brand.urls.lockup_light : brand.urls.lockup_dark;
  const urls = { ...brand.urls, lockup_dark: other, lockup_light: other };
  return <CustomLockup brand={{ ...brand, urls }} height={21} tagline={false} className="" label={brand.name} />;
}

// ---- a custom brand (#2551 W1) ------------------------------------------------------------------

/** The name set in Nightjar's display face, at the wordmark's height: a brand without a lockup. */
function CustomName({
  brand,
  height,
  className,
  a11y,
}: {
  brand: BrandInfo;
  height: number;
  className: string;
  a11y: Record<string, unknown>;
}) {
  return (
    <span className={`${s.name} ${className}`} style={{ fontSize: height, lineHeight: `${height}px` }} {...a11y} data-brand-wordmark>
      <span aria-hidden="true">{brand.name}</span>
    </span>
  );
}

/** A custom brand's lockup: its own files at their own aspect ratio (the light theme takes the
 *  light variant when there is one, either one otherwise), or its icon beside its name. The
 *  tagline, when asked for, is text under it. */
function CustomLockup({
  brand,
  height,
  tagline,
  className,
  label,
}: {
  brand: BrandInfo;
  height: number;
  tagline: boolean;
  className: string;
  label: string;
}) {
  const dark = brand.urls.lockup_dark ?? brand.urls.lockup_light;
  const light = brand.urls.lockup_light ?? brand.urls.lockup_dark;
  const h = Math.max(height, 21);
  const art = dark && light ? (
    <>
      <img className={`${s.custom} ${s.onDark}`} src={dark} height={h} style={{ height: h }} alt="" draggable={false} />
      <img className={`${s.custom} ${s.onLight}`} src={light} height={h} style={{ height: h }} alt="" draggable={false} />
    </>
  ) : (
    <>
      <img className={s.mark} src={brand.urls.icon} width={h} height={h} alt="" draggable={false} />
      <span className={s.name} style={{ fontSize: Math.round(h * 0.6), lineHeight: `${h}px` }} aria-hidden="true">
        {brand.name}
      </span>
    </>
  );
  return (
    <span className={`${s.lockup} ${s.customLockup} ${className}`} role="img" aria-label={label} data-brand-lockup>
      <span className={s.row}>{art}</span>
      {tagline && brand.tagline && (
        <span className={s.tagline} aria-hidden="true">
          {brand.tagline}
        </span>
      )}
    </span>
  );
}
