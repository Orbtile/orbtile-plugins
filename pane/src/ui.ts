import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import {
  DOWNLOAD_URL,
  type CheckSetupStatus,
  type FocusHitbox,
  type PaneActionKind,
  type PaneInputRequest,
  type PaneMode,
  type PanePollResult,
  type PaneSettingsTarget,
  type PaneStatus,
  type ResolvedFormFactor,
  type TilePayload,
} from "./protocol.ts";

const LONG_PRESS_MS = 450;

type KeypadVisualState = "on" | "released" | "off";
type PhoneVisualState = "on" | "off" | "disabled";

interface UiState {
  status: PaneStatus | "connecting";
  seq: number;
  epoch: number;
  mode: PaneMode;
  page: number;
  pageCount: number;
  formFactor: ResolvedFormFactor;
  takeoverActive: boolean;
  keypadConnected: boolean;
  keypadReleased: boolean;
  phoneEnabled: boolean;
  phoneConnected: boolean;
  phoneCount: number;
  checkSetupStatus: CheckSetupStatus;
  tiles: Map<number, TilePayload>;
  focusCanvas: TilePayload | null;
  focusHitboxes: FocusHitbox[];
  actionNote: string;
  offlineMessage: string;
  downloadUrl: string;
}

const state: UiState = {
  status: "connecting",
  seq: 0,
  epoch: -1,
  mode: "grid",
  page: 0,
  pageCount: 1,
  formFactor: "keypad",
  takeoverActive: false,
  keypadConnected: false,
  keypadReleased: false,
  phoneEnabled: true,
  phoneConnected: false,
  phoneCount: 0,
  checkSetupStatus: "ok",
  tiles: new Map<number, TilePayload>(),
  focusCanvas: null,
  focusHitboxes: [],
  actionNote: "",
  offlineMessage: "",
  downloadUrl: DOWNLOAD_URL,
};

const root = document.getElementById("root") as HTMLElement;
const app = new App(
  { name: "Orbtile", version: "0.2.0" },
  { availableDisplayModes: ["inline", "fullscreen"] },
  { autoResize: true },
);

let stopped = false;
let pollLoopRunning = false;
let pollGeneration = 0;
let visibilityWake: (() => void) | null = null;
let activeViewKey = "";
let menuOpen = false;
const tileImgElements = new Map<number, HTMLImageElement>();
let focusImgElement: HTMLImageElement | null = null;
let focusOverlayContainer: HTMLElement | null = null;

// Live bottom pager bar element references (updated in-place by syncPagerBar)
let pagerNavEl: HTMLElement | null = null;
let pagerPrevBtn: HTMLButtonElement | null = null;
let pagerNextBtn: HTMLButtonElement | null = null;
let pagerKeypadHalfBtn: HTMLButtonElement | null = null;
let pagerPhoneHalfBtn: HTMLButtonElement | null = null;
let pagerCheckSetupBtn: HTMLButtonElement | null = null;
let lastRenderedKeypadState: KeypadVisualState | null = null;
let lastRenderedPhoneState: PhoneVisualState | null = null;
let lastRenderedCheckSetupStatus: CheckSetupStatus | null = null;
let pagerMoreBtn: HTMLButtonElement | null = null;
let pagerMenuEl: HTMLElement | null = null;
let pagerTakeoverItemBtn: HTMLButtonElement | null = null;
let pagerOrbDots = new Map<number, HTMLElement>();

interface SampledOrb {
  r: number;
  g: number;
  b: number;
  resting: boolean;
}

const SAMPLE_W = 12;
const SAMPLE_H = 8;
const ORB_THROTTLE_MS = 350;
const orbCanvas = document.createElement("canvas");
orbCanvas.width = SAMPLE_W;
orbCanvas.height = SAMPLE_H;
const orbCtx = orbCanvas.getContext("2d", { willReadFrequently: true });
const orbColorCache = new Map<string, SampledOrb | null>();
const lastSampleAt = new Map<number, number>();
const pendingTileSample = new Set<number>();

function applyContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

function tileDataUrl(tile: TilePayload): string {
  return `data:${tile.mime};base64,${tile.b64}`;
}

function applyPollPayload(payload: PanePollResult | undefined): void {
  if (!payload || typeof payload.status !== "string") return;

  if (payload.unchanged) {
    if (state.status !== payload.status) {
      state.status = payload.status;
      render();
    }
    return;
  }

  const prevStatus = state.status;
  const prevEpoch = state.epoch;
  const prevMode = state.mode;
  const prevFormFactor = state.formFactor;
  const prevPage = state.page;
  const prevPageCount = state.pageCount;

  state.status = payload.status;
  state.offlineMessage = payload.message ?? "";
  state.downloadUrl = payload.downloadUrl ?? DOWNLOAD_URL;

  if (payload.status !== "ready") {
    menuOpen = false;
    state.takeoverActive = false;
    state.keypadConnected = false;
    state.keypadReleased = false;
    state.phoneEnabled = true;
    state.phoneConnected = false;
    state.phoneCount = 0;
    state.checkSetupStatus = "ok";
    state.tiles.clear();
    state.focusCanvas = null;
    state.focusHitboxes = [];
    if (prevStatus !== state.status) {
      state.actionNote = "";
    }
    render();
    return;
  }

  const nextEpoch = payload.epoch ?? state.epoch;
  const nextFormFactor = payload.layout?.formFactor ?? state.formFactor;

  if (nextEpoch !== prevEpoch || nextFormFactor !== prevFormFactor) {
    state.tiles.clear();
  }

  state.epoch = nextEpoch;
  state.seq = payload.seq ?? state.seq;
  state.mode = payload.mode ?? "grid";
  state.page = payload.page ?? 0;
  state.pageCount = Math.max(1, payload.pageCount ?? 1);
  state.formFactor = nextFormFactor;
  if (typeof payload.takeoverActive === "boolean") {
    state.takeoverActive = payload.takeoverActive;
  }
  state.keypadConnected =
    typeof payload.keypadConnected === "boolean" ? payload.keypadConnected : state.takeoverActive;
  state.keypadReleased =
    typeof payload.keypadReleased === "boolean" ? payload.keypadReleased : false;
  if (typeof payload.phoneCount === "number") {
    state.phoneCount = payload.phoneCount;
  }
  state.phoneEnabled =
    typeof payload.phoneEnabled === "boolean" ? payload.phoneEnabled : true;
  state.phoneConnected =
    typeof payload.phoneConnected === "boolean" ? payload.phoneConnected : state.phoneCount > 0;
  state.checkSetupStatus =
    payload.checkSetupStatus === "warning" || payload.checkSetupStatus === "problem"
      ? payload.checkSetupStatus
      : "ok";
  state.actionNote = "";

  if (payload.clearedTiles) {
    for (const k of payload.clearedTiles) {
      state.tiles.delete(k);
    }
  }
  if (payload.tiles) {
    for (const [kStr, tile] of Object.entries(payload.tiles)) {
      const k = Number(kStr);
      if (Number.isInteger(k)) state.tiles.set(k, tile);
    }
  }
  if (payload.focusCanvas !== undefined) {
    state.focusCanvas = payload.focusCanvas;
  }
  if (payload.focusHitboxes !== undefined) {
    state.focusHitboxes = payload.focusHitboxes;
  }

  const structureChanged =
    prevStatus !== state.status ||
    prevMode !== state.mode ||
    prevFormFactor !== state.formFactor ||
    prevPage !== state.page ||
    prevPageCount !== state.pageCount ||
    (state.mode === "focus" && Boolean(state.focusCanvas) !== Boolean(focusImgElement));

  if (structureChanged) {
    render();
  } else {
    patchLiveImages();
  }
}

async function sendInput(input: PaneInputRequest): Promise<boolean> {
  if (state.status !== "ready" || state.epoch < 0) return false;
  try {
    const res = await app.callServerTool({
      name: "orbtile_pane_input",
      arguments: input as unknown as Record<string, unknown>,
    });
    const body = res.structuredContent as
      | { ok?: boolean; status?: number; error?: string; hostState?: PaneStatus }
      | undefined;
    if (body && body.status === 403) {
      const hs = body.hostState;
      state.status =
        hs === "starting" || hs === "licenseRequired" || hs === "betaExpired"
          ? hs
          : "licenseRequired";
      render();
      return false;
    } else if (body && body.status === 409) {
      state.seq = 0;
      pollGeneration += 1;
      return false;
    }
    return Boolean(body?.ok);
  } catch {
    // Poll loop handles reconnection state cleanly.
    return false;
  }
}

async function openDeviceSettings(target: PaneSettingsTarget): Promise<void> {
  setMenuOpen(false);
  const ok = await sendInput({ epoch: state.epoch, kind: "openSettings", target });
  if (!ok) {
    await sendAction(
      target === "keypad"
        ? "settingsKeypad"
        : target === "phone"
          ? "settingsPhone"
          : "settingsCheckSetup",
    );
  }
}

async function sendAction(action: PaneActionKind): Promise<void> {
  if (state.status !== "ready") {
    state.actionNote =
      action === "launch" ? "Opening Orbtile..." : "Opening Orbtile settings...";
    render();
  } else {
    setMenuOpen(false);
  }
  try {
    const res = await app.callServerTool({
      name: "orbtile_pane_action",
      arguments: { action },
    });
    if (state.status !== "ready") {
      const body = res.structuredContent as { message?: string } | undefined;
      state.actionNote = body?.message ?? "";
      render();
    }
    // Kick an immediate poll so state/takeover updates reflect quickly.
    pollGeneration += 1;
  } catch {
    if (state.status !== "ready") {
      state.actionNote = "Could not complete action.";
      render();
    }
  }
}

function attachKeyPressHandlers(btn: HTMLButtonElement, keyIndex: number): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let longPressed = false;
  let activePointerId: number | null = null;

  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    activePointerId = null;
    btn.classList.remove("pressed");
  };

  btn.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    longPressed = false;
    activePointerId = ev.pointerId;
    btn.classList.add("pressed");
    try {
      btn.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic pointer events.
    }
    timer = setTimeout(() => {
      timer = null;
      longPressed = true;
      btn.classList.add("long-pulse");
      setTimeout(() => btn.classList.remove("long-pulse"), 180);
      void sendInput({
        epoch: state.epoch,
        kind: "key",
        key: keyIndex,
        event: "longPress",
      });
    }, LONG_PRESS_MS);
  });

  btn.addEventListener("pointerup", (ev) => {
    if (activePointerId !== ev.pointerId) return;
    const wasLong = longPressed;
    clear();
    if (!wasLong) {
      void sendInput({
        epoch: state.epoch,
        kind: "key",
        key: keyIndex,
        event: "tap",
      });
    }
  });

  btn.addEventListener("pointercancel", clear);
  btn.addEventListener("lostpointercapture", clear);

  btn.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      void sendInput({
        epoch: state.epoch,
        kind: "key",
        key: keyIndex,
        event: "tap",
      });
    }
  });
}

function createTileButton(keyIndex: number, extraClass = ""): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `tile ${extraClass}`.trim();
  btn.setAttribute("aria-label", keyIndex === 8 ? "Orbtile hub" : `Orbtile tile ${keyIndex + 1}`);
  const img = document.createElement("img");
  img.alt = "";
  img.draggable = false;
  const existing = state.tiles.get(keyIndex);
  if (existing) {
    img.src = tileDataUrl(existing);
  } else {
    btn.classList.add("empty");
  }
  btn.appendChild(img);
  tileImgElements.set(keyIndex, img);
  attachKeyPressHandlers(btn, keyIndex);
  return btn;
}

function renderCard(
  title: string,
  description: string,
  ctaLabel?: string,
  onCta?: () => void,
): HTMLElement {
  const shell = document.createElement("div");
  shell.className = "shell";
  const card = document.createElement("section");
  card.className = "card";

  const h2 = document.createElement("h2");
  h2.textContent = title;
  card.appendChild(h2);

  const p = document.createElement("p");
  p.textContent = description;
  card.appendChild(p);

  if (ctaLabel && onCta) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "primary";
    btn.textContent = ctaLabel;
    btn.addEventListener("click", onCta);
    card.appendChild(btn);
  }

  if (state.actionNote) {
    const note = document.createElement("p");
    note.className = "note";
    note.textContent = state.actionNote;
    card.appendChild(note);
  }

  shell.appendChild(card);
  return shell;
}

function renderFocusView(): HTMLElement {
  const shell = document.createElement("div");
  shell.className = `shell mode-focus ff-${state.formFactor}`;

  const hasExitHitbox = state.focusHitboxes.some(
    (b) => b.id.startsWith("exit-") || b.label?.toLowerCase() === "back",
  );
  if (!state.focusCanvas || !hasExitHitbox) {
    const topbar = document.createElement("div");
    topbar.className = "focus-bar";
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "bar-btn";
    backBtn.textContent = "Back";
    backBtn.addEventListener("click", () => {
      void sendInput({ epoch: state.epoch, kind: "back" });
    });
    topbar.appendChild(backBtn);
    shell.appendChild(topbar);
  }

  if (state.focusCanvas) {
    const stage = document.createElement("div");
    stage.className = "focus-stage";

    const img = document.createElement("img");
    img.className = "focus-img";
    img.alt = "Orbtile focus view";
    img.draggable = false;
    img.src = tileDataUrl(state.focusCanvas);
    focusImgElement = img;

    stage.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement;
      if (target.dataset.hitbox === "1") return;
      const rect = img.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      const y = Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height));
      void sendInput({ epoch: state.epoch, kind: "focusTap", x, y });
    });

    const overlay = document.createElement("div");
    overlay.className = "focus-hitboxes";
    focusOverlayContainer = overlay;

    stage.appendChild(img);
    stage.appendChild(overlay);
    shell.appendChild(stage);
    syncFocusHitboxes();
  } else {
    shell.appendChild(renderGridPad());
  }

  shell.appendChild(renderPagerBar());
  return shell;
}

function syncFocusHitboxes(): void {
  if (!focusOverlayContainer) return;
  focusOverlayContainer.replaceChildren();
  for (const box of state.focusHitboxes) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "hitbox";
    btn.dataset.hitbox = "1";
    btn.setAttribute("aria-label", box.label || box.action || box.id);
    btn.style.left = `${box.x * 100}%`;
    btn.style.top = `${box.y * 100}%`;
    btn.style.width = `${box.w * 100}%`;
    btn.style.height = `${box.h * 100}%`;
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const cx = Math.min(1, Math.max(0, box.x + box.w / 2));
      const cy = Math.min(1, Math.max(0, box.y + box.h / 2));
      void sendInput({ epoch: state.epoch, kind: "focusTap", x: cx, y: cy });
    });
    focusOverlayContainer.appendChild(btn);
  }
}

function renderGridPad(): HTMLElement {
  const pad = document.createElement("div");
  pad.className = `pad ff-${state.formFactor}`;
  tileImgElements.clear();

  if (state.formFactor === "keypad") {
    const grid = document.createElement("div");
    grid.className = "grid grid-keypad";
    for (let i = 0; i < 9; i++) {
      grid.appendChild(createTileButton(i, i === 8 ? "tile-hub-cell" : ""));
    }
    pad.appendChild(grid);
  } else {
    // Portrait (2x4 + hub), landscape (4x2 + hub), and list (1x8 + hub) place hub bar (key 8) below the grid.
    const gridClassByFactor = {
      landscape: "grid-landscape",
      list: "grid-list",
      portrait: "grid-portrait",
    } as const;
    const grid = document.createElement("div");
    grid.className = `grid ${gridClassByFactor[state.formFactor]}`;
    for (let i = 0; i < 8; i++) {
      grid.appendChild(createTileButton(i));
    }
    pad.appendChild(grid);
    pad.appendChild(createTileButton(8, "tile-hub-bar"));
  }

  return pad;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  return el;
}

function createChevronSvg(next: boolean): SVGSVGElement {
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    width: "14",
    height: "14",
    fill: "none",
    "aria-hidden": "true",
  });
  svg.appendChild(
    svgEl("path", {
      d: next ? "M9.5 6l6 6-6 6" : "M14.5 6l-6 6 6 6",
      stroke: "currentColor",
      "stroke-width": "2.2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  );
  return svg;
}

function getKeypadVisualState(): KeypadVisualState {
  if (!state.keypadConnected) return "off";
  return state.keypadReleased ? "released" : "on";
}

function createKeypadGlyphSvg(keypadState: KeypadVisualState): SVGSVGElement {
  const stroke =
    keypadState === "on"
      ? "#6ee7b7"
      : keypadState === "released"
        ? "currentColor"
        : "#f0a070";
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    width: "17",
    height: "17",
    fill: "none",
    "aria-hidden": "true",
  });
  svg.appendChild(
    svgEl("rect", {
      x: "3",
      y: "9",
      width: "12",
      height: "12",
      rx: "2.5",
      stroke,
      "stroke-width": "1.6",
    }),
  );
  for (const cy of ["12.5", "15", "17.5"]) {
    for (const cx of ["6.5", "9", "11.5"]) {
      svg.appendChild(svgEl("circle", { cx, cy, r: "0.9", fill: stroke }));
    }
  }
  if (keypadState !== "off") {
    svg.appendChild(
      svgEl("path", {
        d: "M9 9 V6.5 A2.5 2.5 0 0 1 11.5 4 H20",
        stroke,
        "stroke-width": "1.6",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );
  } else {
    svg.appendChild(
      svgEl("path", {
        d: "M9 9 V6.5 A2.5 2.5 0 0 1 11.5 4 H14",
        stroke,
        "stroke-width": "1.6",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );
    svg.appendChild(
      svgEl("path", {
        d: "M17.5 4 H21",
        stroke,
        "stroke-opacity": "0.55",
        "stroke-width": "1.6",
        "stroke-linecap": "round",
      }),
    );
    svg.appendChild(
      svgEl("path", {
        d: "M14.6 1.6 L17 6.4",
        stroke: "#f2ead8",
        "stroke-width": "1.6",
        "stroke-linecap": "round",
      }),
    );
  }
  return svg;
}

function createPhoneGlyphSvg(phoneState: PhoneVisualState): SVGSVGElement {
  const stroke =
    phoneState === "on" ? "#6ee7b7" : phoneState === "off" ? "#f0a070" : "#8a867e";
  const slashColor = phoneState === "off" ? "#f2ead8" : "#b8b3a8";
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    width: "17",
    height: "17",
    fill: "none",
    "aria-hidden": "true",
  });
  svg.appendChild(
    svgEl("rect", {
      x: "7",
      y: "8.5",
      width: "10",
      height: "12.5",
      rx: "2.2",
      stroke,
      "stroke-width": "1.6",
    }),
  );
  svg.appendChild(
    svgEl("path", {
      d: "M10.5 18.6 H13.5",
      stroke,
      "stroke-width": "1.5",
      "stroke-linecap": "round",
    }),
  );
  if (phoneState === "on") {
    svg.appendChild(
      svgEl("path", {
        d: "M9.4 6.2 A3.8 3.8 0 0 1 14.6 6.2",
        stroke,
        "stroke-width": "1.5",
        "stroke-linecap": "round",
      }),
    );
    svg.appendChild(
      svgEl("path", {
        d: "M7.4 4.1 A6.5 6.5 0 0 1 16.6 4.1",
        stroke,
        "stroke-opacity": "0.75",
        "stroke-width": "1.5",
        "stroke-linecap": "round",
      }),
    );
  } else {
    svg.appendChild(
      svgEl("path", {
        d: "M9.4 6.2 A3.8 3.8 0 0 1 14.6 6.2",
        stroke,
        "stroke-opacity": phoneState === "off" ? "0.55" : "0.38",
        "stroke-width": "1.5",
        "stroke-linecap": "round",
      }),
    );
    svg.appendChild(
      svgEl("path", {
        d: "M7.4 4.1 A6.5 6.5 0 0 1 16.6 4.1",
        stroke,
        "stroke-opacity": phoneState === "off" ? "0.38" : "0.24",
        "stroke-width": "1.5",
        "stroke-linecap": "round",
      }),
    );
    svg.appendChild(
      svgEl("path", {
        d: "M9.6 1.5 L14.4 6.9",
        stroke: slashColor,
        "stroke-width": "1.6",
        "stroke-linecap": "round",
      }),
    );
  }
  return svg;
}

function createCheckSetupGlyphSvg(checkState: CheckSetupStatus): SVGSVGElement {
  const stroke =
    checkState === "ok"
      ? "#6ee7b7"
      : checkState === "warning"
        ? "currentColor"
        : "#f0a070";
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    width: "17",
    height: "17",
    fill: "none",
    "aria-hidden": "true",
  });
  svg.appendChild(
    svgEl("circle", {
      cx: "12",
      cy: "12",
      r: "7.5",
      stroke,
      "stroke-width": "1.6",
    }),
  );
  if (checkState === "ok") {
    svg.appendChild(
      svgEl("path", {
        d: "M 8.6 12.2 L 11.0 14.6 L 15.6 9.6",
        stroke,
        "stroke-width": "1.6",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );
  } else if (checkState === "warning") {
    svg.appendChild(
      svgEl("path", {
        d: "M 12 8.2 L 12 12.6",
        stroke,
        "stroke-width": "1.6",
        "stroke-linecap": "round",
      }),
    );
    svg.appendChild(
      svgEl("circle", {
        cx: "12",
        cy: "15.6",
        r: "0.95",
        fill: stroke,
      }),
    );
  } else {
    svg.appendChild(
      svgEl("path", {
        d: "M 9.6 9.6 L 14.4 14.4 M 14.4 9.6 L 9.6 14.4",
        stroke,
        "stroke-width": "1.6",
        "stroke-linecap": "round",
      }),
    );
  }
  return svg;
}

function setMenuOpen(open: boolean): void {
  menuOpen = open;
  if (pagerMenuEl) pagerMenuEl.hidden = !open;
  if (pagerMoreBtn) pagerMoreBtn.setAttribute("aria-expanded", String(open));
}

function tileFingerprint(tile: TilePayload): string {
  return `${tile.b64.length}:${tile.b64.slice(0, 32)}:${tile.b64.slice(-16)}`;
}

function mixWhite(c: number, t: number): number {
  return Math.round(c + (255 - c) * t);
}

function midpointRgb(
  a: [number, number, number],
  b: [number, number, number],
): [number, number, number] {
  return [
    Math.round((a[0] + b[0]) / 2),
    Math.round((a[1] + b[1]) / 2),
    Math.round((a[2] + b[2]) / 2),
  ];
}

function applyDotColor(dot: HTMLElement | undefined, orb: SampledOrb | null): void {
  if (!dot) return;
  if (!orb) {
    dot.style.background = "";
    dot.style.opacity = "";
    dot.classList.remove("is-lit");
    return;
  }
  const glow: [number, number, number] = [orb.r, orb.g, orb.b];
  const mid: [number, number, number] = [
    mixWhite(orb.r, 0.35),
    mixWhite(orb.g, 0.35),
    mixWhite(orb.b, 0.35),
  ];
  const core: [number, number, number] = [
    mixWhite(orb.r, 0.75),
    mixWhite(orb.g, 0.75),
    mixWhite(orb.b, 0.75),
  ];
  if (orb.resting) {
    dot.style.background =
      `radial-gradient(circle, rgba(${core[0]}, ${core[1]}, ${core[2]}, 0.8) 0%, ` +
      `rgba(${mid[0]}, ${mid[1]}, ${mid[2]}, 0.56) 28%, ` +
      `rgba(${glow[0]}, ${glow[1]}, ${glow[2]}, 0.176) 58%, ` +
      `rgba(${glow[0]}, ${glow[1]}, ${glow[2]}, 0) 100%)`;
  } else {
    const midCore = midpointRgb(mid, core);
    const glowMid = midpointRgb(glow, mid);
    dot.style.background =
      `radial-gradient(circle, rgb(${core[0]}, ${core[1]}, ${core[2]}) 0%, ` +
      `rgb(${midCore[0]}, ${midCore[1]}, ${midCore[2]}) 16%, ` +
      `rgba(${glowMid[0]}, ${glowMid[1]}, ${glowMid[2]}, 0.75) 30%, ` +
      `rgba(${glow[0]}, ${glow[1]}, ${glow[2]}, 0.28) 55%, ` +
      `rgba(${glow[0]}, ${glow[1]}, ${glow[2]}, 0) 100%)`;
  }
  dot.style.opacity = "";
  dot.classList.add("is-lit");
}

function extractOrbColorFromImage(img: HTMLImageElement): SampledOrb | null {
  if (!orbCtx || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
  try {
    orbCtx.clearRect(0, 0, SAMPLE_W, SAMPLE_H);
    orbCtx.drawImage(img, 0, 0, SAMPLE_W, SAMPLE_H);
    const pixels = orbCtx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
    let bestScore = 0;
    let bestMax = 0;
    let bestRgb: [number, number, number] | null = null;
    for (let y = 1; y < SAMPLE_H - 1; y++) {
      for (let x = 1; x < SAMPLE_W - 1; x++) {
        const idx = (y * SAMPLE_W + x) * 4;
        const r = pixels[idx];
        const g = pixels[idx + 1];
        const b = pixels[idx + 2];
        const max = Math.max(r, g, b);
        if (max < 65) continue;
        const min = Math.min(r, g, b);
        const sat = (max - min) / max;
        if (sat < 0.25) continue;
        const score = max * (0.4 + sat);
        if (score > bestScore) {
          bestScore = score;
          bestMax = max;
          bestRgb = [r, g, b];
        }
      }
    }
    if (!bestRgb) return null;
    return {
      r: bestRgb[0],
      g: bestRgb[1],
      b: bestRgb[2],
      resting: bestMax < 165,
    };
  } catch {
    return null;
  }
}

function sampleTileOrbColor(keyIndex: number, tile: TilePayload | undefined): void {
  const dot = pagerOrbDots.get(keyIndex);
  if (!tile) {
    applyDotColor(dot, null);
    return;
  }

  const key = tileFingerprint(tile);
  if (orbColorCache.has(key)) {
    applyDotColor(dot, orbColorCache.get(key) ?? null);
    return;
  }

  const now = performance.now();
  const prevAt = lastSampleAt.get(keyIndex) ?? 0;
  if (now - prevAt < ORB_THROTTLE_MS || pendingTileSample.has(keyIndex)) {
    return;
  }
  lastSampleAt.set(keyIndex, now);

  const liveImg = tileImgElements.get(keyIndex);
  const src = tileDataUrl(tile);
  if (liveImg && liveImg.complete && liveImg.naturalWidth > 0 && liveImg.src === src) {
    const color = extractOrbColorFromImage(liveImg);
    if (orbColorCache.size >= 64) {
      const firstKey = orbColorCache.keys().next().value;
      if (firstKey !== undefined) orbColorCache.delete(firstKey);
    }
    orbColorCache.set(key, color);
    applyDotColor(dot, color);
    return;
  }

  pendingTileSample.add(keyIndex);
  const probe = new Image();
  probe.onload = () => {
    pendingTileSample.delete(keyIndex);
    const color = extractOrbColorFromImage(probe);
    if (orbColorCache.size >= 64) {
      const firstKey = orbColorCache.keys().next().value;
      if (firstKey !== undefined) orbColorCache.delete(firstKey);
    }
    orbColorCache.set(key, color);
    const currentTile = state.tiles.get(keyIndex);
    if (currentTile && tileFingerprint(currentTile) === key) {
      applyDotColor(pagerOrbDots.get(keyIndex), color);
    }
  };
  probe.onerror = () => {
    pendingTileSample.delete(keyIndex);
  };
  probe.src = src;
}

function pageWindowRange(): { start: number; end: number } {
  const total = Math.max(1, state.pageCount);
  const cap = 5;
  if (total <= cap) return { start: 0, end: total };
  const start = Math.min(Math.max(0, state.page - Math.floor((cap - 1) / 2)), total - cap);
  return { start, end: start + cap };
}

async function stepToPage(targetPage: number): Promise<void> {
  const delta = targetPage - state.page;
  const steps = Math.abs(delta);
  const kind = delta > 0 ? "pageNext" : "pagePrev";
  for (let i = 0; i < steps; i++) {
    await sendInput({ epoch: state.epoch, kind });
  }
}

function syncPagerBar(): void {
  const isFocus = state.mode === "focus";
  const pairShown = isFocus || state.pageCount > 1;
  const canPrev = isFocus || state.page > 0;
  const canNext = isFocus || state.page < state.pageCount - 1;

  if (pagerNavEl) {
    pagerNavEl.classList.toggle("is-hidden", !pairShown);
    pagerNavEl.setAttribute("aria-hidden", String(!pairShown));
  }
  if (pagerPrevBtn) pagerPrevBtn.disabled = !pairShown || !canPrev;
  if (pagerNextBtn) pagerNextBtn.disabled = !pairShown || !canNext;

  for (let i = 0; i < 8; i++) {
    sampleTileOrbColor(i, state.tiles.get(i));
  }

  const keypadState = getKeypadVisualState();
  if (pagerKeypadHalfBtn && lastRenderedKeypadState !== keypadState) {
    lastRenderedKeypadState = keypadState;
    pagerKeypadHalfBtn.classList.toggle("is-on", keypadState === "on");
    pagerKeypadHalfBtn.classList.toggle("is-released", keypadState === "released");
    pagerKeypadHalfBtn.classList.toggle("is-off", keypadState === "off");
    const kLabel =
      keypadState === "on"
        ? "Keypad connected, open keypad settings"
        : keypadState === "released"
          ? "Keypad released, open keypad settings"
          : "Keypad not connected, open keypad settings";
    pagerKeypadHalfBtn.setAttribute("aria-label", kLabel);
    pagerKeypadHalfBtn.title = kLabel;
    pagerKeypadHalfBtn.replaceChildren(createKeypadGlyphSvg(keypadState));
  }
  const phoneState: PhoneVisualState = state.phoneConnected
    ? "on"
    : state.phoneEnabled
      ? "off"
      : "disabled";
  if (pagerPhoneHalfBtn && lastRenderedPhoneState !== phoneState) {
    lastRenderedPhoneState = phoneState;
    pagerPhoneHalfBtn.classList.toggle("is-on", phoneState === "on");
    pagerPhoneHalfBtn.classList.toggle("is-off", phoneState === "off");
    pagerPhoneHalfBtn.classList.toggle("is-disabled", phoneState === "disabled");
    const pLabel =
      phoneState === "on"
        ? "Phone connected, open phone settings"
        : phoneState === "off"
          ? "Phone not connected, open phone settings"
          : "Phone pad disabled, open phone settings";
    pagerPhoneHalfBtn.setAttribute("aria-label", pLabel);
    pagerPhoneHalfBtn.title = pLabel;
    pagerPhoneHalfBtn.replaceChildren(createPhoneGlyphSvg(phoneState));
  }
  const checkState = state.checkSetupStatus;
  if (pagerCheckSetupBtn && lastRenderedCheckSetupStatus !== checkState) {
    lastRenderedCheckSetupStatus = checkState;
    pagerCheckSetupBtn.classList.toggle("is-on", checkState === "ok");
    pagerCheckSetupBtn.classList.toggle("is-warning", checkState === "warning");
    pagerCheckSetupBtn.classList.toggle("is-off", checkState === "problem");
    const cLabel =
      checkState === "ok"
        ? "Setup OK, open Check setup"
        : checkState === "warning"
          ? "Setup needs a look, open Check setup"
          : "Setup problem found, open Check setup";
    pagerCheckSetupBtn.setAttribute("aria-label", cLabel);
    pagerCheckSetupBtn.title = cLabel;
    pagerCheckSetupBtn.replaceChildren(createCheckSetupGlyphSvg(checkState));
  }
  if (pagerTakeoverItemBtn) {
    pagerTakeoverItemBtn.textContent = state.takeoverActive
      ? "Release keypad"
      : "Take over keypad";
  }
  if (pagerMenuEl) {
    pagerMenuEl.hidden = !menuOpen;
  }
  if (pagerMoreBtn) {
    pagerMoreBtn.setAttribute("aria-expanded", String(menuOpen));
  }
}

function renderPagerBar(): HTMLElement {
  pagerOrbDots.clear();

  const bar = document.createElement("div");
  bar.className = "pager-bar";

  const left = document.createElement("div");
  left.className = "pager-left";

  const nav = document.createElement("div");
  nav.className = "pager-nav";

  const prev = document.createElement("button");
  prev.type = "button";
  prev.className = "pager-nav-btn";
  prev.setAttribute("aria-label", "Previous page or session");
  prev.title = "Previous";
  prev.appendChild(createChevronSvg(false));
  prev.addEventListener("click", () => {
    void sendInput({ epoch: state.epoch, kind: "pagePrev" });
  });

  const sep = document.createElement("span");
  sep.className = "pager-nav-sep";
  sep.setAttribute("aria-hidden", "true");

  const next = document.createElement("button");
  next.type = "button";
  next.className = "pager-nav-btn";
  next.setAttribute("aria-label", "Next page or session");
  next.title = "Next";
  next.appendChild(createChevronSvg(true));
  next.addEventListener("click", () => {
    void sendInput({ epoch: state.epoch, kind: "pageNext" });
  });

  nav.appendChild(prev);
  nav.appendChild(sep);
  nav.appendChild(next);
  left.appendChild(nav);

  const minimap = document.createElement("div");
  minimap.className = "pager-minimap";
  const { start, end } = pageWindowRange();
  for (let p = start; p < end; p++) {
    const isCurrent = p === state.page;
    const isClickable = state.mode === "grid" && state.pageCount > 1 && !isCurrent;
    const thumb = document.createElement(isClickable ? "button" : "div") as HTMLElement;
    if (isClickable) {
      (thumb as HTMLButtonElement).type = "button";
      thumb.addEventListener("click", () => {
        void stepToPage(p);
      });
    }
    thumb.className = `pager-thumb${isCurrent ? " is-current" : ""}${isClickable ? " is-clickable" : ""}`;
    thumb.setAttribute("aria-label", `Page ${p + 1} of ${state.pageCount}`);
    if (isCurrent) thumb.title = `Page ${p + 1} of ${state.pageCount}`;

    for (let i = 0; i < 9; i++) {
      const cell = document.createElement("span");
      cell.className = "pager-cell";
      if (isCurrent && i < 8) {
        const dot = document.createElement("span");
        dot.className = "pager-orb";
        cell.appendChild(dot);
        pagerOrbDots.set(i, dot);
      }
      thumb.appendChild(cell);
    }
    minimap.appendChild(thumb);
  }

  const right = document.createElement("div");
  right.className = "pager-right";

  const deviceWrap = document.createElement("div");
  deviceWrap.className = "pager-device";

  const keypadHalf = document.createElement("button");
  keypadHalf.type = "button";
  keypadHalf.className = `pager-device-half half-keypad is-${getKeypadVisualState()}`;
  keypadHalf.addEventListener("click", () => {
    void openDeviceSettings("keypad");
  });

  const devSep = document.createElement("span");
  devSep.className = "pager-device-sep";
  devSep.setAttribute("aria-hidden", "true");

  const initialPhoneState: PhoneVisualState = state.phoneConnected
    ? "on"
    : state.phoneEnabled
      ? "off"
      : "disabled";
  const phoneHalf = document.createElement("button");
  phoneHalf.type = "button";
  phoneHalf.className = `pager-device-half half-phone is-${initialPhoneState}`;
  phoneHalf.addEventListener("click", () => {
    void openDeviceSettings("phone");
  });

  const devSep2 = document.createElement("span");
  devSep2.className = "pager-device-sep";
  devSep2.setAttribute("aria-hidden", "true");

  const initialCheckState =
    state.checkSetupStatus === "ok"
      ? "is-on"
      : state.checkSetupStatus === "warning"
        ? "is-warning"
        : "is-off";
  const checkSetupHalf = document.createElement("button");
  checkSetupHalf.type = "button";
  checkSetupHalf.className = `pager-device-half half-check-setup ${initialCheckState}`;
  checkSetupHalf.addEventListener("click", () => {
    void openDeviceSettings("checkSetup");
  });

  deviceWrap.appendChild(keypadHalf);
  deviceWrap.appendChild(devSep);
  deviceWrap.appendChild(phoneHalf);
  deviceWrap.appendChild(devSep2);
  deviceWrap.appendChild(checkSetupHalf);

  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "pager-more";
  moreBtn.setAttribute("aria-label", "Orbtile menu");
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.setAttribute("aria-expanded", String(menuOpen));
  moreBtn.title = "Orbtile menu";
  for (let i = 0; i < 3; i++) {
    const d = document.createElement("span");
    d.className = "pager-more-dot";
    moreBtn.appendChild(d);
  }
  moreBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setMenuOpen(!menuOpen);
  });

  const menu = document.createElement("div");
  menu.className = "pager-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = !menuOpen;

  const addMenuItem = (label: string, onClick: () => void): HTMLButtonElement => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "pager-menu-item";
    item.setAttribute("role", "menuitem");
    item.textContent = label;
    item.addEventListener("click", () => {
      onClick();
    });
    menu.appendChild(item);
    return item;
  };

  addMenuItem("Settings...", () => {
    void sendAction("settings");
  });
  addMenuItem("Open Orbtile panel", () => {
    void sendAction("menu");
  });
  addMenuItem("Toggle floating overlay", () => {
    void sendAction("overlay");
  });
  const hr = document.createElement("hr");
  hr.className = "menu-sep";
  menu.appendChild(hr);
  const takeoverBtn = addMenuItem(
    state.takeoverActive ? "Release keypad" : "Take over keypad",
    () => {
      void sendAction(state.takeoverActive ? "release" : "launch");
    },
  );

  right.appendChild(deviceWrap);
  right.appendChild(moreBtn);
  bar.appendChild(left);
  bar.appendChild(minimap);
  bar.appendChild(right);
  bar.appendChild(menu);

  pagerNavEl = nav;
  pagerPrevBtn = prev;
  pagerNextBtn = next;
  pagerKeypadHalfBtn = keypadHalf;
  pagerPhoneHalfBtn = phoneHalf;
  pagerCheckSetupBtn = checkSetupHalf;
  lastRenderedKeypadState = null;
  lastRenderedPhoneState = null;
  lastRenderedCheckSetupStatus = null;
  pagerMoreBtn = moreBtn;
  pagerMenuEl = menu;
  pagerTakeoverItemBtn = takeoverBtn;

  syncPagerBar();
  return bar;
}

function patchLiveImages(): void {
  if (state.mode === "focus" && state.focusCanvas && focusImgElement) {
    focusImgElement.src = tileDataUrl(state.focusCanvas);
    syncFocusHitboxes();
    syncPagerBar();
    return;
  }
  for (const [keyIndex, img] of tileImgElements.entries()) {
    const tile = state.tiles.get(keyIndex);
    const parent = img.parentElement;
    if (tile) {
      const src = tileDataUrl(tile);
      if (img.src !== src) img.src = src;
      parent?.classList.remove("empty");
    } else {
      img.removeAttribute("src");
      parent?.classList.add("empty");
    }
  }
  syncPagerBar();
}

function render(): void {
  tileImgElements.clear();
  focusImgElement = null;
  focusOverlayContainer = null;
  pagerNavEl = null;
  pagerPrevBtn = null;
  pagerNextBtn = null;
  pagerKeypadHalfBtn = null;
  pagerPhoneHalfBtn = null;
  pagerCheckSetupBtn = null;
  lastRenderedKeypadState = null;
  lastRenderedPhoneState = null;
  lastRenderedCheckSetupStatus = null;
  pagerMoreBtn = null;
  pagerMenuEl = null;
  pagerTakeoverItemBtn = null;
  pagerOrbDots.clear();

  const viewKey = `${state.status}:${state.mode}:${state.formFactor}:${state.page}:${state.pageCount}:${state.actionNote}`;
  activeViewKey = viewKey;

  if (state.status === "connecting" || state.status === "starting") {
    const text =
      state.status === "starting" ? "Starting Orbtile..." : "Connecting to Orbtile...";
    root.replaceChildren(renderCard("Orbtile", text));
    return;
  }

  if (state.status === "unsupported_platform") {
    root.replaceChildren(
      renderCard(
        "macOS and Windows only",
        state.offlineMessage || "Orbtile desktop runs on macOS and Windows.",
      ),
    );
    return;
  }

  if (state.status === "not_installed") {
    root.replaceChildren(
      renderCard(
        "Orbtile is not installed",
        "Install the Orbtile desktop app to show your live interactive pad in this pane.",
        "Download Orbtile",
        () => {
          void app.openLink({ url: state.downloadUrl || DOWNLOAD_URL });
        },
      ),
    );
    return;
  }

  if (state.status === "not_running") {
    root.replaceChildren(
      renderCard(
        "Orbtile is not running",
        "Open Orbtile to show your live sessions and approvals here.",
        "Open Orbtile",
        () => {
          void sendAction("launch");
        },
      ),
    );
    return;
  }

  if (state.status === "update_required") {
    root.replaceChildren(
      renderCard(
        "Update Orbtile",
        state.offlineMessage ||
          "Orbtile 1.2.0 (Mac) or 1.4.2 (Windows) or later is required for the embedded side pane.",
        "Download Orbtile",
        () => {
          void app.openLink({ url: state.downloadUrl || DOWNLOAD_URL });
        },
      ),
    );
    return;
  }

  if (state.status === "licenseRequired") {
    root.replaceChildren(
      renderCard(
        "Activation needed",
        "Your Orbtile trial has ended or needs a licence. Open Orbtile settings to continue.",
        "Open Orbtile settings",
        () => {
          void sendAction("settings");
        },
      ),
    );
    return;
  }

  if (state.status === "betaExpired") {
    root.replaceChildren(
      renderCard(
        "Update Orbtile",
        "This preview build of Orbtile has expired. Open Orbtile settings to update.",
        "Open Orbtile settings",
        () => {
          void sendAction("settings");
        },
      ),
    );
    return;
  }

  // Live ready state
  if (state.mode === "focus") {
    root.replaceChildren(renderFocusView());
    return;
  }

  const shell = document.createElement("div");
  shell.className = `shell mode-grid ff-${state.formFactor}`;
  shell.appendChild(renderGridPad());
  shell.appendChild(renderPagerBar());
  root.replaceChildren(shell);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function reportVisibility(visible: boolean): void {
  void app
    .callServerTool({
      name: "orbtile_pane_visibility",
      arguments: visible ? { visible: true, fps: 30 } : { visible: false },
    })
    .catch(() => {
      // Best-effort visibility signal; poll loop recovers cleanly.
    });
}

function waitUntilVisible(): Promise<void> {
  if (stopped || !document.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    const prev = visibilityWake;
    visibilityWake = () => {
      prev?.();
      resolve();
    };
  });
}

async function runPollLoop(): Promise<void> {
  if (pollLoopRunning) return;
  pollLoopRunning = true;
  let backoffMs = 500;

  while (!stopped) {
    if (document.hidden) {
      await waitUntilVisible();
      if (stopped) break;
    }

    const gen = pollGeneration;
    const isLive = state.status === "ready";
    const afterSeq = isLive ? state.seq : 0;
    const timeoutMs = isLive ? 10000 : 1500;

    try {
      const res = await app.callServerTool({
        name: "orbtile_pane_poll",
        arguments: { afterSeq, timeoutMs, formFactor: "auto", visible: true, fps: 30 },
      });
      if (stopped) break;
      backoffMs = 500;
      const body = res.structuredContent as PanePollResult | undefined;
      applyPollPayload(body);

      // Avoid hot-looping when offline or waiting for launch.
      if (body && body.status !== "ready" && gen === pollGeneration) {
        await sleep(1500);
      }
    } catch {
      if (stopped) break;
      await sleep(backoffMs);
      backoffMs = Math.min(4000, backoffMs * 2);
    }
  }

  pollLoopRunning = false;
}

// Register all handlers before connect() per ext-apps lifecycle contract.
app.onhostcontextchanged = (ctx) => applyContext(ctx);
app.ontoolresult = (result) => {
  applyPollPayload(result.structuredContent as PanePollResult | undefined);
};
app.onteardown = async () => {
  stopped = true;
  visibilityWake?.();
  visibilityWake = null;
  reportVisibility(false);
  return {};
};

document.addEventListener("visibilitychange", () => {
  if (stopped) return;
  const visible = !document.hidden;
  reportVisibility(visible);
  if (visible) {
    pollGeneration += 1;
    const wake = visibilityWake;
    visibilityWake = null;
    wake?.();
  }
});

window.addEventListener("pointerdown", (ev) => {
  if (!menuOpen) return;
  const target = ev.target as Node | null;
  if (
    target &&
    ((pagerMenuEl && pagerMenuEl.contains(target)) ||
      (pagerMoreBtn && pagerMoreBtn.contains(target)))
  ) {
    return;
  }
  setMenuOpen(false);
});

window.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  if (menuOpen) {
    setMenuOpen(false);
    return;
  }
  if (state.status === "ready" && state.mode === "focus") {
    void sendInput({ epoch: state.epoch, kind: "back" });
  }
});

window.addEventListener("pagehide", () => {
  stopped = true;
  visibilityWake?.();
  visibilityWake = null;
  reportVisibility(false);
});

render();
await app.connect();
applyContext(app.getHostContext());

// Start live stream loop immediately (covers both entrypoint launch and tool-result launch).
if (activeViewKey) {
  void runPollLoop();
}
