// Live HTTP smoke test against the compiled dist/index.js --http entrypoint.
// Runs under `npm run test:smoke` alongside tests/smoke/stdio.smoke.test.ts.

import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HTTP_TOKEN_REQUIRED_MARKER } from "../../src/tokenless.js";
import { VERSION } from "../../src/version.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

// Skip when GAMEYE_MCP_SMOKE_CMD overrides the stdio smoke target (e.g. Docker CI job without host dist/).
describe.skipIf(Boolean(process.env.GAMEYE_MCP_SMOKE_CMD))("built CLI remote HTTP smoke: dist/index.js --http", () => {
  let port = 0;
  let stderr = "";
  let child: ReturnType<typeof spawn> | undefined;

  beforeAll(async () => {
    port = await findFreePort();
    child = spawn(process.execPath, ["dist/index.js", "--http"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GAMEYE_HTTP_HOST: "127.0.0.1",
        GAMEYE_HTTP_PORT: String(port),
        // Intentionally set GAMEYE_API_TOKEN to prove HTTP mode ignores server env tokens!
        GAMEYE_API_TOKEN: "gy_server_env_token_must_be_ignored",
        GAMEYE_ENV: "sandbox",
      },
    });
    child.stderr?.on("data", (d) => (stderr += d.toString()));

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok) return;
      } catch {
        // Still starting
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`HTTP server failed to start on port ${port}\nstderr: ${stderr}`);
  });

  afterAll(async () => {
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      child!.once("close", () => resolve());
      child!.kill("SIGTERM");
    });
  });

  it("serves /healthz, ignores server GAMEYE_API_TOKEN, and completes MCP handshake", async () => {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      status: "ok",
      version: VERSION,
      transport: "streamable-http",
      environment: "sandbox",
    });

    // Unauthenticated client must stay in no-token mode even though GAMEYE_API_TOKEN was set on the server!
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    const client = new Client({ name: "http-smoke", version: "0" });
    await client.connect(transport);
    try {
      const res = await client.callTool({ name: "gameye_list_regions", arguments: {} });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ text: string }>)[0].text;
      expect(text).toContain(HTTP_TOKEN_REQUIRED_MARKER);
      expect(text).not.toContain("gy_server_env_token_must_be_ignored");
    } finally {
      await client.close();
    }

    expect(stderr).toContain("running on Streamable HTTP");
    expect(stderr).toContain("GAMEYE_API_TOKEN in the server environment is ignored in HTTP mode");
    expect(stderr).not.toContain("gy_server_env_token_must_be_ignored");
  });
});
