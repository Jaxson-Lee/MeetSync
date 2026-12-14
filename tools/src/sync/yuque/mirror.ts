import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { load } from "cheerio";
import type { BrowserContext } from "playwright";
import TurndownService from "turndown";
import type { MeetSyncDb } from "../../core/db.js";
import {
  mergeRelatedTodos, readMarkdownFile, sanitizeFilename, toPosixPath, toRelativePosixPath, writeMarkdownFile,
} from "../../core/markdown.js";
import type { AppConfig, HtmlArtifactMeta, SyncRawResult } from "../../core/types.js";
import { checkYuqueLoginStatus, launchYuqueContext } from "./browser.js";
import { archiveHtmlPage, isArchivableHtmlUrl, publicSourceUrl } from "./html-archiver.js";
import { boardSelector, fetchYuqueNotes, renderBoard, type YuqueNote } from "./source.js";

// The CommonJS plugin ships without TypeScript declarations.
const { gfm } = createRequire(import.meta.url)("turndown-plugin-gfm");

export function computeNoteHash(payload: unknown) {
  return createHash("sha256").update(JSON.stringify(payload, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value,
  )).digest("hex");
}

export interface Whiteboard {
  html: string;
  svg?: string;
}

function prepare(html: string, base?: string) {
  const $ = load(html);
  const boards = $(boardSelector).filter((_, element) => !$(element).parents(boardSelector).length);
  const images = $("img").filter((_, element) => !$(element).closest(boardSelector).length);
  const links = new Set<string>();
  function absolute(value?: string) {
    if (!value) return;
    try {
      const url = new URL(value, base);
      if (/^https?:$/.test(url.protocol)) return url.href;
    } catch { /* Ignore malformed URLs. */ }
  }
  images.each((_, image) => {
    const src = absolute($(image).attr("data-src") || $(image).attr("src"));
    if (src) $(image).attr("src", src);
  });
  $("a[href]").each((_, anchor) => {
    const href = $(anchor).attr("href");
    if (href?.startsWith("#")) return;
    const url = absolute(href);
    if (url) {
      $(anchor).attr("href", url);
      if (!/(^|\.)yuque\.com$/i.test(new URL(url).hostname)) links.add(url);
    }
  });
  return { $, boards, images, links };
}

export function extractLinksAndAssets(html: string, base?: string) {
  const { $, boards, images, links } = prepare(html, base);
  const urls = images.toArray().map(img => $(img).attr("src") || "").filter(url => /^https?:\/\//i.test(url));
  const whiteboards: Whiteboard[] = boards.toArray().map(element => {
    const node = $(element);
    const svg = node.is("svg") ? node : node.find("svg").first();
    if (svg.length) svg.attr("xmlns", "http://www.w3.org/2000/svg");
    return { html: $.html(element), svg: svg.length ? $.xml(svg) : undefined };
  });
  return { images: [...new Set(urls)], whiteboards, links: [...links] };
}

export interface MarkdownContext {
  sourceUrl?: string;
  images?: ReadonlyMap<string, string>;
  whiteboards?: readonly string[];
  htmlArtifacts?: readonly HtmlArtifactMeta[];
  artifactsDir?: string;
}

function local(path: string) {
  return "./" + toPosixPath(path).replace(/^\.\//, "");
}

export function convertYuqueHtmlToMarkdown(html: string, context: MarkdownContext = {}) {
  const { $, boards, images } = prepare(html, context.sourceUrl);
  images.each((_, element) => {
    const path = context.images?.get($(element).attr("src") || "");
    if (path) $(element).attr("src", local(path)).removeAttr("title");
  });
  boards.each((i, board) => {
    const path = context.whiteboards?.[i];
    if (path) $(board).replaceWith($("<img>").attr({ src: local(path), alt: "白板 " + (i + 1) }));
  });
  $("script,style,noscript").remove();
  $("a[href],img[src]").each((_, element) => {
    const attr = element.tagName === "img" ? "src" : "href";
    const raw = $(element).attr(attr)!;
    if (/^https?:\/\//i.test(raw)) {
      const clean = publicSourceUrl(raw);
      if (attr === "href" && $(element).text() === raw) $(element).text(clean);
      $(element).attr(attr, clean);
    }
  });
  const converter = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  converter.use(gfm);
  const sections = [converter.turndown($("body").html() ?? "")];
  if (context.htmlArtifacts?.length) {
    sections.push("## 归档交互式 HTML 报告");
    for (const artifact of context.htmlArtifacts) {
      const dir = toPosixPath(context.artifactsDir ?? "../../artifacts/html") + "/" + artifact.slug;
      const title = artifact.title.replace(/[\r\n]+/g, " ").replace(/[[\]\\]/g, "\\$&");
      const online = publicSourceUrl(artifact.publicUrl || artifact.sourceUrl).replaceAll("(", "%28").replaceAll(")", "%29");
      sections.push("### " + title, "![" + title + " 预览](" + dir + "/preview.png)",
        "[在线查看](" + online + ") · [离线打开](" + dir + "/index.html)");
      if (artifact.hasDynamicApiWarning) sections.push("> 报告可能依赖在线接口，离线时部分功能可能不可用。");
    }
  }
  return sections.join("\n\n").trim() + "\n";
}

interface Asset {
  data: Uint8Array;
  extension: string;
}

export interface YuqueSyncDeps {
  checkLogin?: (config: AppConfig) => Promise<{ loggedIn: boolean; warning?: string }>;
  fetchNotes?: (config: AppConfig) => Promise<YuqueNote[]>;
  downloadImage?: (url: string) => Promise<Asset>;
  exportWhiteboard?: (board: Whiteboard, note: YuqueNote, index: number) => Promise<Asset>;
  archiveHtmlPage?: typeof archiveHtmlPage;
}

async function download(context: BrowserContext, url: string): Promise<Asset> {
  const response = await context.request.get(url, { maxRedirects: 0 });
  try {
    const mime = response.headers()["content-type"]?.split(";")[0].toLowerCase();
    if (!response.ok() || !mime?.startsWith("image/")) throw new Error("下载笔记图片失败");
    const extension = mime.slice(6).split("+")[0].replace(/^jpeg$/, "jpg");
    return { extension, data: await response.body() };
  } finally {
    await response.dispose();
  }
}

export async function syncYuqueNotes(
  config: AppConfig, db: MeetSyncDb, deps: YuqueSyncDeps = {},
): Promise<SyncRawResult["yuque"]> {
  const { loggedIn } = await (deps.checkLogin ?? checkYuqueLoginStatus)(config);
  const result: SyncRawResult["yuque"] = {
    loggedIn, syncedNotes: 0, skippedNotes: 0, whiteboardsExported: 0, htmlArchived: 0,
  };
  if (!loggedIn) return {
    ...result, warning: "语雀登录态未就绪或已过期，请在控制台点击「语雀扫码登录」后再同步。",
  };

  let browser: BrowserContext | undefined;
  const context = async () => browser ??= await launchYuqueContext(config, { headless: true });
  try {
    const notes = deps.fetchNotes ? await deps.fetchNotes(config) : await fetchYuqueNotes(config, await context());
    for (const note of notes) {
      const { noteId, title, html, tags = [], createdAt = "", updatedAt = "" } = note;
      const sourceUrl = publicSourceUrl(note.sourceUrl || config.yuqueNotesUrl);
      const key = sanitizeFilename(noteId);
      if (!noteId || key !== noteId) throw new Error("无效的语雀笔记 ID");
      const localDir = join(config.notesDir, key);
      const markdownPath = join(localDir, "index.md");
      const rawPath = join(config.rawYuqueDir, key + ".raw.json");
      const previous = db.getYuqueNote(noteId);
      const contentHash = computeNoteHash({ title, html, tags, sourceUrl, createdAt });
      if (previous?.updatedAt === updatedAt && previous.contentHash === contentHash &&
          existsSync(markdownPath) && existsSync(rawPath)) {
        result.skippedNotes++;
        continue;
      }
      const todos = existsSync(markdownPath) ? readMarkdownFile(markdownPath).frontmatter.relatedTodos : undefined;
      const initialTodos = mergeRelatedTodos(previous?.relatedTodos ?? [], todos);
      const extracted = extractLinksAndAssets(html, sourceUrl);
      await mkdir(config.rawYuqueDir, { recursive: true });
      await mkdir(join(localDir, "assets"), { recursive: true });
      await writeFile(rawPath, JSON.stringify(note.raw ?? note, null, 2) + "\n");

      async function save(name: string, asset: Asset) {
        const ext = asset.extension.replace(/^\./, "");
        if (!/^[a-z0-9-]+$/i.test(ext)) throw new Error("无效的资源扩展名");
        const path = "./assets/" + name + "." + ext;
        await writeFile(join(localDir, path), asset.data);
        return path;
      }
      const images = new Map<string, string>();
      for (const url of extracted.images) {
        const image = new URL(url);
        if (image.protocol !== "https:" || image.username || image.password ||
            !/^(?:yuque\.com|.+\.(?:yuque|nlark|alicdn)\.com)$/.test(image.hostname)) continue;
        const asset = deps.downloadImage ? await deps.downloadImage(url) : await download(await context(), url);
        images.set(url, await save("image-" + (images.size + 1), asset));
      }
      const whiteboards: string[] = [];
      for (const [i, board] of extracted.whiteboards.entries()) {
        const asset = deps.exportWhiteboard ? await deps.exportWhiteboard(board, note, i)
          : board.svg ? { data: Buffer.from(board.svg), extension: "svg" }
          : await renderBoard(await context(), config.yuqueNotesUrl, note, i);
        whiteboards.push(await save("board-" + (i + 1), asset));
        result.whiteboardsExported++;
      }
      const htmlArtifacts: HtmlArtifactMeta[] = [];
      for (const url of extracted.links) {
        if (!isArchivableHtmlUrl(url, config.htmlArchiveAllowlist)) continue;
        const meta = await (deps.archiveHtmlPage ?? archiveHtmlPage)(url, noteId, config);
        db.upsertHtmlArtifact(meta);
        htmlArtifacts.push(meta);
        result.htmlArchived++;
      }
      const body = convertYuqueHtmlToMarkdown(html, {
        images, whiteboards, htmlArtifacts, sourceUrl,
        artifactsDir: toRelativePosixPath(localDir, config.htmlArtifactsDir),
      });
      const latest = existsSync(markdownPath) ? readMarkdownFile(markdownPath).frontmatter : {};
      const relatedTodos = mergeRelatedTodos(initialTodos, latest.relatedTodos);
      const frontmatter = {
        ...latest,
        noteId, title, tags, createdAt, updatedAt, sourceUrl, contentHash, relatedTodos,
        assets: [...images.values()], whiteboards, htmlLinks: htmlArtifacts.map(meta => publicSourceUrl(meta.sourceUrl)),
      };
      writeMarkdownFile(markdownPath, frontmatter, body);
      db.upsertYuqueNote({ ...frontmatter, localDir, markdownPath });
      result.syncedNotes++;
    }
    return result;
  } finally {
    await browser?.close();
  }
}
