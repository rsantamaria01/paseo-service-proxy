import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildServiceUrl, resolveDaemonUrl, resolveProxyConfig, type PersistedConfig } from "./server/config.ts";
import { startAutoShare } from "./server/daemon.ts";
import { ServiceProxy, waitUntilReady, type ServiceTarget } from "./server/proxy.ts";

const PROVIDER_ID = "service-proxy";
const LISTEN_RETRY_MS = 5_000;
/** Below the 30 s Paseo waits for a tunnel to become ready. */
const WARM_UP_MS = 20_000;

const log = (message: string) => console.error(`[service-proxy] ${message}`);

function readPersistedConfig(): PersistedConfig {
  const home = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  try {
    return JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")) as PersistedConfig;
  } catch (error) {
    log(`Could not read config.json: ${error instanceof Error ? error.message : error}`);
    return {};
  }
}

export default function contribute(server: PluginServerContext) {
  const persisted = readPersistedConfig();
  const config = resolveProxyConfig(process.env, persisted);
  const proxy = new ServiceProxy();

  let problem: string | null = config.status === "off" ? config.reason : "Starting.";
  let stopAutoShare: (() => Promise<void>) | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const unregister = server.registerTunnelProvider({
    id: PROVIDER_ID,
    label: "Service Proxy",
    description: "Your own domain, through the reverse proxy in front of this host.",
    async status() {
      if (problem || config.status === "off") return { status: "unavailable", reason: problem ?? "Not configured." };
      return { status: "available", detail: `*.${config.publicBaseUrl.hostname}` };
    },
    async open(target, { signal, report }) {
      if (config.status === "off") throw new Error(config.reason);
      const slug = target.slug ?? `port-${target.port}`;
      const url = buildServiceUrl(config.publicBaseUrl, slug);
      const service: ServiceTarget = { id: target.id, host: target.host, port: target.port };
      proxy.add(url.hostname, service);
      try {
        report({ type: "connecting", detail: "Waiting for the service to answer" });
        await waitUntilReady(service, url.hostname, WARM_UP_MS, signal);
        if (signal.aborted) return;
        report({ type: "ready", url: url.origin, stability: "stable" });
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        report({ type: "closed" });
      } finally {
        proxy.remove(url.hostname, target.id);
      }
    },
  });

  async function start(): Promise<void> {
    if (config.status === "off") {
      log(config.reason);
      return;
    }
    const address = `${config.listen.host}:${config.listen.port}`;
    try {
      await proxy.listen(config.listen);
    } catch (error) {
      // For example the previous plugin process still holds the port during a reload.
      problem = `Could not listen on ${address}: ${error instanceof Error ? error.message : error}`;
      log(problem);
      if (!stopped) retry = setTimeout(() => void start(), LISTEN_RETRY_MS);
      return;
    }
    if (stopped) return;
    problem = null;
    log(`Serving *.${config.publicBaseUrl.hostname} on ${address}`);

    const daemonUrl = resolveDaemonUrl(process.env, persisted);
    if (daemonUrl) stopAutoShare = startAutoShare(daemonUrl, PROVIDER_ID, log);
    else log("Paseo has no TCP listener, so services must be shared from the Scripts menu.");
  }
  void start();

  return async () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    unregister();
    await stopAutoShare?.();
    await proxy.close();
  };
}
