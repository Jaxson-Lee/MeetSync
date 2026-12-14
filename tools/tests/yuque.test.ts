import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { MeetSyncDb } from "../src/core/db.js";
import { fetchYuqueNotes } from "../src/sync/yuque/source.js";
import { loadHtmlArtifacts, loadYuqueNotes, readMarkdownFile, writeMarkdownFile } from "../src/core/markdown.js";
import {
  archiveHtmlPage, computeNoteHash, convertYuqueHtmlToMarkdown, extractHtmlSummary,
  extractLinksAndAssets, isArchivableHtmlUrl, syncYuqueNotes, type YuqueSyncDeps,
} from "../src/sync/yuque/index.js";

const hosts = ["*.github.io", "*.vercel.app", "localhost", "127.0.0.1", "*.yuque.com"];
const report = "https://demo.github.io/view?q=1";
const image = "https://cdn.nlark.com/a.jpg";
const html = '<h1>笔记</h1><p><del>旧版</del></p><img alt="照片" src="' + image + '">' +
  '<div data-card-key="whiteboard"><svg viewBox="0 0 2 2"><path d="M0 0"/></svg></div>' +
  '<div class="diagram"><canvas></canvas></div>' +
  '<a href="' + report + '">报告</a><a href="https://demo.github.io/a.PDF">附件</a>';
const capture = vi.fn(async () => ({
  html: "<html><script>fetch('/data')</script></html>",
  rendered: "<title>可视化</title><main>趋势</main>",
  preview: Buffer.from("preview"),
}));

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function fixture() {
  const repoRoot = mkdtempSync(join(import.meta.dirname, "../src/sync/yuque/.test-"));
  cleanup.push(() => rmSync(repoRoot, { recursive: true, force: true }));
  const config = loadConfig({ repoRoot, env: {}, githubPagesHtmlBaseUrl: "https://team.github.io/html/" });
  const db = new MeetSyncDb(config);
  cleanup.push(() => db.close());
  return { db, config };
}

describe("报告归档", () => {
  it("默认拒绝本地地址，通配符不能授权 IP，跳转后重新检查", async () => {
    const { config } = fixture();
    for (const url of ["http://localhost", "http://127.1", "https://[::1]", "http://192.168.1.1"]) {
      expect(isArchivableHtmlUrl(url, [...config.htmlArchiveAllowlist, "*.1"])).toBe(false);
    }
    expect(isArchivableHtmlUrl("http://192.168.1.1", ["192.168.1.1"])).toBe(true);
    const page = {
      goto: async () => ({ ok: () => true, url: () => "http://127.0.0.1/" }),
      url: () => "https://third.invalid/", waitForLoadState: async () => {}, screenshot: vi.fn(),
    };
    const browser = { newPage: async () => page, close: vi.fn() };
    vi.spyOn(chromium, "launch").mockResolvedValue(browser as unknown as Browser);
    await expect(archiveHtmlPage(report, "1", config)).rejects.toThrow("重定向");
    page.goto = async () => ({ ok: () => true, url: () => report });
    await expect(archiveHtmlPage(report, "1", config)).rejects.toThrow("跳转");
    expect(page.screenshot).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledTimes(2);
  });

  it("元数据和 Markdown 清除敏感查询字段，下载期间合并手改关联", async () => {
    const { config, db } = fixture();
    const file = join(config.notesDir, "n/index.md");
    writeMarkdownFile(file, { relatedTodos: ["old"] }, "");
    const query = ["Token", "access_token", "key", "secret", "auth", "signature", "cookie", "token"]
      .map(k => "&" + k + "=private-value").join("");
    const urls = [image, "https://yuque.com/a", "https://img.yuque.com/a", "https://i.alicdn.com/a",
      "https://yuque.com.evil.org/a", "http://127.0.0.1/a", "https://evil.org/a", "https://yuque.com@evil.org/a"];
    const downloadImage = vi.fn(async (_url: string) => {
      writeMarkdownFile(file, { relatedTodos: ["new"], reviewer: "李" }, "");
      return { data: Buffer.from("img"), extension: "png" };
    });
    await syncYuqueNotes(config, db, {
      checkLogin: async () => ({ loggedIn: true }),
      fetchNotes: async () => [{ noteId: "n", title: "note", sourceUrl: "https://yuque.com/n?q=1" + query,
        html: urls.map(src => '<img src="' + src + '">').join("") + '<a href="' + report + query + '">报告</a>' }],
      downloadImage, archiveHtmlPage: (url, id, app) => archiveHtmlPage(url, id, app, { capture }),
    });
    expect(downloadImage.mock.calls.flat()).toEqual(urls.slice(0, 4));
    expect(readMarkdownFile(file).frontmatter).toMatchObject({
      relatedTodos: ["old", "new"], reviewer: "李", sourceUrl: "https://yuque.com/n?q=1", htmlLinks: [report],
    });
    expect(db.getYuqueNote("n")?.relatedTodos).toEqual(["old", "new"]);
    expect(loadHtmlArtifacts(config)[0].sourceUrl).toBe(report);
    expect(readFileSync(file, "utf8")).not.toContain("private-value");
  });

  it.each([report, "https://a.b.vercel.app/", "http://localhost:8000/test.html", "http://127.0.0.1:3000"])(
    "允许 %s", url => expect(isArchivableHtmlUrl(url, hosts)).toBe(true),
  );
  it.each(["https://github.io/", "https://evilgithub.io/", "https://a.github.io.evil.com/",
    "https://a.github.io/a.JPG?x", "https://a.vercel.app/x%2Epdf#p", "http://localhost/a.png",
    "https://www.yuque.com/dashboard/notes", "ftp://localhost/", "javascript:alert(1)", "broken"])(
    "排除 %s", url => expect(isArchivableHtmlUrl(url, hosts)).toBe(false),
  );

  it.each(["fetch (url)", "new XMLHttpRequest()", "axios.get(url)"])("检测 %s", code => {
    const summary = extractHtmlSummary("<title> 示例 </title><style>div{}</style><script>" + code +
      "</script><p>甲</p><div>乙</div>" + "文".repeat(2000));
    expect(summary.title).toBe("示例");
    expect(summary.excerpt).toMatch(/^甲 乙 文+$/);
    expect(summary.excerpt).toHaveLength(1500);
    expect(summary.hasDynamicApiWarning).toBe(true);
    expect(extractHtmlSummary("<p>静态</p>").hasDynamicApiWarning).toBe(false);
  });

  it("SingleFile 失败时保存 DOM 回退结果与定尺寸预览并释放浏览器", async () => {
    const { config } = fixture();
    const fallback = "<html><style>body{color:red}</style><script>draw()</script></html>";
    const page = {
      goto: async () => ({ ok: () => true, url: () => report }),
      url: () => report,
      waitForLoadState: async () => {},
      screenshot: vi.fn(async () => Buffer.from("png")),
      content: async () => "<title>回退</title>",
      evaluate: vi.fn(async () => fallback),
    };
    const browser = { newPage: vi.fn(async () => page), close: vi.fn() };
    vi.spyOn(chromium, "launch").mockResolvedValue(browser as unknown as Browser);
    const bundle = vi.fn(async () => { throw new Error("CLI unavailable"); });
    const meta = await archiveHtmlPage(report, "1", config, { bundle });
    expect(bundle).toHaveBeenCalledOnce();
    expect(browser.newPage).toHaveBeenCalledWith({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    expect(page.screenshot).toHaveBeenCalledWith({ type: "png" });
    expect(readFileSync(join(config.repoRoot, meta.indexPath), "utf8")).toBe(fallback);
    expect(readFileSync(join(config.repoRoot, meta.previewPath), "utf8")).toBe("png");
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it("按 URL 稳定命名并合并来源，支持无 Pages 配置", async () => {
    const { config } = fixture();
    const first = await archiveHtmlPage(report, "1", config, { capture });
    const second = await archiveHtmlPage(report, "2", config, { capture });
    expect(first.slug).toMatch(/^[a-z0-9-]+$/);
    expect(first.slug).toBe(second.slug);
    expect(second.sourceNoteIds).toEqual(["1", "2"]);
    expect(second.publicUrl).toBe(config.githubPagesHtmlBaseUrl + first.slug + "/");
    expect(second.hasDynamicApiWarning).toBe(true);
    const [loaded] = loadHtmlArtifacts(config);
    expect(readFileSync(loaded.previewPath, "utf8")).toBe("preview");
    expect(readFileSync(loaded.indexPath).length).toBe(second.sizeBytes);
    const other = await archiveHtmlPage(report + "2", "3", { ...config, githubPagesHtmlBaseUrl: "" }, { capture });
    expect(other.slug).not.toBe(first.slug);
    expect(other.publicUrl).toBeUndefined();
  });
});

describe("语雀离线镜像", () => {
  it("在短页后继续按实际条数翻页，并保留接口原文", async () => {
    const { config } = fixture();
    const row = { id: 1, body_html: "<p>正文</p>", tags: [{ name: "项目" }] };
    const evaluate = vi.fn()
      .mockResolvedValueOnce({ data: [row], meta: { total: 2 } })
      .mockResolvedValueOnce({ data: { list: [{ ...row, id: 2 }], has_more: false } });
    const context = { pages: () => [{ goto: vi.fn(), evaluate }] } as unknown as BrowserContext;
    const notes = await fetchYuqueNotes(config, context);
    expect(evaluate.mock.calls.map(call => call[1])).toEqual([0, 1]);
    expect(notes.map(note => note.noteId)).toEqual(["1", "2"]);
    expect(notes[0]).toMatchObject({ raw: row, tags: ["项目"], html: row.body_html });
  });

  it("接口不可用时从仪表盘读取卡片并直接保存 SVG", async () => {
    const { config, db } = fixture();
    const cards = {
      first: () => cards, last: () => cards, waitFor: async () => {}, isVisible: async () => true,
      count: async () => 1, scrollIntoViewIfNeeded: vi.fn(),
      evaluateAll: async () => [{ id: "5", html: '<div class="whiteboard"><svg><circle/></svg></div>' }],
    };
    const page = {
      goto: vi.fn(), url: () => config.yuqueNotesUrl, evaluate: async () => null,
      locator: (selector: string) => selector.includes("password") ? { count: () => 0 } : cards,
      waitForTimeout: vi.fn(),
    };
    const context = { pages: () => [page] } as unknown as BrowserContext;
    const result = await syncYuqueNotes(config, db, {
      checkLogin: async () => ({ loggedIn: true }),
      fetchNotes: app => fetchYuqueNotes(app, context),
    });
    expect(result.whiteboardsExported).toBe(1);
    expect(readFileSync(join(config.notesDir, "5/assets/board-1.svg"), "utf8")).toContain("<circle");
  });

  it("提取并去重资源，白板内部图片不重复下载", () => {
    const result = extractLinksAndAssets(html + '<img src="' + image + '"><div data-type="board">' +
      '<img src="https://other.org/board.png"></div><a href="https://www.yuque.com/n">语雀</a>');
    expect(result.images).toEqual([image]);
    expect(result.whiteboards).toHaveLength(3);
    expect(result.whiteboards[0].svg).toContain("xmlns=");
    expect(result.links).toEqual([report, "https://demo.github.io/a.PDF"]);
    expect(computeNoteHash({ a: 1, b: 2 })).toBe(computeNoteHash({ b: 2, a: 1 }));
  });

  it("生成 GFM、相对路径、静态预览和原网页链接", async () => {
    const { config } = fixture();
    const meta = await archiveHtmlPage(report, "1", { ...config, githubPagesHtmlBaseUrl: "" }, { capture });
    const md = convertYuqueHtmlToMarkdown(html, {
      images: new Map([[image, ".\\assets\\a.jpg"]]),
      whiteboards: ["assets\\board-1.svg", "assets\\board-2.png"], htmlArtifacts: [meta],
    });
    expect(md).toContain("# 笔记");
    expect(md).toMatch(/~+旧版~+/);
    expect(md).toContain("![照片](./assets/a.jpg)");
    expect(md).toContain("(./assets/board-1.svg)");
    expect(md).toContain("(./assets/board-2.png)");
    expect(md).toContain("## 归档交互式 HTML 报告");
    expect(md).toContain("../../artifacts/html/" + meta.slug + "/preview.png");
    expect(md).toContain("[在线查看](" + report + ")");
    expect(md).toContain("[离线打开](../../artifacts/html/" + meta.slug + "/index.html)");
    expect(md).not.toContain("\\");
  });

  it("同步、跳过未变化的笔记，并在正文变化后保留本地 TODO", async () => {
    const { config, db } = fixture();
    const note = { noteId: "42", title: "实验", html, updatedAt: "2026-01-01" };
    const deps: YuqueSyncDeps = {
      checkLogin: async () => ({ loggedIn: true }),
      fetchNotes: async () => [note],
      downloadImage: vi.fn(async () => ({ data: Buffer.from("img"), extension: "jpg" })),
      exportWhiteboard: vi.fn(async board => ({
        data: Buffer.from(board.svg || "2x"), extension: board.svg ? "svg" : "png",
      })),
      archiveHtmlPage: (url, id, app) => archiveHtmlPage(url, id, app, { capture }),
    };
    const sync = () => syncYuqueNotes(config, db, deps);
    expect(await sync()).toEqual({
      loggedIn: true, syncedNotes: 1, skippedNotes: 0, htmlArchived: 1, whiteboardsExported: 2,
    });
    const [record] = loadYuqueNotes(config);
    expect(record).toEqual(db.getYuqueNote("42"));
    expect(JSON.parse(readFileSync(join(config.rawYuqueDir, "42.raw.json"), "utf8"))).toEqual(note);
    expect(readFileSync(join(record.localDir, "assets/image-1.jpg"), "utf8")).toBe("img");
    expect(readFileSync(join(record.localDir, "assets/board-1.svg"), "utf8")).toContain("<path");
    expect(readFileSync(join(record.localDir, "assets/board-2.png"), "utf8")).toBe("2x");
    const { frontmatter, body } = readMarkdownFile(record.markdownPath);
    expect(body).toContain("[在线查看](" + db.listHtmlArtifacts()[0].publicUrl + ")");
    writeMarkdownFile(record.markdownPath, { ...frontmatter, relatedTodos: ["TODO-003"] }, body);
    expect(await sync()).toMatchObject({ syncedNotes: 0, skippedNotes: 1, whiteboardsExported: 0, htmlArchived: 0 });
    expect(deps.downloadImage).toHaveBeenCalledTimes(1);
    expect(deps.exportWhiteboard).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(1);
    note.html += "<p>修订</p>";
    expect((await sync()).syncedNotes).toBe(1);
    expect(readMarkdownFile(record.markdownPath).body).toContain("修订");
    expect(loadYuqueNotes(config)[0].relatedTodos).toEqual(["TODO-003"]);
    expect(db.getYuqueNote("42")?.relatedTodos).toEqual(["TODO-003"]);
    expect(db.getYuqueNote("42")?.contentHash).not.toBe(record.contentHash);
  });

  it("登录失效时不请求笔记也不创建镜像", async () => {
    const { config, db } = fixture();
    const fetchNotes = vi.fn(async () => []);
    expect(await syncYuqueNotes(config, db, {
      checkLogin: async () => ({ loggedIn: false }), fetchNotes,
    })).toEqual({
      loggedIn: false, syncedNotes: 0, skippedNotes: 0, whiteboardsExported: 0, htmlArchived: 0,
      warning: "语雀登录态未就绪或已过期，请在控制台点击「语雀扫码登录」后再同步。",
    });
    expect(fetchNotes).not.toHaveBeenCalled();
    expect(existsSync(config.rawYuqueDir)).toBe(false);
  });
});
