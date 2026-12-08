import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AutoShare, type ServiceScript } from "../server/auto-share.ts";
import { buildServiceUrl, parseListen, resolveDaemonUrl, resolveProxyConfig } from "../server/config.ts";
import { ServiceProxy, waitUntilReady } from "../server/proxy.ts";

const persisted = {
  daemon: { serviceProxy: { listen: "10.0.0.5:6780", publicBaseUrl: "https://paseo.example.test" } },
};

test("reads the settings Paseo 0.18 used", () => {
  const config = resolveProxyConfig({}, persisted);
  assert.equal(config.status, "ready");
  assert.ok(config.status === "ready");
  assert.deepEqual(config.listen, { host: "10.0.0.5", port: 6780 });
  assert.equal(buildServiceUrl(config.publicBaseUrl, "web--app").origin, "https://web--app.paseo.example.test");
});

test("environment wins over config.json, and enabled=false turns it off", () => {
  const config = resolveProxyConfig(
    { PASEO_SERVICE_PROXY_LISTEN: "127.0.0.1:7000", PASEO_SERVICE_PROXY_PUBLIC_BASE_URL: "http://dev.test:8080" },
    persisted,
  );
  assert.ok(config.status === "ready");
  assert.equal(config.listen.port, 7000);
  assert.equal(buildServiceUrl(config.publicBaseUrl, "web").origin, "http://web.dev.test:8080");
  assert.equal(resolveProxyConfig({ PASEO_SERVICE_PROXY_ENABLED: "false" }, persisted).status, "off");
});

test("falls back to the app's address, and is off without a listen address", () => {
  const config = resolveProxyConfig(
    { PASEO_APP_BASE_URL: "https://hub.example.test" },
    { daemon: { serviceProxy: { listen: ":6780" } } },
  );
  assert.ok(config.status === "ready");
  assert.equal(config.publicBaseUrl.hostname, "hub.example.test");
  assert.equal(config.listen.host, "127.0.0.1");
  assert.equal(resolveProxyConfig({ PASEO_APP_BASE_URL: "https://hub.example.test" }, {}).status, "off");
});

test("parses listen addresses", () => {
  assert.deepEqual(parseListen("[::1]:80"), { host: "::1", port: 80 });
  assert.deepEqual(parseListen("6780"), { host: "127.0.0.1", port: 6780 });
  assert.equal(parseListen("/run/paseo.sock"), null);
  assert.equal(parseListen("host:99999"), null);
  assert.equal(resolveDaemonUrl({}, {}), "ws://127.0.0.1:6767/ws");
  assert.equal(resolveDaemonUrl({ PASEO_LISTEN: "0.0.0.0:9810,100.1.1.1:9810" }, {}), "ws://127.0.0.1:9810/ws");
  assert.equal(resolveDaemonUrl({ PASEO_LISTEN: "/run/paseo.sock" }, {}), null);
});

const upstream = http.createServer((request, response) => {
  if (request.url === "/missing") {
    response.writeHead(404).end("app 404");
    return;
  }
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    response.setHeader("set-cookie", ["a=1", "b=2"]);
    response.end(JSON.stringify({ url: request.url, method: request.method, headers: request.headers, body }));
  });
});
upstream.on("upgrade", (request, socket) => {
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nx-host: ${request.headers.host}\r\n\r\n`);
  socket.pipe(socket);
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = (upstream.address() as net.AddressInfo).port;

const proxy = new ServiceProxy();
const proxyPort = await new Promise<number>((resolve, reject) => {
  const free = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = free.address() as net.AddressInfo;
    free.close(() => proxy.listen({ host: "127.0.0.1", port }).then(resolve, reject));
  });
});
proxy.add("web--app.example.test", { id: "one", host: "127.0.0.1", port: upstreamPort });

after(async () => {
  await proxy.close();
  upstream.closeAllConnections();
  upstream.close();
});

function request(options: http.RequestOptions, body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const call = http.request({ host: "127.0.0.1", port: proxyPort, ...options }, (reply) => {
      let text = "";
      reply.on("data", (chunk) => (text += chunk));
      reply.on("end", () => resolve({ status: reply.statusCode!, headers: reply.headers, body: text }));
    });
    call.on("error", reject);
    call.end(body);
  });
}

test("forwards a request with its host, body, query and proxy headers", async () => {
  const reply = await request(
    {
      method: "POST",
      path: "/a?b=c",
      headers: { host: "web--app.example.test", "x-forwarded-proto": "https", "x-forwarded-for": "1.2.3.4" },
    },
    "hello",
  );
  const seen = JSON.parse(reply.body);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.headers["set-cookie"], ["a=1", "b=2"]);
  assert.equal(seen.url, "/a?b=c");
  assert.equal(seen.body, "hello");
  assert.equal(seen.headers.host, "web--app.example.test");
  assert.equal(seen.headers["x-forwarded-proto"], "https");
  assert.equal(seen.headers["x-forwarded-for"], "1.2.3.4");
  assert.equal(seen.headers["x-forwarded-host"], "web--app.example.test");
});

test("an unknown host gets Paseo's bare 404; a service's own 404 passes through", async () => {
  const miss = await request({ method: "HEAD", headers: { host: "other.example.test" } });
  assert.equal(miss.status, 404);
  assert.equal(miss.headers["x-powered-by"], "Express");
  assert.equal(miss.headers["content-length"], "13");
  const own = await request({ path: "/missing", headers: { host: "web--app.example.test" } });
  assert.equal(own.status, 404);
  assert.equal(own.body, "app 404");
  assert.equal(own.headers["x-powered-by"], undefined);
});

test("a dead service gives 502", async () => {
  proxy.add("dead.example.test", { id: "dead", host: "127.0.0.1", port: 1 });
  assert.equal((await request({ headers: { host: "dead.example.test" } })).status, 502);
});

test("WebSocket upgrades reach the service in both directions", async () => {
  const text = await new Promise<string>((resolve, reject) => {
    const call = http.request({
      host: "127.0.0.1",
      port: proxyPort,
      headers: { host: "web--app.example.test", connection: "Upgrade", upgrade: "websocket" },
    });
    call.on("upgrade", (reply, socket) => {
      assert.equal(reply.headers["x-host"], "web--app.example.test");
      socket.once("data", (data) => {
        socket.destroy();
        resolve(data.toString());
      });
      socket.write("ping");
    });
    call.on("error", reject);
    call.end();
  });
  assert.equal(text, "ping");
});

test("one service can't take or remove another one's hostname", async () => {
  assert.throws(() => proxy.add("web--app.example.test", { id: "two", host: "127.0.0.1", port: 1 }), /already serves/);
  proxy.remove("web--app.example.test", "two");
  assert.equal((await request({ headers: { host: "web--app.example.test" } })).status, 200);
});

const running = (extra: Partial<ServiceScript> = {}): ServiceScript => ({
  scriptName: "web",
  type: "service",
  lifecycle: "running",
  terminalId: "t1",
  tunnel: null,
  ...extra,
});

function recorder(failures = 0) {
  const opened: string[] = [];
  const share = new AutoShare(
    {
      async open(workspaceId, scriptName) {
        opened.push(`${workspaceId}/${scriptName}`);
        if (failures-- > 0) throw new Error("not accepting connections");
      },
    },
    () => {},
    5,
  );
  return { opened, share };
}

test("shares a running service once, and again after a restart", async () => {
  const { opened, share } = recorder();
  share.update("w", [running({ lifecycle: "stopped" }), running({ scriptName: "build", type: "script" })]);
  assert.deepEqual(opened, []);
  share.update("w", [running()]);
  share.update("w", [running()]);
  await delay(5);
  share.update("w", [running({ tunnel: { providerId: "service-proxy" } })]);
  assert.deepEqual(opened, ["w/web"]);
  share.update("w", [running({ terminalId: "t2" })]);
  await delay(5);
  assert.deepEqual(opened, ["w/web", "w/web"]);
  share.stop();
});

test("retries until the dev server answers, and gives up when it stops", async () => {
  const first = recorder(2);
  first.share.update("w", [running()]);
  await delay(60);
  assert.equal(first.opened.length, 3);
  first.share.stop();

  const second = recorder(100);
  second.share.update("w", [running()]);
  await delay(2);
  second.share.update("w", [running({ lifecycle: "stopped" })]);
  const attempts = second.opened.length;
  await delay(40);
  assert.equal(second.opened.length, attempts);
  second.share.stop();
});

test("leaves other tunnels and manually stopped shares alone", async () => {
  const { opened, share } = recorder();
  share.update("w", [running({ tunnel: { providerId: "cloudflared" } })]);
  await delay(5);
  assert.deepEqual(opened, []);
  share.update("w", [running()]);
  await delay(5);
  assert.deepEqual(opened, []);
  share.stop();
});

test("waits past a loading page and a slow first response, but not past the limit", async () => {
  let calls = 0;
  const slow = http.createServer((_request, response) => {
    calls += 1;
    if (calls === 1) response.writeHead(503).end();
    else setTimeout(() => response.end(), 80);
  });
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
  const target = { id: "slow", host: "127.0.0.1", port: (slow.address() as net.AddressInfo).port };
  const { signal } = new AbortController();
  await waitUntilReady(target, "slow.example.test", 5_000, signal);
  assert.equal(calls, 2);
  const started = Date.now();
  await waitUntilReady(target, "slow.example.test", 20, signal);
  assert.ok(Date.now() - started < 75);
  slow.closeAllConnections();
  slow.close();
});
