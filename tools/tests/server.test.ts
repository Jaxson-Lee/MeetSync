import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
it("serves the console", async () => {
  expect(await (await fetch(base)).text()).toContain("TODO 看板");
});
