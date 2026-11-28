// Child-process worker used by restart tests. It accepts one command against a real database and
// then dies abruptly (no graceful shutdown, no response) at the requested point:
//   CRASH_AT=before-commit  -> killed inside the open transaction (PostgreSQL must roll back)
//   CRASH_AT=after-commit   -> killed after COMMIT but before any response is written
import pg from "pg";
import { acceptChannelCommand, type ChannelCommand, type KeyMaterial } from "../../src/index.ts";
import { DEPLOYMENT, POLICY_DIGEST } from "../helpers.ts";

const input = JSON.parse(Buffer.from(process.env.CRASH_INPUT!, "base64").toString("utf8")) as {
  url: string;
  material: { kek: string; commitmentKey: string };
  cmd: ChannelCommand;
};
const material: KeyMaterial = {
  kek: Buffer.from(input.material.kek, "base64"),
  commitmentKey: Buffer.from(input.material.commitmentKey, "base64"),
  keyVersion: 1,
};
const pool = new pg.Pool({ connectionString: input.url, max: 2 });
const die = (): void => {
  process.kill(process.pid, "SIGKILL");
};

await acceptChannelCommand(
  {
    pool,
    keys: material,
    deployment: DEPLOYMENT,
    policyDigest: () => POLICY_DIGEST,
    faults: process.env.CRASH_AT === "before-commit" ? { beforeCommit: die } : undefined,
  },
  input.cmd,
);
if (process.env.CRASH_AT === "after-commit") die();
process.stdout.write("RESPONDED\n");
