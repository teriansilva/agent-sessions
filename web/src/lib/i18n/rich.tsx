/** A translated message with markup in it, as React nodes (#2614). The catalog marks each piece
 *  of markup as a numbered tag (`"<0>Never sent</0>: sessions, …"`, Lingui's convention) and the
 *  code says what each number renders as: `rich(message, [(s) => <b>{s}</b>])`.
 *
 *  Text only: nothing in a message is parsed as HTML. Tags don't nest; an unknown or unclosed tag
 *  stays as text, so a broken translation shows its markup rather than losing words. `i18n:check`
 *  holds every translation to its English tags. A value interpolated into the message is wrapped in
 *  {@link protect}, so data that looks like a tag stays text. */
import { Fragment, type ReactNode } from "react";

export type RichTag = (text: string) => ReactNode;

const TAG = /<(\d+)>([\s\S]*?)<\/\1>/g;

/** Stands for `<` inside a value while its message is parsed: never typed, never in a catalog. */
const LT = "\uE000";
const restore = (s: string) => s.replaceAll(LT, "<");

/** The values of a message that goes through {@link rich}: `rich(t(id, protect({ name })), …)`.
 *  A value is data (a branch, a file or project name): its own `<0>…</0>` must stay text, not
 *  become one of the message's tags. Each string value's `<` is held aside until `rich` has found
 *  the message's own tags. Only for a message `rich` renders. */
export function protect<V extends Record<string, unknown>>(values: V): V {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) out[k] = typeof v === "string" ? v.replaceAll("<", LT) : v;
  return out as V;
}

export function rich(message: string, tags: readonly RichTag[]): ReactNode {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of message.matchAll(TAG)) {
    const render = tags[Number(m[1])];
    if (!render) continue;
    if (m.index > last) out.push(restore(message.slice(last, m.index)));
    out.push(<Fragment key={m.index}>{render(restore(m[2]))}</Fragment>);
    last = m.index + m[0].length;
  }
  if (last < message.length) out.push(restore(message.slice(last)));
  return <>{out}</>;
}
