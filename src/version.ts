import { createRequire } from "node:module";

/**
 * Fallback version for bundled runtimes without package.json on disk (such as
 * Cloudflare Workers). Verified against package.json by tests/unit/package-metadata.test.ts.
 */
export const BUNDLED_VERSION = "0.5.3";

function loadVersion(): string {
  try {
    return (createRequire(import.meta.url)("../package.json") as { version: string }).version;
  } catch {
    return BUNDLED_VERSION;
  }
}

/** This package's version, read from package.json on Node or BUNDLED_VERSION when bundled. */
export const VERSION: string = loadVersion();

/**
 * The User-Agent sent on every Gameye API request, so Gameye can tell MCP
 * traffic apart from other clients. Holds only this server's version and, when
 * known, the MCP client's name. Never a token or any env value.
 */
export function userAgent(clientName?: string): string {
  const base = `gameye-mcp/${VERSION}`;
  // Keep header-safe characters only, so a client name can't break the header.
  const name = clientName?.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
  return name ? `${base} (${name})` : base;
}
