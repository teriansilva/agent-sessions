/** A copied-link notice is kept as a message (#2614 L1, Hermes 10578 on #2893): copied or refused
 *  by the clipboard, it reads in the language switched to while it stays shown, the fallback peer
 *  name included. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { activateLanguage, i18n, resetI18nForTests } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import { CopyPeerLink } from "./CopyPeerLink";
import type { PeerLink } from "./peerLinkModel";

afterEach(() => {
  resetI18nForTests();
  vi.unstubAllGlobals();
});

const t = (id: string, values?: Record<string, unknown>) => i18n._(id, values);
const LINK: PeerLink = {
  grantId: "g1",
  peerName: "A paired instance",
  peer: keep("artifacts.peerLink.aPairedInstance"),
  text: "https://lab.example.org/library/artifacts/repositories/from/x/y",
  pathOnly: false,
};

async function copy(writeText: () => Promise<void>): Promise<Said> {
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const onCopied = vi.fn();
  render(<CopyPeerLink links={[LINK]} what="repository" subject="Load test" onCopied={onCopied} />);
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(onCopied).toHaveBeenCalled());
  return onCopied.mock.calls[0][0] as Said;
}

test("copied: the notice and its fallback peer name follow the language", async () => {
  const message = await copy(() => Promise.resolve());
  expect(said(t, message)).toBe(
    "Link copied for A paired instance. It opens this repository on their instance, after they sign in.",
  );
  await activateLanguage("de");
  expect(said(t, message)).toBe(
    "Link für Eine gekoppelte Instanz kopiert. Er öffnet dieses Repository auf ihrer Instanz, nachdem sie sich angemeldet haben.",
  );
});

test("refused by the clipboard: the copy-by-hand notice follows the language, the link as it is", async () => {
  const message = await copy(() => Promise.reject(new Error("denied")));
  expect(said(t, message)).toBe(`Copy this link by hand: ${LINK.text}`);
  await activateLanguage("de");
  expect(said(t, message)).toBe(`Kopiere diesen Link von Hand: ${LINK.text}`);
});
