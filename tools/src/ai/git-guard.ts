import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AppConfig, GitStatusSummary } from "../core/types.js";

const execute = promisify(execFile);
type Repo = Pick<AppConfig, "repoRoot"> & Partial<Pick<AppConfig, "deepseekApiKey" | "snowlumaToken">>;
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

export async function getGitReview(config: Repo) {
  const inspection = await inspect(config);
  const { statusLines, blocked } = inspection;
  const safetyAudit = auditResult(inspection);
  const stats: string[] = [];
  let diff = "";
  const limit = 32_000;
  const base = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
  for (const args of [["--cached"], []]) {
    stats.push((await git(config, ...base, ...args, "--stat")).trimEnd());
  }
  for (const line of statusLines) {
    const path = line.slice(3);
    if (blocked.has(path) || line.startsWith("??") || diff.length >= limit) continue;
    try {
      let patch = "";
      const file = ":(literal)" + path;
      if (line[0] !== " ") patch += await git(config, ...base, "--cached", "--", file);
      if (line[1] !== " ") patch += await git(config, ...base, "--", file);
      // Also check deleted lines, including secrets already present upstream.
      if (hasSecret(config, patch.replace(/^[+ -]/gm, ""))) blocked.set(path, credential);
      else diff += patch;
    } catch {
      blocked.set(path, "无法安全预览");
    }
  }
  stats.push(...statusLines.filter(line => line.startsWith("?? ")));
  const notices = [...blocked].map(([path, reason]) => "[已隐藏] " + path + " " + reason + "\n");
  const diffPreview = { statusLines, diffStat: stats.filter(Boolean).join("\n"), diff: notices.join("") + diff.slice(0, limit) };
  return { safetyAudit, diffPreview };
}

export async function getDiffPreview(config: Repo) {
  return (await getGitReview(config)).diffPreview;
}

const forbidden = /(?:^|\/)(?:\.local|\.env|yuque-profile)(?:\/|$)|\.db$/i;
const secret = /sk-[a-zA-Z0-9]{20,}|DEEPSEEK_API_KEY\s*=\s*sk-|-----BEGIN\x20[^\r\n]*PRIVATE KEY-----/;
const credential = "疑似包含密钥或会话凭据";
const auth = /\b(?:_yuque_session|ctoken)["']?\s*[:=]\s*["']?[^\s"',;}&]+|\bauthorization["']?\s*:\s*["']?Bearer\s+[a-z0-9._~+/=-]+|["'](?:cookie|token)["']\s*:\s*["']\s*[^\s"']/i;

function hasSecret(config: Repo, content: string) {
  const api = config.deepseekApiKey?.trim();
  const token = config.snowlumaToken?.trim();
  return (api && api !== "your_deepseek_api_key_here" && content.includes(api)) ||
    (token && content.includes(token)) || secret.test(content) || auth.test(content);
}

async function inspect(config: Repo) {
  const statusLines = await changes(config);
  const blocked = new Map<string, string>();
  const warnings = new Set<string>();
  function checkSize(path: string, size: number) {
    if (size > 50 * MiB) blocked.set(path, "超过 50 MB");
    else if (size > 25 * MiB) warnings.add(path + " 超过 25 MB");
    return size <= 50 * MiB;
  }
  function scan(path: string, content: string) {
    if (hasSecret(config, content)) blocked.set(path, credential);
  }
  // Raw records retain paths and intermediate versions even after deletion or rename.
  const head = await git(config, "rev-parse", "--verify", "--quiet", "HEAD").catch(error => {
    if (error.code !== 1) throw error;
  });
  if (head) {
    const upstream = await git(config, "rev-parse", "--verify", "--quiet", "@{upstream}").catch(error => {
      if (error.code !== 1 && error.code !== 128) throw error;
    });
    const records = (await git(config, "log", "--format=", "--raw", "-z", "--no-abbrev", "-m",
      "--root", "--no-renames", upstream ? "@{upstream}..HEAD" : "HEAD", "--")).split("\0");
    const seen = new Set<string>();
    for (let i = 0; i < records.length - 1; i += 2) {
      const [, mode, , oid, status] = records[i].trim().split(" ");
      const path = records[i + 1];
      if (status === "D") continue;
      if (forbidden.test(path)) blocked.set(path, "属于禁止提交的路径");
      else if (!mode.startsWith("100")) blocked.set(path, "不是普通文件");
      else if (!seen.has(oid + ":" + path)) {
        seen.add(oid + ":" + path);
        if (checkSize(path, Number(await git(config, "cat-file", "-s", oid)))) {
          scan(path, await git(config, "cat-file", "blob", oid));
        }
      }
    }
  }
  for (const line of statusLines) {
    const path = line.slice(3);
    if (forbidden.test(path)) {
      blocked.set(path, "属于禁止提交的路径");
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
        if (!stat.isFile()) blocked.set(path, "不是普通文件");
        else if (checkSize(path, stat.size)) scan(path, await readFile(file, "utf8"));
      }
    } catch {
      blocked.set(path, "无法安全检查");
    }
  }
  return { statusLines, blocked, warnings: [...warnings] };
}

function auditResult({ blocked, warnings }: Awaited<ReturnType<typeof inspect>>) {
  const blockers = [...blocked].map(([path, reason]) => path + " " + reason);
  return { safe: !blockers.length, blockers, warnings };
}

export async function runPrePushSafetyAudit(config: Repo) {
  return auditResult(await inspect(config));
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
  if (options.push) {
    await verify();
    await git(config, "push");
  }
  return { pushed: !!options.push, warnings: audit.warnings };
}
