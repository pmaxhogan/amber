import { forkSyncRunResultSchema, forkSyncStateSchema } from "@amber/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRepo } from "../../src/domain/repos.ts";
import type { AccountSyncProvider, DiscoveredFork } from "../../src/providers/types.ts";
import { createTempApp, seedForge, type TempApp } from "../helpers.ts";
import { asUser } from "../helpers/accessFixtures.ts";
import { adminOf, makeUser } from "../helpers/users.ts";

const FRIEND = "friend@example.com";

let temp: TempApp;
let forks: DiscoveredFork[];

const provider: AccountSyncProvider = {
  kind: "github",
  // eslint-disable-next-line require-yield
  async *listRepos() {
    throw new Error("not used");
  },
  async *listForks() {
    yield* forks;
  },
};

beforeEach(async () => {
  forks = [
    {
      path: "alice/tool",
      defaultBranch: "main",
      isPrivate: false,
      archived: false,
      description: null,
      isFork: true,
      forkParent: "acme/tool",
      forkCount: 0,
    },
  ];
  temp = await createTempApp(
    { INSECURE_USER_EMAILS: FRIEND },
    { forkSyncProviderFor: (kind) => (kind === "github" ? provider : undefined) },
  );
});

afterEach(async () => {
  await temp.close();
});

/** A repository the friend owns and can see, known not to be a fork. */
function seedRoot(path = "acme/tool", forkParent: string | null = null): number {
  const friend = makeUser(temp.db, FRIEND);
  const repo = createRepo(temp.db, {
    forgeId: seedForge(temp.db),
    path,
    ownerUserId: friend.id,
  });
  temp.db.run("UPDATE repos SET fork_known = 1, fork_parent = ? WHERE id = ?", forkParent, repo.id);
  return repo.id;
}

const inject = (method: "GET" | "PUT" | "POST", url: string, payload?: unknown, email?: string) =>
  temp.app.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    ...(email === undefined ? {} : { headers: asUser(email) }),
  });

describe("/api/repos/:id/fork-sync", () => {
  it("is the admin's alone, even for the owner of the repository", async () => {
    const id = seedRoot();
    const base = `/api/repos/${String(id)}/fork-sync`;
    for (const [method, url] of [
      ["GET", base],
      ["PUT", base],
      ["POST", `${base}/run`],
    ] as const) {
      const response = await inject(method, url, method === "GET" ? undefined : {}, FRIEND);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(
      temp.app.amber.routes
        .filter((route) => route.url.includes("/fork-sync"))
        .every((route) => route.authz === "admin"),
    ).toBe(true);
    expect(temp.db.get("SELECT 1 AS one FROM fork_syncs")).toBeUndefined();
  });

  it("reads, turns on, runs, and turns off", async () => {
    const id = seedRoot();
    const base = `/api/repos/${String(id)}/fork-sync`;

    const before = forkSyncStateSchema.parse((await inject("GET", base)).json());
    expect(before).toEqual({
      forkSync: null,
      eligibility: { status: "eligible", message: null },
      running: false,
    });

    const on = await inject("PUT", base, { enabled: true, maxForks: 10, intervalMinutes: 30 });
    expect(on.statusCode).toBe(200);
    expect(forkSyncStateSchema.parse(on.json()).forkSync).toMatchObject({
      enabled: true,
      maxForks: 10,
      intervalMinutes: 30,
    });

    const run = await inject("POST", `${base}/run`, {});
    expect(run.statusCode).toBe(200);
    const result = forkSyncRunResultSchema.parse(run.json());
    expect(result).toMatchObject({ found: 1, added: 1, error: null });
    const added = temp.db.get<{ owner_user_id: number }>(
      "SELECT owner_user_id FROM repos WHERE path = 'alice/tool'",
    );
    expect(added?.owner_user_id).toBe(adminOf(temp.db).id);

    const off = await inject("PUT", base, { enabled: false });
    expect(forkSyncStateSchema.parse(off.json()).forkSync).toMatchObject({
      enabled: false,
      reposAdded: 1,
    });
  });

  it("refuses a fork with 409, and a bad body or unknown repository plainly", async () => {
    const id = seedRoot("someone/tool", "acme/tool");
    const base = `/api/repos/${String(id)}/fork-sync`;

    const refused = await inject("PUT", base, { enabled: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ details: { reason: "repo_is_fork" } });

    expect((await inject("PUT", base, { maxForks: 0 })).statusCode).toBe(400);
    expect((await inject("PUT", base, { enable: true })).statusCode).toBe(400);
    expect((await inject("GET", "/api/repos/9999/fork-sync")).statusCode).toBe(404);
    expect((await inject("POST", `${base}/run`, {})).statusCode).toBe(404);
  });
});
