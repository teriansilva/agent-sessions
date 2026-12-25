/** Prepare an avatar in the browser (#1931): centre-crop to a square, scale to `AVATAR_PX`, encode
 *  as WebP (PNG where the browser can't). The server re-checks the bytes and the size whatever
 *  this produces; this only keeps an upload small and square. */

import { t } from "./i18n/runtime";
import type { Said } from "./i18n/said";

export const AVATAR_PX = 256;
export const AVATAR_ACCEPT = "image/png,image/jpeg,image/webp";

/** Why an image could not be prepared. Ours is kept by its catalog id (`said`, #2614), so the
 *  notice reads in the language active when it is shown; `message` is its text now. */
export class AvatarImageError extends Error {
  readonly said: Said;
  constructor(message: Said) {
    super(typeof message === "string" ? message : t(message.id));
    this.said = message;
  }
}

/** The square crop of a `w`×`h` image: `[sx, sy, side]`. */
export function squareCrop(w: number, h: number): [number, number, number] {
  const side = Math.min(w, h);
  return [Math.floor((w - side) / 2), Math.floor((h - side) / 2), side];
}

export async function squareAvatar(file: Blob): Promise<Blob> {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type))
    throw new AvatarImageError({ id: "settings.profile.avatar.type" });
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new AvatarImageError({ id: "settings.profile.avatar.unreadable" });
  }
  try {
    const [sx, sy, side] = squareCrop(bitmap.width, bitmap.height);
    const out = Math.min(AVATAR_PX, side);
    const canvas = document.createElement("canvas");
    canvas.width = out;
    canvas.height = out;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new AvatarImageError({ id: "settings.profile.avatar.browser" });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, out, out);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/webp", 0.9),
    );
    if (!blob) throw new AvatarImageError({ id: "settings.profile.avatar.browser" });
    return blob; // `image/png` where WebP encoding isn't supported: toBlob falls back by itself
  } finally {
    bitmap.close();
  }
}
