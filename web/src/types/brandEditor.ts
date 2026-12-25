/** Settings → Brand (#2551 W2): what `GET /api/brand` and its siblings carry (`brand_store`). */

/** The files a brand holds, by role (`brand_store.ROLE_FILES`). */
export const BRAND_ROLES = ["lockup_dark", "lockup_light", "mark", "og"] as const;
export type BrandRole = (typeof BRAND_ROLES)[number];

/** A complete state document (`brand_store.document`): what the form edits and Save sends. */
export type BrandDocument = {
  id: string;
  name: string;
  short_name: string;
  tagline: string;
  links: { site: string; docs: string; support: string; source_url: string };
  endpoints?: Record<string, string>;
  wording: { style: "battlelab" | "neutral" };
  hq: { generals: boolean; default_contact: string };
  colors?: { dark?: Record<string, string>; light?: Record<string, string> };
};

export type BrandLimits = {
  name_max: number;
  tagline_max: number;
  svg_max_bytes: number;
  raster_max_bytes: number;
  brand_max_bytes: number;
  import_max_bytes: number;
  import_max_entries: number;
};

export type BrandEditor = {
  document: BrandDocument;
  files: Record<
    BrandRole,
    { present: boolean; source: "state" | "pack" | null; type: string | null; bytes: number; beneath: boolean }
  >;
  editable: boolean;
  managed: boolean;
  pack_id: string;
  layers: string[];
  problem: string;
  limits: BrandLimits;
};

/** A refusal on one field (`{field, message}`), as Save and the preview give it. */
export type BrandProblem = { field: string; message: string; reasons?: string[] };

export type BrandPreview = {
  problem: BrandProblem | null;
  themes: Record<
    "dark" | "light",
    { family: Record<string, string>; vars: Record<string, string>; on_accent_contrast: number } | null
  >;
  /** The icon an unsaved name without a mark gets (its initial on the plate), as a data URL. */
  generated_icon: string;
};

export type BrandSaved = { brand: unknown; editor: BrandEditor; install_error?: string };

/** Settings → About → Services (#2551 W6, `GET /api/brand/services`). */
export type BrandServiceState = "battlelab" | "brand" | "install" | "off";
export type BrandService = {
  key: "relay" | "plugin_feed" | "freshness" | "updates_repo" | "manual" | "gallery" | "analytics";
  name: string;
  state: BrandServiceState;
  url: string | null;
  trust: { file: string; fingerprint: string }[];
  /** The in-app manual's row only: its page count, and why a pack's manual is refused. */
  pages?: number | null;
  problem?: "not_a_folder" | "too_many_pages" | "too_large" | "too_many_files" | null;
};
export type BrandServices = { edition: string; services: BrandService[]; trust_note: boolean };

/** Settings → About → Edition (#2858): `GET /api/brand/edition`. */
export type Edition = "battlelab" | "whitelabel";
export type BrandEdition = {
  edition: Edition;
  /** `environment`: AGENT_SESSIONS_EDITION decides; `setting`: this switch; `default`: nothing set. */
  source: "environment" | "setting" | "default";
  /** Why the switch is read-only here, or null. */
  locked: "environment" | "pack" | null;
  /** The running white-label brand differs from stock: switching to BattleLab changes the deck. */
  customised: boolean;
  renamed: boolean;
};
export type BrandEditionSaved = {
  edition: BrandEdition;
  /** The brand now running (`Brand.public()`): its name for the confirmation line. */
  brand?: { name: string; edition: Edition; problem?: string };
  install_error?: string;
};
