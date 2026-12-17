import { serve } from "remix/node-fetch-server";

import { getEnv } from "./app/config/env.ts";
import { ensureDatabaseReady } from "./app/data/migrate.ts";
import { attachRealtimeServer } from "./app/realtime/server.ts";
import { router } from "./app/router.ts";
import { requestWithPublicOrigin } from "./app/utils/request-origin.ts";

const SHUTDOWN_DRAIN_MS = 30_000;

let env = getEnv();
let publicOrigin = new URL(env.betterAuthUrl);

await ensureDatabaseReady();

const server = await serve({
  port: env.port,
  async fetch(request) {
    try {
      return await router.fetch(requestWithPublicOrigin(request, publicOrigin));
    } catch (error) {
      console.error(error);
      return new Response("Internal Server Error", { status: 500 });
    }
  },
});

let realtime = attachRealtimeServer(server.server);

console.log(`Server listening on ${server.url.origin}`);

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) {
    realtime.close();
    await server.stop(true);
    return;
  }

  shuttingDown = true;
  realtime.close();

  let timeout = setTimeout(() => {
    void server.stop(true);
  }, SHUTDOWN_DRAIN_MS);
  timeout.unref();

  try {
    await server.stop();
    clearTimeout(timeout);
    process.exit(0);
  } catch (error) {
    clearTimeout(timeout);
    console.error(error);
    process.exit(1);
  }
}

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
