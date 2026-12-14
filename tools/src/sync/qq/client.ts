import type { AppConfig, QQMessageRecord } from "../../core/types.js";

type Id = number | string;
export interface OneBotMessage {
  message_id: Id;
  message_seq?: Id;
  group_id?: Id;
  time: number;
  user_id?: Id;
  sender?: { user_id?: Id; card?: string; nickname?: string };
  message?: unknown[] | string;
  raw_message?: string;
}

const labels = new Map(Object.entries({
  image: "图片", record: "语音", video: "视频", file: "文件", forward: "合并转发",
  share: "分享", location: "位置", json: "卡片", xml: "卡片", poke: "戳一戳",
}));

export function extractMessageText(rawMessage?: string, segments?: unknown[] | string): string {
  const raw = rawMessage || (typeof segments === "string" ? segments : "");
  if (!Array.isArray(segments)) return raw;
  return segments.map(segment => {
    const { type, data = {} } = (segment ?? {}) as { type?: string; data?: Record<string, string> };
    switch (type) {
      case "text": return data.text ?? "";
      case "at": return "@" + (data.qq === "all" ? "全体成员" : data.name || data.qq);
      case "reply": return "[回复 " + data.id + "]";
      case "face": return "[表情 " + data.id + "]";
      default: return "[" + (labels.get(type ?? "") ?? type ?? "消息") + "]";
    }
  }).join("") || raw;
}

export function toQQRecord(m: OneBotMessage, groupId: string): QQMessageRecord | undefined {
  if (!m || m.message_id == null || !Number.isSafeInteger(m.time) ||
      (m.group_id != null && String(m.group_id) !== groupId)) return;
  const senderId = String(m.user_id ?? m.sender?.user_id ?? "");
  return {
    groupId, senderId, messageId: String(m.message_id), timestamp: m.time,
    senderName: m.sender?.card || m.sender?.nickname || senderId,
    text: extractMessageText(m.raw_message, m.message),
    rawSegments: Array.isArray(m.message) ? m.message : [],
  };
}

export class SnowLumaClient {
  constructor(private readonly config: Pick<AppConfig, "snowlumaHttpUrl" | "snowlumaToken">) {}

  private async call<T>(action: string, params: object = {}): Promise<T> {
    const { snowlumaHttpUrl, snowlumaToken } = this.config;
    const response = await fetch(snowlumaHttpUrl.replace(/\/+$/, "") + "/" + action, {
      method: "POST", signal: AbortSignal.timeout(10000),
      headers: {
        "Content-Type": "application/json",
        ...(snowlumaToken && { Authorization: "Bearer " + snowlumaToken }),
      },
      body: JSON.stringify(params),
    });
    if (!response.ok) throw new Error(action + " HTTP " + response.status);
    const result = await response.json();
    if (result.status === "failed" || (result.retcode ?? 0) !== 0 || result.data == null)
      throw new Error(action + " 调用失败");
    return result.data;
  }

  async getStatus(): Promise<{ online?: boolean; good?: boolean }> {
    try {
      return await this.call("get_status");
    } catch {
      return { online: false, good: false };
    }
  }

  getGroupList() {
    return this.call<{ group_id: Id; group_name: string }[]>("get_group_list");
  }

  async resolveTargetGroupId(groupName: string, explicitGroupId?: Id): Promise<string> {
    const id = explicitGroupId?.toString().trim();
    if (id) return id;
    const matches = (await this.getGroupList()).filter(group => group.group_name === groupName);
    if (matches.length !== 1) throw new Error("无法唯一确定群聊 " + groupName + "，请配置 QQ_TARGET_GROUP_ID");
    return String(matches[0].group_id);
  }

  async getGroupMsgHistory(groupId: Id, messageSeq?: Id, count = 100) {
    const data = await this.call<OneBotMessage[] | { messages: OneBotMessage[] }>(
      "get_group_msg_history", { group_id: Number(groupId), message_seq: messageSeq, count },
    );
    return Array.isArray(data) ? data : data.messages;
  }
}
