// Process entrypoint: `pnpm start`. Loads and validates configuration, runs the read-only preflight,
// serves HTTP and runs the background workers until SIGINT/SIGTERM. It never starts on a failed
// preflight, and it refuses mainnet (see config.ts).
import { providerErrorSummary } from "@passround/domain";
import { ConfigError, loadConfig } from "./config.ts";
import { prepareNetwork } from "./network.ts";
import { buildRuntime, log } from "./runtime.ts";

async function main(): Promise<void> {
  // Before any outbound call: slow IPv4 connects (Telegram from Render) must not be cut off (see network.ts).
  prepareNetwork();
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      log("config_invalid", { problems: e.problems });
      process.exit(2);
    }
    throw e;
  }
  // DR-0045: the server takes the sender lease, so a deploy that overlaps two processes has one sender.
  const rt = buildRuntime(config, { singleSender: true });
  const pf = await rt.preflight();
  for (const c of pf.checks) log("preflight", { ...c });
  if (!pf.ok) {
    const failed = pf.checks.filter((c) => !c.ok && c.required).map((c) => c.check);
    log("preflight_failed", { failed });
    await rt.close();
    process.exit(3);
  }
  await rt.app.listen({ host: config.http.host, port: config.http.port });
  log("listening", {
    host: config.http.host,
    port: config.http.port,
    environment: config.environment,
    chainId: config.chainId,
    relayer: rt.relayer.address,
    telegram: Boolean(config.telegram),
    sponsorship: config.sponsorship,
  });
  const stopWorkers = rt.startWorkers();
  // DR-0048: during a deploy the old server still holds the sender lease; ask it to hand over now rather than
  // when the host stops it. A failure here only means the old way: the lease moves when the old server stops.
  await rt.announceSender().catch((e) => log("sender_announce_failed", { error: providerErrorSummary(e) }));
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log("shutdown", { signal });
    await stopWorkers();
    await rt.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((e) => {
  log("fatal", { error: providerErrorSummary(e) });
  process.exit(1);
});
