import { describe, expect, test } from "vitest";
import { checkMessage } from "./messageSubset";

describe("the message subset", () => {
  test.each([
    "Plain text",
    "Hello {name}",
    "{count, plural, one {# file} other {# files}}",
    "{count, plural, =0 {None} one {One} other {#}}",
    "{s, select, neutral {Team} other {Squad}}",
    "{s, select, a {{count, plural, one {#} other {#}}} other {x}}",
    "It''s '{literal}'",
  ])("accepts %s", (m) => expect(checkMessage(m)).toBeNull());

  test.each([
    ["{n, plural, one {x}", /end|unexpected|close/i],
    ["{n, plural, one {x}}", /no "other"/],
    ["{s, select, a {x}}", /no "other"/],
    ["{n, plural, offset:1 other {#}}", /offset/],
    ["{n, number}", /formatter/],
    ["{d, date, short}", /formatter/],
    ["{n, selectordinal, one {#st} other {#th}}", /selectordinal/],
    ["{n, plural, other {{s, select, a {#} other {x}}}}", /nested inside a plural/],
  ])("refuses %s", (m, why) => expect(checkMessage(m)).toMatch(why));

  test("holds a plural to the language's categories", () => {
    const pl = ["one", "few", "many", "other"];
    expect(checkMessage("{n, plural, one {#} few {#} many {#} other {#}}", pl)).toBeNull();
    expect(checkMessage("{n, plural, =0 {0} one {#} few {#} many {#} other {#}}", pl)).toBeNull();
    expect(checkMessage("{n, plural, one {#} other {#}}", pl)).toMatch(/missing few\/many/);
    expect(checkMessage("{n, plural, one {#} other {#}}", ["other"])).toMatch(/has one/);
  });
});
