import streamDeck, {
  action,
  SingletonAction,
  type DidReceiveSettingsEvent,
  type KeyDownEvent,
  type KeyUpEvent,
  type WillAppearEvent,
  type WillDisappearEvent,
} from "@elgato/streamdeck";
import { StreamDeckCoordinator, type HostAdapter } from "./coordinator.ts";
import { OrbtileStreamDeckClient } from "./ipc-client.ts";
import {
  ACTION_UUID_HUB,
  ACTION_UUID_OPEN_PAD,
  ACTION_UUID_SESSION,
  type SessionActionSettings,
} from "./protocol.ts";

const PLUGIN_VERSION = "1.0.0.0";

const client = new OrbtileStreamDeckClient();

const host: HostAdapter = {
  async setImage(contextId, dataUrl) {
    const act = streamDeck.actions.getActionById(contextId);
    if (act && act.isKey()) {
      await act.setImage(dataUrl);
    }
  },
  async openUrl(url) {
    await streamDeck.system.openUrl(url);
  },
  async switchToProfile(deviceId, profileName) {
    await streamDeck.profiles.switchToProfile(deviceId, profileName);
  },
  async sendToPropertyInspector(payload) {
    await streamDeck.ui.sendToPropertyInspector(payload as Record<string, never>);
  },
  log(level, msg) {
    switch (level) {
      case "debug":
        streamDeck.logger.debug(msg);
        break;
      case "info":
        streamDeck.logger.info(msg);
        break;
      case "warn":
        streamDeck.logger.warn(msg);
        break;
      case "error":
        streamDeck.logger.error(msg);
        break;
    }
  },
};

const coordinator = new StreamDeckCoordinator({
  client,
  host,
  pluginVersion: PLUGIN_VERSION,
});

function registerAppearedAction(
  ev: WillAppearEvent<SessionActionSettings>,
  actionUuid: string,
): void {
  const isKey = ev.action.isKey();
  const dev = ev.action.device;
  coordinator.onWillAppear({
    contextId: ev.action.id,
    actionUuid,
    deviceId: dev.id,
    deviceType: dev.type,
    cols: dev.size.columns,
    rows: dev.size.rows,
    coord: isKey && ev.action.coordinates
      ? { col: ev.action.coordinates.column, row: ev.action.coordinates.row }
      : undefined,
    isInMultiAction: isKey ? ev.action.isInMultiAction() : false,
    settings: ev.payload.settings ?? {},
  });
}

@action({ UUID: ACTION_UUID_SESSION })
class OrbtileSessionAction extends SingletonAction<SessionActionSettings> {
  override onWillAppear(ev: WillAppearEvent<SessionActionSettings>): void {
    registerAppearedAction(ev, ACTION_UUID_SESSION);
  }

  override async onWillDisappear(ev: WillDisappearEvent<SessionActionSettings>): Promise<void> {
    await coordinator.onWillDisappear(ev.action.id);
  }

  override onDidReceiveSettings(ev: DidReceiveSettingsEvent<SessionActionSettings>): void {
    coordinator.onDidReceiveSettings(ev.action.id, ev.payload.settings ?? {});
  }

  override async onKeyDown(ev: KeyDownEvent<SessionActionSettings>): Promise<void> {
    await coordinator.onKeyDown(ev.action.id);
  }

  override async onKeyUp(ev: KeyUpEvent<SessionActionSettings>): Promise<void> {
    await coordinator.onKeyUp(ev.action.id);
  }
}

@action({ UUID: ACTION_UUID_HUB })
class OrbtileHubAction extends SingletonAction<SessionActionSettings> {
  override onWillAppear(ev: WillAppearEvent<SessionActionSettings>): void {
    registerAppearedAction(ev, ACTION_UUID_HUB);
  }

  override async onWillDisappear(ev: WillDisappearEvent<SessionActionSettings>): Promise<void> {
    await coordinator.onWillDisappear(ev.action.id);
  }

  override async onKeyDown(ev: KeyDownEvent<SessionActionSettings>): Promise<void> {
    await coordinator.onKeyDown(ev.action.id);
  }

  override async onKeyUp(ev: KeyUpEvent<SessionActionSettings>): Promise<void> {
    await coordinator.onKeyUp(ev.action.id);
  }
}

@action({ UUID: ACTION_UUID_OPEN_PAD })
class OrbtileOpenPadAction extends SingletonAction<SessionActionSettings> {
  override onWillAppear(ev: WillAppearEvent<SessionActionSettings>): void {
    registerAppearedAction(ev, ACTION_UUID_OPEN_PAD);
  }

  override async onWillDisappear(ev: WillDisappearEvent<SessionActionSettings>): Promise<void> {
    await coordinator.onWillDisappear(ev.action.id);
  }

  override async onKeyDown(ev: KeyDownEvent<SessionActionSettings>): Promise<void> {
    await coordinator.onKeyDown(ev.action.id);
  }
}

streamDeck.devices.onDeviceDidConnect((ev) => {
  coordinator.onDeviceDidConnect({
    deviceId: ev.device.id,
    deviceType: ev.device.type,
    cols: ev.device.size.columns,
    rows: ev.device.size.rows,
  });
});

streamDeck.devices.onDeviceDidDisconnect(async (ev) => {
  await coordinator.onDeviceDidDisconnect(ev.device.id);
});

streamDeck.ui.onSendToPlugin(async (ev) => {
  await coordinator.onSendToPlugin(ev.payload);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void coordinator.shutdown().finally(() => process.exit(0));
  });
}

streamDeck.actions.registerAction(new OrbtileSessionAction());
streamDeck.actions.registerAction(new OrbtileHubAction());
streamDeck.actions.registerAction(new OrbtileOpenPadAction());

void streamDeck.connect().then(() => {
  coordinator.start();
});
