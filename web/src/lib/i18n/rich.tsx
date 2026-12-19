/** A translated message with markup in it, as React nodes (#2614). The catalog marks each piece
 *  of markup as a numbered tag (`"<0>Never sent</0>: sessions, …"`, Lingui's convention) and the
 *  code says what each number renders as: `rich(message, [(s) => <b>{s}</b>])`.
 *
 *  Text only: nothing in a message is parsed as HTML. Tags don't nest; an unknown or unclosed tag
 *  stays as text, so a broken translation shows its markup rather than losing words. `i18n:check`
 *  holds every translation to its English tags. */
import { Fragment, type ReactNode } from "react";

export type RichTag = (text: string) => ReactNode;

const TAG = /<(\d+)>([\s\S]*?)<\/\1>/g;

export function rich(message: string, tags: readonly RichTag[]): ReactNode {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of message.matchAll(TAG)) {
    const render = tags[Number(m[1])];
    if (!render) continue;
    if (m.index > last) out.push(message.slice(last, m.index));
    out.push(<Fragment key={m.index}>{render(m[2])}</Fragment>);
    last = m.index + m[0].length;
  }
  if (last < message.length) out.push(message.slice(last));
  return <>{out}</>;
}
