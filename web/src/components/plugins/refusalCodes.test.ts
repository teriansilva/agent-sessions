/** The setup flow reads what a plugin refusal names by its code (#2934), whatever language its
 *  words are in; a server older than the page sends none, and then its English words decide. */
import { expect, test } from "vitest";
import { ApiError } from "../../lib/api";
import { busyOperation, missingOperation, refusalCode } from "./model";

const refused = (status: number, detail: string, code?: string) =>
  new ApiError(status, detail, code === undefined ? { detail } : { detail, code });

test("a busy store waits its turn by code, in any language", () => {
  expect(busyOperation(refused(409, "ein anderer Plugin-Vorgang läuft gerade", "operation_busy"))).toBe(true);
  expect(busyOperation(refused(409, "another plugin operation is busy", "operation_unknown"))).toBe(false);
  expect(busyOperation(refused(409, "another plugin operation is busy or unavailable"))).toBe(true);
  expect(busyOperation(new Error("another plugin operation is busy"))).toBe(true);
  expect(busyOperation(refused(409, "something else"))).toBe(false);
});

test("a missing operation is forgotten by code, in any language", () => {
  expect(missingOperation(refused(409, "Plugin-Vorgang nicht gefunden", "operation_unknown"))).toBe(true);
  expect(missingOperation(refused(409, "plugin operation not found", "operation_busy"))).toBe(false);
  expect(missingOperation(refused(409, "plugin operation not found"))).toBe(true);
  expect(missingOperation(refused(404, "plugin operation not found", "operation_unknown"))).toBe(false);
  expect(refusalCode(new Error("x"))).toBeUndefined();
});
