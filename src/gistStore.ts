import { GitHubApi } from "./githubApi.js";
import type { BranchRecord, CheckpointFile, RepoRecord, RepoSettings } from "./types.js";
import type { StoreIssueKind } from "./types.js";

export const DEFAULT_GIST_FILENAME = "checkpoint.json";

export const DEFAULT_SETTINGS: RepoSettings = {
  prefer: ["release", "tag", "commit"],
  highlights_limit: 20,
  max_prs_to_fetch: 50,
  include_docs_chore: false,
  tracking_unit: "release",
  offer_commit_summary_when_no_version: true
};

export const EMPTY_TEMPLATE = JSON.stringify({ schema: 1, version: 1, repos: {} }, null, 2);

export type GistStoreOptions = {
  gistId: string;
  filename?: string;
};

export type LoadRawResult = {
  filename: string;
  content: string | null;
};

export type ValidateCheckpointContentResult =
  | { ok: true; file: CheckpointFile }
  | { ok: false; kind: StoreIssueKind; message: string; raw_preview?: string };

export class GistStore {
  private readonly api: GitHubApi;
  private readonly gistId: string;
  private readonly filename: string;

  constructor(api: GitHubApi, options: GistStoreOptions) {
    this.api = api;
    this.gistId = options.gistId;
    this.filename = options.filename ?? DEFAULT_GIST_FILENAME;
  }

  getFilename(): string {
    return this.filename;
  }

  async loadRaw(): Promise<LoadRawResult> {
    const gist = await this.api.getGist(this.gistId);
    const file = gist.files[this.filename];
    const content = typeof file?.content === "string" ? file.content : null;
    return { filename: this.filename, content };
  }

  async load(): Promise<CheckpointFile> {
    const gist = await this.api.getGist(this.gistId);
    const file = gist.files[this.filename];
    if (!file?.content) return { schema: 1, version: 1, repos: {} };

    let parsed: unknown;
    try {
      parsed = JSON.parse(file.content);
    } catch (err) {
      throw new Error(
        `Invalid JSON in Gist file '${this.filename}'. Please fix it manually. (${String((err as Error).message ?? err)})`
      );
    }

    if (!parsed || typeof parsed !== "object") return { schema: 1, version: 1, repos: {} };
    const obj = parsed as Partial<CheckpointFile>;
    if (obj.schema !== 1 || obj.version !== 1) return { schema: 1, version: 1, repos: {} };
    if (!obj.repos || typeof obj.repos !== "object") return { schema: 1, version: 1, repos: {} };
    return { schema: 1, version: 1, repos: obj.repos as CheckpointFile["repos"] };
  }

  async save(data: CheckpointFile): Promise<void> {
    const content = JSON.stringify(data, null, 2);
    await this.api.updateGistFile(this.gistId, this.filename, content);
  }

  async saveFile(filename: string, content: string): Promise<void> {
    await this.api.updateGistFile(this.gistId, filename, content);
  }

  static validateCheckpointContent(filename: string, content: string | null | undefined): ValidateCheckpointContentResult {
    const preview = typeof content === "string" ? content.slice(0, 200) : undefined;
    const trimmed = (content ?? "").trim();

    if (!trimmed) {
      return {
        ok: false,
        kind: "missing_file",
        message: `Gist file '${filename}' is missing or empty. Please rebuild it to the current template (use the rebuild_store tool).`
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        ok: false,
        kind: "invalid_json",
        message: `Gist file '${filename}' is not valid JSON. Please rebuild it to the current template (use the rebuild_store tool). (${String(
          (err as Error).message ?? err
        )})`,
        raw_preview: preview
      };
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        kind: "invalid_schema",
        message: `Gist file '${filename}' must be a JSON object with { schema: 1, version: 1, repos: {...} }. Please rebuild it (use the rebuild_store tool).`,
        raw_preview: preview
      };
    }

    const obj = parsed as Record<string, unknown>;
    if (obj.schema !== 1 || obj.version !== 1) {
      return {
        ok: false,
        kind: "invalid_schema",
        message: `Gist file '${filename}' has an unsupported schema/version. Expected { schema: 1, version: 1, repos: {...} }. Please rebuild it (use the rebuild_store tool).`,
        raw_preview: preview
      };
    }

    const allowedTopKeys = new Set(["schema", "version", "repos"]);
    for (const k of Object.keys(obj)) {
      if (!allowedTopKeys.has(k)) {
        return {
          ok: false,
          kind: "unsupported_layout",
          message: `Gist file '${filename}' has unsupported top-level field '${k}'. Expected CURRENT_LAYOUT { schema: 1, version: 1, repos: {...} }. Please rebuild it (use the rebuild_store tool).`,
          raw_preview: preview
        };
      }
    }

    const repos = obj.repos;
    if (!repos || typeof repos !== "object" || Array.isArray(repos)) {
      return {
        ok: false,
        kind: "unsupported_layout",
        message: `Gist file '${filename}' is missing a valid 'repos' object. Expected CURRENT_LAYOUT { schema: 1, version: 1, repos: {...} }. Please rebuild it (use the rebuild_store tool).`,
        raw_preview: preview
      };
    }

    // Deep layout validation (CURRENT_LAYOUT)
    for (const [repoFull, repoValue] of Object.entries(repos as Record<string, unknown>)) {
      if (!repoValue || typeof repoValue !== "object" || Array.isArray(repoValue)) {
        return {
          ok: false,
          kind: "unsupported_layout",
          message: `Gist file '${filename}' has an invalid repo record for '${repoFull}'. Expected { branches: {...} }. Please rebuild it (use the rebuild_store tool).`,
          raw_preview: preview
        };
      }
      const repoObj = repoValue as Record<string, unknown>;

      const allowedRepoKeys = new Set(["branches"]);
      for (const k of Object.keys(repoObj)) {
        if (!allowedRepoKeys.has(k)) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has unsupported repo field '${k}' under '${repoFull}'. Expected { branches: {...} }. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
      }

      const branches = repoObj.branches;
      if (!branches || typeof branches !== "object" || Array.isArray(branches)) {
        return {
          ok: false,
          kind: "unsupported_layout",
          message: `Gist file '${filename}' is missing a valid 'branches' object under '${repoFull}'. Please rebuild it (use the rebuild_store tool).`,
          raw_preview: preview
        };
      }

      for (const [branchName, branchValue] of Object.entries(branches as Record<string, unknown>)) {
        if (!branchValue || typeof branchValue !== "object" || Array.isArray(branchValue)) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has an invalid branch record '${repoFull}#${branchName}'. Expected { checkpoint: {...}, settings: {...} }. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        const branchObj = branchValue as Record<string, unknown>;

        const allowedBranchKeys = new Set(["checkpoint", "settings"]);
        for (const k of Object.keys(branchObj)) {
          if (!allowedBranchKeys.has(k)) {
            return {
              ok: false,
              kind: "unsupported_layout",
              message: `Gist file '${filename}' has unsupported branch field '${k}' under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
              raw_preview: preview
            };
          }
        }

        const checkpoint = branchObj.checkpoint;
        if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' is missing a valid checkpoint under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        const ck = checkpoint as Record<string, unknown>;

        const allowedCheckpointKeys = new Set(["type", "sha", "at", "ref"]);
        for (const k of Object.keys(ck)) {
          if (!allowedCheckpointKeys.has(k)) {
            return {
              ok: false,
              kind: "unsupported_layout",
              message: `Gist file '${filename}' has unsupported checkpoint field '${k}' under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
              raw_preview: preview
            };
          }
        }

        if (ck.type !== "commit") {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has unsupported checkpoint.type under '${repoFull}#${branchName}'. Expected 'commit'. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        const sha = typeof ck.sha === "string" ? ck.sha.trim() : "";
        if (!/^[0-9a-fA-F]{7,40}$/.test(sha)) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has an invalid checkpoint.sha under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        if (typeof ck.at !== "string" || !ck.at.trim()) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' is missing a valid checkpoint.at under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        const ref = ck.ref;
        if (ref !== null) {
          if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
            return {
              ok: false,
              kind: "unsupported_layout",
              message: `Gist file '${filename}' has an invalid checkpoint.ref under '${repoFull}#${branchName}'. Expected null or { kind, name, url }. Please rebuild it (use the rebuild_store tool).`,
              raw_preview: preview
            };
          }
          const refObj = ref as Record<string, unknown>;
          const allowedRefKeys = new Set(["kind", "name", "url"]);
          for (const k of Object.keys(refObj)) {
            if (!allowedRefKeys.has(k)) {
              return {
                ok: false,
                kind: "unsupported_layout",
                message: `Gist file '${filename}' has unsupported checkpoint.ref field '${k}' under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
                raw_preview: preview
              };
            }
          }
          if (refObj.kind !== "release" && refObj.kind !== "tag") {
            return {
              ok: false,
              kind: "unsupported_layout",
              message: `Gist file '${filename}' has unsupported checkpoint.ref.kind under '${repoFull}#${branchName}'. Expected 'release' or 'tag'. Please rebuild it (use the rebuild_store tool).`,
              raw_preview: preview
            };
          }
          if (typeof refObj.name !== "string" || !refObj.name.trim()) {
            return {
              ok: false,
              kind: "unsupported_layout",
              message: `Gist file '${filename}' is missing a valid checkpoint.ref.name under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
              raw_preview: preview
            };
          }
          if (typeof refObj.url !== "string" || !refObj.url.trim()) {
            return {
              ok: false,
              kind: "unsupported_layout",
              message: `Gist file '${filename}' is missing a valid checkpoint.ref.url under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
              raw_preview: preview
            };
          }
        }

        const settings = branchObj.settings;
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' is missing a valid settings object under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        const st = settings as Record<string, unknown>;
        const allowedSettingsKeys = new Set([
          "prefer",
          "highlights_limit",
          "max_prs_to_fetch",
          "include_docs_chore",
          "tracking_unit",
          "offer_commit_summary_when_no_version"
        ]);
        for (const k of Object.keys(st)) {
          if (!allowedSettingsKeys.has(k)) {
            return {
              ok: false,
              kind: "unsupported_layout",
              message: `Gist file '${filename}' has unsupported settings field '${k}' under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
              raw_preview: preview
            };
          }
        }
        if (
          !Array.isArray(st.prefer) ||
          st.prefer.length === 0 ||
          !st.prefer.every((p) => p === "release" || p === "tag" || p === "commit")
        ) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has an invalid settings.prefer under '${repoFull}#${branchName}'. Expected a non-empty array of ['release','tag','commit']. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        if (typeof st.highlights_limit !== "number" || !Number.isFinite(st.highlights_limit)) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has an invalid settings.highlights_limit under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        if (typeof st.max_prs_to_fetch !== "number" || !Number.isFinite(st.max_prs_to_fetch)) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has an invalid settings.max_prs_to_fetch under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
        if (typeof st.include_docs_chore !== "boolean") {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has an invalid settings.include_docs_chore under '${repoFull}#${branchName}'. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }

        // Newer settings fields: allow missing (will default), but reject invalid types/values if present.
        if (
          st.tracking_unit !== undefined &&
          st.tracking_unit !== "commit" &&
          st.tracking_unit !== "release" &&
          st.tracking_unit !== "tag"
        ) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has an invalid settings.tracking_unit under '${repoFull}#${branchName}'. Expected one of ['commit','release','tag']. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }

        if (
          st.offer_commit_summary_when_no_version !== undefined &&
          typeof st.offer_commit_summary_when_no_version !== "boolean"
        ) {
          return {
            ok: false,
            kind: "unsupported_layout",
            message: `Gist file '${filename}' has an invalid settings.offer_commit_summary_when_no_version under '${repoFull}#${branchName}'. Expected boolean. Please rebuild it (use the rebuild_store tool).`,
            raw_preview: preview
          };
        }
      }
    }

    return { ok: true, file: { schema: 1, version: 1, repos: repos as CheckpointFile["repos"] } };
  }

  static mergeSettings(input: Partial<RepoSettings> | undefined): RepoSettings {
    return {
      prefer: Array.isArray(input?.prefer) && input?.prefer.length > 0 ? input!.prefer : DEFAULT_SETTINGS.prefer,
      highlights_limit:
        typeof input?.highlights_limit === "number" ? input.highlights_limit : DEFAULT_SETTINGS.highlights_limit,
      max_prs_to_fetch:
        typeof input?.max_prs_to_fetch === "number" ? input.max_prs_to_fetch : DEFAULT_SETTINGS.max_prs_to_fetch,
      include_docs_chore:
        typeof input?.include_docs_chore === "boolean" ? input.include_docs_chore : DEFAULT_SETTINGS.include_docs_chore,
      tracking_unit:
        input?.tracking_unit === "commit" || input?.tracking_unit === "release" || input?.tracking_unit === "tag"
          ? input.tracking_unit
          : DEFAULT_SETTINGS.tracking_unit,
      offer_commit_summary_when_no_version:
        typeof input?.offer_commit_summary_when_no_version === "boolean"
          ? input.offer_commit_summary_when_no_version
          : DEFAULT_SETTINGS.offer_commit_summary_when_no_version
    };
  }

  static ensureBranchRecord(existing: BranchRecord | undefined, checkpoint: BranchRecord["checkpoint"]): BranchRecord {
    const settings = GistStore.mergeSettings(existing?.settings);
    return { checkpoint, settings };
  }

  static ensureRepoRecord(existing: RepoRecord | undefined): RepoRecord {
    const branches = existing?.branches && typeof existing.branches === "object" ? existing.branches : {};
    return { branches };
  }
}
