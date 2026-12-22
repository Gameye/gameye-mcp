import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AGENT_LABEL_KEY, AGENT_LABEL_VALUE, DEFAULT_SESSION_TTL, DEFAULT_TOKEN_EXPIRY } from "../guards.js";
import { defineTool, type ServerContext } from "./common.js";
import { BETA_NOTICE } from "../beta.js";
import { HTTP_AUTH_RULE, RESTART_RULE, TOKEN_FREE_LINE, TOKEN_SIGNUP_STEPS } from "../tokenless.js";

export function registerContextTool(server: McpServer, ctx: ServerContext): void {
  const isHttp = ctx.transport === "http";
  defineTool(
    server,
    ctx,
    "gameye_context",
    {
      title: "Server context",
      description:
        "Show which Gameye environment and host this server targets, the server version and the guardrail defaults. The environment is fixed when the server starts (GAMEYE_ENV / GAMEYE_API_URL) and cannot be changed by a tool call.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      requiresToken: false,
    },
    async () =>
      [
        BETA_NOTICE,
        `Environment:    ${ctx.environment}`,
        `Host:           ${ctx.host}`,
        `Base URL:       ${ctx.baseUrl}`,
        `Server version: gameye-mcp ${ctx.version}`,
        ...(isHttp ? ["Transport:      http (stateless Streamable HTTP)"] : []),
        `Token: ${ctx.hasToken ? "configured" : "not configured"}`,
        "",
        "Guardrail defaults:",
        `  Session TTL:   ${DEFAULT_SESSION_TTL} when a launch gives no ttl`,
        `  Session label: ${AGENT_LABEL_KEY}=${AGENT_LABEL_VALUE} on every launch`,
        `  Token expiry:  ${DEFAULT_TOKEN_EXPIRY} when gameye_create_token gives no expires_after`,
        "",
        isHttp
          ? "Session limits (per Bearer token on this server instance):"
          : "Session limits (set when the server starts):",
        `  Running at once: ${ctx.limits.maxSessions} sessions started by this server (GAMEYE_MAX_SESSIONS)`,
        `  Longest TTL:     ${ctx.limits.maxTtl} (GAMEYE_MAX_TTL)`,
        `  Launches:        ${ctx.limits.maxLaunches} per ${isHttp ? "token on this instance" : "server run"} (GAMEYE_MAX_LAUNCHES)`,
        `  Stop:            ${ctx.limits.stopOwnOnly ? "only sessions this server launched (GAMEYE_STOP_OWN_ONLY=1)" : "any session the token can see, by exact ID"}`,
        ...(isHttp
          ? [
              "",
              "Remote HTTP restrictions: local-filesystem tools (gameye_create_token, gameye_get_artifacts, and gameye_update_skills with apply=true) are disabled.",
            ]
          : []),
        "",
        ...(ctx.hasToken
          ? [
              "Token scopes: not introspectable. The Gameye API has no endpoint that reports a token's scopes; a call that needs a missing scope fails with 403 and names the required scope.",
            ]
          : ["No API token: account tools refuse and send nothing until a token is set.", TOKEN_FREE_LINE, TOKEN_SIGNUP_STEPS]),
        isHttp ? HTTP_AUTH_RULE : RESTART_RULE,
        ctx.environment === "custom"
          ? "This server uses a non-standard GAMEYE_API_URL."
          : "To target the other environment, configure a second server entry with a different GAMEYE_ENV.",
      ].join("\n")
  );
}
