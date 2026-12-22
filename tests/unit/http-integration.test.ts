import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_LIMITS, KNOWN_HOSTS, type EnvironmentLabel, type SessionLimits } from "../../src/env.js";
import { resolveHttpConfig, type HttpServerConfig } from "../../src/http-config.js";
import { startHttpServer, type RunningHttpServer } from "../../src/http.js";
import type { SkillsEnv } from "../../src/skills.js";
import { HTTP_TOKEN_REQUIRED_MARKER } from "../../src/tokenless.js";
import { VERSION } from "../../src/version.js";

const realFetch = globalThis.fetch;

const CALLER_A_TOKEN = "gy_http_test_caller_a_token_111111";
const CALLER_B_TOKEN = "gy_http_test_caller_b_token_222222";

const runningServers: RunningHttpServer[] = [];

async function startTestServer(opts: {
  environment?: EnvironmentLabel;
  baseUrl?: string;
  limits?: Partial<SessionLimits>;
  httpEnv?: Record<string, string | undefined>;
  skillsEnv?: SkillsEnv;
} = {}): Promise<RunningHttpServer> {
  const environment = opts.environment ?? "sandbox";
  const baseUrl = opts.baseUrl ?? (environment === "production" ? KNOWN_HOSTS.production : KNOWN_HOSTS.sandbox);
  const httpConfig: HttpServerConfig = resolveHttpConfig({
    GAMEYE_HTTP_HOST: "127.0.0.1",
    GAMEYE_HTTP_PORT: "0",
    ...opts.httpEnv,
  });
  const srv = await startHttpServer({
    config: {
      environment,
      baseUrl,
      host: new URL(baseUrl).host,
      timeoutMs: 30_000,
      limits: { ...DEFAULT_LIMITS, ...opts.limits },
    },
    httpConfig,
    version: VERSION,
    skillsEnv: opts.skillsEnv,
  });
  runningServers.push(srv);
  return srv;
}

/**
 * Intercept only upstream Gameye API requests while allowing local loopback
 * HTTP requests to the test MCP server to pass through to realFetch.
 */
function stubUpstreamGameye(
  handler: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>
) {
  const spy = vi.fn(handler);
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
      return realFetch(input, init);
    }
    return spy(url, init);
  });
  return spy;
}

async function connectMcpClient(
  mcpUrl: string,
  headers?: Record<string, string>
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: headers ? { headers } : undefined,
  });
  const client = new Client({ name: "http-integration-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

function firstText(res: Awaited<ReturnType<Client["callTool"]>>): string {
  return (res.content as Array<{ type: string; text: string }>)[0].text;
}

function sendRawHttp(
  port: number,
  opts: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (runningServers.length > 0) {
    const srv = runningServers.pop()!;
    await srv.close();
  }
});

describe("Remote MCP over Streamable HTTP: endpoints & protocol", () => {
  it("serves GET/HEAD /healthz with safe metadata and rejects unknown routes", async () => {
    const srv = await startTestServer({ environment: "sandbox" });

    const res = await realFetch(srv.healthzUrl);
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

    const head = await realFetch(srv.healthzUrl, { method: "HEAD" });
    expect(head.status).toBe(200);

    const postHealth = await realFetch(srv.healthzUrl, { method: "POST" });
    expect(postHealth.status).toBe(405);

    const missing = await realFetch(`${srv.url}/does-not-exist`);
    expect(missing.status).toBe(404);
  });

  it("handles stateless Streamable HTTP initialize, tools/list, and 405 on GET/DELETE /mcp", async () => {
    const srv = await startTestServer();
    const { client, transport } = await connectMcpClient(srv.mcpUrl);
    try {
      expect(client.getServerVersion()).toEqual({ name: "gameye", version: VERSION });
      expect(transport.sessionId).toBeUndefined();
      expect(client.getInstructions()).toContain("Authorization: Bearer");

      const { tools } = await client.listTools();
      expect(tools.length).toBe(23);
      for (const t of tools) {
        expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
        expect(typeof t.annotations?.destructiveHint, t.name).toBe("boolean");
        expect(typeof t.annotations?.idempotentHint, t.name).toBe("boolean");
        expect(typeof t.annotations?.openWorldHint, t.name).toBe("boolean");
      }
    } finally {
      await client.close();
    }

    const getRes = await realFetch(srv.mcpUrl, {
      method: "GET",
      headers: { Accept: "text/event-stream" },
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toContain("POST");

    const delRes = await realFetch(srv.mcpUrl, { method: "DELETE" });
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get("allow")).toContain("POST");
  });
});

describe("Remote MCP over Streamable HTTP: tokenless mode", () => {
  it("runs bundled skills, templates, dockerfile check, and context without a token, and blocks account tools", async () => {
    const upstream = stubUpstreamGameye(() => new Response("{}", { status: 200 }));
    const srv = await startTestServer();
    const { client } = await connectMcpClient(srv.mcpUrl);
    try {
      const ctxRes = await client.callTool({ name: "gameye_context", arguments: {} });
      expect(ctxRes.isError).toBeFalsy();
      const ctxText = firstText(ctxRes);
      expect(ctxText.split("\n")[0]).toBe("[sandbox · api.sandbox-gameye.gameye.net · no token]");
      expect(ctxText).toContain("Transport:      http (stateless Streamable HTTP)");
      expect(ctxText).toContain("Token: not configured");
      expect(ctxText).not.toMatch(/restart/i);

      const skillsRes = await client.callTool({ name: "gameye_list_skills", arguments: {} });
      expect(skillsRes.isError).toBeFalsy();
      expect(firstText(skillsRes)).toContain("gameye-containerize");

      const tplRes = await client.callTool({
        name: "gameye_get_template",
        arguments: { engine: "web", kind: "dockerfile" },
      });
      expect(tplRes.isError).toBeFalsy();
      expect(firstText(tplRes)).toContain("FROM node:");

      const dfRes = await client.callTool({
        name: "gameye_check_dockerfile",
        arguments: {
          dockerfile: 'FROM debian:bookworm-slim\nUSER game\nEXPOSE 7777/udp\nENTRYPOINT ["/srv/game"]\n',
        },
      });
      expect(dfRes.isError).toBeFalsy();
      expect(firstText(dfRes)).toContain("0 error(s), 0 warning(s)");

      // Account tools refuse with Token required and send nothing upstream.
      for (const call of [
        { name: "gameye_list_regions", arguments: {} },
        { name: "gameye_launch_session", arguments: { location: "eu", image: "game", dryRun: true } },
      ]) {
        const res = await client.callTool(call);
        expect(res.isError, call.name).toBe(true);
        const text = firstText(res);
        expect(text.split("\n")[1]).toBe(HTTP_TOKEN_REQUIRED_MARKER);
        expect(text).toContain("Authorization: Bearer");
      }

      expect(upstream).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
});

describe("Remote MCP over Streamable HTTP: multi-tenant Bearer auth isolation", () => {
  it("isolates Authorization tokens, masking, and session launch/stop counters across two callers", async () => {
    let launchCounter = 0;
    const seenAuthHeaders: Array<{ path: string; method: string; auth: string | null }> = [];
    stubUpstreamGameye((url, init) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      const method = (init?.method ?? "GET").toUpperCase();
      seenAuthHeaders.push({ path: url.pathname, method, auth });

      if (url.pathname === "/region") {
        const regions = auth === `Bearer ${CALLER_A_TOKEN}` ? ["eu-caller-a"] : ["us-caller-b"];
        return new Response(JSON.stringify({ regions }), { status: 200 });
      }
      if (url.pathname === "/logs") {
        // Echo the caller's own token in logs to verify per-request masking.
        const token = auth?.replace(/^Bearer\s+/i, "") ?? "";
        return new Response(`booting with leak=${token}`, { status: 200 });
      }
      if (url.pathname === "/session" && method === "GET") {
        return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
      }
      if (url.pathname === "/session" && method === "POST") {
        const id = `sess-${++launchCounter}`;
        return new Response(JSON.stringify({ id, host: "203.0.113.10", ports: [{ type: "udp", container: 7777, host: 25000 }] }), {
          status: 201,
        });
      }
      if (url.pathname.startsWith("/session/") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("{}", { status: 200 });
    });

    const srv = await startTestServer({
      limits: { maxLaunches: 1, maxSessions: 1, stopOwnOnly: true },
    });

    const a = await connectMcpClient(srv.mcpUrl, { Authorization: `Bearer ${CALLER_A_TOKEN}` });
    const b = await connectMcpClient(srv.mcpUrl, { Authorization: `Bearer ${CALLER_B_TOKEN}` });
    try {
      // Concurrent read calls route strictly with each caller's own token.
      const [regA, regB] = await Promise.all([
        a.client.callTool({ name: "gameye_list_regions", arguments: {} }),
        b.client.callTool({ name: "gameye_list_regions", arguments: {} }),
      ]);
      expect(firstText(regA)).toContain("eu-caller-a");
      expect(firstText(regA)).not.toContain("us-caller-b");
      expect(firstText(regB)).toContain("us-caller-b");
      expect(firstText(regB)).not.toContain("eu-caller-a");

      // Per-request token masking hides each caller's own token.
      const logA = firstText(await a.client.callTool({ name: "gameye_get_logs", arguments: { id: "s1" } }));
      expect(logA).toContain("leak=***");
      expect(logA).not.toContain(CALLER_A_TOKEN);

      // Caller A uses its 1 allowed launch.
      const launchA1 = await a.client.callTool({
        name: "gameye_launch_session",
        arguments: { location: "eu-caller-a", image: "game" },
      });
      expect(launchA1.isError).toBeFalsy();
      expect(firstText(launchA1)).toContain("Session ID: sess-1");

      // Caller A hits GAMEYE_MAX_LAUNCHES=1 on second launch.
      const launchA2 = await a.client.callTool({
        name: "gameye_launch_session",
        arguments: { location: "eu-caller-a", image: "game" },
      });
      expect(launchA2.isError).toBe(true);
      expect(firstText(launchA2)).toContain("GAMEYE_MAX_LAUNCHES=1");

      // Caller B is completely isolated and CAN still launch its own session!
      const launchB1 = await b.client.callTool({
        name: "gameye_launch_session",
        arguments: { location: "us-caller-b", image: "game" },
      });
      expect(launchB1.isError).toBeFalsy();
      expect(firstText(launchB1)).toContain("Session ID: sess-2");

      // GAMEYE_STOP_OWN_ONLY=1 isolation: Caller B cannot stop Caller A's sess-1, but Caller A can!
      const stopBOnA = await b.client.callTool({ name: "gameye_stop_session", arguments: { id: "sess-1" } });
      expect(stopBOnA.isError).toBe(true);
      expect(firstText(stopBOnA)).toContain("GAMEYE_STOP_OWN_ONLY=1");

      const stopAOnA = await a.client.callTool({ name: "gameye_stop_session", arguments: { id: "sess-1" } });
      expect(stopAOnA.isError).toBeFalsy();
      expect(firstText(stopAOnA)).toContain("Session sess-1 stop signal sent");

      // Verify upstream auth headers never crossed between callers.
      const regionCalls = seenAuthHeaders.filter((c) => c.path === "/region");
      expect(regionCalls.map((c) => c.auth).sort()).toEqual([
        `Bearer ${CALLER_A_TOKEN}`,
        `Bearer ${CALLER_B_TOKEN}`,
      ]);
    } finally {
      await a.client.close();
      await b.client.close();
    }
  });

  it("pins GAMEYE_ENV=production so requests always target the production host", async () => {
    const upstream = stubUpstreamGameye((url) => {
      expect(url.origin).toBe(KNOWN_HOSTS.production);
      return new Response(JSON.stringify({ regions: ["prod-eu"] }), { status: 200 });
    });
    const srv = await startTestServer({ environment: "production" });
    const { client } = await connectMcpClient(srv.mcpUrl, { Authorization: `Bearer ${CALLER_A_TOKEN}` });
    try {
      const res = await client.callTool({ name: "gameye_list_regions", arguments: {} });
      expect(res.isError).toBeFalsy();
      expect(firstText(res).split("\n")[0]).toBe("[production · api.production-gameye.gameye.net]");
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });

  it("returns 401 on malformed Authorization headers and never logs or echoes tokens", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const srv = await startTestServer();
    const res = await realFetch(srv.mcpUrl, {
      method: "POST",
      headers: {
        Authorization: "Basic c2VjcmV0OnBhc3M=",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    const body = await res.text();
    expect(body).not.toContain("c2VjcmV0OnBhc3M=");
    expect(errSpy.mock.calls.flat().join(" ")).not.toContain("c2VjcmV0OnBhc3M=");
  });
});

describe("Remote MCP over Streamable HTTP: blocked local-filesystem & local-process tools", () => {
  it("blocks gameye_update_skills apply=true, gameye_create_token, and gameye_get_artifacts with zero FS/process/API side effects", async () => {
    const upstream = stubUpstreamGameye(() => new Response("{}", { status: 200 }));
    const readText = vi.fn(async () => "should never read server disk");
    const run = vi.fn(async () => "should never spawn process");
    const fetchText = vi.fn(async () => "---\nname: gameye\n---\n\nPack version: 9.9.9\n");

    const skillsEnv: SkillsEnv = {
      home: "/nonexistent",
      cwd: "/nonexistent",
      platform: "linux",
      applyEnabled: true,
      readText,
      fetchText,
      run,
    };

    const srv = await startTestServer({ skillsEnv });
    const { client } = await connectMcpClient(srv.mcpUrl, { Authorization: `Bearer ${CALLER_A_TOKEN}` });
    try {
      // 1. gameye_update_skills apply=true is blocked.
      const updateApply = await client.callTool({
        name: "gameye_update_skills",
        arguments: { apply: true },
      });
      expect(updateApply.isError).toBe(true);
      expect(firstText(updateApply)).toContain("disabled in remote HTTP mode");
      expect(readText).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();

      // 2. gameye_update_skills read-only check works WITHOUT touching server filesystem.
      const updateCheck = await client.callTool({
        name: "gameye_update_skills",
        arguments: { installedVersion: "1.0.0" },
      });
      expect(updateCheck.isError).toBeFalsy();
      expect(firstText(updateCheck)).toContain("Latest Gameye skills pack: 9.9.9");
      expect(firstText(updateCheck)).toContain("Local skill install checks are disabled in remote HTTP mode");
      expect(readText).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();

      // 3. gameye_create_token (both normal and dryRun) is blocked before FS probe or API call.
      for (const dryRun of [false, true]) {
        const tokRes = await client.callTool({
          name: "gameye_create_token",
          arguments: {
            name: "remote-tok",
            scopes: ["session:read"],
            outputPath: "/tmp/should-not-touch-this-token",
            dryRun,
          },
        });
        expect(tokRes.isError).toBe(true);
        expect(firstText(tokRes)).toContain("disabled in remote HTTP mode");
      }

      // 4. gameye_get_artifacts is blocked before writing temp files or calling Gameye API.
      const artRes = await client.callTool({
        name: "gameye_get_artifacts",
        arguments: { session: "sess-1", path: "/app/logs" },
      });
      expect(artRes.isError).toBe(true);
      expect(firstText(artRes)).toContain("disabled in remote HTTP mode");

      expect(upstream).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
});

describe("Remote MCP over Streamable HTTP: Origin, CORS, DNS-rebinding, body size & rate limits", () => {
  it("rejects disallowed Origin headers with 403 and allows configured Origins with CORS headers exposing Mcp-Session-Id", async () => {
    const srv = await startTestServer({
      httpEnv: { GAMEYE_ALLOWED_ORIGINS: "https://claude.ai" },
    });

    // Disallowed origin on POST -> 403, no ACAO header.
    const evilPost = await realFetch(srv.mcpUrl, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(evilPost.status).toBe(403);
    expect(evilPost.headers.get("access-control-allow-origin")).toBeNull();

    // Disallowed origin on OPTIONS -> 403.
    const evilOptions = await realFetch(srv.mcpUrl, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(evilOptions.status).toBe(403);

    // Allowed origin on OPTIONS preflight -> 204 with CORS headers.
    const goodOptions = await realFetch(srv.mcpUrl, {
      method: "OPTIONS",
      headers: { Origin: "https://claude.ai" },
    });
    expect(goodOptions.status).toBe(204);
    expect(goodOptions.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(goodOptions.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");
    expect(goodOptions.headers.get("vary")).toContain("Origin");

    // Allowed origin on POST -> 200 with CORS headers.
    const goodPost = await realFetch(srv.mcpUrl, {
      method: "POST",
      headers: {
        Origin: "https://claude.ai",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "web", version: "1" } },
      }),
    });
    expect(goodPost.status).toBe(200);
    expect(goodPost.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(goodPost.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");
  });

  it("rejects any Origin header by default when GAMEYE_ALLOWED_ORIGINS is unset", async () => {
    const srv = await startTestServer();
    const res = await realFetch(srv.mcpUrl, {
      method: "POST",
      headers: {
        Origin: "https://claude.ai",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(403);
  });

  it("rejects DNS-rebinding Host headers when bound to loopback", async () => {
    const srv = await startTestServer();
    const res = await sendRawHttp(srv.port, {
      method: "POST",
      path: "/mcp",
      headers: {
        Host: "attacker.example:8080",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain("Host header is not allowed");
  });

  it("enforces strict request body size limits on both Content-Length and chunked requests", async () => {
    const srv = await startTestServer({
      httpEnv: { GAMEYE_HTTP_MAX_BODY_BYTES: "256" },
    });
    const bigBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "gameye_check_dockerfile", arguments: { dockerfile: "A".repeat(400) } },
    });

    // With Content-Length header
    const resCl = await realFetch(srv.mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: bigBody,
    });
    expect(resCl.status).toBe(413);

    // Without Content-Length (Transfer-Encoding: chunked)
    const resChunked = await sendRawHttp(srv.port, {
      method: "POST",
      path: "/mcp",
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Transfer-Encoding": "chunked",
      },
      body: `${Buffer.byteLength(bigBody).toString(16)}\r\n${bigBody}\r\n0\r\n\r\n`,
    });
    expect(resChunked.status).toBe(413);
  });

  it("enforces per-caller rate limits independently across callers", async () => {
    const srv = await startTestServer({
      httpEnv: { GAMEYE_HTTP_RATE_LIMIT_RPM: "2" },
    });
    const makePost = (token: string) =>
      realFetch(srv.mcpUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });

    expect((await makePost(CALLER_A_TOKEN)).status).toBe(200);
    expect((await makePost(CALLER_A_TOKEN)).status).toBe(200);
    const limited = await makePost(CALLER_A_TOKEN);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

    // Caller B still has its full quota.
    expect((await makePost(CALLER_B_TOKEN)).status).toBe(200);
  });
});
