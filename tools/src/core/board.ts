import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadHtmlArtifacts, loadMeetings, loadTodos, loadYuqueNotes, toRelativePosixPath,
} from "./markdown.js";
import type { AppConfig } from "./types.js";

const groups = {
  in_progress: "进行中",
  blocked: "阻塞",
  todo: "待办",
  done: "已完成",
} as const;

function label(value: string) {
  return value.replace(/[\r\n]+/g, " ").replaceAll("<", "&lt;").replace(/[\\[\]|]/g, "\\$&");
}

function link(from: string, title: string, path: string) {
  const href = toRelativePosixPath(from, path).replace(/[\s%#?()|<>]/g, c => encodeURIComponent(c)
    .replace("(", "%28").replace(")", "%29"));
  return `[${label(title)}](${href})`;
}

function replaceSection(text: string, key: string, lines: string[]) {
  const start = `<!-- AUTO:${key}_START -->`;
  const end = `<!-- AUTO:${key}_END -->`;
  const i = text.indexOf(start);
  const j = text.indexOf(end);
  if (i < 0 || j < i || i !== text.lastIndexOf(start) || j !== text.lastIndexOf(end)) {
    throw new Error("Invalid README markers for " + key);
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  return [text.slice(0, i + start.length), ...lines, text.slice(j)].join(newline);
}

export function rebuildBoards(config: AppConfig): void {
  const board = join(config.todosDir, "BOARD.md");
  const readme = join(config.repoRoot, "README.md");
  const todos = loadTodos(config);
  const meetings = loadMeetings(config).sort((a, b) => b.date.localeCompare(a.date));
  const meetingLinks = new Map(meetings.map(m => [m.id, link(board, m.title, m.filePath)]));
  const noteLinks = new Map(loadYuqueNotes(config).map(n => [n.noteId, link(board, n.title, n.markdownPath)]));
  const htmlLinks = new Map(loadHtmlArtifacts(config).map(a => [a.slug, link(board, a.title, a.indexPath)]));
  const refs = (ids: string[], links: Map<string, string>) =>
    ids.map(id => links.get(id) ?? label(id)).join("、") || "—";

  const lines = ["# TODO 看板", ""];
  const active: string[] = [];
  for (const [status, heading] of Object.entries(groups)) {
    lines.push("## " + heading, "");
    const items = todos.filter(t => t.status === status);
    if (!items.length) {
      lines.push("_暂无任务。_", "");
      continue;
    }
    lines.push("| TODO | 负责人 | 来源会议 | 相关小记 | HTML |", "| --- | --- | --- | --- | --- |");
    for (const t of items) {
      const title = t.id + " " + t.title;
      const owners = t.owners.map(label).join("、") || "未分配";
      const cells = [
        link(board, title, t.filePath), owners, refs(t.sourceMeetings, meetingLinks),
        refs(t.relatedNotes, noteLinks), refs(t.htmlArtifacts, htmlLinks),
      ];
      lines.push("| " + cells.join(" | ") + " |");
      if (status !== "done") active.push(`- ${heading} · ${link(readme, title, t.filePath)} · ${owners}`);
    }
    lines.push("");
  }

  const recent = meetings.map(m => `- ${label(m.date)} · ${link(readme, m.title, m.filePath)}`);
  const original = readFileSync(readme, "utf8");
  const updated = replaceSection(original, "MEETINGS", recent.length ? recent : ["_暂无会议纪要。_"]);
  const result = replaceSection(updated, "TODOS", active.length ? active : ["_暂无活跃 TODO。_"]);
  mkdirSync(config.todosDir, { recursive: true });
  writeFileSync(board, lines.join("\n"));
  if (original !== result) writeFileSync(readme, result);
}
