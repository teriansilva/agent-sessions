/** The mocked playbook editor and its steps, shared by the editor and builder specs. */
import { expect, type Page } from "@playwright/test";
import { commonMocks } from "./mission-directions";
import { mockFlowParts } from "./flowParts";
import { readFileSync } from "node:fs";
const roster = JSON.parse(
  readFileSync(
    new URL("../src/test/roster.fixture.json", import.meta.url),
    "utf8",
  ),
);
import type {
  AuthoringSchema,
  Files,
  Flow,
  Manifest,
} from "../src/components/playbooks/playbookDraft";

export const REV = "a".repeat(64),
  NEXT = "b".repeat(64);
const schema: AuthoringSchema = {
  agents: ["claude", "codex"],
  actors: ["agent", "external", "none", "operator"],
  memory: ["none", "read", "read-write"],
  distinct: ["session", "engine", "model"],
  distinct_role: ["engine", "model", "specialist"],
  grades: ["fast", "strong", "frontier"],
  value_types: ["text", "number", "yes_no", "choice", "link", "artifact", "branch", "commit"],
  skills: [
    { id: "forgejo-pr-flow", label: "Forgejo PR flow" },
    { id: "code-review", label: "Code review" },
  ],
  variable_types: ["text", "url", "enum", "bool", "int", "path"],
  probes: {
    supervisor_judged: { outputs: [], args: {} },
    none: { outputs: [], args: {} },
    forge_pr: {
      outputs: ["pr_number", "head_branch", "head_sha"],
      args: {
        repo: {
          required: false,
          type: "text",
          literal: false,
          variable_types: ["text", "enum"],
          slots: [],
        },
      },
    },
    forge_review: {
      outputs: [],
      args: {
        branch: {
          required: false,
          type: "text",
          literal: false,
          variable_types: ["text", "enum"],
          slots: ["head_branch", "branch"],
        },
      },
    },
  },
  limits: {
    flows: 20,
    steps: 30,
    items: 12,
    variables: 32,
    distinct: 8,
    rework_min: 1,
    rework_max: 10,
  },
};
export async function setup(
  page: Page,
  options: {
    stale?: boolean;
    invalid?: boolean;
    invalidField?: string;
    readonly?: boolean;
    collision?: boolean;
    flow?: Flow;
    format?: number;
    legacyAfterRevert?: Flow;
    revertible?: boolean;
    revertRecoveryDurable?: boolean;
  } = {},
) {
  await commonMocks(page);
  const flows = await mockFlowParts(page);
  await page.route("**/api/engines", (r) =>
    r.fulfill({ json: { engines: roster.engines } }),
  );
  let revertible = options.revertible ?? false;
  let manifest: Manifest = {
    format: options.format ?? 2,
    identity: {
      id: "team-flow",
      name: "Team flow",
      publisher: "Team",
      version: "1.0.0",
      domain: "development",
    },
    flows: { default: "main" },
  };
  let flow: Flow = options.flow ?? {
    format: 2,
    title: "Main flow",
    steps: [
      {
        id: "build",
        title: "Build",
        actor: {
          kind: "agent",
          engine: "missing-agent",
          model: "missing-model",
        },
        checklist: [
          { key: "built", title: "Built", probe: "supervisor_judged" },
        ],
      },
    ],
  };
  let documents: Record<string, unknown> = {
    "playbook.toml": manifest,
    "flows/main.toml": flow,
  };
  let files: Files = {
    "playbook.toml": "# original manifest",
    "flows/main.toml": "# original flow",
    "README.md": "Original README",
    "template/asset.bin": { base64: "AP+A/w==" },
  };
  let revision = REV;
  const calls: { method: string; body: { files: Files; revision?: string } }[] =
    [];
  const detail = () => ({
    id: manifest.identity.id,
    name: manifest.identity.name,
    source: options.readonly ? "bundled" : "local",
    editable: !options.readonly,
    ok: true,
    revision,
    recovery_total: 0,
    revertible,
    files,
    documents,
    readme: files["README.md"] ?? "",
    flows: [{ id: "main", ...flow }],
    requires: { binaries: [] },
  });
  await page.route("**/api/playbooks**", (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path.endsWith("/authoring/schema"))
      return route.fulfill({ json: schema });
    if (req.method() === "GET" && path.endsWith("/projects"))
      return route.fulfill({
        json: { playbook_id: manifest.identity.id, revision, projects: [] },
      });
    if (req.method() === "GET")
      return route.fulfill({
        json:
          path === "/api/playbooks"
            ? { playbooks: [detail()], default: null, recovery_total: 0 }
            : detail(),
      });
    const body = req.postDataJSON();
    calls.push({ method: req.method(), body });
    if (path.endsWith("/revert-format")) {
      // #1654: the retained format ≤4 copy comes back; the mock returns the legacy fixture.
      manifest = { ...manifest, format: 2 };
      revertible = false;
      flow = options.legacyAfterRevert ?? flow;
      documents = { ...documents, "playbook.toml": manifest, "flows/main.toml": flow };
      revision = NEXT;
      return route.fulfill({
        json: {
          ...detail(),
          reverted_from: "team-flow-20261024T000000-abcd1234",
          ...(options.revertRecoveryDurable === false
            ? { recovery_durable: false, recovery_reason: "flush failed" }
            : {}),
        },
      });
    }
    if (
      options.collision &&
      path === "/api/playbooks" &&
      req.method() === "POST"
    ) {
      options.collision = false;
      return route.fulfill({
        status: 409,
        json: { detail: "A playbook with that ID already exists" },
      });
    }
    if (options.invalid) {
      options.invalid = false;
      return route.fulfill({
        status: 422,
        json: {
          detail: `flows/main.toml: ${options.invalidField ?? "steps[0].title"} is invalid`,
          field: options.invalidField ?? "steps[0].title",
        },
      });
    }
    if (options.stale) {
      options.stale = false;
      revision = NEXT;
      manifest = {
        ...manifest,
        identity: { ...manifest.identity, name: "Changed elsewhere" },
      };
      documents = { ...documents, "playbook.toml": manifest };
      files = {
        ...files,
        "playbook.toml": "# New operator comment\nformat = 2\n",
        "template/asset.bin": { base64: "AP+A/g==" },
      };
      return route.fulfill({
        status: 409,
        json: { detail: "The playbook changed since you loaded it", revision },
      });
    }
    files = body.files;
    for (const [path, raw] of Object.entries(files))
      if (typeof raw === "object" && "toml" in raw) documents[path] = raw.toml;
    manifest = documents["playbook.toml"] as Manifest;
    flow = documents["flows/main.toml"] as Flow;
    if (path.endsWith("/authoring/copy")) {
      manifest = {
        ...manifest,
        identity: { ...manifest.identity, id: "draft-copy" },
      };
      documents["playbook.toml"] = manifest;
    }
    revision = NEXT;
    return route.fulfill({
      status: req.method() === "POST" ? 201 : 200,
      json: detail(),
    });
  });
  return { calls, flows };
}

/** The playbook's own fields have the side column to themselves (#3013). */
export async function openDetails(page: Page) {
  await page.getByRole("button", { name: "Playbook details", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Playbook details", exact: true }),
  ).toBeVisible();
}

/** Beside the canvas the parts are always there; without room for them "Add step" opens them. */
export async function addPart(page: Page, name: string) {
  const open = page.getByRole("button", { name: "Add step", exact: true });
  if (await open.isVisible()) await open.click();
  await page
    .getByRole("button", { name: `Add ${name}`, exact: true })
    .locator("visible=true")
    .first()
    .click();
}

export async function selectStep(page: Page, title: string) {
  const back = page.getByRole("button", { name: "Back to flowchart" });
  if (await back.isVisible()) await back.click();
  const node = page.getByLabel(`Step: ${title}`, { exact: true });
  await expect(node).toBeVisible();
  await node.focus();
  await node.press("Enter");
  await expect(
    page.getByRole("region", { name: "Step properties", exact: true }),
  ).toBeVisible();
}

export const twoSteps: Flow = {
  format: 2,
  title: "Review loop",
  steps: [
    {
      id: "build",
      title: "Implement",
      actor: { kind: "agent", engine: "missing-agent", model: "missing-model" },
      checklist: [{ key: "built", title: "Built", probe: "supervisor_judged" }],
    },
    {
      id: "review",
      title: "Independent review",
      actor: { kind: "external", label: "Reviewer" },
      checklist: [
        { key: "approved", title: "Approved", probe: "supervisor_judged" },
      ],
    },
  ],
};

export async function connect(page: Page, source: string, target: string) {
  const start = page.locator(
    `.react-flow__node[data-id="${source}"] .react-flow__handle[data-handleid="next"]`,
  );
  const end = page.locator(
    `.react-flow__node[data-id="${target}"] .react-flow__handle[data-handleid="after"]`,
  );
  await start.scrollIntoViewIfNeeded();
  const a = await start.boundingBox(),
    b = await end.boundingBox();
  expect(a).toBeTruthy();
  expect(b).toBeTruthy();
  await page.mouse.move(a!.x + a!.width / 2, a!.y + a!.height / 2);
  await page.mouse.down();
  await page.mouse.move(b!.x + b!.width / 2, b!.y + b!.height / 2, {
    steps: 12,
  });
  await page.mouse.up();
}
