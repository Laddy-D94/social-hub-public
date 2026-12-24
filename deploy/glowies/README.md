# social-hub on <your-host>

Turso plan-locked the `social-inbox` database (reads and writes both fail). The MCP server and the database move to Laine's tailnet-only box, <your-host>. Vercel stays deployed and unused. The poller host keeps the pollers and talks to sqld over the tailnet.

This directory is the stack definition. Nothing here has been started on <your-host>, and this repo does not change the poller host's `.env`, the Switchboard connector, Vercel env, or Turso.

## Why Docker Compose

sqld ships as a container image with its own data directory. Compose publishes that one port on `127.0.0.1` and on the tailnet address, and it keeps the data in a named volume that `docker compose down` does not delete. The MCP process uses the host network so `HOST` is the real listen address (`127.0.0.1` or `<tailnet-ip>`), which a bridge publish would hide behind `0.0.0.0` inside the container. One file describes both processes. No Tailscale Funnel.

Ports already in use on that box, and not used here: `18081`, `8010`, `8011`, `8788` (8788 is the MCP port, not sqld). sqld HTTP is `18082`.

## Layout

| Process | Bind | Port |
| --- | --- | --- |
| `sqld` (libSQL server v0.24.33) | `127.0.0.1` and `<tailnet-ip>` only | `18082` |
| `npm run mcp:http` | `HOST` from env: `127.0.0.1` or `<tailnet-ip>` | `8788` |

gRPC (`5001`) and the sqld admin API are not published. Nothing binds `0.0.0.0`.

## Setup

Checkout on the box:

```bash
sudo -u <deploy-user> -i
mkdir -p /home/<deploy-user>/stacks
git clone git@github.com:Laddy-D94/social-hub.git /home/<deploy-user>/stacks/social-hub
cd /home/<deploy-user>/stacks/social-hub
```

Use whichever branch Laine has sealed. The commands below assume the checkout root is `/home/<deploy-user>/stacks/social-hub`.

Create the env file from the placeholders. Fill it on the box. Do not commit it, and do not paste the values into chat.

```bash
cp deploy/glowies/.env.example deploy/glowies/.env
```

Mint the sqld JWT next to that file (the key and the token stay on disk, mode `0600`):

```bash
openssl genpkey -algorithm Ed25519 -out deploy/glowies/jwt.key
chmod 600 deploy/glowies/jwt.key
SQLD_JWT_PRIVATE_KEY_PATH=deploy/glowies/jwt.key \
  node deploy/glowies/mint-jwt.mjs deploy/glowies/client.jwt
```

Put the single line in `deploy/glowies/client.jwt.pub` into `SQLD_AUTH_JWT_KEY`. Put the single line in `deploy/glowies/client.jwt` into `LIBSQL_AUTH_TOKEN`. Set `SOCIAL_MCP_TOKEN` to the Desk write token Laine already uses. Leave `SOCIAL_HUB_HOST=127.0.0.1` until Switchboard is ready to move.

`SQLD_AUTH_JWT_KEY` is the Ed25519 **public** key (URL-safe base64, 32 bytes). `LIBSQL_AUTH_TOKEN` is a JWT signed by the matching private key. They are not the same string.

Start sqld, migrate once, then start the MCP server:

```bash
docker compose --env-file deploy/glowies/.env -f deploy/glowies/docker-compose.yml up -d sqld
docker compose --env-file deploy/glowies/.env -f deploy/glowies/docker-compose.yml run --rm social-hub npm run migrate
docker compose --env-file deploy/glowies/.env -f deploy/glowies/docker-compose.yml up -d
curl -sS "http://${SOCIAL_HUB_HOST:-127.0.0.1}:8788/health"
```

The health check uses `SOCIAL_HUB_HOST`. `http://127.0.0.1:8788/health` answers only while that host is `127.0.0.1`. When the process is bound to `<tailnet-ip>`, curl that address instead (`http://<tailnet-ip>:8788/health`).

`npm run migrate` is the only migration path besides process start of `mcp:http` / stdio `mcp`. Poll and send CLIs do not migrate. They check `si_schema_migrations` and exit with `run npm run migrate` when the schema is behind. Health, `initialize`, and `tools/list` do not open the database. Each migration file and its `si_schema_migrations` row commit together (`INSERT OR IGNORE`), so `npm run migrate` and an `mcp:http` start can overlap.

An empty volume is a valid start. Migrate creates the `si_*` tables. To copy an existing SQLite file in later (dry-run unless `--execute`):

```bash
npm run import:sqlite -- --source /path/to/social-inbox.db --target http://127.0.0.1:18082
npm run import:sqlite -- --source /path/to/social-inbox.db --target http://127.0.0.1:18082 --execute
```

The script prints row counts per `si_*` table. It does not print URLs or tokens. `--execute` is `INSERT OR IGNORE` on the primary key, so running it twice does not duplicate rows.

## Point the poller at <your-host>

On the poller host, in `~/Projects/social-hub/.env`, set the database URL to the tailnet sqld. Do this only when Laine says the <your-host> stack is up. This PR does not edit that file.

`@libsql/client` treats a bare `libsql://` URL as TLS. This sqld speaks plaintext HTTP on the tailnet, so the URL needs `?tls=0`:

```bash
LIBSQL_URL=libsql://<tailnet-ip>:18082?tls=0
LIBSQL_AUTH_TOKEN=<same client JWT as <your-host>>
```

`http://<tailnet-ip>:18082` is the same socket. `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` still work when `LIBSQL_URL` is unset. When `LIBSQL_URL` is set, the client sends only `LIBSQL_AUTH_TOKEN`. A leftover `TURSO_AUTH_TOKEN` is not sent, including when `LIBSQL_AUTH_TOKEN` is empty.

The timer runs `scripts/poll-all.sh` (poll only, never send). See `deploy/ship/`.

## Retarget Switchboard

When the MCP server should be reachable from the tailnet, set this in `deploy/glowies/.env` and recreate the MCP container:

```bash
SOCIAL_HUB_HOST=<tailnet-ip>
```

```bash
docker compose --env-file deploy/glowies/.env -f deploy/glowies/docker-compose.yml up -d social-hub
```

Point the Switchboard MCP client at:

```text
http://<tailnet-ip>:8788/mcp
```

Same `Authorization: Bearer <SOCIAL_MCP_TOKEN>` as today. This PR does not change the connector.

## ROLLBACK

1. Point the Switchboard connector back at the Vercel MCP URL (`https://<your-deployment>.vercel.app/mcp`). Aliases: `https://<your-deployment-alias>.vercel.app/mcp`, `https://<your-git-preview>.vercel.app/mcp`.
2. On the poller host, point `.env` back at the Turso URL (`TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`, and remove or blank `LIBSQL_URL` / `LIBSQL_AUTH_TOKEN` so the Turso names are the ones read).
3. Leave <your-host> data where it is. Do not `docker compose down -v`. Do not delete the `sqld-data` volume or `/var/lib/sqld` inside it.

Vercel can keep running. It is unused while the connector points at <your-host>, and it is the rollback target for the connector. Do not delete the <your-host> database to roll back.
