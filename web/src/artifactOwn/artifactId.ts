const BACK_ID = /^\/library\/artifacts\/([1-9][0-9]{3}(?:-[1-9][0-9]{3}){3})$/;

/** The artifact this view shows, from its Back link; null for a repository item's view. */
export function artifactIdFromBack(back: string | undefined): string | null {
  return BACK_ID.exec(back ?? "")?.[1] ?? null;
}
