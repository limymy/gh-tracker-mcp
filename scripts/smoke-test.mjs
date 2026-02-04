import { EMPTY_TEMPLATE, GistStore } from "../dist/gistStore.js";
import { Tracker } from "../dist/tracker.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const ok = GistStore.validateCheckpointContent("checkpoint.json", EMPTY_TEMPLATE);
assert(ok.ok, "Expected EMPTY_TEMPLATE to be valid");

const badJson = GistStore.validateCheckpointContent("checkpoint.json", "asdf");
assert(!badJson.ok && badJson.kind === "invalid_json", "Expected random string to be invalid_json");

const missingVersion = GistStore.validateCheckpointContent("checkpoint.json", JSON.stringify({ schema: 1, repos: {} }));
assert(!missingVersion.ok && missingVersion.kind === "invalid_schema", "Expected missing version to be invalid_schema");

const oldLayout = GistStore.validateCheckpointContent(
  "checkpoint.json",
  JSON.stringify({
    schema: 1,
    version: 1,
    repos: {
      "owner/repo": {
        checkpoint: { type: "commit", sha: "0123456789abcdef0123456789abcdef01234567", at: new Date().toISOString(), ref: null },
        settings: { prefer: ["release", "tag", "commit"], highlights_limit: 20, max_prs_to_fetch: 50, include_docs_chore: false }
      }
    }
  })
);
assert(!oldLayout.ok && oldLayout.kind === "unsupported_layout", "Expected old layout to be unsupported_layout");

console.log("smoke-test: validateCheckpointContent ok");

// ---- tracker settings smoke ----

class MemoryStore {
  constructor(filename, content) {
    this._filename = filename;
    this._content = content;
  }
  getFilename() {
    return this._filename;
  }
  async loadRaw() {
    return { filename: this._filename, content: this._content };
  }
  async save(data) {
    this._content = JSON.stringify(data, null, 2);
  }
  async saveFile(_filename, _content) {
    // no-op for smoke
  }
}

class DummyGitHubApi {
  async getRepo(_owner, _repo) {
    return { default_branch: "main" };
  }
  async getCommit(_owner, _repo, _shaOrRef) {
    return { sha: HEAD_SHA };
  }
}

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const checkpointFile = {
  schema: 1,
  version: 1,
  repos: {
    "owner/repo": {
      branches: {
        main: {
          checkpoint: { type: "commit", sha: HEAD_SHA, at: new Date().toISOString(), ref: null },
          settings: { prefer: ["release", "tag", "commit"], highlights_limit: 20, max_prs_to_fetch: 50, include_docs_chore: false }
        }
      }
    }
  }
};

const store = new MemoryStore("checkpoint.json", JSON.stringify(checkpointFile, null, 2));
const tracker = new Tracker(new DummyGitHubApi(), store);

for (const tracking_unit of ["release", "tag", "commit"]) {
  const upd = await tracker.updateSettings({
    repo: "owner/repo",
    branch: "main",
    settings_patch: { tracking_unit },
    confirm: true,
    backup: false
  });
  assert(upd.ok === true, "Expected updateSettings ok");

  const out = await tracker.checkUpdates({ repo: "owner/repo", branch: "main" });
  assert(out.tracking_state === "tracked", "Expected tracked");
  assert(out.settings?.tracking_unit === tracking_unit, `Expected settings.tracking_unit=${tracking_unit}`);
}

console.log("smoke-test: tracker settings ok");

// ---- confirm gate smoke ----

let threw = false;
try {
  await tracker.commitCheckpoint({ repo: "owner/repo", branch: "main", sha: HEAD_SHA });
} catch {
  threw = true;
}
assert(threw, "Expected commitCheckpoint to require confirm");

threw = false;
try {
  await tracker.resetStore({ backup: false });
} catch {
  threw = true;
}
assert(threw, "Expected resetStore to require confirm");

// ---- ref validation smoke ----

threw = false;
try {
  await tracker.commitCheckpoint({
    repo: "owner/repo",
    branch: "main",
    sha: HEAD_SHA,
    confirm: true,
    ref: { kind: "tag", name: "", url: "https://example.invalid" }
  });
} catch {
  threw = true;
}
assert(threw, "Expected invalid ref to throw");

const cc = await tracker.commitCheckpoint({
  repo: "owner/repo",
  branch: "main",
  sha: HEAD_SHA,
  confirm: true,
  ref: { kind: "tag", name: "v0.0.0", url: "https://example.invalid" }
});
assert(cc.checkpoint.sha === HEAD_SHA, "Expected checkpoint sha to be saved");
assert(cc.checkpoint.ref?.kind === "tag", "Expected checkpoint ref to be saved");

await tracker.resetStore({ confirm: true, backup: false });
const rawAfter = await store.loadRaw();
const parsedAfter = JSON.parse(rawAfter.content);
assert(parsedAfter.schema === 1 && parsedAfter.version === 1, "Expected resetStore to write empty template");
assert(typeof parsedAfter.repos === "object" && Object.keys(parsedAfter.repos).length === 0, "Expected empty repos after resetStore");

console.log("smoke-test: confirm + ref validation ok");
console.log("smoke-test: ok");
