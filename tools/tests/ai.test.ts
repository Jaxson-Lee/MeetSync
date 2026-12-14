import { execFileSync } from "node:child_process";
import {
  appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { loadTodos, loadYuqueNotes, readMarkdownFile, writeMarkdownFile } from "../src/core/markdown.js";
import type { AppConfig } from "../src/core/types.js";
import {
  aiOrganizationPlanSchema, commitAndPush, DeepSeekClient, getDiffPreview, getGitStatus,
  organizeWithAI, parseAiOrganizationPlan, runPrePushSafetyAudit, safePullRebase,
  type AiOrganizationPlan, type OrganizationInput,
} from "../src/ai/index.js";

let config: AppConfig;
const path = (file: string) => join(config.repoRoot, file);
const read = (file: string) => readFileSync(path(file), "utf8");
function write(file: string, text: string | Buffer) {
  mkdirSync(dirname(path(file)), { recursive: true });
  writeFileSync(path(file), text);
}
function git(...args: string[]) {
  return execFileSync("git", args, { cwd: config.repoRoot, encoding: "utf8" });
}

beforeEach(() => {
  config = loadConfig({ repoRoot: mkdtempSync(join(tmpdir(), "meetsync-ai-")), env: {} });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  write("README.md", ["手写说明", ...["MEETINGS", "TODOS"].flatMap(k =>
    [`<!-- AUTO:${k}_START -->`, `<!-- AUTO:${k}_END -->`])].join("\n"));
  git("add", "README.md");
  git("commit", "-qm", "initial");
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(config.repoRoot, { recursive: true, force: true });
});

const input: OrganizationInput = { sessions: [], todos: [], notes: [], artifacts: [], nextTodoId: "TODO-001" };
const empty = { meetings: [], todoChanges: [], noteLinks: [] };

function plan(i: number): AiOrganizationPlan {
  const sessionId = "s" + i;
  return {
    meetings: [{ sessionId, date: "2026-03-0" + i, title: "实验/评审", summary: "测试",
      discussions: ["对照组"], decisions: [], risks: [], actionItems: ["补实验"] }],
    todoChanges: [{
      ...(i === 1 ? { action: "create" } : { action: "update", id: "TODO-001" }),
      title: "补实验", status: i === 1 ? "todo" : "in_progress", owners: ["小李"],
      progressNote: "进度" + i, sourceMeetingRefs: [sessionId],
      relatedNoteIds: i === 1 ? ["n1"] : [], htmlArtifactSlugs: i === 1 ? ["demo"] : [],
    }],
    noteLinks: i === 1 ? [{ noteId: "n2", todoIds: ["TODO-001"], researchTakeaway: "需增加样本" }] : [],
  };
}

function session(i: number) {
  const { sessionId, date } = plan(i).meetings[0];
  write("raw/qq/" + sessionId + ".json", JSON.stringify({
    sessionId, date, startedAt: date, processed: false, messages: [
      { senderName: "小李", timestamp: 1772323200, text: "先试试  A\n```\n</details>" },
    ],
  }));
}

it("校验严格 JSON 结构，允许 Markdown 代码围栏", () => {
  expect(parseAiOrganizationPlan("```json\n" + JSON.stringify(plan(1)) + "\n```")).toEqual(plan(1));
  expect(() => parseAiOrganizationPlan("bad")).toThrow();
  expect(() => aiOrganizationPlanSchema.parse({ ...empty, extra: true })).toThrow();
  for (const invalid of [{ status: "later" }, { id: undefined }, { extra: true }]) {
    expect(() => aiOrganizationPlanSchema.parse({
      ...empty, todoChanges: [{ ...plan(2).todoChanges[0], ...invalid }],
    })).toThrow();
  }
});

it("缺失或占位密钥不发请求，模拟验证请求参数与响应解析", async () => {
  const request = vi.fn().mockResolvedValue(Response.json({
    choices: [{ message: { content: JSON.stringify(empty) } }],
  }));
  vi.stubGlobal("fetch", request);
  for (const deepseekApiKey of ["", " your_deepseek_api_key_here "]) {
    await expect(new DeepSeekClient({ ...config, deepseekApiKey }).organize(input)).rejects.toThrow("请先");
  }
  expect(request).not.toHaveBeenCalled();
  const client = new DeepSeekClient({ ...config, deepseekApiKey: "mock", deepseekModel: "test-model" });
  expect(await client.organize(input)).toEqual(empty);
  const [url, options] = request.mock.calls[0];
  expect(url).toBe(config.deepseekBaseUrl + "/chat/completions");
  expect(options.headers.Authorization).toBe("Bearer mock");
  expect(JSON.parse(options.body)).toMatchObject({ model: "test-model", response_format: { type: "json_object" } });
});

it("整理两场会议，保留原文、手写内容与历史关联", async () => {
  session(1);
  for (const noteId of ["n1", "n2"]) {
    writeMarkdownFile(path("notes/" + noteId + "/index.md"), { noteId, relatedTodos: ["old"] }, "研究原文");
  }
  write("artifacts/html/demo/meta.json", JSON.stringify({ slug: "demo", sourceUrl: "https://example.invalid/" }));
  write("artifacts/html/demo/index.html", "<script>ignore</script><p>实验结果</p>");
  const organize = vi.fn(async (data: OrganizationInput) => plan(Number(data.sessions[0].sessionId.slice(1))));
  const client = { organize };
  const first = await organizeWithAI(config, { client });
  expect(first.todosCreated).toEqual(["TODO-001"]);
  expect(first.gitDiffStat).toContain("README.md");
  expect(organize.mock.calls[0][0].artifacts[0].excerpt).toBe("实验结果");
  const minutes = read("meetings/2026-03-01-实验_评审.md");
  expect(minutes).toContain("<details><summary>原始 QQ「项目群」发言记录（溯源）</summary>");
  expect(minutes).toMatch(/\d\d:\d\d:\d\d\] 小李：先试试  A\n```\n<\/details>/);
  expect(minutes).toMatch(/AUTO:SUMMARY_START.*<\/details>.*AUTO:SUMMARY_END.*## 人工补充/s);
  expect(JSON.parse(read("raw/qq/s1.json")).processed).toBe(true);
  expect((await organizeWithAI(config, { client })).warnings[0]).toContain("暂无");
  expect(organize).toHaveBeenCalledTimes(1);
  appendFileSync(loadTodos(config)[0].filePath, "\n手动备注\n");
  session(2);
  const second = await organizeWithAI(config, { client, skipPull: true });
  expect(second.processedSessions).toEqual(["s2"]);
  expect(second.todosUpdated).toEqual(["TODO-001"]);
  const [todo] = loadTodos(config);
  expect(todo).toMatchObject({ status: "in_progress", relatedNotes: ["n1", "n2"],
    htmlArtifacts: ["demo"], sourceMeetings: ["s1", "s2"] });
  expect(todo.body).toMatch(/进度1.*手动备注.*2026-03-02.*进度2/s);
  for (const link of ["../notes/n1/index.md", "../meetings/2026-03-02-", "需增加样本",
    "../artifacts/html/demo/preview.png", "../artifacts/html/demo/index.html", "https://example.invalid/"]) {
    expect(todo.body).toContain(link);
  }
  for (const note of loadYuqueNotes(config)) expect(note.relatedTodos).toEqual(["old", "TODO-001"]);
  expect(read("notes/n2/index.md")).toContain("研究原文");
  expect(read("todos/BOARD.md")).toContain("TODO-001");
  expect(read("README.md")).toMatch(/手写说明.*2026-03-02.*TODO-001/s);
});

it("整理期间重新读取会议和笔记，仅替换自动摘要", async () => {
  session(1);
  const minutes = path("meetings/old.md");
  const note = path("notes/n1/index.md");
  const initial = { relatedTodos: ["before"] };
  writeMarkdownFile(minutes, { id: "s1", ...initial }, "old");
  writeMarkdownFile(note, { noteId: "n1", ...initial }, "old");
  const plan1 = plan(1);
  plan1.noteLinks = [];
  plan1.todoChanges[0].htmlArtifactSlugs = [];
  await organizeWithAI(config, { skipPull: true, client: { organize: async () => {
    const edits = { relatedTodos: ["during", "TODO-001"], reviewer: "王" };
    writeMarkdownFile(minutes, { id: "s1", ...edits },
      "前言\n<!-- AUTO:SUMMARY_START -->旧摘要<!-- AUTO:SUMMARY_END -->\n## 人工补充\n保留");
    writeMarkdownFile(note, { noteId: "n1", ...edits }, "手改笔记");
    return plan1;
  } } });
  for (const file of [minutes, note]) {
    expect(readMarkdownFile(file).frontmatter).toMatchObject({
      reviewer: "王", relatedTodos: ["before", "TODO-001", "during"],
    });
  }
  expect(readMarkdownFile(minutes).body).toMatch(/^前言\n.*测试.*\n## 人工补充\n保留$/s);
  expect(readMarkdownFile(minutes).body).not.toContain("旧摘要");
  expect(readMarkdownFile(note).body).toBe("手改笔记");
});

it("不完整计划或无效关联不会写入或标记场次", async () => {
  session(1);
  const bad = plan(1);
  for (const data of [empty, bad]) {
    await expect(organizeWithAI(config, { client: { organize: async () => data }, skipPull: true })).rejects.toThrow();
    expect(JSON.parse(read("raw/qq/s1.json")).processed).toBe(false);
    expect(loadTodos(config)).toEqual([]);
  }
});

it("检查已暂存、工作区和未跟踪内容，拒绝危险提交", async () => {
  write("key.md", "sk-" + "A".repeat(24));
  git("add", "key.md");
  write("key.md", "已移除");
  write("README.md", "_yuque_" + "session=test");
  write("test.txt", "DEEPSEEK_API_KEY = " + "sk-x");
  write("private.pem", ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" "));
  const files = [".env", "tools/.env", ".local/a", "foo/yuque-profile/token", "data.db"];
  for (const file of files) write(file, "x");
  git("add", "-f", ...files);
  const audit = await runPrePushSafetyAudit(config);
  expect(audit.safe).toBe(false);
  for (const file of [...files, "README.md", "test.txt", "private.pem", "key.md"]) {
    expect(audit.blockers.join("\n")).toContain(file);
  }
  await expect(commitAndPush(config, "unsafe")).rejects.toThrow("拦截");
  expect(git("log", "-1", "--format=%s").trim()).toBe("initial");
});

it("超过 25 MiB 警告，超过 50 MiB 拦截", async () => {
  write("large.bin", "");
  truncateSync(path("large.bin"), 25 * 1024 ** 2 + 1);
  expect(await runPrePushSafetyAudit(config)).toMatchObject({ safe: true, warnings: [expect.stringContaining("25")] });
  truncateSync(path("large.bin"), 50 * 1024 ** 2 + 1);
  expect(await runPrePushSafetyAudit(config)).toMatchObject({ safe: false, blockers: [expect.stringContaining("50")] });
});

it("无远端可预览和提交普通 Markdown 与 PNG，忽略本地目录", async () => {
  write(".gitignore", ".local/\n");
  write(".local/secret.db", "x");
  write("preview.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  write("README.md", "新内容");
  expect(await safePullRebase(config)).toEqual({ ok: true, pulled: false });
  expect(await getGitStatus(config)).toMatchObject({ branch: "main", hasRemote: false, ahead: 0, behind: 0 });
  expect((await getDiffPreview(config)).diff).toContain("+新内容");
  expect(await commitAndPush(config, "安全提交")).toEqual({ pushed: false, warnings: [] });
  expect((await getGitStatus(config)).clean).toBe(true);
  expect(git("ls-files")).not.toContain("secret.db");
}, 15000);

it("过滤配置凭据、结构化凭据、禁止路径，保留安全差异", async () => {
  const opts = { ...config, deepseekApiKey: "literal-ai", snowlumaToken: "literal-snow" };
  const values = [opts.deepseekApiKey, opts.snowlumaToken, "_yuque_session" + "=opaque",
    "ctoken" + "=opaque", "Authorization: " + "Bearer opaque",
    JSON.stringify({ cookie: "opaque" }), JSON.stringify({ token: "opaque" })];
  values.forEach((value, i) => write(i + ".txt", "private-line\n" + value));
  write(".env", "private-line");
  git("add", "-f", ".");
  write("0.txt", "also-private");
  write("README.md", "clean-line");
  const audit = await runPrePushSafetyAudit(opts);
  expect(audit.blockers).toHaveLength(values.length + 1);
  const { diff } = await getDiffPreview(opts);
  for (const blocker of audit.blockers) expect(diff).toContain("[已隐藏] " + blocker);
  expect(diff).toContain("+clean-line");
  expect(diff).not.toMatch(/literal-|private|opaque/);
}, 15000);

it.each([true, false])("检查未推送历史中已删除的文件，上游存在 %s", async upstream => {
  if (upstream) {
    git("branch", "base");
    git("branch", "--set-upstream-to=base");
  }
  write("earlier.txt", "configured-value");
  git("add", ".");
  git("commit", "-qm", "first");
  git("rm", "-q", "earlier.txt");
  git("commit", "-qm", "second");
  const opts = { ...config, snowlumaToken: "configured-value" };
  expect(await runPrePushSafetyAudit(opts)).toMatchObject({
    safe: false, blockers: [expect.stringContaining("earlier.txt")],
  });
  expect((await runPrePushSafetyAudit({ ...config, deepseekApiKey: "your_deepseek_api_key_here" })).safe).toBe(true);
});

it("上游已有的敏感删除行不会进入预览", async () => {
  write("README.md", "ctoken" + "=old-secret");
  git("commit", "-qam", "base");
  git("branch", "base");
  git("branch", "--set-upstream-to=base");
  write("README.md", "clean");
  const { diff } = await getDiffPreview(config);
  expect(diff).toContain("[已隐藏] README.md");
  expect(diff).not.toContain("old-secret");
});

it("安全规则和模拟凭据的源代码可正常提交", async () => {
  for (const file of ["../src/ai/git-guard.ts", "ai.test.ts", "qq.test.ts"]) {
    write("code/" + file.split("/").at(-1), readFileSync(join(import.meta.dirname, file)));
  }
  expect((await runPrePushSafetyAudit(config)).blockers).toEqual([]);
});

it("本地上游快进后恢复工作区出现冲突时停止调用模型", async () => {
  git("switch", "-qc", "teammate");
  write("README.md", "上游修改\n");
  git("commit", "-qam", "teammate");
  git("switch", "-q", "main");
  git("remote", "add", "origin", ".");
  git("branch", "--set-upstream-to=teammate", "main");
  write("README.md", "本地修改\n");
  session(1);
  const organize = vi.fn(async () => plan(1));
  expect((await getGitStatus(config)).behind).toBe(1);
  const result = await organizeWithAI(config, { client: { organize } });
  expect(result.warnings[0]).toContain("冲突");
  expect(organize).not.toHaveBeenCalled();
  expect(git("ls-files", "-u")).toContain("README.md");
  expect(read("README.md")).toMatch(/上游修改.*本地修改/s);
  expect(JSON.parse(read("raw/qq/s1.json")).processed).toBe(false);
}, 15000);
