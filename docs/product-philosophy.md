# Product philosophy: user autonomy

> **Maximum user autonomy, minimum necessary restrictions.**

The operator's rules for every design and development decision in BattleLab. They apply to people
and agents alike, in planning, code and review.

## The rules

1. Never invent product restrictions that were not requested.
2. Do not confuse implementation convenience with product requirements.
3. Prefer configurable policies over hardcoded restrictions.
4. Prefer warnings over prohibitions where appropriate.
5. Do not introduce arbitrary limits on users, rooms, bots, messages, connections or workflows.
6. Preserve authentication, authorization, privacy, tenant isolation and necessary operational
   safeguards.
7. Every restriction must have a documented justification.
8. When uncertain about a product decision, explain the trade-off instead of silently restricting
   functionality.
9. Audit existing restrictions and remove those that have no legitimate justification.

## Applying them

**A setting the user made is the decision.** Honour it everywhere it applies: no second switch, no
repeated warning, no hidden refusal.

**What counts as a justification.** A failure that happened, or one of the safeguards in rule 6 with
the harm it prevents. "To be safe", "nobody needs more" and "it was easier to build" are not
justifications. Write it where the restriction is enforced, and in the PR that adds it; a module's
invariant file holds it when it is a contract.

**Choosing the mildest form that works**, in this order:

| Form | When |
|---|---|
| No restriction | The default. |
| A visible default the user can change | Something costs money, memory or time. |
| A warning, then the user decides | The result may surprise, but it is theirs to choose. |
| A refusal | Only for rule 6, or where the thing cannot work at all. |

**A refusal is visible.** It appears where the user is looking, with the reason and the way to allow
it. A message that is silently ignored is a bug.

**Technical bounds are not product limits.** A page size, a request's byte limit or a retry count
keeps the software working and may stay hardcoded, as long as it never cuts what the user can do or
loses their content without saying so. When a user can run into one, it is a product limit and the
rules above apply.

**In review.** A reviewer's request for a new limit needs the same justification as anyone's. So does
keeping an old one.

## What this does not loosen

The contracts in [`docs/invariants/`](invariants/) that protect secrets, data, other people's access
and single-writer sessions are rule 6. Changing what a person without an account may do, or widening
who can reach something, is still the operator's own decision: explain the trade-off and ask.
