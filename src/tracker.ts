import type {
  CheckUpdatesInput,
  CheckUpdatesOutput,
  CheckUpdatesOutputTracked,
  CheckpointFile,
  CheckpointRef,
  CommitCheckpointInput,
  CommitCheckpointOutput,
  ExpandUpdateInput,
  ExpandUpdateOutput,
  ProposedCheckpoint,
  RebuildPlan,
  RebuildStoreInput,
  RebuildStoreOutput,
  ResetStoreInput,
  ResetStoreOutput,
  RepoSettings,
  ResolveStartPointInput,
  ResolveStartPointOutput,
  StoreSalvage,
  StoreSalvageCandidate,
  ShiftPointInput,
  ShiftPointOutput,
  UpdateSettingsInput,
  UpdateSettingsOutput
} from "./types.js";
import { DEFAULT_SETTINGS, EMPTY_TEMPLATE, GistStore } from "./gistStore.js";
import type { GitHubCompareResponse, GitHubReleaseResponse, GitHubTagResponse } from "./githubApi.js";
import { GitHubApi } from "./githubApi.js";

type RepoId = { owner: string; repo: string; full: string };

function parseRepo(repo: string): RepoId {
  const trimmed = (repo ?? "").trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error(`Invalid repo '${repo}'. Expected 'owner/repo'.`);
  const owner = parts[0].trim();
  const repoName = parts[1].trim();
  const segRe = /^[A-Za-z0-9_.-]+$/;
  if (!segRe.test(owner) || !segRe.test(repoName) || owner === "." || owner === ".." || repoName === "." || repoName === "..") {
    throw new Error(`Invalid repo '${repo}'. Expected 'owner/repo' with safe characters.`);
  }
  if (owner.length > 100 || repoName.length > 100) throw new Error(`Invalid repo '${repo}'. Segment is too long.`);
  return { owner, repo: repoName, full: `${owner}/${repoName}` };
}

function assertSha(label: string, sha: string): string {
  const s = (sha ?? "").trim();
  if (!/^[0-9a-fA-F]{7,40}$/.test(s)) throw new Error(`${label} must be a git commit sha (7-40 hex chars).`);
  return s;
}

function assertRefName(label: string, name: string): string {
  const s = (name ?? "").trim();
  if (!s) throw new Error(`${label} is required.`);
  if (s.length > 200) throw new Error(`${label} is too long.`);
  if (/[\0\r\n]/.test(s)) throw new Error(`${label} contains invalid characters.`);
  if (s === "." || s === "..") throw new Error(`${label} is invalid.`);
  return s;
}

function safeRefName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const s = name.trim();
  if (!s) return undefined;
  if (s.length > 200) return undefined;
  if (/[\0\r\n]/.test(s)) return undefined;
  if (s === "." || s === "..") return undefined;
  return s;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeTrim200(text: string | null | undefined): string | undefined {
  if (typeof text !== "string") return undefined;
  const s = text.slice(0, 200);
  return s.length > 0 ? s : undefined;
}

const REPO_CANDIDATE_RE = /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/g;
const REPO_KEY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_CANDIDATE_RE = /\b[0-9a-f]{7,40}\b/gi;

const COMMON_BRANCH_NAMES = new Set([
  "main",
  "master",
  "dev",
  "develop",
  "development",
  "release",
  "staging",
  "prod",
  "production",
  "next",
  "beta"
]);

function extractMatches(re: RegExp, text: string, limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(re)) {
    const s = (m[0] ?? "").trim();
    if (!s) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

function salvageFromText(text: string | null | undefined): StoreSalvageCandidate[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  const repos = extractMatches(REPO_CANDIDATE_RE, text, 10);
  const shas = extractMatches(SHA_CANDIDATE_RE, text, 10);
  const n = Math.max(repos.length, shas.length, 1);
  const candidates: StoreSalvageCandidate[] = [];
  for (let i = 0; i < n; i++) {
    const repo = repos[i];
    const sha = shas[i];
    const c: StoreSalvageCandidate = {};
    if (repo) c.repo = repo;
    if (sha) c.sha = sha;
    if (Object.keys(c).length > 0) candidates.push(c);
    if (candidates.length >= 20) break;
  }
  return candidates;
}

function salvageFromParsed(parsed: unknown): StoreSalvageCandidate[] {
  const candidates: StoreSalvageCandidate[] = [];
  const repos = new Set<string>();
  const shas = new Set<string>();
  const branches = new Set<string>();

  const pushCandidate = (c: StoreSalvageCandidate) => {
    if (candidates.length >= 20) return;
    if (!c.repo && !c.branch && !c.sha && c.ref === undefined) return;
    candidates.push(c);
  };

  const visit = (value: unknown, keyHint?: string) => {
    if (candidates.length >= 20) return;

    if (typeof keyHint === "string") {
      for (const r of extractMatches(REPO_CANDIDATE_RE, keyHint, 3)) repos.add(r);
      if (COMMON_BRANCH_NAMES.has(keyHint)) branches.add(keyHint);
      if (keyHint === "branch") {
        if (typeof value === "string" && value.trim()) branches.add(value.trim());
      }
    }

    if (typeof value === "string") {
      for (const r of extractMatches(REPO_CANDIDATE_RE, value, 3)) repos.add(r);
      for (const s of extractMatches(SHA_CANDIDATE_RE, value, 3)) shas.add(s);
      if (COMMON_BRANCH_NAMES.has(value)) branches.add(value);
      return;
    }

    if (!isPlainObject(value)) return;

    // Structured salvage: common layouts
    if (keyHint === "repos" && isPlainObject(value)) {
      for (const [repoKey, repoVal] of Object.entries(value)) {
        if (REPO_KEY_RE.test(repoKey)) repos.add(repoKey);
        // Old layout: repos[repo].checkpoint.sha
        if (isPlainObject(repoVal)) {
          const cp = (repoVal as any).checkpoint;
          if (isPlainObject(cp) && typeof (cp as any).sha === "string") {
            const sha = (cp as any).sha.trim();
            if (sha) {
              shas.add(sha);
              pushCandidate({ repo: repoKey, sha, ref: (cp as any).ref });
            }
          }
          const br = (repoVal as any).branch;
          if (typeof br === "string" && br.trim()) branches.add(br.trim());
          const brs = (repoVal as any).branches;
          if (isPlainObject(brs)) {
            for (const [branchKey, branchVal] of Object.entries(brs)) {
              if (typeof branchKey === "string" && branchKey.trim()) branches.add(branchKey.trim());
              if (isPlainObject(branchVal)) {
                const cp2 = (branchVal as any).checkpoint;
                if (isPlainObject(cp2) && typeof (cp2 as any).sha === "string") {
                  const sha = (cp2 as any).sha.trim();
                  if (sha) {
                    shas.add(sha);
                    pushCandidate({ repo: repoKey, branch: branchKey, sha, ref: (cp2 as any).ref });
                  }
                }
              }
            }
          }
        }
      }
    }

    for (const [k, v] of Object.entries(value)) {
      if (candidates.length >= 20) break;
      if (REPO_KEY_RE.test(k)) repos.add(k);
      if (COMMON_BRANCH_NAMES.has(k)) branches.add(k);
      if (k === "branch" && typeof v === "string" && v.trim()) branches.add(v.trim());
      visit(v, k);
    }
  };

  visit(parsed);

  // If structured extraction found anything, prefer it; else build loose candidates.
  if (candidates.length > 0) return candidates;

  const repoList = Array.from(repos).slice(0, 10);
  const shaList = Array.from(shas).slice(0, 10);
  const branchList = Array.from(branches).slice(0, 10);
  const n = Math.max(repoList.length, shaList.length, branchList.length, 0);
  for (let i = 0; i < n && candidates.length < 20; i++) {
    const c: StoreSalvageCandidate = {};
    if (repoList[i]) c.repo = repoList[i];
    if (branchList[i]) c.branch = branchList[i];
    if (shaList[i]) c.sha = shaList[i];
    pushCandidate(c);
  }
  return candidates;
}

function extractSalvage(content: string | null | undefined): StoreSalvage {
  const raw_preview = safeTrim200(content);
  const trimmed = typeof content === "string" ? content.trim() : "";
  if (!trimmed) return { candidates: [], raw_preview };

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return { candidates: salvageFromParsed(parsed), raw_preview };
  } catch {
    return { candidates: salvageFromText(trimmed), raw_preview };
  }
}

function normalizeCheckpointRef(ref: unknown): CheckpointRef | null {
  if (!isPlainObject(ref)) return null;
  const kind = ref.kind;
  if (kind !== "release" && kind !== "tag") return null;
  const name = typeof ref.name === "string" ? ref.name.trim() : "";
  const url = typeof ref.url === "string" ? ref.url.trim() : "";
  if (!name || !url) return null;
  return { kind, name, url };
}

function commitUrl(owner: string, repo: string, sha: string): string {
  return `https://github.com/${owner}/${repo}/commit/${sha}`;
}

function compareUrl(owner: string, repo: string, from: string, to: string): string {
  return `https://github.com/${owner}/${repo}/compare/${from}...${to}`;
}

function tagUrl(owner: string, repo: string, tagName: string): string {
  return `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(tagName)}`;
}

function encodeCursor(cursor: unknown): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64");
}

function decodeCursor(cursor: string | undefined): { offset: number } {
  if (!cursor) return { offset: 0 };
  try {
    const raw = Buffer.from(cursor, "base64").toString("utf8");
    const obj = JSON.parse(raw) as { offset?: unknown };
    const offset = typeof obj.offset === "number" && Number.isFinite(obj.offset) ? obj.offset : 0;
    return { offset: Math.max(0, Math.floor(offset)) };
  } catch {
    return { offset: 0 };
  }
}

function pickPreferredRef(
  settings: RepoSettings,
  releasesInRange: Array<{ tag_name: string; url: string }>,
  tagsInRange: Array<{ name: string; url: string }>
): CheckpointRef | null {
  for (const pref of settings.prefer) {
    if (pref === "release" && releasesInRange.length > 0) {
      const rel = releasesInRange[0];
      return { kind: "release", name: rel.tag_name, url: rel.url };
    }
    if (pref === "tag" && tagsInRange.length > 0) {
      const tag = tagsInRange[0];
      return { kind: "tag", name: tag.name, url: tag.url };
    }
  }
  return null;
}

type Category = "Breaking" | "Features" | "Fixes" | "Docs" | "Refactor" | "Chore" | "Other";

const CATEGORY_ORDER: Category[] = ["Breaking", "Features", "Fixes", "Docs", "Refactor", "Chore", "Other"];

function categorizeTitle(title: string, labels: string[]): Category {
  const t = (title ?? "").trim();
  const tl = t.toLowerCase();
  const hasLabel = (needle: string) => labels.some((l) => l.toLowerCase().includes(needle));

  if (tl.includes("breaking") || /^.+!\:/.test(t) || hasLabel("breaking")) return "Breaking";
  if (tl.startsWith("feat") || tl.startsWith("feature") || hasLabel("enhancement") || hasLabel("feature")) return "Features";
  if (tl.startsWith("fix") || hasLabel("bug") || hasLabel("fix")) return "Fixes";
  if (tl.startsWith("docs") || hasLabel("documentation") || hasLabel("docs")) return "Docs";
  if (tl.startsWith("refactor") || hasLabel("refactor")) return "Refactor";
  if (tl.startsWith("chore") || tl.startsWith("build") || tl.startsWith("ci") || hasLabel("chore")) return "Chore";
  return "Other";
}

function extractPrNumbers(compare: GitHubCompareResponse): number[] {
  const seen = new Set<number>();
  const ordered: number[] = [];
  for (const c of compare.commits ?? []) {
    const firstLine = (c.commit?.message ?? "").split("\n")[0] ?? "";
    const merge = firstLine.match(/Merge pull request #(\d+)/i);
    const squash = firstLine.match(/\(#(\d+)\)/);
    const match = merge ?? squash;
    if (!match) continue;
    const n = Number(match[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (seen.has(n)) continue;
    seen.add(n);
    ordered.push(n);
  }
  return ordered;
}

export class Tracker {
  private readonly api: GitHubApi;
  private readonly store: GistStore | null;

  constructor(api: GitHubApi, store: GistStore | null) {
    this.api = api;
    this.store = store;
  }

  private requireStore(): GistStore {
    if (!this.store) throw new Error("Missing Gist configuration. Please set GIST_ID (and GITHUB_TOKEN for private gists).");
    return this.store;
  }

  private buildBackupFilename(baseFilename: string): string {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const idx = baseFilename.lastIndexOf(".");
    if (idx > 0) {
      const stem = baseFilename.slice(0, idx);
      const ext = baseFilename.slice(idx);
      return `${stem}.backup.${ts}${ext}`;
    }
    return `${baseFilename}.backup.${ts}.json`;
  }

  private async buildRebuildPlan(
    salvage: StoreSalvage,
    preferredBranches?: Map<string, string>,
    defaultBranchForRepo?: (repoFull: string) => Promise<string | undefined>
  ): Promise<RebuildPlan> {
    const preview: CheckpointFile = { schema: 1, version: 1, repos: {} };
    const notes: string[] = [];
    const now = new Date().toISOString();

    const candidates = Array.isArray(salvage?.candidates) ? salvage.candidates : [];
    if (candidates.length === 0) {
      notes.push("No salvage candidates found; preview is the empty CURRENT_LAYOUT template.");
      return { can_rebuild: true, preview, notes };
    }

    const defaultBranchCache = new Map<string, string>();
    let defaultBranchCalls = 0;
    const defaultBranchCallLimit = 3;

    const resolveDefaultBranch = async (repoFull: string): Promise<string | undefined> => {
      if (defaultBranchForRepo) {
        const b = await defaultBranchForRepo(repoFull);
        if (b) return b;
      }
      if (defaultBranchCache.has(repoFull)) return defaultBranchCache.get(repoFull);
      if (defaultBranchCalls >= defaultBranchCallLimit) return undefined;
      try {
        const repoId = parseRepo(repoFull);
        const info = await this.api.getRepo(repoId.owner, repoId.repo);
        defaultBranchCalls++;
        const b = info.default_branch;
        if (b) defaultBranchCache.set(repoFull, b);
        return b;
      } catch {
        defaultBranchCalls++;
        return undefined;
      }
    };

    const cloneDefaultSettings = () => ({
      prefer: [...DEFAULT_SETTINGS.prefer],
      highlights_limit: DEFAULT_SETTINGS.highlights_limit,
      max_prs_to_fetch: DEFAULT_SETTINGS.max_prs_to_fetch,
      include_docs_chore: DEFAULT_SETTINGS.include_docs_chore,
      tracking_unit: DEFAULT_SETTINGS.tracking_unit,
      offer_commit_summary_when_no_version: DEFAULT_SETTINGS.offer_commit_summary_when_no_version
    });

    let written = 0;
    for (const c of candidates) {
      if (written >= 20) break;
      const repoRaw = typeof c.repo === "string" ? c.repo.trim() : "";
      if (!repoRaw) continue;

      let repoFull: string;
      try {
        repoFull = parseRepo(repoRaw).full;
      } catch {
        notes.push(`Ignored salvage candidate with invalid repo '${repoRaw}'.`);
        continue;
      }

      const sha = typeof c.sha === "string" ? c.sha.trim() : "";
      if (!/^[0-9a-fA-F]{7,40}$/.test(sha)) {
        notes.push(`Ignored salvage candidate for '${repoFull}': missing/invalid sha.`);
        continue;
      }

      const branchFromCandidate = safeRefName(c.branch);
      const branchFromPreference = preferredBranches ? preferredBranches.get(repoFull) : undefined;
      const branchFromDefault =
        branchFromCandidate || branchFromPreference ? undefined : await resolveDefaultBranch(repoFull);
      const branchResolved = branchFromCandidate ?? branchFromPreference ?? branchFromDefault;
      let branch = branchResolved ?? "main";
      if (!branchResolved) {
        notes.push(`Branch is unknown for '${repoFull}'; using 'main' as a guess (you can adjust after rebuild).`);
      }

      if (!safeRefName(branch)) {
        notes.push(`Invalid branch name '${String(branch)}' for '${repoFull}'. Falling back to 'main'.`);
        branch = "main";
      }

      if (!preview.repos[repoFull]) preview.repos[repoFull] = { branches: {} };
      if (!preview.repos[repoFull].branches) preview.repos[repoFull].branches = {};

      const ref = normalizeCheckpointRef(c.ref);
      preview.repos[repoFull].branches[branch] = {
        checkpoint: { type: "commit", sha, at: now, ref },
        settings: cloneDefaultSettings()
      };
      written++;
    }

    if (written === 0) {
      notes.push("No usable salvage candidates; preview is the empty CURRENT_LAYOUT template.");
    }

    return { can_rebuild: true, preview, notes };
  }

  private async getRepoSettings(repoFull: string, branch?: string): Promise<RepoSettings> {
    const store = this.store;
    if (!store) return DEFAULT_SETTINGS;
    const raw = await store.loadRaw();
    const validated = GistStore.validateCheckpointContent(raw.filename, raw.content);
    if (!validated.ok) return DEFAULT_SETTINGS;
    const record = validated.file.repos[repoFull];
    const branches = record?.branches;
    if (!branches || typeof branches !== "object") return DEFAULT_SETTINGS;

    const branchKeys = Object.keys(branches);
    const resolvedBranch =
      branch && typeof branch === "string" && branch.trim()
        ? branch.trim()
        : branchKeys.length === 1
          ? branchKeys[0]
          : branchKeys.includes("main")
            ? "main"
            : branchKeys.includes("master")
              ? "master"
              : undefined;

    const branchRecord = resolvedBranch ? branches[resolvedBranch] : undefined;
    return GistStore.mergeSettings(branchRecord?.settings);
  }

  private async listRecentReleases(owner: string, repo: string, perPage = 10) {
    const releases = await this.api.listReleases(owner, repo, perPage);
    return releases.map((r) => ({
      tag_name: r.tag_name,
      name: r.name,
      url: r.html_url,
      published_at: r.published_at
    }));
  }

  private async listRecentTags(owner: string, repo: string, perPage = 10) {
    const tags = await this.api.listTags(owner, repo, perPage);
    return tags.map((t) => ({
      name: t.name,
      sha: t.commit.sha,
      url: tagUrl(owner, repo, t.name)
    }));
  }

  private async getDefaultBranchHead(owner: string, repo: string): Promise<{ branch: string; sha: string }> {
    const info = await this.api.getRepo(owner, repo);
    const branch = info.default_branch;
    const headCommit = await this.api.getCommit(owner, repo, branch);
    return { branch, sha: headCommit.sha };
  }

  private async getBranchHead(owner: string, repo: string, branch?: string): Promise<{ branch: string; sha: string }> {
    if (branch) {
      const b = assertRefName("branch", branch);
      const headCommit = await this.api.getCommit(owner, repo, b);
      return { branch: b, sha: headCommit.sha };
    }
    return this.getDefaultBranchHead(owner, repo);
  }

  private async resolveAnchor(
    repoId: RepoId,
    anchor: ShiftPointInput["anchor"],
    branch?: string
  ): Promise<{ sha: string; url: string; ref: CheckpointRef | null }> {
    if (anchor.kind === "head") {
      const head = await this.getBranchHead(repoId.owner, repoId.repo, branch);
      return { sha: head.sha, url: commitUrl(repoId.owner, repoId.repo, head.sha), ref: null };
    }

    if (anchor.kind === "commit") {
      const sha = assertSha("anchor sha", anchor.sha);
      const c = await this.api.getCommit(repoId.owner, repoId.repo, sha);
      return { sha: c.sha, url: c.html_url, ref: null };
    }

    if (anchor.kind === "tag") {
      const tagName = assertRefName("anchor tag name", anchor.name);
      const sha = await this.api.resolveTagToCommitSha(repoId.owner, repoId.repo, tagName);
      const ref: CheckpointRef = { kind: "tag", name: tagName, url: tagUrl(repoId.owner, repoId.repo, tagName) };
      return { sha, url: ref.url, ref };
    }

    if (anchor.kind === "release") {
      const tagName = assertRefName("anchor release name", anchor.name);
      const rel = await this.api.getReleaseByTag(repoId.owner, repoId.repo, tagName);
      const sha = await this.api.resolveTagToCommitSha(repoId.owner, repoId.repo, rel.tag_name);
      const ref: CheckpointRef = { kind: "release", name: rel.tag_name, url: rel.html_url };
      return { sha, url: ref.url, ref };
    }

    throw new Error(`Unsupported anchor kind: ${(anchor as { kind?: string }).kind ?? "<missing>"}`);
  }

  private normalizeCount(count: number): number {
    if (!Number.isFinite(count)) throw new Error("count must be a finite number.");
    const n = Math.floor(count);
    if (n < 0) throw new Error("count must be >= 0.");
    return n;
  }

  private async firstParent(owner: string, repo: string, sha: string): Promise<string | null> {
    const c = await this.api.getCommit(owner, repo, sha);
    const p0 = c.parents?.[0]?.sha;
    return p0 ? p0 : null;
  }

  private async shiftCommitBack(repoId: RepoId, anchorSha: string, requested: number): Promise<{ sha: string; actual: number }> {
    let current = anchorSha;
    let moved = 0;
    for (; moved < requested; moved++) {
      const parent = await this.firstParent(repoId.owner, repoId.repo, current);
      if (!parent) break;
      current = parent;
    }
    return { sha: current, actual: moved };
  }

  private async shiftCommitForwardOnMainline(
    repoId: RepoId,
    anchorSha: string,
    requested: number,
    branch: string
  ): Promise<{ sha: string; actual: number; found: boolean }> {
    const head = await this.getBranchHead(repoId.owner, repoId.repo, branch);
    const chain: string[] = [head.sha]; // newest -> older
    const seen = new Set<string>([head.sha]);
    let current = head.sha;
    for (let steps = 0; steps < 20000; steps++) {
      if (current === anchorSha) break;
      const parent = await this.firstParent(repoId.owner, repoId.repo, current);
      if (!parent) break;
      if (seen.has(parent)) break;
      seen.add(parent);
      chain.push(parent);
      current = parent;
    }

    const anchorIndex = chain.indexOf(anchorSha);
    if (anchorIndex < 0) return { sha: anchorSha, actual: 0, found: false };
    const targetIndex = Math.max(anchorIndex - requested, 0);
    return { sha: chain[targetIndex], actual: anchorIndex - targetIndex, found: true };
  }

  private async listAllReleases(owner: string, repo: string, maxPages = 10): Promise<GitHubReleaseResponse[]> {
    const all: GitHubReleaseResponse[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.api.listReleases(owner, repo, 100, page);
      if (!batch || batch.length === 0) break;
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  private async listAllTags(owner: string, repo: string, maxPages = 10): Promise<GitHubTagResponse[]> {
    const all: GitHubTagResponse[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.api.listTags(owner, repo, 100, page);
      if (!batch || batch.length === 0) break;
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  async shiftPoint(input: ShiftPointInput): Promise<ShiftPointOutput> {
    const repoId = parseRepo(input.repo);
    const requested = this.normalizeCount(input.count);
    const warnings: string[] = [];

    const unit = input.unit;
    const direction = input.direction;
    if (direction !== "forward" && direction !== "back") throw new Error("direction must be 'forward' or 'back'.");
    if (unit !== "commit" && unit !== "release" && unit !== "tag") throw new Error("unit must be 'commit'|'release'|'tag'.");
    if (unit === "tag") warnings.push("tag order may be ambiguous");

    const branch = input.branch;
    const anchorResolved = await this.resolveAnchor(repoId, input.anchor, unit === "commit" ? branch : undefined);

    if (requested === 0) {
      return {
        requested_count: requested,
        actual_count: 0,
        insufficient: false,
        warnings,
        anchor_resolved: { sha: anchorResolved.sha, url: anchorResolved.url, ref: anchorResolved.ref },
        target: { sha: anchorResolved.sha, url: commitUrl(repoId.owner, repoId.repo, anchorResolved.sha) },
        target_ref: unit === "commit" ? null : anchorResolved.ref
      };
    }

    if (unit === "commit") {
      const head = await this.getBranchHead(repoId.owner, repoId.repo, branch);
      if (direction === "forward") {
        const res = await this.shiftCommitForwardOnMainline(repoId, anchorResolved.sha, requested, head.branch);
        if (!res.found) {
          warnings.push("anchor not on default branch mainline, forward undefined");
          return {
            requested_count: requested,
            actual_count: 0,
            insufficient: true,
            warnings,
            anchor_resolved: { sha: anchorResolved.sha, url: anchorResolved.url, ref: anchorResolved.ref },
            target: { sha: anchorResolved.sha, url: commitUrl(repoId.owner, repoId.repo, anchorResolved.sha) },
            target_ref: null
          };
        }
        const insufficient = res.actual < requested;
        if (insufficient) warnings.push("requested_count exceeds available commits; returned the farthest reachable point.");
        return {
          requested_count: requested,
          actual_count: res.actual,
          insufficient,
          warnings,
          anchor_resolved: { sha: anchorResolved.sha, url: anchorResolved.url, ref: anchorResolved.ref },
          target: { sha: res.sha, url: commitUrl(repoId.owner, repoId.repo, res.sha) },
          target_ref: null
        };
      }

      const back = await this.shiftCommitBack(repoId, anchorResolved.sha, requested);
      const insufficient = back.actual < requested;
      if (insufficient) warnings.push("requested_count exceeds available commits; returned the farthest reachable point.");
      return {
        requested_count: requested,
        actual_count: back.actual,
        insufficient,
        warnings,
        anchor_resolved: { sha: anchorResolved.sha, url: anchorResolved.url, ref: anchorResolved.ref },
        target: { sha: back.sha, url: commitUrl(repoId.owner, repoId.repo, back.sha) },
        target_ref: null
      };
    }

    if (unit === "release") {
      const releases = await this.listAllReleases(repoId.owner, repoId.repo, 10);
      const hasNullPublished = releases.some((r) => !r.published_at);
      if (hasNullPublished) warnings.push("Some releases have null published_at; ordering may be imperfect.");

      const sorted = releases
        .slice()
        .sort((a, b) => {
          const ta = a.published_at ? Date.parse(a.published_at) : 0;
          const tb = b.published_at ? Date.parse(b.published_at) : 0;
          if (ta !== tb) return ta - tb;
          return a.id - b.id;
        })
        .map((r) => ({
          tag_name: r.tag_name,
          url: r.html_url
        }));

      const cache = new Map<string, string>();
      const resolveReleaseSha = async (tagName: string): Promise<string> => {
        const cached = cache.get(tagName);
        if (cached) return cached;
        const sha = await this.api.resolveTagToCommitSha(repoId.owner, repoId.repo, tagName);
        cache.set(tagName, sha);
        return sha;
      };

      let anchorIndex = -1;
      if (input.anchor.kind === "release") {
        const name = assertRefName("release name", input.anchor.name);
        anchorIndex = sorted.findIndex((r) => r.tag_name === name);
      } else {
        for (let i = 0; i < sorted.length; i++) {
          const sha = await resolveReleaseSha(sorted[i].tag_name);
          if (sha === anchorResolved.sha) {
            anchorIndex = i;
            break;
          }
        }
      }

      if (anchorIndex < 0) {
        warnings.push("Unable to locate anchor in release list; cannot shift by release.");
        return {
          requested_count: requested,
          actual_count: 0,
          insufficient: true,
          warnings,
          anchor_resolved: { sha: anchorResolved.sha, url: anchorResolved.url, ref: anchorResolved.ref },
          target: { sha: anchorResolved.sha, url: commitUrl(repoId.owner, repoId.repo, anchorResolved.sha) },
          target_ref: null
        };
      }

      const targetIndex =
        direction === "forward"
          ? Math.min(anchorIndex + requested, Math.max(0, sorted.length - 1))
          : Math.max(anchorIndex - requested, 0);
      const actual = Math.abs(targetIndex - anchorIndex);
      const insufficient = actual < requested;
      if (insufficient) warnings.push("requested_count exceeds available releases; returned the farthest reachable point.");

      const targetTag = sorted[targetIndex];
      const sha = await resolveReleaseSha(targetTag.tag_name);
      const ref: CheckpointRef = { kind: "release", name: targetTag.tag_name, url: targetTag.url };
      return {
        requested_count: requested,
        actual_count: actual,
        insufficient,
        warnings,
        anchor_resolved: { sha: anchorResolved.sha, url: anchorResolved.url, ref: anchorResolved.ref },
        target: { sha, url: commitUrl(repoId.owner, repoId.repo, sha) },
        target_ref: ref
      };
    }

    if (unit === "tag") {
      const tags = await this.listAllTags(repoId.owner, repoId.repo, 10).then((arr) =>
        arr.map((t) => ({ name: t.name, commitSha: t.commit.sha, url: tagUrl(repoId.owner, repoId.repo, t.name) }))
      );

      const cache = new Map<string, string>();
      const resolveTagSha = async (tagName: string): Promise<string> => {
        const cached = cache.get(tagName);
        if (cached) return cached;
        const sha = await this.api.resolveTagToCommitSha(repoId.owner, repoId.repo, tagName);
        cache.set(tagName, sha);
        return sha;
      };

      let anchorIndex = -1;
      if (input.anchor.kind === "tag") {
        const name = assertRefName("tag name", input.anchor.name);
        anchorIndex = tags.findIndex((t) => t.name === name);
      } else {
        // Best-effort: try direct match on /tags commit sha, then resolve annotated tags if needed.
        anchorIndex = tags.findIndex((t) => t.commitSha === anchorResolved.sha);
        if (anchorIndex < 0) {
          for (let i = 0; i < tags.length; i++) {
            const sha = await resolveTagSha(tags[i].name);
            if (sha === anchorResolved.sha) {
              anchorIndex = i;
              break;
            }
          }
        }
      }

      if (anchorIndex < 0) {
        warnings.push("Unable to locate anchor in tag list; cannot shift by tag.");
        return {
          requested_count: requested,
          actual_count: 0,
          insufficient: true,
          warnings,
          anchor_resolved: { sha: anchorResolved.sha, url: anchorResolved.url, ref: anchorResolved.ref },
          target: { sha: anchorResolved.sha, url: commitUrl(repoId.owner, repoId.repo, anchorResolved.sha) },
          target_ref: null
        };
      }

      // /tags is typically newest-first. forward = newer, back = older.
      const targetIndex =
        direction === "forward"
          ? Math.max(anchorIndex - requested, 0)
          : Math.min(anchorIndex + requested, Math.max(0, tags.length - 1));
      const actual = Math.abs(targetIndex - anchorIndex);
      const insufficient = actual < requested;
      if (insufficient) warnings.push("requested_count exceeds available tags; returned the farthest reachable point.");

      const targetTag = tags[targetIndex];
      const sha = await resolveTagSha(targetTag.name);
      const ref: CheckpointRef = { kind: "tag", name: targetTag.name, url: targetTag.url };
      return {
        requested_count: requested,
        actual_count: actual,
        insufficient,
        warnings,
        anchor_resolved: { sha: anchorResolved.sha, url: anchorResolved.url, ref: anchorResolved.ref },
        target: { sha, url: commitUrl(repoId.owner, repoId.repo, sha) },
        target_ref: ref
      };
    }

    throw new Error(`Unsupported unit: ${unit}`);
  }

  async checkUpdates(input: CheckUpdatesInput): Promise<CheckUpdatesOutput> {
    const repoId = parseRepo(input.repo);
    const repoInfo = await this.api.getRepo(repoId.owner, repoId.repo);
    const defaultBranch = repoInfo.default_branch;
    const resolvedBranch = input.branch ? assertRefName("branch", input.branch) : defaultBranch;

    const store = this.requireStore();
    const raw = await store.loadRaw();
    const validated = GistStore.validateCheckpointContent(raw.filename, raw.content);
    if (!validated.ok) {
      const salvage = extractSalvage(raw.content);
      const rebuild_plan = await this.buildRebuildPlan(salvage, new Map([[repoId.full, resolvedBranch]]), async (repoFull) =>
        repoFull === repoId.full ? defaultBranch : undefined
      );
      return {
        tracking_state: "store_needs_rebuild",
        resolved_branch: resolvedBranch,
        settings: DEFAULT_SETTINGS,
        issue: { kind: validated.kind, message: validated.message, filename: raw.filename },
        template: EMPTY_TEMPLATE,
        salvage,
        rebuild_plan
      };
    }
    const data = validated.file;

    const record = data.repos[repoId.full];
    const branchRecord = record?.branches?.[resolvedBranch];
    const headCommit = await this.api.getCommit(repoId.owner, repoId.repo, resolvedBranch);

    if (!branchRecord?.checkpoint?.sha) {
      const settings = branchRecord?.settings ? GistStore.mergeSettings(branchRecord.settings) : DEFAULT_SETTINGS;
      const [releases, tags] = await Promise.all([
        this.listRecentReleases(repoId.owner, repoId.repo, 10),
        this.listRecentTags(repoId.owner, repoId.repo, 10)
      ]);
      return {
        tracking_state: "untracked",
        resolved_branch: resolvedBranch,
        settings,
        init_suggestions: {
          default_branch: defaultBranch,
          head: { sha: headCommit.sha, url: commitUrl(repoId.owner, repoId.repo, headCommit.sha) },
          releases,
          tags
        }
      };
    }

    const baseSha = (branchRecord.checkpoint.sha ?? "").trim();
    if (!/^[0-9a-fA-F]{7,40}$/.test(baseSha)) {
      const salvage = extractSalvage(raw.content);
      const rebuild_plan = await this.buildRebuildPlan(salvage, new Map([[repoId.full, resolvedBranch]]), async (repoFull) =>
        repoFull === repoId.full ? defaultBranch : undefined
      );
      return {
        tracking_state: "store_needs_rebuild",
        resolved_branch: resolvedBranch,
        settings: DEFAULT_SETTINGS,
        issue: {
          kind: "unsupported_layout",
          message: `Stored checkpoint sha for '${repoId.full}#${resolvedBranch}' is invalid. Please rebuild the store (use the rebuild_store tool).`,
          filename: raw.filename
        },
        template: EMPTY_TEMPLATE,
        salvage,
        rebuild_plan
      };
    }
    const settings = GistStore.mergeSettings(branchRecord.settings);
    const range = {
      from: baseSha,
      to: headCommit.sha,
      compare_url: compareUrl(repoId.owner, repoId.repo, baseSha, headCommit.sha)
    };

    const needExpand = baseSha !== headCommit.sha;
    if (!needExpand) {
      const proposed: ProposedCheckpoint = { type: "commit", sha: headCommit.sha, ref: branchRecord.checkpoint.ref };
      const out: CheckUpdatesOutputTracked = {
        tracking_state: "tracked",
        resolved_branch: resolvedBranch,
        settings,
        base: { sha: baseSha },
        head: { sha: headCommit.sha, branch: resolvedBranch },
        range,
        releases: [],
        tags: [],
        proposed_checkpoint: proposed,
        need_expand: false,
        range_truncated: false,
        warnings: []
      };
      return out;
    }

    const compare = await this.api.compareCommits(repoId.owner, repoId.repo, baseSha, headCommit.sha);
    const commitsReturned = compare.commits?.length ?? 0;
    const totalCommits = compare.total_commits ?? commitsReturned;
    const rangeTruncated = totalCommits > commitsReturned;
    const warnings: string[] = [];
    if (rangeTruncated) {
      warnings.push(
        "GitHub compare results are truncated for large ranges; tags/releases filtering may be incomplete. Consider using expand_update and/or narrowing the range."
      );
    }
    const shaSet = new Set<string>();
    for (const c of compare.commits ?? []) shaSet.add(c.sha);
    shaSet.add(headCommit.sha);

    const tags = await this.api.listTags(repoId.owner, repoId.repo, 30);
    const tagsInRange = tags
      .filter((t) => shaSet.has(t.commit.sha))
      .map((t) => ({ name: t.name, sha: t.commit.sha, url: tagUrl(repoId.owner, repoId.repo, t.name) }));

    const tagNameToSha = new Map<string, string>();
    for (const t of tags) tagNameToSha.set(t.name, t.commit.sha);

    const releases = await this.api.listReleases(repoId.owner, repoId.repo, 20);
    const releasesInRange: Array<{ tag_name: string; name: string | null; url: string; published_at: string | null }> = [];
    for (const r of releases) {
      const shaMaybe = tagNameToSha.get(r.tag_name);
      if (shaMaybe && shaSet.has(shaMaybe)) {
        releasesInRange.push({ tag_name: r.tag_name, name: r.name, url: r.html_url, published_at: r.published_at });
        continue;
      }

      // Best-effort extra resolution (limited)
      try {
        const resolved = await this.api.resolveTagToCommitSha(repoId.owner, repoId.repo, r.tag_name);
        if (shaSet.has(resolved)) {
          releasesInRange.push({ tag_name: r.tag_name, name: r.name, url: r.html_url, published_at: r.published_at });
        }
      } catch {
        // ignore
      }
      if (releasesInRange.length >= 20) break;
    }

    const ref = pickPreferredRef(
      settings,
      releasesInRange.map((r) => ({ tag_name: r.tag_name, url: r.url })),
      tagsInRange.map((t) => ({ name: t.name, url: t.url }))
    );

    const proposed: ProposedCheckpoint = { type: "commit", sha: headCommit.sha, ref: ref ?? null };

    const out: CheckUpdatesOutputTracked = {
      tracking_state: "tracked",
      resolved_branch: resolvedBranch,
      settings,
      base: { sha: baseSha },
      head: { sha: headCommit.sha, branch: resolvedBranch },
      range,
      releases: releasesInRange,
      tags: tagsInRange,
      proposed_checkpoint: proposed,
      need_expand: true,
      range_truncated: rangeTruncated,
      warnings
    };
    return out;
  }

  async expandUpdate(input: ExpandUpdateInput): Promise<ExpandUpdateOutput> {
    const repoId = parseRepo(input.repo);
    const from = assertSha("from", input.from);
    const to = assertSha("to", input.to);

    const settings = await this.getRepoSettings(repoId.full);
    const limitRaw = input.limit ?? settings.highlights_limit ?? 20;
    const limit = Math.max(1, Math.min(20, Math.floor(limitRaw)));
    const { offset } = decodeCursor(input.cursor);

    const compare = await this.api.compareCommits(repoId.owner, repoId.repo, from, to);
    const compareLink = compareUrl(repoId.owner, repoId.repo, from, to);
    const commitsReturned = compare.commits?.length ?? 0;
    const totalCommits = compare.total_commits ?? commitsReturned;
    const rangeTruncated = totalCommits > commitsReturned;
    const notes: string[] = ["PR detection is heuristic based on commit messages; results may be incomplete."];
    if (rangeTruncated) {
      notes.push("GitHub compare results are truncated for large ranges; PR detection and totals may be incomplete.");
    }

    const prNumbers = extractPrNumbers(compare);
    const prNumbersToFetch = prNumbers.slice(0, settings.max_prs_to_fetch);

    const prDetails: Array<{ number: number; title: string; url: string; category: Category; labels: string[] }> = [];
    for (const prNumber of prNumbersToFetch) {
      try {
        const pr = await this.api.getPullRequest(repoId.owner, repoId.repo, prNumber);
        const labels = (pr.labels ?? []).map((l) => l.name);
        const category = categorizeTitle(pr.title, labels);
        prDetails.push({ number: pr.number, title: pr.title, url: pr.html_url, category, labels });
      } catch {
        // ignore individual PR failures
      }
    }

    const includeDocsChore = settings.include_docs_chore;
    const prDetailsFiltered = prDetails.filter((p) => includeDocsChore || (p.category !== "Docs" && p.category !== "Chore"));

    const categoryRank = new Map<Category, number>(CATEGORY_ORDER.map((c, idx) => [c, idx]));
    const flat = prDetailsFiltered
      .map((p, idx) => ({
        key: `${p.category}:${idx}`,
        category: p.category,
        idx,
        item: { text: `${p.title} (#${p.number})`, url: p.url, refs: [`#${p.number}`] }
      }))
      .sort((a, b) => {
        const ra = categoryRank.get(a.category) ?? 999;
        const rb = categoryRank.get(b.category) ?? 999;
        if (ra !== rb) return ra - rb;
        return a.idx - b.idx;
      });

    const totalIncluded = flat.length;
    const slice = flat.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    const moreAvailable = nextOffset < totalIncluded;

    const groups: ExpandUpdateOutput["groups"] = [];
    for (const cat of CATEGORY_ORDER) {
      const items = slice.filter((s) => s.category === cat).map((s) => s.item);
      if (items.length === 0) continue;
      groups.push({ title: cat, items });
    }

    // Fallback: no PRs detected -> provide aggregated commit counts by category (human-friendly, no per-commit list)
    if (prNumbers.length === 0) {
      const counts = new Map<Category, number>();
      for (const c of compare.commits ?? []) {
        const firstLine = (c.commit?.message ?? "").split("\n")[0] ?? "";
        const labels: string[] = [];
        const cat = categorizeTitle(firstLine, labels);
        counts.set(cat, (counts.get(cat) ?? 0) + 1);
      }
      const aggregated = CATEGORY_ORDER.filter((c) => includeDocsChore || (c !== "Docs" && c !== "Chore"))
        .map((cat) => ({ cat, n: counts.get(cat) ?? 0 }))
        .filter((x) => x.n > 0)
        .map((x) => ({
          category: x.cat,
          item: { text: `${x.cat}: ${x.n} commits (no PR links detected)`, url: compareLink }
        }));

      const slice2 = aggregated.slice(offset, offset + limit);
      const more2 = offset + slice2.length < aggregated.length;
      const groups2: ExpandUpdateOutput["groups"] = [];
      for (const cat of CATEGORY_ORDER) {
        const items = slice2.filter((s) => s.category === cat).map((s) => s.item);
        if (items.length === 0) continue;
        groups2.push({ title: cat, items });
      }

      return {
        groups: groups2,
        more_available: more2,
        next_cursor: more2 ? encodeCursor({ offset: offset + slice2.length }) : undefined,
        summary: {
          from,
          to,
          compare_url: compareLink,
          total_commits: compare.total_commits ?? (compare.commits?.length ?? 0),
          total_prs_detected: 0,
          total_prs_included: 0,
          range_truncated: rangeTruncated,
          notes
        }
      };
    }

    return {
      groups,
      more_available: moreAvailable,
      next_cursor: moreAvailable ? encodeCursor({ offset: nextOffset }) : undefined,
      summary: {
        from,
        to,
        compare_url: compareLink,
        total_commits: compare.total_commits ?? (compare.commits?.length ?? 0),
        total_prs_detected: prNumbers.length,
        total_prs_included: totalIncluded,
        range_truncated: rangeTruncated,
        notes
      }
    };
  }

  async commitCheckpoint(input: CommitCheckpointInput): Promise<CommitCheckpointOutput> {
    if (!input || input.confirm !== true) {
      throw new Error("commit_checkpoint requires { confirm: true } (two-phase commit).");
    }

    const repoId = parseRepo(input.repo);
    const sha = assertSha("sha", input.sha);
    const branch = input.branch ? assertRefName("branch", input.branch) : (await this.api.getRepo(repoId.owner, repoId.repo)).default_branch;

    const ref =
      input.ref === undefined || input.ref === null
        ? null
        : normalizeCheckpointRef(input.ref);
    if (input.ref !== undefined && input.ref !== null && !ref) {
      throw new Error("ref must be null or { kind: 'release'|'tag', name: string, url: string }.");
    }

    const store = this.requireStore();
    const raw = await store.loadRaw();
    const validated = GistStore.validateCheckpointContent(raw.filename, raw.content);
    if (!validated.ok) {
      throw new Error(
        `Checkpoint store needs rebuild (${validated.kind}). Please run check_updates and then rebuild_store before committing a checkpoint.`
      );
    }
    const data = validated.file;
    const repoRecord = GistStore.ensureRepoRecord(data.repos[repoId.full]);
    const existingBranch = repoRecord.branches[branch];

    const checkpoint = {
      type: "commit" as const,
      sha,
      at: new Date().toISOString(),
      ref
    };
    repoRecord.branches[branch] = GistStore.ensureBranchRecord(existingBranch, checkpoint);
    data.repos[repoId.full] = repoRecord;

    await store.save(data);
    return { repo: repoId.full, branch, checkpoint };
  }

  async updateSettings(input: UpdateSettingsInput): Promise<UpdateSettingsOutput> {
    if (!input || input.confirm !== true) {
      throw new Error("update_settings requires { confirm: true } (two-phase commit).");
    }

    const repoId = parseRepo(input.repo);
    const branch = input.branch ? assertRefName("branch", input.branch) : (await this.api.getRepo(repoId.owner, repoId.repo)).default_branch;

    if (!isPlainObject(input.settings_patch)) {
      throw new Error("settings_patch must be an object.");
    }

    const patchIn = input.settings_patch as Record<string, unknown>;
    const patch: Partial<RepoSettings> = {};

    if (patchIn.tracking_unit !== undefined) {
      const v = patchIn.tracking_unit;
      if (v !== "commit" && v !== "release" && v !== "tag") {
        throw new Error("settings_patch.tracking_unit must be 'commit'|'release'|'tag'.");
      }
      patch.tracking_unit = v;
    }

    if (patchIn.offer_commit_summary_when_no_version !== undefined) {
      const v = patchIn.offer_commit_summary_when_no_version;
      if (typeof v !== "boolean") {
        throw new Error("settings_patch.offer_commit_summary_when_no_version must be a boolean.");
      }
      patch.offer_commit_summary_when_no_version = v;
    }

    if (patchIn.prefer !== undefined) {
      const v = patchIn.prefer;
      if (
        !Array.isArray(v) ||
        v.length === 0 ||
        !v.every((p) => p === "release" || p === "tag" || p === "commit")
      ) {
        throw new Error("settings_patch.prefer must be a non-empty array of ['release','tag','commit'].");
      }
      patch.prefer = v;
    }

    if (patchIn.highlights_limit !== undefined) {
      const v = patchIn.highlights_limit;
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error("settings_patch.highlights_limit must be a number.");
      }
      patch.highlights_limit = v;
    }

    if (patchIn.max_prs_to_fetch !== undefined) {
      const v = patchIn.max_prs_to_fetch;
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error("settings_patch.max_prs_to_fetch must be a number.");
      }
      patch.max_prs_to_fetch = v;
    }

    if (patchIn.include_docs_chore !== undefined) {
      const v = patchIn.include_docs_chore;
      if (typeof v !== "boolean") {
        throw new Error("settings_patch.include_docs_chore must be a boolean.");
      }
      patch.include_docs_chore = v;
    }

    const store = this.requireStore();
    const raw = await store.loadRaw();
    const validated = GistStore.validateCheckpointContent(raw.filename, raw.content);
    if (!validated.ok) {
      throw new Error(
        `Checkpoint store needs rebuild (${validated.kind}). Please run check_updates and then rebuild_store before updating settings.`
      );
    }
    const data = validated.file;

    const repoRecord = data.repos[repoId.full];
    const branchRecord = repoRecord?.branches?.[branch];
    if (!branchRecord?.checkpoint?.sha) {
      throw new Error(
        `No tracked checkpoint found for '${repoId.full}#${branch}'. Please commit_checkpoint first, then call update_settings.`
      );
    }

    const notes: string[] = [];
    const backup = input.backup === true;
    let backup_filename: string | undefined;
    if (backup) {
      backup_filename = this.buildBackupFilename(raw.filename);
      await store.saveFile(backup_filename, raw.content ?? "");
      notes.push(`Backup saved as '${backup_filename}'.`);
    }

    const current = GistStore.mergeSettings(branchRecord.settings);
    const settings = GistStore.mergeSettings({ ...current, ...patch });
    branchRecord.settings = settings;

    await store.save(data);
    notes.push("Settings updated.");
    return { ok: true, repo: repoId.full, branch, settings, backup_filename, notes };
  }

  async resetStore(input: ResetStoreInput): Promise<ResetStoreOutput> {
    if (!input || input.confirm !== true) {
      throw new Error("reset_store requires { confirm: true } (two-phase commit).");
    }

    const store = this.requireStore();
    const raw = await store.loadRaw();
    const backup = input.backup === true;
    let backup_filename: string | undefined;
    if (backup) {
      backup_filename = this.buildBackupFilename(raw.filename);
      await store.saveFile(backup_filename, raw.content ?? "");
    }
    await store.save({ schema: 1, version: 1, repos: {} });
    return { ok: true, filename: store.getFilename(), backup_filename };
  }

  async rebuildStore(input: RebuildStoreInput): Promise<RebuildStoreOutput> {
    if (!input || input.confirm !== true) {
      throw new Error("rebuild_store requires { confirm: true } (two-phase commit).");
    }
    if (input.mode !== "template" && input.mode !== "salvage") {
      throw new Error(`Unsupported rebuild_store mode: ${String((input as { mode?: unknown }).mode ?? "<missing>")}`);
    }

    const store = this.requireStore();
    const raw = await store.loadRaw();

    const notes: string[] = [];
    const backup = input.backup === true;
    let backup_filename: string | undefined;
    if (backup) {
      backup_filename = this.buildBackupFilename(raw.filename);
      await store.saveFile(backup_filename, raw.content ?? "");
      notes.push(`Backup saved as '${backup_filename}'.`);
    }

    if (input.mode === "template") {
      await store.save({ schema: 1, version: 1, repos: {} });
      notes.push("Rebuilt store using the empty CURRENT_LAYOUT template.");
      return { ok: true, filename: store.getFilename(), backup_filename, notes };
    }

    const salvage = extractSalvage(raw.content);
    const plan = await this.buildRebuildPlan(salvage);
    await store.save(plan.preview ?? { schema: 1, version: 1, repos: {} });
    notes.push(...(plan.notes ?? []));
    notes.push(salvage.candidates.length > 0 ? "Rebuilt store from salvage candidates." : "No salvage candidates found; wrote empty template.");

    return { ok: true, filename: store.getFilename(), backup_filename, notes };
  }

  async resolveStartPoint(input: ResolveStartPointInput): Promise<ResolveStartPointOutput> {
    const repoId = parseRepo(input.repo);
    const start = input.start;

    if (start.kind === "head") {
      const head = await this.getBranchHead(repoId.owner, repoId.repo, input.branch);
      return {
        repo: repoId.full,
        resolved: { sha: head.sha, url: commitUrl(repoId.owner, repoId.repo, head.sha), ref: null }
      };
    }

    if (start.kind === "release") {
      const tagName = assertRefName("release name", start.name);
      const rel = await this.api.getReleaseByTag(repoId.owner, repoId.repo, tagName);
      const sha = await this.api.resolveTagToCommitSha(repoId.owner, repoId.repo, rel.tag_name);
      const ref: CheckpointRef = { kind: "release", name: rel.tag_name, url: rel.html_url };
      return { repo: repoId.full, resolved: { sha, url: rel.html_url, ref } };
    }

    if (start.kind === "tag") {
      const tagName = assertRefName("tag name", start.name);
      const sha = await this.api.resolveTagToCommitSha(repoId.owner, repoId.repo, tagName);
      const ref: CheckpointRef = { kind: "tag", name: tagName, url: tagUrl(repoId.owner, repoId.repo, tagName) };
      return { repo: repoId.full, resolved: { sha, url: ref.url, ref } };
    }

    if (start.kind === "commit") {
      const sha = assertSha("commit sha", start.sha);
      const c = await this.api.getCommit(repoId.owner, repoId.repo, sha);
      return { repo: repoId.full, resolved: { sha: c.sha, url: c.html_url, ref: null } };
    }

    throw new Error(`Unsupported start.kind: ${(start as { kind?: string }).kind ?? "<missing>"}`);
  }
}
