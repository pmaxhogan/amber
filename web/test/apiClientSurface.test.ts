import { describe, expect, it, vi } from "vitest";
import { createApiClient, type ApiClientError } from "../src/api/client.ts";
import {
  makeAccount,
  makeForge,
  makeForkSync,
  makeForkSyncState,
  makeMe,
  makeRepo,
  makeRun,
  makeScript,
  makeScriptPlan,
  makeScriptRun,
  makeStatus,
  makeUserRow,
} from "./helpers/stubApi.ts";

/**
 * Every method on the client, exercised once against a stubbed fetch.
 *
 * Two things are locked here that nothing else checks. First the REQUEST: the
 * path, the verb, and the body each method sends, so a renamed route or a
 * dropped query parameter fails a test rather than a deployment. Second the
 * RESPONSE PARSE: each stub answers in the shape the real server answers in
 * (verified against it in server/test/routes/contracts.test.ts), so a client
 * schema that drifts away from the server stops parsing here.
 */

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function harness(body: unknown, status = 200) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({
      url,
      method: init.method ?? "GET",
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (status === 204) {
      return new Response(null, { status });
    }
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
  const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
  return { api, calls };
}

const GIT_REMOTE = {
  enabled: true,
  username: "k3j9x0abcd",
  hasPassword: true,
  cloneUrlTemplate: "http://k3j9x0abcd:{password}@localhost:8080/git/{slug}.git",
  rotatedAt: 1_700_000_000_000,
};

describe("health and status", () => {
  it("reads healthz", async () => {
    const { api, calls } = harness({ ok: true, version: "1.2.3" });
    await expect(api.health()).resolves.toEqual({ ok: true, version: "1.2.3" });
    expect(calls[0]).toMatchObject({ url: "/healthz", method: "GET" });
  });

  it("reads status", async () => {
    const { api, calls } = harness(makeStatus({ activeSyncs: 2 }));
    await expect(api.status()).resolves.toMatchObject({ activeSyncs: 2 });
    expect(calls[0]?.url).toBe("/api/status");
  });
});

describe("forges", () => {
  it("lists, creates, updates and deletes", async () => {
    const forge = makeForge();

    const list = harness([forge]);
    await expect(list.api.listForges()).resolves.toHaveLength(1);
    expect(list.calls[0]?.url).toBe("/api/forges");

    const created = harness(forge);
    await created.api.createForge({ protocol: "https", host: "github.com", port: null });
    expect(created.calls[0]).toMatchObject({
      url: "/api/forges",
      method: "POST",
      body: { host: "github.com" },
    });

    // Only kind is mutable: host, port and protocol are immutable by design.
    const patched = harness({ ...forge, kind: "gitea" });
    await patched.api.updateForge(1, "gitea");
    expect(patched.calls[0]).toMatchObject({
      url: "/api/forges/1",
      method: "PATCH",
      body: { kind: "gitea" },
    });

    const removed = harness(null, 204);
    await removed.api.deleteForge(1);
    expect(removed.calls[0]).toMatchObject({ url: "/api/forges/1", method: "DELETE" });
  });
});

describe("accounts", () => {
  it("lists with an optional forge filter", async () => {
    const unfiltered = harness([makeAccount()]);
    await unfiltered.api.listAccounts();
    expect(unfiltered.calls[0]?.url).toBe("/api/accounts");

    const filtered = harness([makeAccount()]);
    await filtered.api.listAccounts(4);
    expect(filtered.calls[0]?.url).toBe("/api/accounts?forgeId=4");
  });

  it("creates, updates, promotes and deletes", async () => {
    const account = makeAccount();

    const created = harness(account);
    await created.api.createAccount({
      forgeId: 1,
      username: "octocat",
      secret: "pat",
      isDefault: false,
    });
    expect(created.calls[0]).toMatchObject({ url: "/api/accounts", method: "POST" });

    // A null secret clears the stored credential; omitting it leaves it alone.
    const cleared = harness({ ...account, hasSecret: false });
    await cleared.api.updateAccount(1, { secret: null });
    expect(cleared.calls[0]).toMatchObject({
      url: "/api/accounts/1",
      method: "PATCH",
      body: { secret: null },
    });

    const promoted = harness({ ...account, isDefault: true });
    await promoted.api.setDefaultAccount(1);
    expect(promoted.calls[0]).toMatchObject({ url: "/api/accounts/1/default", method: "POST" });

    const removed = harness(null, 204);
    await removed.api.deleteAccount(1);
    expect(removed.calls[0]).toMatchObject({ url: "/api/accounts/1", method: "DELETE" });
  });

  it("never surfaces a secret, because the response shape has no field for one", async () => {
    const { api } = harness(makeAccount({ hasSecret: true }));
    const account = await api.setDefaultAccount(1);
    expect(Object.keys(account)).not.toContain("secret");
    expect(account.hasSecret).toBe(true);
  });
});

describe("import", () => {
  const preview = {
    results: [{ line: "github.com/a/b", lineNumber: 1, status: "ok" }],
    summary: { total: 1, ok: 1, warning: 0, error: 0 },
  };

  it("previews without committing", async () => {
    const { api, calls } = harness(preview);
    await api.previewImport("github.com/a/b");
    expect(calls[0]).toMatchObject({
      url: "/api/import/preview",
      method: "POST",
      body: { text: "github.com/a/b" },
    });
  });

  it("commits", async () => {
    const { api, calls } = harness({
      results: [{ ...preview.results[0], action: "created", repoId: 1 }],
      created: 1,
      updated: 0,
      failed: 0,
    });
    await expect(api.commitImport("github.com/a/b")).resolves.toMatchObject({ created: 1 });
    expect(calls[0]).toMatchObject({ url: "/api/import", method: "POST" });
  });
});

describe("repos", () => {
  const page = { rows: [makeRepo()], total: 1, page: 1, perPage: 50 };

  it("passes the listing query through", async () => {
    const { api, calls } = harness(page);
    await api.listRepos({ page: 2, perPage: 25, sort: "last_sync_at", dir: "desc", q: "node" });
    expect(calls[0]?.url).toBe("/api/repos?page=2&perPage=25&sort=last_sync_at&dir=desc&q=node");
  });

  it("parses the denormalized listing fields", async () => {
    const { api } = harness({
      ...page,
      rows: [makeRepo({ cloneMode: "mirror", syncEnabled: false, lastOutcome: "error" })],
    });
    const result = await api.listRepos({});
    expect(result.rows[0]).toMatchObject({
      cloneMode: "mirror",
      syncEnabled: false,
      lastOutcome: "error",
    });
  });

  it("reads, patches, syncs and lists runs", async () => {
    const repo = makeRepo();

    const one = harness(repo);
    await one.api.getRepo(1);
    expect(one.calls[0]?.url).toBe("/api/repos/1");

    const patched = harness({ ...repo, state: "paused" });
    await patched.api.updateRepo(1, { state: "paused" });
    expect(patched.calls[0]).toMatchObject({ method: "PATCH", body: { state: "paused" } });

    const synced = harness(repo);
    await synced.api.syncRepo(1);
    expect(synced.calls[0]).toMatchObject({ url: "/api/repos/1/sync", method: "POST" });

    const runs = harness({ rows: [makeRun()], total: 1, page: 1, perPage: 20 });
    await runs.api.listRuns(1, 2, 10);
    expect(runs.calls[0]?.url).toBe("/api/repos/1/runs?page=2&perPage=10");
  });

  it("carries the files flag on delete, because it also removes the backup", async () => {
    const without = harness(null, 204);
    await without.api.deleteRepo(1);
    expect(without.calls[0]?.url).toBe("/api/repos/1?files=false");

    const withFiles = harness(null, 204);
    await withFiles.api.deleteRepo(1, true);
    expect(withFiles.calls[0]?.url).toBe("/api/repos/1?files=true");
  });

  it("returns the whole bulk result, including the ids that no longer exist", async () => {
    const { api, calls } = harness({
      action: "delete",
      requested: 3,
      affected: 2,
      ids: [1, 2],
      missing: [9],
    });
    const result = await api.bulkRepos([1, 2, 9], "delete", true);
    expect(result).toMatchObject({ affected: 2, missing: [9] });
    expect(calls[0]).toMatchObject({
      url: "/api/repos/bulk",
      method: "POST",
      body: { ids: [1, 2, 9], action: "delete", files: true },
    });
  });
});

describe("settings", () => {
  const envelope = (values: Record<string, unknown>) => ({
    scopeType: "global",
    scopeId: null,
    values,
  });

  it("unwraps the envelope on read and write", async () => {
    const read = harness(envelope({ clone_mode: "mirror" }));
    await expect(read.api.getSettings({ scopeType: "global", scopeId: null })).resolves.toEqual({
      clone_mode: "mirror",
    });

    const written = harness(envelope({}));
    const cleared = await written.api.putSettings(
      { scopeType: "repo", scopeId: 7 },
      { clone_mode: null },
    );
    expect(cleared).toEqual({});
    expect(written.calls[0]).toMatchObject({
      url: "/api/settings/repo/7",
      method: "PUT",
      body: { clone_mode: null },
    });
  });

  it("returns only the explanation from effective-settings", async () => {
    const { api, calls } = harness({
      repoId: 3,
      settings: { clone_mode: "bare" },
      explanation: { clone_mode: { value: "bare", source: "default", sourceId: null } },
    });
    const explained = await api.getEffectiveSettings(3);
    expect(explained).toEqual({
      clone_mode: { value: "bare", source: "default", sourceId: null },
    });
    expect(calls[0]?.url).toBe("/api/repos/3/effective-settings");
  });
});

describe("account syncs", () => {
  const sync = {
    id: 1,
    forgeId: 1,
    accountId: 2,
    source: "owned",
    namespace: null,
    topN: null,
    windowDays: null,
    visibility: "all",
    enabled: true,
    intervalMinutes: 360,
    nextRunAt: null,
    lastRunAt: null,
    lastError: null,
    reposDiscovered: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };

  it("unwraps the rows envelope on list", async () => {
    const { api } = harness({ rows: [sync] });
    await expect(api.listAccountSyncs()).resolves.toEqual([sync]);
  });

  it("creates, updates, runs and deletes", async () => {
    const created = harness(sync);
    await created.api.createAccountSync({ accountId: 2, source: "starred" });
    expect(created.calls[0]).toMatchObject({
      url: "/api/account-syncs",
      method: "POST",
      body: { accountId: 2, source: "starred" },
    });

    const patched = harness({ ...sync, enabled: false });
    await patched.api.updateAccountSync(1, { enabled: false });
    expect(patched.calls[0]).toMatchObject({ url: "/api/account-syncs/1", method: "PATCH" });

    const ran = harness({});
    await ran.api.runAccountSync(1);
    expect(ran.calls[0]).toMatchObject({ url: "/api/account-syncs/1/run", method: "POST" });

    const removed = harness(null, 204);
    await removed.api.deleteAccountSync(1);
    expect(removed.calls[0]).toMatchObject({ url: "/api/account-syncs/1", method: "DELETE" });
  });
});

describe("custom scripts", () => {
  const script = makeScript();
  const run = makeScriptRun({
    plan: makeScriptPlan({
      add: [{ url: "https://github.com/nodejs/node", paused: false, settings: {} }],
      update: [
        {
          repoId: 4,
          url: "https://github.com/a/b",
          changes: [{ field: "paused", from: false, to: true }],
        },
      ],
      remove: [{ repoId: 5, url: "https://github.com/c/d", diskUsageBytes: null }],
      skipped: [{ ref: "nope", reason: "Not a repository URL." }],
      removeIgnored: 1,
    }),
  });

  it("unwraps the rows envelope on list", async () => {
    const { api, calls } = harness({ rows: [script] });
    await expect(api.listScripts()).resolves.toEqual([script]);
    expect(calls[0]).toMatchObject({ url: "/api/scripts", method: "GET" });
  });

  it("reads the editor reference", async () => {
    const body = {
      types: "interface AmberRepo {}",
      template: "export default () => {}",
      timeoutSeconds: 60,
      nodeVersion: "26.5.0",
      memoryMb: 256,
    };
    const { api, calls } = harness(body);
    await expect(api.getScriptReference()).resolves.toEqual(body);
    expect(calls[0]?.url).toBe("/api/scripts/reference");
  });

  it("checks code without saving, as a script when it has an id", async () => {
    const { api, calls } = harness({ diagnostics: [], run: { ...run, id: null } });
    const check = await api.checkScript({ code: "x", scriptId: 3, removeEnabled: true });
    expect(check.run?.id).toBeNull();
    expect(check.run?.plan?.removeIgnored).toBe(1);
    expect(calls[0]).toMatchObject({
      url: "/api/scripts/check",
      method: "POST",
      body: { code: "x", scriptId: 3, removeEnabled: true },
    });
  });

  it("reads a check that found errors and so ran nothing", async () => {
    const { api } = harness({
      diagnostics: [{ line: 2, column: 5, message: "Cannot find name 'x'." }],
      run: null,
    });
    await expect(api.checkScript({ code: "x" })).resolves.toMatchObject({
      diagnostics: [{ line: 2, column: 5 }],
      run: null,
    });
  });

  it("creates and updates, answering with the script and its dry run", async () => {
    const created = harness({ script, check: { diagnostics: [], run } }, 201);
    const input = {
      name: "Node mirrors",
      code: "export default () => {}",
      intervalMinutes: 60,
      enabled: false,
      removeEnabled: false,
    };
    await expect(created.api.createScript(input)).resolves.toMatchObject({
      script: { uid: script.uid },
      check: { run: { dryRun: true } },
    });
    expect(created.calls[0]).toMatchObject({ url: "/api/scripts", method: "POST", body: input });

    // A rename changes nothing a dry run depends on, so there is no check.
    const patched = harness({ script: { ...script, name: "Renamed" }, check: null });
    await expect(patched.api.updateScript(1, { name: "Renamed" })).resolves.toMatchObject({
      check: null,
    });
    expect(patched.calls[0]).toMatchObject({
      url: "/api/scripts/1",
      method: "PATCH",
      body: { name: "Renamed" },
    });
  });

  it("keeps the diagnostics of a refused save on the error", async () => {
    const diagnostics = [{ line: 1, column: 1, message: "Unexpected token" }];
    const { api } = harness(
      {
        error: "invalid",
        message: "The script has errors, so it was not saved.",
        details: { diagnostics },
      },
      400,
    );
    const error = (await api
      .updateScript(1, { code: "(" })
      .catch((cause: unknown) => cause)) as ApiClientError;
    expect(error.problem).toBe("invalid");
    expect(error.status).toBe(400);
    expect(error.details).toEqual({ diagnostics });
  });

  it("runs for real or dry, and says so in the body", async () => {
    const real = harness(
      makeScriptRun({
        trigger: "manual",
        dryRun: false,
        applied: { added: 1, updated: 0, removed: 0, failed: [{ ref: "u", reason: "r" }] },
      }),
    );
    await expect(real.api.runScript(1, false)).resolves.toMatchObject({
      applied: { added: 1, failed: [{ ref: "u" }] },
    });
    expect(real.calls[0]).toMatchObject({
      url: "/api/scripts/1/run",
      method: "POST",
      body: { dryRun: false },
    });

    const dry = harness(run);
    await dry.api.runScript(1, true);
    expect(dry.calls[0]?.body).toEqual({ dryRun: true });

    const busy = harness({ error: "conflict", message: "This script is already running." }, 409);
    await expect(busy.api.runScript(1, false)).rejects.toMatchObject({
      status: 409,
      problem: "conflict",
    });
  });

  it("lists runs and deletes", async () => {
    const runs = harness({ rows: [run] });
    await expect(runs.api.listScriptRuns(1)).resolves.toHaveLength(1);
    expect(runs.calls[0]?.url).toBe("/api/scripts/1/runs");

    const removed = harness(null, 204);
    await removed.api.deleteScript(1);
    expect(removed.calls[0]).toMatchObject({ url: "/api/scripts/1", method: "DELETE" });
  });
});

describe("fork backup", () => {
  it("reads, changes and runs one repository's fork backup", async () => {
    const state = makeForkSyncState({ forkSync: makeForkSync() });
    const read = harness(state);
    await expect(read.api.getForkSync(42)).resolves.toEqual(state);
    expect(read.calls[0]).toMatchObject({ url: "/api/repos/42/fork-sync", method: "GET" });

    const changed = harness(state);
    await changed.api.updateForkSync(42, { enabled: true, maxForks: 10 });
    expect(changed.calls[0]).toMatchObject({
      url: "/api/repos/42/fork-sync",
      method: "PUT",
      body: { enabled: true, maxForks: 10 },
    });

    const result = {
      state,
      found: 3,
      added: 2,
      alreadyBackedUp: 1,
      overLimit: 0,
      truncated: false,
      error: null,
    };
    const ran = harness(result);
    await expect(ran.api.runForkSync(42)).resolves.toEqual(result);
    expect(ran.calls[0]).toMatchObject({ url: "/api/repos/42/fork-sync/run", method: "POST" });
  });

  it("surfaces the refusal for a fork", async () => {
    const refused = harness(
      {
        error: "conflict",
        message: "This repository is a fork.",
        details: { reason: "repo_is_fork" },
      },
      409,
    );
    await expect(refused.api.updateForkSync(42, { enabled: true })).rejects.toMatchObject({
      status: 409,
      problem: "conflict",
    });
  });
});

describe("git remote", () => {
  it("reads the caller's own state without a password", async () => {
    const { api, calls } = harness(GIT_REMOTE);
    const config = await api.getGitRemote();
    expect(Object.keys(config)).not.toContain("password");
    expect(config.hasPassword).toBe(true);
    expect(calls[0]).toMatchObject({ url: "/api/git-remote", method: "GET" });
  });

  it("returns the one-time password on rotate only", async () => {
    const rotated = harness({ ...GIT_REMOTE, password: "fresh" });
    await expect(rotated.api.rotateGitRemote()).resolves.toMatchObject({ password: "fresh" });
    expect(rotated.calls[0]).toMatchObject({ url: "/api/git-remote/rotate", method: "POST" });
  });

  it("refuses a rotate answer that carries no password", async () => {
    const { api } = harness(GIT_REMOTE);
    await expect(api.rotateGitRemote()).rejects.toMatchObject({ problem: "invalid_response" });
  });

  it("revokes the caller's password", async () => {
    const { api, calls } = harness({ ...GIT_REMOTE, hasPassword: false });
    await expect(api.revokeGitRemote()).resolves.toMatchObject({ hasPassword: false });
    expect(calls[0]).toMatchObject({ url: "/api/git-remote/revoke", method: "POST" });
  });

  it("flips the kill switch both ways without a password", async () => {
    const on = harness(GIT_REMOTE);
    await expect(on.api.enableGitRemote()).resolves.toMatchObject({ enabled: true });
    expect(on.calls[0]).toMatchObject({ url: "/api/git-remote/enable", method: "POST" });

    const off = harness({ ...GIT_REMOTE, enabled: false });
    await expect(off.api.disableGitRemote()).resolves.toMatchObject({ enabled: false });
    expect(off.calls[0]?.url).toBe("/api/git-remote/disable");
  });
});

describe("identity and users", () => {
  it("reads /api/me", async () => {
    const { api, calls } = harness(makeMe());
    await expect(api.me()).resolves.toMatchObject({ isAdmin: true, email: "admin@example.com" });
    expect(calls[0]).toMatchObject({ url: "/api/me", method: "GET" });
  });

  it("unwraps the user list", async () => {
    const { api, calls } = harness({ rows: [makeUserRow()] });
    const rows = await api.listUsers();
    expect(rows).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/users");
  });

  it("patches a user with permissions and a cap", async () => {
    const { api, calls } = harness(makeUserRow({ storageCapBytes: 1024 }));
    await api.updateUser(2, { permissions: { import_private: true }, storageCapBytes: 1024 });
    expect(calls[0]).toMatchObject({
      url: "/api/users/2",
      method: "PATCH",
      body: { permissions: { import_private: true }, storageCapBytes: 1024 },
    });
  });

  it("refreshes the policy, adopts repos and revokes a git password", async () => {
    const refresh = harness({
      ok: true,
      error: null,
      policy: makeMe().policy,
      changes: { created: 1, removed: 0, restored: 0 },
    });
    await expect(refresh.api.refreshUsers()).resolves.toMatchObject({ ok: true });
    expect(refresh.calls[0]).toMatchObject({ url: "/api/users/refresh", method: "POST" });

    const adopt = harness({ userId: 2, adopted: 3 });
    await expect(adopt.api.adoptUserRepos(2)).resolves.toEqual({ userId: 2, adopted: 3 });
    expect(adopt.calls[0]).toMatchObject({ url: "/api/users/2/adopt-repos", method: "POST" });

    const revoke = harness(makeUserRow());
    await revoke.api.revokeUserGit(2);
    expect(revoke.calls[0]).toMatchObject({ url: "/api/users/2/revoke-git", method: "POST" });
  });
});

describe("403 forbidden", () => {
  it("reads as one clear message that names the missing permission", async () => {
    const { api } = harness(
      { error: "forbidden", message: "nope", details: { permission: "import" } },
      403,
    );
    const error = (await api.listUsers().catch((cause: unknown) => cause)) as ApiClientError;
    expect(error.problem).toBe("forbidden");
    expect(error.message).toContain("You do not have permission");
    expect(error.message).toContain("Import");
  });

  it("says so when the route is admin only", async () => {
    const { api } = harness(
      { error: "forbidden", message: "nope", details: { requires: "admin" } },
      403,
    );
    const error = (await api.listUsers().catch((cause: unknown) => cause)) as ApiClientError;
    expect(error.message).toBe("Only the Amber admin can do that.");
  });

  it("keeps not_a_user and policy_unavailable as their own problems", async () => {
    const denied = harness({ error: "not_a_user", message: "no" }, 403);
    await expect(denied.api.me()).rejects.toMatchObject({ problem: "not_a_user", status: 403 });
    const down = harness({ error: "policy_unavailable", message: "later" }, 503);
    await expect(down.api.me()).rejects.toMatchObject({ problem: "policy_unavailable" });
  });
});

describe("export and file streaming", () => {
  it("builds export urls for every kind and format", () => {
    const { api } = harness({});
    expect(api.exportUrl(5, "source", "zip")).toBe("/api/repos/5/export/source.zip");
    expect(api.exportUrl(5, "gitdir", "tar.gz")).toBe("/api/repos/5/export/gitdir.tar.gz");
    expect(api.exportUrl(5, "gitdir", "7z")).toBe("/api/repos/5/export/gitdir.7z");
  });

  it("downloads an export as a blob so the auth cookie is carried", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(url);
      return new Response(new Blob(["zip-bytes"]), { status: 200 });
    });
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const blob = await api.downloadExport(5, "source", "zip");
    expect(blob.size).toBeGreaterThan(0);
    expect(calls[0]).toBe("/api/repos/5/export/source.zip");
  });

  it("passes a revision to a source export", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(url);
      return new Response(new Blob(["zip-bytes"]), { status: 200 });
    });
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await api.downloadExport(5, "source", "zip", "a".repeat(40));
    expect(calls[0]).toBe(`/api/repos/5/export/source.zip?ref=${"a".repeat(40)}`);
  });

  it("pages the file manifest and streams one blob", async () => {
    const tree = harness({
      ref: "abc123",
      rows: [{ path: "README.md", mode: "100644", size: 12, oid: "def456" }],
      total: 1,
      page: 1,
      perPage: 200,
    });
    const manifest = await tree.api.listTree(5, { ref: "main", page: 1, perPage: 200 });
    expect(manifest.ref).toBe("abc123");
    expect(tree.calls[0]?.url).toBe("/api/repos/5/tree?ref=main&page=1&perPage=200");

    const fetchImpl = vi.fn(async () => new Response(new Blob(["file"]), { status: 200 }));
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(api.getBlob(5, "README.md", "main")).resolves.toBeInstanceOf(Blob);
  });

  it("points the event stream at the SSE endpoint", () => {
    const { api } = harness({});
    expect(api.eventsUrl()).toBe("/api/events");
  });
});

describe("base url", () => {
  it("prefixes every path, so a test or an embed can point elsewhere", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify(makeStatus()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const api = createApiClient({
      baseUrl: "http://amber.test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await api.status();
    expect(calls[0]).toBe("http://amber.test/api/status");
    expect(api.eventsUrl()).toBe("http://amber.test/api/events");
  });
});

describe("browse", () => {
  const OID = "a".repeat(40);

  it("lists refs, defaulting to nothing in the query", async () => {
    const body = {
      head: { oid: OID, kind: "branch", name: "main" },
      branchCount: 1,
      tagCount: 0,
      rows: [{ kind: "branch", name: "main", oid: OID }],
      truncated: false,
      shallow: true,
    };
    const plain = harness(body);
    await expect(plain.api.browseRefs(5)).resolves.toMatchObject({ shallow: true, branchCount: 1 });
    expect(plain.calls[0]).toMatchObject({ url: "/api/repos/5/browse/refs", method: "GET" });

    const filtered = harness(body);
    await filtered.api.browseRefs(5, { kind: "tag", q: "v1", limit: 20 });
    expect(filtered.calls[0]?.url).toBe("/api/repos/5/browse/refs?kind=tag&q=v1&limit=20");
  });

  it("resolves free text, encoding it", async () => {
    const { api, calls } = harness({ oid: OID, kind: "branch", name: "feat/x y" });
    await expect(api.browseResolve(5, "feat/x y")).resolves.toMatchObject({ oid: OID });
    expect(calls[0]?.url).toBe("/api/repos/5/browse/resolve?rev=feat%2Fx+y");
  });

  it("reads a directory and a file from the same endpoint", async () => {
    const tree = harness({
      type: "tree",
      commit: OID,
      path: "src",
      entries: [
        { name: "a.ts", path: "src/a.ts", type: "blob", mode: "100644", oid: "b1", size: 3 },
      ],
      truncated: false,
    });
    await expect(tree.api.browseContents(5, OID, "src")).resolves.toMatchObject({ type: "tree" });
    expect(tree.calls[0]?.url).toBe(`/api/repos/5/browse/contents?rev=${OID}&path=src`);

    const root = harness({ type: "tree", commit: OID, path: "", entries: [], truncated: false });
    await root.api.browseContents(5, OID);
    expect(root.calls[0]?.url).toBe(`/api/repos/5/browse/contents?rev=${OID}`);

    const blob = harness({
      type: "blob",
      commit: OID,
      path: "a.md",
      name: "a.md",
      oid: "b2",
      mode: "100644",
      size: 4,
      view: "markdown",
      text: "# hi",
      tooLarge: false,
      symlink: false,
      lfsPointer: false,
    });
    await expect(blob.api.browseContents(5, OID, "a.md")).resolves.toMatchObject({
      type: "blob",
      view: "markdown",
    });
  });

  it("pages commits, optionally for one path", async () => {
    const commit = {
      oid: OID,
      parents: [],
      authorName: "A",
      authorEmail: "a@example.com",
      authorDate: 1,
      committerName: "A",
      committerEmail: "a@example.com",
      committerDate: 1,
      subject: "init",
    };
    const { api, calls } = harness({ rows: [commit], next: null });
    await expect(api.browseCommits(5, { rev: OID })).resolves.toMatchObject({ next: null });
    await api.browseCommits(5, { rev: OID, path: "src/a.ts", limit: 10, skip: 30 });
    expect(calls[0]?.url).toBe(`/api/repos/5/browse/commits?rev=${OID}`);
    expect(calls[1]?.url).toBe(
      `/api/repos/5/browse/commits?rev=${OID}&path=src%2Fa.ts&limit=10&skip=30`,
    );
  });

  it("reads the offset of the next page as a number", async () => {
    const { api } = harness({ rows: [], next: 30 });
    await expect(api.browseCommits(5, { rev: OID })).resolves.toMatchObject({ next: 30 });
  });

  it("reads one commit with its diff", async () => {
    const { api, calls } = harness({
      oid: OID,
      parents: [],
      authorName: "A",
      authorEmail: "a@example.com",
      authorDate: 1,
      committerName: "A",
      committerEmail: "a@example.com",
      committerDate: 1,
      subject: "init",
      body: "",
      files: [
        {
          path: "a.ts",
          oldPath: null,
          status: "added",
          additions: 1,
          deletions: 0,
          binary: false,
          patch: "@@ -0,0 +1 @@\n+x\n",
          truncated: false,
        },
      ],
      filesChanged: 1,
      additions: 1,
      deletions: 0,
      filesTruncated: false,
      missingParents: false,
    });
    await expect(api.browseCommit(5, OID)).resolves.toMatchObject({ filesChanged: 1 });
    expect(calls[0]?.url).toBe(`/api/repos/5/browse/commit?rev=${OID}`);
  });

  it("builds raw urls for download and for inline images", () => {
    const { api } = harness({});
    expect(api.browseRawUrl(5, OID, "dir/a b.png")).toBe(
      `/api/repos/5/browse/raw?rev=${OID}&path=dir%2Fa+b.png`,
    );
    expect(api.browseRawUrl(5, OID, "a.png", true)).toBe(
      `/api/repos/5/browse/raw?rev=${OID}&path=a.png&inline=1`,
    );
  });

  it("surfaces a 404 and a 409 with their status", async () => {
    const missing = harness({ error: "not_found", message: "No such ref" }, 404);
    await expect(missing.api.browseResolve(5, "nope")).rejects.toMatchObject({
      status: 404,
      problem: "not_found",
    });
    const cold = harness({ error: "not_backed_up", message: "Not backed up yet" }, 409);
    await expect(cold.api.browseRefs(5)).rejects.toMatchObject({
      status: 409,
      problem: "not_backed_up",
    });
  });
});
