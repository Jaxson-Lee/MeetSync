import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig, MeetingSessionRaw, QQMessageRecord, SyncRawResult } from "../../core/types.js";
import type { MeetSyncDb } from "../../core/db.js";
import { SnowLumaClient, toQQRecord } from "./client.js";

function localDate(timestamp: number) {
  const d = new Date(timestamp * 1000);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()]
    .map(n => String(n).padStart(2, "0")).join("-");
}

function makeSession(messages: QQMessageRecord[], groupId: string, groupName: string,
                     index: number): MeetingSessionRaw {
  const date = localDate(messages[0].timestamp);
  return {
    sessionId: date + "-" + String(index).padStart(2, "0"), date, index, groupId, groupName,
    startedAt: new Date(messages[0].timestamp * 1000).toISOString(),
    endedAt: new Date(messages.at(-1)!.timestamp * 1000).toISOString(),
    messageCount: messages.length, messages, processed: false,
  };
}

export function splitMessagesIntoSessions(messages: readonly QQMessageRecord[], groupId: string,
                                          groupName: string, gapMinutes = 120) {
  const sessions: MeetingSessionRaw[] = [];
  let batch: QQMessageRecord[] = [];
  let index = 1;
  let date = "";
  for (const m of messages.filter(m => m.groupId === groupId).sort((a, b) => a.timestamp - b.timestamp)) {
    const day = localDate(m.timestamp);
    if (batch.length && (day !== date || m.timestamp - batch.at(-1)!.timestamp > gapMinutes * 60)) {
      sessions.push(makeSession(batch, groupId, groupName, index));
      index = day === date ? index + 1 : 1;
      batch = [];
    }
    batch.push(m);
    date = day;
  }
  if (batch.length) sessions.push(makeSession(batch, groupId, groupName, index));
  return sessions;
}

export function mergeSessions(sessions: readonly MeetingSessionRaw[], sessionIds: readonly string[]) {
  const ids = new Set(sessionIds);
  const selected = sessions.filter(s => ids.has(s.sessionId));
  const first = selected[0];
  if (selected.length < 2 || selected.length !== ids.size ||
      selected.some(s => s.groupId !== first.groupId || s.date !== first.date))
    throw new Error("请选择同一天同一群的多个有效会话");
  const messages = selected.flatMap(s => s.messages).sort((a, b) => a.timestamp - b.timestamp);
  const merged = makeSession(messages, first.groupId, first.groupName, first.index);
  return sessions.filter(s => s === first || !ids.has(s.sessionId)).map(s => s === first ? merged : s);
}

export function splitSessionAt(session: MeetingSessionRaw, splitIndex: number): [MeetingSessionRaw, MeetingSessionRaw] {
  const { messages, groupId, groupName, index } = session;
  if (!Number.isInteger(splitIndex) || splitIndex <= 0 || splitIndex >= messages.length)
    throw new RangeError("拆分后两个会话都需要包含消息");
  return [
    makeSession(messages.slice(0, splitIndex), groupId, groupName, index),
    makeSession(messages.slice(splitIndex), groupId, groupName, index + 1),
  ];
}

type HistoryClient = Pick<SnowLumaClient, "getStatus" | "resolveTargetGroupId" | "getGroupMsgHistory">;

export async function syncQQRawData(config: AppConfig, db: MeetSyncDb,
  client: HistoryClient = new SnowLumaClient(config)): Promise<SyncRawResult["qq"]> {
  const status = await client.getStatus().catch(() => undefined);
  if (!status || status.good === false || status.online === false) {
    return { online: false, backfilledCount: 0, newSessions: [],
      warning: "QQ 小号已登出或 SnowLuma 未连接，请打开 SnowLuma WebUI 点击重新登录后重试。" };
  }
  const { qqTargetGroupName: name, qqTargetGroupId, rawQqDir } = config;
  const groupId = await client.resolveTargetGroupId(name, qqTargetGroupId);
  const previous = db.getSyncState("qq_target_group_id");
  const cursorKey = "qq_backfill_cursor_seq";
  if (previous && previous !== groupId) {
    db.setSyncState("qq_last_synced_ts", "0");
    db.setSyncState(cursorKey, "");
  }
  db.setSyncState("qq_target_group_id", groupId);
  const watermark = Number(db.getSyncState("qq_last_synced_ts") ?? 0);
  let backfilledCount = 0;
  let cursor: string | number | undefined = db.getSyncState(cursorKey) || undefined;
  // Live collection may have newer messages beyond a second offline gap.
  const newestKey = "qq_backfill_newest_ts";
  let newest = cursor ? Number(db.getSyncState(newestKey) ?? watermark) : watermark;
  let backfillComplete = false;
  for (let page = 0; page < 10; page++) {
    const history = await client.getGroupMsgHistory(groupId, cursor, 100);
    const sorted = history.filter(m => m.group_id == null || String(m.group_id) === groupId)
      .sort((a, b) => a.time - b.time || Number(a.message_seq ?? 0) - Number(b.message_seq ?? 0));
    if (!sorted.length) {
      backfillComplete = history.length === 0;
      break;
    }
    // Include the watermark second because multiple messages may share it.
    newest = Math.max(newest, sorted.at(-1)!.time);
    const records = sorted.filter(m => m.time >= watermark)
      .map(m => toQQRecord(m, groupId)).filter(m => m !== undefined);
    backfilledCount += db.upsertQQMessages(records);
    const oldest = sorted[0];
    const next = oldest.message_seq ?? oldest.message_id;
    if (oldest.time < watermark) {
      backfillComplete = true;
      break;
    }
    if (next == null || String(next) === String(cursor)) break;
    cursor = next;
  }

  // Earlier pages can renumber sessions. Publish snapshots only once the gap is closed.
  if (!backfillComplete) {
    db.setSyncState(newestKey, String(newest));
    db.setSyncState(cursorKey, String(cursor ?? ""));
    return { online: true, groupId, backfilledCount, newSessions: [],
      warning: "较早的 QQ 离线消息尚未补拉完成，请再次点击同步以继续补拉。" };
  }
  const messages = db.getQQMessages({ groupId });
  const sessions = splitMessagesIntoSessions(messages, groupId, name, config.qqSessionGapMinutes);
  const newSessions: string[] = [];
  mkdirSync(rawQqDir, { recursive: true });
  for (const session of sessions) {
    const path = join(rawQqDir, session.sessionId + ".json");
    if (existsSync(path)) {
      const old: MeetingSessionRaw = JSON.parse(readFileSync(path, "utf8"));
      // Only the session containing the previous high-water mark is still open.
      if (old.groupId === groupId && old.messages.at(-1)!.timestamp < watermark) continue;
      const ids = new Set(session.messages.map(m => m.messageId));
      // A fresh local buffer can contain less history than the shared snapshot.
      if (old.groupId !== groupId || old.messages.some(m => !ids.has(m.messageId))) {
        throw new Error("本地消息与已有会话不匹配，已保留原文件 " + path);
      }
      if (old.messages.length === ids.size) continue;
    }
    writeFileSync(path, JSON.stringify(session, null, 2) + "\n");
    newSessions.push(session.sessionId);
  }
  db.setSyncState("qq_last_synced_ts", String(Math.max(watermark, newest)));
  db.setSyncState(cursorKey, "");
  return { online: true, groupId, backfilledCount, newSessions };
}
