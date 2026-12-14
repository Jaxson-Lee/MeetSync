import { execFile } from "node:child_process";
import { loadConfig } from "../core/config.js";
import { MeetSyncDb } from "../core/db.js";
import { SnowLumaClient, QQRealtimeCollector, syncQQRawData } from "../sync/qq/index.js";
import { syncYuqueNotes, checkYuqueLoginStatus, openYuqueLoginWindow } from "../sync/yuque/index.js";
import * as gitGuard from "../ai/git-guard.js";
import { organizeWithAI } from "../ai/index.js";
import { createApp } from "./routes.js";

const config = loadConfig();
const db = new MeetSyncDb(config);
const qqClient = new SnowLumaClient(config);
const qqCollector = new QQRealtimeCollector(config, db, qqClient);
const app = createApp({
  config, db, qqClient, qqCollector, syncQQ: syncQQRawData, syncYuque: syncYuqueNotes,
  checkYuqueLogin: checkYuqueLoginStatus, openYuqueLogin: openYuqueLoginWindow, organizeWithAI, gitGuard,
});
const server = app.listen(config.consolePort, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") return;
  const url = "http://127.0.0.1:" + address.port;
  console.log("MeetSync 本地控制台已启动  " + url);
  if (process.platform === "win32" && process.env.MEETSYNC_OPEN_BROWSER === "1") {
    execFile("cmd.exe", ["/d", "/c", "start", '""', url],
      { windowsHide: true, windowsVerbatimArguments: true }, error => {
        if (error) console.warn("无法自动打开浏览器，请访问 " + url);
      });
  }
  void qqCollector.start().catch(() => console.warn("QQ 实时采集暂不可用，控制台仍可使用"));
});
let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  qqCollector.stop();
  server.close(() => db.close());
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
server.on("error", () => {
  console.error("控制台启动失败，请检查端口是否被占用");
  process.exitCode = 1;
  shutdown();
});
