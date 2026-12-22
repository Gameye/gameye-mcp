import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { GuardError } from "../guards.js";
import { defineTool, type ServerContext } from "./common.js";
import {
  compareVersions,
  defaultSkillsEnv,
  describeInstall,
  ENABLE_UPDATE_ENV,
  fetchLatestPackVersion,
  findSkillsInstalls,
  isOutdated,
  updateCommands,
  type SkillsEnv,
} from "../skills.js";
import { BUNDLED_SKILLS_PACK_VERSION } from "../generated/skills.js";

const RELOAD_NOTE =
  "The running session keeps the skills it already loaded. Start a new session (in Claude Code, /reload-plugins also works for the plugin) to use the update.";

function remoteSkillsEnv(): SkillsEnv {
  return {
    home: "",
    cwd: "",
    platform: "linux",
    applyEnabled: false,
    readText: async () => undefined,
    fetchText: async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`GET ${url} returned ${res.status}`);
      return res.text();
    },
    run: async () => {
      throw new Error("Local process execution is disabled in remote HTTP mode.");
    },
  };
}

export function registerSkillsTools(server: McpServer, ctx: ServerContext, env?: SkillsEnv): void {
  const isHttp = ctx.transport === "http";
  const resolvedEnv = env ?? (isHttp ? remoteSkillsEnv() : defaultSkillsEnv());
  defineTool(
    server,
    ctx,
    "gameye_update_skills",
    {
      title: "Check and update the Gameye skills",
      description:
        "Compare the installed Gameye agent skills with the latest pack on GitHub, and update them. " +
        "Finds installs made with the skills CLI (user-wide or in this project) and the Claude Code plugin gameye@gameye. " +
        "Without apply it only checks and changes nothing. With apply=true it runs each outdated install's own updater " +
        "(npx skills update for the Gameye skills only, or claude plugin update) when the operator set " +
        `${ENABLE_UPDATE_ENV}=1; otherwise it lists the commands for the user to run. Ask the user before applying. ` +
        `Also reports the skills pack bundled with this server (${BUNDLED_SKILLS_PACK_VERSION}). ` +
        "Updates come only through those package managers. This server ships a pinned copy of the skills reviewed at build time; " +
        "the skill and template tools never fetch skill text at runtime, and only gameye_update_skills reaches GitHub, when called." +
        (isHttp
          ? " In remote HTTP mode, local filesystem checks and apply=true are disabled; only version comparison against GitHub is performed."
          : ""),
      inputSchema: {
        apply: z
          .boolean()
          .optional()
          .describe("Run the updates for outdated installs. Omit or false to only check."),
        installedVersion: z
          .string()
          .regex(/^\d+\.\d+\.\d+$/)
          .optional()
          .describe("The `Pack version:` from the gameye skill you have loaded, used when no install is found on disk"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      requiresToken: false,
    },
    async ({ apply, installedVersion }) => {
      if (isHttp && apply) {
        throw new GuardError(
          "Updating local skills with apply=true is disabled in remote HTTP mode. " +
            "Run the skills updater on your own machine instead (for example: `npx skills add gameye/gameye-skills --skill \"*\"`)."
        );
      }
      // In remote HTTP mode, never inspect the server host's local filesystem.
      const installs = isHttp ? [] : await findSkillsInstalls(resolvedEnv);
      const bundled = `Bundled with this server: pack ${BUNDLED_SKILLS_PACK_VERSION} (read it with gameye_list_skills and gameye_get_skill)`;
      let latest: string;
      try {
        latest = await fetchLatestPackVersion(resolvedEnv);
      } catch (err) {
        const lines = [
          `Could not read the latest Gameye skills pack version from GitHub: ${err instanceof Error ? err.message : String(err)}`,
          "Nothing was updated.",
          bundled,
        ];
        for (const install of installs) lines.push(`• ${describeInstall(install)}`);
        return { text: lines.join("\n"), isError: true };
      }
      const lines = [`Latest Gameye skills pack: ${latest}`, bundled];

      if (installs.length === 0) {
        lines.push(
          isHttp
            ? "Local skill install checks are disabled in remote HTTP mode."
            : "No skills CLI or Claude Code plugin install of the Gameye skills was found."
        );
        if (installedVersion) {
          lines.push(`The loaded gameye skill reports pack ${installedVersion}.`);
          if (compareVersions(installedVersion, latest) < 0) {
            lines.push(
              "To update, reinstall the way they were installed: `npx skills add gameye/gameye-skills --skill \"*\"` (add -g for user-wide), " +
                "`/plugin marketplace update gameye` for the Claude Code plugin, or copy the skills directories again."
            );
          }
        }
        return lines.join("\n");
      }

      const outdated = installs.filter((i) => isOutdated(i, latest));
      for (const install of installs) {
        lines.push(`• ${describeInstall(install)}${outdated.includes(install) ? " (update available)" : " (up to date)"}`);
      }
      if (outdated.length === 0) return lines.join("\n");

      const commands = outdated.flatMap(updateCommands);
      if (!apply || resolvedEnv.platform === "win32" || !resolvedEnv.applyEnabled) {
        const why = !apply
          ? resolvedEnv.applyEnabled
            ? "Call again with apply=true to run:"
            : "Run:"
          : resolvedEnv.platform === "win32"
            ? "Updating from this server isn't supported on Windows. Run:"
            : `Updating from this server is off (set ${ENABLE_UPDATE_ENV}=1 in the server's environment to allow it). Run:`;
        lines.push("", why);
        for (const cmd of commands) lines.push(`  ${cmd.join(" ")}`);
        return lines.join("\n");
      }

      let failed = false;
      lines.push("");
      for (const install of outdated) {
        for (const cmd of updateCommands(install)) {
          try {
            const out = await resolvedEnv.run(cmd[0], cmd.slice(1), resolvedEnv.cwd);
            lines.push(`Ran: ${cmd.join(" ")}`, ...(out ? [indentTail(out)] : []));
          } catch (err) {
            failed = true;
            lines.push(`Failed: ${err instanceof Error ? err.message : String(err)}`);
            break;
          }
        }
      }

      const after = await findSkillsInstalls(resolvedEnv);
      lines.push("", "After updating:");
      for (const install of after) {
        const behind = isOutdated(install, latest);
        failed ||= behind;
        lines.push(`• ${describeInstall(install)}${behind ? " (still behind)" : ""}`);
      }
      lines.push("", RELOAD_NOTE);
      return { text: lines.join("\n"), isError: failed };
    }
  );
}

/** The last lines of a command's output, indented, so a long install log doesn't flood the result. */
function indentTail(out: string, max = 15): string {
  const all = out.split("\n");
  const tail = all.slice(-max).map((l) => `    ${l}`);
  return (all.length > max ? ["    …", ...tail] : tail).join("\n");
}
