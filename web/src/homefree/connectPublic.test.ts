import { describe, expect, it } from "vitest";
import { BATTLELAB_RELAY, parsePublicConnect } from "./connectPublic";
import { isPublicConnectHost } from "./connectUrl";

describe("parsePublicConnect (#2551 W6)", () => {
  it("is BattleLab's own page when the build names nothing", () => {
    expect(parsePublicConnect()).toEqual({ relay: BATTLELAB_RELAY, hosts: null });
    expect(parsePublicConnect("  ", "")).toEqual({ relay: BATTLELAB_RELAY, hosts: null });
  });

  it("takes a partner's relay and hosts", () => {
    expect(
      parsePublicConnect("https://relay.northwind.example/", "connect.northwind.example, Ops.Northwind.Example"),
    ).toEqual({
      relay: "https://relay.northwind.example",
      hosts: ["connect.northwind.example", "ops.northwind.example"],
    });
  });

  it("refuses one without the other", () => {
    expect(() => parsePublicConnect("https://relay.northwind.example", "")).toThrow(/together/);
    expect(() => parsePublicConnect("", "connect.northwind.example")).toThrow(/together/);
  });

  it("refuses a relay that is not a plain https URL", () => {
    for (const bad of [
      "wss://relay.northwind.example",
      "http://relay.northwind.example",
      "relay.northwind.example",
      "https://user:pw@relay.northwind.example",
      "https://relay.northwind.example/?x=1",
    ]) {
      expect(() => parsePublicConnect(bad, "connect.northwind.example"), bad).toThrow(/https/);
    }
  });

  it("refuses BattleLab's relay or hosts in a partner build", () => {
    expect(() => parsePublicConnect(BATTLELAB_RELAY, "connect.northwind.example")).toThrow(/stock-edition/);
    expect(() =>
      parsePublicConnect("https://relay.northwind.example", "connect.northwind.example battlelabos.com"),
    ).toThrow(/stock-edition/);
    expect(() =>
      parsePublicConnect("https://relay.northwind.example", "x.battlelab.superstatus.io"),
    ).toThrow(/stock-edition/);
  });

  it("refuses a host that is not a host name", () => {
    for (const bad of ["localhost", "-x.example", "a_b.example", "https://connect.northwind.example"]) {
      expect(() => parsePublicConnect("https://relay.northwind.example", bad), bad).toThrow(/host name/);
    }
  });
});

describe("isPublicConnectHost under a partner build (#2551 W6)", () => {
  const partner = parsePublicConnect("https://relay.northwind.example", "connect.northwind.example");

  it("is public exactly on the partner's hosts", () => {
    expect(isPublicConnectHost("connect.northwind.example", partner)).toBe(true);
    expect(isPublicConnectHost("CONNECT.northwind.example", partner)).toBe(true);
    expect(isPublicConnectHost("evil.connect.northwind.example", partner)).toBe(false);
  });

  it("never treats BattleLab's hosts as public: the partner's replace them", () => {
    for (const host of ["battlelabos.com", "battlelab.superstatus.io", "staging.battlelab.superstatus.io"]) {
      expect(isPublicConnectHost(host, partner), host).toBe(false);
    }
  });

  it("a page whose build values did not parse has no public host", () => {
    expect(isPublicConnectHost("battlelabos.com", { relay: "", hosts: [] })).toBe(false);
  });
});
