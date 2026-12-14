import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AppConfig, HtmlArtifactMeta, QQMessageRecord, YuqueNoteRecord } from "./types.js";

export interface QQMessageQuery {
  groupId?: string;
  sinceTimestamp?: number;
  untilTimestamp?: number;
}

export class MeetSyncDb {
  private readonly db: DatabaseSync;

  constructor({ dbPath }: Pick<AppConfig, "dbPath">) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS qq_messages (
        message_id TEXT PRIMARY KEY, group_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS qq_group_time ON qq_messages(group_id, timestamp);
      CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS yuque_notes (note_id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS html_artifacts (slug TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
    `);
  }

  upsertQQMessages(messages: readonly QQMessageRecord[]): number {
    const insert = this.db.prepare(`
      INSERT INTO qq_messages(message_id, group_id, timestamp, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT(message_id) DO NOTHING
    `);
    let count = 0;
    this.db.exec("BEGIN");
    try {
      for (const m of messages) {
        count += Number(insert.run(m.messageId, m.groupId, m.timestamp, JSON.stringify(m)).changes);
      }
      this.db.exec("COMMIT");
      return count;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getQQMessages(options: QQMessageQuery = {}): QQMessageRecord[] {
    const filters: string[] = [];
    const args: (string | number)[] = [];
    for (const [condition, value] of [
      ["group_id = ?", options.groupId],
      ["timestamp >= ?", options.sinceTimestamp],
      ["timestamp <= ?", options.untilTimestamp],
    ] as const) {
      if (value !== undefined) {
        filters.push(condition);
        args.push(value);
      }
    }
    const where = filters.length ? "WHERE " + filters.join(" AND ") : "";
    return this.db.prepare(`SELECT payload FROM qq_messages ${where} ORDER BY timestamp, message_id`)
      .all(...args).map(row => JSON.parse(String(row.payload)));
  }

  getLatestQQMessageTimestamp(groupId: string): number | undefined {
    const row = this.db.prepare(
      "SELECT timestamp FROM qq_messages WHERE group_id = ? ORDER BY timestamp DESC LIMIT 1",
    ).get(groupId);
    return row && Number(row.timestamp);
  }

  getSyncState(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key);
    return row && String(row.value);
  }

  setSyncState(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO sync_state(key, value) VALUES (?, ?)").run(key, value);
  }

  upsertYuqueNote(record: YuqueNoteRecord): void {
    this.db.prepare("INSERT OR REPLACE INTO yuque_notes(note_id, payload) VALUES (?, ?)")
      .run(record.noteId, JSON.stringify(record));
  }

  getYuqueNote(noteId: string): YuqueNoteRecord | undefined {
    const row = this.db.prepare("SELECT payload FROM yuque_notes WHERE note_id = ?").get(noteId);
    return row && JSON.parse(String(row.payload));
  }

  listYuqueNotes(): YuqueNoteRecord[] {
    return this.db.prepare("SELECT payload FROM yuque_notes ORDER BY note_id")
      .all().map(row => JSON.parse(String(row.payload)));
  }

  upsertHtmlArtifact(meta: HtmlArtifactMeta): void {
    this.db.prepare("INSERT OR REPLACE INTO html_artifacts(slug, payload) VALUES (?, ?)")
      .run(meta.slug, JSON.stringify(meta));
  }

  listHtmlArtifacts(): HtmlArtifactMeta[] {
    return this.db.prepare("SELECT payload FROM html_artifacts ORDER BY slug")
      .all().map(row => JSON.parse(String(row.payload)));
  }

  close(): void {
    this.db.close();
  }
}
