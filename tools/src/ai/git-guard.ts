import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AppConfig, GitStatusSummary } from "../core/types.js";

const execute = promisify(execFile);
type Repo = Pick<AppConfig, "repoRoot">;
const MiB = 1024 ** 2;

async function git(config: Repo, ...args: string[]) {
  const { stdout } = await execute("git", ["-c", "core.quotepath=false", ...args], {
    cwd: config.repoRoot, windowsHide: true, maxBuffer: 52 * MiB,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

async function changes(config: Repo) {
  const raw = await git(config, "status", "--porcelain=v1", "-z", "--no-renames", "-uall");
  return raw.split("\0").filter(Boolean);
}

export async function getGitStatus(config: Repo): Promise<GitStatusSummary & {
  hasRemote: boolean; hasUpstream: boolean; dirtyFiles: string[];
}> {
  const [branchName, remotes, lines] = await Promise.all([
    git(config, "branch", "--show-current"), git(config, "remote"), changes(config),
  ]);
  const branch = branchName.trim();
  const upstream = branch && (await git(config, "for-each-ref", "--format=%(upstream)", "refs/heads/" + branch)).trim();
  const [ahead, behind] = upstream
    ? (await git(config, "rev-list", "--left-right", "--count", "HEAD...@{upstream}")).trim().split(/\s+/).map(Number)
    : [0, 0];
  const dirtyFiles = lines.map(line => line.slice(3));
  return { branch, hasRemote: !!remotes.trim(), hasUpstream: !!upstream, ahead, behind,
    dirtyFiles, changedFiles: dirtyFiles, clean: !dirtyFiles.length };
}

export async function safePullRebase(config: Repo) {
  try {
    const status = await getGitStatus(config);
    const conflicts = () => git(config, "ls-files", "-u");
    if (await conflicts()) throw new Error("冲突");
    if (!status.hasRemote || !status.hasUpstream) return { ok: true, pulled: false };
    await git(config, "pull", "--rebase", "--autostash");
    // Applying the autostash may conflict even when pull exits successfully.
    if (await conflicts()) throw new Error("冲突");
    return { ok: true, pulled: true };
  } catch {
    return { ok: false, pulled: false,
      warning: "Git 同步失败或 rebase 存在冲突，已停止整理。请检查 git status、上游配置及暂存的本地修改。" };
  }
}

export async function getDiffPreview(config: Repo) {
  const statusLines = await changes(config);
  const stats: string[] = [];
  let diff = "";
  const limit = 32_000;
  for (const args of [["--cached"], []]) {
    const base = ["diff", "--no-ext-diff", "--no-textconv", ...args];
    stats.push((await git(config, ...base, "--stat")).trimEnd());
    if (diff.length >= limit) continue;
    try {
      diff += await git(config, ...base, "--unified=3");
    } catch (error) {
      const e = error as { code: string; stdout: string };
      if (e.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
      diff += e.stdout;
    }
  }
  stats.push(...statusLines.filter(line => line.startsWith("?? ")));
  return { statusLines, diffStat: stats.filter(Boolean).join("\n"), diff: diff.slice(0, limit) };
}

const forbidden = /(?:^|\/)(?:\.local|\.env|yuque-profile)(?:\/|$)|\.db$/i;
const secret = /sk-[a-zA-Z0-9]{20,}|DEEPSEEK_API_KEY\s*=\s*sk-|_yuque_session[=]|-----BEGIN\x20[^\r\n]*PRIVATE KEY-----/;

export async function runPrePushSafetyAudit(config: Repo) {
  const blockers = new Set<string>();
  const warnings = new Set<string>();
  function checkSize(path: string, size: number) {
    if (size > 50 * MiB) blockers.add(path + " 超过 50 MB");
    else if (size > 25 * MiB) warnings.add(path + " 超过 25 MB");
    return size <= 50 * MiB;
  }
  function scan(path: string, content: string) {
    if (secret.test(content)) blockers.add(path + " 疑似包含密钥或会话凭据");
  }
  for (const line of await changes(config)) {
    const path = line.slice(3);
    if (forbidden.test(path)) {
      blockers.add(path + " 属于禁止提交的路径");
      continue;
    }
    try {
      // A working copy may already be redacted while the index still holds a secret.
      if (!" ?D".includes(line[0])) {
        const ref = ":" + path;
        if (checkSize(path, Number(await git(config, "cat-file", "-s", ref)))) {
          scan(path, await git(config, "cat-file", "blob", ref));
        }
      }
      if (!" D".includes(line[1])) {
        const file = join(config.repoRoot, path);
        const stat = await lstat(file);
        if (!stat.isFile()) blockers.add(path + " 不是普通文件");
        else if (checkSize(path, stat.size)) scan(path, await readFile(file, "utf8"));
      }
    } catch {
      blockers.add(path + " 无法安全检查");
    }
  }
  return { safe: !blockers.size, blockers: [...blockers], warnings: [...warnings] };
}

export async function commitAndPush(config: Repo, message: string, options: { push?: boolean } = {}) {
  async function verify() {
    const audit = await runPrePushSafetyAudit(config);
    if (!audit.safe) throw new Error("提交被安全检查拦截\n" + audit.blockers.join("\n"));
    return audit;
  }
  await verify();
  if (!message.trim()) throw new Error("提交信息不能为空");
  await git(config, "add", "-A", "--", ".");
  const audit = await verify();
  await git(config, "commit", "-m", message);
  if (options.push) await git(config, "push");
  return { pushed: !!options.push, warnings: audit.warnings };
}
