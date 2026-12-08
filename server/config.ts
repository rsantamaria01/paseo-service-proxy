/** The parts of ~/.paseo/config.json this plugin reads. */
export interface PersistedConfig {
  app?: { baseUrl?: string };
  daemon?: {
    listen?: string;
    serviceProxy?: { enabled?: boolean; listen?: string; publicBaseUrl?: string };
  };
}

export interface ListenAddress {
  host: string;
  port: number;
}

export type ProxyConfig =
  | { status: "ready"; publicBaseUrl: URL; listen: ListenAddress }
  | { status: "off"; reason: string };

type Env = Record<string, string | undefined>;

const DEFAULT_DAEMON_LISTEN = "127.0.0.1:6767";

function parseBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

/** Accepts `host:port`, `[ipv6]:port`, `:port` and `port`. A missing host means loopback. */
export function parseListen(value: string): ListenAddress | null {
  const match = /^(?:(?:\[([0-9a-f:.]+)\]|([^:\s/[\]]*)):)?(\d{1,5})$/i.exec(value.trim());
  if (!match) return null;
  const port = Number(match[3]);
  if (port < 1 || port > 65535) return null;
  return { host: match[1] || match[2] || "127.0.0.1", port };
}

function parseBaseUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the settings Paseo used up to 0.18, with the same precedence: environment first, then
 * config.json. Without a service base URL, services go under the app's own address.
 */
export function resolveProxyConfig(env: Env, persisted: PersistedConfig): ProxyConfig {
  const settings = persisted.daemon?.serviceProxy;
  if ((parseBoolean(env.PASEO_SERVICE_PROXY_ENABLED) ?? settings?.enabled) === false) {
    return { status: "off", reason: "The service proxy is turned off (enabled is false)." };
  }

  const rawListen = env.PASEO_SERVICE_PROXY_LISTEN ?? settings?.listen;
  if (!rawListen) {
    return {
      status: "off",
      reason: "Set daemon.serviceProxy.listen in config.json or PASEO_SERVICE_PROXY_LISTEN.",
    };
  }
  const listen = parseListen(rawListen);
  if (!listen) {
    return { status: "off", reason: `Invalid service proxy listen address: ${rawListen}` };
  }

  const rawBaseUrl =
    env.PASEO_SERVICE_PROXY_PUBLIC_BASE_URL ??
    settings?.publicBaseUrl ??
    env.PASEO_APP_BASE_URL ??
    persisted.app?.baseUrl;
  if (!rawBaseUrl) {
    return {
      status: "off",
      reason:
        "Set daemon.serviceProxy.publicBaseUrl in config.json or PASEO_SERVICE_PROXY_PUBLIC_BASE_URL.",
    };
  }
  const publicBaseUrl = parseBaseUrl(rawBaseUrl);
  if (!publicBaseUrl) {
    return { status: "off", reason: `Invalid service proxy base URL: ${rawBaseUrl}` };
  }

  return { status: "ready", publicBaseUrl, listen };
}

/** `https://base.example` + `web--app` → `https://web--app.base.example`. */
export function buildServiceUrl(publicBaseUrl: URL, slug: string): URL {
  const url = new URL(publicBaseUrl.origin);
  url.hostname = `${slug}.${publicBaseUrl.hostname}`;
  return url;
}

/** The local daemon's WebSocket URL, or null when it only listens on a socket path. */
export function resolveDaemonUrl(env: Env, persisted: PersistedConfig): string | null {
  const addresses = (env.PASEO_LISTEN ?? persisted.daemon?.listen ?? DEFAULT_DAEMON_LISTEN).split(",");
  for (const candidate of addresses) {
    const address = parseListen(candidate);
    if (!address) continue;
    const host = address.host === "0.0.0.0" || address.host === "::" ? "127.0.0.1" : address.host;
    return `ws://${host.includes(":") ? `[${host}]` : host}:${address.port}/ws`;
  }
  return null;
}
