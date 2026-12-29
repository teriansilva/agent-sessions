import { render } from "@testing-library/react";
import { expect, test } from "vitest";
import { protect, rich } from "./rich";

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

test("a protected value that looks like a tag stays text, in the text and inside a tag", () => {
  const message = (branch: string, repo: string) => `Throw away 1 change in <0>${repo}</0> on ${branch}.`;
  const v = protect({ branch: "<0>main</0>", repo: "a<1>b</1>", n: 3 });
  expect(v.n).toBe(3);
  expect(html(rich(message(v.branch, v.repo), [(s) => <b>{s}</b>]))).toBe(
    "<p>Throw away 1 change in <b>a&lt;1&gt;b&lt;/1&gt;</b> on &lt;0&gt;main&lt;/0&gt;.</p>",
  );
  // Unprotected, the value's tag would have been taken for the message's.
  expect(html(rich(message("<0>main</0>", "x"), [(s) => <b>{s}</b>]))).toBe("<p>Throw away 1 change in <b>x</b> on <b>main</b>.</p>");
});
