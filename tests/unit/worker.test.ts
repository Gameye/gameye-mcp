import { afterEach, describe, expect, it, vi } from "vitest";
import { KNOWN_HOSTS } from "../../src/env.js";
import type { SkillsEnv } from "../../src/skills.js";
import { HTTP_TOKEN_REQUIRED_MARKER } from "../../src/tokenless.js";
import { VERSION } from "../../src/version.js";
import worker, { createWorkerHandlerFromEnv, resolveWorkerEnv } from "../../src/worker.js";

const CALLER_A = "gy_worker_caller_a_token_111111";
const CALLER_B = "gy_worker_caller_b_token_222222";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function mcpPost(
  body: unknown,
  headers: Record<string, string> = {},
  url = "https://mcp.example.com/mcp"
): Request {
  return new Request(url, {
    method: "POST",
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify(body),
  });
}

async function rpcResult(res: Response): Promise<Record<string, unknown>> {
  expect(res.status).toBe(200);
  const json = (await res.json()) as { result: Record<string, unknown> };
  return json.result;
}

function toolText(result: Record<string, unknown>): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveWorkerEnv", () => {
  it("keeps string bindings, defaults GAMEYE_HTTP_HOST to 0.0.0.0, and strips GAMEYE_API_TOKEN", () => {
    const out = resolveWorkerEnv({
      GAMEYE_ENV: "production",
      GAMEYE_API_TOKEN: "must_never_be_kept",
      SOME_BINDING: { fetch: () => {} },
    });
    expect(out.GAMEYE_ENV).toBe("production");
    expect(out.GAMEYE_HTTP_HOST).toBe("0.0.0.0");
    expect(out.GAMEYE_API_TOKEN).toBeUndefined();
    expect("SOME_BINDING" in out).toBe(false);
  });
});

describe("Cloudflare Workers Fetch handler", () => {
  it("serves GET/HEAD /healthz, 405 on POST /healthz, and 404 on unknown paths", async () => {
    const res = await worker.fetch(new Request("https://mcp.example.com/healthz"), { GAMEYE_ENV: "sandbox" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await res.json()).toEqual({
      status: "ok",
      server: "gameye",
      version: VERSION,
      transport: "streamable-http",
      environment: "sandbox",
      host: "api.sandbox-gameye.gameye.net",
    });

    const head = await worker.fetch(new Request("https://mcp.example.com/healthz", { method: "HEAD" }), {});
    expect(head.status).toBe(200);

    const badMethod = await worker.fetch(new Request("https://mcp.example.com/healthz", { method: "POST" }), {});
    expect(badMethod.status).toBe(405);

    const missing = await worker.fetch(new Request("https://mcp.example.com/unknown"), {});
    expect(missing.status).toBe(404);
  });

  it("handles stateless initialize, tools/list, tokenless tools, and 405 on GET/DELETE /mcp", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const env = { GAMEYE_ENV: "sandbox", GAMEYE_API_TOKEN: "gy_ignored_worker_env_token" };

    // Initialize
    const initRes = await worker.fetch(
      mcpPost({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cf-test", version: "1" } },
      }),
      env
    );
    expect(initRes.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");
    const init = await rpcResult(initRes);
    expect(init.serverInfo).toEqual({ name: "gameye", version: VERSION });
    expect(String(init.instructions)).toContain("Authorization: Bearer");

    // tools/list
    const list = await rpcResult(
      await worker.fetch(mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" }), env)
    );
    const tools = list.tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
    expect(tools).toHaveLength(23);
    for (const t of tools) {
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
      expect(typeof t.annotations?.destructiveHint, t.name).toBe("boolean");
      expect(typeof t.annotations?.idempotentHint, t.name).toBe("boolean");
      expect(typeof t.annotations?.openWorldHint, t.name).toBe("boolean");
    }

    // Token-free tools succeed
    const ctx = await rpcResult(
      await worker.fetch(
        mcpPost({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "gameye_context", arguments: {} } }),
        env
      )
    );
    expect(ctx.isError).toBeFalsy();
    expect(toolText(ctx)).toContain("[sandbox · api.sandbox-gameye.gameye.net · no token]");
    expect(toolText(ctx)).toContain("Transport:      http (stateless Streamable HTTP)");

    const skills = await rpcResult(
      await worker.fetch(
        mcpPost({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "gameye_list_skills", arguments: {} } }),
        env
      )
    );
    expect(skills.isError).toBeFalsy();
    expect(toolText(skills)).toContain("gameye-containerize");

    const df = await rpcResult(
      await worker.fetch(
        mcpPost({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "gameye_check_dockerfile",
            arguments: { dockerfile: 'FROM debian:bookworm-slim\nUSER game\nEXPOSE 7777/udp\nENTRYPOINT ["/srv"]\n' },
          },
        }),
        env
      )
    );
    expect(df.isError).toBeFalsy();
    expect(toolText(df)).toContain("0 error(s), 0 warning(s)");

    // Account tool without Bearer header refuses even though GAMEYE_API_TOKEN was set on Worker env
    const denied = await rpcResult(
      await worker.fetch(
        mcpPost({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "gameye_list_regions", arguments: {} } }),
        env
      )
    );
    expect(denied.isError).toBe(true);
    expect(toolText(denied)).toContain(HTTP_TOKEN_REQUIRED_MARKER);
    expect(toolText(denied)).not.toContain("gy_ignored_worker_env_token");
    expect(fetchSpy).not.toHaveBeenCalled();

    // GET and DELETE return 405
    const getRes = await worker.fetch(new Request("https://mcp.example.com/mcp", { method: "GET" }), env);
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toContain("POST");

    const delRes = await worker.fetch(new Request("https://mcp.example.com/mcp", { method: "DELETE" }), env);
    expect(delRes.status).toBe(405);
  });

  it("isolates Bearer auth, masking, and per-token launch limits across callers and pins GAMEYE_ENV", async () => {
    let launchId = 0;
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      expect(url.origin).toBe(KNOWN_HOSTS.production);
      const auth = new Headers(init?.headers).get("authorization");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/region") {
        return new Response(
          JSON.stringify({ regions: auth === `Bearer ${CALLER_A}` ? ["prod-a"] : ["prod-b"] }),
          { status: 200 }
        );
      }
      if (url.pathname === "/session" && method === "GET") {
        return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
      }
      if (url.pathname === "/session" && method === "POST") {
        return new Response(
          JSON.stringify({ id: `w-sess-${++launchId}`, host: "203.0.113.20", ports: [] }),
          { status: 201 }
        );
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const handler = createWorkerHandlerFromEnv({
      GAMEYE_ENV: "production",
      GAMEYE_MAX_LAUNCHES: "1",
      GAMEYE_MAX_SESSIONS: "1",
    });

    const [resA, resB] = await Promise.all([
      handler(
        mcpPost(
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "gameye_list_regions", arguments: {} } },
          { Authorization: `Bearer ${CALLER_A}` }
        )
      ),
      handler(
        mcpPost(
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gameye_list_regions", arguments: {} } },
          { Authorization: `Bearer ${CALLER_B}` }
        )
      ),
    ]);
    expect(toolText(await rpcResult(resA))).toContain("prod-a");
    expect(toolText(await rpcResult(resB))).toContain("prod-b");

    // Caller A exhausts maxLaunches=1; Caller B is isolated and still succeeds.
    const launchA1 = await rpcResult(
      await handler(
        mcpPost(
          { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "gameye_launch_session", arguments: { location: "prod-a", image: "game" } } },
          { Authorization: `Bearer ${CALLER_A}` }
        )
      )
    );
    expect(launchA1.isError).toBeFalsy();

    const launchA2 = await rpcResult(
      await handler(
        mcpPost(
          { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "gameye_launch_session", arguments: { location: "prod-a", image: "game" } } },
          { Authorization: `Bearer ${CALLER_A}` }
        )
      )
    );
    expect(launchA2.isError).toBe(true);
    expect(toolText(launchA2)).toContain("GAMEYE_MAX_LAUNCHES=1");

    const launchB1 = await rpcResult(
      await handler(
        mcpPost(
          { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "gameye_launch_session", arguments: { location: "prod-b", image: "game" } } },
          { Authorization: `Bearer ${CALLER_B}` }
        )
      )
    );
    expect(launchB1.isError).toBeFalsy();
  });

  it("blocks local-only tools (create_token, get_artifacts, update_skills apply=true)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const readText = vi.fn(async () => "nope");
    const run = vi.fn(async () => "nope");
    const skillsEnv: SkillsEnv = {
      home: "",
      cwd: "",
      platform: "linux",
      applyEnabled: true,
      readText,
      fetchText: async () => "Pack version: 9.0.0\n",
      run,
    };

    const handler = createWorkerHandlerFromEnv({ GAMEYE_ENV: "sandbox" }, { skillsEnv });
    const auth = { Authorization: `Bearer ${CALLER_A}` };

    for (const params of [
      { name: "gameye_create_token", arguments: { name: "t", scopes: ["session:read"], outputPath: "/tmp/x" } },
      { name: "gameye_get_artifacts", arguments: { session: "s1", path: "/app/logs" } },
      { name: "gameye_update_skills", arguments: { apply: true } },
    ]) {
      const result = await rpcResult(await handler(mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/call", params }, auth)));
      expect(result.isError, params.name).toBe(true);
      expect(toolText(result), params.name).toContain("disabled in remote HTTP mode");
    }

    expect(readText).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("enforces Origin/CORS, Host allowlist, malformed auth 401, body limit 413, rate limit 429, and invalid env 500", async () => {
    const env = {
      GAMEYE_ENV: "sandbox",
      GAMEYE_ALLOWED_ORIGINS: "https://claude.ai",
      GAMEYE_ALLOWED_HOSTS: "mcp.example.com",
      GAMEYE_HTTP_MAX_BODY_BYTES: "256",
      GAMEYE_HTTP_RATE_LIMIT_RPM: "2",
    };

    // Disallowed Origin -> 403 without ACAO
    const badOrigin = await worker.fetch(
      mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Origin: "https://evil.example" }),
      env
    );
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get("access-control-allow-origin")).toBeNull();

    // Allowed Origin OPTIONS preflight -> 204 with CORS exposing Mcp-Session-Id
    const preflight = await worker.fetch(
      new Request("https://mcp.example.com/mcp", { method: "OPTIONS", headers: { Origin: "https://claude.ai" } }),
      env
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(preflight.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");
    expect(preflight.headers.get("vary")).toContain("Origin");

    // Wrong Host -> 403
    const badHost = await worker.fetch(
      mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {}, "https://evil.example/mcp"),
      env
    );
    expect(badHost.status).toBe(403);

    // Malformed Authorization -> 401 without echoing credential
    const badAuth = await worker.fetch(
      mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Basic c2VjcmV0" }),
      env
    );
    expect(badAuth.status).toBe(401);
    expect(await badAuth.text()).not.toContain("c2VjcmV0");

    // Oversized body -> 413 (both with explicit Content-Length and without)
    const bigPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(400) } });
    const bigCl = await worker.fetch(
      new Request("https://mcp.example.com/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, "Content-Length": String(bigPayload.length) },
        body: bigPayload,
      }),
      env
    );
    expect(bigCl.status).toBe(413);

    const bigStream = await worker.fetch(
      new Request("https://mcp.example.com/mcp", {
        method: "POST",
        headers: MCP_HEADERS,
        body: bigPayload,
      }),
      env
    );
    expect(bigStream.status).toBe(413);

    // Per-caller rate limit: 2 allowed, 3rd returns 429; distinct caller still 200
    const handler = createWorkerHandlerFromEnv({ GAMEYE_ENV: "sandbox", GAMEYE_HTTP_RATE_LIMIT_RPM: "2" });
    expect((await handler(mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: `Bearer ${CALLER_A}` }))).status).toBe(200);
    expect((await handler(mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { Authorization: `Bearer ${CALLER_A}` }))).status).toBe(200);
    const limited = await handler(mcpPost({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { Authorization: `Bearer ${CALLER_A}` }));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await handler(mcpPost({ jsonrpc: "2.0", id: 4, method: "tools/list" }, { Authorization: `Bearer ${CALLER_B}` }))).status).toBe(200);

    // Invalid Worker env config -> clean 500 without crashing
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const badCfg = await worker.fetch(mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" }), { GAMEYE_ENV: "staging" });
    expect(badCfg.status).toBe(500);
    expect(errSpy).toHaveBeenCalled();
  });
});
