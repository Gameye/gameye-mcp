// Cloudflare Workers (Web Standard Fetch) adapter for Remote MCP over Streamable HTTP.
//
// Uses WebStandardStreamableHTTPServerTransport in stateless per-request mode so
// the exact same remote-safe tools, per-request Bearer auth isolation, Origin/CORS/Host
// guards, 1 MiB request body limit, /healthz, and GAMEYE_ENV=sandbox|production
// pinning run natively on Cloudflare Workers with `nodejs_compat`.

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { GameyeClient } from "./client.js";
import { ConfigError, resolveConfig, type ResolvedConfig } from "./env.js";
import {
  extractBearerToken,
  isHostAllowed,
  normalizeOrigin,
  resolveHttpConfig,
  type HttpServerConfig,
} from "./http-config.js";
import { HttpSafeguards } from "./http-guards.js";
import { createServer } from "./server.js";
import type { SkillsEnv } from "./skills.js";
import type { ServerContext } from "./tools/common.js";
import { registerAllTools } from "./tools/register.js";
import { VERSION as defaultVersion } from "./version.js";

const CORS_ALLOW_METHODS = "POST, GET, DELETE, OPTIONS";
const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID";
const CORS_EXPOSE_HEADERS = "Mcp-Session-Id, Mcp-Protocol-Version";

export type WorkerEnv = Record<string, unknown>;

export interface WorkerHandlerOptions {
  /** Base Gameye environment config (token field is strictly ignored in remote mode). */
  config: Omit<ResolvedConfig, "token" | "hasToken">;
  httpConfig: HttpServerConfig;
  version?: string;
  safeguards?: HttpSafeguards;
  /** Optional SkillsEnv override for tests. */
  skillsEnv?: SkillsEnv;
}

function baseSecurityHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers(extra);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return headers;
}

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  const headers = baseSecurityHeaders(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  extraHeaders?: Record<string, string>
): Response {
  return jsonResponse(status, { jsonrpc: "2.0", error: { code, message }, id: null }, extraHeaders);
}

function parsePathname(rawUrl: string): string {
  try {
    const pathname = new URL(rawUrl).pathname;
    return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  } catch {
    return "";
  }
}

function hostFromRequest(request: Request): string | undefined {
  const header = request.headers.get("host");
  if (header) return header;
  try {
    return new URL(request.url).host || undefined;
  } catch {
    return undefined;
  }
}

function clientIpFromRequest(request: Request, trustProxy: boolean): string {
  // Cloudflare always sets CF-Connecting-IP at the edge; fall back to X-Forwarded-For if trusted.
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  if (trustProxy) {
    const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
  }
  return "unknown";
}

/**
 * Extract string Worker env vars while strictly ignoring GAMEYE_API_TOKEN so an
 * operator secret can never leak to unauthenticated callers.
 */
export function resolveWorkerEnv(env: WorkerEnv | undefined): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {
    // Workers run behind Cloudflare's edge rather than a loopback bind address;
    // Host allowlisting is enabled whenever GAMEYE_ALLOWED_HOSTS is explicitly set.
    GAMEYE_HTTP_HOST: "0.0.0.0",
  };
  if (!env) return out;
  for (const [key, value] of Object.entries(env)) {
    if (key === "GAMEYE_API_TOKEN") continue;
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * Build a Web Standard `(request: Request) => Promise<Response>` handler for
 * `/healthz` and the stateless Streamable HTTP MCP endpoint.
 */
export function createWorkerHandler(
  options: WorkerHandlerOptions
): (request: Request) => Promise<Response> {
  const version = options.version ?? defaultVersion;
  const { config, httpConfig } = options;
  const safeguards =
    options.safeguards ??
    new HttpSafeguards({ limits: config.limits, rateLimitRpm: httpConfig.rateLimitRpm });
  const allowedOriginSet = new Set(httpConfig.allowedOrigins);

  return async (request: Request): Promise<Response> => {
    const pathname = parsePathname(request.url);
    const method = request.method.toUpperCase();

    // ─── Health check ────────────────────────────────────────────────────────
    if (pathname === "/healthz") {
      if (method === "HEAD") {
        const headers = baseSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" });
        return new Response(null, { status: 200, headers });
      }
      if (method !== "GET") {
        return jsonResponse(405, { error: "Method Not Allowed" }, { Allow: "GET, HEAD" });
      }
      return jsonResponse(200, {
        status: "ok",
        server: "gameye",
        version,
        transport: "streamable-http",
        environment: config.environment,
        host: config.host,
      });
    }

    // ─── Unknown route ───────────────────────────────────────────────────────
    if (pathname !== httpConfig.mcpPath) {
      return jsonResponse(404, { error: "Not Found" });
    }

    // ─── DNS-rebinding & Origin/CORS validation ──────────────────────────────
    const corsHeaders: Record<string, string> = {
      Vary: "Origin",
      "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
    };

    if (!isHostAllowed(hostFromRequest(request), httpConfig.allowedHosts)) {
      return jsonRpcErrorResponse(403, -32000, "Forbidden: Host header is not allowed.", corsHeaders);
    }

    const rawOrigin = request.headers.get("origin");
    if (rawOrigin !== null) {
      const normalizedOrigin = normalizeOrigin(rawOrigin);
      if (!normalizedOrigin || !allowedOriginSet.has(normalizedOrigin)) {
        return jsonRpcErrorResponse(403, -32000, "Forbidden: Origin is not allowed.", corsHeaders);
      }
      corsHeaders["Access-Control-Allow-Origin"] = normalizedOrigin;
      corsHeaders["Access-Control-Allow-Methods"] = CORS_ALLOW_METHODS;
      corsHeaders["Access-Control-Allow-Headers"] = CORS_ALLOW_HEADERS;
    }

    if (method === "OPTIONS") {
      const headers = baseSecurityHeaders({ ...corsHeaders, "Access-Control-Max-Age": "86400" });
      return new Response(null, { status: 204, headers });
    }

    // ─── Stateless Streamable HTTP method rules ──────────────────────────────
    if (method === "GET") {
      return jsonRpcErrorResponse(
        405,
        -32000,
        "Method Not Allowed: standalone SSE streams are not supported in stateless HTTP mode.",
        { ...corsHeaders, Allow: "POST, OPTIONS" }
      );
    }

    if (method === "DELETE") {
      return jsonRpcErrorResponse(
        405,
        -32000,
        "Method Not Allowed: session termination is not supported in stateless HTTP mode.",
        { ...corsHeaders, Allow: "POST, OPTIONS" }
      );
    }

    if (method !== "POST") {
      return jsonRpcErrorResponse(405, -32000, "Method Not Allowed.", {
        ...corsHeaders,
        Allow: "POST, OPTIONS",
      });
    }

    // ─── Per-request Bearer auth extraction (never uses Worker env token) ────
    const authHeader = request.headers.get("authorization") ?? undefined;
    const auth = extractBearerToken(authHeader);
    if (!auth.ok) {
      return jsonRpcErrorResponse(401, -32000, `Unauthorized: ${auth.reason}`, {
        ...corsHeaders,
        "WWW-Authenticate": 'Bearer error="invalid_request"',
      });
    }
    const bearerToken = auth.token;
    const hasToken = bearerToken !== undefined;

    // ─── Per-caller rate limiting ────────────────────────────────────────────
    const rateBucketKey = hasToken
      ? `token:${safeguards.tokenKey(bearerToken)}`
      : `anon:${clientIpFromRequest(request, httpConfig.trustProxy)}`;
    const rateDecision = safeguards.checkRateLimit(rateBucketKey);
    if (!rateDecision.allowed) {
      return jsonRpcErrorResponse(
        429,
        -32000,
        "Too Many Requests: rate limit exceeded. Retry later.",
        { ...corsHeaders, "Retry-After": String(rateDecision.retryAfterSec ?? 60) }
      );
    }

    // ─── Early Content-Length check before instantiating MCP stack ───────────
    const rawContentLength = request.headers.get("content-length");
    if (rawContentLength !== null) {
      const contentLength = Number(rawContentLength);
      if (Number.isFinite(contentLength) && contentLength > httpConfig.maxBodyBytes) {
        return jsonRpcErrorResponse(
          413,
          -32000,
          `Payload Too Large: request body exceeds the ${httpConfig.maxBodyBytes}-byte limit.`,
          corsHeaders
        );
      }
    }

    // ─── Fresh isolated per-request McpServer, GameyeClient & Transport ──────
    const client = new GameyeClient({
      token: bearerToken ?? "",
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
    });
    const ctx: ServerContext = {
      environment: config.environment,
      host: config.host,
      baseUrl: config.baseUrl,
      version,
      hasToken,
      limits: config.limits,
      mask: (text) => client.maskToken(text),
      transport: "http",
    };

    const mcpServer = createServer(version, { hasToken, transport: "http" });
    const sessionLimiter = hasToken ? safeguards.limiterForToken(bearerToken) : undefined;
    registerAllTools(mcpServer, client, ctx, { sessionLimiter, skillsEnv: options.skillsEnv });
    mcpServer.server.oninitialized = () =>
      client.setClientName(mcpServer.server.getClientVersion()?.name);

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: httpConfig.maxBodyBytes,
    });

    try {
      await mcpServer.connect(transport);
      const rawResponse = await transport.handleRequest(request);
      const headers = new Headers(rawResponse.headers);
      for (const [k, v] of baseSecurityHeaders(corsHeaders).entries()) {
        headers.set(k, v);
      }
      return new Response(rawResponse.body, {
        status: rawResponse.status,
        statusText: rawResponse.statusText,
        headers,
      });
    } catch (err) {
      // Never log Authorization headers or raw tokens.
      const msg = client.maskToken(err instanceof Error ? err.message : String(err));
      console.error(`gameye-mcp [worker]: request failed (${method} ${pathname}): ${msg}`);
      return jsonRpcErrorResponse(500, -32603, "Internal server error.", corsHeaders);
    } finally {
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  };
}

// Cache per-isolate safeguards keyed by config signature so per-token rate and
// launch limits persist across warm isolate invocations without leaking tokens.
const isolateSafeguards = new Map<string, HttpSafeguards>();

function getIsolateSafeguards(config: Omit<ResolvedConfig, "token" | "hasToken">, httpConfig: HttpServerConfig): HttpSafeguards {
  const sig = JSON.stringify({ limits: config.limits, rateLimitRpm: httpConfig.rateLimitRpm });
  let guards = isolateSafeguards.get(sig);
  if (!guards) {
    if (isolateSafeguards.size >= 8) isolateSafeguards.clear();
    guards = new HttpSafeguards({ limits: config.limits, rateLimitRpm: httpConfig.rateLimitRpm });
    isolateSafeguards.set(sig, guards);
  }
  return guards;
}

/** Create a Worker Fetch handler directly from a Cloudflare Worker `env` object. */
export function createWorkerHandlerFromEnv(
  env: WorkerEnv | undefined,
  overrides?: { version?: string; safeguards?: HttpSafeguards; skillsEnv?: SkillsEnv }
): (request: Request) => Promise<Response> {
  const normalized = resolveWorkerEnv(env);
  const baseConfig = resolveConfig(normalized);
  const httpConfig = resolveHttpConfig(normalized);
  const config: Omit<ResolvedConfig, "token" | "hasToken"> = {
    environment: baseConfig.environment,
    baseUrl: baseConfig.baseUrl,
    host: baseConfig.host,
    timeoutMs: baseConfig.timeoutMs,
    limits: baseConfig.limits,
  };
  const safeguards = overrides?.safeguards ?? getIsolateSafeguards(config, httpConfig);
  return createWorkerHandler({
    config,
    httpConfig,
    version: overrides?.version,
    safeguards,
    skillsEnv: overrides?.skillsEnv,
  });
}

/** Cloudflare Workers module entrypoint. */
export default {
  async fetch(request: Request, env: WorkerEnv = {}): Promise<Response> {
    try {
      const handler = createWorkerHandlerFromEnv(env);
      return await handler(request);
    } catch (err) {
      if (err instanceof ConfigError) {
        console.error(`gameye-mcp [worker]: configuration error: ${err.message}`);
        return jsonRpcErrorResponse(500, -32603, "Server configuration error.");
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`gameye-mcp [worker]: unexpected error: ${msg}`);
      return jsonRpcErrorResponse(500, -32603, "Internal server error.");
    }
  },
};
