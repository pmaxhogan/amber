import {
  idParamsSchema,
  updateForkSyncSchema,
  type ForkSyncRunResult,
  type ForkSyncState,
} from "@amber/shared";
import type { FastifyPluginAsync } from "fastify";
import { parseBody, parseParams } from "./validate.ts";

/**
 * /api/repos/:id/fork-sync: fork backup on one repository. Admin only and
 * not delegable: a run can add thousands of repositories, every one owned by
 * the admin and listed with the admin's own credential. The admin can view
 * every repository, so a missing one is simply a 404.
 */
export const forkSyncRoutes: FastifyPluginAsync = async (app) => {
  const { forkSyncs } = app.amber;
  const admin = { config: { authz: "admin" as const } };

  app.get("/repos/:id/fork-sync", admin, (request): ForkSyncState => {
    const { id } = parseParams(idParamsSchema, request);
    return forkSyncs.state(id);
  });

  app.put("/repos/:id/fork-sync", admin, async (request): Promise<ForkSyncState> => {
    const { id } = parseParams(idParamsSchema, request);
    return forkSyncs.update(id, parseBody(updateForkSyncSchema, request));
  });

  app.post("/repos/:id/fork-sync/run", admin, async (request): Promise<ForkSyncRunResult> => {
    const { id } = parseParams(idParamsSchema, request);
    return forkSyncs.run(id);
  });
};
