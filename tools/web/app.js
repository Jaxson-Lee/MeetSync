const $ = s => document.querySelector(s);
const tabs = [...document.querySelectorAll("nav button")];
const view = $("#view"), modal = $("dialog");
let data, tab = 0, busy = false, audited = false;
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(label, fn, cls) {
  const b = el("button", label, cls);
  b.onclick = fn;
  return b;
}
async function api(path, body) {
  const r = await fetch("/api/" + path, body === undefined ? {} : {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)
  });
  const json = await r.json();
  if (!r.ok) throw Error([json.error, ...json.blockers || []].join("\n"));
  return json;
}
function activity(message) { $("#activity").textContent = message; }
function fail(e) { activity(e.message || "无法连接本地服务"); }
async function health(check = false) {
  const {snowluma:q, yuque:y, git:g, deepseekConfigured} = await api("health" + (check ? "?checkYuque=1" : ""));
  $("#qq").textContent = "QQ「" + q.groupName + "」" + (q.online ? "在线" : "离线");
  $("#qq").classList.toggle("online", q.online);
  $("#qq").title = (q.resolvedGroupId || "") + (q.wsConnected ? " 实时采集中" : " 实时采集未连接");
  $("#webui").href = q.webuiUrl;
  $("#yuque").textContent = "语雀小记 · " + (y.loggedIn ? "已登录" : y.warning?.startsWith("尚未") ? "未检查" : "未登录");
  $("#yuque").classList.toggle("online", y.loggedIn);
  $("#branch").textContent = "Git  " + g.branch + " · " + g.dirtyFiles.length + " 项变更";
  $("#warning").textContent = [q.warning, y.warning, !deepseekConfigured && "尚未配置 DeepSeek"].filter(Boolean).join("　");
}
$("#yuque").after(button("检查", () => run("正在检查语雀登录…", async () => {
  await health(true);
  return "登录状态已更新";
})));

function controls() {
  document.querySelectorAll(".actions button,.pill button,#git button").forEach(b => b.disabled = busy);
  $("#commit").disabled = $("#push").disabled = busy || !audited;
}
async function run(label, fn) {
  if (busy) return;
  busy = true;
  controls();
  activity(label);
  try { activity(await fn()); }
  catch (e) { fail(e); }
  finally {
    busy = false;
    controls();
    health().catch(() => {});
  }
}
function repo(path) { return "/repo/" + path.split("/").map(encodeURIComponent).join("/"); }
function open(title) {
  $("#title").textContent = title;
  $("#links").replaceChildren();
  const article = $("dialog article");
  article.replaceChildren();
  if (!modal.open) modal.showModal();
  return article;
}
$("#close").onclick = () => modal.close();
modal.onclose = () => $("dialog article").replaceChildren();
function report(a) {
  const frame = el("iframe");
  frame.sandbox = "allow-scripts";
  frame.title = a.title;
  frame.src = repo(a.indexPath);
  open(a.title).append(frame);
}

// Rebuild only supported markup. Never insert raw note or chat HTML into the page.
function markdown(html, path) {
  const template = el("template");
  template.innerHTML = html;
  function copy(node) {
    if (node.nodeType === 3) return document.createTextNode(node.data);
    const tag = node.localName;
    if (!tag || /^(script|style|iframe|object|svg)$/.test(tag)) return document.createDocumentFragment();
    const out = /^(h[1-6]|p|ul|ol|li|b|strong|i|em|del|blockquote|pre|code|br|hr|table|thead|tbody|tr|td|th|details|summary|img|a|div|span|s|input)$/.test(tag)
      ? el(tag) : document.createDocumentFragment();
    if (tag === "input") {
      out.type = "checkbox";
      out.disabled = true;
      out.checked = node.hasAttribute("checked");
    }
    if (tag === "img" || tag === "a") {
      const raw = node.getAttribute(tag === "img" ? "src" : "href");
      try {
        const url = new URL(raw, location.origin + repo(path));
        if (tag === "a" && /^https:\/\//i.test(raw) && url.protocol === "https:" && !url.username && !url.password) {
          out.href = url.href;
          out.target = "_blank";
          out.rel = "noopener noreferrer";
        } else if (url.origin === location.origin && url.pathname.startsWith("/repo/")) {
          const file = decodeURIComponent(url.pathname.slice(6));
          if (tag === "img" && (file.startsWith("notes/") ||
              /^artifacts\/html\/[a-z0-9_-]+\/preview\.png$/i.test(file))) out.src = url.pathname;
          else if (tag === "a" && file.endsWith(".md")) {
            out.href = "#";
            out.onclick = e => { e.preventDefault(); preview({filePath:file,title:node.textContent}); };
          } else if (tag === "a" && /^(notes|artifacts\/html)\//.test(file)) {
            out.href = url.pathname;
            out.target = "_blank";
            out.rel = "noopener";
          }
        }
      } catch { /* Ignore malformed links. */ }
      if (tag === "img") out.alt = node.getAttribute("alt") || "图片";
    }
    for (const child of node.childNodes) out.append(copy(child));
    return out;
  }
  return [...template.content.childNodes].map(copy);
}
async function preview(item, target = open(item.title)) {
  const path = item.markdownPath || item.filePath;
  const pending = el("p","读取中…");
  target.replaceChildren(pending);
  if (target.closest("dialog")) {
    for (const n of data.notes) if (item.relatedNotes?.includes(n.noteId))
      $("#links").append(button("小记 · " + n.title, () => preview(n)));
    for (const a of data.htmlArtifacts) if (item.htmlArtifacts?.includes(a.slug))
      $("#links").append(button("报告 · " + a.title, () => report(a)));
  }
  try {
    const {html} = await api("file?path=" + encodeURIComponent(path));
    pending.replaceWith(...markdown(html, path));
  } catch (e) { pending.textContent = e.message; }
}
function empty(label) { return el("div",label,"empty"); }
function board() {
  view.className = "board";
  for (const [key,name] of Object.entries({in_progress:"进行中", blocked:"阻塞", todo:"待办", done:"已完成"})) {
    const items = data.todos.filter(t => t.status === key);
    const lane = el("div",null,"lane");
    lane.append(el("h2",name + "  ·  " + items.length));
    for (const t of items) {
      const card = button(t.title, () => preview(t), "card");
      card.append(el("small", [t.id,...t.owners].join(" · ")));
      lane.append(card);
    }
    if (!items.length) lane.append(empty("暂无任务"));
    view.append(lane);
  }
}
function documents(items) {
  if (!items.length) return view.append(empty("暂无记录，请先同步原始数据或整理纪要"));
  view.className = "split";
  const list = el("aside"), article = el("article");
  view.append(list,article);
  for (const item of [...items].reverse()) {
    const b = button(item.title, () => {
      list.querySelector(".active")?.classList.remove("active");
      b.classList.add("active");
      preview(item, article);
    }, "card");
    b.append(el("small", item.date || item.tags.map(t => "#" + t).join(" ")));
    list.append(b);
  }
  list.firstChild.click();
}
function reports() {
  if (!data.htmlArtifacts.length) return view.append(empty("尚未归档 HTML 报告"));
  view.className = "reports";
  for (const a of data.htmlArtifacts) {
    const card = el("div",null,"report"), img = el("img"), link = el("a","新窗口打开 ↗");
    img.src = repo(a.previewPath);
    img.alt = a.title;
    link.href = repo(a.indexPath);
    link.target = "_blank";
    link.rel = "noopener";
    card.append(img,el("h2",a.title));
    if (a.hasDynamicApiWarning) card.append(el("strong","⚠ 依赖动态 API，离线功能可能受限","alert"));
    const row = el("div",null,"row");
    row.append(button("预览报告", () => report(a)),link);
    card.append(row);
    view.append(card);
  }
}
let revision = 0;
async function diff() {
  const id = ++revision;
  audited = false;
  controls();
  $("#audit").textContent = "正在审计…";
  $("#diff").textContent = "";
  const {status:s,diffPreview:p,safetyAudit:a} = await api("git/diff");
  if (id !== revision) return;
  audited = a.safe && !a.blockers.length;
  $("#audit").replaceChildren(el("strong",audited ? "✓ 安全审计通过" : "禁止提交",audited ? "online":"alert"),
    ...[...a.blockers,...a.warnings].map(w => el("div",w,"alert")));
  $("#diff").textContent = [s.branch + "  ↑" + s.ahead + "  ↓" + s.behind,...p.statusLines,p.diffStat,p.diff].join("\n");
  controls();
}
function show(index) {
  tab = index;
  tabs.forEach((b,i) => b.classList.toggle("active", i === tab));
  view.replaceChildren();
  view.className = "";
  $("#git").hidden = tab !== 4;
  if (tab === 4) return diff().catch(e => { $("#audit").textContent = e.message; });
  if (!data) return;
  [board, () => documents(data.meetings), () => documents(data.notes), reports][tab]();
}
async function refresh() {
  data = await api("overview");
  $("#summary").textContent = "原始会话 " + data.rawSessions.length + "　纪要 " + data.meetings.length +
    "　任务 " + data.todos.length + "　小记 " + data.notes.length + "　报告 " + data.htmlArtifacts.length;
  show(tab);
}
tabs.forEach((b,i) => b.onclick = () => show(i));
$("#review").onclick = $("#refresh").onclick = () => show(4);
$("#login").onclick = () => run("请在弹出的语雀窗口扫码…", async () => {
  const r = await api("yuque/login",{});
  return r.loggedIn ? "语雀登录成功" : r.warning || "未完成登录";
});
$("#sync").onclick = () => run("正在同步 QQ、语雀小记与报告…", async () => {
  const {qq:q,yuque:y} = await api("sync/raw",{});
  await refresh();
  return ["同步结束 · 回填 " + q.backfilledCount + " 条消息，新增 " + q.newSessions.length + " 场会话，小记 " +
    y.syncedNotes + " 篇，跳过 " + y.skippedNotes + " 篇，白板 " + y.whiteboardsExported + " 张，报告 " + y.htmlArchived + " 份",q.warning,y.warning].filter(Boolean).join("　");
});
$("#ai").onclick = () => run("正在整理纪要、关联任务并执行安全审计…", async () => {
  const {result:r,safetyAudit:a} = await api("ai/organize",{});
  await refresh();
  return ["纪要 " + r.meetingsWritten.length + " 篇，新增任务 " + r.todosCreated.length + " 项，更新 " + r.todosUpdated.length +
    " 项，关联小记 " + r.notesLinked.length + " 篇",...r.warnings,...a.blockers,...a.warnings].join("　");
});
for (const push of [false,true]) {
  $(push ? "#push" : "#commit").onclick = () => run(push ? "正在提交并推送…" : "正在提交…", async () => {
    const r = await api("git/commit",{message:$("#message").value,push});
    $("#message").value = "";
    await diff();
    return [r.pushed ? "已提交并推送" : "已提交至本地",...r.warnings].join("　");
  });
}
run("正在读取仓库…", async () => { await refresh(); return "本地工作区已就绪"; });
setInterval(() => { if (!busy) health().catch(() => { $("#warning").textContent = "本地服务连接中断"; }); },15000);
