export type HostState =
  | "ready"
  | "starting"
  | "accountRequired"
  | "licenseRequired"
  | "betaExpired"
  | "renderStopped";

export type OfflineStatus =
  | "not_installed"
  | "not_running"
  | "update_required"
  | "unsupported_platform";

export type PluginConnectionStatus = HostState | OfflineStatus;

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

export type SlotKind = "session" | "hub";
export type PadLayoutMode = "profile" | "mixed";
export type AssignmentMode = "auto" | "pinned";

export type SessionActionSettings = {
  assignmentMode?: AssignmentMode;
  pinnedSlot?: number;
};

export interface SlotCoord {
  col: number;
  row: number;
}

export interface VisibleSlotDescriptor {
  slot: number;
  kind: SlotKind;
  coord: SlotCoord;
}

export interface StreamDeckDeviceDescriptor {
  deviceId: string;
  deviceType: number;
  mode: PadLayoutMode;
  cols: number;
  rows: number;
  keySize: number;
  maxFps: number;
  visibleSlots: VisibleSlotDescriptor[];
}

export interface StreamDeckStateRequest {
  v: 1;
  pluginVersion: string;
  afterSeq: number;
  timeoutMs: number;
  devices: StreamDeckDeviceDescriptor[];
}

export interface StreamDeckTilePayload {
  mime?: string;
  b64?: string;
  dataUrl?: string;
  w?: number;
  h?: number;
  hash?: string;
}

export interface StreamDeckDeviceStatePayload {
  epoch?: number;
  padMode?: "grid" | "focus";
  mode?: "grid" | "focus";
  page?: number;
  pageCount?: number;
  clearedSlots?: number[];
  tiles?: Record<string, StreamDeckTilePayload>;
}

export interface StreamDeckStateResponse {
  v?: 1;
  hostState: HostState;
  seq: number;
  epoch?: number;
  unchanged?: boolean;
  devices?: Record<string, StreamDeckDeviceStatePayload>;
}

export interface StreamDeckPollResult {
  status: PluginConnectionStatus;
  unchanged?: boolean;
  seq?: number;
  epoch?: number;
  devices?: Record<string, StreamDeckDeviceStatePayload>;
  downloadUrl?: string;
  message?: string;
}

export type StreamDeckInputEventKind = "keyDown" | "keyUp" | "cancel";

export interface StreamDeckInputRequest {
  v: 1;
  deviceId: string;
  epoch: number;
  slot: number;
  kind: SlotKind;
  event: StreamDeckInputEventKind;
}

export interface StreamDeckInputResult {
  ok: boolean;
  status: number;
  error?: string;
  currentEpoch?: number;
  hostState?: HostState;
}

export const DOWNLOAD_URL = "https://orbtile.com/download";
export const SETTINGS_URI = "orbtile://settings/keypad";
export const SUPPORT_URL = "https://orbtile.com/guide";

export const ACTION_UUID_SESSION = "com.orbtile.streamdeck.session";
export const ACTION_UUID_HUB = "com.orbtile.streamdeck.hub";
export const ACTION_UUID_OPEN_PAD = "com.orbtile.streamdeck.open-pad";

export const PROFILE_BY_DEVICE_TYPE: Record<number, string> = {
  0: "profiles/Orbtile-MK2-15",
  1: "profiles/Orbtile-Mini-6",
  2: "profiles/Orbtile-XL-32",
  7: "profiles/Orbtile-Plus-8",
  9: "profiles/Orbtile-Neo-8",
  13: "profiles/Orbtile-PlusXL-36",
};

export interface DeviceRenderSpec {
  cols: number;
  rows: number;
  keySize: number;
  maxFps: number;
}

export function getDeviceRenderSpec(
  deviceType: number,
  reportedCols: number,
  reportedRows: number,
): DeviceRenderSpec {
  if (deviceType === 13) {
    return {
      cols: reportedCols > 0 ? reportedCols : 9,
      rows: reportedRows > 0 ? reportedRows : 4,
      keySize: 112,
      maxFps: 5,
    };
  }
  const cols = Math.max(1, reportedCols);
  const rows = Math.max(1, reportedRows);
  const totalKeys = cols * rows;
  return {
    cols,
    rows,
    keySize: 144,
    maxFps: totalKeys > 15 ? 5 : 8,
  };
}
