/** The one bar's state (#2619): which phase the Add-agent flow stands on, whether it stopped, and
 *  which screen shows it — pure, from what the flow knows. */
import { describe, expect, test } from "vitest";
import { barCells, barValue, DONE, failedOf, phaseOf, phaseState, screenOf, type SetupFacts } from "./setupPhase";
import type { PluginOperation } from "../../types/plugins";

const op = (kind: PluginOperation["kind"], state: PluginOperation["state"]) => ({ kind, state });
const facts = (over: Partial<SetupFacts> = {}): SetupFacts => ({
  generation: false, verified: false, enabled: false, operation: null, unknownOperation: false, chain: false,
  error: false, signin: false, updateConfirm: false, refused: false, reconfirm: false, ...over,
});

describe("phaseOf", () => {
  test("Download until the install has landed", () => {
    expect(phaseOf(facts())).toBe(0);
    expect(phaseOf(facts({ generation: true, operation: op("install", "running") }))).toBe(0);
    expect(phaseOf(facts({ generation: true, operation: op("install", "failed") }))).toBe(0);
  });
  test("Check once installed, while a check or a sign-in runs, and when either failed", () => {
    expect(phaseOf(facts({ generation: true, operation: op("install", "installed") }))).toBe(1);
    expect(phaseOf(facts({ generation: true, operation: op("verify", "running") }))).toBe(1);
    expect(phaseOf(facts({ generation: true, operation: op("verify", "failed") }))).toBe(1);
    expect(phaseOf(facts({ generation: true, operation: op("signin", "ready") }))).toBe(1);
    expect(phaseOf(facts({ generation: true, operation: op("signin", "interrupted") }))).toBe(1);
    // A completed sign-in invalidated the check: Check again, not Turn on.
    expect(phaseOf(facts({ generation: true, operation: op("signin", "complete") }))).toBe(1);
    // A re-entry on an unverified copy (no operation read) stands on Check too.
    expect(phaseOf(facts({ generation: true }))).toBe(1);
  });
  test("Turn on once verified, or while activating; done once enabled", () => {
    expect(phaseOf(facts({ generation: true, verified: true, operation: op("verify", "verified") }))).toBe(2);
    expect(phaseOf(facts({ generation: true, verified: true }))).toBe(2);
    expect(phaseOf(facts({ generation: true, verified: true, operation: op("activate", "failed") }))).toBe(2);
    expect(phaseOf(facts({ generation: true, verified: true, operation: op("activate", "complete") }))).toBe(DONE);
    expect(phaseOf(facts({ generation: true, verified: true, enabled: true }))).toBe(DONE);
  });
});

describe("failedOf", () => {
  test("a failed or interrupted operation, a request error, or a refused turn-on", () => {
    expect(failedOf(facts({ generation: true, operation: op("verify", "failed") }))).toBe(true);
    expect(failedOf(facts({ generation: true, operation: op("install", "interrupted") }))).toBe(true);
    expect(failedOf(facts({ generation: true, error: true }))).toBe(true);
    expect(failedOf(facts({ generation: true, verified: true, refused: true }))).toBe(true);
    expect(failedOf(facts({ generation: true, verified: true }))).toBe(false);
    // A refusal only matters where turning on is next.
    expect(failedOf(facts({ generation: true, refused: true }))).toBe(false);
  });
});

describe("screenOf", () => {
  test("pick, then the bar while the chain or an operation runs", () => {
    expect(screenOf(facts())).toBe("pick");
    expect(screenOf(facts({ error: true }))).toBe("pick"); // nothing installed yet: the error shows on pick
    expect(screenOf(facts({ chain: true }))).toBe("progress"); // the review is in flight
    expect(screenOf(facts({ generation: true, operation: op("install", "running") }))).toBe("progress");
    expect(screenOf(facts({ unknownOperation: true }))).toBe("progress");
    expect(screenOf(facts({ generation: true, operation: op("verify", "verified"), verified: true, chain: true }))).toBe("progress");
  });
  test("an error stops the bar; a chain in flight is never hidden by an older error", () => {
    expect(screenOf(facts({ generation: true, operation: op("verify", "failed") }))).toBe("error");
    expect(screenOf(facts({ generation: true, operation: op("install", "failed") }))).toBe("error");
    expect(screenOf(facts({ operation: op("install", "failed") }))).toBe("error");
    expect(screenOf(facts({ generation: true, verified: true, refused: true }))).toBe("error");
    expect(screenOf(facts({ generation: true, operation: op("verify", "failed"), chain: true }))).toBe("progress");
  });
  test("sign in only when the panel is open (or a sign-in still runs)", () => {
    expect(screenOf(facts({ generation: true, operation: op("verify", "failed"), signin: true }))).toBe("signin");
    expect(screenOf(facts({ generation: true, signin: true, chain: true }))).toBe("signin");
  });
  test("re-entry: Finish setup for an unverified copy, Turn on for a verified one, done when enabled", () => {
    expect(screenOf(facts({ generation: true }))).toBe("resume");
    expect(screenOf(facts({ generation: true, verified: true }))).toBe("turnon");
    expect(screenOf(facts({ generation: true, verified: true, error: true, reconfirm: true }))).toBe("turnon");
    expect(screenOf(facts({ generation: true, verified: true, enabled: true, error: true }))).toBe("done");
  });
  test("update opens on its one confirmation", () => {
    expect(screenOf(facts({ updateConfirm: true }))).toBe("update");
    expect(screenOf(facts({ updateConfirm: true, error: true }))).toBe("update");
  });
});

describe("the bar", () => {
  test("running lights the phases behind and half the current one", () => {
    expect(barCells(0, false, 6)).toEqual(["on", "off", "off", "off", "off", "off"]);
    expect(barCells(1, false, 6)).toEqual(["on", "on", "on", "off", "off", "off"]);
    expect(barCells(2, false, 6)).toEqual(["on", "on", "on", "on", "on", "off"]);
  });
  test("a failure stops it red where it failed; done is all green", () => {
    expect(barCells(1, true, 6)).toEqual(["on", "on", "failed", "off", "off", "off"]);
    expect(barCells(0, true, 6)).toEqual(["failed", "off", "off", "off", "off", "off"]);
    expect(barCells(DONE, false, 6)).toEqual(Array(6).fill("done"));
  });
  test("its value and phase labels", () => {
    expect(barValue(0, false)).toBe(17);
    expect(barValue(1, true)).toBe(33);
    expect(barValue(DONE, false)).toBe(100);
    expect([0, 1, 2].map(i => phaseState(i, 1, false))).toEqual(["done", "current", "next"]);
    expect([0, 1, 2].map(i => phaseState(i, 1, true))).toEqual(["done", "failed", "next"]);
  });
});
