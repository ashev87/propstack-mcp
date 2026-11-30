# Self-hosting: Propstack MCP + n8n on your own server

This folder runs everything a brokerage needs on one server (for example a
Hetzner VPS in Germany):

| Service | What it does | Reached at |
|---|---|---|
| `propstack-mcp` | Propstack MCP server in HTTP mode | `https://MCP_DOMAIN/mcp` (through Caddy) and `http://propstack-mcp:3000/mcp` inside the network |
| `n8n` | Automations, 24/7 | `https://N8N_DOMAIN` |
| `postgres` | n8n's database | internal only |
| `caddy` | HTTPS certificates (Let's Encrypt) and reverse proxy | ports 80 and 443 |

## 1. Server and DNS

- A Linux server with Docker and the Docker Compose plugin. 2 vCPU / 4 GB RAM is plenty.
- Two DNS A records pointing to the server's IP, e.g. `mcp.example.de` and `n8n.example.de`.
- Ports 80 and 443 open. Nothing else needs to be public.

## 2. Configure

```bash
git clone https://github.com/ashev87/propstack-mcp.git
cd propstack-mcp/deploy
cp .env.example .env
openssl rand -hex 32   # run three times: MCP_AUTH_TOKEN, N8N_ENCRYPTION_KEY, POSTGRES_PASSWORD
nano .env
```

## 3. Start

```bash
docker compose up -d --build
docker compose logs -f propstack-mcp
curl https://mcp.example.de/health        # {"status":"ok","version":"..."}
```

Then open `https://n8n.example.de` and create the n8n owner account straight away.

## 4. Connect Claude

On a Team or Enterprise plan an Owner adds the connector once for the organization:

1. **Settings > Connectors > Add custom connector**
2. URL: `https://mcp.example.de/mcp`
3. Authentication: a request header `Authorization` with the value `Bearer <MCP_AUTH_TOKEN>`
   (in the dialog's advanced settings).

If your plan's dialog offers no request-header option, check Anthropic's
current connector documentation for the supported authentication types; OAuth
support in this server is planned.

Each member then turns the connector on for themselves. It works in Claude on
the web, desktop and mobile. Claude reaches the server from Anthropic's cloud,
so the server must be reachable from the internet; the token is what keeps
others out.

## 5. Use it from n8n

Inside the same Compose network, n8n's MCP Client node can call
`http://propstack-mcp:3000/mcp` with the header
`Authorization: Bearer <MCP_AUTH_TOKEN>`. Traffic between the two never leaves
the server.

## Recommended setup: Claude reads, n8n writes

For a team, give Claude read access and route writes through a few fixed n8n
workflows (for example `log_call_note`) that check the data and log every run.
Run a second, read-only MCP instance for the Claude connector:

```yaml
  propstack-mcp-readonly:
    build: ..
    restart: unless-stopped
    environment:
      PROPSTACK_API_KEY: ${PROPSTACK_API_KEY}
      MCP_AUTH_TOKEN: ${MCP_AUTH_TOKEN}
      MCP_ALLOWED_HOSTS: ${MCP_DOMAIN}
      PROPSTACK_READONLY: "true"
    expose:
      - "3000"
```

and point Caddy's `MCP_DOMAIN` block at `propstack-mcp-readonly:3000`.

## Updates and backups

```bash
git pull && docker compose up -d --build   # update
docker compose exec postgres pg_dump -U n8n n8n > n8n-$(date +%F).sql   # back up n8n
```

Keep `.env` (especially `N8N_ENCRYPTION_KEY`) somewhere safe: without it n8n
cannot decrypt its stored credentials.

## Data protection

The server stores no Propstack data; it passes requests between Claude and
Propstack. The request log holds method, tool name, status and duration, never
arguments or results. Data that Claude reads is processed by the LLM provider,
so see the **Datenschutz (DSGVO)** section of the main README.
