import {
  scriptCheckSchema,
  scriptListResponseSchema,
  scriptReferenceSchema,
  scriptRunListResponseSchema,
  scriptRunSchema,
  scriptSaveResponseSchema,
  scriptSchema,
} from "@amber/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTempApp, type TempApp } from "../helpers.ts";
import { asUser } from "../helpers/accessFixtures.ts";

const FRIEND = "friend@example.com";
const CODE = "export default () => ({ upsert: [] });";

let temp: TempApp;
/** What the stand-in sandbox returns as the script's output. */
let output: unknown;

beforeEach(async () => {
  output = { upsert: ["https://github.com/nodejs/node"] };
  temp = await createTempApp(
    { INSECURE_USER_EMAILS: FRIEND },
    {
      scriptSandbox: async () => ({
        ok: true,
        result: output,
        error: null,
        logs: "ran\n",
        logsTruncated: false,
        durationMs: 1,
      }),
    },
  );
});

afterEach(async () => {
  await temp.close();
});

const post = (url: string, payload: unknown = {}) =>
  temp.app.inject({ method: "POST", url, payload: payload as Record<string, unknown> });

async function create(extra: Record<string, unknown> = {}) {
  const response = await post("/api/scripts", { name: "Wanted", code: CODE, ...extra });
  expect(response.statusCode).toBe(201);
  return scriptSaveResponseSchema.parse(response.json());
}

describe("/api/scripts", () => {
  it("is the admin's alone, every route of it", async () => {
    const { script } = await create();
    const calls: [string, string][] = [
      ["GET", "/api/scripts"],
      ["GET", "/api/scripts/reference"],
      ["POST", "/api/scripts"],
      ["POST", "/api/scripts/check"],
      ["GET", `/api/scripts/${String(script.id)}`],
      ["PATCH", `/api/scripts/${String(script.id)}`],
      ["DELETE", `/api/scripts/${String(script.id)}`],
      ["POST", `/api/scripts/${String(script.id)}/run`],
      ["GET", `/api/scripts/${String(script.id)}/runs`],
    ];
    for (const [method, url] of calls) {
      const response = await temp.app.inject({
        method: method as "GET",
        url,
        headers: asUser(FRIEND),
        ...(method === "GET" || method === "DELETE" ? {} : { payload: {} }),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(
      temp.app.amber.routes
        .filter((route) => route.url.startsWith("/api/scripts"))
        .every((route) => route.authz === "admin"),
    ).toBe(true);
    // Nothing a friend sent changed anything.
    expect(temp.app.amber.scripts.list()).toHaveLength(1);
  });

  it("creates with safe defaults and answers with the dry run", async () => {
    const { script, check } = await create();
    expect(script).toMatchObject({
      name: "Wanted",
      enabled: false,
      removeEnabled: false,
      intervalMinutes: 1440,
      repoCount: 0,
    });
    expect(check?.run).toMatchObject({ dryRun: true, outcome: "success", logs: "ran\n" });
    expect(check?.run?.plan?.add).toHaveLength(1);
    expect(temp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM repos")?.n).toBe(0);

    const list = scriptListResponseSchema.parse((await temp.app.inject("/api/scripts")).json());
    expect(list.rows.map((row) => row.uid)).toEqual([script.uid]);
    const one = await temp.app.inject(`/api/scripts/${String(script.id)}`);
    expect(scriptSchema.parse(one.json()).code).toBe(CODE);
  });

  it("refuses code with errors as a 400 that carries the diagnostics", async () => {
    const response = await post("/api/scripts", { name: "Broken", code: "export const x = 1;" });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "invalid",
      details: { diagnostics: [{ line: 1, column: 1, message: expect.any(String) }] },
    });
    expect(temp.app.amber.scripts.list()).toEqual([]);
  });

  it("validates the body", async () => {
    expect((await post("/api/scripts", { name: "", code: CODE })).statusCode).toBe(400);
    expect(
      (await post("/api/scripts", { name: "x", code: CODE, intervalMinutes: 0 })).statusCode,
    ).toBe(400);
    expect((await post("/api/scripts", { name: "x", code: CODE, uid: "mine" })).statusCode).toBe(
      400,
    );
    expect((await post("/api/scripts/check", {})).statusCode).toBe(400);
  });

  it("checks without saving", async () => {
    const clean = scriptCheckSchema.parse(
      (await post("/api/scripts/check", { code: CODE })).json(),
    );
    expect(clean.diagnostics).toEqual([]);
    expect(clean.run).toMatchObject({ id: null, dryRun: true });
    const broken = scriptCheckSchema.parse(
      (await post("/api/scripts/check", { code: "export default 1;" })).json(),
    );
    expect(broken.diagnostics.length).toBeGreaterThan(0);
    expect(broken.run).toBeNull();
    expect(temp.app.amber.scripts.list()).toEqual([]);
  });

  it("runs for real, records the run, and removes only with the switch on", async () => {
    const { script } = await create();
    const id = String(script.id);
    const ran = scriptRunSchema.parse((await post(`/api/scripts/${id}/run`)).json());
    expect(ran).toMatchObject({ trigger: "manual", dryRun: false });
    expect(ran.applied).toMatchObject({ added: 1 });
    expect(temp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM repos")?.n).toBe(1);

    output = { remove: ["https://github.com/nodejs/node"] };
    const ignored = scriptRunSchema.parse((await post(`/api/scripts/${id}/run`)).json());
    expect(ignored.plan).toMatchObject({ removeIgnored: 1, remove: [] });
    expect(temp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM repos")?.n).toBe(1);

    const patched = await temp.app.inject({
      method: "PATCH",
      url: `/api/scripts/${id}`,
      payload: { removeEnabled: true },
    });
    expect(scriptSaveResponseSchema.parse(patched.json()).check?.run?.plan?.remove).toHaveLength(1);
    const dry = scriptRunSchema.parse(
      (await post(`/api/scripts/${id}/run`, { dryRun: true })).json(),
    );
    expect(dry).toMatchObject({ trigger: "dry_run", dryRun: true, applied: null });
    expect(temp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM repos")?.n).toBe(1);

    const removed = scriptRunSchema.parse((await post(`/api/scripts/${id}/run`)).json());
    expect(removed.applied).toMatchObject({ removed: 1 });
    expect(temp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM repos")?.n).toBe(0);

    const runs = scriptRunListResponseSchema.parse(
      (await temp.app.inject(`/api/scripts/${id}/runs`)).json(),
    );
    expect(runs.rows.map((run) => run.trigger)).toEqual([
      "manual",
      "dry_run",
      "dry_run",
      "manual",
      "manual",
      "dry_run",
    ]);
  });

  it("deletes a script and keeps what it added", async () => {
    const { script } = await create();
    await post(`/api/scripts/${String(script.id)}/run`);
    const response = await temp.app.inject({
      method: "DELETE",
      url: `/api/scripts/${String(script.id)}`,
    });
    expect(response.statusCode).toBe(204);
    expect(temp.db.all("SELECT script_id FROM repos")).toEqual([{ script_id: null }]);
    expect((await temp.app.inject(`/api/scripts/${String(script.id)}`)).statusCode).toBe(404);
    expect((await post(`/api/scripts/${String(script.id)}/run`)).statusCode).toBe(404);
    expect((await temp.app.inject(`/api/scripts/${String(script.id)}/runs`)).statusCode).toBe(404);
  });

  it("serves the reference the editor shows", async () => {
    const reference = scriptReferenceSchema.parse(
      (await temp.app.inject("/api/scripts/reference")).json(),
    );
    expect(reference.types).toContain("type AmberScript");
    expect(reference.template).toContain("export default");
    expect(reference.timeoutSeconds).toBe(60);
    expect(reference.nodeVersion).toBe(process.versions.node);
    expect(reference.memoryMb).toBe(256);
  });
});
