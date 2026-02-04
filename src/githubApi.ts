export type GitHubApiOptions = {
  token?: string;
};

type GitHubRefObject = { type: "commit" | "tag" | "tree" | string; sha: string; url: string };
type GitHubRefResponse = { ref: string; node_id: string; url: string; object: GitHubRefObject };

type GitHubTagObjectResponse = {
  sha: string;
  tag: string;
  message: string;
  object: { type: "commit" | "tag" | "tree" | string; sha: string; url: string };
};

export type GitHubRepoResponse = {
  full_name: string;
  html_url: string;
  default_branch: string;
};

export type GitHubCommitResponse = {
  sha: string;
  html_url: string;
  commit: { message: string };
  parents?: Array<{ sha: string; url: string; html_url?: string }>;
};

export type GitHubCompareResponse = {
  status: string;
  ahead_by: number;
  behind_by: number;
  total_commits: number;
  html_url: string;
  commits: GitHubCommitResponse[];
};

export type GitHubReleaseResponse = {
  id: number;
  name: string | null;
  tag_name: string;
  html_url: string;
  published_at: string | null;
};

export type GitHubTagResponse = {
  name: string;
  commit: { sha: string; url: string };
};

export type GitHubPullRequestResponse = {
  number: number;
  html_url: string;
  title: string;
  merged_at: string | null;
  state: "open" | "closed";
  labels: Array<{ name: string }>;
};

export type GitHubGistResponse = {
  id: string;
  html_url: string;
  files: Record<
    string,
    | {
        filename: string;
        type: string;
        language: string | null;
        raw_url: string;
        size: number;
        truncated: boolean;
        content?: string;
      }
    | undefined
  >;
};

export class GitHubApi {
  private readonly baseUrl = "https://api.github.com";
  private readonly token?: string;
  private readonly errorBodyLimitBytes = 2048;

  constructor(options: GitHubApiOptions) {
    this.token = options.token;
  }

  private enc(value: string): string {
    return encodeURIComponent(value);
  }

  private repoBase(owner: string, repo: string): string {
    return `/repos/${this.enc(owner)}/${this.enc(repo)}`;
  }

  private truncateBody(text: string): string {
    if (text.length <= this.errorBodyLimitBytes) return text;
    return `${text.slice(0, this.errorBodyLimitBytes)}…[truncated]`;
  }

  private async requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "gh-tracker-mcp",
      "X-GitHub-Api-Version": "2022-11-28"
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });

    const text = await res.text();
    if (!res.ok) {
      const safeText = text ? this.truncateBody(text) : "<empty>";
      const rateRemaining = res.headers.get("x-ratelimit-remaining");
      const rateReset = res.headers.get("x-ratelimit-reset");
      const rateHint =
        rateRemaining !== null
          ? ` (x-ratelimit-remaining=${rateRemaining}${rateReset ? ` reset=${rateReset}` : ""})`
          : "";
      throw new Error(`GitHub API ${res.status} ${res.statusText}${rateHint}: ${safeText}`);
    }
    return (text ? (JSON.parse(text) as T) : (undefined as unknown as T));
  }

  async getRepo(owner: string, repo: string): Promise<GitHubRepoResponse> {
    return this.requestJson("GET", `${this.repoBase(owner, repo)}`);
  }

  async getCommit(owner: string, repo: string, shaOrRef: string): Promise<GitHubCommitResponse> {
    return this.requestJson("GET", `${this.repoBase(owner, repo)}/commits/${this.enc(shaOrRef)}`);
  }

  async compareCommits(owner: string, repo: string, base: string, head: string): Promise<GitHubCompareResponse> {
    const baseEnc = this.enc(base);
    const headEnc = this.enc(head);
    return this.requestJson("GET", `${this.repoBase(owner, repo)}/compare/${baseEnc}...${headEnc}`);
  }

  async listReleases(owner: string, repo: string, perPage = 20, page = 1): Promise<GitHubReleaseResponse[]> {
    return this.requestJson("GET", `${this.repoBase(owner, repo)}/releases?per_page=${perPage}&page=${page}`);
  }

  async getReleaseByTag(owner: string, repo: string, tagName: string): Promise<GitHubReleaseResponse> {
    return this.requestJson("GET", `${this.repoBase(owner, repo)}/releases/tags/${this.enc(tagName)}`);
  }

  async listTags(owner: string, repo: string, perPage = 30, page = 1): Promise<GitHubTagResponse[]> {
    return this.requestJson("GET", `${this.repoBase(owner, repo)}/tags?per_page=${perPage}&page=${page}`);
  }

  async getPullRequest(owner: string, repo: string, prNumber: number): Promise<GitHubPullRequestResponse> {
    return this.requestJson("GET", `${this.repoBase(owner, repo)}/pulls/${prNumber}`);
  }

  async getGitRef(owner: string, repo: string, refPath: string): Promise<GitHubRefResponse> {
    const segments = (refPath ?? "").split("/");
    if (segments.length === 0) throw new Error("Invalid refPath for getGitRef");
    const encoded = segments
      .map((seg) => seg.trim())
      .filter((seg) => seg.length > 0)
      .map((seg) => {
        if (seg === "." || seg === "..") throw new Error("Invalid refPath segment for getGitRef");
        return this.enc(seg);
      })
      .join("/");
    if (!encoded) throw new Error("Invalid refPath for getGitRef");
    return this.requestJson("GET", `${this.repoBase(owner, repo)}/git/ref/${encoded}`);
  }

  async getGitTag(owner: string, repo: string, tagSha: string): Promise<GitHubTagObjectResponse> {
    return this.requestJson("GET", `${this.repoBase(owner, repo)}/git/tags/${this.enc(tagSha)}`);
  }

  async resolveTagToCommitSha(owner: string, repo: string, tagName: string): Promise<string> {
    const ref = await this.getGitRef(owner, repo, `tags/${tagName}`);
    let object = ref.object;
    for (let i = 0; i < 5; i++) {
      if (object.type === "commit") return object.sha;
      if (object.type !== "tag") break;
      const tagObj = await this.getGitTag(owner, repo, object.sha);
      object = tagObj.object;
    }
    throw new Error(`Unable to resolve tag '${tagName}' to a commit sha`);
  }

  async getGist(gistId: string): Promise<GitHubGistResponse> {
    return this.requestJson("GET", `/gists/${encodeURIComponent(gistId)}`);
  }

  async updateGistFile(gistId: string, filename: string, content: string): Promise<GitHubGistResponse> {
    const body = { files: { [filename]: { content } } };
    return this.requestJson("PATCH", `/gists/${encodeURIComponent(gistId)}`, body);
  }
}
