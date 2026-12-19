import { render } from "@testing-library/react";
import { expect, test } from "vitest";
import { rich } from "./rich";

const html = (node: React.ReactNode) => render(<p>{node}</p>).container.innerHTML;

test("each numbered tag renders as its element, around the text between", () => {
  expect(html(rich("A <0>b</0> c <1>d</1>.", [(s) => <b>{s}</b>, (s) => <code>{s}</code>]))).toBe(
    "<p>A <b>b</b> c <code>d</code>.</p>",
  );
});

test("the message is text, never HTML: an unknown or unclosed tag stays as written", () => {
  expect(html(rich("<img src=x onerror=1> <2>x</2> <0>open", [(s) => <b>{s}</b>]))).toBe(
    "<p>&lt;img src=x onerror=1&gt; &lt;2&gt;x&lt;/2&gt; &lt;0&gt;open</p>",
  );
});
