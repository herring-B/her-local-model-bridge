import { app, BrowserWindow, ipcMain, shell } from "electron";
import path from "node:path";

import { DoubaoAdapter } from "./adapters/doubao";
import { FakeAdapter } from "./adapters/fake";
import { AdapterRegistry } from "./adapters/registry";
import { BackendClient } from "./backend-client";
import { DEFAULT_PORT } from "./config";
import { DeviceStore } from "./device-store";
import { LocalHttpServer } from "./http-server";
import { JobRunner } from "./job-runner";
import { Logger } from "./logger";
import { PairingManager } from "./pairing";
import { PROTOCOL_VERSION } from "../shared/protocol";

let mainWindow: BrowserWindow | null = null;
let server: LocalHttpServer | null = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(bootstrap).catch((error) => {
    console.error("启动失败", error);
    app.quit();
  });
}

async function bootstrap(): Promise<void> {
  app.setAppUserModelId("dev.localmodelbridge.app");
  const userData = app.getPath("userData");
  const logger = new Logger(path.join(userData, "logs", "bridge.log"));

  const store = new DeviceStore(userData, logger);
  const pairing = new PairingManager();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter());
  const doubao = new DoubaoAdapter(userData, logger);
  registry.register(doubao);

  const backend = new BackendClient(store);
  const runner = new JobRunner(backend, registry, logger);

  server = new LocalHttpServer({ store, pairing, registry, runner, logger });
  const port = await server.start(DEFAULT_PORT);

  registerIpc({ store, pairing, registry, runner, logger, port, doubao });
  logger.info(
    `本地模型桥启动：协议 v${PROTOCOL_VERSION}，端口 ${port}，模型 ${registry
      .models()
      .map((m) => m.code)
      .join(", ")}`,
  );
  mainWindow = createWindow();
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 760,
    minHeight: 560,
    title: "本地模型桥",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, "../renderer/index.html"));
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file://")) event.preventDefault();
  });
  win.on("closed", () => {
    mainWindow = null;
  });
  return win;
}

interface IpcDeps {
  store: DeviceStore;
  pairing: PairingManager;
  registry: AdapterRegistry;
  runner: JobRunner;
  logger: Logger;
  port: number;
  doubao: DoubaoAdapter;
}

function registerIpc(deps: IpcDeps): void {
  const status = () => {
    const creds = deps.store.get();
    return {
      version: app.getVersion(),
      protocolVersion: PROTOCOL_VERSION,
      port: deps.port,
      pairing: deps.pairing.info(),
      paired: Boolean(creds),
      device_id: creds?.device_id ?? null,
      platform_origin: creds?.platform_origin ?? null,
      api_base_url: creds?.api_base_url ?? null,
      device_name: creds?.device_name ?? null,
      paired_at: creds?.paired_at ?? null,
      models: deps.registry.models(),
      busy: deps.runner.busy,
      queue: deps.runner.queued,
      logs: deps.logger.recent(80),
    };
  };

  ipcMain.handle("bridge:status", () => status());
  ipcMain.handle("bridge:rotate-code", () => {
    deps.pairing.rotate();
    return status();
  });
  ipcMain.handle("bridge:unpair", () => {
    deps.store.clear();
    deps.pairing.rotate();
    deps.logger.info("设备已解绑");
    return status();
  });
  ipcMain.handle("bridge:open-log", () => {
    shell.showItemInFolder(path.join(app.getPath("userData"), "logs", "bridge.log"));
  });
  ipcMain.handle("bridge:open-doubao", () => {
    deps.doubao.openLoginWindow();
  });
}

app.on("window-all-closed", () => {
  app.quit();
});

app.on("activate", () => {
  if (mainWindow === null) mainWindow = createWindow();
});

app.on("before-quit", () => {
  void server?.stop();
});
