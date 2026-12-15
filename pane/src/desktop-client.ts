import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import {
  DOWNLOAD_URL,
  type FormFactor,
  type HostState,
  type PaneActionKind,
  type PaneActionResult,
  type PaneEndpointConfig,
  type PaneInputRequest,
  type PaneInputResult,
  type PanePollResult,
  type PaneStateResponse,
} from "./protocol.ts";

const VALID_HOST_STATES = new Set<HostState>([
  "ready",
  "starting",
  "licenseRequired",
  "betaExpired",
]);

function parseHostState(raw: string): HostState | undefined {
  try {
    const obj = JSON.parse(raw) as { hostState?: unknown };
    if (typeof obj?.hostState === "string" && VALID_HOST_STATES.has(obj.hostState as HostState)) {
      return obj.hostState as HostState;
    }
  } catch {
    // Ignore non-JSON error body.
  }
  return undefined;
}

const MIN_PANE_VERSION_BY_PLATFORM: Partial<
  Record<NodeJS.Platform, { tuple: [number, number, number]; label: string }>
> = {
  darwin: { tuple: [1, 2, 0], label: "1.2.0" },
  win32: { tuple: [1, 4, 2], label: "1.4.2" },
};
const WIN_VERSION_CACHE_MS = 15_000;

export function parseSemver(raw: string): [number, number, number] | null {
  const m = raw.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

export function isVersionBelow(raw: string, min: [number, number, number]): boolean {
  const parsed = parseSemver(raw);
  if (!parsed) return false;
  for (let i = 0; i < 3; i++) {
    if (parsed[i] < min[i]) return true;
    if (parsed[i] > min[i]) return false;
  }
  return false;
}

const ALLOWED_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB safety cap

export interface DesktopClientOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

interface HttpResult {
  statusCode: number;
  body: string;
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:") return false;
    return ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function parseEndpointConfig(raw: string): PaneEndpointConfig | null {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return null;
    if (obj.v !== 1) return null;
    if (typeof obj.token !== "string" || obj.token.length < 8) return null;
    if (obj.transport === "unix" && typeof obj.path === "string" && obj.path.length > 0) {
      return { v: 1, transport: "unix", path: obj.path, token: obj.token };
    }
    if (obj.transport === "http" && typeof obj.url === "string" && isLoopbackUrl(obj.url)) {
      return { v: 1, transport: "http", url: obj.url, token: obj.token };
    }
    return null;
  } catch {
    return null;
  }
}

export class OrbtileDesktopClient {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homedir: string;
  private cachedEndpoint: PaneEndpointConfig | null = null;
  private cachedWinVersion: { checkedAt: number; version: string | null } | null = null;

  constructor(options: DesktopClientOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.homedir = options.homedir ?? os.homedir();
  }

  isSupportedPlatform(): boolean {
    if (this.env.ORBTILE_PANE_ENDPOINT) return true;
    return this.platform === "darwin" || this.platform === "win32";
  }

  getCandidateEndpointPaths(): string[] {
    const override = this.env.ORBTILE_PANE_ENDPOINT?.trim();
    if (override) return [override];
    if (this.platform === "darwin") {
      const base = path.join(this.homedir, "Library", "Application Support");
      return [
        path.join(base, "Orbtile", "pane-endpoint.json"),
        path.join(base, "Orbtile Enterprise", "pane-endpoint.json"),
        path.join(base, "Orbtile Sandbox", "pane-endpoint.json"),
      ];
    }
    if (this.platform === "win32") {
      const localAppData =
        this.env.LOCALAPPDATA ?? path.join(this.homedir, "AppData", "Local");
      return [
        path.join(localAppData, "Orbtile", "pane-endpoint.json"),
        path.join(localAppData, "Orbtile Enterprise", "pane-endpoint.json"),
      ];
    }
    return [];
  }

  readEndpointConfig(forceReload = false): PaneEndpointConfig | null {
    if (!forceReload && this.cachedEndpoint) return this.cachedEndpoint;
    for (const candidate of this.getCandidateEndpointPaths()) {
      if (!existsSync(candidate)) continue;
      try {
        const parsed = parseEndpointConfig(readFileSync(candidate, "utf8"));
        if (parsed) {
          this.cachedEndpoint = parsed;
          return parsed;
        }
      } catch {
        // Ignore transient read error during atomic file replacement.
      }
    }
    this.cachedEndpoint = null;
    return null;
  }

  isOrbtileInstalled(): boolean {
    if (this.env.ORBTILE_FORCE_INSTALLED === "1") return true;
    if (this.env.ORBTILE_FORCE_INSTALLED === "0") return false;
    if (this.env.ORBTILE_PANE_ENDPOINT && existsSync(this.env.ORBTILE_PANE_ENDPOINT)) {
      return true;
    }

    if (this.platform === "darwin") {
      const macApps = [
        "/Applications/Orbtile.app",
        path.join(this.homedir, "Applications", "Orbtile.app"),
        "/Applications/Orbtile Enterprise.app",
        path.join(this.homedir, "Applications", "Orbtile Enterprise.app"),
      ];
      return macApps.some((p) => existsSync(p));
    }

    if (this.platform === "win32") {
      const localAppData =
        this.env.LOCALAPPDATA ?? path.join(this.homedir, "AppData", "Local");
      const programFiles = this.env.ProgramFiles ?? "C:\\Program Files";
      const winApps = [
        path.join(localAppData, "Programs", "Orbtile", "Orbtile.App.exe"),
        path.join(localAppData, "Programs", "Orbtile Enterprise", "Orbtile.App.exe"),
        path.join(programFiles, "Orbtile", "Orbtile.App.exe"),
        path.join(programFiles, "Orbtile Enterprise", "Orbtile.App.exe"),
      ];
      if (winApps.some((p) => existsSync(p))) return true;
      try {
        execFileSync("reg", ["query", "HKCU\\Software\\Classes\\orbtile"], {
          stdio: "ignore",
          timeout: 1500,
          windowsHide: true,
        });
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  getInstalledVersion(): string | null {
    const forced = this.env.ORBTILE_FORCE_VERSION?.trim();
    if (forced) return forced;

    if (this.platform === "darwin") {
      const macApps = [
        "/Applications/Orbtile.app",
        path.join(this.homedir, "Applications", "Orbtile.app"),
        "/Applications/Orbtile Enterprise.app",
        path.join(this.homedir, "Applications", "Orbtile Enterprise.app"),
      ];
      for (const appDir of macApps) {
        const plistPath = path.join(appDir, "Contents", "Info.plist");
        if (!existsSync(plistPath)) continue;
        try {
          const plist = readFileSync(plistPath, "utf8");
          const m = plist.match(
            /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
          );
          if (m?.[1]) return m[1].trim();
        } catch {
          // Ignore unreadable Info.plist.
        }
      }
      return null;
    }

    if (this.platform === "win32") {
      const now = Date.now();
      if (this.cachedWinVersion && now - this.cachedWinVersion.checkedAt < WIN_VERSION_CACHE_MS) {
        return this.cachedWinVersion.version;
      }
      const localAppData =
        this.env.LOCALAPPDATA ?? path.join(this.homedir, "AppData", "Local");
      const programFiles = this.env.ProgramFiles ?? "C:\\Program Files";
      const winApps = [
        path.join(localAppData, "Programs", "Orbtile", "Orbtile.App.exe"),
        path.join(localAppData, "Programs", "Orbtile Enterprise", "Orbtile.App.exe"),
        path.join(programFiles, "Orbtile", "Orbtile.App.exe"),
        path.join(programFiles, "Orbtile Enterprise", "Orbtile.App.exe"),
      ];
      let detected: string | null = null;
      for (const exePath of winApps) {
        if (!existsSync(exePath)) continue;
        try {
          const escaped = exePath.replace(/'/g, "''");
          const raw = execFileSync(
            "powershell",
            [
              "-NoProfile",
              "-Command",
              `(Get-Item -LiteralPath '${escaped}').VersionInfo.ProductVersion`,
            ],
            { encoding: "utf8", timeout: 2500, windowsHide: true },
          ).trim();
          if (raw) {
            detected = raw;
            break;
          }
        } catch {
          // Ignore version query failure and fall back cleanly.
        }
      }
      this.cachedWinVersion = { checkedAt: now, version: detected };
      return detected;
    }

    return null;
  }

  private offlinePollResult(): PanePollResult {
    if (!this.isSupportedPlatform()) {
      return {
        status: "unsupported_platform",
        message: "Orbtile desktop runs on macOS and Windows.",
      };
    }
    if (!this.isOrbtileInstalled()) {
      return {
        status: "not_installed",
        downloadUrl: DOWNLOAD_URL,
        message: "Install Orbtile for macOS or Windows to use the embedded pad.",
      };
    }
    const minSpec = MIN_PANE_VERSION_BY_PLATFORM[this.platform];
    const shouldCheckVersion =
      Boolean(minSpec) &&
      (Boolean(this.env.ORBTILE_FORCE_VERSION) || !this.env.ORBTILE_PANE_ENDPOINT);
    if (minSpec && shouldCheckVersion) {
      const ver = this.getInstalledVersion();
      if (ver && isVersionBelow(ver, minSpec.tuple)) {
        return {
          status: "update_required",
          downloadUrl: DOWNLOAD_URL,
          message: `Orbtile ${minSpec.label} or later is required for the embedded side pane.`,
        };
      }
    }
    return {
      status: "not_running",
      message: "Orbtile is installed but not running.",
    };
  }

  private requestOnce(
    endpoint: PaneEndpointConfig,
    method: "GET" | "POST",
    reqPath: string,
    bodyJson?: string,
    timeoutMs = 15000,
    signal?: AbortSignal,
  ): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }

      const headers: Record<string, string> = {
        Authorization: `Bearer ${endpoint.token}`,
        Accept: "application/json",
      };
      if (bodyJson !== undefined) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = String(Buffer.byteLength(bodyJson, "utf8"));
      }

      let reqOptions: http.RequestOptions;
      if (endpoint.transport === "unix") {
        reqOptions = {
          socketPath: endpoint.path,
          path: reqPath,
          method,
          headers,
        };
      } else {
        const parsed = new URL(reqPath, endpoint.url);
        reqOptions = {
          hostname: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 80,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers,
        };
      }

      let settled = false;
      const finish = (err: Error | null, res?: HttpResult) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(res!);
      };

      const req = http.request(reqOptions, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy();
            finish(new Error("response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish(null, {
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => finish(err));
      });

      const onAbort = () => {
        req.destroy(new Error("aborted"));
        finish(new Error("aborted"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      req.setTimeout(timeoutMs + 4000, () => {
        req.destroy(new Error("timeout"));
        finish(new Error("timeout"));
      });
      req.on("error", (err) => finish(err));

      if (bodyJson !== undefined) req.write(bodyJson);
      req.end();
    });
  }

  private async requestWithAuthRetry(
    method: "GET" | "POST",
    reqPath: string,
    bodyJson?: string,
    timeoutMs = 15000,
    signal?: AbortSignal,
  ): Promise<HttpResult | null> {
    let endpoint = this.readEndpointConfig(false);
    if (!endpoint) {
      endpoint = this.readEndpointConfig(true);
      if (!endpoint) return null;
    }

    try {
      const res = await this.requestOnce(
        endpoint,
        method,
        reqPath,
        bodyJson,
        timeoutMs,
        signal,
      );
      if (res.statusCode === 401) {
        // Desktop may have restarted and rotated its token; reload once.
        const reloaded = this.readEndpointConfig(true);
        if (!reloaded || reloaded.token === endpoint.token) {
          return res;
        }
        return await this.requestOnce(
          reloaded,
          method,
          reqPath,
          bodyJson,
          timeoutMs,
          signal,
        );
      }
      return res;
    } catch (err) {
      if (signal?.aborted) throw err;
      // Endpoint file may point to a stale socket or previous port; reload once.
      const prev = endpoint;
      const reloaded = this.readEndpointConfig(true);
      if (
        reloaded &&
        (reloaded.transport !== prev.transport ||
          (reloaded.transport === "unix" &&
            prev.transport === "unix" &&
            reloaded.path !== prev.path) ||
          (reloaded.transport === "http" &&
            prev.transport === "http" &&
            reloaded.url !== prev.url) ||
          reloaded.token !== prev.token)
      ) {
        try {
          return await this.requestOnce(
            reloaded,
            method,
            reqPath,
            bodyJson,
            timeoutMs,
            signal,
          );
        } catch {
          this.cachedEndpoint = null;
          return null;
        }
      }
      this.cachedEndpoint = null;
      return null;
    }
  }

  async pollState(options: {
    afterSeq?: number;
    timeoutMs?: number;
    formFactor?: FormFactor;
    visible?: boolean;
    fps?: number;
    signal?: AbortSignal;
  } = {}): Promise<PanePollResult> {
    const afterSeq = Math.max(0, Math.floor(options.afterSeq ?? 0));
    const timeoutMs = Math.min(15000, Math.max(0, Math.floor(options.timeoutMs ?? 10000)));
    const formFactor: FormFactor = options.formFactor ?? "auto";

    const query = new URLSearchParams({
      afterSeq: String(afterSeq),
      timeoutMs: String(timeoutMs),
      formFactor,
    });
    if (typeof options.visible === "boolean") {
      query.set("visible", options.visible ? "1" : "0");
    }
    if (typeof options.fps === "number" && Number.isFinite(options.fps) && options.fps >= 1) {
      query.set("fps", String(Math.min(30, Math.floor(options.fps))));
    }

    const res = await this.requestWithAuthRetry(
      "GET",
      `/v1/pane/state?${query.toString()}`,
      undefined,
      timeoutMs,
      options.signal,
    );

    if (!res) return this.offlinePollResult();
    if (res.statusCode === 204) {
      return { status: "ready", unchanged: true, seq: afterSeq };
    }
    if (res.statusCode === 401) {
      return {
        status: "not_running",
        message: "Orbtile local session token expired. Relaunch or wait a moment.",
      };
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return this.offlinePollResult();
    }

    let payload: PaneStateResponse;
    try {
      payload = JSON.parse(res.body) as PaneStateResponse;
    } catch {
      return this.offlinePollResult();
    }

    const hitboxes = payload.focusHitboxes ?? payload.rects ?? [];
    const result: PanePollResult = {
      status: payload.hostState,
      unchanged: false,
      seq: payload.seq,
      epoch: payload.epoch,
      mode: payload.mode,
      page: payload.page,
      pageCount: payload.pageCount,
      takeoverActive: payload.takeoverActive,
      keypadConnected: payload.keypadConnected,
      keypadReleased: payload.keypadReleased,
      phoneEnabled: payload.phoneEnabled,
      phoneConnected: payload.phoneConnected,
      phoneCount: payload.phoneCount,
      checkSetupStatus: payload.checkSetupStatus,
      layout: payload.layout,
      tiles: payload.hostState === "ready" ? (payload.tiles ?? {}) : {},
      clearedTiles: payload.clearedTiles ?? [],
      focusHitboxes: payload.hostState === "ready" ? hitboxes : [],
    };
    if (payload.hostState !== "ready") {
      result.focusCanvas = null;
    } else if (payload.focusCanvas !== undefined) {
      result.focusCanvas = payload.focusCanvas;
    }
    return result;
  }

  async sendInput(input: PaneInputRequest): Promise<PaneInputResult> {
    const res = await this.requestWithAuthRetry(
      "POST",
      "/v1/pane/input",
      JSON.stringify(input),
      5000,
    );
    if (!res) {
      return { ok: false, status: 503, error: "not_running" };
    }
    if (res.statusCode === 403) {
      const hostState = parseHostState(res.body) ?? "licenseRequired";
      return { ok: false, status: 403, error: hostState, hostState };
    }
    if (res.statusCode === 401) {
      return { ok: false, status: 401, error: "unauthorized" };
    }
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      error: res.statusCode >= 200 && res.statusCode < 300 ? undefined : res.body || "input_failed",
    };
  }

  async setVisibility(visible: boolean, fps?: number): Promise<boolean> {
    const body: Record<string, unknown> = { visible };
    if (typeof fps === "number" && Number.isFinite(fps) && fps >= 1) {
      body.fps = Math.min(30, Math.floor(fps));
    }
    try {
      const res = await this.requestWithAuthRetry(
        "POST",
        "/v1/pane/visibility",
        JSON.stringify(body),
        1500,
      );
      return Boolean(res && res.statusCode >= 200 && res.statusCode < 300);
    } catch {
      return false;
    }
  }

  async unsubscribe(): Promise<void> {
    try {
      await this.requestWithAuthRetry("POST", "/v1/pane/unsubscribe", "{}", 1500);
    } catch {
      // Best-effort cleanup only.
    }
  }

  async triggerAction(action: PaneActionKind): Promise<PaneActionResult> {
    if (!this.isSupportedPlatform()) {
      return {
        ok: false,
        action,
        message: "Orbtile desktop is available on macOS and Windows.",
      };
    }

    const urlByAction: Record<PaneActionKind, string> = {
      launch: "orbtile://on",
      release: "orbtile://off",
      settings: "orbtile://settings",
      settingsKeypad: "orbtile://settings/keypad",
      settingsPhone: "orbtile://settings/phone",
      settingsCheckSetup: "orbtile://settings/check-setup",
      overlay: "orbtile://overlay",
      menu: "orbtile://menu",
    };
    const messageByAction: Record<PaneActionKind, string> = {
      launch: "Launching Orbtile.",
      release: "Released keypad to Logi Options+.",
      settings: "Opening Orbtile settings.",
      settingsKeypad: "Opening Orbtile keypad settings.",
      settingsPhone: "Opening Orbtile phone settings.",
      settingsCheckSetup: "Opening Orbtile Check setup.",
      overlay: "Toggled Orbtile desktop overlay.",
      menu: "Opened Orbtile panel.",
    };
    const url = urlByAction[action];

    try {
      if (this.platform === "darwin") {
        const background = action === "overlay" || action === "launch" || action === "release";
        const args = background ? ["-g", url] : [url];
        const child = spawn("open", args, { detached: true, stdio: "ignore" });
        child.unref();
        return {
          ok: true,
          action,
          message: messageByAction[action],
        };
      }
      if (this.platform === "win32") {
        const child = spawn("cmd.exe", ["/c", "start", "", url], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
        return {
          ok: true,
          action,
          message: messageByAction[action],
        };
      }
    } catch (err) {
      return {
        ok: false,
        action,
        message: `Could not open ${url}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    return {
      ok: false,
      action,
      message: "Unsupported platform.",
    };
  }
}
