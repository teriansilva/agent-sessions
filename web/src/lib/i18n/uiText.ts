/** The English-literal ratchet's counting (#2614): how much copy a source file still shows that no
 *  catalog holds. Pure over source text, so the ratchet (`uiText.ratchet.test.ts`) and its own
 *  tests share it. Not imported by the app.
 *
 *  It counts what a reader meets, from the syntax tree, never from comments or identifiers:
 *
 *  - JSX text with words in it;
 *  - a string in a JSX attribute a person reads or hears (`title`, `aria-label`, `placeholder`,
 *    `alt`, `label`, …);
 *  - any other string or template text that reads as prose: it starts with a capital letter and
 *    has lower-case letters after it ("Couldn't save the file.", "Saving…"), or it is a single
 *    capitalised word in a place that renders (inside JSX, or as a `label` / `title` / `hint` /
 *    `error`-style property).
 *
 *  Never counted: the id given to `t()` / `useT()` / `<Trans id>`, imports, types, object keys,
 *  comparisons and `case` labels (`e.key === "Escape"`), and the arguments of calls that never
 *  show text (`console.*`, `querySelector`, storage, events, `fetch`), and `asIs(…)`: data a
 *  reader sees as it is in every language (`asIs.ts` names the reasons). A heuristic: a count only
 *  has to fall as copy moves into catalogs, and a new hard-coded sentence has to raise it. */
import ts from "typescript";

/** JSX attributes whose value is read or heard. */
const UI_ATTRS = new Set([
  "title",
  "aria-label",
  "aria-description",
  "aria-roledescription",
  "aria-valuetext",
  "aria-placeholder",
  "placeholder",
  "alt",
  "label",
  "heading",
  "hint",
  "description",
  "message",
  "tooltip",
  "caption",
  "emptyText",
  "confirmLabel",
  "cancelLabel",
]);

/** Object properties whose value is copy. */
const UI_KEYS =
  /^(?:label|title|hint|desc|description|placeholder|text|message|error|heading|caption|tooltip|summary|empty|help|body|blurb|subtitle|note|detail|reason|lead|tagline|cta|button|action|confirm|cancel|ariaLabel)$/i;

/** Calls whose string arguments never reach the screen. */
const SILENT_CALLS =
  /^(?:t|useT|asIs|i18n\._|console\.\w+|document\.\w+|\w+\.querySelector(?:All)?|\w+\.closest|\w+\.matches|\w+\.getAttribute|\w+\.setAttribute|\w+\.removeAttribute|\w+\.hasAttribute|\w+\.addEventListener|\w+\.removeEventListener|\w+\.dispatchEvent|localStorage\.\w+|sessionStorage\.\w+|\w+\.getItem|\w+\.setItem|\w+\.removeItem|fetch|\w+\.get|\w+\.has|\w+\.delete|\w+\.startsWith|\w+\.endsWith|\w+\.includes|\w+\.indexOf|\w+\.split|\w+\.replace|\w+\.replaceAll|\w+\.join|\w+\.padStart|\w+\.padEnd|new RegExp|RegExp|\w+\.postMessage|\w+\.send|\w+\.mark|\w+\.measure|import)$/;

const WORDS = /[A-Za-z]{2,}/;

/** Starts with a capital and has a lower-case letter after it, and isn't an HTTP header name or
 *  a PascalCase identifier. */
function readsAsProse(s: string): boolean {
  const t = s.trim();
  if (!/^[A-Z]/.test(t) || !/[a-z]/.test(t)) return false;
  if (/^[A-Z][a-z]+(?:-[A-Z][a-z]+)+$/.test(t)) return false; // Content-Type, X-Requested-With
  return true;
}

const singleWord = (s: string) => /^[A-Z][A-Za-z0-9]*$/.test(s.trim());

function calleeName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const left = ts.isIdentifier(expr.expression) ? expr.expression.text : ts.isPropertyAccessExpression(expr.expression) ? expr.expression.name.text : "x";
    return `${left}.${expr.name.text}`;
  }
  return "";
}

/** Where a string sits decides whether it renders. `null`: it never does. */
function context(node: ts.Node): "attr" | "jsx" | "ui-key" | "other" | null {
  let child: ts.Node = node;
  for (let p = node.parent; p; child = p, p = p.parent) {
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isImportTypeNode(p) || ts.isExternalModuleReference(p)) return null;
    if (ts.isLiteralTypeNode(p) || ts.isTypeNode(p)) return null;
    if (ts.isCaseClause(p) && p.expression === child) return null;
    if (ts.isElementAccessExpression(p) && p.argumentExpression === child) return null;
    if (ts.isPropertyAssignment(p) && p.name === child) return null;
    if (ts.isBinaryExpression(p) && /^(?:===|!==|==|!=|in|instanceof)$/.test(p.operatorToken.getText())) return null;
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
      const name = (ts.isNewExpression(p) ? "new " : "") + calleeName(p.expression);
      if (SILENT_CALLS.test(name) || SILENT_CALLS.test(calleeName(p.expression))) return null;
      continue;
    }
    if (ts.isJsxAttribute(p)) {
      const name = p.name.getText();
      if (name === "id" && ts.isJsxOpeningLikeElement(p.parent.parent) && p.parent.parent.tagName.getText() === "Trans") return null;
      return UI_ATTRS.has(name) ? "attr" : null;
    }
    // `className={…}`: the attribute decides, not the braces.
    if (ts.isJsxExpression(p) && ts.isJsxAttribute(p.parent)) continue;
    if (ts.isJsxExpression(p) || ts.isJsxElement(p) || ts.isJsxFragment(p)) return "jsx";
    if (ts.isPropertyAssignment(p) && p.initializer === child) {
      const key = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : "";
      if (UI_KEYS.test(key)) return "ui-key";
    }
    if (ts.isFunctionLike(p) || ts.isSourceFile(p) || ts.isClassLike(p)) return "other";
  }
  return "other";
}

/** One count per displayed literal (`file` decides TSX parsing). `samples` gets each counted text. */
export function countUiText(fileName: string, source: string, samples?: string[]): number {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  let n = 0;
  const hit = (text: string) => {
    n++;
    samples?.push(text.trim());
  };
  const walk = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      if (WORDS.test(node.text)) hit(node.text);
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const text = ts.isTemplateExpression(node)
        ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" ")
        : node.text;
      if (WORDS.test(text)) {
        const where = context(node);
        if (where === "attr") hit(text);
        else if (where && (readsAsProse(text) && !singleWord(text) ? true : where !== "other" && singleWord(text))) hit(text);
      }
      if (ts.isTemplateExpression(node)) node.templateSpans.forEach((s) => walk(s.expression));
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return n;
}

/** The ratchet's area of a source file: `components/<x>`, `routes/<Page>` (one per screen, so
 *  each extraction PR shows its pages going to zero), else the first folder. */
export function uiTextArea(relPath: string): string {
  const parts = relPath.split("/");
  if (parts[0] === "components" && parts.length > 2) return `components/${parts[1]}`;
  if (parts[0] === "routes" && parts.length > 1) return `routes/${parts[1].replace(/\.tsx?$/, "")}`;
  return parts.length > 1 ? parts[0] : "(root)";
}
