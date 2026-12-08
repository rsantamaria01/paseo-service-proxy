Service Proxy gives every running workspace service a stable URL on your own domain, such as
`https://web--my-branch--my-project.paseo.example.com`. Services are shared automatically when they
start.

It reads the `daemon.serviceProxy` settings and `PASEO_SERVICE_PROXY_*` variables that Paseo used until
0.18. You need a wildcard DNS record and certificate, and a reverse proxy in front of the host.

**Access.** It listens on the address you configure and forwards to services running on this host. It
adds no login. It reads `config.json` and connects to the local Paseo daemon to list workspaces and
open tunnels. It contacts no outside service.
