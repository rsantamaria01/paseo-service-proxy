# Service Proxy for Paseo

Gives every running workspace service a stable URL on your own domain, with no clicks:

```
https://<script>--<branch>--<project>.<your base domain>
```

Paseo had this built in until 0.18 (`daemon.serviceProxy`). Version 0.19 replaced it with
[tunnel providers](https://github.com/getpaseo/paseo/pull/11490), which need a click per service and
only ship with Cloudflare and Tailscale. This plugin is a tunnel provider that:

- reads the same settings as before, so an existing setup needs no changes;
- shares each service by itself when it starts, and stops when the service stops;
- forwards HTTP and WebSocket traffic, so live reload works.

## Install

Requires Paseo 0.19 or later on the daemon.

```bash
paseo plugin install git:rsantamaria01/paseo-service-proxy
```

The URL shows in the Scripts menu and in the `TUNNEL` column of `paseo script ls`.

## Settings

It reads the environment first, then `~/.paseo/config.json`:

| Environment | `config.json` | Meaning |
| --- | --- | --- |
| `PASEO_SERVICE_PROXY_LISTEN` | `daemon.serviceProxy.listen` | Address this host answers on, for example `10.0.0.5:6780`. Required. |
| `PASEO_SERVICE_PROXY_PUBLIC_BASE_URL` | `daemon.serviceProxy.publicBaseUrl` | Base of the service URLs. Defaults to `PASEO_APP_BASE_URL`, then `app.baseUrl`. |
| `PASEO_SERVICE_PROXY_ENABLED` | `daemon.serviceProxy.enabled` | `false` turns it off. |

```json
{
  "daemon": {
    "serviceProxy": {
      "listen": "10.0.0.5:6780",
      "publicBaseUrl": "https://paseo.example.com"
    }
  }
}
```

After changing a setting, run `paseo plugin reload service-proxy`. Changed environment variables need a
daemon restart.

You also need a wildcard DNS record and certificate for `*.paseo.example.com`, and a reverse proxy that
sends that name to the listen address. The proxy must keep the `Host` header and pass WebSocket upgrades.

## Behavior

- A dev server that isn't ready yet is retried until it accepts connections. The URL then appears
  once it answers with something other than 503 (a loading page), or after 20 seconds.
- If you stop a share while its service keeps running, it stays stopped until the service restarts.
- A service you shared through another provider is left alone.
- Two workspaces can't use the same hostname. The second one isn't shared until the first stops.
- The URL keeps the branch name the service started with. Restart the service after renaming a branch.

## Security

The plugin adds no login. Anyone who can reach the listen address can open your running services, so
bind it to a private address and let only your reverse proxy connect to it.

Paseo's plugin API can register a tunnel provider but can't open a tunnel, so automatic sharing uses
Paseo's internal client over the local daemon connection. A Paseo update could break that part. Sharing
from the Scripts menu uses the public API only.

## Development

```bash
npm install --legacy-peer-deps
npm run typecheck
npm test
```
