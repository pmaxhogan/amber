import {
  createScriptSchema,
  idParamsSchema,
  runScriptRequestSchema,
  SCRIPT_TEMPLATE,
  SCRIPT_TYPES_DTS,
  scriptCheckRequestSchema,
  updateScriptSchema,
  type Script,
  type ScriptCheck,
  type ScriptListResponse,
  type ScriptReference,
  type ScriptRun,
  type ScriptRunListResponse,
  type ScriptSaveResponse,
} from "@amber/shared";
import type { FastifyPluginAsync } from "fastify";
import { SCRIPT_MAX_HEAP_MB, SCRIPT_TIMEOUT_MS } from "../scripts/sandbox.ts";
import { parseBody, parseParams } from "./validate.ts";

/**
 * /api/scripts: custom scripts. Admin only and not delegable, like user
 * management: a script is code that runs on the server with network access
 * and can add and delete backups, so no permission grants any of it.
 */
export const scriptRoutes: FastifyPluginAsync = async (app) => {
  const { scripts } = app.amber;
  const admin = { config: { authz: "admin" as const } };

  app.get("/scripts", admin, (): ScriptListResponse => ({ rows: scripts.list() }));

  // Static segments are registered before /scripts/:id so they win the match.
  app.get("/scripts/reference", admin, (): ScriptReference => ({
    types: SCRIPT_TYPES_DTS,
    template: SCRIPT_TEMPLATE,
    timeoutSeconds: Math.round(SCRIPT_TIMEOUT_MS / 1000),
    // The sandbox is this same binary (process.execPath), so this is the
    // version a script runs on.
    nodeVersion: process.versions.node,
    memoryMb: SCRIPT_MAX_HEAP_MB,
  }));

  app.post("/scripts/check", admin, async (request): Promise<ScriptCheck> => {
    const body = parseBody(scriptCheckRequestSchema, request);
    return scripts.check({
      code: body.code,
      ...(body.scriptId === undefined ? {} : { scriptId: body.scriptId }),
      ...(body.removeEnabled === undefined ? {} : { removeEnabled: body.removeEnabled }),
    });
  });

  app.post("/scripts", admin, async (request, reply): Promise<ScriptSaveResponse> => {
    const saved = await scripts.create(parseBody(createScriptSchema, request));
    void reply.code(201);
    return saved;
  });

  app.get("/scripts/:id", admin, (request): Script => {
    const { id } = parseParams(idParamsSchema, request);
    return scripts.get(id);
  });

  app.patch("/scripts/:id", admin, async (request): Promise<ScriptSaveResponse> => {
    const { id } = parseParams(idParamsSchema, request);
    return scripts.update(id, parseBody(updateScriptSchema, request));
  });

  app.delete("/scripts/:id", admin, (request, reply): null => {
    const { id } = parseParams(idParamsSchema, request);
    scripts.remove(id);
    void reply.code(204);
    return null;
  });

  app.post("/scripts/:id/run", admin, async (request): Promise<ScriptRun> => {
    const { id } = parseParams(idParamsSchema, request);
    const { dryRun } = parseBody(runScriptRequestSchema, request);
    return scripts.run(id, { trigger: dryRun ? "dry_run" : "manual" });
  });

  app.get("/scripts/:id/runs", admin, (request): ScriptRunListResponse => {
    const { id } = parseParams(idParamsSchema, request);
    return { rows: scripts.runs(id) };
  });
};
