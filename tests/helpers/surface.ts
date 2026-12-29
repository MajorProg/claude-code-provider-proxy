/**
 * Test helper mirroring production's two listeners: one inference handler
 * (/v1/* + /api/hello) and one admin handler (everything else), sharing the
 * same Runtime. Lets existing single-handler tests keep exercising both
 * surfaces without conflating them.
 */
import { createFetchHandler, type ReloadOutcome, type Runtime } from "../../src/server.ts";

export function createDualHandler(
  getRuntime: () => Runtime,
  reloadRuntime: (rawConfig: unknown) => Promise<ReloadOutcome | undefined> = async () => undefined,
): (req: Request) => Promise<Response> {
  const inference = createFetchHandler(getRuntime, reloadRuntime, "inference");
  const admin = createFetchHandler(getRuntime, reloadRuntime, "admin");
  return (req: Request): Promise<Response> => {
    const pathname = new URL(req.url).pathname;
    return pathname.startsWith("/v1/") || pathname === "/api/hello" ? inference(req) : admin(req);
  };
}
