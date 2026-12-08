import { createRequire } from "node:module";
import { AutoShare, type ServiceScript } from "./auto-share.ts";

interface Page {
  entries: { id: string; scripts?: ServiceScript[] }[];
  pageInfo: { hasMore: boolean; nextCursor: string | null };
}

/** What this plugin uses of the daemon client that ships with the running Paseo. */
interface DaemonClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  subscribeConnectionStatus(listener: (state: { status: string }) => void): () => void;
  on(
    type: "script_status_update",
    handler: (message: { payload: { workspaceId: string; scripts: ServiceScript[] } }) => void,
  ): () => void;
  observeEvents(events: string[]): unknown;
  fetchWorkspaces(options: { page: { limit: number; cursor?: string } }): Promise<Page>;
  openWorkspaceScriptTunnel(input: {
    workspaceId: string;
    scriptName: string;
    providerId: string;
  }): Promise<{ error?: string | null }>;
}

const PAGE_LIMIT = 100;

/**
 * The plugin API can register a tunnel provider but not open a tunnel, so this uses Paseo's internal
 * client. It is resolved from the daemon's own files, so its protocol always matches the daemon.
 */
function createDaemonClient(url: string): DaemonClient {
  const requireFromDaemon = createRequire(process.argv[1]!);
  const module = requireFromDaemon(["@getpaseo", "client", "internal", "daemon-client"].join("/")) as {
    DaemonClient: new (config: Record<string, unknown>) => DaemonClient;
  };
  return new module.DaemonClient({
    url,
    clientId: "service-proxy-plugin",
    clientType: "cli",
    password: process.env.PASEO_PASSWORD,
    reconnect: { enabled: true },
    suppressSendErrors: true,
  });
}

/** Shares every running service through `providerId` until the returned function is called. */
export function startAutoShare(url: string, providerId: string, log: (message: string) => void): () => Promise<void> {
  const client = createDaemonClient(url);
  const autoShare = new AutoShare(
    {
      async open(workspaceId, scriptName) {
        const result = await client.openWorkspaceScriptTunnel({ workspaceId, scriptName, providerId });
        if (result.error) throw new Error(result.error);
      },
    },
    log,
  );

  const sync = async () => {
    let cursor: string | undefined;
    do {
      const page = await client.fetchWorkspaces({ page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) } });
      for (const workspace of page.entries) autoShare.update(workspace.id, workspace.scripts ?? []);
      cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
  };

  client.on("script_status_update", ({ payload }) => autoShare.update(payload.workspaceId, payload.scripts));
  client.observeEvents(["script_status_update"]);
  client.subscribeConnectionStatus((state) => {
    if (state.status !== "connected") return;
    // Services already running at install time or after a reconnect send no event.
    sync().catch((error) => log(`Could not list workspaces: ${error instanceof Error ? error.message : error}`));
  });
  client.connect().catch((error) => log(`Could not reach Paseo at ${url}: ${error instanceof Error ? error.message : error}`));

  return async () => {
    autoShare.stop();
    await client.close();
  };
}
