import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { rebuildBoards } from "../src/core/board.js";
import { loadConfig } from "../src/core/config.js";
import { MeetSyncDb } from "../src/core/db.js";
import {
  loadHtmlArtifacts, loadTodos, nextTodoId, readMarkdownFile, sanitizeFilename, toPosixPath,
  toRelativePosixPath, writeMarkdownFile,
} from "../src/core/markdown.js";
import type { AppConfig, HtmlArtifactMeta, QQMessageRecord, YuqueNoteRecord } from "../src/core/types.js";

let config: AppConfig;
let root: string;
let readme: string;
let board: string;
const read = (path: string) => readFileSync(path, "utf8");
const template = [
  "开头", "<!-- AUTO:MEETINGS_START -->", "旧会议", "<!-- AUTO:MEETINGS_END -->",
  "保留", "<!-- AUTO:TODOS_START -->", "旧任务", "<!-- AUTO:TODOS_END -->", "结尾",
].join("\r\n");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meetsync-"));
  config = loadConfig({ repoRoot: root, env: {} });
  readme = join(root, "README.md");
  board = join(config.todosDir, "BOARD.md");
  writeFileSync(readme, template);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it("resolves repository paths and defaults without an env file", () => {
  expect(config).toMatchObject({
    repoRoot: root, meetingsDir: join(root, "meetings"), todosDir: join(root, "todos"),
    notesDir: join(root, "notes"), htmlArtifactsDir: join(root, "artifacts", "html"),
    rawQqDir: join(root, "raw", "qq"), rawYuqueDir: join(root, "raw", "yuque"),
    localDir: join(root, ".local"), dbPath: join(root, ".local", "buffer.db"),
    yuqueProfileDir: join(root, ".local", "yuque-profile"),
    consolePort: 3456, qqSessionGapMinutes: 120, qqTargetGroupName: "项目群", deepseekApiKey: "",
  });
});

it("parses all settings with explicit options taking priority over env and file", () => {
  mkdirSync(join(root, "tools"));
  writeFileSync(join(root, "tools", ".env"), [
    "CONSOLE_PORT=4444", "SNOWLUMA_WS_URL=ws://example", "SNOWLUMA_HTTP_URL=http://example",
    "SNOWLUMA_TOKEN=test", "SNOWLUMA_WEBUI_URL=http://ui", "QQ_TARGET_GROUP_NAME=测试",
    "QQ_TARGET_GROUP_ID=001", "QQ_SESSION_GAP_MINUTES=45", "YUQUE_NOTES_URL=https://notes",
    "HTML_ARCHIVE_ALLOWLIST=*.example, , localhost", "GITHUB_PAGES_HTML_BASE_URL=https://pages",
    "DEEPSEEK_BASE_URL=https://api", "DEEPSEEK_API_KEY=example", "DEEPSEEK_MODEL=file",
  ].join("\n"));
  expect(loadConfig({ repoRoot: root, env: { CONSOLE_PORT: "5555", DEEPSEEK_MODEL: "env" },
    deepseekModel: "override", localDir: "cache" })).toMatchObject({
    consolePort: 5555, snowlumaWsUrl: "ws://example", snowlumaHttpUrl: "http://example",
    snowlumaToken: "test", snowlumaWebuiUrl: "http://ui", qqTargetGroupName: "测试",
    qqTargetGroupId: "001", qqSessionGapMinutes: 45, yuqueNotesUrl: "https://notes",
    htmlArchiveAllowlist: ["*.example", "localhost"], githubPagesHtmlBaseUrl: "https://pages",
    deepseekBaseUrl: "https://api", deepseekApiKey: "example", deepseekModel: "override",
    dbPath: join(root, "cache", "buffer.db"),
  });
  expect(loadConfig({ repoRoot: root, env: {
    CONSOLE_PORT: "70000", QQ_SESSION_GAP_MINUTES: "-1", HTML_ARCHIVE_ALLOWLIST: "",
  } })).toMatchObject({ consolePort: 3456, qqSessionGapMinutes: 120, htmlArchiveAllowlist: [] });
});

const message = (messageId: string, timestamp: number, groupId = "a"): QQMessageRecord => ({
  messageId, timestamp, groupId, senderId: "01", senderName: "小李", text: "讨论",
  rawSegments: [{ type: "text", data: { text: "讨论" } }],
});

it("deduplicates across batches and filters inclusive chronological ranges", () => {
  const db = new MeetSyncDb(config);
  try {
    const first = message("1", 0);
    const last = message("2", 10);
    const other = message("3", 5, "b");
    expect(db.getLatestQQMessageTimestamp("a")).toBeUndefined();
    expect(db.upsertQQMessages([last, first, first, other])).toBe(3);
    expect(db.upsertQQMessages([message("1", 20)])).toBe(0);
    expect(db.getQQMessages()).toEqual([first, other, last]);
    expect(db.getQQMessages({ groupId: "a", sinceTimestamp: 1, untilTimestamp: 10 })).toEqual([last]);
    expect(db.getQQMessages({ untilTimestamp: 0 })).toEqual([first]);
    expect(db.getLatestQQMessageTimestamp("a")).toBe(10);
    expect(db.getLatestQQMessageTimestamp("b")).toBe(5);
    expect(() => db.upsertQQMessages([message("4", 11), { ...message("5", 12), rawSegments: [1n] }])).toThrow();
    expect(db.getQQMessages()).toHaveLength(3);
  } finally {
    db.close();
  }
});

const note: YuqueNoteRecord = {
  noteId: "n1", title: "调研", tags: ["测试"], createdAt: "2026-02-01", updatedAt: "2026-02-02",
  sourceUrl: "https://notes", localDir: "notes/调研", markdownPath: "notes/调研/index.md",
  assets: ["a.png"], whiteboards: ["b.svg"], htmlLinks: ["report"], relatedTodos: ["TODO-001"],
  contentHash: "abc",
};
const artifact: HtmlArtifactMeta = {
  slug: "report", title: "报告", sourceUrl: "https://example", capturedAt: "2026-02-01",
  sourceNoteIds: ["n1"], indexPath: "index.html", previewPath: "preview.png",
  sizeBytes: 100, hasDynamicApiWarning: true, publicUrl: "https://pages/report",
};

it("persists state, note and artifact replacements across reopening", () => {
  const db = new MeetSyncDb(config);
  try {
    expect(db.getSyncState("cursor")).toBeUndefined();
    expect(db.getYuqueNote("n1")).toBeUndefined();
    db.setSyncState("cursor", "1");
    db.setSyncState("cursor", "2");
    db.upsertYuqueNote({ ...note, title: "旧" });
    db.upsertYuqueNote(note);
    db.upsertHtmlArtifact({ ...artifact, sizeBytes: 1 });
    db.upsertHtmlArtifact(artifact);
  } finally {
    db.close();
  }
  const reopened = new MeetSyncDb(config);
  try {
    expect(reopened.getSyncState("cursor")).toBe("2");
    expect(reopened.getYuqueNote("n1")).toEqual(note);
    expect(reopened.listYuqueNotes()).toEqual([note]);
    expect(reopened.listHtmlArtifacts()).toEqual([artifact]);
  } finally {
    reopened.close();
  }
});

it.each(["js", "javascript"])("keeps %s fences inert even with empty metadata", language => {
  const path = join(config.notesDir, "plain.md");
  const body = "---" + language + "\n(() => { throw Error('executed') })()\n---\nverbatim";
  for (const frontmatter of [{}, { title: "test" }]) {
    writeMarkdownFile(path, frontmatter, body);
    expect(readMarkdownFile(path)).toEqual({ frontmatter, body });
  }
});

it("round trips YAML and normalizes file and directory links", () => {
  const path = join(config.notesDir, "测试", "index.md");
  const frontmatter = { title: "会议: 测试", owners: ["甲", "乙"] };
  writeMarkdownFile(path, frontmatter, "# 正文\n");
  expect(readMarkdownFile(path)).toEqual({ frontmatter, body: "# 正文\n" });
  expect(toPosixPath("a\\b\\c")).toBe("a/b/c");
  expect(toRelativePosixPath(board, path)).toBe("../notes/测试/index.md");
  expect(toRelativePosixPath(config.todosDir, path)).toBe("../notes/测试/index.md");
  writeFileSync(path, "---js\n({title: 'invalid'})\n---\n");
  expect(() => readMarkdownFile(path)).toThrow();
});

it("handles Windows device names, unsafe characters and ID gaps", () => {
  expect(sanitizeFilename(" 中文A1:<>/\\|?*... ")).toBe("中文A1_");
  expect(sanitizeFilename("CON.txt")).toBe("_CON.txt");
  expect(sanitizeFilename("..")).toBe("_");
  expect(nextTodoId([])).toBe("TODO-001");
  expect(nextTodoId(["TODO-009", "TODO-001", "other999"])).toBe("TODO-010");
  expect(nextTodoId(["TODO-999"])).toBe("TODO-1000");
});

it("resolves repository-relative and nested artifact filenames", () => {
  const dir = join(config.htmlArtifactsDir, artifact.slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({
    ...artifact, indexPath: "artifacts\\html\\report\\offline.html", previewPath: "img/shot.png",
  }));
  expect(loadHtmlArtifacts(config)[0]).toMatchObject({
    indexPath: join(dir, "offline.html"), previewPath: join(dir, "img", "shot.png"),
  });
});

it("builds all groups and linked references, preserving manual text and CRLF", () => {
  writeMarkdownFile(join(config.meetingsDir, "会议.md"), { id: "m1", title: "例会", date: "2026-02-01" }, "");
  writeMarkdownFile(join(config.meetingsDir, "新.md"), { title: "新会议", date: "2026-03-01" }, "");
  writeMarkdownFile(join(root, note.markdownPath), { ...note }, "");
  const dir = join(config.htmlArtifactsDir, artifact.slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(artifact));
  for (const [i, status] of ["todo", "blocked", "in_progress", "done"].entries()) {
    writeMarkdownFile(join(config.todosDir, "TODO-00" + (i + 1) + ".md"), {
      title: "任务" + i, owners: ["甲", "乙"], status, sourceMeetings: ["m1"],
      relatedNotes: ["n1"], htmlArtifacts: ["report"],
    }, "");
  }
  rebuildBoards(config);
  const output = read(board);
  expect(output.match(/^## .+$/gm)).toEqual(["## 进行中", "## 阻塞", "## 待办", "## 已完成"]);
  for (const part of ["甲、乙", "(TODO-004.md)", "(../meetings/会议.md)",
    "(../notes/调研/index.md)", "(../artifacts/html/report/index.html)"]) {
    expect(output).toContain(part);
  }
  const home = read(readme);
  expect(home).toContain("(todos/TODO-001.md)");
  expect(home).not.toMatch(/TODO-004|旧会议|旧任务/);
  expect(home).toContain("<!-- AUTO:MEETINGS_END -->\r\n保留\r\n<!-- AUTO:TODOS_START -->");
  expect(home.indexOf("(meetings/新.md)")).toBeLessThan(home.indexOf("(meetings/会议.md)"));
  expect(loadTodos(config)).toHaveLength(4);
  rebuildBoards(config);
  expect(read(board)).toBe(output);
  expect(read(readme)).toBe(home);
});

it("supports empty directories and refuses malformed markers before writing", () => {
  rebuildBoards(config);
  expect(read(readme)).toContain("暂无活跃 TODO");
  writeFileSync(readme, "手写内容");
  writeFileSync(board, "保留");
  expect(() => rebuildBoards(config)).toThrow(/markers/);
  expect(read(readme)).toBe("手写内容");
  expect(read(board)).toBe("保留");
});
