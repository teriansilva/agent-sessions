// The connect page's own words in the visitor's language (#2614 L1). `connect.html` is static
// markup, painted before any script, so its English stays in the HTML and the first paint never
// waits for a catalog. An element that carries `data-i18n="<id>"` takes that message's text once
// another language is active; `data-i18n-<attribute>="<id>"` does the same for one attribute
// (`aria-label`, `placeholder`, `title`). `connectText.test.ts` holds the HTML's English to the
// catalog's, so switching back to English changes nothing.
//
// A message's `<0>…</0>` stands for the element's own n-th child element as the HTML wrote it (a
// <b>, an <em>): the applier copies that element and gives the copy the tag's text. A catalog
// never supplies markup: the text goes in as text nodes, never through innerHTML.

type Translate = (id: string, values?: Record<string, unknown>) => string;

const ATTRIBUTES = ["aria-label", "placeholder", "title"] as const;
const TAG = /<(\d+)>([\s\S]*?)<\/\1>/g;

/** Each element's child elements as the HTML had them, before the first rewrite. */
const originals = new WeakMap<Element, Element[]>();

/** Replace `el`'s content with `message`: its text as text, each `<n>…</n>` as a copy of the
 *  element's original n-th child element holding that text. An index the HTML lacks is text. */
export function fillText(el: Element, message: string): void {
  let kids = originals.get(el);
  if (!kids) {
    kids = [...el.children].map((c) => c.cloneNode(false) as Element);
    originals.set(el, kids);
  }
  const doc = el.ownerDocument;
  const nodes: Node[] = [];
  let at = 0;
  for (const m of message.matchAll(TAG)) {
    if (m.index > at) nodes.push(doc.createTextNode(message.slice(at, m.index)));
    const model = kids[Number(m[1])];
    if (model) {
      const copy = model.cloneNode(false) as Element;
      copy.textContent = m[2];
      nodes.push(copy);
    } else {
      nodes.push(doc.createTextNode(m[2]));
    }
    at = m.index + m[0].length;
  }
  if (at < message.length) nodes.push(doc.createTextNode(message.slice(at)));
  el.replaceChildren(...nodes);
}

/** Rewrite every marked element and attribute under `root` in the active language. */
export function applyPageText(root: ParentNode, t: Translate, values: Record<string, unknown> = {}): void {
  for (const el of root.querySelectorAll("[data-i18n]")) {
    const id = el.getAttribute("data-i18n");
    if (id) fillText(el, t(id, values));
  }
  for (const name of ATTRIBUTES) {
    for (const el of root.querySelectorAll(`[data-i18n-${name}]`)) {
      const id = el.getAttribute(`data-i18n-${name}`);
      if (id) el.setAttribute(name, t(id, values));
    }
  }
}
