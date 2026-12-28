/** A record that could not be written is named by the server's closed class (#2942), whatever
 *  language the refusal reads in; an older server sends none, and then its English words. */
import { expect, test } from "vitest";
import { unwritableCause } from "./outbox";

test("by the class beside the refusal", () => {
  const de = "BattleLab konnte den Datensatz dieser Sitzung nicht schreiben (Festplatte voll); es wurde nichts gesendet";
  expect(unwritableCause(de, "disk_full").label).toBe(unwritableCause("(disk full)").label);
  expect(unwritableCause(de, "io_error").label).toBe(unwritableCause("(I/O error)").label);
  expect(unwritableCause("(disk full)", "write_failed").label).toBe(unwritableCause("x").label);
});

test("an older server's English, and our own words never", () => {
  const disk = unwritableCause("BattleLab couldn't write this session's record (disk full); nothing was sent");
  expect(disk.label).not.toBe(unwritableCause("BattleLab couldn't write this session's record (write failed)").label);
  expect(unwritableCause({ id: "x.y" }).label).toBe(unwritableCause("anything").label);
});
