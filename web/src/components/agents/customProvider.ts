/** The custom provider form's rules (#2865). The server applies its own; these only guide the form. */

export interface DraftModel {
  id: string;
  context: string;
  output: string;
}

const MAX_LIMIT = 10_000_000;

/** `scheme://host:port` of an http(s) address, or "" when it isn't one. */
export function originOf(url: string): string {
  try {
    const u = new URL(url.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "";
  } catch {
    return "";
  }
}

/** The id the server will derive from the name (`agent_provider_config.custom_id`), or "". */
export function providerId(name: string): string {
  return name
    .toLowerCase()
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
}

/** What is wrong with a model's two limits: both or neither, whole numbers, output below context. */
export function limitProblem(m: DraftModel): "both" | "number" | "order" | null {
  if (!m.context && !m.output) return null;
  if (!m.context || !m.output) return "both";
  if (![m.context, m.output].every((v) => /^\d{1,8}$/.test(v) && Number(v) >= 1 && Number(v) <= MAX_LIMIT))
    return "number";
  return Number(m.output) < Number(m.context) ? null : "order";
}
