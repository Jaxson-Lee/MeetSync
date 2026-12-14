import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "dotenv";
import type { AppConfig } from "./types.js";

function readEnv(path: string) {
  try {
    return parse(readFileSync(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {};
  }
}

function positive(value: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= max ? n : fallback;
}

export function loadConfig(
  overrides: Partial<AppConfig> & { env?: NodeJS.ProcessEnv } = {},
): AppConfig {
  const { env = process.env, ...options } = overrides;
  const repoRoot = resolve(options.repoRoot ?? resolve(import.meta.dirname, "../../.."));
  const path = (name: string) => resolve(repoRoot, name);
  const e = { ...readEnv(path("tools/.env")), ...env };
  const localDir = path(options.localDir ?? ".local");
  const hosts = e.HTML_ARCHIVE_ALLOWLIST ??
    "*.github.io,*.vercel.app,*.netlify.app,*.pages.dev,localhost,127.0.0.1";

  return {
    consolePort: positive(e.CONSOLE_PORT, 3456, 65535),
    snowlumaWsUrl: e.SNOWLUMA_WS_URL || "ws://127.0.0.1:3001",
    snowlumaHttpUrl: e.SNOWLUMA_HTTP_URL || "http://127.0.0.1:3000",
    snowlumaToken: e.SNOWLUMA_TOKEN ?? "",
    snowlumaWebuiUrl: e.SNOWLUMA_WEBUI_URL || "http://127.0.0.1:5099",
    qqTargetGroupName: e.QQ_TARGET_GROUP_NAME || "项目群",
    qqTargetGroupId: e.QQ_TARGET_GROUP_ID ?? "",
    qqSessionGapMinutes: positive(e.QQ_SESSION_GAP_MINUTES, 120),
    yuqueNotesUrl: e.YUQUE_NOTES_URL || "https://www.yuque.com/dashboard/notes",
    htmlArchiveAllowlist: hosts.split(",").map(host => host.trim()).filter(Boolean),
    githubPagesHtmlBaseUrl: e.GITHUB_PAGES_HTML_BASE_URL ?? "",
    deepseekBaseUrl: e.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1",
    deepseekApiKey: e.DEEPSEEK_API_KEY ?? "",
    deepseekModel: e.DEEPSEEK_MODEL || "deepseek-chat",
    ...options,
    repoRoot,
    meetingsDir: path(options.meetingsDir ?? "meetings"),
    todosDir: path(options.todosDir ?? "todos"),
    notesDir: path(options.notesDir ?? "notes"),
    htmlArtifactsDir: path(options.htmlArtifactsDir ?? "artifacts/html"),
    rawQqDir: path(options.rawQqDir ?? "raw/qq"),
    rawYuqueDir: path(options.rawYuqueDir ?? "raw/yuque"),
    localDir,
    dbPath: path(options.dbPath ?? resolve(localDir, "buffer.db")),
    yuqueProfileDir: path(options.yuqueProfileDir ?? resolve(localDir, "yuque-profile")),
  };
}
