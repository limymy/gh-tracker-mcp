export type TrackingState = "tracked" | "untracked" | "store_needs_rebuild";

export type CheckpointRefKind = "release" | "tag";

export type ProposedCheckpoint = {
  type: "commit";
  sha: string;
  ref?: CheckpointRef | null;
};

export type CheckpointRef = {
  kind: CheckpointRefKind;
  name: string;
  url: string;
};

export type RepoCheckpoint = {
  type: "commit";
  sha: string;
  at: string; // ISO8601
  ref: CheckpointRef | null;
};

export type RepoSettings = {
  prefer: Array<"release" | "tag" | "commit">;
  highlights_limit: number;
  max_prs_to_fetch: number;
  include_docs_chore: boolean;
  tracking_unit: "commit" | "release" | "tag";
  offer_commit_summary_when_no_version: boolean;
};

export type BranchRecord = {
  checkpoint: RepoCheckpoint;
  settings: RepoSettings;
};

export type RepoRecord = {
  branches: Record<string, BranchRecord>;
};

export type CheckpointFile = {
  schema: 1;
  version: 1;
  repos: Record<string, RepoRecord>;
};

export type CheckUpdatesInput = { repo: string; branch?: string };

export type StoreIssueKind = "missing_file" | "invalid_json" | "invalid_schema" | "unsupported_layout";

export type StoreIssue = {
  kind: StoreIssueKind;
  message: string;
  filename: string;
};

export type StoreSalvageCandidate = {
  repo?: string;
  branch?: string;
  sha?: string;
  ref?: unknown;
};

export type StoreSalvage = {
  candidates: StoreSalvageCandidate[];
  raw_preview?: string;
};

export type RebuildPlan = {
  can_rebuild: boolean;
  preview?: CheckpointFile;
  notes?: string[];
};

export type CheckUpdatesOutputStoreNeedsRebuild = {
  tracking_state: "store_needs_rebuild";
  resolved_branch: string;
  settings: RepoSettings;
  issue: StoreIssue;
  template: string;
  salvage: StoreSalvage;
  rebuild_plan: RebuildPlan;
};

export type CheckUpdatesOutputUntracked = {
  tracking_state: "untracked";
  resolved_branch: string;
  settings: RepoSettings;
  init_suggestions: {
    default_branch: string;
    head: { sha: string; url: string };
    releases: Array<{ tag_name: string; name: string | null; url: string; published_at: string | null }>;
    tags: Array<{ name: string; sha: string; url: string }>;
  };
};

export type CheckUpdatesOutputTracked = {
  tracking_state: "tracked";
  resolved_branch: string;
  settings: RepoSettings;
  base: { sha: string };
  head: { sha: string; branch: string };
  range: { from: string; to: string; compare_url: string };
  releases: Array<{ tag_name: string; name: string | null; url: string; published_at: string | null }>;
  tags: Array<{ name: string; sha: string; url: string }>;
  proposed_checkpoint: ProposedCheckpoint;
  need_expand: boolean;
  range_truncated?: boolean;
  warnings?: string[];
};

export type CheckUpdatesOutput =
  | CheckUpdatesOutputStoreNeedsRebuild
  | CheckUpdatesOutputUntracked
  | CheckUpdatesOutputTracked;

export type ExpandUpdateInput = {
  repo: string;
  from: string;
  to: string;
  cursor?: string;
  limit?: number;
};

export type ExpandGroupItem = { text: string; url: string; refs?: string[] };
export type ExpandGroup = { title: string; items: ExpandGroupItem[] };

export type ExpandUpdateOutput = {
  groups: ExpandGroup[];
  more_available: boolean;
  next_cursor?: string;
  summary: {
    from: string;
    to: string;
    compare_url: string;
    total_commits: number;
    total_prs_detected: number;
    total_prs_included: number;
    releases_in_range?: number;
    tags_in_range?: number;
    range_truncated?: boolean;
    notes?: string[];
  };
};

export type CommitCheckpointInput = { repo: string; sha: string; ref?: CheckpointRef | null; branch?: string; confirm: true };
export type CommitCheckpointOutput = { repo: string; branch: string; checkpoint: RepoCheckpoint };

export type ResolveStartPointInput = {
  repo: string;
  branch?: string;
  start:
    | { kind: "head" }
    | { kind: "release"; name: string }
    | { kind: "tag"; name: string }
    | { kind: "commit"; sha: string };
};

export type ResolveStartPointOutput = {
  repo: string;
  resolved: { sha: string; url: string; ref?: CheckpointRef | null };
};

export type ResetStoreInput = { confirm: true; backup?: boolean };

export type ResetStoreOutput = {
  ok: true;
  filename: string;
  backup_filename?: string;
};

export type RebuildStoreInput = {
  mode: "template" | "salvage";
  confirm: true;
  backup: boolean;
};

export type RebuildStoreOutput = {
  ok: true;
  filename: string;
  backup_filename?: string;
  notes: string[];
};

export type ShiftDirection = "forward" | "back";
export type ShiftUnit = "commit" | "release" | "tag";

export type ShiftAnchor =
  | { kind: "head" }
  | { kind: "commit"; sha: string }
  | { kind: "tag"; name: string }
  | { kind: "release"; name: string };

export type ShiftPointInput = {
  repo: string;
  anchor: ShiftAnchor;
  unit: ShiftUnit;
  direction: ShiftDirection;
  count: number;
  branch?: string;
};

export type ShiftPointOutput = {
  requested_count: number;
  actual_count: number;
  insufficient: boolean;
  warnings: string[];
  anchor_resolved: { sha: string; url: string; ref?: CheckpointRef | null };
  target: { sha: string; url: string };
  target_ref: CheckpointRef | null;
};

export type UpdateSettingsPatch = Partial<RepoSettings>;

export type UpdateSettingsInput = {
  repo: string;
  branch?: string;
  settings_patch: UpdateSettingsPatch;
  confirm: true;
  backup: boolean;
};

export type UpdateSettingsOutput = {
  ok: true;
  repo: string;
  branch: string;
  settings: RepoSettings;
  backup_filename?: string;
  notes: string[];
};
