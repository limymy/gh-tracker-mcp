import "dotenv/config";
import { createRequire } from "node:module";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { GitHubApi } from "./githubApi.js";
import { GistStore } from "./gistStore.js";
import { Tracker } from "./tracker.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version?: string };
const serverVersion = typeof pkg?.version === "string" ? pkg.version : "0.1.0";

const token = process.env.GITHUB_TOKEN;
const gistId = process.env.GIST_ID;
const gistFilename = process.env.GIST_FILENAME;

const api = new GitHubApi({ token });
const store = gistId ? new GistStore(api, { gistId, filename: gistFilename }) : null;
const tracker = new Tracker(api, store);

const server = new Server(
  { name: "gh-tracker-mcp", version: serverVersion },
  { capabilities: { tools: {} } }
);

const checkUpdatesSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    repo: {
      type: "string",
      description: "GitHub repo in 'owner/repo' form",
      pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$",
      maxLength: 203
    },
    branch: {
      type: "string",
      maxLength: 200,
      description: "Optional branch to track (default: repo default_branch)"
    }
  },
  required: ["repo"]
} as const;

const expandUpdateSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", maxLength: 203 },
    from: { type: "string", description: "Base commit sha (checkpoint)", pattern: "^[0-9a-fA-F]{7,40}$" },
    to: { type: "string", description: "Head commit sha", pattern: "^[0-9a-fA-F]{7,40}$" },
    cursor: {
      description: "Pagination cursor from previous call",
      anyOf: [{ type: "string" }, { type: "null" }]
    },
    limit: {
      description: "Max highlight items (default 20, max 20)",
      anyOf: [{ type: "number", minimum: 1, maximum: 20 }, { type: "null" }]
    }
  },
  required: ["repo", "from", "to"]
} as const;

const commitCheckpointSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", maxLength: 203 },
    branch: { type: "string", maxLength: 200, description: "Optional branch (default: repo default_branch)" },
    sha: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" },
    confirm: { type: "boolean", const: true, description: "Required confirmation for two-phase commit." },
    ref: {
      description: "Optional human-friendly ref for the checkpoint",
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          properties: {
            kind: { type: "string", enum: ["release", "tag"] },
            name: { type: "string" },
            url: { type: "string" }
          },
          required: ["kind", "name", "url"]
        }
      ]
    }
  },
  required: ["repo", "sha", "confirm"]
} as const;

const resolveStartPointSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", maxLength: 203 },
    branch: { type: "string", maxLength: 200, description: "Optional branch for start.kind='head' (default: repo default_branch)" },
    start: {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          properties: { kind: { type: "string", const: "head" } },
          required: ["kind"]
        },
        {
          type: "object",
          additionalProperties: false,
          properties: { kind: { type: "string", const: "release" }, name: { type: "string", maxLength: 200 } },
          required: ["kind", "name"]
        },
        {
          type: "object",
          additionalProperties: false,
          properties: { kind: { type: "string", const: "tag" }, name: { type: "string", maxLength: 200 } },
          required: ["kind", "name"]
        },
        {
          type: "object",
          additionalProperties: false,
          properties: { kind: { type: "string", const: "commit" }, sha: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" } },
          required: ["kind", "sha"]
        }
      ]
    }
  },
  required: ["repo", "start"]
} as const;

const resetStoreSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    confirm: { type: "boolean", const: true, description: "Required confirmation for two-phase commit." },
    backup: {
      type: "boolean",
      description: "If true, create a backup file before reset."
    }
  },
  required: ["confirm"]
} as const;

const rebuildStoreSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    mode: { type: "string", enum: ["template", "salvage"] },
    confirm: { type: "boolean", const: true },
    backup: { type: "boolean" }
  },
  required: ["mode", "confirm", "backup"]
} as const;

const updateSettingsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", maxLength: 203 },
    branch: { type: "string", maxLength: 200, description: "Optional branch (default: repo default_branch)" },
    settings_patch: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        tracking_unit: { type: "string", enum: ["commit", "release", "tag"] },
        offer_commit_summary_when_no_version: { type: "boolean" },
        prefer: { type: "array", items: { type: "string", enum: ["release", "tag", "commit"] }, minItems: 1, uniqueItems: true },
        highlights_limit: { type: "number", minimum: 1, maximum: 20, multipleOf: 1 },
        max_prs_to_fetch: { type: "number", minimum: 0, multipleOf: 1 },
        include_docs_chore: { type: "boolean" }
      }
    },
    confirm: { type: "boolean", const: true },
    backup: { type: "boolean" }
  },
  required: ["repo", "settings_patch", "confirm", "backup"]
} as const;

const shiftPointSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", maxLength: 203 },
    anchor: {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          properties: { kind: { type: "string", const: "head" } },
          required: ["kind"]
        },
        {
          type: "object",
          additionalProperties: false,
          properties: { kind: { type: "string", const: "commit" }, sha: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" } },
          required: ["kind", "sha"]
        },
        {
          type: "object",
          additionalProperties: false,
          properties: { kind: { type: "string", const: "tag" }, name: { type: "string", maxLength: 200 } },
          required: ["kind", "name"]
        },
        {
          type: "object",
          additionalProperties: false,
          properties: { kind: { type: "string", const: "release" }, name: { type: "string", maxLength: 200 } },
          required: ["kind", "name"]
        }
      ]
    },
    unit: { type: "string", enum: ["commit", "release", "tag"] },
    direction: { type: "string", enum: ["forward", "back"] },
    count: { type: "number", minimum: 0, multipleOf: 1 },
    branch: { type: "string", maxLength: 200, description: "Optional branch/ref for unit=commit (default: repo default_branch)" }
  },
  required: ["repo", "anchor", "unit", "direction", "count"]
} as const;

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "check_updates",
      description:
        "Read checkpoint from private Gist and detect updates between checkpoint(base) and a branch head. Never writes checkpoint.",
      inputSchema: checkUpdatesSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    {
      name: "expand_update",
      description:
        "Deep-dive + aggregate human-friendly highlights for a commit range. Returns grouped highlights with pagination. Never writes checkpoint.",
      inputSchema: expandUpdateSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    {
      name: "commit_checkpoint",
      description:
        "Write checkpoint back to private Gist. Call only after explicit user confirmation (two-phase commit).",
      inputSchema: commitCheckpointSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    {
      name: "resolve_start_point",
      description: "Resolve a start point (head/release/tag/commit) into a commit sha + display ref/url.",
      inputSchema: resolveStartPointSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    {
      name: "reset_store",
      description:
        "Reset the Gist checkpoint file to the empty template. Destructive: call ONLY after explicit user confirmation.",
      inputSchema: resetStoreSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    {
      name: "rebuild_store",
      description:
        "Rebuild the Gist checkpoint file to CURRENT_LAYOUT (template or best-effort salvage). Writes to Gist; call ONLY after explicit user confirmation (two-phase commit).",
      inputSchema: rebuildStoreSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    {
      name: "update_settings",
      description:
        "Update per-repo+branch settings in the private Gist (tracking_unit, highlights_limit, etc). Writes to Gist; call ONLY after explicit user confirmation (two-phase commit).",
      inputSchema: updateSettingsSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    {
      name: "shift_point",
      description:
        "Shift from an anchor (head/commit/release/tag) by N units (commit/release/tag) and return the landing commit sha. Read-only; never writes checkpoint.",
      inputSchema: shiftPointSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;
  try {
    if (name === "check_updates") {
      const result = await tracker.checkUpdates(args as any);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    if (name === "expand_update") {
      const result = await tracker.expandUpdate(args as any);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    if (name === "commit_checkpoint") {
      const result = await tracker.commitCheckpoint(args as any);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    if (name === "resolve_start_point") {
      const result = await tracker.resolveStartPoint(args as any);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    if (name === "reset_store") {
      const result = await tracker.resetStore(args as any);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    if (name === "rebuild_store") {
      const result = await tracker.rebuildStore(args as any);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    if (name === "update_settings") {
      const result = await tracker.updateSettings(args as any);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    if (name === "shift_point") {
      const result = await tracker.shiftPoint(args as any);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: msg }, null, 2) }] };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
