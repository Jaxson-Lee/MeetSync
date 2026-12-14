import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { load } from "cheerio";
import { chromium, type Page } from "playwright";
import { toPosixPath } from "../../core/markdown.js";
import type { AppConfig, HtmlArtifactMeta } from "../../core/types.js";

const staticFile = /\.(?:avif|bmp|gif|ico|jpe?g|png|svgz?|tiff?|webp|pdf|docx?|xlsx?|pptx?|zip|tar|gz|rar|7z|mp[34]|m4[av]|mov|avi|wav|ogg|webm|web[ap]|css|m?js|json|xml|csv|txt|woff2?|ttf|otf)$/i;

export function publicSourceUrl(raw: string) {
  const url = new URL(raw);
  for (const key of [...url.searchParams.keys()]) {
    if (/^(token|access_token|key|secret|auth|signature|cookie)$/i.test(key)) url.searchParams.delete(key);
  }
  return url.href;
}

export function isArchivableHtmlUrl(rawUrl: string, allowlist: readonly string[]) {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.replace(/\.$/, "");
    if (!/^https?:$/.test(url.protocol) || url.username || url.password ||
      /(^|\.)yuque\.(com|cn)$/.test(host) || staticFile.test(decodeURIComponent(url.pathname))) return false;
    return allowlist.some(entry => {
      const pattern = entry.trim().toLowerCase();
      if (isIP(host.replace(/^\[|\]$/g, "")) || /(^|\.)localhost$/.test(host)) {
        return host === pattern || host === "[" + pattern + "]";
      }
      return pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern;
    });
  } catch {
    return false;
  }
}

const dynamicApi = /\b(?:fetch\s*\(|XMLHttpRequest\b|axios\b)/i;

export function extractHtmlSummary(html: string) {
  const $ = load(html);
  const title = $("title").first().text().trim();
  const hasDynamicApiWarning = dynamicApi.test(html);
  $("script,style,noscript,template,svg,[hidden]").remove();
  $("p,li,div,br,h1,h2,h3,h4,h5,h6,tr,td,section").after(" ");
  const excerpt = $("body").text().replace(/\s+/g, " ").trim().slice(0, 1500);
  return { title, excerpt, hasDynamicApiWarning };
}

async function singleFile(url: string, dir: string) {
  const cli = fileURLToPath(import.meta.resolve("single-file-cli/single-file-node.js"));
  const { stdout } = await promisify(execFile)(process.execPath, [
    cli, url, "--block-scripts=false", "--dump-content",
    "--browser-executable-path=" + chromium.executablePath(),
  ], { cwd: dir, windowsHide: true, timeout: 120_000, maxBuffer: 100 * 1024 * 1024 });
  if (!/<html\b/i.test(stdout)) throw new Error("SingleFile 未返回 HTML");
  return stdout;
}

async function inlineStyles(page: Page) {
  return page.evaluate(async () => {
    for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')) {
      try {
        const response = await fetch(link.href);
        if (!response.ok) continue;
        const style = document.createElement("style");
        style.media = link.media;
        style.textContent = (await response.text()).replace(
          /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi,
          (original, _quote, path: string) => {
            if (path.startsWith("#") || path.startsWith("data:")) return original;
            return 'url("' + new URL(path, response.url).href + '")';
          },
        );
        link.replaceWith(style);
      } catch {
        // Leave cross-origin stylesheets linked when CORS prevents reading them.
      }
    }
    if (!document.querySelector("base")) {
      const base = document.createElement("base");
      base.href = document.baseURI;
      document.head.prepend(base);
    }
    return "<!DOCTYPE html>\n" + document.documentElement.outerHTML;
  });
}

async function capture(url: string, dir: string, bundle: typeof singleFile, allowlist: string[]) {
  // Never expose the authenticated Yuque profile to third-party reports.
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const response = await page.goto(url, { waitUntil: "load" });
    if (!response?.ok()) throw new Error("无法加载 HTML 报告");
    if (!isArchivableHtmlUrl(response.url(), allowlist)) throw new Error("报告重定向地址不在归档范围内");
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    const finalUrl = page.url();
    if (!isArchivableHtmlUrl(finalUrl, allowlist)) throw new Error("报告跳转地址不在归档范围内");
    const preview = await page.screenshot({ type: "png" });
    const rendered = await page.content();
    const html = await bundle(finalUrl, dir).catch(() => inlineStyles(page));
    return { preview, rendered, html };
  } finally {
    await browser.close();
  }
}

export async function archiveHtmlPage(
  url: string, sourceNoteId: string, config: AppConfig,
  options: { capture?: typeof capture; bundle?: typeof singleFile } = {},
): Promise<HtmlArtifactMeta> {
  if (!isArchivableHtmlUrl(url, config.htmlArchiveAllowlist)) throw new Error("报告地址不在归档范围内");
  const parsed = new URL(url);
  const name = (parsed.hostname + parsed.pathname).toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").slice(0, 65).replace(/^-|-$/g, "");
  const slug = (name || "report") + "-" + createHash("sha256").update(parsed.href).digest("hex").slice(0, 12);
  const dir = join(config.htmlArtifactsDir, slug);
  await mkdir(dir, { recursive: true });
  const metaPath = join(dir, "meta.json");
  const previous = await readFile(metaPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const ids: string[] = previous ? JSON.parse(previous).sourceNoteIds ?? [] : [];
  const { html, rendered, preview } = await (options.capture ?? capture)(
    parsed.href, dir, options.bundle ?? singleFile, config.htmlArchiveAllowlist);
  const summary = extractHtmlSummary(rendered);
  const base = config.githubPagesHtmlBaseUrl.replace(/\/+$/, "");
  const path = (file: string) => toPosixPath(relative(config.repoRoot, join(dir, file)));
  const meta: HtmlArtifactMeta = {
    slug, sourceUrl: publicSourceUrl(url), title: summary.title || parsed.hostname,
    sourceNoteIds: [...new Set([...ids, sourceNoteId])].sort(),
    capturedAt: new Date().toISOString(), sizeBytes: Buffer.byteLength(html),
    indexPath: path("index.html"), previewPath: path("preview.png"),
    ...(base && { publicUrl: base + "/" + slug + "/" }),
    hasDynamicApiWarning: summary.hasDynamicApiWarning || dynamicApi.test(html),
  };
  await writeFile(join(dir, "index.html"), html);
  await writeFile(join(dir, "preview.png"), preview);
  await writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n");
  return meta;
}
