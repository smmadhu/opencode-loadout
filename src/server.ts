import { Plugin } from "@opencode/plugin";

import { LoadoutRpc } from "./rpc.ts";

/** Same normalization OpenCode uses for MCP tool namespaces and effective names. */
function normalizeNamespace(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export default Plugin.define({
  id: "opencode-loadout.server",
  async setup(ctx) {
    await ctx.rpc.register(LoadoutRpc, {
      mcpTools: async () => {
        const tools = await ctx.tool.list();

        let serverNamespaces: Set<string> | undefined;
        try {
          const listed = await ctx.mcp.list({});
          if (Array.isArray(listed.data)) {
            serverNamespaces = new Set(
              listed.data
                .filter((server) => typeof server?.name === "string")
                .map((server) => normalizeNamespace(server.name)),
            );
          }
        } catch {
          serverNamespaces = undefined;
        }

        const servers: Record<string, { tools: Array<{ name: string; description: string }> }> = {};
        for (const tool of tools) {
          const namespace = tool.options?.namespace;
          if (typeof namespace !== "string" || namespace === "") continue;
          if (serverNamespaces) {
            if (!serverNamespaces.has(namespace)) continue;
          } else if (namespace === "opencode" || namespace === "automation") {
            continue;
          }
          const entry = (servers[namespace] ??= { tools: [] });
          entry.tools.push({
            name: tool.name,
            description: typeof tool.description === "string" ? tool.description : "",
          });
        }

        for (const entry of Object.values(servers)) {
          entry.tools.sort((a, b) => a.name.localeCompare(b.name));
        }
        return { servers };
      },
    });
  },
});
