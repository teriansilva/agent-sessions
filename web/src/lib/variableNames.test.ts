import { describe, expect, it } from "vitest";
import { VARIABLE_NAME_MAX, VARIABLE_NAME_RE, VARIABLE_TOKEN_RE } from "./variableNames";
import { FIELD_TOKEN_RE } from "./templateMessage";
import { FIELD_NAME_RE } from "../routes/templatesLib";
import { VARIABLE_RE } from "../components/mcp/mcpModel";
import { nextFreeVariable } from "../components/mcp/duplicateModel";
import { draftFor, variablePayload } from "../components/variables/variableDraft";
import type { SharedVariable } from "../types/variables";

/** #2511: the server's `variable_names.py` twin. 1 / 32 / 33 / 64 accepted, 65 refused. */
const name = (n: number) => `v${"a".repeat(n - 1)}`;

describe("variable names up to 64 characters", () => {
  it("is 64, and every client check reads the one definition", () => {
    expect(VARIABLE_NAME_MAX).toBe(64);
    expect(FIELD_NAME_RE).toBe(VARIABLE_NAME_RE);
    expect(VARIABLE_RE).toBe(VARIABLE_NAME_RE);
    expect(FIELD_TOKEN_RE).toBe(VARIABLE_TOKEN_RE);
  });

  it.each([1, 32, 33, 64])("accepts %i characters as a name and a token", (n) => {
    expect(VARIABLE_NAME_RE.test(name(n))).toBe(true);
    expect([...`{{${name(n)}}}`.matchAll(VARIABLE_TOKEN_RE)].map((m) => m[1])).toEqual([name(n)]);
  });

  it("refuses 65 characters and a bad grammar", () => {
    expect(VARIABLE_NAME_RE.test(name(65))).toBe(false);
    expect([...`{{${name(65)}}}`.matchAll(VARIABLE_TOKEN_RE)]).toEqual([]);
    for (const bad of ["Upper", "1lead", "has-dash", "_lead", "a b"]) expect(VARIABLE_NAME_RE.test(bad)).toBe(false);
  });

  it("suggests a duplicate credential's variable within 64 characters", () => {
    const next = nextFreeVariable(name(64), []);
    expect(next).toHaveLength(64);
    expect(next.endsWith("_2")).toBe(true);
    expect(nextFreeVariable(name(40), [])).toBe(`${name(40)}_2`);
  });

  it.each(["text", "secret", "secret_file"] as const)("Save's payload keeps a 64-character %s name, and refuses 65", (kind) => {
    const draft = { ...draftFor(undefined, kind), name: name(64), value: "long-enough-secret", fileName: "key.pem" };
    expect((variablePayload(draft) as { name: string }).name).toBe(name(64));
    expect(() => variablePayload({ ...draft, name: name(65) })).toThrow("up to 64");
  });

  it("an existing 64-character variable can be edited", () => {
    const original = {
      id: "v1", name: name(64), kind: "text", definition: { value_type: "text", label: name(64) },
      value: "a", set: true, needs_reentry: false, agent_access: false, projects: [], created_at: 1, updated_at: 1,
    } as unknown as SharedVariable;
    expect(() => variablePayload({ ...draftFor(original), value: "b" }, original)).not.toThrow();
  });
});
