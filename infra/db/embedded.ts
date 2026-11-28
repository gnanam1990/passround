// Starts a disposable real PostgreSQL server (embedded-postgres ships official binaries).
// Used for tests and the local proof harness only; never for production data.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";

export interface RunningPostgres {
  adminUrl: string;
  port: number;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else reject(new Error("could not allocate port"));
    });
  });
}

export async function startEmbeddedPostgres(): Promise<RunningPostgres> {
  const dir = mkdtempSync(join(tmpdir(), "passround-pg-"));
  const port = await freePort();
  const password = randomBytes(18).toString("hex"); // ephemeral, never persisted
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"),
    user: "postgres",
    password,
    port,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  return {
    adminUrl: `postgres://postgres:${password}@127.0.0.1:${port}/postgres`,
    port,
    async stop() {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Backup/restore and restart drills (M08): a server over an explicit data directory that survives
 * stop(). `initialise: false` starts a server over an existing (e.g. copied) data directory.
 */
export async function startEmbeddedPostgresAt(o: {
  dataDir: string;
  password: string;
  initialise: boolean;
}): Promise<RunningPostgres> {
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: o.dataDir,
    user: "postgres",
    password: o.password,
    port,
    persistent: true,
    onLog: () => {},
    onError: () => {},
  });
  if (o.initialise) await server.initialise();
  await server.start();
  return {
    adminUrl: `postgres://postgres:${o.password}@127.0.0.1:${port}/postgres`,
    port,
    async stop() {
      await server.stop();
    },
  };
}
