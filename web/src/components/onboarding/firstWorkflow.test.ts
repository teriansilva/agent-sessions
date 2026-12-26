// First-run setup's folder name (#2915): the brand's name is operator text, so the folder it
// offers is one plain path segment, whatever that name holds.
import { describe, expect, it } from "vitest";
import { defaultProjectsFolder } from "./firstWorkflow";

describe("defaultProjectsFolder", () => {
  it("is the product's own name when that is a plain folder name", () => {
    expect(defaultProjectsFolder("BattleLab")).toBe("BattleLab");
    expect(defaultProjectsFolder("Acme Labs")).toBe("Acme Labs");
    expect(defaultProjectsFolder("  Acme_2.0  ")).toBe("Acme_2.0");
    expect(defaultProjectsFolder("Ölwerk")).toBe("Ölwerk");
  });

  it.each([
    ["../x", "x"],
    ["a/b", "a-b"],
    ["a\\b", "a-b"],
    ["/etc/passwd", "etc-passwd"],
    ["..\\..\\win", "win"],
    ["a\u0000b", "a-b"],
    ["a\nb\tc", "a-b-c"],
    ["a   b", "a b"],
    ["a\u001bb", "a-b"],
    [".hidden", "hidden"],
    ["-rf", "rf"],
    ["Acme 🚀", "Acme"],
    ["name.", "name"],
  ])("makes %j one plain segment: %j", (hostile, want) => {
    expect(defaultProjectsFolder(hostile)).toBe(want);
  });

  it.each(["", "   ", ".", "..", "...", "/", "\\", "🚀🚀", "\u0000", "-.-", "\u202e\u200b"])(
    "falls back to Projects when nothing usable remains: %j",
    (hostile) => {
      expect(defaultProjectsFolder(hostile)).toBe("Projects");
    },
  );

  it("caps the length and never ends on a separator", () => {
    const name = defaultProjectsFolder("a".repeat(40) + " " + "b".repeat(40));
    expect(Array.from(name)).toHaveLength(48);
    expect(defaultProjectsFolder("a".repeat(47) + " b")).toBe("a".repeat(47));
    expect(Array.from(defaultProjectsFolder("名".repeat(100)))).toHaveLength(48);
  });

  it("is always a name the server accepts as one segment", () => {
    for (const hostile of ["../x", "a/b", ".", "", "🚀", "x".repeat(300), "a\u0000b", "C:\\x"]) {
      const name = defaultProjectsFolder(hostile);
      expect([...name].some((c) => c === "/" || c === "\\" || c.charCodeAt(0) < 32)).toBe(false);
      expect([".", ".."]).not.toContain(name);
      expect(name.startsWith(".")).toBe(false);
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255);
    }
  });
});
