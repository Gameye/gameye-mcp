#!/usr/bin/env node
// Remote MCP server over Streamable HTTP (stateless, multi-tenant per-request isolation).
//
// Each POST /mcp request creates a fresh McpServer, GameyeClient, ServerContext
// and StreamableHTTPServerTransport({ sessionIdGenerator: undefined }).
// Credentials are extracted per request from `Authorization: Bearer <token>` and
// NEVER shared across requests or read from the server's GAMEYE_API_TOKEN env.

import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { BETA_NOTICE } from "./beta.js";
import { GameyeClient } from "./client.js";
import { ConfigError, loadConfigOrExit, type ResolvedConfig } from "./env.js";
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

export interface HttpHandlerOptions {
  /** Base Gameye environment config (token field is strictly ignored in HTTP mode). */
  config: Omit<ResolvedConfig, "token" | "hasToken">;
  httpConfig: HttpServerConfig;
  version?: string;
  safeguards?: HttpSafeguards;
  /** Optional SkillsEnv override for tests. */
  skillsEnv?: SkillsEnv;
}

function setBaseSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

function writeJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  extraHeaders: Record<string, string> = {}
): void {
  writeJson(
    res,
    status,
    { jsonrpc: "2.0", error: { code, message }, id: null },
    extraHeaders
  );
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function parsePathname(rawUrl: string | undefined): string {
  try {
    const pathname = new URL(rawUrl ?? "/", "http://localhost").pathname;
    return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  } catch {
    return "";
  }
}

/**
 * Build the Node.js HTTP request handler for `/healthz` and the stateless
 * Streamable HTTP MCP endpoint (`httpConfig.mcpPath`, default `/mcp`).
 */
export function createHttpHandler(
  options: HttpHandlerOptions
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const version = options.version ?? defaultVersion;
  const { config, httpConfig } = options;
  const safeguards =
    options.safeguards ??
    new HttpSafeguards({ limits: config.limits, rateLimitRpm: httpConfig.rateLimitRpm });
  const allowedOriginSet = new Set(httpConfig.allowedOrigins);

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    setBaseSecurityHeaders(res);
    const pathname = parsePathname(req.url);
    const method = (req.method ?? "GET").toUpperCase();

    // ─── Health check ────────────────────────────────────────────────────────
    if (pathname === "/healthz") {
      if (method === "HEAD") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end();
        return;
      }
      if (method !== "GET") {
        writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      writeJson(res, 200, {
        status: "ok",
        server: "gameye",
        version,
        transport: "streamable-http",
        environment: config.environment,
        host: config.host,
      });
      return;
    }

    // ─── Unknown route ───────────────────────────────────────────────────────
    if (pathname !== httpConfig.mcpPath) {
      writeJson(res, 404, { error: "Not Found" });
      return;
    }

    // ─── DNS-rebinding & Origin/CORS validation ──────────────────────────────
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);

    if (!isHostAllowed(req.headers.host, httpConfig.allowedHosts)) {
      writeJsonRpcError(res, 403, -32000, "Forbidden: Host header is not allowed.");
      return;
    }

    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      const originHeader = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
      const normalizedOrigin = normalizeOrigin(originHeader);
      if (!normalizedOrigin || !allowedOriginSet.has(normalizedOrigin)) {
        writeJsonRpcError(res, 403, -32000, "Forbidden: Origin is not allowed.");
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", normalizedOrigin);
      res.setHeader("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
      res.setHeader("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
    }

    if (method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Max-Age": "86400" });
      res.end();
      return;
    }

    // ─── Stateless Streamable HTTP method rules ──────────────────────────────
    if (method === "GET") {
      writeJsonRpcError(
        res,
        405,
        -32000,
        "Method Not Allowed: standalone SSE streams are not supported in stateless HTTP mode.",
        { Allow: "POST, OPTIONS" }
      );
      return;
    }

    if (method === "DELETE") {
      writeJsonRpcError(
        res,
        405,
        -32000,
        "Method Not Allowed: session termination is not supported in stateless HTTP mode.",
        { Allow: "POST, OPTIONS" }
      );
      return;
    }

    if (method !== "POST") {
      writeJsonRpcError(res, 405, -32000, "Method Not Allowed.", { Allow: "POST, OPTIONS" });
      return;
    }

    // ─── Per-request Bearer auth extraction (never uses process env token) ───
    const auth = extractBearerToken(req.headers.authorization);
    if (!auth.ok) {
      writeJsonRpcError(res, 401, -32000, `Unauthorized: ${auth.reason}`, {
        "WWW-Authenticate": 'Bearer error="invalid_request"',
      });
      return;
    }
    const bearerToken = auth.token;
    const hasToken = bearerToken !== undefined;

    // ─── Per-caller rate limiting ────────────────────────────────────────────
    const rateBucketKey = hasToken
      ? `token:${safeguards.tokenKey(bearerToken)}`
      : `anon:${clientIp(req, httpConfig.trustProxy)}`;
    const rateDecision = safeguards.checkRateLimit(rateBucketKey);
    if (!rateDecision.allowed) {
      writeJsonRpcError(
        res,
        429,
        -32000,
        "Too Many Requests: rate limit exceeded. Retry later.",
        { "Retry-After": String(rateDecision.retryAfterSec ?? 60) }
      );
      return;
    }

    // ─── Early Content-Length limit before instantiating MCP stack ───────────
    const rawContentLength = req.headers["content-length"];
    if (rawContentLength !== undefined) {
      const contentLength = Number(Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength);
      if (Number.isFinite(contentLength) && contentLength > httpConfig.maxBodyBytes) {
        writeJsonRpcError(
          res,
          413,
          -32000,
          `Payload Too Large: request body exceeds the ${httpConfig.maxBodyBytes}-byte limit.`
        );
        return;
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

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: httpConfig.maxBodyBytes,
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      // Never log Authorization headers or raw tokens.
      const msg = client.maskToken(err instanceof Error ? err.message : String(err));
      console.error(`gameye-mcp [http]: request failed (${method} ${pathname}): ${msg}`);
      if (!res.headersSent) {
        writeJsonRpcError(res, 500, -32603, "Internal server error.");
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  };
}

export interface RunningHttpServer {
  server: HttpServer;
  host: string;
  port: number;
  url: string;
  mcpUrl: string;
  healthzUrl: string;
  close: () => Promise<void>;
}

/** Start the HTTP server and resolve once it is listening. */
export async function startHttpServer(options: HttpHandlerOptions): Promise<RunningHttpServer> {
  const handler = createHttpHandler(options);
  const server = createHttpServer((req, res) => {
    void handler(req, res);
  });
  // Defensive timeouts against slowloris / stalled connections.
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;
  server.requestTimeout = Math.max(options.config.timeoutMs + 30_000, 150_000);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.httpConfig.port, options.httpConfig.host);
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : options.httpConfig.port;
  const host = options.httpConfig.host;
  const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${displayHost}:${port}`;

  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return {
    server,
    host,
    port,
    url,
    mcpUrl: `${url}${options.httpConfig.mcpPath}`,
    healthzUrl: `${url}/healthz`,
    close,
  };
}

/** Load config from env and start the remote HTTP server with graceful SIGINT/SIGTERM handling. */
export async function runHttpCli(env: Record<string, string | undefined> = process.env): Promise<RunningHttpServer> {
  const baseConfig = loadConfigOrExit(env);
  let httpConfig: HttpServerConfig;
  try {
    httpConfig = resolveHttpConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`gameye-mcp: configuration error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const running = await startHttpServer({
    config: {
      environment: baseConfig.environment,
      baseUrl: baseConfig.baseUrl,
      host: baseConfig.host,
      timeoutMs: baseConfig.timeoutMs,
      limits: baseConfig.limits,
    },
    httpConfig,
    version: defaultVersion,
  });

  console.error(
    `Gameye MCP server ${defaultVersion} running on Streamable HTTP at ${running.mcpUrl} [${baseConfig.environment} · ${baseConfig.host}]`
  );
  console.error(`Health check: ${running.healthzUrl}`);
  console.error(BETA_NOTICE);
  if (baseConfig.hasToken) {
    console.error(
      "Warning: GAMEYE_API_TOKEN in the server environment is ignored in HTTP mode; callers must pass Authorization: Bearer <token> per request."
    );
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`Gameye MCP HTTP server received ${signal}, shutting down...`);
    running
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  return running;
}

function isDirectEntrypoint(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(arg)).href;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  await runHttpCli(process.env);
}
