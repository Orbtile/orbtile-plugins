import { createHash } from "node:crypto";
import {
  ACTION_UUID_HUB,
  ACTION_UUID_OPEN_PAD,
  ACTION_UUID_SESSION,
  DOWNLOAD_URL,
  getDeviceRenderSpec,
  PROFILE_BY_DEVICE_TYPE,
  SETTINGS_URI,
  type PluginConnectionStatus,
  type SessionActionSettings,
  type SlotCoord,
  type SlotKind,
  type StreamDeckDeviceDescriptor,
  type StreamDeckDeviceStatePayload,
  type StreamDeckPollResult,
  type StreamDeckTilePayload,
  type VisibleSlotDescriptor,
} from "./protocol.ts";
import type { OrbtileStreamDeckClient } from "./ipc-client.ts";
import { renderEmptySlotSvg, renderOpenPadSvg, renderStatusKeySvg } from "./svg-tiles.ts";

export interface ActionContextRegistration {
  contextId: string;
  actionUuid: string;
  deviceId: string;
  deviceType: number;
  cols: number;
  rows: number;
  coord?: SlotCoord;
  isInMultiAction: boolean;
  settings: SessionActionSettings;
}

export interface DeviceRegistration {
  deviceId: string;
  deviceType: number;
  cols: number;
  rows: number;
}

export interface HostAdapter {
  setImage(contextId: string, dataUrl: string): Promise<void> | void;
  openUrl(url: string): Promise<void> | void;
  switchToProfile(deviceId: string, profileName: string): Promise<void> | void;
  sendToPropertyInspector(payload: Record<string, unknown>): Promise<void> | void;
  log(level: "debug" | "info" | "warn" | "error", msg: string): void;
}

export interface CoordinatorOptions {
  client: Pick<OrbtileStreamDeckClient, "pollState" | "sendInput" | "launchOrbtile">;
  host: HostAdapter;
  pluginVersion: string;
  pollTimeoutMs?: number;
  nowMs?: () => number;
}

interface ComputedSlotPlan {
  deviceId: string;
  mode: "profile" | "mixed";
  slotByContextId: Map<string, { slot: number; kind: SlotKind }>;
  contextIdBySlot: Map<number, string>;
  descriptor: StreamDeckDeviceDescriptor;
}

interface HeldKeyState {
  pressId: number;
  deviceId: string;
  slot: number;
  kind: SlotKind;
  epoch: number;
}

interface InFlightKeyDown {
  id: number;
  contextId: string;
  deviceId: string;
  cancelled: boolean;
}

const MIN_FRAME_INTERVAL_MS = 100; // <= 10 fps Elgato WebSocket guideline
const OFFLINE_BACKOFF_MS = 2500;

function digestImage(dataUrl: string, serverHash?: string): string {
  if (serverHash && serverHash.length > 0) return serverHash;
  return createHash("sha1").update(dataUrl).digest("hex");
}

function tileToDataUrl(tile: StreamDeckTilePayload): string | null {
  if (typeof tile.dataUrl === "string" && tile.dataUrl.startsWith("data:")) {
    return tile.dataUrl;
  }
  if (typeof tile.b64 === "string" && tile.b64.length > 0) {
    const mime = tile.mime && tile.mime.length > 0 ? tile.mime : "image/jpeg";
    return `data:${mime};base64,${tile.b64}`;
  }
  return null;
}

export class StreamDeckCoordinator {
  private readonly client: CoordinatorOptions["client"];
  private readonly host: HostAdapter;
  private readonly pluginVersion: string;
  private readonly pollTimeoutMs: number;
  private readonly nowMs: () => number;

  private readonly devices = new Map<string, DeviceRegistration>();
  private readonly visibleContexts = new Map<string, ActionContextRegistration>();
  private readonly activeHolds = new Map<string, HeldKeyState>();
  private readonly inFlightKeyDowns = new Map<number, InFlightKeyDown>();
  private nextPressId = 1;
  private readonly lastRenderedHash = new Map<string, string>();
  private readonly lastImageSentAtMs = new Map<string, number>();
  private readonly deferredImageTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingImages = new Map<string, { dataUrl: string; hash: string }>();

  private currentStatus: PluginConnectionStatus = "starting";
  private lastSeq = 0;
  private globalEpoch = 1;
  private readonly deviceEpochs = new Map<string, number>();
  private started = false;
  private loopAbort: AbortController | null = null;
  private offlineTimer: ReturnType<typeof setTimeout> | null = null;
  private loopGeneration = 0;
  private pollInFlight = false;

  constructor(options: CoordinatorOptions) {
    this.client = options.client;
    this.host = options.host;
    this.pluginVersion = options.pluginVersion;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 15_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  getStatus(): PluginConnectionStatus {
    return this.currentStatus;
  }

  getActiveHoldCount(): number {
    return this.activeHolds.size;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.restartPolling("start");
  }

  private cancelInFlightKeyDowns(predicate: (entry: InFlightKeyDown) => boolean): void {
    for (const entry of this.inFlightKeyDowns.values()) {
      if (predicate(entry)) {
        entry.cancelled = true;
      }
    }
  }

  async shutdown(): Promise<void> {
    this.started = false;
    this.loopGeneration++;
    this.abortCurrentPoll();
    for (const timer of this.deferredImageTimers.values()) {
      clearTimeout(timer);
    }
    this.deferredImageTimers.clear();
    this.pendingImages.clear();
    this.cancelInFlightKeyDowns(() => true);

    const holds = Array.from(this.activeHolds.entries());
    this.activeHolds.clear();
    await Promise.all(
      holds.map(([, held]) =>
        this.client
          .sendInput({
            v: 1,
            deviceId: held.deviceId,
            epoch: held.epoch,
            slot: held.slot,
            kind: held.kind,
            event: "keyUp",
          })
          .catch(() => undefined),
      ),
    );
  }

  onDeviceDidConnect(device: DeviceRegistration): void {
    this.devices.set(device.deviceId, device);
    this.restartPolling("device_connect");
  }

  async onDeviceDidDisconnect(deviceId: string): Promise<void> {
    this.devices.delete(deviceId);
    this.cancelInFlightKeyDowns((entry) => entry.deviceId === deviceId);
    const orphaned: Array<[string, HeldKeyState]> = [];
    for (const [ctxId, held] of this.activeHolds.entries()) {
      if (held.deviceId === deviceId) {
        orphaned.push([ctxId, held]);
      }
    }
    for (const [ctxId, held] of orphaned) {
      this.activeHolds.delete(ctxId);
      await this.client
        .sendInput({
          v: 1,
          deviceId: held.deviceId,
          epoch: held.epoch,
          slot: held.slot,
          kind: held.kind,
          event: "keyUp",
        })
        .catch(() => undefined);
    }
    this.restartPolling("device_disconnect");
  }

  onWillAppear(reg: ActionContextRegistration): void {
    if (!this.devices.has(reg.deviceId)) {
      this.devices.set(reg.deviceId, {
        deviceId: reg.deviceId,
        deviceType: reg.deviceType,
        cols: Math.max(1, reg.cols),
        rows: Math.max(1, reg.rows),
      });
    }
    this.visibleContexts.set(reg.contextId, reg);
    this.lastRenderedHash.delete(reg.contextId);

    if (reg.actionUuid === ACTION_UUID_OPEN_PAD) {
      this.pushImage(reg.contextId, renderOpenPadSvg(), true);
      return;
    }

    if (this.currentStatus !== "ready") {
      this.renderOfflineState();
    }
    if (!this.started) {
      this.start();
    } else {
      this.restartPolling("appear");
    }
  }

  async onWillDisappear(contextId: string): Promise<void> {
    this.visibleContexts.delete(contextId);
    this.lastRenderedHash.delete(contextId);
    this.clearDeferredImage(contextId);
    this.cancelInFlightKeyDowns((entry) => entry.contextId === contextId);

    const held = this.activeHolds.get(contextId);
    if (held) {
      this.activeHolds.delete(contextId);
      await this.client
        .sendInput({
          v: 1,
          deviceId: held.deviceId,
          epoch: held.epoch,
          slot: held.slot,
          kind: held.kind,
          event: "keyUp",
        })
        .catch(() => undefined);
    }

    if (this.started) {
      this.restartPolling("disappear");
    }
  }

  onDidReceiveSettings(contextId: string, settings: SessionActionSettings): void {
    const existing = this.visibleContexts.get(contextId);
    if (!existing) return;
    existing.settings = settings;
    this.lastRenderedHash.delete(contextId);
    if (this.started) {
      this.restartPolling("settings");
    }
  }

  async onKeyDown(contextId: string): Promise<void> {
    const ctx = this.visibleContexts.get(contextId);
    if (!ctx) return;

    if (ctx.actionUuid === ACTION_UUID_OPEN_PAD) {
      const profile = PROFILE_BY_DEVICE_TYPE[ctx.deviceType];
      if (!profile) {
        this.host.log("warn", `No bundled profile for DeviceType ${ctx.deviceType}`);
        return;
      }
      if (this.currentStatus === "not_running") {
        this.client.launchOrbtile("keypad");
      }
      await this.host.switchToProfile(ctx.deviceId, profile);
      return;
    }

    if (this.currentStatus !== "ready") {
      if (this.currentStatus === "not_installed" || this.currentStatus === "update_required") {
        await this.host.openUrl(DOWNLOAD_URL);
      } else if (this.currentStatus === "not_running") {
        this.client.launchOrbtile("keypad");
        this.lastSeq = 0;
        this.restartPolling("launch_retry");
      } else if (
        this.currentStatus === "accountRequired" ||
        this.currentStatus === "licenseRequired" ||
        this.currentStatus === "betaExpired" ||
        this.currentStatus === "renderStopped"
      ) {
        this.client.launchOrbtile("settings");
        await this.host.openUrl(SETTINGS_URI);
      }
      return;
    }

    const plan = this.computeSlotPlans().get(ctx.deviceId);
    const resolved = plan?.slotByContextId.get(contextId);
    if (!resolved) return;

    const epoch = this.deviceEpochs.get(ctx.deviceId) ?? this.globalEpoch;
    // Supersede any earlier still-in-flight press for this contextId so resolving out of order never desyncs activeHolds.
    this.cancelInFlightKeyDowns((entry) => entry.contextId === contextId);

    const pressId = this.nextPressId++;
    const pressEntry: InFlightKeyDown = {
      id: pressId,
      contextId,
      deviceId: ctx.deviceId,
      cancelled: false,
    };
    this.inFlightKeyDowns.set(pressId, pressEntry);

    let res;
    try {
      res = await this.client.sendInput({
        v: 1,
        deviceId: ctx.deviceId,
        epoch,
        slot: resolved.slot,
        kind: resolved.kind,
        event: "keyDown",
      });
    } finally {
      this.inFlightKeyDowns.delete(pressId);
    }

    if (!res.ok) {
      if (!pressEntry.cancelled) {
        const currentHeld = this.activeHolds.get(contextId);
        if (!currentHeld || currentHeld.pressId < pressId) {
          this.activeHolds.delete(contextId);
        }
      }
      if (res.status === 409) {
        // Never retry keyDown across an epoch boundary (prevents landing an old tap on a new Focus/Approval frame).
        if (typeof res.currentEpoch === "number") {
          this.deviceEpochs.set(ctx.deviceId, res.currentEpoch);
        }
        if (!pressEntry.cancelled) {
          this.lastSeq = 0;
          this.restartPolling("stale_epoch_keydown");
        }
        return;
      }
      if (!pressEntry.cancelled && res.hostState && res.hostState !== "ready") {
        this.currentStatus = res.hostState;
        this.renderOfflineState();
      }
      return;
    }

    if (pressEntry.cancelled) {
      // Cancelled while in flight (keyUp / disappear / disconnect / rapid second press): emit cancel so host clears any arm.
      await this.client
        .sendInput({
          v: 1,
          deviceId: ctx.deviceId,
          epoch,
          slot: resolved.slot,
          kind: resolved.kind,
          event: "cancel",
        })
        .catch(() => undefined);
      return;
    }

    this.activeHolds.set(contextId, {
      pressId,
      deviceId: ctx.deviceId,
      slot: resolved.slot,
      kind: resolved.kind,
      epoch,
    });
  }

  async onKeyUp(contextId: string): Promise<void> {
    this.cancelInFlightKeyDowns((entry) => entry.contextId === contextId);
    const held = this.activeHolds.get(contextId);
    if (!held) return;
    this.activeHolds.delete(contextId);
    await this.client
      .sendInput({
        v: 1,
        deviceId: held.deviceId,
        epoch: held.epoch,
        slot: held.slot,
        kind: held.kind,
        event: "keyUp",
      })
      .catch(() => undefined);
  }

  async onSendToPlugin(payload: unknown): Promise<void> {
    if (!payload || typeof payload !== "object") return;
    const cmd = (payload as { command?: unknown }).command;
    if (cmd === "getStatus") {
      await this.host.sendToPropertyInspector({
        event: "statusUpdate",
        status: this.currentStatus,
      });
    } else if (cmd === "launch") {
      const res = this.client.launchOrbtile("keypad");
      this.lastSeq = 0;
      if (this.started) this.restartPolling("pi_launch");
      await this.host.sendToPropertyInspector({ event: "actionResult", ...res });
    } else if (cmd === "settings") {
      this.client.launchOrbtile("settings");
      await this.host.openUrl(SETTINGS_URI);
    } else if (cmd === "download") {
      await this.host.openUrl(DOWNLOAD_URL);
    }
  }

  computeSlotPlans(): Map<string, ComputedSlotPlan> {
    const byDevice = new Map<string, ActionContextRegistration[]>();
    for (const ctx of this.visibleContexts.values()) {
      if (ctx.actionUuid !== ACTION_UUID_SESSION && ctx.actionUuid !== ACTION_UUID_HUB) {
        continue;
      }
      const list = byDevice.get(ctx.deviceId) ?? [];
      list.push(ctx);
      byDevice.set(ctx.deviceId, list);
    }

    const plans = new Map<string, ComputedSlotPlan>();
    for (const [deviceId, list] of byDevice.entries()) {
      const dev = this.devices.get(deviceId) ?? {
        deviceId,
        deviceType: list[0].deviceType,
        cols: Math.max(1, list[0].cols),
        rows: Math.max(1, list[0].rows),
      };
      const spec = getDeviceRenderSpec(dev.deviceType, dev.cols, dev.rows);
      const totalKeys = Math.max(1, spec.cols * spec.rows);
      const hubSlot = totalKeys - 1;

      const sorted = [...list].sort((a, b) => {
        const ra = a.coord?.row ?? 99;
        const rb = b.coord?.row ?? 99;
        if (ra !== rb) return ra - rb;
        const ca = a.coord?.col ?? 99;
        const cb = b.coord?.col ?? 99;
        if (ca !== cb) return ca - cb;
        return a.contextId.localeCompare(b.contextId);
      });

      const slotByContextId = new Map<string, { slot: number; kind: SlotKind }>();
      const contextIdBySlot = new Map<number, string>();
      const usedSlots = new Set<number>();

      // Pass 1: Hub keys map to bottom-right hubSlot unless multiple hubs exist
      for (const ctx of sorted) {
        if (ctx.actionUuid !== ACTION_UUID_HUB) continue;
        let target = hubSlot;
        while (usedSlots.has(target) && target > 0) target--;
        usedSlots.add(target);
        slotByContextId.set(ctx.contextId, { slot: target, kind: "hub" });
        contextIdBySlot.set(target, ctx.contextId);
      }

      // Pass 2: Pinned session slots (1-based in settings -> 0-based on wire)
      for (const ctx of sorted) {
        if (ctx.actionUuid !== ACTION_UUID_SESSION) continue;
        if (
          ctx.settings.assignmentMode === "pinned" &&
          typeof ctx.settings.pinnedSlot === "number" &&
          Number.isFinite(ctx.settings.pinnedSlot)
        ) {
          const idx = Math.max(0, Math.min(totalKeys - 1, Math.trunc(ctx.settings.pinnedSlot) - 1));
          if (!usedSlots.has(idx)) {
            usedSlots.add(idx);
            slotByContextId.set(ctx.contextId, { slot: idx, kind: "session" });
            contextIdBySlot.set(idx, ctx.contextId);
          }
        }
      }

      // Pass 3: Auto session slots sequentially from 0..(totalKeys - 1)
      let nextAuto = 0;
      for (const ctx of sorted) {
        if (ctx.actionUuid !== ACTION_UUID_SESSION) continue;
        if (slotByContextId.has(ctx.contextId)) continue;
        while (usedSlots.has(nextAuto) && nextAuto < totalKeys) nextAuto++;
        const assigned = nextAuto < totalKeys ? nextAuto : nextAuto++;
        usedSlots.add(assigned);
        slotByContextId.set(ctx.contextId, { slot: assigned, kind: "session" });
        contextIdBySlot.set(assigned, ctx.contextId);
      }

      const hasHub = sorted.some((c) => c.actionUuid === ACTION_UUID_HUB);
      const isFullGrid = sorted.length >= Math.max(1, totalKeys - 1);
      const mode: "profile" | "mixed" = isFullGrid && (hasHub || totalKeys <= 8) ? "profile" : "mixed";

      const visibleSlots: VisibleSlotDescriptor[] = sorted.map((ctx) => {
        const mapped = slotByContextId.get(ctx.contextId)!;
        return {
          slot: mapped.slot,
          kind: mapped.kind,
          coord: ctx.coord ?? { col: mapped.slot % spec.cols, row: Math.floor(mapped.slot / spec.cols) },
        };
      });

      plans.set(deviceId, {
        deviceId,
        mode,
        slotByContextId,
        contextIdBySlot,
        descriptor: {
          deviceId,
          deviceType: dev.deviceType,
          mode,
          cols: spec.cols,
          rows: spec.rows,
          keySize: spec.keySize,
          maxFps: spec.maxFps,
          visibleSlots,
        },
      });
    }
    return plans;
  }

  private abortCurrentPoll(): void {
    if (this.loopAbort) {
      this.loopAbort.abort();
      this.loopAbort = null;
    }
    if (this.offlineTimer) {
      clearTimeout(this.offlineTimer);
      this.offlineTimer = null;
    }
  }

  private restartPolling(reason: string): void {
    if (!this.started) return;
    this.loopGeneration++;
    const gen = this.loopGeneration;
    this.abortCurrentPoll();

    const plans = this.computeSlotPlans();
    if (plans.size === 0) {
      return;
    }
    this.lastSeq = 0; // force fresh full-slot paint on topology change
    this.host.log("debug", `Restarting poll loop (${reason}, ${plans.size} devices)`);
    void this.runLoop(gen);
  }

  private async runLoop(gen: number): Promise<void> {
    while (this.started && gen === this.loopGeneration) {
      const plans = this.computeSlotPlans();
      if (plans.size === 0) return;

      const controller = new AbortController();
      this.loopAbort = controller;
      this.pollInFlight = true;

      let result: StreamDeckPollResult;
      try {
        result = await this.client.pollState(
          {
            v: 1,
            pluginVersion: this.pluginVersion,
            afterSeq: this.lastSeq,
            timeoutMs: this.pollTimeoutMs,
            devices: Array.from(plans.values()).map((p) => p.descriptor),
          },
          controller.signal,
        );
      } catch (err) {
        this.pollInFlight = false;
        if (controller.signal.aborted || gen !== this.loopGeneration || !this.started) {
          return;
        }
        this.host.log("warn", `Poll error: ${String(err)}`);
        await this.sleep(OFFLINE_BACKOFF_MS, gen);
        continue;
      } finally {
        this.pollInFlight = false;
      }

      if (gen !== this.loopGeneration || !this.started) return;

      const prevStatus = this.currentStatus;
      this.currentStatus = result.status;
      if (prevStatus !== result.status) {
        void this.host.sendToPropertyInspector({
          event: "statusUpdate",
          status: result.status,
          message: result.message,
        });
      }

      if (result.status !== "ready") {
        this.lastSeq = 0;
        this.renderOfflineState();
        await this.sleep(OFFLINE_BACKOFF_MS, gen);
        continue;
      }

      if (typeof result.seq === "number") {
        this.lastSeq = result.seq;
      }
      if (typeof result.epoch === "number") {
        this.globalEpoch = result.epoch;
      }

      if (!result.unchanged && result.devices) {
        const immediate = prevStatus !== "ready" || this.activeHolds.size > 0;
        this.applyDeviceStates(plans, result.devices, immediate);
      }

      // Yield to macrotask queue so fast responses never starve timers or input events.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private applyDeviceStates(
    plans: Map<string, ComputedSlotPlan>,
    devicesPayload: Record<string, StreamDeckDeviceStatePayload>,
    immediate: boolean,
  ): void {
    for (const [deviceId, devState] of Object.entries(devicesPayload)) {
      if (typeof devState.epoch === "number") {
        this.deviceEpochs.set(deviceId, devState.epoch);
      }
      const plan = plans.get(deviceId);
      if (!plan) continue;

      if (Array.isArray(devState.clearedSlots)) {
        for (const slot of devState.clearedSlots) {
          const ctxId = plan.contextIdBySlot.get(slot);
          if (ctxId) {
            this.pushImage(ctxId, renderEmptySlotSvg(), immediate);
          }
        }
      }

      if (devState.tiles) {
        for (const [slotStr, tile] of Object.entries(devState.tiles)) {
          const slot = Number(slotStr);
          const ctxId = plan.contextIdBySlot.get(slot);
          if (!ctxId) continue;
          const dataUrl = tileToDataUrl(tile);
          if (!dataUrl) continue;
          this.pushImage(ctxId, dataUrl, immediate, tile.hash);
        }
      }
    }
  }

  private renderOfflineState(): void {
    const plans = this.computeSlotPlans();
    for (const plan of plans.values()) {
      const firstContext =
        plan.descriptor.visibleSlots.length > 0
          ? plan.contextIdBySlot.get(plan.descriptor.visibleSlots[0].slot)
          : undefined;
      for (const [ctxId] of plan.slotByContextId.entries()) {
        const isPrimary = ctxId === firstContext;
        this.pushImage(ctxId, renderStatusKeySvg(this.currentStatus, isPrimary), true);
      }
    }
  }

  private clearDeferredImage(contextId: string): void {
    const timer = this.deferredImageTimers.get(contextId);
    if (timer) {
      clearTimeout(timer);
      this.deferredImageTimers.delete(contextId);
    }
    this.pendingImages.delete(contextId);
  }

  private pushImage(
    contextId: string,
    dataUrl: string,
    immediate: boolean,
    serverHash?: string,
  ): void {
    const hash = digestImage(dataUrl, serverHash);
    if (this.lastRenderedHash.get(contextId) === hash) {
      return;
    }

    const now = this.nowMs();
    const lastSent = this.lastImageSentAtMs.get(contextId) ?? 0;
    const elapsed = now - lastSent;

    if (immediate || elapsed >= MIN_FRAME_INTERVAL_MS) {
      this.clearDeferredImage(contextId);
      this.lastRenderedHash.set(contextId, hash);
      this.lastImageSentAtMs.set(contextId, now);
      void this.host.setImage(contextId, dataUrl);
      return;
    }

    // Coalesce intermediate frames so WebSocket updates stay <= 10 fps per key.
    this.pendingImages.set(contextId, { dataUrl, hash });
    if (!this.deferredImageTimers.has(contextId)) {
      const waitMs = Math.max(1, MIN_FRAME_INTERVAL_MS - elapsed);
      const timer = setTimeout(() => {
        this.deferredImageTimers.delete(contextId);
        const pending = this.pendingImages.get(contextId);
        this.pendingImages.delete(contextId);
        if (!pending || !this.visibleContexts.has(contextId)) return;
        if (this.lastRenderedHash.get(contextId) === pending.hash) return;
        this.lastRenderedHash.set(contextId, pending.hash);
        this.lastImageSentAtMs.set(contextId, this.nowMs());
        void this.host.setImage(contextId, pending.dataUrl);
      }, waitMs);
      this.deferredImageTimers.set(contextId, timer);
    }
  }

  private sleep(ms: number, gen: number): Promise<void> {
    return new Promise((resolve) => {
      if (!this.started || gen !== this.loopGeneration) {
        resolve();
        return;
      }
      this.offlineTimer = setTimeout(() => {
        this.offlineTimer = null;
        resolve();
      }, ms);
    });
  }
}
