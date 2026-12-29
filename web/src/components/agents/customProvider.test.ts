import { expect, test } from "vitest";
import { limitProblem, originOf, providerId } from "./customProvider";

test("the id preview matches the server's rule (tests/test_agent_custom_providers.py)", () => {
  expect(providerId("Acme Gateway")).toBe("acme-gateway");
  expect(providerId("Über Größe 2")).toBe("uber-grosse-2");
  expect(providerId("模型")).toBe("");
  expect(providerId(`${"a".repeat(62)} b`)).toBe("a".repeat(62));
});

test("an origin is scheme, host and port", () => {
  expect(originOf(" https://a.example/v1 ")).toBe(originOf("https://A.example:443/v2"));
  expect(originOf("https://a.example/v1")).not.toBe(originOf("http://a.example/v1"));
  expect(originOf("ftp://a")).toBe("");
  expect(originOf("a.example")).toBe("");
});

test("limits: both or neither, whole, output below context", () => {
  const m = (context: string, output: string) => limitProblem({ id: "a", context, output });
  expect(m("", "")).toBeNull();
  expect(m("100", "10")).toBeNull();
  expect(m("100", "")).toBe("both");
  expect(m("1e3", "10")).toBe("number");
  expect(m("10000001", "10")).toBe("number");
  expect(m("10", "10")).toBe("order");
});
