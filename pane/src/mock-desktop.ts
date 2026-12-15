import crypto from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  CheckSetupStatus,
  FormFactor,
  HostState,
  PaneEndpointConfig,
  PaneInputRequest,
  PaneLayoutDescriptor,
  PaneMode,
  PaneStateResponse,
  ResolvedFormFactor,
  TilePayload,
} from "./protocol.ts";

export interface MockDesktopOptions {
  transport?: "unix" | "http";
  socketPath?: string;
  endpointFile: string;
  hostState?: HostState;
  token?: string;
}

interface SessionItem {
  id: string;
  name: string;
  project: string;
  status: "approval" | "working" | "ready" | "idle";
  detail: string;
  accent: string;
}

interface Waiter {
  afterSeq: number;
  formFactor: ResolvedFormFactor;
  res: http.ServerResponse;
  timer: ReturnType<typeof setTimeout>;
  counted: boolean;
}

const LAYOUTS: Record<ResolvedFormFactor, PaneLayoutDescriptor> = {
  portrait: {
    formFactor: "portrait",
    columns: 2,
    tileWidth: 192,
    tileHeight: 104,
    hubWidth: 390,
    hubHeight: 64,
    gap: 6,
    backingScale: 2,
    focusCanvasWidth: 390,
    focusCanvasHeight: 504,
  },
  keypad: {
    formFactor: "keypad",
    columns: 3,
    tileWidth: 192,
    tileHeight: 104,
    hubWidth: 192,
    hubHeight: 104,
    gap: 6,
    backingScale: 2,
    focusCanvasWidth: 588,
    focusCanvasHeight: 324,
  },
  landscape: {
    formFactor: "landscape",
    columns: 4,
    tileWidth: 142.5,
    tileHeight: 128,
    hubWidth: 588,
    hubHeight: 64,
    gap: 6,
    backingScale: 2,
    focusCanvasWidth: 588,
    focusCanvasHeight: 332,
  },
  list: {
    formFactor: "list",
    columns: 1,
    tileWidth: 390,
    tileHeight: 60,
    hubWidth: 390,
    hubHeight: 64,
    gap: 6,
    backingScale: 2,
    focusCanvasWidth: 390,
    focusCanvasHeight: 592,
  },
};

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function makeTileSvg(
  w: number,
  h: number,
  bg: string,
  accent: string,
  title: string,
  subtitle: string,
  badge?: string,
): TilePayload {
  const badgeSvg = badge
    ? `<rect x="${w - 118}" y="14" width="102" height="26" rx="13" fill="${accent}"/>` +
      `<text x="${w - 67}" y="31" text-anchor="middle" fill="#111114" font-family="system-ui,-apple-system,sans-serif" font-size="13" font-weight="700">${esc(badge)}</text>`
    : "";
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" rx="18" fill="${bg}"/>` +
    `<rect x="1.5" y="1.5" width="${w - 3}" height="${h - 3}" rx="17" fill="none" stroke="${accent}" stroke-opacity="0.65" stroke-width="3"/>` +
    `<circle cx="28" cy="30" r="8" fill="${accent}"/>` +
    `<text x="48" y="37" fill="#f5f5f7" font-family="system-ui,-apple-system,sans-serif" font-size="22" font-weight="700">${esc(title)}</text>` +
    badgeSvg +
    `<text x="20" y="${Math.round(h * 0.62)}" fill="#d4d4d8" font-family="system-ui,-apple-system,sans-serif" font-size="18">${esc(subtitle)}</text>` +
    `</svg>`;
  return {
    mime: "image/svg+xml",
    b64: Buffer.from(svg, "utf8").toString("base64"),
    w,
    h,
  };
}

function makeFocusSvg(w: number, h: number, session: SessionItem): TilePayload {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" rx="20" fill="#18181f"/>` +
    `<rect x="2" y="2" width="${w - 4}" height="${h - 4}" rx="19" fill="none" stroke="${session.accent}" stroke-opacity="0.7" stroke-width="3"/>` +
    `<text x="28" y="54" fill="#f5f5f7" font-family="system-ui,-apple-system,sans-serif" font-size="28" font-weight="700">${esc(session.name)} - ${esc(session.project)}</text>` +
    `<text x="28" y="96" fill="#a1a1aa" font-family="system-ui,-apple-system,sans-serif" font-size="20">Status: ${esc(session.status.toUpperCase())}</text>` +
    `<rect x="28" y="128" width="${w - 56}" height="150" rx="14" fill="#111116" stroke="#2d2d37" stroke-width="2"/>` +
    `<text x="46" y="176" fill="#e4e4e7" font-family="ui-monospace,monospace" font-size="18">${esc(session.detail)}</text>` +
    `<rect x="28" y="${h - 110}" width="${Math.floor((w - 72) / 2)}" height="76" rx="14" fill="#34d399"/>` +
    `<text x="${28 + Math.floor((w - 72) / 4)}" y="${h - 64}" text-anchor="middle" fill="#0d1310" font-family="system-ui,-apple-system,sans-serif" font-size="22" font-weight="700">Approve</text>` +
    `<rect x="${44 + Math.floor((w - 72) / 2)}" y="${h - 110}" width="${Math.floor((w - 72) / 2)}" height="76" rx="14" fill="#f87171"/>` +
    `<text x="${44 + Math.floor((w - 72) / 2) + Math.floor((w - 72) / 4)}" y="${h - 64}" text-anchor="middle" fill="#180b0b" font-family="system-ui,-apple-system,sans-serif" font-size="22" font-weight="700">Deny</text>` +
    `</svg>`;
  return {
    mime: "image/svg+xml",
    b64: Buffer.from(svg, "utf8").toString("base64"),
    w,
    h,
  };
}

function tokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class MockOrbtileDesktop {
  readonly token: string;
  readonly endpointFile: string;
  readonly transport: "unix" | "http";
  private readonly socketPath?: string;
  private server: http.Server | null = null;
  private endpointConfig: PaneEndpointConfig | null = null;

  hostState: HostState;
  seq = 1;
  epoch = 1;
  mode: PaneMode = "grid";
  page = 0;
  readonly pageCount = 2;
  focusedIndex: number | null = null;
  takeoverActive = true;
  checkSetupStatus: CheckSetupStatus = "ok";
  lastEvent = "ready";
  lastVisibility: { visible: boolean; fps?: number } | null = null;

  private activeSubscribers = 0;
  private activeWaiters = new Set<Waiter>();
  private lastDirtyTiles: number[] | null = null;
  private lastClearedTiles: number[] = [];

  private sessions: SessionItem[] = [
    {
      id: "s0",
      name: "Claude Code",
      project: "orbtile-plugins",
      status: "approval",
      detail: "Run npm test in pane/",
      accent: "#e07a5f",
    },
    {
      id: "s1",
      name: "Antigravity",
      project: "claude-keypad",
      status: "working",
      detail: "Building local pane endpoint",
      accent: "#60a5fa",
    },
    {
      id: "s2",
      name: "ZCode",
      project: "zcode-plugins",
      status: "ready",
      detail: "Waiting for next task",
      accent: "#34d399",
    },
    {
      id: "s3",
      name: "Codex",
      project: "orbtile-site",
      status: "idle",
      detail: "All checks green",
      accent: "#a78bfa",
    },
    {
      id: "s4",
      name: "Claude Code",
      project: "orbtile-win",
      status: "approval",
      detail: "Apply HID release fix",
      accent: "#fbbf24",
    },
    {
      id: "s5",
      name: "Antigravity",
      project: "orbtile-logi",
      status: "ready",
      detail: "Plugin verified on macOS",
      accent: "#38bdf8",
    },
    {
      id: "s6",
      name: "ZCode",
      project: "orbtile-docs",
      status: "idle",
      detail: "Idle",
      accent: "#94a3b8",
    },
    {
      id: "s7",
      name: "Codex",
      project: "orbtile-ci",
      status: "working",
      detail: "Running release preflight",
      accent: "#f472b6",
    },
    // Page 2 sessions
    {
      id: "s8",
      name: "Claude Code",
      project: "orbtile-away",
      status: "ready",
      detail: "Page 2 session ready",
      accent: "#34d399",
    },
    {
      id: "s9",
      name: "Antigravity",
      project: "orbtile-ios",
      status: "working",
      detail: "Simulator build running",
      accent: "#60a5fa",
    },
  ];

  constructor(options: MockDesktopOptions) {
    this.transport = options.transport ?? (process.platform === "win32" ? "http" : "unix");
    this.socketPath = options.socketPath;
    this.endpointFile = options.endpointFile;
    this.hostState = options.hostState ?? "ready";
    this.token = options.token ?? crypto.randomBytes(32).toString("hex");
  }

  get subscriberCount(): number {
    return this.activeSubscribers;
  }

  get config(): PaneEndpointConfig | null {
    return this.endpointConfig;
  }

  setHostState(next: HostState): void {
    this.hostState = next;
    this.bumpState(null, []);
  }

  private resolveFormFactor(ff: FormFactor): ResolvedFormFactor {
    if (ff === "keypad" || ff === "portrait" || ff === "landscape") return ff;
    return "portrait";
  }

  private renderTiles(
    ff: ResolvedFormFactor,
    onlyKeys: number[] | null,
  ): Record<string, TilePayload> {
    if (this.hostState !== "ready") return {};
    const layout = LAYOUTS[ff];
    const tw = Math.round(layout.tileWidth * layout.backingScale);
    const th = Math.round(layout.tileHeight * layout.backingScale);
    const hw = Math.round(layout.hubWidth * layout.backingScale);
    const hh = Math.round(layout.hubHeight * layout.backingScale);

    const out: Record<string, TilePayload> = {};
    const keys = onlyKeys ?? [0, 1, 2, 3, 4, 5, 6, 7, 8];
    const offset = this.page * 8;

    for (const key of keys) {
      if (key === 8) {
        const pending = this.sessions.filter((s) => s.status === "approval").length;
        out["8"] = makeTileSvg(
          hw,
          hh,
          "#191920",
          pending > 0 ? "#e07a5f" : "#34d399",
          "Orbtile",
          `${this.sessions.length} sessions · ${pending} waiting · ${this.lastEvent}`,
          `P${this.page + 1}/${this.pageCount}`,
        );
        continue;
      }
      const item = this.sessions[offset + key];
      if (!item) continue;
      const badge =
        item.status === "approval"
          ? "APPROVE"
          : item.status === "working"
            ? "WORKING"
            : item.status.toUpperCase();
      out[String(key)] = makeTileSvg(
        tw,
        th,
        "#1d1d25",
        item.accent,
        item.name,
        `${item.project}: ${item.detail}`,
        badge,
      );
    }

    return out;
  }

  private buildStateResponse(
    ff: ResolvedFormFactor,
    isDelta: boolean,
  ): PaneStateResponse {
    const layout = LAYOUTS[ff];
    if (this.hostState !== "ready") {
      return {
        v: 1,
        hostState: this.hostState,
        seq: this.seq,
        epoch: this.epoch,
        mode: "grid",
        page: 0,
        pageCount: 1,
        takeoverActive: false,
        layout,
        tiles: {},
        clearedTiles: [],
      };
    }

    if (this.mode === "focus" && this.focusedIndex !== null) {
      const session = this.sessions[this.focusedIndex] ?? this.sessions[0];
      const fw = Math.round(layout.focusCanvasWidth * layout.backingScale);
      const fh = Math.round(layout.focusCanvasHeight * layout.backingScale);
      return {
        v: 1,
        hostState: this.hostState,
        seq: this.seq,
        epoch: this.epoch,
        mode: "focus",
        page: this.page,
        pageCount: this.pageCount,
        takeoverActive: this.takeoverActive,
        checkSetupStatus: this.checkSetupStatus,
        layout,
        tiles: {},
        clearedTiles: [],
        focusCanvas: makeFocusSvg(fw, fh, session),
        focusHitboxes: [
          { id: "approve", label: "Approve", action: "approve", x: 0.04, y: 0.78, w: 0.44, h: 0.16 },
          { id: "deny", label: "Deny", action: "deny", x: 0.52, y: 0.78, w: 0.44, h: 0.16 },
        ],
      };
    }

    const keys = isDelta ? this.lastDirtyTiles : null;
    const cleared = isDelta ? this.lastClearedTiles : [];
    return {
      v: 1,
      hostState: this.hostState,
      seq: this.seq,
      epoch: this.epoch,
      mode: "grid",
      page: this.page,
      pageCount: this.pageCount,
      takeoverActive: this.takeoverActive,
      checkSetupStatus: this.checkSetupStatus,
      layout,
      tiles: this.renderTiles(ff, keys),
      clearedTiles: cleared,
      focusCanvas: null,
      focusHitboxes: [],
    };
  }

  private bumpState(dirtyTiles: number[] | null, clearedTiles: number[]): void {
    this.seq += 1;
    this.lastDirtyTiles = dirtyTiles;
    this.lastClearedTiles = clearedTiles;

    for (const waiter of Array.from(this.activeWaiters)) {
      clearTimeout(waiter.timer);
      this.activeWaiters.delete(waiter);
      if (waiter.counted) {
        this.activeSubscribers = Math.max(0, this.activeSubscribers - 1);
      }
      if (!waiter.res.writableEnded) {
        const isDelta = waiter.afterSeq > 0 && waiter.afterSeq === this.seq - 1;
        const payload = this.buildStateResponse(waiter.formFactor, isDelta);
        const body = JSON.stringify(payload);
        waiter.res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        });
        waiter.res.end(body);
      }
    }
  }

  private handleInput(input: PaneInputRequest): { status: number; body: Record<string, unknown> } {
    if (this.hostState !== "ready") {
      return { status: 403, body: { error: "host_not_ready", hostState: this.hostState } };
    }
    if (input.epoch !== this.epoch) {
      return { status: 409, body: { error: "stale_epoch", epoch: this.epoch } };
    }

    if (input.kind === "pageNext") {
      if (this.page < this.pageCount - 1) {
        this.page += 1;
        this.lastEvent = `page ${this.page + 1}`;
        // Page 2 has only 2 sessions -> tiles 2..7 cleared!
        this.bumpState([0, 1, 8], [2, 3, 4, 5, 6, 7]);
      }
      return { status: 200, body: { ok: true, seq: this.seq } };
    }

    if (input.kind === "pagePrev") {
      if (this.page > 0) {
        this.page -= 1;
        this.lastEvent = `page ${this.page + 1}`;
        this.bumpState(null, []);
      }
      return { status: 200, body: { ok: true, seq: this.seq } };
    }

    if (input.kind === "back") {
      this.mode = "grid";
      this.focusedIndex = null;
      this.lastEvent = "grid";
      this.bumpState(null, []);
      return { status: 200, body: { ok: true, seq: this.seq } };
    }

    if (input.kind === "openSettings") {
      this.lastEvent = input.target ? `openSettings:${input.target}` : "openSettings";
      return { status: 200, body: { ok: true, seq: this.seq } };
    }

    if (input.kind === "focusTap") {
      if (this.mode === "focus" && this.focusedIndex !== null) {
        const item = this.sessions[this.focusedIndex];
        if (item && input.y >= 0.72) {
          if (input.x < 0.5) {
            item.status = "working";
            item.detail = "Approved from Orbtile pane";
            item.accent = "#34d399";
            this.lastEvent = `approved ${item.project}`;
          } else {
            item.status = "idle";
            item.detail = "Denied from Orbtile pane";
            item.accent = "#94a3b8";
            this.lastEvent = `denied ${item.project}`;
          }
          this.mode = "grid";
          this.focusedIndex = null;
          this.bumpState(null, []);
        }
      }
      return { status: 200, body: { ok: true, seq: this.seq } };
    }

    if (input.kind === "key") {
      if (input.key === 8) {
        this.lastEvent = input.event === "longPress" ? "hub long-press" : "hub tap";
        this.bumpState([8], []);
        return { status: 200, body: { ok: true, seq: this.seq } };
      }

      const idx = this.page * 8 + input.key;
      const item = this.sessions[idx];
      if (!item) {
        return { status: 200, body: { ok: true, seq: this.seq } };
      }

      if (input.event === "longPress") {
        item.detail = "Focused window via long-press";
        this.lastEvent = `longPress key ${input.key}`;
        this.bumpState([input.key, 8], []);
      } else {
        this.mode = "focus";
        this.focusedIndex = idx;
        this.lastEvent = `focus ${item.project}`;
        this.bumpState(null, []);
      }
      return { status: 200, body: { ok: true, seq: this.seq } };
    }

    return { status: 400, body: { error: "unknown_kind" } };
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return false;
    return tokenEquals(this.token, auth.slice("Bearer ".length));
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.headers.origin !== undefined) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden_origin" }));
      return;
    }
    if (!this.isAuthorized(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/v1/pane/state") {
      const afterSeq = Math.max(0, Number(url.searchParams.get("afterSeq") ?? "0") || 0);
      const timeoutMs = Math.min(
        15000,
        Math.max(0, Number(url.searchParams.get("timeoutMs") ?? "0") || 0),
      );
      const formFactor = this.resolveFormFactor(
        (url.searchParams.get("formFactor") ?? "auto") as FormFactor,
      );

      if (afterSeq < this.seq || this.hostState !== "ready" || timeoutMs === 0) {
        if (afterSeq >= this.seq && this.hostState === "ready") {
          res.writeHead(204);
          res.end();
          return;
        }
        const isDelta = afterSeq > 0 && afterSeq === this.seq - 1;
        const body = JSON.stringify(this.buildStateResponse(formFactor, isDelta));
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        });
        res.end(body);
        return;
      }

      this.activeSubscribers += 1;
      const waiter: Waiter = {
        afterSeq,
        formFactor,
        res,
        counted: true,
        timer: setTimeout(() => {
          this.activeWaiters.delete(waiter);
          if (waiter.counted) {
            waiter.counted = false;
            this.activeSubscribers = Math.max(0, this.activeSubscribers - 1);
          }
          if (!res.writableEnded) {
            res.writeHead(204);
            res.end();
          }
        }, timeoutMs),
      };
      this.activeWaiters.add(waiter);

      req.on("close", () => {
        if (this.activeWaiters.has(waiter)) {
          clearTimeout(waiter.timer);
          this.activeWaiters.delete(waiter);
          if (waiter.counted) {
            waiter.counted = false;
            this.activeSubscribers = Math.max(0, this.activeSubscribers - 1);
          }
        }
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/pane/input") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as PaneInputRequest;
          const result = this.handleInput(parsed);
          res.writeHead(result.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result.body));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
        }
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/pane/visibility") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            visible?: unknown;
            fps?: unknown;
          };
          if (typeof parsed.visible !== "boolean") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_visibility" }));
            return;
          }
          this.lastVisibility = {
            visible: parsed.visible,
            fps: typeof parsed.fps === "number" ? parsed.fps : undefined,
          };
          res.writeHead(204);
          res.end();
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
        }
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/pane/unsubscribe") {
      for (const waiter of Array.from(this.activeWaiters)) {
        clearTimeout(waiter.timer);
        this.activeWaiters.delete(waiter);
        if (waiter.counted) {
          waiter.counted = false;
          this.activeSubscribers = Math.max(0, this.activeSubscribers - 1);
        }
        if (!waiter.res.writableEnded) {
          waiter.res.writeHead(204);
          waiter.res.end();
        }
      }
      this.activeSubscribers = 0;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, subscribers: this.activeSubscribers }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  }

  async start(): Promise<PaneEndpointConfig> {
    this.server = http.createServer((req, res) => this.handleRequest(req, res));
    mkdirSync(path.dirname(this.endpointFile), { recursive: true });

    if (this.transport === "unix") {
      const sock =
        this.socketPath ??
        path.join(path.dirname(this.endpointFile), "pane.sock");
      rmSync(sock, { force: true });
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(sock, () => resolve());
      });
      try {
        chmodSync(sock, 0o600);
      } catch {
        // Ignore on platforms that disallow socket chmod.
      }
      this.endpointConfig = {
        v: 1,
        transport: "unix",
        path: sock,
        token: this.token,
      };
    } else {
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = this.server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Failed to bind 127.0.0.1 ephemeral port");
      }
      this.endpointConfig = {
        v: 1,
        transport: "http",
        url: `http://127.0.0.1:${addr.port}`,
        token: this.token,
      };
    }

    writeFileSync(this.endpointFile, JSON.stringify(this.endpointConfig, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.endpointFile, 0o600);
    } catch {
      // Ignore on Windows.
    }
    return this.endpointConfig;
  }

  async stop(): Promise<void> {
    for (const waiter of Array.from(this.activeWaiters)) {
      clearTimeout(waiter.timer);
      this.activeWaiters.delete(waiter);
      if (!waiter.res.writableEnded) waiter.res.end();
    }
    this.activeSubscribers = 0;

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    if (this.endpointConfig?.transport === "unix") {
      rmSync(this.endpointConfig.path, { force: true });
    }
    rmSync(this.endpointFile, { force: true });
    this.endpointConfig = null;
  }
}

// CLI entrypoint for manual/live host testing:
// node --experimental-strip-types src/mock-desktop.ts [--http] [--endpoint <path>]
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const args = process.argv.slice(2);
  const useHttp = args.includes("--http");
  const epIdx = args.indexOf("--endpoint");
  const endpointFile =
    epIdx >= 0 && args[epIdx + 1]
      ? args[epIdx + 1]
      : path.join(os.tmpdir(), "orbtile-mock-pane", "pane-endpoint.json");
  const stateIdx = args.indexOf("--state");
  const hostState =
    stateIdx >= 0 && args[stateIdx + 1]
      ? (args[stateIdx + 1] as HostState)
      : "ready";

  const mock = new MockOrbtileDesktop({
    transport: useHttp ? "http" : "unix",
    endpointFile,
    hostState,
  });
  const cfg = await mock.start();
  console.log(
    `ORBTILE_MOCK_READY endpoint=${endpointFile} transport=${cfg.transport} target=${cfg.transport === "unix" ? cfg.path : cfg.url}`,
  );
  const clean = async () => {
    await mock.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void clean());
  process.on("SIGTERM", () => void clean());
}
