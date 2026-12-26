/** The non-English catalogs, one loader per `<lang>/<namespace>.json` (#2614): written by
 *  `src/lib/i18n/catalogPlugin.ts`. */
declare module "virtual:i18n-catalogs" {
  const loaders: Record<string, () => Promise<import("@lingui/core").Messages>>;
  export default loaders;
}

/** English to start with (#2614 L1): importing it registers the app frame's namespaces (every
 *  namespace in the dev server and Vitest). Its default export loads any other namespace by
 *  name, the fallback for one no module brought; empty outside a build. */
declare module "virtual:i18n-english" {
  const loaders: Record<string, () => Promise<import("@lingui/core").Messages>>;
  export default loaders;
}

/** One English namespace: importing it registers it (`englishRegistry.ts`). */
declare module "virtual:i18n-en/*" {}

/** The public viewers' catalogs (#2614 L1): only the namespaces in `publicNamespaces.json`, one
 *  loader per `<lang>/<namespace>.json`, fetched without credentials. */
declare module "virtual:i18n-public-catalogs" {
  const loaders: Record<string, () => Promise<import("@lingui/core").Messages>>;
  export default loaders;
}
