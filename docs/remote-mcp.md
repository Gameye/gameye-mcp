# Remote MCP over Streamable HTTP

`gameye-mcp` runs in local **stdio** mode by default. For hosted or shared deployments, Phase 1 adds a **stateless Streamable HTTP** transport (`POST /mcp`, plus `GET /healthz`) with strict per-request multi-tenant isolation.

---

## Architecture & Security Model (Phase 1)

- **Stateless per-request isolation.** Every `POST /mcp` request creates a fresh `McpServer`, `GameyeClient`, `ServerContext`, and `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })`, then closes them when the response completes. No API token or `GameyeClient` is ever stored globally or shared between callers.
- **Per-request Bearer authentication.** Callers authenticate with `Authorization: Bearer <gameye-api-token>`.
  - If `Authorization` is omitted, the request runs in safe **no-token mode** (bundled skills, templates, `gameye_check_dockerfile`, `gameye_context`, and read-only version checks in `gameye_update_skills` work; account tools refuse with `Token required:` and send nothing upstream).
  - If `Authorization` is malformed or uses a non-Bearer scheme, the server returns `401 Unauthorized` without echoing the header.
  - Any `GAMEYE_API_TOKEN` present in the server's own process environment is **ignored** in HTTP mode so unauthenticated callers can never inherit an operator credential.
- **Pinned Gameye environment.** Each deployment targets exactly one Gameye host via `GAMEYE_ENV=sandbox` (default) or `GAMEYE_ENV=production` (or a custom `https://` `GAMEYE_API_URL`). No tool call can switch environments. Run separate deployments (for example `mcp-sandbox.example.com` and `mcp-production.example.com`) when you need both.
- **Stateless HTTP methods.** `POST /mcp` handles JSON-RPC requests and notifications (`200` JSON or `202` for notifications). `GET /mcp` and `DELETE /mcp` return `405 Method Not Allowed` (`Allow: POST, OPTIONS`), matching the MCP Streamable HTTP specification for stateless servers without standalone SSE streams or server-side sessions.
- **DNS-rebinding, Origin, and CORS hardening.**
  - When bound to loopback (`127.0.0.1`, `localhost`, `::1`), `Host` headers are restricted to loopback hosts unless `GAMEYE_ALLOWED_HOSTS` overrides them. On non-loopback binds (`0.0.0.0`), set `GAMEYE_ALLOWED_HOSTS` if your ingress does not already enforce `Host`.
  - Requests **without** an `Origin` header (native MCP clients such as Codex, Claude Code, and Cursor) are allowed.
  - Requests **with** an `Origin` header (browser clients) are rejected with `403 Forbidden` unless the exact origin is listed in `GAMEYE_ALLOWED_ORIGINS`. Wildcards (`*`) are rejected at startup.
  - Allowed CORS responses expose `Mcp-Session-Id` and `Mcp-Protocol-Version` and set `Vary: Origin`.
- **Body limits, rate limits, and per-token launch caps.**
  - Request bodies are capped at `GAMEYE_HTTP_MAX_BODY_BYTES` (default `1048576` = 1 MiB) via both `Content-Length` pre-checks and streaming byte limits (`413 Payload Too Large`).
  - Per-caller rate limiting (`GAMEYE_HTTP_RATE_LIMIT_RPM`, default `120` req/min) buckets authenticated callers by an instance-salted HMAC-SHA256 digest of their Bearer token (raw tokens are never stored in memory maps or logged) and unauthenticated callers by client IP (`X-Forwarded-For` is trusted only when `GAMEYE_TRUST_PROXY=1`).
  - Session launch guardrails (`GAMEYE_MAX_SESSIONS`, `GAMEYE_MAX_TTL`, `GAMEYE_MAX_LAUNCHES`, `GAMEYE_STOP_OWN_ONLY`) are tracked per Bearer-token HMAC digest in a bounded LRU map (never across tenants). Because HTTP instances are horizontally scaled and stateless, always configure organization-level quotas in Gameye as well.
- **Remote-safe tool surface.** Local-filesystem and local-process actions are blocked in HTTP mode:
  - `gameye_create_token` — disabled (writes minted secret to a local server file path). Use the Gameye Admin Panel or stdio mode.
  - `gameye_get_artifacts` — disabled (streams a tar archive to server local disk). Call Gameye's `GET /artifacts` directly or use stdio mode.
  - `gameye_update_skills` — skips all local filesystem inspection and refuses `apply: true`; read-only version checks against GitHub and the bundled pack still work.
  - All other Gameye API tools, bundled skills (`gameye_list_skills`, `gameye_get_skill`), templates (`gameye_get_template`), `gameye_check_dockerfile`, and `gameye_context` work normally.

---

## Running Locally in HTTP Mode

```bash
# Via environment variable
GAMEYE_TRANSPORT=http GAMEYE_ENV=sandbox npx -y gameye-mcp

# Via CLI flag
npx -y gameye-mcp --http

# Or via the dedicated HTTP entrypoint after building
npm run build
node dist/http.js
```

### HTTP Environment Variables

| Variable | Default | Description |
|---|---|---|
| `GAMEYE_TRANSPORT` | `stdio` | Set to `http` (or pass `--http`) to start the Streamable HTTP server. |
| `GAMEYE_HTTP_HOST` | `127.0.0.1` | Bind interface. Set to `0.0.0.0` inside containers (`remote-http` Docker target sets this automatically). |
| `GAMEYE_HTTP_PORT` / `PORT` | `8080` | TCP port (`GAMEYE_HTTP_PORT` overrides `PORT`). |
| `GAMEYE_MCP_PATH` | `/mcp` | Path for the Streamable HTTP MCP endpoint. |
| `GAMEYE_ENV` | `sandbox` | Pinned Gameye environment: `sandbox` or `production`. |
| `GAMEYE_ALLOWED_ORIGINS` | *(empty)* | Comma-separated explicit browser origins allowed via CORS (e.g. `https://claude.ai,https://chatgpt.com`). Wildcard `*` is rejected. |
| `GAMEYE_ALLOWED_HOSTS` | *(loopback only)* | Optional comma-separated allowed `Host` headers for DNS-rebinding protection. |
| `GAMEYE_HTTP_MAX_BODY_BYTES` | `1048576` | Max request body size in bytes (1 MiB default). |
| `GAMEYE_HTTP_RATE_LIMIT_RPM` | `120` | Requests per minute per caller bucket (`0` disables). |
| `GAMEYE_TRUST_PROXY` | `0` | Set to `1` behind a trusted reverse proxy (Cloud Run, Fly.io, GKE Ingress) so unauthenticated rate limiting uses the first `X-Forwarded-For` IP. |

---

## Deploying Remote MCP

Build the dedicated non-root `remote-http` container target:

```bash
docker build --target remote-http -t gameye-mcp-http:latest .
```

The default `docker build .` target remains `stdio` for backwards compatibility.

### Google Cloud Run

Cloud Run terminates TLS, injects `PORT=8080`, and scales horizontally cleanly with stateless Streamable HTTP:

```bash
# Build and push to Artifact Registry
docker build --target remote-http \
  -t REGION-docker.pkg.dev/PROJECT_ID/mcp/gameye-mcp:latest .
docker push REGION-docker.pkg.dev/PROJECT_ID/mcp/gameye-mcp:latest

# Deploy (sandbox)
gcloud run deploy gameye-mcp-sandbox \
  --image REGION-docker.pkg.dev/PROJECT_ID/mcp/gameye-mcp:latest \
  --region REGION \
  --port 8080 \
  --allow-unauthenticated \
  --set-env-vars "GAMEYE_ENV=sandbox,GAMEYE_TRUST_PROXY=1,GAMEYE_ALLOWED_HOSTS=mcp.example.com" \
  --min-instances 0 \
  --max-instances 10 \
  --concurrency 80 \
  --timeout 150
```

Configure a startup/liveness HTTP probe on `/healthz`. Do **not** set `GAMEYE_API_TOKEN` in Cloud Run env vars; callers supply their own `Authorization: Bearer` header.

### Fly.io

Create a `fly.toml`:

```toml
app = "gameye-mcp-sandbox"
primary_region = "ams"

[build]
  dockerfile = "Dockerfile"
  target = "remote-http"

[env]
  GAMEYE_ENV = "sandbox"
  GAMEYE_TRUST_PROXY = "1"
  GAMEYE_HTTP_HOST = "0.0.0.0"
  PORT = "8080"

[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = "stop"
  auto_start_machines = true
  min_machines_running = 0

  [[http_service.checks]]
    interval = "15s"
    timeout = "3s"
    method = "GET"
    path = "/healthz"
```

Deploy with:

```bash
fly deploy
```

### Google Kubernetes Engine (GKE)

Minimal `Deployment` + `Service` (terminate TLS at your Gateway / Ingress controller and set `GAMEYE_TRUST_PROXY=1`):

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: gameye-mcp-sandbox
spec:
  replicas: 2
  selector:
    matchLabels:
      app: gameye-mcp-sandbox
  template:
    metadata:
      labels:
        app: gameye-mcp-sandbox
    spec:
      containers:
        - name: gameye-mcp
          image: ghcr.io/gameye/gameye-mcp-http:latest
          ports:
            - containerPort: 8080
          env:
            - name: GAMEYE_ENV
              value: "sandbox"
            - name: GAMEYE_TRUST_PROXY
              value: "1"
            - name: GAMEYE_ALLOWED_HOSTS
              value: "mcp.example.com"
          readinessProbe:
            httpGet:
              path: /healthz
              port: 8080
            initialDelaySeconds: 3
            periodSeconds: 10
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8080
            initialDelaySeconds: 10
            periodSeconds: 30
          securityContext:
            runAsNonRoot: true
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
---
apiVersion: v1
kind: Service
metadata:
  name: gameye-mcp-sandbox
spec:
  selector:
    app: gameye-mcp-sandbox
  ports:
    - port: 80
      targetPort: 8080
```

Because remote HTTP mode never writes to local disk, `readOnlyRootFilesystem: true` works out of the box.

### Cloudflare Workers

`gameye-mcp` ships a native Cloudflare Workers entrypoint (`src/worker.ts`) backed by `@modelcontextprotocol/sdk`'s `WebStandardStreamableHTTPServerTransport` and a ready-to-use template [`wrangler.jsonc`](../wrangler.jsonc) with `nodejs_compat`.

- Never commit `account_id`, personal `workers.dev` URLs, or `GAMEYE_API_TOKEN` into `wrangler.jsonc`. Pass `CLOUDFLARE_ACCOUNT_ID` via your shell environment when deploying.
- Any `GAMEYE_API_TOKEN` variable set in the Worker environment is strictly ignored; callers authenticate per request with `Authorization: Bearer <token>`.
- `GAMEYE_ENV` (`sandbox` or `production`), `GAMEYE_ALLOWED_ORIGINS`, `GAMEYE_ALLOWED_HOSTS`, `GAMEYE_HTTP_MAX_BODY_BYTES`, and `GAMEYE_HTTP_RATE_LIMIT_RPM` can be configured as Worker `vars`.
- Rate limiting and per-token `SessionLimiter` counters run per Worker isolate; for strict global enforcement across all edge PoPs, pair with Cloudflare Rate Limiting rules / Durable Objects and Gameye organization quotas.

Deploy to a staging or production Worker:

```bash
# Authenticate once
npx wrangler login

# Deploy sandbox Worker using the template wrangler.jsonc
CLOUDFLARE_ACCOUNT_ID=<your-account-id> npx wrangler deploy \
  --name gameye-mcp-sandbox \
  --var GAMEYE_ENV:sandbox

# Optional: pin allowed browser origins or custom domain host
CLOUDFLARE_ACCOUNT_ID=<your-account-id> npx wrangler deploy \
  --name gameye-mcp-sandbox \
  --var GAMEYE_ENV:sandbox \
  --var GAMEYE_ALLOWED_ORIGINS:https://claude.ai \
  --var GAMEYE_ALLOWED_HOSTS:mcp.example.com
```

Verify the deployed Worker:

```bash
curl -fsS https://<worker-subdomain>.workers.dev/healthz
```

---

## MCP Client Configuration

Replace `https://mcp.example.com/mcp` with your deployed endpoint and supply your Gameye API token (use the narrowest scope recipe you need; omit the `Authorization` header to connect in token-free mode).

### Codex

In your Codex config (`config.toml`):

```toml
[mcp_servers.gameye]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "GAMEYE_API_TOKEN"
```

Then export `GAMEYE_API_TOKEN` in your shell before running `codex`.

### Claude Code

```bash
claude mcp add --transport http gameye https://mcp.example.com/mcp \
  --header "Authorization: Bearer ${GAMEYE_API_TOKEN}"
```

Or in `.mcp.json` (project/user config):

```json
{
  "mcpServers": {
    "gameye": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${GAMEYE_API_TOKEN}"
      }
    }
  }
}
```

### Cursor

In `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "gameye": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${env:GAMEYE_API_TOKEN}"
      }
    }
  }
}
```

---

## Phase 2 Architecture Plan: OAuth 2.1 + Directory Readiness

Phase 1 uses direct Gameye Bearer tokens for developer clients (Codex, Claude Code, Cursor). Phase 2 adds **OAuth 2.1** so browser-native hosts (ChatGPT, Claude.ai, MCP clients with built-in OAuth discovery) can sign users into Gameye without copying API tokens.

### 1. Protected Resource Metadata (RFC 9728)

Expose `GET /.well-known/oauth-protected-resource` (and path-scoped `/.well-known/oauth-protected-resource/mcp`) from the MCP server:

```json
{
  "resource": "https://mcp.example.com/mcp",
  "authorization_servers": ["https://auth.example.com"],
  "scopes_supported": [
    "session:read",
    "session:start",
    "session:stop",
    "session:write",
    "logs:read",
    "regions:read",
    "region:read",
    "application:read",
    "application:write"
  ],
  "bearer_methods_supported": ["header"]
}
```

When an unauthenticated caller hits an OAuth-protected account tool (or when the server is configured in OAuth-required mode), respond with `401 Unauthorized` and:

```http
WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="session:read logs:read regions:read region:read application:read"
```

When an authenticated caller triggers a `403` missing-scope error from Gameye (`GameyeError.requiredScope`), return `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="<required-scope>"` so MCP clients can automatically step up scopes.

### 2. Authorization Server Metadata (RFC 8414) & PKCE (OAuth 2.1)

The Gameye Authorization Server (or a dedicated OAuth broker fronting Gameye user auth + short-lived scoped API token minting) serves `GET /.well-known/oauth-authorization-server`:

- `issuer`, `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `jwks_uri`
- `response_types_supported: ["code"]`
- `grant_types_supported: ["authorization_code", "refresh_token"]`
- `code_challenge_methods_supported: ["S256"]` (**PKCE mandatory**, no implicit or plain-verifier grants)
- `token_endpoint_auth_methods_supported: ["none", "client_secret_post"]`
- Enforce **Resource Indicators (RFC 8707)** (`resource=https://mcp.example.com/mcp`) so issued access tokens carry `aud: "https://mcp.example.com/mcp"` and cannot be replayed against unrelated services.
- Keep access tokens short-lived (15–60 min) with rotating refresh tokens; bind each issued access token to the user's selected organization, environment (`sandbox` or `production`), and approved scope recipe (Observer / Operator / Deployer).

### 3. Dynamic Client Registration (RFC 7591) & Client ID Metadata

- Implement `POST /register` (RFC 7591 DCR) for clients like Claude and ChatGPT that register dynamically on first connect, with strict redirect URI validation (HTTPS only, plus `http://127.0.0.1` / `http://localhost` for native CLI loopback callbacks), rate limiting, and automatic cleanup of unused registrations.
- Also support MCP's Client ID Metadata Documents (`client_id` as an HTTPS URL) so static-metadata clients do not require DCR writes.

### 4. Token Validation & Upstream Delegation

- Validate incoming OAuth JWTs locally against `jwks_uri` (checking `iss`, `aud` == resource URL, `exp`, `nbf`, and `scope`) before exchanging or decrypting the bound short-lived Gameye API token (never expose long-lived raw Gameye API keys inside opaque browser-accessible tokens without encryption/scoping).
- Preserve Phase 1's per-request isolation: the validated principal's `sub` + `org_id` replaces the raw token HMAC as the key for rate limiting and per-user session launch guardrails (backed by Redis or Cloud Memorystore for multi-replica consistency).

### 5. ChatGPT Apps / Connectors Directory Submission Checklist

- [ ] **HTTPS Streamable HTTP endpoint** deployed on a stable custom domain (`https://mcp.example.com/mcp`) with TLS 1.2+, `/healthz`, and zero local-FS tools exposed.
- [ ] **OAuth 2.1 end-to-end verified**: RFC 9728 protected resource metadata, RFC 8414 auth server metadata, RFC 7591 DCR, PKCE (`S256`), RFC 8707 `resource` audience binding, and step-up `insufficient_scope` handling.
- [ ] **Allowed origins configured**: add ChatGPT / OpenAI web origins to `GAMEYE_ALLOWED_ORIGINS` with `Access-Control-Expose-Headers: Mcp-Session-Id, Mcp-Protocol-Version`.
- [ ] **Tool metadata & annotations audited**: every tool has a concise `title`, accurate `description`, JSON-schema-compatible input schema, and all four MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) explicitly set; write/destructive tools (`gameye_launch_session`, `gameye_stop_session`, `gameye_edit_application`, `gameye_create_application`) trigger host confirmation prompts accurately.
- [ ] **Tool surface curation for directory review**: either hide or clearly exclude disabled local-only tools (`gameye_create_token`, `gameye_get_artifacts`) behind a remote-directory profile if the directory reviewer rejects tools that always return errors.
- [ ] **Least-privilege default scope**: default OAuth consent to the **Observer** recipe (read-only), stepping up to **Operator** / **Deployer** only when explicitly requested.
- [ ] **Compliance & review collateral**: public privacy policy, terms of service, support contact (`https://helpdesk.gameye.com/`), sandbox reviewer test account/instructions, and clear data-handling disclosure (no session `env` values returned, tokens masked on every response, zero prompt/payload retention).
