import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { ListenAddress } from "./config.ts";

export interface ServiceTarget {
  /** Identifies the exposure, so one service can't take over or remove another one's hostname. */
  id: string;
  host: string;
  port: number;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const NOT_FOUND_BODY = "404 Not Found";
const PROBE_INTERVAL_MS = 500;

function hostnameOf(request: IncomingMessage): string {
  return (request.headers.host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
}

function forwardable(headers: http.IncomingHttpHeaders): OutgoingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).filter(([name, value]) => value !== undefined && !HOP_BY_HOP_HEADERS.has(name)),
  );
}

/** Keeps what a TLS-terminating proxy in front already set. */
function upstreamHeaders(request: IncomingMessage): OutgoingHttpHeaders {
  const headers = forwardable(request.headers);
  headers["x-forwarded-for"] ??= request.socket.remoteAddress ?? "127.0.0.1";
  headers["x-forwarded-host"] ??= request.headers.host ?? "";
  headers["x-forwarded-proto"] ??= "http";
  return headers;
}

/** The status of `HEAD /`, or null when the service doesn't answer. */
function probe(target: ServiceTarget, hostname: string, signal: AbortSignal): Promise<number | null> {
  return new Promise((resolve) => {
    const request = http.request({
      host: target.host,
      port: target.port,
      method: "HEAD",
      path: "/",
      headers: { host: hostname },
      signal,
    });
    request.on("response", (reply) => {
      reply.resume();
      resolve(reply.statusCode ?? null);
    });
    request.on("error", () => resolve(null));
    request.end();
  });
}

/**
 * Resolves once the service answers with something other than 503, or after `timeoutMs`. Dev servers
 * accept connections, and some serve a 503 loading page, before their first slow compile is done. A
 * router that probes for a hostname's owner can give up by then.
 */
export async function waitUntilReady(
  target: ServiceTarget,
  hostname: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  while (!limit.aborted) {
    const status = await probe(target, hostname, limit);
    if (status !== null && status !== 503) return;
    await delay(PROBE_INTERVAL_MS, undefined, { signal: limit }).catch(() => undefined);
  }
}

/** Routes HTTP and WebSocket traffic to local services by Host header. */
export class ServiceProxy {
  private readonly routes = new Map<string, ServiceTarget>();
  private readonly sockets = new Set<Duplex>();
  private readonly server = http.createServer((request, response) => this.handleRequest(request, response));

  constructor() {
    this.server.on("upgrade", (request, socket, head) => this.handleUpgrade(request, socket, head));
  }

  listen(address: ListenAddress): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(address.port, address.host, () => {
        this.server.off("error", reject);
        resolve((this.server.address() as net.AddressInfo).port);
      });
    });
  }

  async close(): Promise<void> {
    this.routes.clear();
    for (const socket of this.sockets) socket.destroy();
    this.server.closeAllConnections();
    if (!this.server.listening) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  add(hostname: string, target: ServiceTarget): void {
    const existing = this.routes.get(hostname);
    if (existing && existing.id !== target.id) {
      throw new Error(
        `Another workspace already serves ${hostname}. Stop that service or use a different branch.`,
      );
    }
    this.routes.set(hostname, target);
  }

  remove(hostname: string, id: string): void {
    if (this.routes.get(hostname)?.id === id) this.routes.delete(hostname);
  }

  private handleRequest(request: IncomingMessage, response: ServerResponse): void {
    const target = this.routes.get(hostnameOf(request));
    if (!target) {
      // Same reply as Paseo's own proxy up to 0.18, so a router that probes several hosts for the
      // owner of a hostname keeps telling "not mine" apart from a service's own 404.
      response.writeHead(404, {
        "content-type": "text/html; charset=utf-8",
        "content-length": NOT_FOUND_BODY.length,
        "x-powered-by": "Express",
      });
      response.end(request.method === "HEAD" ? undefined : NOT_FOUND_BODY);
      return;
    }

    const upstream = http.request(
      {
        host: target.host,
        port: target.port,
        method: request.method,
        path: request.url,
        headers: upstreamHeaders(request),
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, forwardable(reply.headers));
        reply.on("error", () => response.destroy());
        reply.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(502, { "content-type": "text/plain" });
      response.end("502 Bad Gateway");
    });
    // A closed tab must also close the upstream request, or streaming services leak connections.
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const target = this.routes.get(hostnameOf(request));
    if (!target) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }

    const upstream = net.connect(target.port, target.host, () => {
      const headers = {
        ...upstreamHeaders(request),
        connection: "Upgrade",
        upgrade: request.headers.upgrade ?? "websocket",
      };
      const lines = [`${request.method} ${request.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });

    this.sockets.add(socket);
    const closeBoth = () => {
      this.sockets.delete(socket);
      socket.destroy();
      upstream.destroy();
    };
    for (const side of [socket, upstream]) {
      side.on("error", closeBoth);
      side.on("close", closeBoth);
    }
  }
}
