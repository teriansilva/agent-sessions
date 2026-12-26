/** Settings → AI → HQ → Contacts (#2634 W3): what `GET /api/hq/contacts/editor` and the contact
 *  writes carry (`routes/hq_contacts.py`, `brand_store.contact_document`). */

/** A contact's media, by kind (`brand.CONTACT_MEDIA`). */
export const CONTACT_MEDIA = ["portrait", "loop"] as const;
export type ContactMedia = (typeof CONTACT_MEDIA)[number];

/** The fields the form edits and a write sends (`hq_contacts.FIELDS`). */
export type ContactFields = {
  name: string;
  role: string;
  personality: string;
  voice_group: "woman" | "man";
  voice: string;
  call_style: string;
  call_speed: number;
};

export type EditorContact = ContactFields & {
  id: string;
  media: { poster: string | null; webm: string | null; mp4: string | null };
  /** Where it comes from: the brand pack, or saved in the app. */
  source: "pack" | "state";
  /** A pack's contact with in-app changes: Remove resets it to the pack's. */
  overridden: boolean;
};

export type ContactLimits = {
  contacts_max: number;
  contact_name_max: number;
  contact_role_max: number;
  personality_max: number;
  portrait_max_bytes: number;
  loop_max_bytes: number;
  call_speed_min: number;
  call_speed_max: number;
};

export type ContactsEditor = {
  contacts: EditorContact[];
  generals: boolean;
  editable: boolean;
  managed: boolean;
  pack_id: string;
  default_personality: string;
  limits: ContactLimits;
};

/** A contact write's answer: the new roster (for every HQ face) and the editor. */
export type ContactsSaved = {
  id?: string;
  roster: unknown;
  editor: ContactsEditor;
  install_error?: string;
};
