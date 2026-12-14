import WebSocket from "ws";
import type { AppConfig } from "../../core/types.js";
import type { MeetSyncDb } from "../../core/db.js";
import { SnowLumaClient, toQQRecord } from "./client.js";

export class QQRealtimeCollector {
  private socket?: WebSocket;
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private running = false;
  private delay = 1000;
  private state = {
    wsConnected: false,
    resolvedGroupId: undefined as string | undefined,
    lastMessageAt: undefined as number | undefined,
    lastError: undefined as string | undefined,
  };

  constructor(
    private readonly config: AppConfig,
    private readonly db: MeetSyncDb,
    private readonly client: Pick<SnowLumaClient, "resolveTargetGroupId"> = new SnowLumaClient(config),
  ) {}

  getState() { return { ...this.state }; }

  async start() {
    if (this.running) return;
    this.running = true;
    await this.connect(++this.generation);
  }

  stop() {
    this.running = false;
    this.generation++;
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.state.wsConnected = false;
    this.delay = 1000;
  }

  private retry(generation: number) {
    if (generation !== this.generation) return;
    this.state.wsConnected = false;
    this.timer = setTimeout(() => void this.connect(generation), this.delay);
    this.delay = Math.min(60000, this.delay * 2);
  }

  private async connect(generation: number) {
    const { qqTargetGroupName, qqTargetGroupId, snowlumaWsUrl, snowlumaToken } = this.config;
    try {
      const id = await this.client.resolveTargetGroupId(qqTargetGroupName, qqTargetGroupId);
      if (generation !== this.generation) return;
      this.state.resolvedGroupId = id;
      const url = new URL(snowlumaWsUrl);
      if (snowlumaToken) url.searchParams.set("access_token", snowlumaToken);
      const ws = new WebSocket(url, {
        handshakeTimeout: 10000,
        headers: snowlumaToken ? { Authorization: "Bearer " + snowlumaToken } : {},
      });
      this.socket = ws;
      ws.on("open", () => {
        if (ws !== this.socket) return;
        this.state.wsConnected = true;
        this.state.lastError = undefined;
        this.delay = 1000;
      });
      ws.on("message", data => {
        if (ws !== this.socket) return;
        try {
          const event = JSON.parse(data.toString());
          if (event.post_type !== "message" || event.message_type !== "group" ||
              String(event.group_id) !== id) return;
          const record = toQQRecord(event, id);
          if (!record) return;
          this.db.upsertQQMessages([record]);
          this.state.lastMessageAt = record.timestamp;
          this.state.lastError = undefined;
        } catch {
          this.state.lastError = "解析或保存 QQ 消息失败";
        }
      });
      ws.on("error", () => {
        if (ws === this.socket) this.state.lastError = "SnowLuma WebSocket 连接异常";
      });
      ws.on("close", () => {
        if (ws !== this.socket) return;
        this.socket = undefined;
        this.state.lastError ??= "SnowLuma WebSocket 已断开";
        this.retry(generation);
      });
    } catch {
      if (generation !== this.generation) return;
      this.state.lastError = "解析目标群或连接 SnowLuma 失败";
      this.retry(generation);
    }
  }
}
