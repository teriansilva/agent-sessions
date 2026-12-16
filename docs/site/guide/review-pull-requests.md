# Review every pull request

You can have an agent review every pull request on a repository. It reads the change, runs the
tests that cover it, and gives its verdict, the way a human reviewer would. In BattleLab this is no
special feature. It is a [webhook](/guide/webhooks), an [automation](/guide/automations) that
starts a session, and a [specialist](/guide/specialists) that knows how to review. So it works
with Forgejo, Gitea, GitHub, or anything else that can send a webhook.

## What you set up

| Piece | What it is | Where |
|---|---|---|
| A reviewer specialist | the reviewing agent: its skills (how to review), its agent, model and effort | Library → Specialists |
| A prompt template | the first message: "Review {{repo}}#{{pr_number}} at {{head_sha}}" | Library → Templates |
| A webhook | the address your forge sends pull request events to | Workflows → Automations → Webhooks |
| An automation | ties them together: which events, which values, which specialist | Automations |

## 1. The reviewer specialist

Make a specialist on an **API agent**. Give it a skill that says how you want reviews done: what
to check, how to treat the pull request's own text (as untrusted input), when to approve, and
where the verdict goes (posted on the pull request, or only kept in its session while you try it
out). If it should post reviews, give its project a forge token as a
[secret](/guide/secrets). The session reads it from there; the token never appears in a message.

## 2. The template

Make a template whose fields the delivery will fill, for example:

```text
Review pull request {{repo}}#{{pr_number}} at head {{head_sha}}.
```

Fields filled from a delivery must be plain: a number, a short text (up to 200 characters, no line
breaks) or yes/no. The pull request's title and body are never passed. The reviewer reads the
pull request itself.

## 3. The webhook

Create a webhook and add its address and secret to the repository's webhook settings, with the
pull request events. Send one test delivery, so the wizard can offer its fields.

## 4. The automation

**Automations → New**, then:

1. **When:** a webhook delivery, from the webhook above.
2. **Events:**
   - pick the preset **PR opened or pushed (drafts skipped)**;
   - add **repository.full_name is** your repository, so a webhook shared with other repositories
     doesn't start a review here;
   - add **pull_request.user.login is not** your reviewer's account, so its own pull requests start
     nothing;
   - under **Run once per**, press **Once per pull request revision**, or choose
     `repository.full_name`, `pull_request.number` and `pull_request.head.sha` to review pushes only.
     Each revision is then reviewed once, even if your CI re-sends the same event with a slightly
     different body.
3. **What:** **Start a session**:
   - pick the reviewer's agent and a folder to work in;
   - under **Run as a specialist**, pick your reviewer;
   - for the first message, pick the template and map its fields: `repo` ←
     `repository.full_name`, `pr_number` ← `pull_request.number`, `head_sha` ←
     `pull_request.head.sha`.
4. **Limits:** keep the daily cap. It bounds how many reviews a busy day can start. "One at a
   time" (the default) skips a delivery while a review is still starting; a skipped delivery
   claims nothing, so the next one for that revision still runs.
5. **Review:** read the approval lines and approve. They name the specialist and its version,
   and the values that make a run unique.

## What happens on a push

1. The forge (or your CI, once its checks pass) sends the pull request event to the webhook.
2. The automation checks the conditions. Drafts, other repositories and the reviewer's own pushes
   start nothing.
3. If a review already ran for this revision, nothing starts. Otherwise one session starts as your
   reviewer, with the template's message filled in.
4. The reviewer reads the pull request, checks it is still open at that revision, reviews it, and
   gives its verdict.
5. The author pushes a fix. That is a new revision, so the next delivery starts the next review.

Fix rounds are the author's job, as with a human reviewer. The automation reviews each revision
once.

## Good to know

- **Editing the specialist pauses the automation** until you approve again: a new version may
  review differently, so you see it before it runs. That holds right up to the launch: a review
  already starting when you edit it doesn't start.
- **A review that can't start waits and is tried again** until it starts: for a free slot, for a
  busy store, after a failed start, after a restart. If that takes long you get one notification
  that names the pull request. Only a newer revision, a closed pull request, or turning the
  automation off ends it.
- **Run again if no verdict comes** (step 2, *Pull request reviews* or *Issue reviews*): name the account the reviewer
  posts with, and send your forge's review events to the same webhook. If a review session ends and
  no approval or rejection from that account arrives for that revision, it runs again, up to two more
  times. (For issues, the account's comment is its verdict.) The message then ends with a line asking
  the session to put its run's id in the verdict, so each verdict is matched to one session. BattleLab doesn't read your forge for this. When it can't be sure (it was restarted or not
  reachable meanwhile, the session is still open, you took the session over, or the webhook has never
  delivered a verdict), it notifies you instead of running a second review.
- **Events during a pause are kept**, and while the automation waits for your approval. When it runs
  again, the newest revision of each pull request is reviewed. Turning the automation off drops them.
- **What is a revision:** with the "Once per pull request revision" button, a push, a new base
  branch and an edited title or description each start one review. For issues, choose
  `repository.full_name`, `issue.number`, `issue.title` and `issue.body`.
- **A push that one of your conditions refused** is in the history as *ignored*, with that condition.
  To leave out the reviewer's own pull requests, use `pull_request.user.login`, not `sender.login`:
  the sender of a push event is whoever the forge says caused it.
- **Skipped deliveries can run later.** If the automation was busy (one at a time) or at its daily
  cap, it runs as soon as there is room (for the cap: the next day).
- **A delivery missing one of the "once per" values is refused** and shows in the run history.
- **Unattended reviews:** under *Model, permissions and closing*, tick:
  - **Permission bypass**, so the reviewer doesn't stop at its first tool call;
  - **Close the session when it's done**, so each finished review is archived. This frees the
    specialist for the next review and keeps your session list clean.

  Both are part of what you approve.

## With a playbook instead of one session

The steps above start one reviewing session per pull request. If your review is a
[playbook](/guide/playbooks) procedure with several steps (review, fix, review again), use the
automation action **Run a playbook** instead. Each pull request then gets one
[mission](/guide/missions) with the team and the plan you approved.

1. **Deploy the playbook** in the project and make sure your [specialist](/guide/specialists)
   pool has someone for each agent step.
2. **Make the automation.** *When*: your webhook. *Which events*: the events that should start
   a review, such as a pull request being opened or pushed to. *What*: **Run a playbook**, the
   project and the procedure. The wizard shows the team and what each run's plan covers.
3. **Say what a run is about.** Choose **One pull request**, write the repository's web address
   (for example `https://forge.example/owner/name`), and keep the suggested fields for the
   repository address, the number and the revision. If the procedure has a branch input, let the
   pull request pick it.
4. **Add the events that only wake a run**, for example a submitted review: a condition on
   `review.state` *is present*. They never start a review; they make a mission that is already
   going look again sooner.
5. **Enable it.** The consent shows the whole plan. Each pull request's mission then waits for
   your approval on its card in Missions, unless unattended runs are released on your BattleLab
   and you chose them.

One pull request has one mission going at a time. A push while it runs wakes it and starts no
second one; *Runs per item, ever* caps how many missions one pull request can have in total. See
[Run a playbook](/guide/automations#run-a-playbook) for every option.
