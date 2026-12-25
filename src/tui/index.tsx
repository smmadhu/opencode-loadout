import type { Route } from "@opencode/plugin/tui/context";
import { Plugin } from "@opencode/plugin/tui";
import { createSignal } from "solid-js";

import { LoadoutPage } from "./app.tsx";
import { normalizeTab } from "./view.ts";

export default Plugin.define({
  id: "opencode-loadout.tui",
  setup(context) {
    // The router store is mutable; snapshot the route before navigating away.
    const [previous, setPrevious] = createSignal<Route>({ type: "home" });

    const unregisterRoute = context.ui.router.register({
      name: "loadout",
      render: (input) => (
        <LoadoutPage
          context={context}
          initialTab={normalizeTab(input.data?.tab)}
          initialProjectDir={
            typeof input.data?.projectDir === "string" && input.data.projectDir.trim() !== ""
              ? input.data.projectDir
              : undefined
          }
          onClose={() => context.ui.router.navigate(previous())}
        />
      ),
    });

    const unregisterSlot = context.ui.slot({
      append: "app",
      render() {
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "loadout.open",
              title: "Loadout: MCP servers, skills & doctor",
              description: "Inspect MCP server status, installed skills and config diagnostics",
              group: "Loadout",
              palette: true,
              slash: { name: "loadout" },
              run() {
                const current = context.ui.router.current();
                if (current.type === "plugin" && current.name === "loadout") return;
                setPrevious({ ...current });
                context.ui.dialog.clear();
                context.ui.router.navigate({ type: "plugin", name: "loadout" });
              },
            },
          ],
        }));
        return null;
      },
    });

    return () => {
      unregisterSlot();
      unregisterRoute();
    };
  },
});
