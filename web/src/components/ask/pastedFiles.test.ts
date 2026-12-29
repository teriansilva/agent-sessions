import { describe, expect, it } from "vitest";

import { pastedFiles } from "./pastedFiles";

/** A clipboard as the browser hands it to `paste`: files, types, and string data. */
function clip(files: File[], data: Record<string, string> = {}): DataTransfer {
  const types = [...Object.keys(data), ...(files.length ? ["Files"] : [])];
  return {
    files: files as unknown as FileList,
    types,
    getData: (t: string) => data[t] ?? "",
  } as unknown as DataTransfer;
}

const png = () =>
  new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });
const pdf = () =>
  new File([new Uint8Array([1])], "report.pdf", { type: "application/pdf" });

describe("pastedFiles", () => {
  it("shares a pasted screenshot", () => {
    expect(pastedFiles(clip([png()])).map((f) => f.name)).toEqual([
      "image.png",
    ]);
  });

  it("shares a file copied in the file manager, its name riding along as text", () => {
    expect(
      pastedFiles(clip([pdf()], { "text/plain": "report.pdf" })),
    ).toHaveLength(1);
    expect(
      pastedFiles(clip([png()], { "text/plain": "image.png" })),
    ).toHaveLength(1);
  });

  it("shares a web page's Copy image (html, no plain text)", () => {
    expect(
      pastedFiles(clip([png()], { "text/html": '<img src="x">' })),
    ).toHaveLength(1);
  });

  it("keeps a rich-document paste (Word / Excel: text + html + a rendered picture) as text", () => {
    expect(
      pastedFiles(
        clip([png()], { "text/plain": "a\tb", "text/html": "<table></table>" }),
      ),
    ).toEqual([]);
  });

  it("still shares a non-image file even when the clipboard also has text and html", () => {
    expect(
      pastedFiles(
        clip([pdf()], { "text/plain": "x", "text/html": "<p>x</p>" }),
      ),
    ).toHaveLength(1);
  });

  it("returns nothing for plain text or no clipboard", () => {
    expect(pastedFiles(clip([], { "text/plain": "hello" }))).toEqual([]);
    expect(pastedFiles(null)).toEqual([]);
  });
});
