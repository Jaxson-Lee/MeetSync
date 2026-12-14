import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { chromium, type Page } from "playwright";
import type { AppConfig } from "../../core/types.js";

export async function launchYuqueContext(config: AppConfig, { headless }: { headless: boolean }) {
  await mkdir(dirname(config.yuqueProfileDir), { recursive: true });
  return chromium.launchPersistentContext(config.yuqueProfileDir, {
    headless, deviceScaleFactor: 2,
  });
}

export async function dashboardReady(page: Page, config: AppConfig) {
  const url = new URL(page.url());
  const target = new URL(config.yuqueNotesUrl);
  if (url.origin !== target.origin || /passport|\/login\b/i.test(url.hostname + url.pathname)
    || url.pathname.replace(/\/$/, "") !== target.pathname.replace(/\/$/, "")) return false;
  const login = page.locator(
    'form[action*="login"]:visible, input[type=password]:visible, [class*="login-form"]:visible',
  );
  return !(await login.count()) && await page.locator(
    'main, nav, [class*="dashboard"], [class*="note-list"], [class*="noteList"], [data-note-id], [class*="avatar"]',
  ).first().isVisible();
}

async function check(config: AppConfig, headless: boolean, timeout: number) {
  const context = await launchYuqueContext(config, { headless });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    const response = await page.goto(config.yuqueNotesUrl, { waitUntil: "domcontentloaded" });
    if (headless && !response?.ok()) return { loggedIn: false };
    const deadline = Date.now() + timeout;
    while (!page.isClosed() && Date.now() < deadline) {
      if (await dashboardReady(page, config)) return { loggedIn: true };
      if (headless && /\/login\b|passport/i.test(page.url())) break;
      await page.waitForTimeout(500);
    }
    return { loggedIn: false, warning: "未检测到已登录的语雀笔记页面。" };
  } finally {
    await context.close();
  }
}

export function checkYuqueLoginStatus(config: AppConfig) {
  return check(config, true, 8000).catch(() => ({
    loggedIn: false, warning: "无法检查语雀登录态，请确认 Chromium 可用且登录窗口已关闭。",
  }));
}

export function openYuqueLoginWindow(config: AppConfig, timeout = 180_000) {
  return check(config, false, timeout);
}
