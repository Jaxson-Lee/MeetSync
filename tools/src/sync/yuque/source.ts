import type { BrowserContext, Page } from "playwright";
import type { AppConfig } from "../../core/types.js";
import { dashboardReady } from "./browser.js";

export interface YuqueNote {
  noteId: string;
  title: string;
  html: string;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
  sourceUrl?: string;
  raw?: unknown;
}

export const noteSelector = '[data-note-id], .note-item, [class*="noteItem"], article';
export const boardSelector = [
  "[data-whiteboard]", "[data-board-id]", ".whiteboard", ".diagram",
  ...["whiteboard", "board", "diagram", "drawio", "mindmap"].flatMap(type =>
    ["data-card-key", "data-type", "data-card-type", "name"].map(key => '[' + key + '="' + type + '"]')),
  'iframe[src*="whiteboard"]', 'iframe[src*="diagram"]',
].join(",");

type Row = Record<string, unknown>;

function normalize(item: Row, dashboard: string): YuqueNote | undefined {
  const id = item.id ?? item.note_id ?? item.noteId;
  const html = item.body_html ?? item.html ?? item.body ?? item.content;
  if (id == null || typeof html !== "string") return;
  const tags = Array.isArray(item.tags) ? item.tags.map(tag => String(tag?.name ?? tag)) : [];
  return {
    noteId: String(id), html, tags, raw: item,
    title: String(item.title || "笔记 " + id),
    sourceUrl: new URL(String(item.url || item.sourceUrl || "?note_id=" + encodeURIComponent(String(id))), dashboard).href,
    createdAt: String(item.created_at ?? item.createdAt ?? ""),
    updatedAt: String(item.updated_at ?? item.updatedAt ?? ""),
  };
}

async function apiNotes(page: Page, dashboard: string) {
  const notes = new Map<string, YuqueNote>();
  let offset = 0;
  while (true) {
    const payload = await page.evaluate(async start => {
      const response = await fetch("/api/modules/note/notes/NoteController/index?limit=50&offset=" + start, {
        credentials: "same-origin", headers: { Accept: "application/json" },
      });
      return response.ok ? await response.json() : null;
    }, offset);
    const data = payload?.data ?? payload;
    const rows = Array.isArray(data) ? data : data?.notes ?? data?.list ?? data?.items;
    if (!Array.isArray(rows)) return;
    const before = notes.size;
    for (const row of rows) {
      const note = normalize(row, dashboard);
      if (!note) return;
      notes.set(note.noteId, note);
    }
    const more = data.has_more ?? data.hasMore ?? payload.meta?.has_more ?? payload.has_more;
    const total = data.total ?? payload.meta?.total ?? payload.total;
    if (!rows.length || notes.size === before) {
      if (more || total > notes.size) return;
      break;
    }
    // Some deployments cap the page size below the requested limit.
    if (more === false || (total != null && notes.size >= total)) break;
    offset += rows.length;
  }
  return [...notes.values()];
}

async function domNotes(page: Page, dashboard: string) {
  const cards = page.locator(noteSelector);
  const notes = new Map<string, YuqueNote>();
  let unchanged = 0;
  while (unchanged < 2 && await cards.count()) {
    const rows = await cards.evaluateAll(elements => elements.map(card => ({
      id: card.getAttribute("data-note-id") || card.getAttribute("data-id") || card.id ||
        card.querySelector<HTMLAnchorElement>('a[href*="note_id="]')?.search.split("note_id=")[1]?.split("&")[0],
      title: card.querySelector("h1,h2,h3,[class*=title]")?.textContent?.trim(),
      html: (card.querySelector('[class*="content"], [class*="lake"]') ?? card).innerHTML,
      updatedAt: card.querySelector("time")?.dateTime,
    })));
    const before = notes.size;
    for (const row of rows) {
      if (!row.id) continue;
      const note = normalize(row, dashboard);
      if (note) notes.set(note.noteId, note);
    }
    unchanged = before === notes.size ? unchanged + 1 : 0;
    await cards.last().scrollIntoViewIfNeeded();
    await page.waitForTimeout(600);
  }
  if (!notes.size) throw new Error("无法从语雀接口或页面读取笔记，请检查登录态及页面结构。");
  return [...notes.values()];
}

export async function fetchYuqueNotes(config: AppConfig, context: BrowserContext) {
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(config.yuqueNotesUrl, { waitUntil: "domcontentloaded" });
  const notes = await apiNotes(page, config.yuqueNotesUrl).catch(() => undefined);
  if (notes) return notes;
  await page.locator(noteSelector).first().waitFor({ timeout: 8000 }).catch(() => {});
  if (!await dashboardReady(page, config)) throw new Error("无法打开语雀笔记页面。");
  return domNotes(page, config.yuqueNotesUrl);
}

export async function renderBoard(context: BrowserContext, dashboard: string, note: YuqueNote, index: number) {
  // Capture the live widget, including canvases and cross-origin frames.
  const page = await context.newPage();
  try {
    const target = new URL(note.sourceUrl || dashboard);
    if (target.origin !== new URL(dashboard).origin) throw new Error("无效笔记来源");
    await page.goto(target.href, { waitUntil: "load" });
    const id = note.noteId.replace(/["\\]/g, "\\$&");
    const card = page.locator('[data-note-id="' + id + '"], [data-id="' + id + '"], [id="' + id + '"]');
    const outerBoard = ":is(" + boardSelector + "):not(:is(" + boardSelector + ") *)";
    const board = card.first().locator(outerBoard).nth(index);
    await board.waitFor({ timeout: 10_000 });
    await board.scrollIntoViewIfNeeded();
    await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
    const svg = await board.evaluate(node => {
      const drawing = node.matches("svg") ? node : node.querySelector("svg");
      return drawing && !node.querySelector("canvas,iframe")
        ? new XMLSerializer().serializeToString(drawing) : null;
    });
    if (svg) return { data: Buffer.from(svg), extension: "svg" };
    return { data: await board.screenshot({ type: "png", scale: "device" }), extension: "png" };
  } finally {
    await page.close();
  }
}

