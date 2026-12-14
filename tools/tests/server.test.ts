import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { MeetSyncDb } from "../src/core/db.js";
import { createApp, type ServerDeps } from "../src/server/routes.js";

const repoRoot = mkdtempSync(join(tmpdir(), "meetsync-api-"));
const config = loadConfig({ repoRoot, env: {}, deepseekApiKey: "secret-ai", snowlumaToken: "secret-token",
  snowlumaWebuiUrl: "http://localhost:5099/?token=secret-token" });
const db = new MeetSyncDb(config);
const qq = { online: true, backfilledCount: 2, newSessions: ["one"] };
const result = { startedAt: "", finishedAt: "", processedSessions: ["one"], meetingsWritten: ["one"],
  todosCreated: [], todosUpdated: [], notesLinked: [], gitDiffStat: "", warnings: [] };
const deps = {
  config, db,
  qqClient: { getStatus: async () => ({ online: true }), resolveTargetGroupId: vi.fn(), getGroupMsgHistory: vi.fn() },
  qqCollector: { getState: () => ({ wsConnected: true, resolvedGroupId: "123", lastMessageAt: undefined, lastError: undefined }) },
  checkYuqueLogin: vi.fn(async () => ({ loggedIn: true })),
  openYuqueLogin: vi.fn(async () => ({ loggedIn: true })),
  syncQQ: vi.fn(async () => qq),
  syncYuque: vi.fn(async () => ({ loggedIn: true, syncedNotes: 1, skippedNotes: 0, htmlArchived: 0, whiteboardsExported: 0 })),
  organizeWithAI: vi.fn(async () => result),
  gitGuard: {
    getGitStatus: async () => ({ branch: "main", hasRemote: false, hasUpstream: false, dirtyFiles: ["README.md"],
      ahead: 0, behind: 0, changedFiles: ["README.md"], clean: false }),
    getDiffPreview: async () => ({ diff: "+test", diffStat: "", statusLines: [] }),
    runPrePushSafetyAudit: vi.fn(async () => ({ safe: true, blockers: [] as string[], warnings: [] as string[] })),
    commitAndPush: vi.fn(async () => ({ pushed: false, warnings: [] })),
  },
} satisfies ServerDeps;
const server = createApp(deps).listen(0, "127.0.0.1");
let base: string;
beforeAll(async () => {
  if (!server.listening) await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("missing address");
  base = "http://127.0.0.1:" + addr.port;
  const dir = join(config.notesDir, "demo");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.md"), "# 示例\n\n![白板](./assets/a.png)");
  writeFileSync(join(dir, "assets", "a.png"), "image");
});
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  db.close();
  rmSync(repoRoot, { recursive: true, force: true });
});
const get = (path: string) => fetch(base + "/api/" + path);
const post = (path: string, body = {}) => fetch(base + "/api/" + path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

it("reports only public status and caches live login checks", async () => {
  const h = await (await get("health")).json();
  expect(JSON.stringify(h)).not.toContain("secret-");
  expect(h).toMatchObject({ snowluma: { online: true, wsConnected: true, resolvedGroupId: "123" },
    deepseekConfigured: true, git: { branch: "main", dirtyFiles: ["README.md"] } });
  expect(deps.checkYuqueLogin).not.toHaveBeenCalled();
  await get("health?checkYuque=1");
  expect((await (await get("health")).json()).yuque.loggedIn).toBe(true);
  expect(deps.checkYuqueLogin).toHaveBeenCalledTimes(1);
  expect((await post("yuque/login")).ok).toBe(true);
  expect(deps.openYuqueLogin).toHaveBeenCalledWith(config);
});

for (const path of ["sync/raw", "ai/organize"]) {
  it(path + " rejects concurrent requests and returns completed work", async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const sync = path === "sync/raw";
    if (sync) deps.syncQQ.mockImplementationOnce(async () => { await wait; return qq; });
    else deps.organizeWithAI.mockImplementationOnce(async () => { await wait; return result; });
    const first = post(path);
    try {
      await vi.waitFor(() => expect(sync ? deps.syncQQ : deps.organizeWithAI).toHaveBeenCalled());
      expect((await post(path)).status).toBe(409);
    } finally { release(); }
    expect(await (await first).json()).toMatchObject(sync ? { qq, yuque: { syncedNotes: 1 } }
      : { result, diffPreview: { diff: "+test" }, safetyAudit: { safe: true } });
  });
}
it("can skip Yuque", async () => {
  deps.syncYuque.mockClear();
  expect((await post("sync/raw", { yuque: false })).ok).toBe(true);
  expect(deps.syncYuque).not.toHaveBeenCalled();
});
it("rejects private and traversing paths and serves note assets", async () => {
  for (const path of ["../tools/.env", ".local/buffer.db", "tools/src/core/config.ts", "notes/../README.md",
    "notes/demo/.env/x.md", "C:/README.md", "todos/..\\README.md"]) {
    expect((await get("file?path=" + encodeURIComponent(path))).status).toBe(403);
  }
  const note = await (await get("file?path=notes/demo/index.md")).json();
  expect(note.html).toContain("<h1>示例</h1>");
  expect(note.html).toContain("/repo/notes/demo/assets/a.png");
  expect(await (await fetch(base + "/repo/notes/demo/assets/a.png")).text()).toBe("image");
  expect((await (await get("overview")).json()).notes[0].markdownPath).toBe(note.path);
});
it("blocks unsafe commits before staging and defaults to local commit", async () => {
  deps.gitGuard.runPrePushSafetyAudit.mockResolvedValueOnce({ safe: false, blockers: ["private"], warnings: [] });
  const r = await post("git/commit", { message: "test", push: true });
  expect(r.status).toBe(400);
  expect(await r.json()).toMatchObject({ blockers: ["private"] });
  expect(deps.gitGuard.commitAndPush).not.toHaveBeenCalled();
  await post("git/commit", { message: "test" });
  expect(deps.gitGuard.commitAndPush).toHaveBeenCalledWith(config, "test", { push: false });
});
it("重写相对预览路径，只放行本地预览图和 HTTPS 外链", async () => {
  const src = "../../artifacts/html/demo-1/preview.png";
  writeFileSync(join(config.notesDir, "demo", "report.md"), "![图](" + src + ")");
  const note = await (await get("file?path=notes/demo/report.md")).json();
  const preview = "/repo/artifacts/html/demo-1/preview.png";
  expect(note.html).toContain(preview);
  const js = readFileSync(join(import.meta.dirname, "../web/app.js"), "utf8");
  const render = (localName: string, raw: string) => {
    const node = { localName, childNodes: [], getAttribute: () => raw };
    return runInNewContext(js.slice(js.indexOf("function markdown("), js.indexOf("async function preview(")) +
      'markdown("", "notes/demo/index.md")[0]', {
      URL, location: { origin: base }, repo: (path: string) => "/repo/" + path,
      el: () => ({ content: { childNodes: [node] } }),
    });
  };
  expect(render("img", src).src).toBe(preview);
  expect(render("img", preview).src).toBe(preview);
  expect(render("img", preview.replace("preview.png", "index.html")).src).toBeUndefined();
  expect(render("img", "https://example.org/a.png").src).toBeUndefined();
  expect(render("a", "https://example.org/")).toMatchObject({
    href: "https://example.org/", target: "_blank", rel: "noopener noreferrer",
  });
  for (const url of ["javascript:alert(1)", "data:text/html,x", "//evil.org", "http://evil.org", "https://a@evil.org"]) {
    expect(render("a", url).href).toBeUndefined();
  }
});

it("Windows 启动脚本由监听成功回调按实际端口打开浏览器", async () => {
  const bat = readFileSync(join(import.meta.dirname, "../start.bat"), "utf8");
  expect(bat).toContain('pushd "%~dp0"');
  expect(bat).toContain("MEETSYNC_OPEN_BROWSER=1");
  expect(bat).not.toMatch(/--dir|3456/);
  const execFile = vi.fn();
  let ready!: () => void;
  const fake = { address: () => ({ port: 45678 }), on: vi.fn() };
  const listen = vi.fn((_port, _host, callback) => { ready = callback; return fake; });
  vi.stubEnv("MEETSYNC_OPEN_BROWSER", "1");
  vi.doMock("node:child_process", () => ({ execFile }));
  vi.doMock("../src/server/routes.js", () => ({ createApp: () => ({ listen }) }));
  vi.doMock("../src/core/config.js", () => ({ loadConfig: () => config }));
  vi.doMock("../src/core/db.js", () => ({ MeetSyncDb: class {} }));
  vi.doMock("../src/sync/qq/index.js", () => ({
    SnowLumaClient: class {}, QQRealtimeCollector: class { async start() {} }, syncQQRawData: vi.fn(),
  }));
  const onceSpy = vi.spyOn(process, "once");
  try {
    await import("../src/server/index.js");
    expect(execFile).not.toHaveBeenCalled();
    ready();
    if (process.platform === "win32") expect(execFile).toHaveBeenCalledWith("cmd.exe",
      ["/d", "/c", "start", '""', "http://127.0.0.1:45678"], expect.anything(), expect.any(Function));
  } finally {
    for (const [event, listener] of onceSpy.mock.calls) {
      if (event === "SIGINT" || event === "SIGTERM") process.removeListener(event, listener);
    }
    onceSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.doUnmock("node:child_process");
    vi.doUnmock("../src/server/routes.js");
    vi.doUnmock("../src/core/config.js");
    vi.doUnmock("../src/core/db.js");
    vi.doUnmock("../src/sync/qq/index.js");
  }
});

it("serves the console", async () => {
  expect(await (await fetch(base)).text()).toContain("TODO 看板");
});
