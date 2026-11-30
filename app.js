// Zotero Library MCP App page logic. Protocol boundary mirrors the Qoder minimal
// example: accept messages only from the parent container, correlate requests,
// enable actions from declared host capabilities, and clean up on teardown.
const $ = id => document.getElementById(id)
const pending = new Map()
let seq = 0, ready = false, closed = false
let hostCaps = {}, hostCtx = {}
let lastToolResult = null

const send = m => window.parent.postMessage({ jsonrpc: "2.0", ...m }, "*")
function request(method, params) {
  if (closed || pending.size >= 64) return Promise.reject(new Error("应用不可用，请重新打开。"))
  const id = `zot-${++seq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("请求超时，结果未确认，请刷新后重试。")) }, 60000)
    pending.set(id, { resolve, reject, timer })
    try { send({ id, method, params }) } catch { clearTimeout(timer); pending.delete(id); reject(new Error("无法连接宿主，请重新打开应用。")) }
  })
}
async function callTool(name, args = {}) {
  const r = await request("tools/call", { name, arguments: args })
  if (r?.isError) throw new Error(r?.content?.[0]?.text || r?.structuredContent?.message || "工具调用失败")
  return r?.structuredContent ?? { text: (r?.content || []).map(b => b.text || "").join("\n") }
}
function b64ToBytes(b64) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u }
let toastTimer
let progressTimer
function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 2600) }
function overlay(title, text, btn) {
  $("ovTitle").textContent = title; $("ovText").textContent = text
  const b = $("ovBtn"); if (btn) { b.hidden = false; b.textContent = btn.label; b.onclick = btn.fn } else b.hidden = true
  $("overlay").classList.add("open")
}
const hideOverlay = () => $("overlay").classList.remove("open")
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast("已复制到剪贴板") }
  catch {
    const ta = document.createElement("textarea"); ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta); ta.select()
    try { document.execCommand("copy"); toast("已复制到剪贴板") } catch { toast("复制失败，请手动选择文本") }
    ta.remove()
  }
}

// ---- state -----------------------------------------------------------------
const state = {
  collections: [], groups: [], searches: [], tags: [],
  scope: { type: "library", key: "", name: "我的文库" },
  activeTag: "", query: "", qmode: "titleCreatorYear",
  items: [], total: 0, start: 0, limit: 50,
  selectedKey: "", detail: null,
  writeEnabled: false, writeAuthorized: false,
  contextItems: [],
  selectedKeys: new Set(), recent: [], outlineTab: "toc",
  reader: null, // {itemKey, attachmentKey, doc, scale, pages, rendered, title, parentKey}
}

// ---- context (cite into conversation) --------------------------------------
function updateCtxBadge() {
  const n = state.contextItems.length
  $("ctxBadge").hidden = n === 0; $("ctxClear").hidden = n === 0
  $("ctxBadge").textContent = `已加入对话 ${n}`
}
async function pushContext() {
  if (!hostCaps.updateModelContext) { toast("当前宿主不支持「加入对话」"); return }
  try {
    await request("ui/update-model-context", state.contextItems.length ? { content: state.contextItems } : {})
    updateCtxBadge()
  } catch (e) { toast("加入对话未确认，请在会话侧核对，勿重复点击") }
}
function cite(text, title, group) {
  state.contextItems.push({ type: "text", text, _meta: { "qoder/title": title.slice(0, 80), "qoder/group": { title: group || "Zotero 文献" } } })
  void pushContext(); toast("已加入对话，发送消息时一并带给模型")
}
function citeItem(it) {
  const ref = `${it.title}${it.creators ? `（${it.creators}${it.year ? ", " + it.year : ""}）` : ""}${it.publication ? `. ${it.publication}` : ""}${it.doi ? `. DOI: ${it.doi}` : ""}`
  cite(`[文献] ${ref}\nZotero key: ${it.key}`, it.title, "Zotero 文献")
}

// ---- modal & export download -----------------------------------------------
let modalOk = null
function openModal(title, bodyHtml, onOk, okLabel) {
  $("mTitle").textContent = title; $("mBody").innerHTML = bodyHtml
  $("mOk").textContent = okLabel || "确定"; modalOk = onOk
  $("modal").hidden = false
  const first = $("mBody").querySelector("input,textarea"); if (first) first.focus()
}
function closeModal() { $("modal").hidden = true; modalOk = null }
async function downloadExport(keys, format) {
  try {
    const r = await callTool("zotero_export_items", { keys, format })
    if (hostCaps.downloadFile) {
      const res = await request("ui/download-file", { contents: [{ type: "resource", resource: { uri: "file:///" + r.filename, mimeType: r.mime, text: r.text } }] })
      if (res && res.isError) toast("已取消保存"); else toast("已保存 " + r.filename)
    } else { await copyText(r.text); toast("宿主不支持下载，内容已复制") }
  } catch (e) { toast(e.message) }
}

// ---- tree & tags -----------------------------------------------------------
function renderTree() {
  const tree = $("tree"); tree.innerHTML = ""
  const mk = (label, opts, depth = 0, count) => {
    const n = document.createElement("div"); n.className = "tnode"; n.style.paddingLeft = (6 + depth * 12) + "px"
    n.tabIndex = 0; n.setAttribute("role", "treeitem")
    const active = state.scope.type === opts.type && state.scope.key === (opts.key || "") && !state.query
    if (active) n.classList.add("active")
    n.innerHTML = `<span class="tw">${opts.tw || ""}</span><span class="lbl"></span>${count != null ? `<span class="cnt">${count}</span>` : ""}`
    n.querySelector(".lbl").textContent = label
    const go = () => { state.query = ""; $("search").value = ""; state.activeTag = ""; state.scope = { type: opts.type, key: opts.key || "", name: label, groupId: opts.groupId }; state.start = 0; renderTree(); renderTags(); loadItems() }
    n.onclick = go; n.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go() } }
    tree.appendChild(n); return n
  }
  const sec = t => { const d = document.createElement("div"); d.className = "tree-sec"; d.textContent = t; tree.appendChild(d) }
  if (state.recent.length) {
    sec("最近阅读")
    for (const r of state.recent.slice(0, 8)) {
      const n = document.createElement("div"); n.className = "tnode"; n.tabIndex = 0
      n.innerHTML = `<span class="tw">🕘</span><span class="lbl"></span><span class="cnt">p.${r.page}</span>`
      n.querySelector(".lbl").textContent = r.title || r.key
      const go = () => openReader(r.key)
      n.onclick = go; n.onkeydown = e => { if (e.key === "Enter") go() }
      tree.appendChild(n)
    }
  }
  sec("我的文库")
  mk("全部条目", { type: "library", tw: "🏠" })
  const byParent = {}
  for (const c of state.collections) (byParent[c.parentKey || ""] ||= []).push(c)
  const walk = (parentKey, depth) => {
    for (const c of (byParent[parentKey] || []).sort((a, b) => a.name.localeCompare(b.name, "zh"))) {
      const hasKids = (byParent[c.key] || []).length > 0
      mk(c.name, { type: "collection", key: c.key, tw: hasKids ? "▸" : "·" }, depth)
      if (hasKids) walk(c.key, depth + 1)
    }
  }
  walk("", 1)
  mk("回收站", { type: "trash", tw: "🗑" })
  if (state.groups.length) { sec("群组文库（只读）"); for (const g of state.groups) mk(g.name, { type: "group", key: g.id, groupId: g.id, tw: "👥" }) }
  if (state.searches.length) { sec("已保存搜索"); for (const s of state.searches) mk(s.name, { type: "search", key: s.key, tw: "🔍" }) }
}
function renderTags() {
  const body = $("tagsBody"); body.innerHTML = ""
  if (!state.tags.length) { body.innerHTML = '<span class="hint">无标签</span>'; return }
  for (const t of state.tags.slice(0, 200)) {
    const el = document.createElement("span"); el.className = "tag"; el.textContent = `${t.tag} (${t.numItems})`; el.tabIndex = 0
    if (state.activeTag === t.tag) el.classList.add("active")
    const go = () => { state.activeTag = state.activeTag === t.tag ? "" : t.tag; state.start = 0; renderTags(); loadItems() }
    el.onclick = go; el.onkeydown = e => { if (e.key === "Enter") go() }
    body.appendChild(el)
  }
}

// ---- item list -------------------------------------------------------------
function scopeArgs() {
  const a = { limit: state.limit, start: state.start }
  if (state.query) { a.q = state.query; a.qmode = state.qmode }
  if (state.activeTag) a.tag = state.activeTag
  if (!state.query) {
    if (state.scope.type === "collection") a.collectionKey = state.scope.key
    else if (state.scope.type === "search") a.searchKey = state.scope.key
    else if (state.scope.type === "group") a.groupId = state.scope.groupId
    else if (state.scope.type === "trash") a.scope = "trash"
  }
  return a
}
async function loadItems() {
  const list = $("itemList"); list.innerHTML = '<div class="empty"><span class="spin"></span> 加载中…</div>'
  $("listTitle").textContent = state.query ? `检索：${state.query}` : state.scope.name + (state.activeTag ? ` · #${state.activeTag}` : "")
  try {
    if (state.query && state.qmode === "semantic") {
      try {
        const sr = await callTool("semantic_search", { query: state.query, limit: state.limit })
        const arr = sr.results || sr.items || []
        state.items = arr.map(x => ({ key: x.key || x.itemKey, title: x.title || "", creators: x.creators || "", year: x.year || "", tags: x.tags || [], itemType: x.itemType || "" }))
        state.total = state.items.length; renderItems(); return
      } catch (e) { toast("语义检索不可用（需在 Zotero MCP 设置启用 semantic），改用全文检索"); state.qmode = "everything"; $("searchMode").value = "everything" }
    }
    const r = await callTool("zotero_list_items", scopeArgs())
    state.items = r.items || []; state.total = r.total ?? state.items.length
    renderItems()
  } catch (e) { list.innerHTML = `<div class="empty">加载失败：${esc(e.message)}<br><button onclick="location.hash='';window.__reload&&window.__reload()">重试</button></div>` }
}
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])) }
const TYPE_LABEL = { journalArticle: "期刊", conferencePaper: "会议", book: "图书", bookSection: "章节", thesis: "学位论文", report: "报告", preprint: "预印本", patent: "专利", webpage: "网页", document: "文档" }
function renderItems() {
  const list = $("itemList"); list.innerHTML = ""
  $("listCount").textContent = `${state.total} 条`
  $("pageInfo").textContent = state.total ? `${state.start + 1}–${Math.min(state.start + state.limit, state.total)} / ${state.total}` : ""
  $("prevPage").disabled = state.start <= 0
  $("nextPage").disabled = state.start + state.limit >= state.total
  if (!state.items.length) { list.innerHTML = '<div class="empty">这里还没有条目。<br>换个分类、清空检索或标签试试。</div>'; return }
  for (const it of state.items) {
    const row = document.createElement("div"); row.className = "item"; row.tabIndex = 0; row.dataset.key = it.key
    if (it.key === state.selectedKey) row.classList.add("active")
    const tags = (it.tags || []).slice(0, 5).map(t => `<span>${esc(t)}</span>`).join("")
    row.innerHTML = `<div class="t"><input type="checkbox" class="sel" data-sel="${it.key}" ${state.selectedKeys.has(it.key) ? "checked" : ""} aria-label="选择用于对比">${esc(it.title)}</div>
      <div class="m"><span class="itype">${esc(TYPE_LABEL[it.itemType] || it.itemType || "条目")}</span>${it.creators ? `<span>${esc(it.creators)}</span>` : ""}${it.year ? `<span>${esc(it.year)}</span>` : ""}${it.publication ? `<span>${esc(it.publication)}</span>` : ""}</div>
      ${tags ? `<div class="tg">${tags}</div>` : ""}`
    const cb = row.querySelector(".sel")
    cb.onclick = e => { e.stopPropagation(); if (cb.checked) state.selectedKeys.add(it.key); else state.selectedKeys.delete(it.key); $("compareBtn").hidden = state.selectedKeys.size < 2 }
    row.onclick = () => selectItem(it.key)
    row.ondblclick = () => openReader(it.key)
    row.onkeydown = e => { if (e.key === "Enter") selectItem(it.key); if (e.key === " ") { e.preventDefault(); openReader(it.key) } }
    list.appendChild(row)
  }
  $("compareBtn").hidden = state.selectedKeys.size < 2
}
async function selectItem(key) {
  state.selectedKey = key
  document.querySelectorAll(".item").forEach(el => el.classList.toggle("active", el.dataset.key === key))
  const d = $("detail"); d.classList.add("open"); d.innerHTML = '<div class="d-pad"><span class="spin"></span> 加载详情…</div>'
  try { state.detail = await callTool("zotero_get_item", { key }); renderDetail() }
  catch (e) { d.innerHTML = `<div class="d-pad">详情加载失败：${esc(e.message)}</div>` }
}
function renderDetail() {
  const { item, attachments, notes, annotations } = state.detail
  const d = $("detail")
  const pdf = attachments.find(a => a.contentType === "application/pdf")
  const metrics = journalMetrics(item)
  const rows = [
    ["作者", item.creators], ["年份", item.year], ["出处", item.publication], ["DOI", item.doi],
    ["类型", TYPE_LABEL[item.itemType] || item.itemType], ["key", item.key],
  ].filter(([, v]) => v).map(([k, v]) => `<div class="d-row"><b>${k}</b><span>${esc(v)}</span></div>`).join("")
  const annHtml = annotations.slice(0, 50).map(a => `<div class="ann" style="border-left-color:${esc(a.color || "#ffd400")}" data-ann="${a.key}"><div>${esc(a.text || "(无原文)")}</div>${a.comment ? `<div class="ac">💬 ${esc(a.comment)}</div>` : ""}<div class="ck">p.${esc(a.pageLabel || "?")} · ${esc(a.type)}</div></div>`).join("") || '<span class="hint">无标注</span>'
  const noteHtml = notes.map(n => `<div class="child" data-note="${n.key}"><div>${esc(n.text.slice(0, 120))}${n.text.length > 120 ? "…" : ""}</div><div class="ck">笔记 ${n.key}</div><div class="annedit"><button data-nedit2="${n.key}">编辑</button></div></div>`).join("") || '<span class="hint">无笔记</span>'
  const attHtml = attachments.map(a => `<div class="child" data-att="${a.key}"><div>${esc(a.filename || a.title)}</div><div class="ck">${esc(a.contentType || a.itemType)}${a.linkMode === "linked_url" ? " · 链接" : ""}</div></div>`).join("") || '<span class="hint">无附件</span>'
  d.innerHTML = `<div class="d-pad">
    <div class="d-title">${esc(item.title)}</div>
    <div class="d-actions">
      ${pdf ? '<button class="primary" id="dRead">精读 PDF</button>' : ""}
      <button id="dCite">加入对话</button>
      <button id="dFull">全文进对话</button>
      <button id="dApa">复制 APA</button>
      <button id="dGbt">复制 GB/T</button>
    </div>
    <div class="d-actions">
      <button id="dExpRis">导出 RIS</button><button id="dExpBib">导出 BibTeX</button><button id="dExpCsv">导出 CSV</button><button id="dExpMd">导出 Markdown</button>
    </div>
    ${rows}
    ${metrics.length ? `<div class="d-sec">期刊指标</div>` + metrics.map(([k, v]) => `<div class="d-row"><b>${esc(k)}</b><span>${esc(v)}</span></div>`).join("") : ""}
    ${item.abstractNote ? `<div class="d-sec">摘要</div><div class="d-abs">${esc(item.abstractNote)}</div>` : ""}
    <div class="d-sec">附件 (${attachments.length})</div>${attHtml}
    <div class="d-sec">标注 (${annotations.length})</div>${annHtml}
    <div class="d-sec">笔记 (${notes.length})</div>${noteHtml}
  </div>`
  const rd = $("dRead"); if (rd) rd.onclick = () => openReader(item.key)
  $("dCite").onclick = () => citeItem(item)
  $("dFull").onclick = async () => { try { const ft = await callTool("zotero_get_fulltext", { key: item.key, maxChars: 100000 }); cite(`[全文] ${item.title}\n${ft.content}${ft.truncated ? "\n…（全文过长已截断）" : ""}`, item.title, "Zotero 全文") } catch (e) { toast(e.message) } }
  $("dApa").onclick = () => copyBib(item.key, "apa")
  $("dGbt").onclick = () => copyBib(item.key, "gbt7714")
  $("dExpRis").onclick = () => downloadExport([item.key], "ris")
  $("dExpBib").onclick = () => downloadExport([item.key], "bibtex")
  $("dExpCsv").onclick = () => downloadExport([item.key], "csv")
  $("dExpMd").onclick = () => downloadExport([item.key], "markdown")
  d.querySelectorAll("[data-nedit2]").forEach(b => b.onclick = e => { e.stopPropagation(); const n = notes.find(x => x.key === b.dataset.nedit2); openModal("编辑笔记", `<textarea id="neText2">${esc(n.html || n.text)}</textarea>`, async () => { try { await callTool("zotero_update_note", { key: n.key, note: $("neText2").value }); closeModal(); toast("已保存笔记"); selectItem(item.key) } catch (err) { toast(err.message) } }, "保存") })
  d.querySelectorAll("[data-att]").forEach(el => el.onclick = () => openReader(el.dataset.att))
  d.querySelectorAll("[data-note]").forEach(el => el.onclick = () => { const n = notes.find(x => x.key === el.dataset.note); cite(`[笔记] ${item.title}\n${n.text}`, `笔记 ${n.key}`, "Zotero 笔记") })
  d.querySelectorAll("[data-ann]").forEach(el => el.onclick = () => { const a = annotations.find(x => x.key === el.dataset.ann); cite(`[标注 p.${a.pageLabel}] "${a.text}"${a.comment ? ` — 评论：${a.comment}` : ""} — ${item.title}`, `标注 ${a.key}`, "Zotero 标注"); if (state.reader) locateAnnotation(a) })
}
async function copyBib(key, style) {
  try { const r = await callTool("zotero_format_bibliography", { keys: [key], style }); await copyText(r.entries.join("\n\n")) }
  catch (e) { toast(e.message) }
}

// ---- PDF reader ------------------------------------------------------------
class ToolCMapFactory { async fetch({ name }) { const r = await callTool("zotero_get_pdf_asset", { kind: "cmap", name: name + ".bcmap" }); return { cMapData: b64ToBytes(r.base64), compressionType: 1 } } }
class ToolFontFactory { async fetch({ filename }) { const r = await callTool("zotero_get_pdf_asset", { kind: "font", name: filename }); return b64ToBytes(r.base64) } }
let pdfObserver = null
let renderActive = 0
const renderQueue = []
function enqueueRender(num) { renderQueue.push(num); pumpRender() }
function pumpRender() {
  while (renderActive < 2 && renderQueue.length) {
    const n = renderQueue.shift(); renderActive++
    renderPage(n).finally(() => { renderActive--; pumpRender() })
  }
}
async function openReader(key) {
  hideOverlay()
  $("browseView").style.display = "none"; $("detail").classList.remove("open"); $("readerView").classList.add("open")
  $("pdfWrap").innerHTML = '<div class="empty"><span class="spin"></span> 正在加载 PDF…</div>'
  $("readerTitle").textContent = "加载中…"
  try {
    const info = await callTool("zotero_get_attachment_info", { key })
    const total = info.size || 0
    const chunks = []; let offset = 0, eof = false, got = 0
    while (!eof) {
      const r = await callTool("zotero_read_attachment_chunk", { key: info.attachmentKey, offset, length: 786432 })
      const bytes = b64ToBytes(r.base64); chunks.push(bytes); got += bytes.length; offset += bytes.length; eof = r.eof || bytes.length === 0
      $("pdfWrap").innerHTML = `<div class="empty"><span class="spin"></span> 正在加载 PDF… ${total ? Math.round(got / total * 100) + "%" : (got / 1048576).toFixed(1) + " MB"}</div>`
      if (got > 200 * 1048576) throw new Error("PDF 超过 200 MB，暂不支持。")
    }
    const data = new Uint8Array(got); let p = 0; for (const c of chunks) { data.set(c, p); p += c.length }
    const doc = await pdfjsLib.getDocument({ data, CMapReaderFactory: ToolCMapFactory, StandardFontDataFactory: ToolFontFactory, cMapPacked: true, isEvalSupported: false, useWorkerFetch: false }).promise
    let parentKey = key, title = info.filename
    try { const it = await callTool("zotero_get_item", { key: info.parentItem || key, includeChildren: false }); parentKey = it.item.key; title = it.item.title } catch { /* keep */ }
    let resumePage = 1, scale = 1.3
    try { const rs = await callTool("zotero_get_reading_state", { key: parentKey }); if (rs && rs.page) { resumePage = rs.page.page || 1; scale = rs.page.scale || 1.3 } } catch { /* first read */ }
    let outline = null; try { outline = await doc.getOutline() } catch { /* no bookmarks */ }
    state.reader = { itemKey: parentKey, attachmentKey: info.attachmentKey, doc, scale, rendered: new Map(), title, numPages: doc.numPages, outline }
    $("readerTitle").textContent = title
    $("readerTitle").title = title
    $("pageJump").max = doc.numPages
    await buildPages()
    if (resumePage > 1) { const div = $("pdfWrap").querySelector(`[data-page="${resumePage}"]`); if (div) div.scrollIntoView({ block: "start" }) }
    void loadOutline()
  } catch (e) {
    $("pdfWrap").innerHTML = `<div class="empty">PDF 加载失败：${esc(e.message)}<br><button id="rdRetry">重试</button> <button id="rdBack2">返回文库</button></div>`
    $("rdRetry") && ($("rdRetry").onclick = () => openReader(key))
    $("rdBack2") && ($("rdBack2").onclick = closeReader)
  }
}
function closeReader() {
  if (state.reader?.doc) state.reader.doc.destroy().catch(() => {})
  state.reader = null; pdfObserver?.disconnect(); pdfObserver = null
  $("readerView").classList.remove("open"); $("browseView").style.display = ""; $("pdfWrap").innerHTML = ""
  if (state.selectedKey) selectItem(state.selectedKey)
}
async function buildPages() {
  const r = state.reader; if (!r) return
  const wrap = $("pdfWrap"); wrap.innerHTML = ""; r.rendered.clear()
  pdfObserver?.disconnect()
  pdfObserver = new IntersectionObserver(entries => { for (const en of entries) if (en.isIntersecting) enqueueRender(Number(en.target.dataset.page)) }, { root: wrap, rootMargin: "600px" })
  for (let i = 1; i <= r.numPages; i++) {
    const page = await r.doc.getPage(i)
    const vp = page.getViewport({ scale: r.scale })
    const div = document.createElement("div"); div.className = "page"; div.dataset.page = i
    div.style.width = vp.width + "px"; div.style.height = vp.height + "px"
    div.innerHTML = `<canvas></canvas><div class="textLayer"></div><div class="annLayer"></div><span class="pageLabel">${i}</span>`
    wrap.appendChild(div); pdfObserver.observe(div)
    page.cleanup()
  }
  updateZoomLabel()
}
async function renderPage(num) {
  const r = state.reader; if (!r || r.rendered.has(num)) return
  r.rendered.set(num, true)
  const div = $("pdfWrap").querySelector(`[data-page="${num}"]`); if (!div) return
  try {
    const page = await r.doc.getPage(num)
    const vp = page.getViewport({ scale: r.scale })
    const canvas = div.querySelector("canvas"); const ctx = canvas.getContext("2d")
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.floor(vp.width * dpr); canvas.height = Math.floor(vp.height * dpr)
    canvas.style.width = vp.width + "px"; canvas.style.height = vp.height + "px"
    await page.render({ canvasContext: ctx, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null }).promise
    const tl = div.querySelector(".textLayer"); tl.innerHTML = ""; tl.style.setProperty("--scale-factor", r.scale)
    const tc = await page.getTextContent()
    await pdfjsLib.renderTextLayer({ textContent: tc, container: tl, viewport: vp, textDivs: [] }).promise
    div._pdfPage = page; div._viewport = vp; div._textContent = tc
    await drawAnnotations(div, num)
    page.cleanup()
  } catch (e) { r.rendered.delete(num); div.querySelector(".textLayer").innerHTML = `<span style="color:var(--muted);position:static">渲染失败：${esc(e.message)}</span>` }
}
let readerAnnotations = []
let readerNotes = []
const PALETTE_UI = ["#ffd400", "#ff6666", "#5fb236", "#2ea8e5", "#a28ae5", "#e56eee", "#f19837", "#aaaaaa"]
const COLOR_LABELS = { "#ffd400": "黄·重点", "#ff6666": "红·疑问", "#5fb236": "绿·方法", "#2ea8e5": "蓝·结果", "#a28ae5": "紫·概念", "#e56eee": "粉·引用", "#f19837": "橙·数据", "#aaaaaa": "灰·其他" }
function journalMetrics(item) {
  const src = [...((item.data && item.data.extra) ? String(item.data.extra).split(/\n/) : []), ...(item.tags || [])].join("\n")
  const grab = re => { const m = src.match(re); return m ? m[1] : null }
  const out = []
  const iff = grab(/(?:IF|Impact\s*Factor|影响因子)\s*[:=]?\s*([\d.]+)/i); if (iff) out.push(["IF", iff])
  const jcr = grab(/JCR\s*[:=]?\s*(Q\d)/i); if (jcr) out.push(["JCR", jcr])
  const cas = grab(/中科院\s*[:=]?\s*(\d\s*区|Top)/i); if (cas) out.push(["中科院", cas])
  const cif = grab(/CIF\s*[:=]?\s*([\d.]+)/i); if (cif) out.push(["CIF", cif])
  const aif = grab(/AIF\s*[:=]?\s*([\d.]+)/i); if (aif) out.push(["AIF", aif])
  return out
}
async function loadOutline() {
  const r = state.reader; if (!r) return
  const ol = $("outline"); ol.innerHTML = '<div class="hint"><span class="spin"></span> 加载中…</div>'
  try {
    const [ann, notes] = await Promise.all([
      callTool("zotero_get_annotations", { key: r.attachmentKey }).catch(() => ({ annotations: [] })),
      callTool("zotero_get_notes", { key: r.itemKey }).catch(() => ({ notes: [] })),
    ])
    readerAnnotations = ann.annotations || []
    readerNotes = notes.notes || []
    renderOutlineTab()
    for (const div of $("pdfWrap").querySelectorAll(".page")) await drawAnnotations(div, Number(div.dataset.page))
  } catch (e) { ol.innerHTML = `<div class="hint">加载失败：${esc(e.message)}</div>` }
}
function tocHtml(items, depth) {
  return (items || []).map(it => `<a style="padding-left:${depth * 10}px" data-dest="${esc(JSON.stringify(it.dest || null))}">${esc(it.title)}</a>` + (it.items && it.items.length ? tocHtml(it.items, depth + 1) : "")).join("")
}
function renderOutlineTab() {
  const r = state.reader; if (!r) return
  const ol = $("outline")
  const tabs = [["toc", "目录"], ["ann", "标注"], ["note", "笔记"]]
  let html = `<div class="otabs">${tabs.map(([k, l]) => `<button data-tab="${k}" class="${state.outlineTab === k ? "on" : ""}">${l}</button>`).join("")}</div>`
  if (state.outlineTab === "toc") {
    html += '<div class="toc">' + (r.outline && r.outline.length ? tocHtml(r.outline, 0) : '<span class="hint">该 PDF 无书签目录，可用页码跳转。</span>') + '</div>'
  } else if (state.outlineTab === "ann") {
    html += readerAnnotations.map(a => `<div class="ann" style="border-left-color:${esc(a.color || "#ffd400")}"><div data-jump="${a.key}" style="cursor:pointer">${esc((a.text || "").slice(0, 90))}</div><div class="ck">p.${esc(a.pageLabel || "?")}${a.comment ? " · 💬" : ""}</div>
      <div class="annedit"><select data-acolor="${a.key}" aria-label="改色">${PALETTE_UI.map(c => `<option value="${c}" ${c === a.color ? "selected" : ""}>${COLOR_LABELS[c] || c}</option>`).join("")}</select><button data-acomment="${a.key}">评论</button><button data-adel="${a.key}">删除</button><button data-acite="${a.key}">引用</button></div></div>`).join("") || '<span class="hint">无标注。划选正文即可摘录或高亮。</span>'
  } else {
    html += readerNotes.map(n => `<div class="child"><div data-citenote="${n.key}" style="cursor:pointer">${esc(n.text.slice(0, 80))}</div><div class="annedit"><button data-nedit="${n.key}">编辑</button><button data-ndel="${n.key}">删除</button></div></div>`).join("") || '<span class="hint">无笔记</span>'
  }
  ol.innerHTML = html
  ol.querySelectorAll("[data-tab]").forEach(b => b.onclick = () => { state.outlineTab = b.dataset.tab; renderOutlineTab() })
  ol.querySelectorAll("[data-dest]").forEach(el => el.onclick = async () => {
    try { const dest = JSON.parse(el.dataset.dest); if (!dest) return; const ref = Array.isArray(dest) ? dest[0] : dest; const idx = await r.doc.getPageIndex(ref); const div = $("pdfWrap").querySelector(`[data-page="${idx + 1}"]`); if (div) { div.scrollIntoView({ block: "start" }); enqueueRender(idx + 1) } } catch { /* bad dest */ }
  })
  ol.querySelectorAll("[data-jump]").forEach(el => el.onclick = () => locateAnnotation(readerAnnotations.find(x => x.key === el.dataset.jump)))
  ol.querySelectorAll("[data-acite]").forEach(el => el.onclick = () => { const a = readerAnnotations.find(x => x.key === el.dataset.acite); cite(`[标注 p.${a.pageLabel}] "${a.text}"${a.comment ? ` — ${a.comment}` : ""} — ${r.title}`, `标注 ${a.key}`, "Zotero 标注") })
  ol.querySelectorAll("[data-acolor]").forEach(sel => sel.onchange = async () => { try { await callTool("zotero_update_annotation", { key: sel.dataset.acolor, color: sel.value }); toast("已改色"); void loadOutline() } catch (e) { toast(e.message) } })
  ol.querySelectorAll("[data-acomment]").forEach(b => b.onclick = () => { const a = readerAnnotations.find(x => x.key === b.dataset.acomment); openModal("标注评论", `<textarea id="acText">${esc(a.comment || "")}</textarea>`, async () => { try { await callTool("zotero_update_annotation", { key: a.key, comment: $("acText").value }); closeModal(); toast("已保存评论"); void loadOutline() } catch (e) { toast(e.message) } }, "保存") })
  ol.querySelectorAll("[data-adel]").forEach(b => b.onclick = () => { const key = b.dataset.adel; openModal("删除标注", `<p>硬删除标注 ${key}，不可撤销。确认？</p>`, async () => { try { await callTool("zotero_delete_annotation", { key }); closeModal(); toast("已删除"); void loadOutline() } catch (e) { toast(e.message) } }, "删除") })
  ol.querySelectorAll("[data-citenote]").forEach(el => el.onclick = () => { const n = readerNotes.find(x => x.key === el.dataset.citenote); cite(`[笔记] ${r.title}\n${n.text}`, `笔记 ${n.key}`, "Zotero 笔记") })
  ol.querySelectorAll("[data-nedit]").forEach(b => b.onclick = () => { const n = readerNotes.find(x => x.key === b.dataset.nedit); openModal("编辑笔记", `<textarea id="neText">${esc(n.html || n.text)}</textarea>`, async () => { try { await callTool("zotero_update_note", { key: n.key, note: $("neText").value }); closeModal(); toast("已保存笔记"); void loadOutline() } catch (e) { toast(e.message) } }, "保存") })
  ol.querySelectorAll("[data-ndel]").forEach(b => b.onclick = () => { const key = b.dataset.ndel; openModal("删除笔记", `<p>硬删除笔记 ${key}，不可撤销。确认？</p>`, async () => { try { await callTool("zotero_delete_note", { key }); closeModal(); toast("已删除"); void loadOutline() } catch (e) { toast(e.message) } }, "删除") })
}
async function drawAnnotations(div, num) {
  const layer = div.querySelector(".annLayer"); if (!layer) return
  layer.innerHTML = ""
  const r = state.reader; if (!r) return
  let vp = div._viewport
  if (!vp) { try { vp = (await r.doc.getPage(num)).getViewport({ scale: r.scale }); div._viewport = vp } catch { return } }
  const s = r.scale; const pageH = vp.height / s
  for (const a of readerAnnotations) {
    if (!a.position || a.position.pageIndex !== num - 1) continue
    for (const [x1, y1, x2, y2] of a.position.rects) {
      const el = document.createElement("div"); el.className = "annRect"
      el.style.left = (x1 * s) + "px"; el.style.top = ((pageH - y2) * s) + "px"
      el.style.width = ((x2 - x1) * s) + "px"; el.style.height = ((y2 - y1) * s) + "px"
      el.style.background = a.color || "#ffd400"; el.style.opacity = a.type === "underline" ? ".9" : ".38"
      if (a.type === "underline") { el.style.height = "2px"; el.style.top = ((pageH - y1) * s - 2) + "px" }
      layer.appendChild(el)
    }
  }
}
function locateAnnotation(a) {
  if (!a?.position) { toast("该标注无 PDF 位置"); return }
  const div = $("pdfWrap").querySelector(`[data-page="${a.position.pageIndex + 1}"]`)
  if (div) { div.scrollIntoView({ behavior: "smooth", block: "center" }); enqueueRender(a.position.pageIndex + 1) }
}
function updateZoomLabel() { $("zoomLabel").textContent = Math.round((state.reader?.scale || 1.3) / 1.3 * 100) + "%" }
async function setZoom(delta) {
  const r = state.reader; if (!r) return
  r.scale = Math.min(Math.max(r.scale + delta, 0.6), 3.2)
  await buildPages()
}

// ---- selection toolbar -----------------------------------------------------
let selInfo = null
function onPageMouseUp(e) {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !state.reader) { hideSel(); return }
  const text = sel.toString().trim()
  if (!text) { hideSel(); return }
  const range = sel.getRangeAt(0)
  const pageDiv = range.startContainer.parentElement?.closest?.(".page") || (range.startContainer.nodeType === 1 ? range.startContainer.closest(".page") : null)
  if (!pageDiv) { hideSel(); return }
  const rects = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 1)
  selInfo = { text, pageDiv, rects, pageIndex: Number(pageDiv.dataset.page) - 1 }
  const tb = $("selToolbar"); tb.classList.add("open")
  const last = rects[rects.length - 1] || range.getBoundingClientRect()
  tb.style.left = Math.min(Math.max(last.left, 8), window.innerWidth - 280) + "px"
  tb.style.top = Math.max(last.bottom + 6, 8) + "px"
  $("selHighlight").disabled = !(state.writeEnabled && state.writeAuthorized)
  $("selNote").disabled = !(state.writeEnabled && state.writeAuthorized)
}
function hideSel() { $("selToolbar").classList.remove("open"); selInfo = null }
async function selectionPdfRects() {
  if (!selInfo) return []
  const pr = selInfo.pageDiv.getBoundingClientRect(); const s = state.reader.scale
  let vp = selInfo.pageDiv._viewport
  if (!vp) { vp = (await state.reader.doc.getPage(selInfo.pageIndex + 1)).getViewport({ scale: s }); selInfo.pageDiv._viewport = vp }
  const pageH = vp.height / s
  return selInfo.rects.map(r => {
    const left = r.left - pr.left, top = r.top - pr.top
    return [left / s, pageH - (top + r.height) / s, (left + r.width) / s, pageH - top / s]
  })
}
function bindSelection() {
  $("pdfWrap").addEventListener("mouseup", e => setTimeout(() => onPageMouseUp(e), 0))
  document.addEventListener("mousedown", e => { if (!$("selToolbar").contains(e.target)) hideSel() })
  $("selCite").onclick = () => { if (!selInfo) return; const r = state.reader; cite(`[摘录 p.${selInfo.pageIndex + 1}] "${selInfo.text}" — ${r.title}`, `摘录 p.${selInfo.pageIndex + 1}`, "Zotero 摘录"); hideSel() }
  $("selCopy").onclick = () => { if (selInfo) copyText(selInfo.text); hideSel() }
  $("selTranslate").onclick = async () => {
    if (!selInfo) return
    const src = selInfo.text
    try {
      const tr = await callTool("zotero_translate", { text: src })
      openModal("翻译（Edge 免密钥）", `<p><b>原文：</b>${esc(src)}</p><p><b>译文：</b>${esc(tr.translated)}</p>`, () => { cite(`[译文] "${src}" → ${tr.translated}`, "翻译", "Zotero 翻译"); closeModal() }, "加入对话")
    } catch (e) { toast(e.message) }
    hideSel()
  }
  $("selHighlight").onclick = async () => {
    if (!selInfo) return
    const r = state.reader; const pd = selInfo.pageDiv; const pi = selInfo.pageIndex; const srcText = selInfo.text
    const rects = await selectionPdfRects()
    try {
      const created = await callTool("zotero_create_annotation", { attachmentKey: r.attachmentKey, type: "highlight", color: "#ffd400", text: srcText, pageIndex: pi, pageLabel: String(pi + 1), rects, sortIndex: `${String(pi).padStart(5, "0")}|000000|00000` })
      toast("已创建高亮 " + (created.key || ""))
      hideSel()
      await drawAnnotations(pd, pi + 1)
      void loadOutline()
    } catch (e) { toast(e.message) }
  }
  $("selNote").onclick = async () => {
    if (!selInfo) return
    const r = state.reader
    try { await callTool("zotero_create_note", { itemKey: r.itemKey, note: `<p>${esc(selInfo.text)}</p><p>—— 摘录自 ${esc(r.title)} p.${selInfo.pageIndex + 1}</p>` }); toast("已创建笔记"); hideSel(); void loadOutline() }
    catch (e) { toast(e.message) }
  }
}

// ---- status & init ---------------------------------------------------------
function applyConn(st) {
  const ok = st?.local?.ok
  $("connDot").className = "dot " + (ok ? "ok" : "bad")
  $("connText").textContent = ok ? `已连接${st.local.version ? " · Zotero " + st.local.version : ""}${st.bridge?.ok ? " · MCP桥接" : ""}` : "未连接 Zotero"
  state.writeEnabled = st?.write?.enabled ?? state.writeEnabled
  state.writeAuthorized = st?.write?.authorized ?? state.writeAuthorized
  $("writeHint").textContent = state.writeEnabled ? (state.writeAuthorized ? "写入：已授权" : "写入：待授权") : "只读模式"
}
async function refreshStatus() { try { applyConn(await callTool("zotero_status")) } catch { $("connDot").className = "dot bad"; $("connText").textContent = "未连接" } }
async function loadLibrary() {
  try {
    const [cols, tags] = await Promise.all([callTool("zotero_list_collections"), callTool("zotero_list_tags", { limit: 300 })])
    state.collections = cols.collections || []; state.groups = cols.groups || []; state.searches = cols.searches || []; state.tags = tags.tags || []
    try { const rs = await callTool("zotero_get_reading_state", {}); state.recent = rs.recent || [] } catch { /* none */ }
    renderTree(); renderTags()
  } catch (e) { toast("文库加载失败：" + e.message) }
}
window.__reload = () => { loadLibrary(); loadItems() }
function applyHost(ctx) {
  hostCtx = { ...hostCtx, ...ctx }
  if (["light", "dark"].includes(hostCtx.theme)) document.documentElement.dataset.theme = hostCtx.theme
}
function receive(event) {
  if (event.source !== window.parent || closed) return
  const m = event.data
  if (!m || m.jsonrpc !== "2.0" || typeof m !== "object") return
  if (!m.method && pending.has(m.id)) {
    const task = pending.get(m.id)
    if (!("error" in m) && !("result" in m)) return
    pending.delete(m.id); clearTimeout(task.timer)
    if (m.error) task.reject(new Error(m.error.message || "宿主未完成请求"))
    else task.resolve(m.result)
    return
  }
  if (m.method === "ui/notifications/tool-result") { lastToolResult = m.params; if (ready && m.params?.structuredContent?.focusItemKey) openReader(m.params.structuredContent.focusItemKey) }
  else if (m.method === "ui/notifications/host-context-changed") applyHost(m.params ?? {})
  else if (m.method === "ui/notifications/tool-cancelled") toast("操作已取消")
  else if (m.id !== undefined) {
    if (m.method === "ping") send({ id: m.id, result: {} })
    else if (m.method === "ui/resource-teardown") { send({ id: m.id, result: {} }); dispose() }
    else send({ id: m.id, error: { code: -32601, message: "Method not supported" } })
  }
}
function dispose() {
  if (closed) return; closed = true
  for (const t of pending.values()) { clearTimeout(t.timer); t.reject(new Error("应用已关闭")) }
  pending.clear(); pdfObserver?.disconnect()
  window.removeEventListener("message", receive)
}
function bindUI() {
  $("toggleSidebar").onclick = () => $("sidebar").classList.toggle("collapsed")
  $("tagsHead").onclick = () => $("tagsPanel").classList.toggle("collapsed")
  $("refresh").onclick = async () => { await refreshStatus(); await loadLibrary(); await loadItems(); toast("已刷新") }
  $("search").addEventListener("keydown", e => { if (e.key === "Enter") { state.query = e.target.value.trim(); state.qmode = $("searchMode").value; state.start = 0; renderTree(); loadItems() } })
  $("searchMode").onchange = e => { state.qmode = e.target.value; if (state.query) { state.start = 0; loadItems() } }
  $("prevPage").onclick = () => { state.start = Math.max(state.start - state.limit, 0); loadItems() }
  $("nextPage").onclick = () => { state.start += state.limit; loadItems() }
  $("ctxClear").onclick = () => { state.contextItems = []; void pushContext() }
  $("readerBack").onclick = closeReader
  $("toggleOutline").onclick = () => $("outline").classList.toggle("collapsed")
  $("zoomIn").onclick = () => setZoom(0.2)
  $("zoomOut").onclick = () => setZoom(-0.2)
  $("citeFulltext").onclick = async () => { const r = state.reader; if (!r) return; try { const ft = await callTool("zotero_get_fulltext", { key: r.attachmentKey, maxChars: 100000 }); cite(`[全文] ${r.title}\n${ft.content}${ft.truncated ? "\n…（已截断）" : ""}`, r.title, "Zotero 全文") } catch (e) { toast(e.message) } }
  $("pdfWrap").addEventListener("scroll", () => { const r = state.reader; if (!r) return; const wrap = $("pdfWrap"); const mid = wrap.scrollTop + wrap.clientHeight / 2; let cur = 1; for (const div of wrap.querySelectorAll(".page")) { if (div.offsetTop <= mid) cur = Number(div.dataset.page) } $("pageIndicator").textContent = `${cur} / ${r.numPages}`; clearTimeout(progressTimer); progressTimer = setTimeout(() => { callTool("zotero_set_reading_state", { key: r.itemKey, page: cur, scale: r.scale, title: r.title }).catch(() => {}) }, 900) })
  $("mCancel").onclick = closeModal
  $("mOk").onclick = () => { if (modalOk) modalOk() }
  $("compareBtn").onclick = async () => {
    const keys = [...state.selectedKeys]
    for (const k of keys) {
      try { const ft = await callTool("zotero_get_fulltext", { key: k, maxChars: 40000 }); const it = state.items.find(x => x.key === k) || { title: k }; cite(`[对比] ${it.title}\n${ft.content}${ft.truncated ? "\n…（截断）" : ""}`, it.title || k, "Zotero 综述对比") } catch (e) { toast(e.message) }
    }
    state.selectedKeys.clear(); $("compareBtn").hidden = true; renderItems()
  }
  $("importBtn").onclick = () => openModal("按标识符导入", `<p class="hint">支持 DOI / arXiv:xxxx / ISBN / PMID，使用 Zotero 官方解析器入库。</p><input type="text" id="doiInput" placeholder="10.1038/nature14539">`, async () => {
    const v = $("doiInput").value.trim(); if (!v) { toast("请输入标识符"); return }
    closeModal()
    try { const r = await callTool("add_by_identifier", { identifiers: [v] }); toast("导入完成：" + JSON.stringify(r.data?.counts || r.counts || {})); await loadLibrary(); await loadItems() } catch (e) { toast(e.message) }
  }, "导入")
  $("pageGo").onclick = () => { const r = state.reader; if (!r) return; const n = Math.min(Math.max(Number($("pageJump").value) || 1, 1), r.numPages); const div = $("pdfWrap").querySelector(`[data-page="${n}"]`); if (div) { div.scrollIntoView({ block: "start" }); enqueueRender(n) } }
  bindSelection()
}
async function init() {
  bindUI()
  window.addEventListener("message", receive)
  window.addEventListener("pagehide", dispose)
  if (window.parent === window) { overlay("请在 Qoder 中打开", "直接打开此 HTML 不会连接宿主。请在 Qoder 左侧「更多」菜单或会话右侧应用菜单中打开「Zotero 文献库」。"); return }
  overlay("正在连接…", "初始化 Zotero 文献库界面")
  try {
    const result = await request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "zotero-library", version: "0.1.0" }, appCapabilities: { availableDisplayModes: ["fullscreen"] } })
    if (closed) return
    hostCaps = result.hostCapabilities ?? {}
    applyHost(result.hostContext ?? {})
    send({ method: "ui/notifications/initialized", params: {} })
    ready = Boolean(hostCaps.serverTools)
    hideOverlay()
    if (!ready) { overlay("宿主不支持工具调用", "当前环境无法读取 Zotero 数据。"); return }
    await refreshStatus()
    await loadLibrary()
    await loadItems()
    const focus = lastToolResult?.structuredContent?.focusItemKey
    if (focus) openReader(focus)
    if (!state.writeEnabled) toast("当前为只读模式；如需 AI 改库或高亮，请在插件设置开启写入并授权")
  } catch (e) { overlay("连接失败", e.message, { label: "重试", fn: () => { hideOverlay(); init() } }) }
}
void init()