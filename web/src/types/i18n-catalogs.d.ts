/** The non-English catalogs, one loader per `<lang>/<namespace>.json` (#2614): written by
 *  `src/lib/i18n/catalogPlugin.ts`. */
declare module "virtual:i18n-catalogs" {
  const loaders: Record<string, () => Promise<import("@lingui/core").Messages>>;
  export default loaders;
}
