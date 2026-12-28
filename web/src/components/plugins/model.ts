import { ApiError } from "../../lib/api";
import { t } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import type { PluginGeneration, PluginOperation, PluginReview } from "../../types/plugins";

export const SETUP_PATH = "/settings/agents/setup/new";
export const AGENTS_PATH = "/settings/agents";
export const setupPath = (params: Record<string, string> = {}) => `${SETUP_PATH}?${new URLSearchParams(params)}`;
/** `step=signin` on a setup link for a waiting generation: open at its sign-in step even when that
 *  generation is already verified, which would otherwise open at Enable. A failed turn's Sign in
 *  asks for this — it needs the vendor login refreshed, not the copy re-verified. */
export const SETUP_STEP = "step";
export const SETUP_STEP_SIGNIN = "signin";
export const pendingOperation = (op: PluginOperation | null | undefined) =>
  !!op && ["planned", "running", "ready", "cleanup_pending"].includes(op.state);
export const verifiedGeneration = (gen: PluginGeneration | null | undefined) =>
  !!gen?.verification && gen.verification.digest === gen.review.digest &&
  gen.required_checks.every(check => gen.verification?.results.some(r => r.check === check && r.passed));
/** `product`: the instance's name (`useBrand().name`). Read at render, in the active language. */
export function sourceLabel(review: PluginReview, product: string): string {
  const source = review.source === "signed" ? t("plugins.source.signed")
    : review.source === "bundled" ? t("plugins.source.bundled", { product }) : t("plugins.source.local");
  return review.adopted_path ? t("plugins.source.adopted", { source }) : source;
}
/** A failure in the setup screens' own words (#2614): an Error whose `said` keeps the catalog
 *  message, so the screen that shows it later renders it in the language active then. */
export function keptError(message: Said): Error {
  return Object.assign(new Error(said(t, message)), { said: message });
}
/** What a failed request says, kept (`said()` renders it): our own message as its catalog id, the
 *  server's or the browser's text as it came. */
export function pluginSaid(error: unknown): Said {
  if (!(error instanceof Error)) return keep("plugins.error.couldNotComplete");
  const kept = (error as { said?: unknown }).said;
  if (typeof kept === "object" && kept !== null && typeof (kept as { id?: unknown }).id === "string") return kept as Said;
  return error.message;
}
/** {@link pluginSaid} as text in the active language, for a caller that keeps a plain string. */
export const pluginError = (error: unknown): string => said(t, pluginSaid(error));

export const rejectedOperation = (error: unknown) => error instanceof ApiError &&
  error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
/** What a refusal names as refused (#2934), or `undefined` from a server older than this page. */
export const refusalCode = (error: unknown): string | undefined => {
  const code = error instanceof ApiError ? (error.record as { code?: unknown } | null | undefined)?.code : undefined;
  return typeof code === "string" ? code : undefined;
};
/** By its code; an older server sends none, and then its English words are matched (one release). */
export const missingOperation = (error: unknown) => {
  if (!(error instanceof ApiError) || error.status !== 409) return false;
  const code = refusalCode(error);
  return code !== undefined ? code === "operation_unknown" : error.message === "plugin operation not found";
};
/** Another plugin operation holds the store: by its code, else (an older server) its words. */
export const busyOperation = (error: unknown) => {
  const code = refusalCode(error);
  if (code !== undefined) return code === "operation_busy";
  return error instanceof Error && error.message.startsWith("another plugin operation is busy");
};
