import { vi } from "vitest";
import {
  allPermissions,
  defaultPermissions,
  type Account,
  type Forge,
  type ForkSync,
  type ForkSyncState,
  type GitRemoteMe,
  type Me,
  type Permissions,
  type Script,
  type ScriptPlan,
  type ScriptRun,
  type Status,
  type SyncRun,
  type UserRow,
} from "@amber/shared";
import type { ApiClient } from "../../src/api/client.ts";
import type { AccountSyncRow, RepoRow } from "../../src/api/types.ts";

/** A fully stubbed ApiClient. Every method resolves to an empty-ish value. */
export function stubApi(overrides: Partial<ApiClient> = {}): ApiClient {
  const base = {
    baseUrl: "",
    request: vi.fn().mockResolvedValue(undefined),
    health: vi.fn().mockResolvedValue({ ok: true, version: "test" }),
    status: vi.fn().mockResolvedValue(makeStatus()),
    listForges: vi.fn().mockResolvedValue([]),
    createForge: vi.fn(),
    updateForge: vi.fn(),
    deleteForge: vi.fn().mockResolvedValue(undefined),
    listAccounts: vi.fn().mockResolvedValue([]),
    createAccount: vi.fn(),
    updateAccount: vi.fn(),
    deleteAccount: vi.fn().mockResolvedValue(undefined),
    setDefaultAccount: vi.fn(),
    previewImport: vi.fn(),
    commitImport: vi.fn(),
    listRepos: vi.fn().mockResolvedValue({ rows: [], total: 0, page: 1, perPage: 50 }),
    getRepo: vi.fn(),
    updateRepo: vi.fn(),
    deleteRepo: vi.fn().mockResolvedValue(undefined),
    syncRepo: vi.fn().mockResolvedValue(undefined),
    listRuns: vi.fn().mockResolvedValue({ rows: [], total: 0, page: 1, perPage: 20 }),
    bulkRepos: vi
      .fn()
      .mockResolvedValue({ action: "pause", requested: 0, affected: 0, ids: [], missing: [] }),
    getSettings: vi.fn().mockResolvedValue({}),
    putSettings: vi.fn().mockResolvedValue({}),
    getEffectiveSettings: vi.fn().mockResolvedValue({}),
    listAccountSyncs: vi.fn().mockResolvedValue([]),
    createAccountSync: vi.fn(),
    updateAccountSync: vi.fn(),
    deleteAccountSync: vi.fn().mockResolvedValue(undefined),
    runAccountSync: vi.fn().mockResolvedValue(undefined),
    listScripts: vi.fn().mockResolvedValue([]),
    getScriptReference: vi.fn().mockResolvedValue({
      types: "interface AmberRepo {}",
      template: "export default async function (mine, context) {}\n",
      timeoutSeconds: 60,
      nodeVersion: "26.5.0",
      memoryMb: 256,
    }),
    checkScript: vi.fn().mockResolvedValue({ diagnostics: [], run: makeScriptRun() }),
    createScript: vi.fn(),
    updateScript: vi.fn(),
    deleteScript: vi.fn().mockResolvedValue(undefined),
    runScript: vi.fn().mockResolvedValue(makeScriptRun()),
    listScriptRuns: vi.fn().mockResolvedValue([]),
    getForkSync: vi.fn().mockResolvedValue(makeForkSyncState()),
    updateForkSync: vi.fn().mockResolvedValue(makeForkSyncState()),
    runForkSync: vi.fn(),
    getGitRemote: vi.fn().mockResolvedValue(makeGitRemote()),
    enableGitRemote: vi.fn(),
    rotateGitRemote: vi.fn(),
    revokeGitRemote: vi.fn(),
    disableGitRemote: vi.fn(),
    me: vi.fn().mockResolvedValue(makeMe()),
    listUsers: vi.fn().mockResolvedValue([]),
    updateUser: vi.fn(),
    refreshUsers: vi.fn(),
    adoptUserRepos: vi.fn(),
    revokeUserGit: vi.fn(),
    exportUrl: vi.fn().mockReturnValue("/api/repos/1/export/source.zip"),
    downloadExport: vi.fn(),
    listTree: vi.fn().mockResolvedValue({ rows: [], total: 0, page: 1, perPage: 200 }),
    getBlob: vi.fn(),
    eventsUrl: vi.fn().mockReturnValue("/api/events"),
    getPush: vi.fn().mockResolvedValue({ publicKey: "BPublicKey", devices: [] }),
    subscribePush: vi.fn().mockResolvedValue(undefined),
    unsubscribePush: vi.fn().mockResolvedValue(undefined),
    testPush: vi.fn().mockResolvedValue({ sent: 1, failed: 0 }),
  };
  return { ...base, ...overrides } as unknown as ApiClient;
}

export function makeStatus(overrides: Partial<Status> = {}): Status {
  return {
    version: "0.1.0-test",
    insecureMode: false,
    queueDepth: 0,
    activeSyncs: 0,
    totalRepos: 0,
    goneRepos: 0,
    totalDiskUsageBytes: 0,
    breakerOpen: false,
    ...overrides,
  };
}

export function makeForge(overrides: Partial<Forge> = {}): Forge {
  return {
    id: 1,
    protocol: "https",
    host: "github.com",
    port: null,
    kind: "github",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 1,
    forgeId: 1,
    username: "pmaxhogan",
    hasSecret: true,
    isDefault: true,
    lastUsedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function makeRepo(overrides: Partial<RepoRow> = {}): RepoRow {
  return {
    id: 1,
    forgeId: 1,
    path: "nodejs/node",
    displayName: "node",
    slug: "nodejs-node-a1b2c3d4",
    mine: true,
    shortId: "a1b2c3d4",
    accountOverrideId: null,
    forceAnonymous: false,
    managedByAccountSyncId: null,
    origin: "manual",
    state: "active",
    nextSyncAt: 1_700_000_600_000,
    consecutiveFailures: 0,
    lastSyncAt: 1_700_000_000_000,
    lastSuccessAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_000_000,
    goneAt: null,
    forkParent: null,
    ownerGone: null,
    stars: null,
    starsCheckedAt: null,
    lastError: null,
    diskUsageBytes: 1_048_576,
    defaultBranch: "main",
    lastFetchHead: "abc1234",
    createdAt: 1_690_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function makeRun(overrides: Partial<SyncRun> = {}): SyncRun {
  return {
    id: 1,
    repoId: 1,
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_004_000,
    outcome: "success",
    error: null,
    errorKind: null,
    bytesFetched: 2048,
    durationMs: 4000,
    refsChanged: 3,
    paranoidArchived: 0,
    stars: null,
    ...overrides,
  };
}

export function makeAccountSync(overrides: Partial<AccountSyncRow> = {}): AccountSyncRow {
  return {
    id: 1,
    forgeId: 1,
    accountId: 1,
    source: "owned",
    namespace: null,
    topN: null,
    windowDays: null,
    visibility: "all",
    enabled: true,
    intervalMinutes: 360,
    nextRunAt: 1_700_000_600_000,
    lastRunAt: 1_700_000_000_000,
    lastError: null,
    reposDiscovered: 12,
    createdAt: 1_690_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function makeScript(overrides: Partial<Script> = {}): Script {
  return {
    id: 1,
    uid: "k3j9x0abcd12",
    name: "Node mirrors",
    code: "export default async function () {}\n",
    enabled: false,
    removeEnabled: false,
    intervalMinutes: 1440,
    nextRunAt: null,
    lastRunAt: 1_700_000_000_000,
    lastError: null,
    repoCount: 3,
    createdAt: 1_690_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function makeForkSync(overrides: Partial<ForkSync> = {}): ForkSync {
  return {
    repoId: 42,
    enabled: true,
    intervalMinutes: 1440,
    maxForks: 1000,
    nextRunAt: 1_700_086_400_000,
    lastRunAt: 1_700_000_000_000,
    lastError: null,
    forksFound: 12,
    truncated: false,
    reposAdded: 11,
    createdAt: 1_690_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

/** A repository that may have fork backup, never set up, unless overridden. */
export function makeForkSyncState(overrides: Partial<ForkSyncState> = {}): ForkSyncState {
  return {
    forkSync: null,
    eligibility: { status: "eligible", message: null },
    running: false,
    ...overrides,
  };
}

export function makeScriptPlan(overrides: Partial<ScriptPlan> = {}): ScriptPlan {
  return {
    add: [],
    update: [],
    remove: [],
    unchanged: 0,
    skipped: [],
    removeIgnored: 0,
    ...overrides,
  };
}

/** A successful dry run that would change nothing, unless overridden. */
export function makeScriptRun(overrides: Partial<ScriptRun> = {}): ScriptRun {
  return {
    id: 1,
    trigger: "dry_run",
    dryRun: true,
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_002_000,
    outcome: "success",
    error: null,
    logs: "",
    logsTruncated: false,
    plan: makeScriptPlan(),
    applied: null,
    ...overrides,
  };
}

export function makeGitRemote(overrides: Partial<GitRemoteMe> = {}): GitRemoteMe {
  return {
    enabled: false,
    username: "k3j9x0abcd",
    hasPassword: false,
    rotatedAt: null,
    cloneUrlTemplate: "https://k3j9x0abcd:{password}@amber.example.com/git/{slug}.git",
    ...overrides,
  };
}

/** The admin by default; pass `permissions` for a limited user (`isAdmin: false`). */
export function makeMe(
  overrides: Partial<Omit<Me, "permissions">> & { permissions?: Partial<Permissions> } = {},
): Me {
  const { permissions, ...rest } = overrides;
  const isAdmin = rest.isAdmin ?? true;
  return {
    id: 1,
    email: "admin@example.com",
    isAdmin,
    permissions: isAdmin ? allPermissions() : { ...defaultPermissions(), ...permissions },
    storage: { usedBytes: 0, capBytes: null, overCap: false },
    policy: isAdmin
      ? {
          configured: true,
          fetchedAt: 1_700_000_000_000,
          stale: false,
          editUrl: "https://dash.cloudflare.com/acct/one/access-controls/policies/pol/edit",
          lastError: null,
        }
      : null,
    ...rest,
  };
}

/** A default user: the new-user permissions, nothing more. */
export function makeUser(permissions: Partial<Permissions> = {}): Me {
  return makeMe({
    id: 2,
    email: "friend@example.com",
    isAdmin: false,
    permissions,
    storage: { usedBytes: 1_048_576, capBytes: 5 * 1024 ** 3, overCap: false },
  });
}

/** A user with every permission off. */
export function makeNobody(): Me {
  const none = Object.fromEntries(Object.keys(defaultPermissions()).map((key) => [key, false]));
  return makeUser(none as Partial<Permissions>);
}

export function makeUserRow(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: 2,
    email: "friend@example.com",
    isAdmin: false,
    permissions: defaultPermissions(),
    storageCapBytes: null,
    capBytes: 5 * 1024 ** 3,
    usedBytes: 1_048_576,
    overCap: false,
    repoCount: 3,
    removedAt: null,
    lastSeenAt: 1_700_000_000_000,
    hasGitPassword: false,
    capNotifiedAt: null,
    createdAt: 1_690_000_000_000,
    ...overrides,
  };
}
