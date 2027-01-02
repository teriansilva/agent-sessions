/** The Library was saved to by this page (#3047): a card that shows one of its playbooks reads
 *  again what is there now. */
import { useSyncExternalStore } from "react";

let saves = 0;
const readers = new Set<() => void>();

export function libraryChanged(): void {
  saves += 1;
  for (const read of readers) read();
}
const subscribe = (read: () => void) => {
  readers.add(read);
  return () => void readers.delete(read);
};
export const useLibrarySaves = () => useSyncExternalStore(subscribe, () => saves);
