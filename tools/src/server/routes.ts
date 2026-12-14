import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, posix } from "node:path";
import { marked } from "marked";
import { load } from "cheerio";
import { z } from "zod";
import type { AppConfig, SyncRawResult } from "../core/types.js";
import type { MeetSyncDb } from "../core/db.js";
import { loadMeetings, loadTodos, loadYuqueNotes, loadHtmlArtifacts, readMarkdownFile, toPosixPath } from "../core/markdown.js";
import type { SnowLumaClient, QQRealtimeCollector, syncQQRawData } from "../sync/qq/index.js";
import type { checkYuqueLoginStatus, openYuqueLoginWindow, syncYuqueNotes } from "../sync/yuque/index.js";
import type * as ai from "../ai/index.js";

export interface ServerDeps {
  config: AppConfig;
  db: MeetSyncDb;
  qqClient: Pick<SnowLumaClient, "getStatus" | "resolveTargetGroupId" | "getGroupMsgHistory">;
  qqCollector: Pick<QQRealtimeCollector, "getState">;
  syncQQ: typeof syncQQRawData;
  syncYuque: typeof syncYuqueNotes;
  checkYuqueLogin: typeof checkYuqueLoginStatus;
  openYuqueLogin: typeof openYuqueLoginWindow;
  organizeWithAI: typeof ai.organizeWithAI;
  gitGuard: Pick<typeof ai, "getGitStatus" | "getDiffPreview" | "runPrePushSafetyAudit" | "commitAndPush"> &
    Partial<Pick<typeof ai, "getGitReview">>;
}

// Check every component, including junctions and Windows stream/path aliases.
function invalidPart(part: string) {
  return !part || /^[. ]|[. ]$|[\\:\x00-\x1f]|^(tools|con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part);
}

function safeFile(root: string, path: string) {
  let file = root;
  for (const part of path.split("/")) {
    if (invalidPart(part)) return;
    file = join(file, part);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return;
  }
  return lstatSync(file).isFile() ? file : undefined;
}

function overview(c: AppConfig) {
  const rel = (file: string) => toPosixPath(relative(c.repoRoot, file));
  const rawSessions = (lstatSync(c.rawQqDir, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(c.rawQqDir, { withFileTypes: true }) : [])
    .filter(f => f.isFile() && f.name.endsWith(".json"))
    .map(f => {
      const { sessionId, date, messageCount, processed } = JSON.parse(readFileSync(join(c.rawQqDir, f.name), "utf8"));
      return { sessionId, date, messageCount, processed };
    });
  return {
    meetings: loadMeetings(c).map(({ body, ...m }) => ({ ...m, filePath: rel(m.filePath) })),
    todos: loadTodos(c).map(({ body, ...t }) => ({ ...t, filePath: rel(t.filePath) })),
    notes: loadYuqueNotes(c).map(n => ({ ...n, localDir: rel(n.localDir), markdownPath: rel(n.markdownPath) })),
    htmlArtifacts: loadHtmlArtifacts(c).map(a => ({ ...a, indexPath: rel(a.indexPath), previewPath: rel(a.previewPath) })),
    rawSessions,
  };
}

export function createApiRouter(d: ServerDeps) {
  const { config: c, gitGuard: git } = d;
  const router = express.Router();
  let yuque: { loggedIn: boolean; warning?: string } = { loggedIn: false, warning: "尚未检查登录状态" };
  let busy = false;
  const exclusive = (handler: RequestHandler): RequestHandler => async (req, res, next) => {
    if (busy) return void res.status(409).json({ error: "已有任务运行中，请稍后重试" });
    busy = true;
    try { await handler(req, res, next); } finally { busy = false; }
  };
  async function review() {
    if (git.getGitReview) return git.getGitReview(c);
    const [diffPreview, safetyAudit] = await Promise.all([git.getDiffPreview(c), git.runPrePushSafetyAudit(c)]);
    return { diffPreview, safetyAudit };
  }

  router.get("/health", async (req, res) => {
    if (req.query.checkYuque === "1" && !busy) {
      busy = true;
      try { yuque = await d.checkYuqueLogin(c); }
      catch { yuque = { loggedIn: false, warning: "语雀登录检查失败" }; }
      finally { busy = false; }
    }
    const [status, g] = await Promise.all([d.qqClient.getStatus().catch(() => null), git.getGitStatus(c)]);
    const state = d.qqCollector.getState();
    const online = !!status && status.online !== false && status.good !== false;
    const url = new URL(c.snowlumaWebuiUrl);
    res.json({
      snowluma: {
        online, wsConnected: state.wsConnected, groupName: c.qqTargetGroupName,
        resolvedGroupId: state.resolvedGroupId || c.qqTargetGroupId || null,
        webuiUrl: /^https?:$/.test(url.protocol) ? url.origin + url.pathname : "",
        warning: state.lastError || (online ? null : "请检查 SnowLuma 和 QQ 登录状态"),
      },
      yuque: { loggedIn: yuque.loggedIn, warning: yuque.warning ?? null },
      git: { branch: g.branch, hasRemote: g.hasRemote, dirtyFiles: g.dirtyFiles, ahead: g.ahead, behind: g.behind },
      deepseekConfigured: !!c.deepseekApiKey.trim(),
    });
  });

  router.post("/sync/raw", exclusive(async (req, res) => {
    const options = z.object({ qq: z.boolean().default(true), yuque: z.boolean().default(true) }).strict().safeParse(req.body ?? {});
    if (!options.success) return void res.status(400).json({ error: "同步参数无效" });
    const startedAt = new Date().toISOString();
    const qq: SyncRawResult["qq"] = { online: false, backfilledCount: 0, newSessions: [] };
    const notes: SyncRawResult["yuque"] = { loggedIn: yuque.loggedIn, syncedNotes: 0, skippedNotes: 0, whiteboardsExported: 0, htmlArchived: 0 };
    if (options.data.qq) {
      try { Object.assign(qq, await d.syncQQ(c, d.db, d.qqClient)); }
      catch { qq.warning = "QQ 同步失败，请检查群配置与连接"; }
    }
    if (options.data.yuque) {
      try { Object.assign(notes, await d.syncYuque(c, d.db)); }
      catch { notes.warning = "语雀同步失败，请检查登录和浏览器配置"; }
      yuque = { loggedIn: notes.loggedIn, warning: notes.warning };
    }
    res.json({ startedAt, finishedAt: new Date().toISOString(), qq, yuque: notes } satisfies SyncRawResult);
  }));
  router.post("/yuque/login", exclusive(async (_, res) => {
    yuque = await d.openYuqueLogin(c);
    res.json({ loggedIn: yuque.loggedIn, warning: yuque.warning });
  }));
  router.post("/ai/organize", exclusive(async (_, res) => {
    const result = await d.organizeWithAI(c);
    res.json({ result, ...await review() });
  }));
  router.get("/git/diff", async (_, res) => {
    res.json({ status: await git.getGitStatus(c), ...await review() });
  });
  router.post("/git/commit", exclusive(async (req, res) => {
    const input = z.object({ message: z.string().trim().min(1), push: z.boolean().default(false) }).strict().safeParse(req.body);
    if (!input.success) return void res.status(400).json({ error: "请填写有效的提交信息" });
    const audit = await git.runPrePushSafetyAudit(c);
    if (!audit.safe || audit.blockers.length) return void res.status(400).json({ error: "安全审计未通过", blockers: audit.blockers });
    res.json(await git.commitAndPush(c, input.data.message, { push: input.data.push }));
  }));
  router.get("/overview", (_, res) => { res.json(overview(c)); });
  router.get("/file", (req, res) => {
    const path = req.query.path;
    if (typeof path !== "string" || path.includes("..") || path.split("/").some(invalidPart) ||
        !/^(README\.md|(?:meetings|todos|notes)\/.+\.md)$/.test(path)) {
      return void res.status(403).json({ error: "不允许读取该路径" });
    }
    const file = safeFile(c.repoRoot, path);
    if (!file) return void res.status(404).json({ error: "文件不可用" });
    const content = readFileSync(file, "utf8");
    const $ = load(marked.parse(readMarkdownFile(file).body, { async: false }), null, false);
    $("img[src],a[href]").each((_, el) => {
      const attr = el.tagName === "img" ? "src" : "href";
      const src = $(el).attr(attr)!;
      if (path.startsWith("notes/") && /^(?:\.\/)?assets\//.test(src)) {
        $(el).attr(attr, "/repo/" + posix.dirname(path).split("/").map(encodeURIComponent).join("/") + "/" + src.replace(/^\.\//, ""));
      } else if (attr === "src" && /^(?:\.\.?\/)*artifacts\/html\/[a-z0-9_-]+\/preview\.png$/i.test(src)) {
        const target = posix.join(posix.dirname(path), src);
        if (target.startsWith("artifacts/html/")) $(el).attr(attr, "/repo/" + target);
      }
    });
    res.json({ path, content, html: $.html() });
  });
  return router;
}

export function createApp(d: ServerDeps) {
  const app = express();
  const secrets = [d.config.deepseekApiKey, d.config.snowlumaToken].filter(Boolean);
  app.set("json replacer", (_: string, value: unknown) => typeof value === "string"
    ? secrets.reduce((s, key) => s.replaceAll(key, "[已隐藏]"), value) : value);
  app.use((req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    if (!["127.0.0.1", "localhost", "[::1]"].includes(req.hostname) ||
        (req.headers.origin && req.headers.origin !== "http://" + req.headers.host)) return void res.sendStatus(403);
    next();
  });
  app.use("/api", express.json(), createApiRouter(d));
  for (const [prefix, root] of [["/repo/artifacts/html", d.config.htmlArtifactsDir], ["/repo/notes", d.config.notesDir]]) {
    app.use(prefix, (req, res) => {
      if (!["GET", "HEAD"].includes(req.method)) return void res.sendStatus(405);
      const file = safeFile(d.config.repoRoot, toPosixPath(relative(d.config.repoRoot, root)) + decodeURIComponent(req.path));
      if (!file) return void res.sendStatus(404);
      res.set("Content-Security-Policy", "sandbox allow-scripts; connect-src 'none'; form-action 'none'; object-src 'none'");
      res.sendFile(file);
    });
  }
  app.use(express.static(join(import.meta.dirname, "../../web")));
  const failure: ErrorRequestHandler = (err, _, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status === 400 || err instanceof URIError ? 400 : 500).json({ error: "操作失败，请检查本地配置和仓库状态" });
  };
  app.use(failure);
  return app;
}
