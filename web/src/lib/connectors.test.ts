import { describe, expect, it } from "vitest";

import {
  deliveryWords,
  failedNow,
  notifyOnlyBody,
  notifySourceName,
  notifySourceOptions,
  routeWords,
  parseHqInbound,
  readsLabel,
  statusLine,
  testFailure,
  type ConnectorInstance,
} from "./connectors";

function inst(over: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    id: "c_1",
    manifest_id: "forgejo",
    origin: "https://git.example.com",
    status: "ready",
    token_set: true,
    generation: 3,
    tested_generation: 3,
    tested: { login: "commander", repos: 4, at: 1 },
    last_test: { generation: 3, ok: true, code: null, at: 1 },
    enabled: { read: false },
    created_at: 1,
    ...over,
  };
}

describe("statusLine", () => {
  it("is up only while HQ reads through the connector", () => {
    expect(statusLine(inst({ enabled: { read: true } }))).toEqual({ tone: "up", text: "HQ reads through it" });
    expect(statusLine(inst())).toEqual({ tone: "idle", text: "Tested · reading is off" });
  });

  it("reads setup steps as draft, never as a status that needs you", () => {
    expect(statusLine(inst({ status: "needs_origin", origin: "" })).tone).toBe("draft");
    expect(statusLine(inst({ status: "needs_token" })).text).toBe("Needs a token");
    expect(statusLine(inst({ status: "needs_test", last_test: null })).text).toBe("Needs a test");
  });

  it("is down for a failed test of what is stored now, or a manifest that is gone", () => {
    const failed = { generation: 3, ok: false, code: "rejected", at: 2 };
    expect(statusLine(inst({ status: "needs_test", last_test: failed }))).toEqual({
      tone: "down",
      text: "Test failed",
    });
    expect(statusLine(inst({ status: "unavailable" })).tone).toBe("down");
  });
});

describe("failedNow", () => {
  it("ignores a failure from before the last edit", () => {
    const old = { generation: 2, ok: false, code: "rejected", at: 1 };
    expect(failedNow(inst({ status: "needs_test", last_test: old }))).toBe(false);
    expect(failedNow(inst({ last_test: { ...old, generation: 3 } }))).toBe(true);
  });
});

describe("testFailure", () => {
  it("prefers the server's own words, then the code's, then a fallback", () => {
    expect(testFailure("rejected", "git.example.com rejected the token (401)")).toBe(
      "git.example.com rejected the token (401)",
    );
    expect(testFailure("timeout")).toBe("The forge did not answer in time.");
    expect(testFailure("something_new")).toBe("The test did not pass.");
    expect(testFailure(null)).toBe("The test did not pass.");
  });
});

describe("readsLabel", () => {
  it("names each capability and passes an unknown one through", () => {
    expect(readsLabel(["repos", "pulls", "ci", "wiki"])).toBe("repositories · pull requests · CI status · wiki");
  });
});

describe("statusLine for a messenger (#1832)", () => {
  it("speaks of sending, not reading", () => {
    expect(statusLine(inst({ send: true }), "messenger")).toEqual({
      tone: "up",
      text: "HQ may propose messages",
    });
    expect(statusLine(inst({ send: false }), "messenger")).toEqual({
      tone: "idle",
      text: "Tested · sending is off",
    });
    // A failed test still wins, whatever the category.
    const failed = { generation: 3, ok: false, code: "rejected", at: 2 };
    expect(statusLine(inst({ status: "needs_test", last_test: failed }), "messenger").tone).toBe("down");
  });
});

describe("parseHqInbound (#2739)", () => {
  const ok = { readable: true, enabled: false, holds: false, why_not: null, eligible: null, since: null, recent: [] };
  it("passes the switch's answer through", () => {
    expect(parseHqInbound(ok)).toEqual(ok);
  });
  it("refuses anything else, so the section says it couldn't read and the page still renders", () => {
    for (const bad of [null, "x", { catalog: [], instances: [] }, { ...ok, recent: null }, { ...ok, recent: [{}] }])
      expect(() => parseHqInbound(bad)).toThrow();
  });
});

describe("a route's source limit (#2801)", () => {
  const WID = "02cdbcc4017e08eb";
  const made = (install: string) => ({ kind: "workflow_gallery", install });

  it("offers a workflow by its workflow id and any other automation by its own", () => {
    expect(
      notifySourceOptions([
        { id: "9b05c83b47d2471c", name: "Nightly backup check", made_from: null },
        { id: "5f0c2e91a7b3d684", name: "Watch a price", made_from: made(WID) },
        { id: "2d711642b726b044", name: "Built from a template", made_from: { kind: "template" } },
        { id: "c41d7a06e9b2538f", name: "Another automation" },
      ]),
    ).toEqual([
      { kind: "workflow", id: WID, name: "Watch a price" },
      { kind: "automation", id: "c41d7a06e9b2538f", name: "Another automation" },
      { kind: "automation", id: "2d711642b726b044", name: "Built from a template" },
      { kind: "automation", id: "9b05c83b47d2471c", name: "Nightly backup check" },
    ]);
  });

  it("never offers an id the server would refuse, or one source twice", () => {
    expect(
      notifySourceOptions([
        { id: "5f0c2e91a7b3d684", name: "No install id", made_from: { kind: "workflow_gallery" } },
        { id: "5f0c2e91a7b3d685", name: "Bad install id", made_from: made("not-an-id") },
        { id: "Has-Capitals", name: "Odd id" },
        { id: "a1", name: "First", made_from: made(WID) },
        { id: "a2", name: "Second of the same workflow", made_from: made(WID) },
      ]),
    ).toEqual([{ kind: "workflow", id: WID, name: "First" }]);
  });

  it("sends null for everything and exactly {kind, id} for a list", () => {
    const picked = [{ kind: "workflow" as const, id: WID, name: "Watch a price", gone: true }];
    expect(notifyOnlyBody(false, picked)).toBeNull();
    expect(notifyOnlyBody(true, picked)).toEqual([{ kind: "workflow", id: WID }]);
    // An empty list is never turned into "everything" here: the form refuses to save it.
    expect(notifyOnlyBody(true, [])).toEqual([]);
  });

  it("names a source, or says in words why it can't", () => {
    expect(notifySourceName({ kind: "workflow", id: WID, name: "Watch a price" })).toBe("Watch a price");
    expect(notifySourceName({ kind: "workflow", id: WID, gone: true })).toBe("No longer exists");
    expect(notifySourceName({ kind: "workflow", id: WID, name: "", unknown: true })).toBe("Name unavailable");
    expect(notifySourceName({ kind: "workflow", id: WID, name: "" })).toBe("Name unavailable");
  });

  it("labels the two outcomes a limited route adds", () => {
    const d = { id: "d", at: 1, settled_at: 1, members: [] };
    expect(deliveryWords({ ...d, state: "skipped_source", code: "" })).toEqual([
      "Skipped · not from a chosen source",
      null,
    ]);
    expect(deliveryWords({ ...d, state: "failed", code: "source_changed" })).toEqual([
      "Not sent",
      "its sources changed while it was leaving; nothing went out",
    ]);
    expect(routeWords({ state: "skipped_source", sent: false, resolved: false })).toBe(
      "skipped · not from a chosen source",
    );
  });
});
