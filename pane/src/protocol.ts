export type FormFactor = "auto" | "keypad" | "portrait" | "landscape" | "list";
export type ResolvedFormFactor = "keypad" | "portrait" | "landscape" | "list";

export type HostState = "ready" | "starting" | "licenseRequired" | "betaExpired";

export type PaneStatus =
  | HostState
  | "not_installed"
  | "not_running"
  | "update_required"
  | "unsupported_platform";

export type PaneMode = "grid" | "focus";

export interface PaneEndpointUnix {
  v: 1;
  transport: "unix";
  path: string;
  token: string;
}

export interface PaneEndpointHttp {
  v: 1;
  transport: "http";
  url: string;
  token: string;
}

export type PaneEndpointConfig = PaneEndpointUnix | PaneEndpointHttp;

export interface TilePayload {
  mime: string;
  b64: string;
  w: number;
  h: number;
}

export interface FocusHitbox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  action?: string;
  label?: string;
}

export interface PaneLayoutDescriptor {
  formFactor: ResolvedFormFactor;
  columns: number;
  tileWidth: number;
  tileHeight: number;
  hubWidth: number;
  hubHeight: number;
  gap: number;
  backingScale: number;
  focusCanvasWidth: number;
  focusCanvasHeight: number;
}

export interface PaneStateResponse {
  v: 1;
  hostState: HostState;
  seq: number;
  epoch: number;
  mode: PaneMode;
  page: number;
  pageCount: number;
  takeoverActive: boolean;
  keypadConnected?: boolean;
  keypadReleased?: boolean;
  phoneEnabled?: boolean;
  phoneConnected?: boolean;
  phoneCount?: number;
  checkSetupStatus?: CheckSetupStatus;
  layout?: PaneLayoutDescriptor;
  tiles?: Record<string, TilePayload>;
  clearedTiles?: number[];
  focusCanvas?: TilePayload | null;
  focusHitboxes?: FocusHitbox[];
  rects?: FocusHitbox[];
}

export interface PanePollResult {
  status: PaneStatus;
  unchanged?: boolean;
  seq?: number;
  epoch?: number;
  mode?: PaneMode;
  page?: number;
  pageCount?: number;
  takeoverActive?: boolean;
  keypadConnected?: boolean;
  keypadReleased?: boolean;
  phoneEnabled?: boolean;
  phoneConnected?: boolean;
  phoneCount?: number;
  checkSetupStatus?: CheckSetupStatus;
  layout?: PaneLayoutDescriptor;
  tiles?: Record<string, TilePayload>;
  clearedTiles?: number[];
  focusCanvas?: TilePayload | null;
  focusHitboxes?: FocusHitbox[];
  downloadUrl?: string;
  message?: string;
}

export type CheckSetupStatus = "ok" | "warning" | "problem";

export type PaneSettingsTarget = "keypad" | "phone" | "checkSetup";

export type PaneInputRequest =
  | { epoch: number; kind: "key"; key: number; event: "tap" | "longPress" }
  | { epoch: number; kind: "pagePrev" }
  | { epoch: number; kind: "pageNext" }
  | { epoch: number; kind: "focusTap"; x: number; y: number }
  | { epoch: number; kind: "back" }
  | { epoch: number; kind: "openSettings"; target?: PaneSettingsTarget };

export interface PaneInputResult {
  ok: boolean;
  status: number;
  error?: string;
  hostState?: HostState;
}

export type PaneActionKind =
  | "launch"
  | "release"
  | "settings"
  | "settingsKeypad"
  | "settingsPhone"
  | "settingsCheckSetup"
  | "overlay"
  | "menu";

export interface PaneActionResult {
  ok: boolean;
  action: PaneActionKind;
  message: string;
}

export const DOWNLOAD_URL = "https://orbtile.com/download";
export const PANE_RESOURCE_URI = "ui://orbtile/pane.html";
