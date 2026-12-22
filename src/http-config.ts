// Configuration and request header validation for Remote MCP over Streamable HTTP.
//
// Kept separate from src/env.ts's ResolvedConfig so stdio configuration and
// existing unit-test snapshots stay 100% backwards-compatible.

import { ConfigError } from "./env.js";

export type TransportMode = "stdio" | "http";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 8080;
export const DEFAULT_MCP_PATH = "/mcp";
/** 1 MiB strict request body limit by default. */
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;
/** Default per-caller request budget per minute in remote HTTP mode. */
export const DEFAULT_RATE_LIMIT_RPM = 120;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULT_LOOPBACK_ALLOWED_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

export interface HttpServerConfig {
  /** Bind interface (GAMEYE_HTTP_HOST, default 127.0.0.1). */
  host: string;
  /** TCP port to listen on (GAMEYE_HTTP_PORT or PORT, default 8080; 0 allowed for ephemeral port). */
  port: number;
  /** Streamable HTTP MCP endpoint path (GAMEYE_MCP_PATH, default /mcp). */
  mcpPath: string;
  /**
   * Explicit allowed Origin header values (GAMEYE_ALLOWED_ORIGINS).
   * Empty by default: requests without an Origin header (native MCP clients)
   * are allowed, while any browser cross-origin request with an Origin header
   * is rejected with 403 unless listed here.
   */
  allowedOrigins: readonly string[];
  /**
   * Allowed Host header values for DNS-rebinding protection (GAMEYE_ALLOWED_HOSTS).
   * When unset on a loopback bind address, defaults to localhost / 127.0.0.1 / [::1].
   * When unset on a non-loopback bind address (e.g. 0.0.0.0 behind Cloud Run / Fly.io),
   * host allowlisting is left to the upstream proxy unless GAMEYE_ALLOWED_HOSTS is set.
   */
  allowedHosts: readonly string[] | undefined;
  /** Maximum HTTP request body size in bytes (GAMEYE_HTTP_MAX_BODY_BYTES, default 1 MiB). */
  maxBodyBytes: number;
  /** Requests per minute per caller key (GAMEYE_HTTP_RATE_LIMIT_RPM, default 120; 0 disables). */
  rateLimitRpm: number;
  /** Trust X-Forwarded-For for anonymous rate-limit bucketing (GAMEYE_TRUST_PROXY=1). */
  trustProxy: boolean;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Determine whether to run stdio (default) or Streamable HTTP from CLI flags
 * and GAMEYE_TRANSPORT. CLI flags take precedence over the environment.
 */
export function resolveTransport(
  env: Record<string, string | undefined>,
  argv: readonly string[] = []
): TransportMode {
  let cliTransport: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--http") {
      cliTransport = "http";
    } else if (arg === "--stdio") {
      cliTransport = "stdio";
    } else if (arg === "--transport") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new ConfigError('--transport requires a value: "stdio" or "http".');
      }
      cliTransport = next.trim();
      i++;
    } else if (arg.startsWith("--transport=")) {
      cliTransport = arg.slice("--transport=".length).trim();
    }
  }

  const raw = cliTransport ?? nonEmpty(env.GAMEYE_TRANSPORT);
  if (raw === undefined) return "stdio";
  if (raw === "stdio" || raw === "http") return raw;
  throw new ConfigError(
    `GAMEYE_TRANSPORT must be "stdio" or "http" (got "${raw}"). Leave it unset for stdio.`
  );
}

/** True when `host` is a loopback bind address. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/**
 * Validate and normalize an HTTP Origin value (scheme + host + optional non-default port).
 * Rejects wildcards, "null", non-http(s) schemes, credentials, paths, queries and fragments.
 */
export function normalizeOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null") return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.pathname !== "/" || url.search || url.hash) return undefined;
  if (url.origin === "null") return undefined;
  return url.origin.toLowerCase();
}

function parsePort(env: Record<string, string | undefined>): number {
  const raw = nonEmpty(env.GAMEYE_HTTP_PORT) ?? nonEmpty(env.PORT);
  if (raw === undefined) return DEFAULT_HTTP_PORT;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
    throw new ConfigError(
      `HTTP port must be an integer between 0 and 65535 (got "${raw}"). Leave unset for ${DEFAULT_HTTP_PORT}.`
    );
  }
  return n;
}

function parseMcpPath(raw: string | undefined): string {
  const value = nonEmpty(raw);
  if (value === undefined) return DEFAULT_MCP_PATH;
  if (!value.startsWith("/") || /[\s?#]/.test(value)) {
    throw new ConfigError(
      `GAMEYE_MCP_PATH must be a clean URL path starting with "/" (got "${value}"). Leave unset for ${DEFAULT_MCP_PATH}.`
    );
  }
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

function parseAllowedOrigins(raw: string | undefined): readonly string[] {
  const value = nonEmpty(raw);
  if (value === undefined) return [];
  const out: string[] = [];
  for (const part of value.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    if (entry === "*") {
      throw new ConfigError(
        'GAMEYE_ALLOWED_ORIGINS cannot use wildcard "*". List explicit origins (e.g. "https://claude.ai,https://chatgpt.com") to prevent DNS rebinding and CSRF.'
      );
    }
    const normalized = normalizeOrigin(entry);
    if (!normalized) {
      throw new ConfigError(
        `GAMEYE_ALLOWED_ORIGINS contains an invalid origin "${entry}". Expected an explicit http(s) origin without path or query.`
      );
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/** Normalize a Host header or GAMEYE_ALLOWED_HOSTS entry into hostname and optional explicit port. */
export function parseHostValue(raw: string): { hostname: string; port?: string } | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return undefined;
  let url: URL;
  try {
    url = new URL(`http://${trimmed}`);
  } catch {
    return undefined;
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) return undefined;
  const hostname = url.hostname.replace(/\.$/, "");
  if (!hostname) return undefined;
  // Preserve explicit port if present in the original string (URL drops :80 for http://).
  const portMatch = /:(\d+)$/.exec(trimmed);
  return portMatch ? { hostname, port: portMatch[1] } : { hostname };
}

function parseAllowedHosts(raw: string | undefined, bindHost: string): readonly string[] | undefined {
  const value = nonEmpty(raw);
  if (value === undefined) {
    return isLoopbackHost(bindHost) ? DEFAULT_LOOPBACK_ALLOWED_HOSTS : undefined;
  }
  const out: string[] = [];
  for (const part of value.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const parsed = parseHostValue(entry);
    if (!parsed) {
      throw new ConfigError(
        `GAMEYE_ALLOWED_HOSTS contains an invalid host "${entry}". Expected a hostname or host:port.`
      );
    }
    const normalized = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    if (!out.includes(normalized)) out.push(normalized);
  }
  if (out.length === 0) {
    throw new ConfigError("GAMEYE_ALLOWED_HOSTS must list at least one valid host when set.");
  }
  return out;
}

function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  const value = nonEmpty(raw);
  if (value === undefined) return fallback;
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ConfigError(`${name} must be a positive whole number (got "${value}"). Leave unset for ${fallback}.`);
  }
  return n;
}

function parseNonNegativeInt(name: string, raw: string | undefined, fallback: number): number {
  const value = nonEmpty(raw);
  if (value === undefined) return fallback;
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ConfigError(`${name} must be a non-negative whole number (got "${value}"). Leave unset for ${fallback}.`);
  }
  return n;
}

/** Resolve HTTP server configuration from environment variables. Pure; throws ConfigError on invalid input. */
export function resolveHttpConfig(env: Record<string, string | undefined>): HttpServerConfig {
  const host = nonEmpty(env.GAMEYE_HTTP_HOST) ?? DEFAULT_HTTP_HOST;
  const port = parsePort(env);
  const mcpPath = parseMcpPath(env.GAMEYE_MCP_PATH);
  const allowedOrigins = parseAllowedOrigins(env.GAMEYE_ALLOWED_ORIGINS);
  const allowedHosts = parseAllowedHosts(env.GAMEYE_ALLOWED_HOSTS, host);
  const maxBodyBytes = parsePositiveInt("GAMEYE_HTTP_MAX_BODY_BYTES", env.GAMEYE_HTTP_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
  const rateLimitRpm = parseNonNegativeInt("GAMEYE_HTTP_RATE_LIMIT_RPM", env.GAMEYE_HTTP_RATE_LIMIT_RPM, DEFAULT_RATE_LIMIT_RPM);

  const rawTrustProxy = nonEmpty(env.GAMEYE_TRUST_PROXY);
  if (rawTrustProxy !== undefined && rawTrustProxy !== "0" && rawTrustProxy !== "1") {
    throw new ConfigError(`GAMEYE_TRUST_PROXY must be 1 or 0 (got "${rawTrustProxy}").`);
  }

  return {
    host,
    port,
    mcpPath,
    allowedOrigins,
    allowedHosts,
    maxBodyBytes,
    rateLimitRpm,
    trustProxy: rawTrustProxy === "1",
  };
}

/** True when a request's Host header matches the configured allowlist (or no allowlist applies). */
export function isHostAllowed(hostHeader: string | undefined, allowedHosts: readonly string[] | undefined): boolean {
  if (!allowedHosts) return true;
  if (!hostHeader) return false;
  const parsed = parseHostValue(hostHeader);
  if (!parsed) return false;
  const hostWithPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  for (const allowed of allowedHosts) {
    const parsedAllowed = parseHostValue(allowed);
    if (!parsedAllowed) continue;
    if (parsedAllowed.port) {
      if (hostWithPort === `${parsedAllowed.hostname}:${parsedAllowed.port}`) return true;
    } else if (parsed.hostname === parsedAllowed.hostname) {
      return true;
    }
  }
  return false;
}

export type BearerParseResult =
  | { ok: true; token: string | undefined }
  | { ok: false; reason: string };

/**
 * Extract an Authorization: Bearer <token> header per request.
 * - Absent header -> { ok: true, token: undefined } (safe no-token mode).
 * - Valid Bearer header -> { ok: true, token }.
 * - Malformed or non-Bearer Authorization header -> { ok: false } (401).
 * Never echoes the header value in the error reason.
 */
export function extractBearerToken(headerValue: string | string[] | undefined): BearerParseResult {
  if (headerValue === undefined) return { ok: true, token: undefined };
  if (Array.isArray(headerValue)) {
    return { ok: false, reason: "Multiple Authorization headers are not allowed." };
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return { ok: false, reason: "Authorization header must not be empty." };
  }
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(trimmed);
  if (!match) {
    return { ok: false, reason: "Use Authorization: Bearer <token> or omit Authorization for token-free tools." };
  }
  const token = match[1];
  // Reject control characters that could break upstream HTTP headers.
  if (/[\x00-\x1f\x7f]/.test(token)) {
    return { ok: false, reason: "Bearer token contains invalid control characters." };
  }
  return { ok: true, token };
}
