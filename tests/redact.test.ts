import { afterEach, describe, expect, test } from "bun:test";

import { setMcpDisabled } from "../src/core/edit.ts";
import { buildReport } from "../src/core/report.ts";
import {
  redactText,
  sanitizeCommand,
  sanitizeConfigPreview,
  sanitizeUrl,
} from "../src/core/redact.ts";
import { mcpDetailLines } from "../src/tui/view.ts";
import { createSandbox, sandboxPaths, type Sandbox } from "./helpers.ts";

const sandboxes: Sandbox[] = [];
function sandbox(): Sandbox {
  const sb = createSandbox();
  sandboxes.push(sb);
  return sb;
}
afterEach(() => {
  while (sandboxes.length > 0) sandboxes.pop()!.cleanup();
});

describe("sanitizeUrl", () => {
  test("masks credential-looking query parameters and userinfo passwords", () => {
    expect(sanitizeUrl("https://example.com/mcp?api_key=SECRET&x=1")).toBe(
      "https://example.com/mcp?api_key=***&x=1",
    );
    expect(sanitizeUrl("https://user:pass@example.com/mcp?token=abc")).toBe(
      "https://user:***@example.com/mcp?token=***",
    );
    expect(sanitizeUrl("https://example.com/mcp?access_token=a&sig=b#frag")).toBe(
      "https://example.com/mcp?access_token=***&sig=***#frag",
    );
  });

  test("preserves {env:NAME} references and leaves non-sensitive params alone", () => {
    expect(sanitizeUrl("https://example.com/mcp?api_key={env:MY_KEY}&mode=1")).toBe(
      "https://example.com/mcp?api_key={env:MY_KEY}&mode=1",
    );
    expect(sanitizeUrl("https://example.com/mcp?mode=1&cursor=abc")).toBe(
      "https://example.com/mcp?mode=1&cursor=abc",
    );
  });
});

describe("sanitizeCommand", () => {
  test("masks secret flags and their values, keeping env references", () => {
    expect(sanitizeCommand(["node", "server.js", "--token", "xyz"])).toEqual({
      command: ["node", "server.js", "--token", "***"],
      masked: true,
    });
    expect(sanitizeCommand(["node", "--api-key=abc", "--token", "{env:TOKEN}", "--env", "{env:X}"])).toEqual({
      command: ["node", "--api-key=***", "--token", "{env:TOKEN}", "--env", "{env:X}"],
      masked: true,
    });
    expect(sanitizeCommand(["node", "server.js", "--token", "{env:TOKEN}"])).toEqual({
      command: ["node", "server.js", "--token", "{env:TOKEN}"],
      masked: false,
    });
  });

  test("masks header arguments, URLs with secrets, and leaves normal args intact", () => {
    expect(sanitizeCommand(["npx", "server", "--header", "Authorization: Bearer abc"])).toEqual({
      command: ["npx", "server", "--header", "Authorization: ***"],
      masked: true,
    });
    expect(sanitizeCommand(["curl", "https://example.com/mcp?api_key=SECRET"])).toEqual({
      command: ["curl", "https://example.com/mcp?api_key=***"],
      masked: true,
    });
    expect(sanitizeCommand(["npx", "-y", "some-mcp", "--port", "3000"])).toEqual({
      command: ["npx", "-y", "some-mcp", "--port", "3000"],
      masked: false,
    });
  });
});

describe("sanitizeConfigPreview", () => {
  test("masks sensitive properties, URLs and command-array arguments", () => {
    const text = `{
  "mcp": {
    "servers": {
      "remote-one": {
        "type": "remote",
        "url": "https://example.com/mcp?api_key=URLSECRET&mode=1",
        "headers": { "Authorization": "Bearer HEADERSECRET" }
      },
      "local-one": {
        "type": "local",
        "command": ["node", "server.js", "--token", "CMDSECRET", "--key=INLINESECRET", "--env", "{env:OK}"],
        "environment": { "API_KEY": "ENVSECRET", "LOG_LEVEL": "debug" }
      }
    }
  }
}`;
    const out = sanitizeConfigPreview(text);
    for (const secret of ["URLSECRET", "HEADERSECRET", "CMDSECRET", "INLINESECRET", "ENVSECRET"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("api_key=***&mode=1");
    expect(out).toContain(`"Authorization": "***"`);
    expect(out).toContain(`"--token", "***"`);
    expect(out).toContain(`"--key=***"`);
    expect(out).toContain(`"API_KEY": "***"`);
    expect(out).toContain(`"LOG_LEVEL": "debug"`);
    expect(out).toContain(`"--env", "{env:OK}"`);
  });

  test("handles flags and values on separate lines and resets between arrays", () => {
    const text = `[
  "--token",
  "MULTISECRET",
  "--env",
  "NORMAL"
],
[
  "next-string"
]`;
    const out = sanitizeConfigPreview(text);
    expect(out).not.toContain("MULTISECRET");
    expect(out).toContain(`"***"`);
    expect(out).toContain(`"NORMAL"`);
    expect(out).toContain(`"next-string"`);
  });
});

describe("redactText", () => {
  test("masks URLs and flag values inside free-form error messages", () => {
    const out = redactText("connect failed for https://x.example/mcp?api_key=SECRET --token TOKENVAL");
    expect(out).not.toContain("SECRET");
    expect(out).not.toContain("TOKENVAL");
    expect(out).toContain("api_key=***");
    expect(out).toContain("--token ***");
  });
});

describe("report and edit integration", () => {
  function secretReport() {
    const sb = sandbox();
    sb.env = { API_KEY: "realsecretvalue" };
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          "url-secret": {
            type: "remote",
            url: "https://mcp.example.com/mcp?api_key=URLSECRET&mode=1",
          },
          "cmd-secret": {
            type: "local",
            command: ["node", "server.js", "--token", "CMDSECRET", "--api-key={env:API_KEY}"],
          },
          other: {
            type: "remote",
            url: "https://other.example.com/mcp",
            headers: { Authorization: "Bearer HEADERSECRET" },
            environment: { API_KEY: "LITERALENV" },
          },
        },
      },
    });
    return { sb, report: buildReport(sandboxPaths(sb)) };
  }

  test("report never exposes URL, command, header or env secrets", () => {
    const { report } = secretReport();
    const serialized = JSON.stringify(report);
    for (const secret of ["URLSECRET", "CMDSECRET", "HEADERSECRET", "LITERALENV", "realsecretvalue"]) {
      expect(serialized).not.toContain(secret);
    }

    const urlSecret = report.mcp.find((server) => server.name === "url-secret")!;
    expect(urlSecret.url).toBe("https://mcp.example.com/mcp?api_key=***&mode=1");

    const cmdSecret = report.mcp.find((server) => server.name === "cmd-secret")!;
    expect(cmdSecret.command).toEqual(["node", "server.js", "--token", "***", "--api-key={env:API_KEY}"]);

    const codes = report.diagnostics.map((item) => item.code);
    expect(codes).toContain("mcp.url.secret");
    expect(codes).toContain("mcp.command.secret");
    expect(report.diagnostics.find((item) => item.code === "mcp.url.secret")!.entity).toBe("url-secret");
    expect(report.diagnostics.find((item) => item.code === "mcp.command.secret")!.entity).toBe("cmd-secret");

    const detail = mcpDetailLines(urlSecret, report, 60, (p) => p)
      .map((line) => line.text)
      .join("\n");
    expect(detail).not.toContain("URLSECRET");
    expect(detail).toContain("api_key=***");
  });

  test("edit diffs redact untouched context secrets", () => {
    const { sb } = secretReport();
    const result = setMcpDisabled({
      ...sandboxPaths(sb),
      name: "other",
      disabled: true,
    });
    const diff = result.changes[0]!.diff.join("\n");
    expect(diff).not.toContain("HEADERSECRET");
    expect(diff).not.toContain("LITERALENV");
    expect(diff).not.toContain("URLSECRET");
    expect(diff).not.toContain("CMDSECRET");
    expect(diff).toContain(`"API_KEY": "***"`);
    expect(diff).toContain(`"disabled": true`);
  });

  test("runtime error text is redacted", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { demo: { type: "remote", url: "https://example.com/mcp" } } },
    });
    const report = buildReport({
      ...sandboxPaths(sb),
      runtime: {
        available: true,
        location: sb.projectDir,
        servers: [
          {
            name: "demo",
            status: { status: "failed", error: "HTTP 401 from https://example.com/mcp?api_key=RUNTIMESECRET --token TOK" },
          },
        ],
        skills: [],
        skillsLoaded: false,
      },
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("RUNTIMESECRET");
    expect(serialized).not.toContain("TOK\"");
    expect(serialized).not.toContain("TOK ");
    const failed = report.diagnostics.find((item) => item.code === "mcp.runtime.failed")!;
    expect(failed.message).toContain("api_key=***");
    expect(failed.message).not.toContain("RUNTIMESECRET");
    expect(failed.message).not.toContain("TOK");
  });
});
