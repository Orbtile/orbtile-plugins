import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { OrbtileDesktopClient } from "./desktop-client.ts";
import {
  DOWNLOAD_URL,
  PANE_RESOURCE_URI,
  type FormFactor,
  type PaneActionKind,
  type PaneInputRequest,
  type PanePollResult,
  type PaneSettingsTarget,
} from "./protocol.ts";

const PANE_HTML_URL = new URL("./pane.html", import.meta.url);
const paneHtml = readFileSync(PANE_HTML_URL, "utf8");

const client = new OrbtileDesktopClient();

const formFactorSchema = z
  .enum(["auto", "keypad", "portrait", "landscape", "list"])
  .optional()
  .default("auto");

function summarizeForCli(state: PanePollResult): string {
  switch (state.status) {
    case "ready": {
      const pageInfo =
        state.pageCount && state.pageCount > 1
          ? ` (page ${(state.page ?? 0) + 1}/${state.pageCount})`
          : "";
      return `Orbtile is running and connected${pageInfo}. Open the Orbtile side pane in your editor, or open orbtile://overlay for the desktop overlay.`;
    }
    case "starting":
      return "Orbtile is starting up. The live pad will appear in a moment.";
    case "licenseRequired":
      return "Orbtile needs an active trial or licence. Open Orbtile settings (orbtile://settings) to activate.";
    case "betaExpired":
      return "This Orbtile preview build has expired. Update Orbtile or open Orbtile settings (orbtile://settings).";
    case "not_running":
      return "Orbtile is installed but not running. Launch Orbtile to stream the live pad.";
    case "update_required":
      return `${state.message ?? "Orbtile 1.2.0 (Mac) or 1.4.2 (Windows) or later is required for the embedded side pane."} Download the latest version at ${DOWNLOAD_URL}.`;
    case "not_installed":
      return `Orbtile is not installed on this computer. Download it at ${DOWNLOAD_URL}.`;
    case "unsupported_platform":
      return "Orbtile desktop runs on macOS and Windows.";
  }
}

const server = new McpServer({
  name: "orbtile",
  version: "1.0.0",
});

registerAppResource(
  server,
  "Orbtile",
  PANE_RESOURCE_URI,
  {},
  async () => ({
    contents: [
      {
        uri: PANE_RESOURCE_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: paneHtml,
        _meta: {
          ui: {
            prefersBorder: false,
            preferredDisplayMode: "fullscreen",
            csp: {
              connectDomains: [],
              resourceDomains: [],
            },
          },
        },
      },
    ],
  }),
);

registerAppTool(
  server,
  "open_orbtile",
  {
    title: "Orbtile",
    description:
      "Open the live embedded Orbtile pad in a side pane, or show setup status when Orbtile is not running or installed.",
    inputSchema: {
      formFactor: formFactorSchema.describe(
        "Optional layout hint (layout follows the Orbtile desktop app setting).",
      ),
      openDesktopOverlay: z
        .boolean()
        .optional()
        .describe(
          "Set true only from a terminal CLI without a UI pane to toggle the desktop overlay.",
        ),
    },
    _meta: {
      ui: {
        resourceUri: PANE_RESOURCE_URI,
        visibility: ["model", "app"],
        surface: "orbtile",
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Orbtile" },
          { type: "global", title: "Orbtile" },
        ],
      },
      "openai/ui": {
        entrypoints: [
          { type: "thread" },
          { type: "global" },
        ],
      },
    },
  },
  async ({
    openDesktopOverlay,
  }: {
    formFactor?: FormFactor;
    openDesktopOverlay?: boolean;
  }) => {
    const initial = await client.pollState({
      afterSeq: 0,
      timeoutMs: 0,
      formFactor: "auto",
    });
    if (openDesktopOverlay && initial.status === "ready") {
      await client.triggerAction("overlay");
    }
    return {
      content: [{ type: "text", text: summarizeForCli(initial) }],
      structuredContent: initial as unknown as Record<string, unknown>,
    };
  },
);

registerAppTool(
  server,
  "orbtile_pane_poll",
  {
    title: "Poll Orbtile Pane State",
    description: "Internal app-only long-poll for live Orbtile pad frames.",
    inputSchema: {
      afterSeq: z.number().int().min(0).optional().default(0),
      timeoutMs: z.number().int().min(0).max(15000).optional().default(10000),
      formFactor: formFactorSchema,
      visible: z.boolean().optional(),
      fps: z.number().int().min(1).max(30).optional(),
    },
    _meta: {
      ui: {
        resourceUri: PANE_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async (
    {
      afterSeq,
      timeoutMs,
      visible,
      fps,
    }: {
      afterSeq?: number;
      timeoutMs?: number;
      formFactor?: FormFactor;
      visible?: boolean;
      fps?: number;
    },
    extra: { signal?: AbortSignal },
  ) => {
    const result = await client.pollState({
      afterSeq,
      timeoutMs,
      formFactor: "auto",
      visible,
      fps,
      signal: extra?.signal,
    });
    return {
      content: [{ type: "text", text: result.status }],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  },
);

registerAppTool(
  server,
  "orbtile_pane_visibility",
  {
    title: "Update Orbtile Pane Visibility",
    description: "Internal app-only visibility signal so Orbtile pauses rendering while the pane is hidden.",
    inputSchema: {
      visible: z.boolean(),
      fps: z.number().int().min(1).max(30).optional(),
    },
    _meta: {
      ui: {
        resourceUri: PANE_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ visible, fps }: { visible: boolean; fps?: number }) => {
    const ok = await client.setVisibility(visible, fps);
    return {
      content: [{ type: "text", text: ok ? "ok" : "offline" }],
      structuredContent: { ok, visible },
    };
  },
);

registerAppTool(
  server,
  "orbtile_pane_input",
  {
    title: "Send Orbtile Pane Input",
    description: "Internal app-only input dispatch to Orbtile desktop.",
    inputSchema: {
      epoch: z.number().int().min(0),
      kind: z.enum(["key", "pagePrev", "pageNext", "focusTap", "back", "openSettings"]),
      key: z.number().int().min(0).max(15).optional(),
      event: z.enum(["tap", "longPress"]).optional(),
      x: z.number().min(0).max(1).optional(),
      y: z.number().min(0).max(1).optional(),
      target: z.enum(["keypad", "phone", "checkSetup"]).optional(),
    },
    _meta: {
      ui: {
        resourceUri: PANE_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({
    epoch,
    kind,
    key,
    event,
    x,
    y,
    target,
  }: {
    epoch: number;
    kind: "key" | "pagePrev" | "pageNext" | "focusTap" | "back" | "openSettings";
    key?: number;
    event?: "tap" | "longPress";
    x?: number;
    y?: number;
    target?: PaneSettingsTarget;
  }) => {
    let payload: PaneInputRequest;
    if (kind === "key") {
      if (key === undefined || event === undefined) {
        return {
          content: [{ type: "text", text: "invalid_key_input" }],
          structuredContent: { ok: false, status: 400, error: "invalid_key_input" },
        };
      }
      payload = { epoch, kind: "key", key, event };
    } else if (kind === "focusTap") {
      if (x === undefined || y === undefined) {
        return {
          content: [{ type: "text", text: "invalid_focus_tap" }],
          structuredContent: { ok: false, status: 400, error: "invalid_focus_tap" },
        };
      }
      payload = { epoch, kind: "focusTap", x, y };
    } else if (kind === "openSettings") {
      payload = target ? { epoch, kind: "openSettings", target } : { epoch, kind: "openSettings" };
    } else {
      payload = { epoch, kind };
    }

    const res = await client.sendInput(payload);
    return {
      content: [{ type: "text", text: res.ok ? "ok" : res.error ?? "error" }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  },
);

registerAppTool(
  server,
  "orbtile_pane_action",
  {
    title: "Trigger Orbtile Desktop Action",
    description: "Internal app-only action to launch Orbtile or open Orbtile settings.",
    inputSchema: {
      action: z.enum([
        "launch",
        "release",
        "settings",
        "settingsKeypad",
        "settingsPhone",
        "settingsCheckSetup",
        "overlay",
        "menu",
      ]),
    },
    _meta: {
      ui: {
        resourceUri: PANE_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ action }: { action: PaneActionKind }) => {
    const res = await client.triggerAction(action);
    return {
      content: [{ type: "text", text: res.message }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  },
);

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await client.unsubscribe();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.stdin.on("end", () => void shutdown());

const transport = new StdioServerTransport();
await server.connect(transport);
