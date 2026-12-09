import { api } from "../../lib/api";
import { localBase } from "../../lib/librarySharing";
import { beginOperation, finishOperation } from "../gallery/operations";

/** The id a skill copy takes: `<base>-copy`, then `-copy-2`, … where `<base>` is the owner's id
 *  for a mirror (a local item is never created in the reserved shape, #2128) and the skill's own
 *  id otherwise. */
export function skillCopyId(id: string, taken: ReadonlySet<string>): string {
  const stem = `${localBase(id).slice(0, 43)}-copy`;
  let copyId = stem;
  for (let n = 2; taken.has(copyId); n += 1) copyId = `${stem}-${n}`;
  return copyId;
}

/** **Make a local copy** of a shared item (#2128 P2): an ordinary, editable copy through the
 *  existing duplicate paths, which plan around the reserved id. The mirror stays as it is and
 *  keeps following its owner. Resolves to the new item's id, or throws with the server's words. */
export async function makeLocalCopy(kind: string, id: string): Promise<string> {
  if (kind === "specialist") {
    // A new specialist from the copy's current version: its own id (never the reserved shape),
    // the same job, what it runs on here and the skills it pins.
    const s = await api.specialist(id);
    const { version: _v, created_at: _c, ...draft } = s.current;
    void _v;
    void _c;
    return (await api.createSpecialist(draft)).id;
  }
  if (kind === "template") {
    // A new template from the copy's current content (#2128 P4b): the create mints its own id,
    // never the reserved shape. Its fields keep using the shared variables, read from here.
    const list = await api.templates();
    const t = list.templates.find((x) => x.id === id);
    if (!t) throw new Error("This template can't be read right now.");
    const made = await api.createTemplate({
      name: `${t.name} (copy)`.slice(0, list.limits?.name_max ?? 120),
      description: t.description,
      tags: t.tags,
      body: t.body,
      fields: t.fields,
      images: t.images,
    });
    return made.id;
  }
  if (kind === "playbook") {
    const pb = await api.playbook(id);
    if (!pb.revision) throw new Error("This playbook can't be read right now.");
    const copy = await api.duplicatePlaybook(id, pb.revision);
    return copy.id;
  }
  const [skill, list] = await Promise.all([api.localSkill(id), api.localSkills()]);
  const copyId = skillCopyId(id, new Set(list.skills.map((s) => s.id)));
  const operation = beginOperation();
  const value = await api.saveLocalSkill(skill.id, copyId, skill.revision, null, skill.files, operation);
  finishOperation(value);
  if (value.state === "complete" && value.result) return value.result.id;
  throw new Error(value.message ?? "The copy didn’t finish; check its status in Skills.");
}
