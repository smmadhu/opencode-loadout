import { Rpc } from "@opencode/plugin/rpc";

/** Shared RPC contract between the server part and the TUI plugin. */
export const LoadoutRpc = Rpc.define({
  id: "opencode-loadout",
  methods: {
    mcpTools: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          servers: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: {
                tools: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      description: { type: "string" },
                    },
                    required: ["name", "description"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["tools"],
              additionalProperties: false,
            },
          },
        },
        required: ["servers"],
        additionalProperties: false,
      },
    },
  },
  events: {},
});
