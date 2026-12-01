import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/db.ts";
import { DomainError } from "../src/domain/errors.ts";
import {
  createRepo,
  deleteRepo,
  FORK_SYNC_RENAMED_MESSAGE,
  updateRepo,
} from "../src/domain/repos.ts";
import { createForkSyncService, type ForkSyncService } from "../src/forkSync/service.ts";
import { createConsoleLogger } from "../src/logging.ts";
import {
  ANONYMOUS_LOOKUPS_PER_HOUR,
  STARS_ANONYMOUS_RESERVE,
  type AnonymousBudget,
} from "../src/providers/forks.ts";
import { ProviderError } from "../src/providers/http.ts";
import type {
  AccountSyncProvider,
  DiscoveredFork,
  DiscoveryContext,
  ForkLookup,
  RepoInfo,
} from "../src/providers/types.ts";
import { createTempDb, seedForge, type TempDb } from "./helpers.ts";
import { adminOf, makeUser } from "./helpers/users.ts";

const NOW = 1_800_000_000_000;

function fork(path: string, parent: string, forkCount: number | null = 0): DiscoveredFork {
  return {
    path,
    defaultBranch: "trunk",
    isPrivate: false,
    archived: false,
    description: null,
    isFork: true,
    forkParent: parent,
    forkCount,
  };
}

interface StubForge {
  tree: Record<string, DiscoveredFork[]>;
  info: Record<string, ForkLookup>;
  fail: Record<string, unknown>;
  listed: string[];
  infoAsked: string[];
  contexts: DiscoveryContext[];
}

function stubProvider(forge: StubForge): AccountSyncProvider {
  return {
    kind: "github",
    // eslint-disable-next-line require-yield
    async *listRepos() {
      throw new Error("not used");
    },
    async *listForks(context, path) {
      forge.listed.push(path);
      forge.contexts.push(context);
      const failure = forge.fail[path];
      if (failure !== undefined) {
        throw failure;
      }
      yield* forge.tree[path] ?? [];
    },
    async getRepoInfo(context, path): Promise<RepoInfo> {
      forge.infoAsked.push(path);
      forge.contexts.push(context);
      return {
        fork: forge.info[path] ?? { status: "unknown", rateLimited: false },
        isPrivate: false,
        sizeBytes: null,
        stars: null,
      };
    },
  };
}

let temp: TempDb;
let db: Db;
let forgeId: number;
let forge: StubForge;
let clock: number;
let published: { type: string; repoId: unknown }[];
let limits: { cooldowns: Map<string, number>; anonymousBudget: Map<number, AnonymousBudget> };
let service: ForkSyncService;

function build(providerFor?: (kind: string) => AccountSyncProvider | undefined): ForkSyncService {
  return createForkSyncService({
    db,
    log: createConsoleLogger("silent"),
    events: {
      publish: (type, payload = {}) => {
        published.push({ type, repoId: payload.repoId });
      },
    },
    secretKey: Buffer.alloc(32),
    now: () => clock,
    random: () => 0.5,
    providerFor: providerFor ?? ((kind) => (kind === "github" ? stubProvider(forge) : undefined)),
    decryptSecret: () => "admin-token",
    limits,
  });
}

/** A repository, owned by the admin unless said otherwise, with what is known about its forkness. */
function seedRepo(
  path: string,
  options: { owner?: number; fork?: "no" | "unknown" | string; forge?: number } = {},
): number {
  const repo = createRepo(db, {
    forgeId: options.forge ?? forgeId,
    path,
    ownerUserId: options.owner ?? adminOf(db).id,
  });
  const forkness = options.fork ?? "no";
  if (forkness === "no") {
    db.run("UPDATE repos SET fork_known = 1, fork_parent = NULL WHERE id = ?", repo.id);
  } else if (forkness !== "unknown") {
    db.run("UPDATE repos SET fork_known = 1, fork_parent = ? WHERE id = ?", forkness, repo.id);
  }
  return repo.id;
}

function giveAdminAnAccount(): number {
  return db.run(
    `INSERT INTO accounts (forge_id, username, secret_enc, is_default, owner_user_id, created_at, updated_at)
     VALUES (?, 'admin-login', ?, 1, ?, 1, 1)`,
    forgeId,
    Buffer.from("sealed"),
    adminOf(db).id,
  ).lastInsertRowid;
}

interface RepoRow {
  id: number;
  path: string;
  owner_user_id: number;
  origin: string;
  fork_sync_id: number | null;
  fork_parent: string | null;
  fork_known: number;
  is_private: number;
  visibility_checked_at: number | null;
  default_branch: string | null;
  managed_by_account_sync_id: number | null;
  account_override_id: number | null;
  next_sync_at: number | null;
}

function repoRow(path: string): RepoRow | undefined {
  return db.get<RepoRow>("SELECT * FROM repos WHERE forge_id = ? AND path = ?", forgeId, path);
}

beforeEach(() => {
  temp = createTempDb();
  db = temp.db;
  forgeId = seedForge(db);
  forge = { tree: {}, info: {}, fail: {}, listed: [], infoAsked: [], contexts: [] };
  clock = NOW;
  published = [];
  limits = { cooldowns: new Map(), anonymousBudget: new Map() };
  service = build();
});

afterEach(() => {
  temp.close();
});

describe("turning fork backup on", () => {
  it("is refused on a repository Amber knows is a fork, without asking the forge", async () => {
    const id = seedRepo("someone/tool", { fork: "acme/tool" });
    expect(service.state(id).eligibility).toMatchObject({ status: "fork" });

    await expect(service.update(id, { enabled: true })).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "repo_is_fork" },
    });
    expect(forge.infoAsked).toEqual([]);
    expect(service.state(id).forkSync).toBeNull();
  });

  it("asks the forge when it is not known, and refuses a fork it learns of", async () => {
    const id = seedRepo("someone/tool", { fork: "unknown" });
    forge.info["someone/tool"] = { status: "fork", parent: "acme/tool" };
    expect(service.state(id).eligibility.status).toBe("unknown");

    await expect(service.update(id, { enabled: true })).rejects.toMatchObject({
      details: { reason: "repo_is_fork" },
    });
    // The admin's own repository: what the admin's token learned is kept.
    expect(repoRow("someone/tool")).toMatchObject({ fork_known: 1, fork_parent: "acme/tool" });
    expect(service.state(id).eligibility.status).toBe("fork");
  });

  it("does not write a parent learned with the admin's token onto someone else's repository", async () => {
    const friend = makeUser(db, "friend@example.com");
    const id = seedRepo("someone/tool", { fork: "unknown", owner: friend.id });
    forge.info["someone/tool"] = { status: "fork", parent: "acme/tool" };

    await expect(service.update(id, { enabled: true })).rejects.toBeInstanceOf(DomainError);
    expect(repoRow("someone/tool")).toMatchObject({ fork_known: 0, fork_parent: null });
  });

  it("turns on once the forge confirms it is not a fork, due at once", async () => {
    const id = seedRepo("acme/tool", { fork: "unknown" });
    forge.info["acme/tool"] = { status: "not_fork" };

    const state = await service.update(id, { enabled: true, maxForks: 50 });

    expect(state.forkSync).toMatchObject({
      repoId: id,
      enabled: true,
      maxForks: 50,
      intervalMinutes: 1440,
      nextRunAt: NOW,
      reposAdded: 0,
    });
    expect(state.eligibility.status).toBe("eligible");
    expect(repoRow("acme/tool")).toMatchObject({ fork_known: 1, fork_parent: null });
  });

  it("refuses when the forge cannot answer, and when the forge kind has no fork listing", async () => {
    const id = seedRepo("acme/tool", { fork: "unknown" });
    await expect(service.update(id, { enabled: true })).rejects.toMatchObject({
      details: { reason: "fork_status_unknown" },
    });

    const gitea = seedForge(db, "gitea.example.com", "gitea");
    const other = seedRepo("acme/tool", { forge: gitea });
    expect(service.state(other).eligibility.status).toBe("unsupported");
    await expect(service.update(other, { enabled: true })).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("can be configured while off, and turned off again, keeping the settings", async () => {
    const id = seedRepo("acme/tool");
    await service.update(id, { intervalMinutes: 60 });
    expect(service.state(id).forkSync).toMatchObject({ enabled: false, intervalMinutes: 60 });

    await service.update(id, { enabled: true });
    const off = await service.update(id, { enabled: false });
    expect(off.forkSync).toMatchObject({ enabled: false, intervalMinutes: 60, nextRunAt: null });
  });

  it("answers 404 for a repository that does not exist", () => {
    expect(() => service.state(9999)).toThrow(DomainError);
  });
});

describe("a fork backup run", () => {
  async function enabledRoot(path = "acme/tool", maxForks?: number): Promise<number> {
    const id = seedRepo(path);
    await service.update(id, { enabled: true, ...(maxForks === undefined ? {} : { maxForks }) });
    return id;
  }

  it("adds every fork in the tree, owned by the admin, with what the listing proved", async () => {
    const friend = makeUser(db, "friend@example.com");
    const root = seedRepo("acme/tool", { owner: friend.id });
    await service.update(root, { enabled: true });
    forge.tree["acme/tool"] = [
      fork("alice/tool", "acme/tool", 1),
      { ...fork("bob/tool", "acme/tool"), isPrivate: true },
    ];
    forge.tree["alice/tool"] = [fork("carol/tool", "alice/tool")];

    const result = await service.run(root);

    expect(result).toMatchObject({ found: 3, added: 3, alreadyBackedUp: 0, error: null });
    const admin = adminOf(db).id;
    const alice = repoRow("alice/tool");
    expect(alice).toMatchObject({
      owner_user_id: admin,
      origin: "manual",
      fork_parent: "acme/tool",
      fork_known: 1,
      is_private: 0,
      visibility_checked_at: NOW,
      default_branch: "trunk",
      managed_by_account_sync_id: null,
      account_override_id: null,
    });
    expect(alice?.fork_sync_id).not.toBeNull();
    expect(repoRow("carol/tool")).toMatchObject({ fork_parent: "alice/tool" });
    expect(repoRow("bob/tool")).toMatchObject({ is_private: 1 });
    expect(result.state.forkSync).toMatchObject({
      reposAdded: 3,
      forksFound: 3,
      lastRunAt: NOW,
      lastError: null,
      truncated: false,
      // One interval on, with the jitter at its midpoint.
      nextRunAt: NOW + 1440 * 60_000,
    });
    expect(published.filter((event) => event.type === "repo.created")).toHaveLength(3);
    // The root owner is a friend, but the listing used the admin's context.
    expect(forge.contexts.every((context) => context.token === null)).toBe(true);
  });

  it("lists with the admin's own token when the admin has an account", async () => {
    giveAdminAnAccount();
    const root = await enabledRoot();
    forge.tree["acme/tool"] = [fork("alice/tool", "acme/tool")];

    await service.run(root);

    expect(forge.contexts.at(-1)).toMatchObject({ token: "admin-token", username: "admin-login" });
    expect(limits.anonymousBudget.size).toBe(0);
  });

  it("leaves a fork someone else already backs up exactly as it is", async () => {
    const friend = makeUser(db, "friend@example.com");
    const theirs = seedRepo("Alice/Tool", { owner: friend.id, fork: "unknown" });
    const root = await enabledRoot();
    forge.tree["acme/tool"] = [fork("alice/tool", "acme/tool")];

    const result = await service.run(root);

    expect(result).toMatchObject({ found: 1, added: 0, alreadyBackedUp: 1 });
    const row = db.get<RepoRow>("SELECT * FROM repos WHERE id = ?", theirs);
    expect(row).toMatchObject({ owner_user_id: friend.id, fork_sync_id: null, fork_known: 0 });
    expect(repoRow("alice/tool")).toBeUndefined();
  });

  it("never adds more rows than the cap, across runs, and says the walk was cut short", async () => {
    const root = await enabledRoot("acme/tool", 2);
    forge.tree["acme/tool"] = [
      fork("a/tool", "acme/tool"),
      fork("b/tool", "acme/tool"),
      fork("c/tool", "acme/tool"),
    ];

    const first = await service.run(root);
    expect(first).toMatchObject({ found: 2, added: 2, truncated: true, error: null });
    expect(first.state.forkSync).toMatchObject({ truncated: true, reposAdded: 2 });

    // The same walk stops at the same place, so nothing creeps past the cap.
    clock += 1000;
    const second = await service.run(root);
    expect(second).toMatchObject({ added: 0 });
    // A bigger cap adds the rest.

    await service.update(root, { maxForks: 3 });
    const third = await service.run(root);
    expect(third).toMatchObject({ found: 3, added: 1, truncated: false });
    expect(third.state.forkSync?.reposAdded).toBe(3);
  });

  it("counts forks it added that are already at the cap as over the limit", async () => {
    const root = await enabledRoot("acme/tool", 3);
    forge.tree["acme/tool"] = [fork("a/tool", "acme/tool"), fork("b/tool", "acme/tool")];
    await service.run(root);
    await service.update(root, { maxForks: 2 });
    // The tree changed: an older fork the cap now leaves no room for.
    forge.tree["acme/tool"] = [fork("z/tool", "acme/tool"), fork("a/tool", "acme/tool")];

    const result = await service.run(root);
    expect(result).toMatchObject({ added: 0, overLimit: 1 });
  });

  it("removes nothing when a fork drops out of the listing", async () => {
    const root = await enabledRoot();
    forge.tree["acme/tool"] = [fork("a/tool", "acme/tool")];
    await service.run(root);
    forge.tree["acme/tool"] = [];

    const result = await service.run(root);
    expect(result).toMatchObject({ found: 0, added: 0, error: null });
    expect(repoRow("a/tool")).toBeDefined();
  });

  it("keeps what it found before a failure, records the error and comes back within the hour", async () => {
    const root = await enabledRoot();
    forge.tree["acme/tool"] = [fork("a/tool", "acme/tool", 3), fork("b/tool", "acme/tool")];
    forge.fail["a/tool"] = new ProviderError("GitHub answered 500", {
      kind: "server",
      status: 500,
    });

    const result = await service.run(root);

    expect(result.added).toBe(2);
    expect(result.error).toMatch(/^Stopped after finding 2 forks: GitHub answered 500/);
    expect(result.state.forkSync).toMatchObject({
      lastError: result.error,
      nextRunAt: NOW + 60 * 60_000,
    });
  });

  it("cools the credential down on a rate limit and then leaves the forge alone", async () => {
    const root = await enabledRoot();
    forge.fail["acme/tool"] = new ProviderError("rate limited", { kind: "rate_limited" });

    const first = await service.run(root);
    expect(first.error).toMatch(/rate limited/);
    expect(limits.cooldowns.size).toBe(1);

    forge.listed = [];
    clock += 1000;
    const second = await service.run(root);
    expect(forge.listed).toEqual([]);
    expect(second.error).toMatch(/rate limited Amber/);
  });

  it("spends the shared anonymous allowance, leaving the reserve to the other lookups", async () => {
    const root = await enabledRoot();
    const many = Array.from({ length: 250 }, (_, index) =>
      fork(`u${String(index)}/tool`, "acme/tool"),
    );
    forge.tree["acme/tool"] = many;

    await service.run(root);
    // One listing of 250 entries is three pages.
    expect(limits.anonymousBudget.get(forgeId)?.used).toBe(3);

    limits.anonymousBudget.set(forgeId, {
      windowStart: clock,
      used: ANONYMOUS_LOOKUPS_PER_HOUR - STARS_ANONYMOUS_RESERVE,
    });
    forge.listed = [];
    const refused = await service.run(root);
    expect(forge.listed).toEqual([]);
    expect(refused.error).toMatch(/anonymous requests/);
  });

  it("refuses to walk, and turns itself off, once the root is known to be a fork", async () => {
    const root = await enabledRoot();
    db.run("UPDATE repos SET fork_parent = 'upstream/tool' WHERE id = ?", root);

    const result = await service.run(root);

    expect(forge.listed).toEqual([]);
    expect(result.error).toMatch(/fork of upstream\/tool/);
    expect(result.state.forkSync).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("is one run at a time per root", async () => {
    const root = await enabledRoot();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = build(() => ({
      ...stubProvider(forge),
      async *listForks() {
        await gate;
        yield fork("a/tool", "acme/tool");
      },
    }));
    const first = slow.run(root);
    expect(slow.state(root).running).toBe(true);
    await expect(slow.run(root)).rejects.toMatchObject({ code: "conflict" });
    release();
    await expect(first).resolves.toMatchObject({ added: 1 });
  });

  it("runs only the enabled roots that are due", async () => {
    const due = await enabledRoot("acme/one");
    const later = await enabledRoot("acme/two");
    const off = seedRepo("acme/three");
    await service.update(off, { intervalMinutes: 5 });
    db.run("UPDATE fork_syncs SET next_run_at = ? WHERE repo_id = ?", NOW + 60_000, later);

    const results = await service.runDue();
    expect(results.map((result) => result.state.forkSync?.repoId)).toEqual([due]);
  });

  it("refuses to run a root that was never set up", async () => {
    const id = seedRepo("acme/tool");
    await expect(service.run(id)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("what happens around a fork backup", () => {
  it("a rename turns it off, so the new path is checked before anything runs", async () => {
    const id = seedRepo("acme/tool");
    await service.update(id, { enabled: true });

    updateRepo(db, id, { path: "acme/renamed" });

    expect(service.state(id).forkSync).toMatchObject({
      enabled: false,
      nextRunAt: null,
      lastError: FORK_SYNC_RENAMED_MESSAGE,
    });
    // What Amber knew was about the old path, so it is forgotten.
    expect(repoRow("acme/renamed")).toMatchObject({ fork_known: 0, fork_parent: null });
    expect(service.state(id).eligibility.status).toBe("unknown");
  });

  it("checks a renamed root's new path, so a rename cannot point it at a fork", async () => {
    const id = seedRepo("acme/tool");
    await service.update(id, { enabled: true });
    updateRepo(db, id, { path: "someone/tool" });
    forge.info["someone/tool"] = { status: "fork", parent: "acme/tool" };
    forge.tree["someone/tool"] = [fork("x/tool", "someone/tool")];

    await expect(service.update(id, { enabled: true })).rejects.toMatchObject({
      details: { reason: "repo_is_fork" },
    });
    expect(forge.infoAsked).toEqual(["someone/tool"]);

    // Nor does a run on the switched-off row walk the fork's network.
    const result = await service.run(id);
    expect(forge.listed).toEqual([]);
    expect(result.error).toMatch(/fork of acme\/tool/);
    expect(repoRow("x/tool")).toBeUndefined();
  });

  it("lets a fork renamed to a repository that is not one be turned on", async () => {
    const id = seedRepo("someone/tool", { fork: "acme/tool" });
    updateRepo(db, id, { path: "acme/tool" });
    forge.info["acme/tool"] = { status: "not_fork" };

    const state = await service.update(id, { enabled: true });
    expect(state.forkSync?.enabled).toBe(true);
  });

  it("deleting the root keeps every fork it added, as ordinary repositories", async () => {
    const id = seedRepo("acme/tool");
    await service.update(id, { enabled: true });
    forge.tree["acme/tool"] = [fork("a/tool", "acme/tool")];
    await service.run(id);

    await deleteRepo(db, id);

    expect(db.get("SELECT 1 AS one FROM fork_syncs")).toBeUndefined();
    expect(repoRow("a/tool")).toMatchObject({ fork_sync_id: null });
  });

  it("a root deleted while its forks were being listed adds nothing", async () => {
    const id = seedRepo("acme/tool");
    await service.update(id, { enabled: true });
    const racing = build(() => ({
      ...stubProvider(forge),
      async *listForks() {
        db.run("DELETE FROM repos WHERE id = ?", id);
        yield fork("a/tool", "acme/tool");
      },
    }));

    await expect(racing.run(id)).rejects.toMatchObject({ code: "not_found" });
    expect(repoRow("a/tool")).toBeUndefined();
  });
});
