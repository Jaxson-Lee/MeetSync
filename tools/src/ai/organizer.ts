import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { load } from "cheerio";
import { rebuildBoards } from "../core/board.js";
import {
  loadHtmlArtifacts, loadMeetings, loadTodos, loadYuqueNotes, nextTodoId, readMarkdownFile,
  mergeRelatedTodos, sanitizeFilename, toRelativePosixPath, writeMarkdownFile,
} from "../core/markdown.js";
import type { AiOrganizeResult, AppConfig, MeetingSessionRaw } from "../core/types.js";
import { aiOrganizationPlanSchema, DeepSeekClient, type DeepSeekClientLike } from "./deepseek.js";
import { getDiffPreview, safePullRebase } from "./git-guard.js";

const now = () => new Date().toISOString();
const union = (...lists: string[][]) => [...new Set(lists.flat())];
const href = (from: string, to: string) => toRelativePosixPath(from, to)
  .replace(/[\s%#?()<>]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const label = (text: string) => text.replace(/[\r\n]+/g, " ").replace(/[\\[\]]/g, "\\$&");

function excerpt(root: string, path: string) {
  if (basename(path) !== "index.html" || !existsSync(path)) return "";
  const local = relative(realpathSync(root), realpathSync(path));
  if (isAbsolute(local) || local.startsWith(".." + sep)) return "";
  const $ = load(readFileSync(path, "utf8"));
  $("script,style,noscript,template").remove();
  return $("body").text().replace(/\s+/g, " ").trim().slice(0, 1500);
}

function transcript(session: MeetingSessionRaw) {
  const log = session.messages.map(m => {
    const date = new Date(m.timestamp < 1e12 ? m.timestamp * 1000 : m.timestamp);
    const time = date.toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" });
    return `[${time}] ${m.senderName}：${m.text}`;
  }).join("\n");
  const fence = "`".repeat(Math.max(3, ...Array.from(log.matchAll(/`+/g), m => m[0].length + 1)));
  return ["<details><summary>原始 QQ「项目群」发言记录（溯源）</summary>", "",
    fence + "text", log, fence, "", "</details>"].join("\n");
}

function requireRef<T>(items: Map<string, T>, id: string): T {
  const item = items.get(id);
  if (!item) throw new Error("整理结果引用了未知记录，已停止写入：" + id);
  return item;
}

export async function organizeWithAI(config: AppConfig, options: {
  client?: DeepSeekClientLike; skipPull?: boolean; force?: boolean;
} = {}): Promise<AiOrganizeResult> {
  const result: AiOrganizeResult = {
    startedAt: now(), finishedAt: "", processedSessions: [], meetingsWritten: [],
    todosCreated: [], todosUpdated: [], notesLinked: [], gitDiffStat: "", warnings: [],
  };
  function finish(warning?: string) {
    if (warning) result.warnings.push(warning);
    result.finishedAt = now();
    return result;
  }
  if (!options.skipPull) {
    const pull = await safePullRebase(config);
    if (!pull.ok) return finish(pull.warning);
  }

  const raw = (existsSync(config.rawQqDir) ? readdirSync(config.rawQqDir, { withFileTypes: true }) : [])
    .filter(f => f.isFile() && f.name.endsWith(".json"))
    .map(f => {
      const path = join(config.rawQqDir, f.name);
      const text = readFileSync(path, "utf8");
      return { path, text, session: JSON.parse(text) as MeetingSessionRaw };
    }).filter(r => options.force || r.session.processed !== true)
    .sort((a, b) => a.session.startedAt.localeCompare(b.session.startedAt));
  if (!raw.length && !options.force) return finish("暂无未处理的 QQ 会议记录。");

  const sessions = new Map(raw.map(r => [r.session.sessionId, r.session]));
  const todos = new Map(loadTodos(config).map(t => [t.id, t]));
  const notes = new Map(loadYuqueNotes(config).map(n => [n.noteId, n]));
  const artifacts = new Map(loadHtmlArtifacts(config).map(a => [a.slug, a]));
  const meetings = new Map(loadMeetings(config).map(m => [m.id, m]));
  const client = options.client ?? new DeepSeekClient(config);
  const plan = aiOrganizationPlanSchema.parse(await client.organize({
    sessions: raw.map(({ session: s }) => ({
      sessionId: s.sessionId, date: s.date,
      messages: s.messages.map(({ senderName, timestamp, text }) => ({ senderName, timestamp, text })),
    })),
    todos: [...todos.values()].map(({ filePath, ...t }) => t),
    notes: [...notes.values()].map(({ noteId, title, tags, relatedTodos, markdownPath }) => ({
      noteId, title, tags, relatedTodos, excerpt: readMarkdownFile(markdownPath).body.slice(0, 3000),
    })),
    artifacts: [...artifacts.values()].map(({ slug, title, sourceNoteIds, indexPath }) => ({
      slug, title, sourceNoteIds, excerpt: excerpt(config.htmlArtifactsDir, indexPath),
    })),
    nextTodoId: nextTodoId(todos.keys()),
  }));

  // Resolve the entire graph before writing any files.
  if (sessions.size !== raw.length || plan.meetings.length !== raw.length ||
      new Set(plan.meetings.map(m => m.sessionId)).size !== raw.length) {
    throw new Error("会议场次遗漏或重复，已停止写入。");
  }
  const paths = new Set<string>();
  for (const m of plan.meetings) {
    const id = m.sessionId;
    if (requireRef(sessions, id).date !== m.date) throw new Error("会议日期不匹配：" + id);
    const prior = meetings.get(id);
    const base = join(config.meetingsDir, m.date + "-" + sanitizeFilename(m.title));
    let filePath = prior?.filePath ?? base + ".md";
    for (let i = 2; !prior && (existsSync(filePath) || paths.has(filePath.toLowerCase())); i++) {
      filePath = base + "-" + i + ".md";
    }
    paths.add(filePath.toLowerCase());
    meetings.set(id, { id, title: m.title, date: m.date, filePath, body: "", relatedTodos: prior?.relatedTodos ?? [] });
  }

  const changed = new Set<string>();
  const linked = new Set<string>();
  const additions = new Map<string, string[]>();
  function linkNote(id: string, noteId: string, takeaway = "") {
    const note = requireRef(notes, noteId);
    const todo = requireRef(todos, id);
    todo.relatedNotes = union(todo.relatedNotes, [noteId]);
    note.relatedTodos = union(note.relatedTodos, [id]);
    linked.add(noteId);
    changed.add(id);
    const link = `- [${label(note.title)}](${href(todo.filePath, note.markdownPath)})`;
    const line = link + (takeaway ? "：" + takeaway : "");
    const lines = additions.get(id) ?? [];
    if (takeaway) {
      const plain = lines.indexOf(link);
      if (plain >= 0) lines.splice(plain, 1);
    }
    additions.set(id, union(lines, [line]));
  }

  for (const change of plan.todoChanges) {
    const create = change.action === "create";
    const id = create ? nextTodoId(todos.keys()) : change.id!;
    if (changed.has(id)) throw new Error("任务变更重复：" + id);
    if (create) {
      const filePath = join(config.todosDir, id + "-" + sanitizeFilename(change.title) + ".md");
      if (existsSync(filePath)) throw new Error("任务文件已存在：" + id);
      todos.set(id, { id, filePath, title: change.title, status: change.status, owners: [],
        sourceMeetings: [], relatedNotes: [], htmlArtifacts: [], updatedAt: "", body: "# " + id + " " + change.title });
      result.todosCreated.push(id);
    }
    const todo = requireRef(todos, id);
    changed.add(id);
    todo.title = change.title;
    todo.status = change.status;
    todo.owners = change.owners;
    todo.sourceMeetings = union(todo.sourceMeetings, change.sourceMeetingRefs);
    todo.htmlArtifacts = union(todo.htmlArtifacts, change.htmlArtifactSlugs);
    const lines: string[] = [];
    additions.set(id, lines);
    if (change.progressNote) lines.push(change.progressNote, "");
    for (const ref of change.sourceMeetingRefs) {
      const m = requireRef(meetings, ref);
      m.relatedTodos = union(m.relatedTodos, [id]);
      lines.push(`- 来源会议 [${label(m.title)}](${href(todo.filePath, m.filePath)})`);
    }
    for (const slug of change.htmlArtifactSlugs) {
      const a = requireRef(artifacts, slug);
      const online = a.publicUrl || a.sourceUrl;
      const url = /^https?:\/\//i.test(online) ? " · [在线](<" + online + ">)" : "";
      lines.push(`- ${label(a.title)}${url} · [离线](${href(todo.filePath, a.indexPath)})`,
        `  ![预览](${href(todo.filePath, a.previewPath)})`);
    }
    for (const noteId of change.relatedNoteIds) linkNote(id, noteId);
  }
  for (const n of plan.noteLinks) {
    for (const id of n.todoIds) linkNote(id, n.noteId, n.researchTakeaway);
  }

  for (const r of raw) {
    if (readFileSync(r.path, "utf8") !== r.text) throw new Error("整理期间 QQ 记录发生变化，请重试。");
  }
  for (const m of plan.meetings) {
    const { id, filePath, relatedTodos } = requireRef(meetings, m.sessionId);
    const section = (heading: string, items: string[]) =>
      "## " + heading + "\n\n" + (items.map(item => "- " + item).join("\n") || "暂无记录");
    const summary = ["# " + m.title, "## 会议摘要\n\n" + m.summary, section("讨论要点", m.discussions),
      section("决策", m.decisions), section("风险", m.risks), section("行动项", m.actionItems),
      transcript(requireRef(sessions, id))].join("\n\n");
    const start = "<!-- AUTO:SUMMARY_START -->";
    const end = "<!-- AUTO:SUMMARY_END -->";
    const block = [start, summary.replaceAll("<!-- AUTO:SUMMARY_", "&lt;!-- AUTO:SUMMARY_"), end].join("\n");
    const prior = existsSync(filePath) ? readMarkdownFile(filePath) : undefined;
    const old = prior?.body ?? "";
    const left = old.indexOf(start), right = old.indexOf(end);
    // Unmarked legacy content may contain manual changes. Keep it intact.
    let body = block + "\n\n" + (old || "## 人工补充\n");
    if (left >= 0 || right >= 0) {
      if (left < 0 || right < left || left !== old.lastIndexOf(start) || right !== old.lastIndexOf(end)) {
        throw new Error("会议自动摘要标记异常：" + id);
      }
      body = old.slice(0, left) + block + old.slice(right + end.length);
    }
    writeMarkdownFile(filePath, { ...prior?.frontmatter, id, sessionId: id, date: m.date, title: m.title,
      relatedTodos: mergeRelatedTodos(relatedTodos, prior?.frontmatter.relatedTodos) }, body);
    result.meetingsWritten.push(toRelativePosixPath(config.repoRoot, filePath));
  }
  for (const id of changed) {
    const { filePath, body, ...todo } = requireRef(todos, id);
    const prior = existsSync(filePath) ? readMarkdownFile(filePath) : undefined;
    if (prior) result.todosUpdated.push(id);
    const date = todo.sourceMeetings.map(ref => meetings.get(ref)?.date ?? "").sort().at(-1) || now().slice(0, 10);
    const progress = additions.get(id)!.join("\n");
    writeMarkdownFile(filePath, { ...prior?.frontmatter, ...todo, updatedAt: now() },
      (prior?.body ?? body) + "\n\n## " + date + " 进展\n\n" + progress);
  }
  for (const id of linked) {
    const { markdownPath, relatedTodos } = requireRef(notes, id);
    const { frontmatter, body } = readMarkdownFile(markdownPath);
    writeMarkdownFile(markdownPath, { ...frontmatter,
      relatedTodos: mergeRelatedTodos(relatedTodos, frontmatter.relatedTodos) }, body);
    result.notesLinked.push(id);
  }
  rebuildBoards(config);
  for (const { path, session } of raw) {
    writeFileSync(path, JSON.stringify({ ...session, processed: true }, null, 2) + "\n");
    result.processedSessions.push(session.sessionId);
  }
  try {
    result.gitDiffStat = (await getDiffPreview(config)).diffStat;
  } catch {
    result.warnings.push("无法获取 Git 差异统计，请手动检查变更。");
  }
  return finish();
}
