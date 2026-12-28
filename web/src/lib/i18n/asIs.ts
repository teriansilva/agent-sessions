/** Text the UI shows as it is in every language (#2614 L1): what is data, not copy, so no catalog
 *  holds it. The English-literal ratchet (`uiText.ts`) does not count an `asIs(…)` argument, so
 *  every use is a decision a reader can find with one search, and the call sites are counted per
 *  file by their own ratchet (`asIs.ratchet.test.ts`), which may only go down. Allowed reasons, one per call site:
 *
 *  - a proper name or an identifier: a font, a colour scheme, a language's name, a licence, a file
 *    name, a key binding, the stock brand's own wordmark and tagline;
 *  - text written for an agent or a model, which stays English (#2614 L2 decisions): a message the
 *    operator's tap sends, a default an agent reads as its instructions;
 *  - a developer's or a test's English: a programming error, a build setting's refusal, an
 *    internal sentinel, an error a catch replaces with a catalog line, the English of a catalog
 *    message kept for the tests that read it, a field no screen shows (`themes.ts`), the browser's
 *    own wording of an abort.
 *
 *  Anything a person reads as a sentence of ours goes through `t()` instead. */
export const asIs = <T extends string>(text: T): T => text;
