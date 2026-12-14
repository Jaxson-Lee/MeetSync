import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { MeetSyncDb } from "../src/core/db.js";
import { SnowLumaClient, QQRealtimeCollector, extractMessageText, syncQQRawData,
  splitSessionAt, mergeSessions, type OneBotMessage } from "../src/sync/qq/index.js";

const sockets: EventEmitter[] = [];
vi.mock("ws", () => ({ default: class extends EventEmitter {
  constructor() { super(); sockets.push(this); }
  close() { this.emit("close"); }
} }));

let config: ReturnType<typeof loadConfig>;
let db: MeetSyncDb;
beforeEach(() => {
  config = loadConfig({ repoRoot: mkdtempSync(join(tmpdir(), "meet-qq-")), env: {}, snowlumaToken: "test" });
  db = new MeetSyncDb(config);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.close();
  rmSync(config.repoRoot, { recursive: true, force: true });
});

const base = new Date(2026, 5, 10, 19, 0).getTime() / 1000;
function message(id: number, minutes = 0): OneBotMessage {
  return { group_id: 42, message_id: id, message_seq: 100 + id, time: base + minutes * 60,
    user_id: 3, sender: { card: "小张" }, message: [{ type: "text", data: { text: "你好" } }] };
}
function mockClient(...pages: OneBotMessage[][]) {
  return {
    getStatus: vi.fn(async () => ({ online: true, good: true })),
    resolveTargetGroupId: vi.fn(async () => "42"),
    getGroupMsgHistory: vi.fn(async () => pages.shift() ?? []),
  };
}

it.each([{ online: false, good: true }, { good: false, online: true }])("登出时跳过补拉 %j", async status => {
  const client = mockClient();
  client.getStatus.mockResolvedValue(status);
  expect(await syncQQRawData(config, db, client)).toEqual({
    online: false, backfilledCount: 0, newSessions: [],
    warning: "QQ 小号已登出或 SnowLuma 未连接，请打开 SnowLuma WebUI 点击重新登录后重试。",
  });
  expect(client.resolveTargetGroupId).not.toHaveBeenCalled();
});

it("处理超时并按群名解析项目群", async () => {
  const http = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(
    Response.json({ retcode: 0, data: [{ group_name: "其他", group_id: 1 }, { group_name: "项目群", group_id: 42 }] }));
  vi.stubGlobal("fetch", http);
  const client = new SnowLumaClient(config);
  expect((await syncQQRawData(config, db, client)).online).toBe(false);
  expect(await client.resolveTargetGroupId("项目群")).toBe("42");
  expect(http).toHaveBeenLastCalledWith(config.snowlumaHttpUrl + "/get_group_list",
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer " + config.snowlumaToken }) }));
  expect(await client.resolveTargetGroupId("项目群", "55")).toBe("55");
  expect(http).toHaveBeenCalledTimes(2);
  expect(extractMessageText("", [{ type: "at", data: { qq: "all" } }, { type: "image" }]))
    .toBe("@全体成员[图片]");
});

it("跨页去重，保留水位同秒消息，跨过水位即停止", async () => {
  db.setSyncState("qq_last_synced_ts", String(base));
  const client = mockClient([message(4, 2), message(3, 1)], [message(2), message(3, 1)],
    [message(0, -1), message(1), message(2)]);
  expect((await syncQQRawData(config, db, client)).backfilledCount).toBe(4);
  expect(client.getGroupMsgHistory.mock.calls).toEqual([["42", undefined, 100], ["42", 103, 100], ["42", 102, 100]]);
  expect(db.getSyncState("qq_target_group_id")).toBe("42");
  expect(db.getSyncState("qq_last_synced_ts")).toBe(String(base + 120));
  expect(db.getQQMessages().map(m => m.messageId)).toEqual(["1", "2", "3", "4"]);
});

it("按本地日期和严格超过 120 分钟拆分，仅重置有新增消息的会话", async () => {
  const page = [message(1), message(2, 120), message(3, 241), message(4, 300)];
  const result = await syncQQRawData(config, db, mockClient(page));
  expect(result.newSessions).toEqual(["2026-06-10-01", "2026-06-10-02", "2026-06-11-01"]);
  const files = result.newSessions.map(id => join(config.rawQqDir, id + ".json"));
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  expect(files.map(path => read(path).messageCount)).toEqual([2, 1, 1]);
  const original = read(files[0]);
  const parts = splitSessionAt(original, 1);
  expect(mergeSessions(parts, parts.map(p => p.sessionId))).toEqual([original]);
  for (const path of files) writeFileSync(path, JSON.stringify({ ...read(path), processed: true }));
  expect(await syncQQRawData(config, db, mockClient(page))).toMatchObject({ backfilledCount: 0, newSessions: [] });
  expect(files.map(path => read(path).processed)).toEqual([true, true, true]);
  await syncQQRawData(config, db, mockClient([message(5, 301)]));
  expect(files.map(path => read(path).processed)).toEqual([true, true, false]);
  expect(read(files[2]).messageCount).toBe(2);
});

it("历史补拉最多请求十页", async () => {
  db.setSyncState("qq_last_synced_ts", String(base));
  const client = mockClient(...Array.from({ length: 12 }, (_, i) => [message(12 - i, 12 - i)]));
  expect(await syncQQRawData(config, db, client)).toMatchObject({
    backfilledCount: 10, warning: expect.stringContaining("再次点击同步"), newSessions: [],
  });
  expect(client.getGroupMsgHistory).toHaveBeenCalledTimes(10);
  expect(db.getSyncState("qq_last_synced_ts")).toBe(String(base));
  expect(db.getSyncState("qq_backfill_cursor_seq")).toBe("103");
  db.upsertQQMessages([{ ...db.getQQMessages()[0], messageId: "live", timestamp: base + 900 }]);
  const resumed = await syncQQRawData(config, db, client);
  expect(client.getGroupMsgHistory).toHaveBeenNthCalledWith(11, "42", "103", 100);
  expect(resumed.backfilledCount).toBe(2);
  expect(db.getQQMessages()).toHaveLength(13);
  expect(db.getQQMessages()[0].messageId).toBe("1");
  expect(db.getSyncState("qq_last_synced_ts")).toBe(String(base + 720));
  expect(db.getSyncState("qq_backfill_cursor_seq")).toBeFalsy();
});

it("游标停滞时保留水位和断点", async () => {
  db.setSyncState("qq_last_synced_ts", String(base));
  const result = await syncQQRawData(config, db, mockClient([message(2, 1)], [message(2, 1)]));
  expect(result.warning).toContain("再次点击同步");
  expect(db.getSyncState("qq_last_synced_ts")).toBe(String(base));
  expect(db.getSyncState("qq_backfill_cursor_seq")).toBe("102");
});

it("迟到的缓冲消息不会重写已关闭会话", async () => {
  const result = await syncQQRawData(config, db, mockClient([message(1), message(2, 200)]));
  const path = join(config.rawQqDir, result.newSessions[0] + ".json");
  const snapshot = JSON.parse(readFileSync(path, "utf8"));
  snapshot.processed = true;
  writeFileSync(path, JSON.stringify(snapshot));
  db.upsertQQMessages([{ ...snapshot.messages[0], messageId: "late" }]);
  expect((await syncQQRawData(config, db, mockClient())).newSessions).toEqual([]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(snapshot);
});

it("实时过滤、去重、重连和停止", async () => {
  vi.useFakeTimers();
  const collector = new QQRealtimeCollector(config, db, mockClient());
  await collector.start();
  const ws = sockets.at(-1)!;
  ws.emit("open");
  for (const group_id of [1, 42, 42]) ws.emit("message", JSON.stringify({
    post_type: "message", message_type: "group", ...message(group_id), group_id,
  }));
  expect(db.getQQMessages()).toMatchObject([{ senderName: "小张", text: "你好" }]);
  expect(collector.getState()).toMatchObject({ wsConnected: true, resolvedGroupId: "42", lastMessageAt: base });
  ws.emit("close");
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets).toHaveLength(2);
  collector.stop();
  await vi.advanceTimersByTimeAsync(60000);
  expect(sockets).toHaveLength(2);
});
