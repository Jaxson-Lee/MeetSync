import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import matter from "gray-matter";
import type { AppConfig, HtmlArtifactMeta, MeetingRecord, TodoItem, YuqueNoteRecord } from "./types.js";

export const toPosixPath = (p: string) => p.replaceAll("\\", "/");

export function toRelativePosixPath(fromFileOrDir: string, targetPath: string): string {
  const from = toPosixPath(fromFileOrDir);
  const isFile = statSync(from, { throwIfNoEntry: false })?.isFile() ?? Boolean(extname(from));
  return toPosixPath(relative(isFile ? dirname(from) : from, toPosixPath(targetPath)));
}

export function sanitizeFilename(input: string): string {
  const name = Array.from(input.trim().replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_"))
    .slice(0, 120).join("").replace(/[. ]+$/, "") || "_";
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name) ? "_" + name : name;
}

export function readMarkdownFile(filePath: string) {
  const text = readFileSync(filePath, "utf8");
  // Repository files are data. Never enable gray-matter's JavaScript evaluator.
  const reject = () => { throw new Error("Unsupported frontmatter: " + filePath); };
  const { data, content } = matter(text, { engines: { js: reject, javascript: reject } });
  return { frontmatter: data, body: content };
}

export function writeMarkdownFile(filePath: string, frontmatter: Record<string, unknown>, body: string) {
  mkdirSync(dirname(filePath), { recursive: true });
  const reject = () => { throw new Error("Unsupported frontmatter"); };
  // stringify adds a newline even for empty content and omits empty YAML.
  const header = matter.stringify("", frontmatter, { engines: { js: reject, javascript: reject } }).slice(0, -1);
  writeFileSync(filePath, (header || "---\n{}\n---\n") + body);
}

export function mergeRelatedTodos(ids: string[], latest: unknown) {
  return [...new Set([...ids, ...(Array.isArray(latest) ? latest.map(String) : [])])];
}

function files(dir: string, pattern: RegExp, child?: string): string[] {
  if (!statSync(dir, { throwIfNoEntry: false })) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => pattern.test(entry.name) && (child ? entry.isDirectory() : entry.isFile()))
    .map(entry => child ? join(dir, entry.name, child) : join(dir, entry.name))
    .filter(path => statSync(path, { throwIfNoEntry: false })?.isFile())
    .sort();
}

const list = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];
const date = (value: unknown) => value instanceof Date ? value.toISOString() : String(value ?? "");

export function loadTodos(config: AppConfig): TodoItem[] {
  return files(config.todosDir, /^TODO-.*\.md$/).map(filePath => {
    const { frontmatter: f, body } = readMarkdownFile(filePath);
    const id = String(f.id ?? basename(filePath, ".md"));
    const status = f.status ?? "todo";
    if (!["todo", "in_progress", "blocked", "done"].includes(status)) {
      throw new Error("Invalid TODO status in " + filePath);
    }
    return {
      id, title: String(f.title ?? id), status, owners: list(f.owners),
      sourceMeetings: list(f.sourceMeetings), relatedNotes: list(f.relatedNotes),
      htmlArtifacts: list(f.htmlArtifacts), updatedAt: date(f.updatedAt), body, filePath,
    };
  });
}

export function loadMeetings(config: AppConfig): MeetingRecord[] {
  return files(config.meetingsDir, /\.md$/).map(filePath => {
    const { frontmatter: f, body } = readMarkdownFile(filePath);
    const id = String(f.id ?? f.sessionId ?? basename(filePath, ".md"));
    return {
      id, title: String(f.title ?? id),
      date: date(f.date ?? basename(filePath).match(/^\d{4}-\d{2}-\d{2}/)?.[0]).slice(0, 10),
      relatedTodos: list(f.relatedTodos), body, filePath,
    };
  });
}

export function loadYuqueNotes(config: AppConfig): YuqueNoteRecord[] {
  return files(config.notesDir, /.*/, "index.md").map(markdownPath => {
    const { frontmatter: f } = readMarkdownFile(markdownPath);
    const localDir = dirname(markdownPath);
    const noteId = String(f.noteId ?? f.id ?? basename(localDir));
    return {
      noteId, title: String(f.title ?? noteId), tags: list(f.tags),
      createdAt: date(f.createdAt), updatedAt: date(f.updatedAt),
      sourceUrl: String(f.sourceUrl ?? ""), localDir, markdownPath,
      assets: list(f.assets), whiteboards: list(f.whiteboards), htmlLinks: list(f.htmlLinks),
      relatedTodos: list(f.relatedTodos), contentHash: String(f.contentHash ?? ""),
    };
  });
}

export function loadHtmlArtifacts(config: AppConfig): HtmlArtifactMeta[] {
  return files(config.htmlArtifactsDir, /.*/, "meta.json").map(path => {
    const meta = JSON.parse(readFileSync(path, "utf8"));
    const dir = dirname(path);
    const slug = meta.slug ?? basename(dir);
    // Mirrors may store either repository-relative paths or names local to meta.json.
    const assetPath = (value: string) => {
      const normalized = toPosixPath(value);
      const prefix = toPosixPath(relative(config.repoRoot, dir)) + "/";
      return resolve(normalized.startsWith(prefix) ? config.repoRoot : dir, normalized);
    };
    return {
      sourceUrl: "", title: slug, capturedAt: "", sourceNoteIds: [], sizeBytes: 0,
      ...meta, slug,
      indexPath: assetPath(meta.indexPath || "index.html"),
      previewPath: assetPath(meta.previewPath || "preview.png"),
    };
  });
}

export function nextTodoId(existingIds: Iterable<string>): string {
  let max = 0;
  for (const id of existingIds) {
    const match = /^TODO-(\d+)$/.exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return "TODO-" + String(max + 1).padStart(3, "0");
}
