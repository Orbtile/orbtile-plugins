import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import {
  DOWNLOAD_URL,
  SETTINGS_URI,
  type HostState,
  type PaneEndpointConfig,
  type StreamDeckInputRequest,
  type StreamDeckInputResult,
  type StreamDeckPollResult,
  type StreamDeckStateRequest,
  type StreamDeckStateResponse,
} from "./protocol.ts";

const VALID_HOST_STATES = new Set<HostState>([
  "ready",
  "starting",
  "accountRequired",
  "licenseRequired",
  "betaExpired",
  "renderStopped",
]);

function hostStateMessage(hostState: HostState): string {
  switch (hostState) {
    case "starting":
      return "Orbtile is starting...";
    case "accountRequired":
      return "Sign in to Orbtile on your desktop to enable Stream Deck.";
    case "renderStopped":
      return "Orbtile rendering is paused; check Orbtile settings to resume.";
    case "licenseRequired":
    case "betaExpired":
      return "Activate or unlock Orbtile on your desktop to enable Stream Deck.";
    case "ready":
      return "";
  }
}

const ALLOWED_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const WIN_VERSION_CACHE_MS = 15_000;

const MIN_STREAMDECK_VERSION_BY_PLATFORM: Partial<
  Record<NodeJS.Platform, { tuple: [number, number, number]; label: string }>
> = {
  darwin: { tuple: [1, 3, 0], label: "1.3.0" },
  win32: { tuple: [1, 4, 3], label: "1.4.3" },
};

function joinPlatformPath(platform: NodeJS.Platform, base: string, ...segments: string[]): string {
  if (platform === "win32") {
    const winImpl = /^[A-Za-z]:[\\/]|^\\\\/.test(base) ? path.win32 : path;
    return winImpl.join(base, ...segments);
  }
  return path.join(base, ...segments);
}

export interface StreamDeckClientOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

interface HttpResult {
  statusCode: number;
  body: string;
}

function parseHostState(raw: string): HostState | undefined {
  try {
    const obj = JSON.parse(raw) as { hostState?: unknown };
    if (typeof obj?.hostState === "string" && VALID_HOST_STATES.has(obj.hostState as HostState)) {
      return obj.hostState as HostState;
    }
  } catch {
    // Ignore non-JSON body.
  }
  return undefined;
}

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
    if (
      (obj.transport === "unix" || obj.transport === undefined) &&
      typeof obj.path === "string" &&
      obj.path.length > 0
    ) {
      return { v: 1, transport: "unix", path: obj.path, token: obj.token };
    }
    if (
      (obj.transport === "http" || obj.transport === undefined) &&
      typeof obj.url === "string" &&
      isLoopbackUrl(obj.url)
    ) {
      return { v: 1, transport: "http", url: obj.url, token: obj.token };
    }
    return null;
  } catch {
    return null;
  }
}

export class OrbtileStreamDeckClient {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homedir: string;
  private cachedEndpoint: PaneEndpointConfig | null = null;
  private cachedWinVersion: { checkedAt: number; version: string | null } | null = null;

  constructor(options: StreamDeckClientOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.homedir = options.homedir ?? os.homedir();
  }

  hasStrictEndpointOverride(): boolean {
    return Boolean(this.env.ORBTILE_PANE_ENDPOINT_FILE?.trim() || this.env.ORBTILE_PANE_ENDPOINT?.trim());
  }

  isSupportedPlatform(): boolean {
    if (this.hasStrictEndpointOverride()) return true;
    return this.platform === "darwin" || this.platform === "win32";
  }

  private getWinCandidateExes(): string[] {
    const localAppData =
      this.env.LOCALAPPDATA ?? joinPlatformPath(this.platform, this.homedir, "AppData", "Local");
    const programFiles = this.env.ProgramFiles ?? "C:\\Program Files";
    return [
      joinPlatformPath(this.platform, localAppData, "Programs", "Orbtile", "Orbtile.App.exe"),
      joinPlatformPath(this.platform, localAppData, "Programs", "Orbtile Enterprise", "Orbtile.App.exe"),
      joinPlatformPath(this.platform, programFiles, "Orbtile", "Orbtile.App.exe"),
      joinPlatformPath(this.platform, programFiles, "Orbtile Enterprise", "Orbtile.App.exe"),
    ];
  }

  getCandidateEndpointPaths(): string[] {
    const fileOverride = this.env.ORBTILE_PANE_ENDPOINT_FILE?.trim();
    if (fileOverride) return [fileOverride];

    const legacyOverride = this.env.ORBTILE_PANE_ENDPOINT?.trim();
    if (legacyOverride) return [legacyOverride];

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
        this.env.LOCALAPPDATA ?? joinPlatformPath(this.platform, this.homedir, "AppData", "Local");
      return [
        joinPlatformPath(this.platform, localAppData, "Orbtile", "pane-endpoint.json"),
        joinPlatformPath(this.platform, localAppData, "Orbtile Enterprise", "pane-endpoint.json"),
        joinPlatformPath(this.platform, localAppData, "Orbtile Sandbox", "pane-endpoint.json"),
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
        // Ignore transient read race during atomic rename.
      }
    }
    this.cachedEndpoint = null;
    return null;
  }

  isOrbtileInstalled(): boolean {
    if (this.env.ORBTILE_FORCE_INSTALLED === "1") return true;
    if (this.env.ORBTILE_FORCE_INSTALLED === "0") return false;
    const override = this.env.ORBTILE_PANE_ENDPOINT_FILE?.trim() || this.env.ORBTILE_PANE_ENDPOINT?.trim();
    if (override) {
      return existsSync(override);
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
      if (this.getWinCandidateExes().some((p) => existsSync(p))) return true;
      for (const regKey of ["HKCU\\Software\\Classes\\orbtile", "HKLM\\Software\\Classes\\orbtile"]) {
        try {
          execFileSync("reg", ["query", regKey], {
            stdio: "ignore",
            timeout: 1500,
            windowsHide: true,
          });
          return true;
        } catch {
          // Try next registry location.
        }
      }
      try {
        const msixOut = execFileSync(
          "reg",
          [
            "query",
            "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages",
          ],
          { encoding: "utf8", timeout: 1500, windowsHide: true },
        );
        if (/Orbtile\.Orbtile_/i.test(msixOut)) return true;
      } catch {
        // Not installed via Microsoft Store.
      }
      return false;
    }

    return false;
  }

  getInstalledVersion(): string | null {
    const forced = this.env.ORBTILE_FORCE_VERSION?.trim();
    if (forced) return forced;
    if (this.hasStrictEndpointOverride()) return null;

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
          // Ignore unreadable plist.
        }
      }
      return null;
    }

    if (this.platform === "win32") {
      const now = Date.now();
      if (this.cachedWinVersion && now - this.cachedWinVersion.checkedAt < WIN_VERSION_CACHE_MS) {
        return this.cachedWinVersion.version;
      }
      let detected: string | null = null;
      for (const exePath of this.getWinCandidateExes()) {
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
          // Ignore version query failure.
        }
      }
      this.cachedWinVersion = { checkedAt: now, version: detected };
      return detected;
    }

    return null;
  }

  private offlinePollResult(): StreamDeckPollResult {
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
        message: "Install Orbtile for macOS or Windows to use the Stream Deck plugin.",
      };
    }
    const minSpec = MIN_STREAMDECK_VERSION_BY_PLATFORM[this.platform];
    if (minSpec && !this.hasStrictEndpointOverride()) {
      const ver = this.getInstalledVersion();
      if (ver && isVersionBelow(ver, minSpec.tuple)) {
        return {
          status: "update_required",
          downloadUrl: DOWNLOAD_URL,
          message: `Orbtile ${minSpec.label} or later is required for the Stream Deck plugin.`,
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
        return await this.requestOnce(
          reloaded,
          method,
          reqPath,
          bodyJson,
          timeoutMs,
          signal,
        );
      }
      throw err;
    }
  }

  async pollState(
    request: StreamDeckStateRequest,
    signal?: AbortSignal,
  ): Promise<StreamDeckPollResult> {
    let res: HttpResult | null;
    try {
      res = await this.requestWithAuthRetry(
        "POST",
        "/v1/streamdeck/state",
        JSON.stringify(request),
        request.timeoutMs,
        signal,
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      this.cachedEndpoint = null;
      return this.offlinePollResult();
    }

    if (!res) {
      return this.offlinePollResult();
    }

    if (res.statusCode === 404) {
      return {
        status: "update_required",
        downloadUrl: DOWNLOAD_URL,
        message: "Update Orbtile desktop app to support the Stream Deck plugin endpoint.",
      };
    }

    if (res.statusCode === 401 || res.statusCode === 403) {
      const hostState = parseHostState(res.body);
      if (hostState && hostState !== "ready") {
        return {
          status: hostState,
          message: hostStateMessage(hostState),
        };
      }
      return {
        status: "not_running",
        message: "Orbtile local endpoint rejected credentials; waiting for refresh.",
      };
    }

    if (res.statusCode === 304) {
      return { status: "ready", unchanged: true };
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      return this.offlinePollResult();
    }

    let parsed: StreamDeckStateResponse;
    try {
      parsed = JSON.parse(res.body) as StreamDeckStateResponse;
    } catch {
      return this.offlinePollResult();
    }

    // Require explicit hostState === "ready"; missing or unrecognized values fail closed.
    const hostState: HostState =
      typeof parsed.hostState === "string" && VALID_HOST_STATES.has(parsed.hostState)
        ? parsed.hostState
        : "renderStopped";
    if (hostState !== "ready") {
      return {
        status: hostState,
        seq: parsed.seq,
        epoch: parsed.epoch,
        message: hostStateMessage(hostState),
      };
    }

    if (parsed.unchanged) {
      return {
        status: "ready",
        unchanged: true,
        seq: parsed.seq,
        epoch: parsed.epoch,
      };
    }

    return {
      status: "ready",
      unchanged: false,
      seq: parsed.seq,
      epoch: parsed.epoch,
      devices: parsed.devices ?? {},
    };
  }

  async sendInput(request: StreamDeckInputRequest): Promise<StreamDeckInputResult> {
    let res: HttpResult | null;
    try {
      res = await this.requestWithAuthRetry(
        "POST",
        "/v1/streamdeck/input",
        JSON.stringify(request),
        5000,
      );
    } catch {
      this.cachedEndpoint = null;
      return { ok: false, status: 503, error: "not_running" };
    }
    if (!res) {
      return { ok: false, status: 503, error: "not_running" };
    }
    try {
      const obj = JSON.parse(res.body) as Record<string, unknown>;
      return {
        ok: res.statusCode >= 200 && res.statusCode < 300 && obj.ok !== false,
        status: res.statusCode,
        error: typeof obj.error === "string" ? obj.error : undefined,
        currentEpoch:
          typeof obj.currentEpoch === "number" ? obj.currentEpoch : undefined,
        hostState: VALID_HOST_STATES.has(obj.hostState as HostState)
          ? (obj.hostState as HostState)
          : undefined,
      };
    } catch {
      return {
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
      };
    }
  }

  launchOrbtile(target: "keypad" | "settings" = "keypad"): { ok: boolean; uri?: string; message: string } {
    if (this.hasStrictEndpointOverride() && this.env.ORBTILE_ALLOW_APP_LAUNCH !== "1") {
      return {
        ok: false,
        message: "App launch suppressed while ORBTILE_PANE_ENDPOINT_FILE override is active.",
      };
    }
    if (!this.isOrbtileInstalled()) {
      return { ok: false, message: "Orbtile desktop app is not installed." };
    }

    const uri = target === "settings" ? SETTINGS_URI : SETTINGS_URI;
    try {
      if (this.platform === "darwin") {
        const macCandidates = [
          "/Applications/Orbtile.app",
          path.join(this.homedir, "Applications", "Orbtile.app"),
          "/Applications/Orbtile Enterprise.app",
          path.join(this.homedir, "Applications", "Orbtile Enterprise.app"),
        ];
        const appPath = macCandidates.find((p) => existsSync(p));
        const args = appPath ? ["-g", "-a", appPath, uri] : ["-g", uri];
        const child = spawn("open", args, {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
        return { ok: true, uri, message: `Requested launch (${uri}).` };
      }

      if (this.platform === "win32") {
        const exePath = this.getWinCandidateExes().find((p) => existsSync(p));
        if (exePath) {
          const child = spawn(exePath, [uri], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          child.unref();
          return { ok: true, uri, message: `Requested launch (${exePath} ${uri}).` };
        }
        const child = spawn("cmd", ["/c", "start", "", uri], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
        return { ok: true, uri, message: `Requested launch (${uri}).` };
      }
      return { ok: false, message: "Unsupported platform." };
    } catch (err) {
      return { ok: false, message: String(err) };
    }
  }
}
