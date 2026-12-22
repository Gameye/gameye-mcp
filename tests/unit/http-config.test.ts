import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_LIMITS } from "../../src/env.js";
import {
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PORT,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MCP_PATH,
  DEFAULT_RATE_LIMIT_RPM,
  extractBearerToken,
  isHostAllowed,
  normalizeOrigin,
  resolveHttpConfig,
  resolveTransport,
} from "../../src/http-config.js";
import { HttpSafeguards } from "../../src/http-guards.js";

describe("resolveTransport", () => {
  it("defaults to stdio when env and argv are unset", () => {
    expect(resolveTransport({})).toBe("stdio");
    expect(resolveTransport({ GAMEYE_TRANSPORT: "  " })).toBe("stdio");
  });

  it("reads GAMEYE_TRANSPORT=http and GAMEYE_TRANSPORT=stdio", () => {
    expect(resolveTransport({ GAMEYE_TRANSPORT: "http" })).toBe("http");
    expect(resolveTransport({ GAMEYE_TRANSPORT: "stdio" })).toBe("stdio");
  });

  it("lets CLI flags override GAMEYE_TRANSPORT", () => {
    expect(resolveTransport({}, ["--http"])).toBe("http");
    expect(resolveTransport({ GAMEYE_TRANSPORT: "http" }, ["--stdio"])).toBe("stdio");
    expect(resolveTransport({}, ["--transport=http"])).toBe("http");
    expect(resolveTransport({}, ["--transport", "http"])).toBe("http");
    expect(resolveTransport({ GAMEYE_TRANSPORT: "http" }, ["--transport=stdio"])).toBe("stdio");
  });

  it("rejects invalid transport values", () => {
    expect(() => resolveTransport({ GAMEYE_TRANSPORT: "sse" })).toThrow(ConfigError);
    expect(() => resolveTransport({}, ["--transport=ws"])).toThrow(ConfigError);
    expect(() => resolveTransport({}, ["--transport"])).toThrow(ConfigError);
  });
});

describe("resolveHttpConfig", () => {
  it("uses safe loopback defaults when unset", () => {
    const cfg = resolveHttpConfig({});
    expect(cfg).toEqual({
      host: DEFAULT_HTTP_HOST,
      port: DEFAULT_HTTP_PORT,
      mcpPath: DEFAULT_MCP_PATH,
      allowedOrigins: [],
      allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
      maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
      rateLimitRpm: DEFAULT_RATE_LIMIT_RPM,
      trustProxy: false,
    });
  });

  it("supports PORT and gives GAMEYE_HTTP_PORT precedence", () => {
    expect(resolveHttpConfig({ PORT: "9090" }).port).toBe(9090);
    expect(resolveHttpConfig({ PORT: "9090", GAMEYE_HTTP_PORT: "4000" }).port).toBe(4000);
    expect(resolveHttpConfig({ GAMEYE_HTTP_PORT: "0" }).port).toBe(0);
  });

  it("leaves allowedHosts undefined on 0.0.0.0 unless explicitly configured", () => {
    expect(resolveHttpConfig({ GAMEYE_HTTP_HOST: "0.0.0.0" }).allowedHosts).toBeUndefined();
    expect(
      resolveHttpConfig({ GAMEYE_HTTP_HOST: "0.0.0.0", GAMEYE_ALLOWED_HOSTS: "mcp.example.com, api.example.com:8443" })
        .allowedHosts
    ).toEqual(["mcp.example.com", "api.example.com:8443"]);
  });

  it("parses and normalizes GAMEYE_ALLOWED_ORIGINS", () => {
    const cfg = resolveHttpConfig({
      GAMEYE_ALLOWED_ORIGINS: "https://Claude.AI, https://chatgpt.com:443, http://localhost:3000",
    });
    expect(cfg.allowedOrigins).toEqual([
      "https://claude.ai",
      "https://chatgpt.com",
      "http://localhost:3000",
    ]);
  });

  it("normalizes GAMEYE_MCP_PATH trailing slashes", () => {
    expect(resolveHttpConfig({ GAMEYE_MCP_PATH: "/v1/mcp/" }).mcpPath).toBe("/v1/mcp");
    expect(resolveHttpConfig({ GAMEYE_MCP_PATH: "/" }).mcpPath).toBe("/");
  });

  it.each<[string, Record<string, string>, RegExp]>([
    ["wildcard origin", { GAMEYE_ALLOWED_ORIGINS: "*" }, /cannot use wildcard/],
    ["origin with path", { GAMEYE_ALLOWED_ORIGINS: "https://claude.ai/app" }, /invalid origin/],
    ["null origin", { GAMEYE_ALLOWED_ORIGINS: "null" }, /invalid origin/],
    ["invalid port", { PORT: "70000" }, /HTTP port/],
    ["non-numeric port", { GAMEYE_HTTP_PORT: "abc" }, /HTTP port/],
    ["bad mcp path", { GAMEYE_MCP_PATH: "mcp" }, /GAMEYE_MCP_PATH/],
    ["mcp path with query", { GAMEYE_MCP_PATH: "/mcp?x=1" }, /GAMEYE_MCP_PATH/],
    ["zero max body", { GAMEYE_HTTP_MAX_BODY_BYTES: "0" }, /GAMEYE_HTTP_MAX_BODY_BYTES/],
    ["negative rate limit", { GAMEYE_HTTP_RATE_LIMIT_RPM: "-1" }, /GAMEYE_HTTP_RATE_LIMIT_RPM/],
    ["invalid trust proxy", { GAMEYE_TRUST_PROXY: "true" }, /GAMEYE_TRUST_PROXY/],
    ["invalid allowed host", { GAMEYE_ALLOWED_HOSTS: "http://mcp.example.com/path" }, /GAMEYE_ALLOWED_HOSTS/],
  ])("rejects %s", (_label, env, pattern) => {
    expect(() => resolveHttpConfig(env)).toThrow(ConfigError);
    expect(() => resolveHttpConfig(env)).toThrow(pattern);
  });
});

describe("normalizeOrigin and isHostAllowed", () => {
  it("accepts valid http/https origins and rejects invalid ones", () => {
    expect(normalizeOrigin("https://Example.COM:443")).toBe("https://example.com");
    expect(normalizeOrigin("http://127.0.0.1:5173")).toBe("http://127.0.0.1:5173");
    expect(normalizeOrigin("null")).toBeUndefined();
    expect(normalizeOrigin("*")).toBeUndefined();
    expect(normalizeOrigin("javascript:alert(1)")).toBeUndefined();
    expect(normalizeOrigin("https://example.com/path")).toBeUndefined();
    expect(normalizeOrigin("https://user:pass@example.com")).toBeUndefined();
  });

  it("validates Host headers against loopback and explicit allowlists", () => {
    const loopback = ["localhost", "127.0.0.1", "[::1]"];
    expect(isHostAllowed("localhost:8080", loopback)).toBe(true);
    expect(isHostAllowed("127.0.0.1:54321", loopback)).toBe(true);
    expect(isHostAllowed("[::1]:8080", loopback)).toBe(true);
    expect(isHostAllowed("LOCALHOST.", loopback)).toBe(true);
    expect(isHostAllowed("evil.example:8080", loopback)).toBe(false);
    expect(isHostAllowed(undefined, loopback)).toBe(false);

    expect(isHostAllowed("mcp.example.com:8443", ["mcp.example.com:8443"])).toBe(true);
    expect(isHostAllowed("mcp.example.com:9000", ["mcp.example.com:8443"])).toBe(false);
    expect(isHostAllowed("anything.example.com", undefined)).toBe(true);
  });
});

describe("extractBearerToken", () => {
  it("returns undefined token when Authorization header is absent", () => {
    expect(extractBearerToken(undefined)).toEqual({ ok: true, token: undefined });
  });

  it("extracts Bearer tokens case-insensitively", () => {
    expect(extractBearerToken("Bearer gy_tok_123")).toEqual({ ok: true, token: "gy_tok_123" });
    expect(extractBearerToken("bearer   gy_tok_456 ")).toEqual({ ok: true, token: "gy_tok_456" });
  });

  it("rejects malformed or non-Bearer headers without echoing credential values", () => {
    const badValues: Array<[string, string | undefined]> = [
      ["", undefined],
      ["   ", undefined],
      ["Bearer ", undefined],
      ["Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["Bearer tok1 tok2", "tok1"],
      ["Bearer tok\r\nX-Injected: 1", "X-Injected"],
    ];
    for (const [bad, secret] of badValues) {
      const res = extractBearerToken(bad);
      expect(res.ok, JSON.stringify(bad)).toBe(false);
      if (!res.ok && secret) {
        expect(res.reason).not.toContain(secret);
      }
    }
    expect(extractBearerToken(["Bearer a", "Bearer b"]).ok).toBe(false);
  });
});

describe("HttpSafeguards", () => {
  it("derives irreversible HMAC token keys and isolates per-token limiters", () => {
    const guards = new HttpSafeguards({ limits: DEFAULT_LIMITS, rateLimitRpm: 10 });
    const kA = guards.tokenKey("gy_caller_a");
    const kB = guards.tokenKey("gy_caller_b");
    expect(kA).not.toBe("gy_caller_a");
    expect(kA).toBe(guards.tokenKey("gy_caller_a"));
    expect(kA).not.toBe(kB);

    const limA1 = guards.limiterForToken("gy_caller_a");
    const limA2 = guards.limiterForToken("gy_caller_a");
    const limB = guards.limiterForToken("gy_caller_b");
    expect(limA1).toBe(limA2);
    expect(limA1).not.toBe(limB);
  });

  it("enforces per-caller rate limits and resets after the 60s window", () => {
    let t = 1_000_000;
    const guards = new HttpSafeguards({ limits: DEFAULT_LIMITS, rateLimitRpm: 2, now: () => t });

    expect(guards.checkRateLimit("caller-a").allowed).toBe(true);
    expect(guards.checkRateLimit("caller-a").allowed).toBe(true);
    const blocked = guards.checkRateLimit("caller-a");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(60);

    // Distinct caller is unaffected.
    expect(guards.checkRateLimit("caller-b").allowed).toBe(true);

    // Window expires after 60s.
    t += 60_000;
    expect(guards.checkRateLimit("caller-a").allowed).toBe(true);
  });

  it("bounds rate-limit and limiter maps under flood of distinct keys", () => {
    const guards = new HttpSafeguards({
      limits: DEFAULT_LIMITS,
      rateLimitRpm: 5,
      maxCallers: 3,
      maxRateBuckets: 3,
    });
    const first = guards.limiterForToken("tok-1");
    guards.limiterForToken("tok-2");
    guards.limiterForToken("tok-3");
    // 4th distinct token evicts tok-1.
    guards.limiterForToken("tok-4");
    expect(guards.limiterForToken("tok-1")).not.toBe(first);

    for (let i = 0; i < 10; i++) {
      expect(guards.checkRateLimit(`ip-${i}`).allowed).toBe(true);
    }
  });
});
