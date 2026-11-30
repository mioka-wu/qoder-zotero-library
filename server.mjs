// Zotero Library MCP server for Qoder (zero dependencies, stdio JSON-RPC).
// Read path: Zotero local API (127.0.0.1:23119). Write path: integrated MCP
// bridge (127.0.0.1:23120/mcp) when present, plus local-API note/annotation
// writes behind an authorized key. Adapted from peijiping/dsh-plugin-zotero (MIT).
import { readFile, writeFile, mkdir, stat, open } from "node:fs/promises"
import { readFileSync, statSync } from "node:fs"
import { join, dirname, basename } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"

const ROOT = dirname(fileURLToPath(import.meta.url))
const CONFIG_DIR = process.env.QODER_CONFIG_DIR || process.env.QODERCN_CONFIG_DIR || join(homedir(), ".qoder-cn")
const DATA_DIR = join(CONFIG_DIR, "plugins", "data", "zotero-library-local")
const STATE_FILE = join(DATA_DIR, "state.json")
const RESOURCE_URI = "ui://zotero-library/main.html"
const APP_NAME = "Qoder Zotero 文献库"

const DEFAULTS = {
  zoteroBaseUrl: "http://127.0.0.1:23119",
  mcpUrl: "http://127.0.0.1:23120/mcp",
  writeEnabled: false,
  defaultLimit: 50,
  fulltextMaxChars: 200 * 1024,
  requestTimeoutMs: 8000,
}
let settings = { ...DEFAULTS }
let writeKey = null // { key, remembered }
let reading = { recent: [], pages: {} }
try {
  const saved = JSON.parse(readFileSync(STATE_FILE, "utf8"))
  settings = { ...DEFAULTS, ...saved.settings }
  if (saved.writeKey && typeof saved.writeKey.key === "string") writeKey = saved.writeKey
  if (saved.reading) reading = { recent: saved.reading.recent || [], pages: saved.reading.pages || {} }
} catch { /* first run */ }
// Qoder may run one server process per connection; settings/keys changed by another
// process (or the settings form) only reach us through the shared state file.
let stateMtime = 0
try { stateMtime = statSync(STATE_FILE).mtimeMs } catch { /* none */ }
function refreshState() {
  try {
    const m = statSync(STATE_FILE).mtimeMs
    if (m === stateMtime) return
    stateMtime = m
    const saved = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    settings = { ...DEFAULTS, ...saved.settings }
    writeKey = saved.writeKey && typeof saved.writeKey.key === "string" ? saved.writeKey : null
    if (saved.reading) reading = { recent: saved.reading.recent || [], pages: saved.reading.pages || {} }
  } catch { /* keep current */ }
}
async function persist() {
  await mkdir(DATA_DIR, { recursive: true })
  await writeFile(STATE_FILE, JSON.stringify({ settings, writeKey, reading }, null, 2), "utf8")
}

const libBase = () => `${settings.zoteroBaseUrl}/api/users/0`
const enc = encodeURIComponent
const short = e => (e instanceof Error ? e.message : String(e))
class ZError extends Error { constructor(code, message) { super(message); this.code = code } }

async function zFetch(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeoutMs ?? settings.requestTimeoutMs) })
  return res
}
async function getJson(url) {
  let res
  try { res = await zFetch(url) } catch (e) { throw new ZError("zotero_unreachable", `无法连接 Zotero 本地 API（${settings.zoteroBaseUrl}）：${short(e)}。请确认 Zotero 桌面版正在运行。`) }
  if (res.status === 403) throw new ZError("zotero_disabled", "Zotero 本地 API 未开放：请在 Zotero「设置 → 高级」勾选「允许此计算机上的其他应用程序与 Zotero 通信」。")
  if (!res.ok) throw new ZError("zotero_http", `Zotero 返回 ${res.status}：${(await res.text().catch(() => "")).slice(0, 160)}`)
  return { body: await res.json(), headers: res.headers }
}

// ---- normalizers -----------------------------------------------------------
function creatorsText(data) {
  const c = data.creators || []
  const names = c.map(x => x.name || [x.firstName, x.lastName].filter(Boolean).join(" ")).filter(Boolean)
  if (names.length === 0) return ""
  if (names.length <= 3) return names.join(", ")
  return `${names[0]} 等 ${names.length} 人`
}
function yearOf(data) {
  const m = String(data.date || "").match(/\d{4}/)
  return m ? m[0] : ""
}
function summarize(it) {
  const d = it.data || {}
  return {
    key: it.key, itemType: d.itemType, title: d.title || d.filename || "(无标题)",
    creators: creatorsText(d), year: yearOf(d), date: d.date || "",
    publication: d.publicationTitle || d.publisher || d.university || "",
    doi: d.DOI || "", url: d.url || "", abstractNote: d.abstractNote || "",
    tags: (d.tags || []).map(t => t.tag), parentItem: d.parentItem || "",
    contentType: d.contentType || "", filename: d.filename || "", linkMode: d.linkMode || "",
    version: it.version,
  }
}
function parsePosition(raw) {
  if (!raw) return null
  try {
    const p = JSON.parse(raw)
    if (Array.isArray(p.rects) && typeof p.pageIndex === "number") return { pageIndex: p.pageIndex, rects: p.rects }
  } catch { /* ink/no position */ }
  return null
}
function normalizeAnnotation(it) {
  const d = it.data || {}
  return {
    key: it.key, attachmentKey: d.parentItem || "", type: d.annotationType || "",
    text: d.annotationText || "", comment: d.annotationComment || "",
    color: d.annotationColor || "", pageLabel: d.annotationPageLabel || "",
    sortIndex: d.annotationSortIndex || "", position: parsePosition(d.annotationPosition),
    tags: (d.tags || []).map(t => t.tag), version: it.version,
  }
}
function stripHtml(html) {
  return String(html || "").replace(/<\s*br\s*\/?>/gi, "\n").replace(/<\s*\/\s*p\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n").trim()
}

// ---- read operations -------------------------------------------------------
async function probeLocal() {
  try {
    const res = await zFetch(`${settings.zoteroBaseUrl}/api/`, { timeoutMs: 4000 })
    return { ok: res.ok || res.status === 403 ? res.ok : false, status: res.status, serverId: res.headers.get("zotero-server-id"), version: res.headers.get("x-zotero-version") }
  } catch (e) { return { ok: false, error: short(e) } }
}
async function listCollections() {
  const [{ body: cols }, { body: groups }, { body: searches }] = await Promise.all([
    getJson(`${libBase()}/collections?limit=1000`),
    getJson(`${libBase()}/groups`).catch(() => ({ body: [] })),
    getJson(`${libBase()}/searches?limit=1000`).catch(() => ({ body: [] })),
  ])
  return {
    collections: cols.map(c => ({ key: c.key, name: c.data.name, parentKey: c.data.parentCollection || "" })),
    groups: (groups || []).map(g => ({ id: String(g.id), name: g.data?.name || `群组 ${g.id}` })),
    searches: (searches || []).map(s => ({ key: s.key, name: s.data.name })),
  }
}
function itemsUrl(a) {
  if (a.groupId) return `${settings.zoteroBaseUrl}/api/groups/${enc(a.groupId)}/items/top`
  if (a.searchKey) return `${libBase()}/searches/${enc(a.searchKey)}/items`
  if (a.collectionKey) return `${libBase()}/collections/${enc(a.collectionKey)}/items/top`
  if (a.scope === "trash") return `${libBase()}/items/trash/top`
  return `${libBase()}/items/top`
}
async function listItems(a) {
  const limit = Math.min(Math.max(Number(a.limit) || settings.defaultLimit, 1), 100)
  const start = Math.max(Number(a.start) || 0, 0)
  const params = new URLSearchParams({ limit: String(limit), start: String(start) })
  if (a.q) { params.set("q", a.q); params.set("qmode", a.qmode === "everything" ? "everything" : "titleCreatorYear") }
  if (a.tag) params.set("tag", a.tag)
  const { body, headers } = await getJson(`${itemsUrl(a)}?${params}`)
  const total = Number(headers.get("total-results") || body.length)
  return { items: body.map(summarize), total, start, limit }
}
async function resolvePdfAttachment(key) {
  const { body: it } = await getJson(`${libBase()}/items/${enc(key)}`)
  const d = it.data || {}
  if (d.itemType === "attachment" && d.contentType === "application/pdf") return it
  if (d.itemType === "attachment") throw new ZError("bad_request", `附件 ${key} 不是 PDF（${d.contentType || "未知类型"}）。`)
  const { body: children } = await getJson(`${libBase()}/items/${enc(key)}/children`)
  const pdf = children.find(c => c.data?.itemType === "attachment" && c.data?.contentType === "application/pdf" && c.data?.linkMode !== "linked_url")
    || children.find(c => c.data?.itemType === "attachment" && c.data?.contentType === "application/pdf")
  if (!pdf) throw new ZError("zotero_not_found", `条目 ${key} 下没有 PDF 附件。`)
  return pdf
}
async function getItem(a) {
  const { body: it } = await getJson(`${libBase()}/items/${enc(a.key)}`)
  const full = { ...summarize(it), data: it.data }
  let children = []
  if (a.includeChildren !== false && it.data.itemType !== "attachment" && it.data.itemType !== "annotation") {
    children = (await getJson(`${libBase()}/items/${enc(a.key)}/children`)).body
  }
  const attachments = children.filter(c => c.data.itemType === "attachment").map(summarize)
  const notes = children.filter(c => c.data.itemType === "note").map(n => ({ key: n.key, text: stripHtml(n.data.note), html: n.data.note, version: n.version }))
  const annotations = await annotationsUnder(a.key, it.data.itemType)
  return { item: full, attachments, notes, annotations }
}
async function getFulltext(a) {
  const pdf = await resolvePdfAttachment(a.key)
  const max = Math.min(Number(a.maxChars) || settings.fulltextMaxChars, 1024 * 1024)
  let body
  try { body = (await getJson(`${libBase()}/items/${enc(pdf.key)}/fulltext`)).body }
  catch (e) { throw new ZError("zotero_not_found", `该 PDF 尚未建立全文索引（${short(e)}）。可在 Zotero 中右键附件「重新索引」。`) }
  const content = String(body.content || "")
  return { attachmentKey: pdf.key, content: content.slice(0, max), indexedChars: body.indexedChars ?? content.length, totalChars: body.totalChars ?? content.length, truncated: content.length > max }
}
async function annotationsUnder(key, itemType) {
  if (itemType === "annotation") { const { body } = await getJson(`${libBase()}/items/${enc(key)}`); return [normalizeAnnotation(body)] }
  // Zotero local API /children omits annotations unless itemType=annotation is explicit.
  if (itemType === "attachment") { const { body } = await getJson(`${libBase()}/items/${enc(key)}/children?itemType=annotation`); return body.map(normalizeAnnotation) }
  const { body: kids } = await getJson(`${libBase()}/items/${enc(key)}/children`)
  const out = []
  for (const c of kids.filter(x => x.data.itemType === "attachment")) {
    const { body } = await getJson(`${libBase()}/items/${enc(c.key)}/children?itemType=annotation`).catch(() => ({ body: [] }))
    out.push(...body.map(normalizeAnnotation))
  }
  return out
}
async function getAnnotations(a) {
  const { body: it } = await getJson(`${libBase()}/items/${enc(a.key)}`)
  return { annotations: await annotationsUnder(a.key, it.data.itemType) }
}
async function getNotes(a) {
  const { body: it } = await getJson(`${libBase()}/items/${enc(a.key)}`)
  if (it.data.itemType === "note") return { notes: [{ key: it.key, text: stripHtml(it.data.note), html: it.data.note, version: it.version, parentItem: it.data.parentItem || "" }] }
  const children = (await getJson(`${libBase()}/items/${enc(a.key)}/children`)).body
  return { notes: children.filter(c => c.data.itemType === "note").map(n => ({ key: n.key, text: stripHtml(n.data.note), html: n.data.note, version: n.version, parentItem: n.data.parentItem || "" })) }
}
async function listTags(a) {
  const limit = Math.min(Number(a.limit) || 300, 1000)
  const params = new URLSearchParams({ limit: String(limit) })
  if (a.q) params.set("q", a.q)
  const { body } = await getJson(`${libBase()}/tags?${params}`)
  return { tags: body.map(t => ({ tag: t.tag, type: t.meta?.type ?? 0, numItems: t.meta?.numItems ?? 0 })) }
}
const BIB_STYLES = { apa: "apa", gbt7714: "china-national-standard-gb-t-7714-2025-numeric" }
async function formatBibliography(a) {
  const keys = (Array.isArray(a.keys) ? a.keys : []).filter(k => typeof k === "string").slice(0, 50)
  if (keys.length === 0) throw new ZError("bad_request", "keys 不能为空。")
  const style = BIB_STYLES[a.style] || BIB_STYLES.apa
  const res = await zFetch(`${libBase()}/items?itemKey=${keys.map(enc).join(",")}&format=bib&style=${enc(style)}&limit=50`)
  if (!res.ok) throw new ZError("zotero_http", `参考文献格式化失败（${res.status}）。`)
  const html = await res.text()
  const entries = [...html.matchAll(/<div class="csl-entry"[^>]*>([\s\S]*?)<\/div>\s*(?=<div class="csl-entry"|<\/div>\s*$|$)/g)].map(m => stripHtml(m[1]))
  const fallback = entries.length ? entries : [stripHtml(html)]
  return { style: a.style === "gbt7714" ? "gbt7714" : "apa", count: keys.length, entries: fallback, html }
}
async function attachmentInfo(a) {
  const pdf = await resolvePdfAttachment(a.key)
  const d = pdf.data
  let size = null, storagePath = null
  try {
    const res = await zFetch(`${libBase()}/items/${enc(pdf.key)}/file`, { redirect: "manual" })
    const loc = res.headers.get("location")
    if (loc && loc.startsWith("file://")) { storagePath = fileURLToPath(loc); size = (await stat(storagePath)).size }
  } catch { /* size unknown */ }
  return { attachmentKey: pdf.key, filename: d.filename || "", contentType: d.contentType || "", linkMode: d.linkMode || "", size, parentItem: d.parentItem || "" }
}
async function readAttachmentChunk(a) {
  const pdf = await resolvePdfAttachment(a.key)
  const offset = Math.max(Number(a.offset) || 0, 0)
  const length = Math.min(Math.max(Number(a.length) || 786432, 1), 1048576)
  const res = await zFetch(`${libBase()}/items/${enc(pdf.key)}/file`, { redirect: "manual" })
  const loc = res.headers.get("location")
  let buf
  if (loc && loc.startsWith("file://")) {
    const p = fileURLToPath(loc)
    const fh = await open(p, "r")
    try {
      const s = (await fh.stat()).size
      const n = Math.min(length, Math.max(s - offset, 0))
      buf = Buffer.alloc(n)
      if (n > 0) await fh.read(buf, 0, n, offset)
      return { attachmentKey: pdf.key, offset, total: s, base64: buf.toString("base64"), eof: offset + n >= s }
    } finally { await fh.close() }
  }
  if (loc && /^https?:/.test(loc)) {
    const r = await zFetch(loc, { headers: { Range: `bytes=${offset}-${offset + length - 1}` }, timeoutMs: 30000 })
    buf = Buffer.from(await r.arrayBuffer())
    const total = Number(r.headers.get("content-range")?.split("/")[1]) || null
    return { attachmentKey: pdf.key, offset, total, base64: buf.toString("base64"), eof: total ? offset + buf.length >= total : buf.length < length }
  }
  throw new ZError("zotero_not_found", `附件 ${pdf.key} 没有可读取的本地文件（可能是链接式附件）。`)
}
async function getPdfAsset(a) {
  const name = basename(String(a.name || ""))
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new ZError("bad_request", "非法资源名。")
  const dir = a.kind === "font" ? "standard_fonts" : "cmaps"
  const file = join(ROOT, "assets", dir, name)
  try { const buf = await readFile(file); return { base64: buf.toString("base64"), name } }
  catch { throw new ZError("zotero_not_found", `找不到 PDF 资源 ${dir}/${name}。`) }
}

// ---- write channel (local API) --------------------------------------------
let cachedServerId = null
async function serverId(force) {
  if (!force && cachedServerId) return cachedServerId
  let res
  try { res = await zFetch(`${settings.zoteroBaseUrl}/api/`, { timeoutMs: 4000 }) }
  catch (e) { cachedServerId = null; throw new ZError("zotero_unreachable", `无法连接 Zotero：${short(e)}`) }
  const id = res.headers.get("zotero-server-id")
  if (!id) { cachedServerId = null; throw new ZError("zotero_unreachable", "Zotero 未返回 Server-ID，请确认 Zotero 10+ 正在运行。") }
  cachedServerId = id
  return id
}
function ensureWritable() {
  if (!settings.writeEnabled) throw new ZError("bad_request", "Zotero 写入未开启：请在插件设置中打开「允许写入 Zotero」。")
  if (!writeKey) throw new ZError("zotero_need_auth", "尚未取得 Zotero 写权限：请调用 zotero_authorize_write 并在 Zotero 弹窗选「始终允许」。不要重试，也不要用 shell/curl 直打 23119（每次都会弹授权框）。")
}
async function authorizeWrite() {
  if (!settings.writeEnabled) throw new ZError("bad_request", "请先在插件设置中打开「允许写入 Zotero」再授权。")
  const id = await serverId(true)
  let res
  try {
    res = await zFetch(`${settings.zoteroBaseUrl}/api/local/authorize`, {
      method: "POST", headers: { "Zotero-Server-ID": id, "content-type": "application/json" },
      body: JSON.stringify({ appName: APP_NAME }), timeoutMs: 300000,
    })
  } catch (e) { cachedServerId = null; throw new ZError("zotero_unreachable", `申请授权失败：${short(e)}`) }
  const text = res.status === 204 ? "" : await res.text().catch(() => "")
  if (res.status === 429) throw new ZError("zotero_rate_limited", "授权请求过于频繁（每分钟限 5 次），请稍后再试。")
  if (!res.ok) throw new ZError("zotero_http", `授权失败（${res.status}）：${text.slice(0, 160)}`)
  let payload = null; try { payload = JSON.parse(text) } catch { /* empty */ }
  if (!payload?.key) throw new ZError("internal_error", "Zotero 授权响应里没有 key。")
  const remembered = payload.remember === true
  writeKey = { key: payload.key, remembered }
  if (remembered) await persist()
  return { remembered, message: remembered ? "已授权（永久有效），写权限已保存。" : "已授权（仅本次有效，一次性 key 用完即废）。" }
}
async function requestWrite(method, path, { body, version } = {}) {
  ensureWritable()
  for (let attempt = 0; attempt < 2; attempt++) {
    const id = await serverId(attempt === 1)
    const headers = { "Zotero-Server-ID": id, "Zotero-API-Key": writeKey.key }
    if (version !== undefined) headers["If-Unmodified-Since-Version"] = String(version)
    if (body !== undefined) headers["content-type"] = "application/json"
    let res
    try { res = await zFetch(`${libBase()}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, timeoutMs: 15000 }) }
    catch (e) { cachedServerId = null; throw new ZError("zotero_unreachable", `写入失败：${short(e)}`) }
    const text = res.status === 204 ? "" : await res.text().catch(() => "")
    if ((res.status === 412 || res.status === 428) && /server-id/i.test(text) && attempt === 0) { cachedServerId = null; continue }
    if (res.status === 401) { writeKey = null; await persist(); throw new ZError("zotero_need_auth", "Zotero 拒绝了写权限（一次性 key 已用完或授权被撤销）：请重新调用 zotero_authorize_write 并选「始终允许」。") }
    if (res.status === 412) throw new ZError("zotero_stale", "该内容在 Zotero 里已被改动，本次未生效，请刷新后重试。")
    if (!res.ok) throw new ZError("zotero_http", `写入返回 ${res.status}：${text.slice(0, 160)}`)
    let data = null; try { data = text ? JSON.parse(text) : null } catch { /* null */ }
    return { status: res.status, data }
  }
  throw new ZError("zotero_unreachable", "Server-ID 始终不匹配，写入未完成。")
}
const NOTE_MAX = 512 * 1024
const BLOCKED = /<\s*\/?\s*(?:script|style|iframe|object|embed|form|base|link|meta|noscript)\b/i
const EVENT_ATTR = /\son[a-z]+\s*=/i
const SCRIPT_URL = /\s(?:href|src)\s*=\s*["']?\s*javascript:/i
function assertNote(html) {
  if (typeof html !== "string" || html.trim() === "") throw new ZError("bad_request", "笔记正文为空；要清空请删除该笔记。")
  if (Buffer.byteLength(html, "utf8") > NOTE_MAX) throw new ZError("bad_request", `笔记超出 ${NOTE_MAX / 1024} KB 上限，请拆分。`)
  if (BLOCKED.test(html) || EVENT_ATTR.test(html) || SCRIPT_URL.test(html)) throw new ZError("bad_request", "笔记含脚本类标签/事件属性，拒绝写入。")
}
async function itemVersion(key) {
  const { body } = await getJson(`${libBase()}/items/${enc(key)}`)
  return body.version
}
async function createNote(a) {
  assertNote(a.note)
  const parent = String(a.itemKey || "")
  if (!/^[A-Z0-9]{8}$/.test(parent)) throw new ZError("bad_request", "itemKey 必须是 8 位条目 key。")
  const { data } = await requestWrite("POST", "/items", { body: [{ itemType: "note", parentItem: parent, note: a.note }] })
  const created = data?.successful?.["0"]
  const key = created?.key || data?.success?.["0"]
  if (!key) throw new ZError("internal_error", "Zotero 建成笔记但未返回 key。")
  return { key, message: `已新建笔记 ${key}。` }
}
async function updateNote(a) {
  assertNote(a.note)
  const version = await itemVersion(a.key)
  await requestWrite("PATCH", `/items/${enc(a.key)}`, { body: { note: a.note }, version })
  return { key: a.key, message: `已更新笔记 ${a.key}。` }
}
async function deleteNote(a) {
  const version = await itemVersion(a.key)
  await requestWrite("DELETE", `/items/${enc(a.key)}`, { version })
  return { key: a.key, message: `已删除笔记 ${a.key}（硬删除，不可撤销）。` }
}
const PALETTE = ["#ffd400", "#ff6666", "#5fb236", "#2ea8e5", "#a28ae5", "#e56eee", "#f19837", "#aaaaaa"]
async function updateAnnotation(a) {
  const { body: it } = await getJson(`${libBase()}/items/${enc(a.key)}`)
  if (it.data.itemType !== "annotation") throw new ZError("bad_request", `${a.key} 不是标注条目。`)
  if (!["highlight", "underline"].includes(it.data.annotationType)) throw new ZError("bad_request", "只有高亮与下划线可改；截图/墨迹/文本框请在 Zotero 里操作。")
  const patch = {}
  if (a.color !== undefined) { const c = String(a.color).trim().toLowerCase(); if (!PALETTE.includes(c)) throw new ZError("bad_request", `颜色只能取色板：${PALETTE.join(" / ")}`); patch.annotationColor = c }
  if (a.comment !== undefined) patch.annotationComment = String(a.comment)
  if (a.type !== undefined) { if (!["highlight", "underline"].includes(a.type)) throw new ZError("bad_request", "type 只能是 highlight 或 underline。"); patch.annotationType = a.type }
  if (a.pageLabel !== undefined) patch.annotationPageLabel = String(a.pageLabel)
  if (a.tags !== undefined) { if (!Array.isArray(a.tags)) throw new ZError("bad_request", "tags 必须是字符串数组（整表替换）。"); patch.tags = a.tags.slice(0, 20).map(t => ({ tag: String(t), type: 1 })) }
  if (Object.keys(patch).length === 0) throw new ZError("bad_request", "没有要修改的字段。")
  await requestWrite("PATCH", `/items/${enc(a.key)}`, { body: patch, version: it.version })
  return { key: a.key, message: `已更新标注 ${a.key}：${Object.keys(patch).join(" / ")}。` }
}
async function deleteAnnotation(a) {
  const version = await itemVersion(a.key)
  await requestWrite("DELETE", `/items/${enc(a.key)}`, { version })
  return { key: a.key, message: `已删除标注 ${a.key}（硬删除，不可撤销）。` }
}
async function createAnnotation(a) {
  // Used by the reader's selection highlight; rects come from the PDF text layer.
  const parent = String(a.attachmentKey || "")
  if (!/^[A-Z0-9]{8}$/.test(parent)) throw new ZError("bad_request", "attachmentKey 必须是 8 位附件 key。")
  const color = PALETTE.includes(String(a.color || "").toLowerCase()) ? String(a.color).toLowerCase() : "#ffd400"
  const type = a.type === "underline" ? "underline" : "highlight"
  const position = JSON.stringify({ pageIndex: Number(a.pageIndex) || 0, rects: Array.isArray(a.rects) ? a.rects : [] })
  const obj = { itemType: "annotation", parentItem: parent, annotationType: type, annotationColor: color, annotationComment: String(a.comment || ""), annotationText: String(a.text || ""), annotationPageLabel: String(a.pageLabel || ""), annotationPosition: position, annotationSortIndex: String(a.sortIndex || "00000|000000|00000"), tags: (a.tags || []).map(t => ({ tag: String(t), type: 1 })) }
  const { data } = await requestWrite("POST", "/items", { body: [obj] })
  const key = data?.successful?.["0"]?.key || data?.success?.["0"]
  if (!key) throw new ZError("internal_error", "Zotero 建成标注但未返回 key。")
  return { key, message: `已新建${type === "highlight" ? "高亮" : "下划线"} ${key}。` }
}

// ---- integrated MCP bridge -------------------------------------------------
let bridgeSession = null
let bridgeTools = []
let bridgeProbedAt = 0
let lastToolSig = ""
function maybeNotifyTools() {
  const sig = publicTools().map(t => t.name).join(",")
  if (sig === lastToolSig) return
  lastToolSig = sig
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n")
}
async function bridgeRpc(method, params, notify = false) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" }
  if (bridgeSession) headers["mcp-session-id"] = bridgeSession
  const res = await fetch(settings.mcpUrl, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...(notify ? {} : { id: Date.now() }), method, params }), signal: AbortSignal.timeout(8000) })
  const sid = res.headers.get("mcp-session-id"); if (sid) bridgeSession = sid
  if (notify) return null
  const ct = res.headers.get("content-type") || ""
  const text = await res.text()
  if (ct.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (line.startsWith("data:")) { try { const msg = JSON.parse(line.slice(5).trim()); if (msg.result || msg.error) return msg } catch { /* keep */ } }
    }
    throw new ZError("bridge_error", "集成 MCP 未返回有效响应。")
  }
  return JSON.parse(text)
}
async function probeBridge(force = false) {
  if (!force && Date.now() - bridgeProbedAt < 30000) return bridgeTools
  bridgeProbedAt = Date.now()
  try {
    bridgeSession = null
    await bridgeRpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "qoder-zotero-library", version: "0.1.0" } })
    await bridgeRpc("notifications/initialized", {}, true)
    const msg = await bridgeRpc("tools/list", {})
    bridgeTools = msg.result?.tools || []
    maybeNotifyTools()
  } catch { bridgeTools = []; bridgeSession = null; maybeNotifyTools() }
  return bridgeTools
}
async function bridgeCall(name, args) {
  const msg = await bridgeRpc("tools/call", { name, arguments: args })
  if (msg.error) throw new ZError("bridge_error", msg.error.message || "集成 MCP 调用失败。")
  const r = msg.result || {}
  const text = (r.content || []).map(b => b.type === "text" ? b.text : JSON.stringify(b)).join("\n")
  if (r.isError) throw new ZError("bridge_error", text || `${name} 执行失败。`)
  let parsed = null
  try { parsed = JSON.parse(text) } catch { /* non-JSON payload */ }
  const structured = r.structuredContent ?? (parsed && typeof parsed === "object" ? parsed : undefined)
  return { content: r.content || [{ type: "text", text }], structuredContent: structured }
}
const WRITE_RE = /^(write|add|create|update|delete|remove)_/i
const DESTRUCTIVE_RE = /^(delete|remove|trash)_/i
const WRITE_PREFIX = "[首选写通道] 本工具在 Zotero 进程内执行，不触发本地 API 授权弹窗。写条目/分类/标签/标识符优先用它；不可用时再考虑其他方式，不要用 shell/curl 直打 23119。标注与笔记的写操作请用 zotero_* 工具。\n"
const DESTRUCTIVE_HINT = "[破坏性写操作] 执行前必须先与用户确认具体条目/分类，不要凭推断批量删除。\n"
function bridgeToolDefs() {
  const native = new Set(NATIVE_TOOLS.map(t => t.name))
  const out = []
  for (const t of bridgeTools) {
    if (native.has(t.name)) continue
    const isWrite = WRITE_RE.test(t.name)
    if (isWrite && !settings.writeEnabled) continue
    const destructive = DESTRUCTIVE_RE.test(t.name)
    let description = t.description || ""
    if (destructive) description = DESTRUCTIVE_HINT + description
    if (isWrite) description = WRITE_PREFIX + description
    out.push({
      name: t.name, title: t.title || t.name, description,
      inputSchema: t.inputSchema || { type: "object", properties: {} },
      annotations: { readOnlyHint: !isWrite, destructiveHint: destructive },
      _bridge: true,
    })
  }
  return out
}

// ---- settings extension ----------------------------------------------------
const SETTINGS_SCHEMA = {
  type: "object",
  properties: {
    zoteroBaseUrl: { type: "string", title: "Zotero 本地 API 地址", description: "默认 http://127.0.0.1:23119" },
    mcpUrl: { type: "string", title: "集成 MCP 地址", description: "Zotero MCP Plugin 的 Streamable HTTP 地址，默认 http://127.0.0.1:23120/mcp" },
    writeEnabled: { type: "boolean", title: "允许写入 Zotero", description: "关闭时严格只读；开启后还需授权才能改库。" },
    defaultLimit: { type: "integer", title: "默认每页条数", minimum: 1, maximum: 100 },
    fulltextMaxChars: { type: "integer", title: "全文返回字符上限", minimum: 1024, maximum: 1048576 },
    requestTimeoutMs: { type: "integer", title: "请求超时（毫秒）", minimum: 1000, maximum: 60000 },
  },
}
function settingsRead() {
  return { content: [], structuredContent: { schema: SETTINGS_SCHEMA, values: { ...settings }, layout: [{ kind: "group", title: "连接", items: [{ kind: "property", property: "zoteroBaseUrl" }, { kind: "property", property: "mcpUrl" }, { kind: "property", property: "requestTimeoutMs" }] }, { kind: "group", title: "写入与容量", items: [{ kind: "property", property: "writeEnabled" }, { kind: "property", property: "defaultLimit" }, { kind: "property", property: "fulltextMaxChars" }] }] } }
}
async function settingsUpdate(a) {
  const set = a?.set || {}
  for (const [k, v] of Object.entries(set)) {
    if (!(k in DEFAULTS)) continue
    if (typeof DEFAULTS[k] === "boolean") settings[k] = Boolean(v)
    else if (typeof DEFAULTS[k] === "number") { const n = Number(v); if (Number.isFinite(n)) settings[k] = n }
    else settings[k] = String(v)
  }
  cachedServerId = null
  await persist()
  void probeBridge(true)
  maybeNotifyTools()
  return { content: [], structuredContent: { values: { ...settings } } }
}

// ---- reading state / export / translate ------------------------------------
async function getReadingState(a) {
  if (a && a.key) return { key: a.key, page: reading.pages[a.key] || null, recent: reading.recent.slice(0, 20) }
  return { recent: reading.recent.slice(0, 20), pages: reading.pages }
}
async function setReadingState(a) {
  const key = String(a.key || "")
  if (!/^[A-Z0-9]{8}$/.test(key)) throw new ZError("bad_request", "key 必须是 8 位条目 key。")
  const page = Math.max(Number(a.page) || 1, 1)
  const prev = reading.pages[key] || {}
  reading.pages[key] = { page, scale: Number(a.scale) || prev.scale || 1.3, ts: Date.now() }
  let title = a.title || prev.title || ""
  if (!title) { try { const { body } = await getJson(`${libBase()}/items/${enc(key)}`); title = body.data.title || body.data.filename || "" } catch { /* keep */ } }
  reading.recent = [{ key, title, page, ts: Date.now() }, ...reading.recent.filter(r => r.key !== key)].slice(0, 30)
  await persist()
  return { key, page, message: `已记录阅读进度 ${key} p.${page}。` }
}
function risEntry(it) {
  const d = it.data || {}
  const ty = { journalArticle: "JOUR", conferencePaper: "CONF", book: "BOOK", bookSection: "CHAP", thesis: "THES", report: "RPRT", preprint: "UNPB", patent: "PAT", webpage: "ELEC", document: "GEN" }[d.itemType] || "GEN"
  const L = [`TY  - ${ty}`]
  for (const c of d.creators || []) { const name = c.name || [c.lastName, c.firstName].filter(Boolean).join(", "); if (name) L.push(`AU  - ${name}`) }
  if (d.title) L.push(`TI  - ${d.title}`)
  if (d.publicationTitle) L.push(`JO  - ${d.publicationTitle}`)
  if (d.date) L.push(`PY  - ${String(d.date).slice(0, 4)}`)
  if (d.volume) L.push(`VL  - ${d.volume}`)
  if (d.issue) L.push(`IS  - ${d.issue}`)
  if (d.pages) L.push(`SP  - ${d.pages}`)
  if (d.DOI) L.push(`DO  - ${d.DOI}`)
  if (d.url) L.push(`UR  - ${d.url}`)
  if (d.abstractNote) L.push(`AB  - ${d.abstractNote}`)
  for (const t of d.tags || []) L.push(`KW  - ${t.tag}`)
  L.push("ER  - ")
  return L.join("\n")
}
function csvFor(items) {
  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`
  const head = ["key", "title", "creators", "year", "publication", "doi", "tags", "itemType"].join(",")
  return head + "\n" + items.map(i => [i.key, i.title, i.creators, i.year, i.publication, i.doi, (i.tags || []).join("; "), i.itemType].map(q).join(",")).join("\n")
}
function markdownFor(items) {
  return "# Zotero 阅读清单\n\n" + items.map(i => `- **${i.title}**${i.creators ? ` — ${i.creators}` : ""}${i.year ? ` (${i.year})` : ""}${i.publication ? `. ${i.publication}` : ""}${i.doi ? `. DOI: ${i.doi}` : ""}\n  - key: \`${i.key}\`${(i.tags || []).length ? ` · 标签: ${i.tags.join(", ")}` : ""}${i.abstractNote ? `\n  - 摘要: ${i.abstractNote.slice(0, 300)}${i.abstractNote.length > 300 ? "…" : ""}` : ""}`).join("\n")
}
async function exportItems(a) {
  const keys = (Array.isArray(a.keys) ? a.keys : []).filter(k => typeof k === "string").slice(0, 200)
  if (!keys.length) throw new ZError("bad_request", "keys 不能为空。")
  const format = ["ris", "bibtex", "biblatex", "csv", "markdown"].includes(a.format) ? a.format : "ris"
  if (format === "bibtex" || format === "biblatex") {
    const r = await bridgeCall("export_bibliography", { itemKeys: keys, format })
    const text = (r.content || []).map(b => b.text || "").join("\n")
    return { format, filename: "zotero-export.bib", mime: "application/x-bibtex", text, count: keys.length }
  }
  const raw = []
  for (let i = 0; i < keys.length; i += 50) {
    const { body } = await getJson(`${libBase()}/items?itemKey=${keys.slice(i, i + 50).map(enc).join(",")}&limit=100`)
    raw.push(...body)
  }
  if (format === "ris") return { format, filename: "zotero-export.ris", mime: "application/x-research-info-systems", text: raw.map(risEntry).join("\n"), count: raw.length }
  const norm = raw.map(summarize)
  if (format === "csv") return { format, filename: "zotero-export.csv", mime: "text/csv", text: csvFor(norm), count: norm.length }
  return { format, filename: "zotero-export.md", mime: "text/markdown", text: markdownFor(norm), count: norm.length }
}
async function translateText(a) {
  const text = String(a.text || "").slice(0, 5000)
  if (!text.trim()) throw new ZError("bad_request", "text 为空。")
  const han = (text.match(/[㐀-鿿豈-﫿]/g) || []).length
  const latin = (text.match(/[a-z]/gi) || []).length
  const auto = han > 0 && han * 5 > latin ? "en" : "zh-Hans"
  const to = !a.target || a.target === "auto" ? auto : a.target
  const url = new URL("https://edge.microsoft.com/translate/translatetext")
  url.searchParams.set("to", to); url.searchParams.set("isEnterpriseClient", "false")
  const post = tok => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body: JSON.stringify([text]), signal: AbortSignal.timeout(10000) })
  let res
  try {
    res = await post()
    if (res.status === 401 || res.status === 403) {
      const tok = await fetch("https://edge.microsoft.com/translate/auth", { signal: AbortSignal.timeout(8000) }).then(r => r.ok ? r.text() : "").catch(() => "")
      if (tok.trim()) res = await post(tok.trim())
    }
  } catch (e) { throw new ZError("translate_failed", `无法连接翻译引擎：${short(e)}`) }
  if (!res.ok) throw new ZError("translate_failed", `翻译返回 HTTP ${res.status}`)
  const payload = await res.json().catch(() => null)
  const translated = payload?.[0]?.translations?.[0]?.text
  if (typeof translated !== "string" || !translated.trim()) throw new ZError("translate_failed", "翻译引擎未返回译文。")
  return { translated, target: to, engine: "bing-edge" }
}

// ---- tool definitions ------------------------------------------------------
const objSchema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false })
const S = (description) => ({ type: "string", description })
const NATIVE_TOOLS = [
  { name: "open_library", title: "文献库", description: "打开 Zotero 文献库交互界面：浏览分类与标签、精读 PDF、划词摘录与引用进对话。可选 itemKey 直接打开某条文献的精读页。",
    inputSchema: objSchema({ itemKey: S("可选：要直接精读的条目或 PDF 附件 key（8 位）。") }),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: RESOURCE_URI }, "qoder/ui": { entrypoints: [{ type: "global" }, { type: "thread" }] } }, _entry: true },
  { name: "zotero_status", title: "Zotero 连接状态", description: "只读。检查 Zotero 本地 API 与集成 MCP 桥接的连接状态、写权限开关与授权情况。", inputSchema: objSchema({}), annotations: { readOnlyHint: true } },
  { name: "zotero_list_collections", title: "列出分类", description: "只读。返回我的文库分类树（含 parentKey）、群组文库与已保存搜索。", inputSchema: objSchema({}), annotations: { readOnlyHint: true } },
  { name: "zotero_list_items", title: "列出条目", description: "只读。按分类/已保存搜索/群组/标签列出顶层条目，支持分页与关键词。scope=trash 看回收站。",
    inputSchema: objSchema({ scope: { type: "string", enum: ["library", "trash"], description: "默认 library" }, collectionKey: S("分类 key"), searchKey: S("已保存搜索 key"), groupId: S("群组 id"), tag: S("按标签过滤"), q: S("关键词"), qmode: { type: "string", enum: ["titleCreatorYear", "everything"] }, limit: { type: "integer", minimum: 1, maximum: 100 }, start: { type: "integer", minimum: 0 } }), annotations: { readOnlyHint: true } },
  { name: "zotero_search", title: "检索文献", description: "只读。全库快速检索。mode=titleCreatorYear 仅标题/创建者/年份；everything 含所有字段、标签与附件全文。",
    inputSchema: objSchema({ query: S("检索词"), mode: { type: "string", enum: ["titleCreatorYear", "everything"] }, limit: { type: "integer", minimum: 1, maximum: 100 } }, ["query"]), annotations: { readOnlyHint: true } },
  { name: "zotero_get_item", title: "条目详情", description: "只读。返回某条目的完整元数据，及其附件、笔记、标注子条目。",
    inputSchema: objSchema({ key: S("条目 key（8 位）"), includeChildren: { type: "boolean", description: "默认 true" } }, ["key"]), annotations: { readOnlyHint: true } },
  { name: "zotero_get_fulltext", title: "读取全文", description: "只读。返回 PDF 附件的索引全文（可传父条目 key，自动定位 PDF）。用于综述、方法对比、数据提取。",
    inputSchema: objSchema({ key: S("条目或 PDF 附件 key"), maxChars: { type: "integer", minimum: 1, maximum: 1048576 } }, ["key"]), annotations: { readOnlyHint: true } },
  { name: "zotero_get_annotations", title: "读取标注", description: "只读。返回某条目（或附件）下的高亮/下划线等标注，含颜色、评论、页码、PDF 位置。",
    inputSchema: objSchema({ key: S("条目或附件 key") }, ["key"]), annotations: { readOnlyHint: true } },
  { name: "zotero_get_notes", title: "读取笔记", description: "只读。返回某条目下的笔记（纯文本与 HTML）。",
    inputSchema: objSchema({ key: S("条目或笔记 key") }, ["key"]), annotations: { readOnlyHint: true } },
  { name: "zotero_list_tags", title: "列出标签", description: "只读。返回文库标签及条目数。",
    inputSchema: objSchema({ limit: { type: "integer", minimum: 1, maximum: 1000 }, q: S("按名称过滤") }), annotations: { readOnlyHint: true } },
  { name: "zotero_format_bibliography", title: "格式化参考文献", description: "只读。用 Zotero 的 CSL 引擎按 APA 7 或 GB/T 7714-2025 批量格式化参考文献（单次≤50 条）。",
    inputSchema: objSchema({ keys: { type: "array", items: { type: "string" }, description: "条目 key 列表" }, style: { type: "string", enum: ["apa", "gbt7714"], description: "默认 apa" } }, ["keys"]), annotations: { readOnlyHint: true } },
  { name: "zotero_get_attachment_info", title: "附件信息", description: "返回 PDF 附件的文件名、大小与存储信息（供阅读页加载）。",
    inputSchema: objSchema({ key: S("条目或附件 key") }, ["key"]), annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["app"] } } },
  { name: "zotero_read_attachment_chunk", title: "读取附件分块", description: "分块读取 PDF 字节（base64），供阅读页拼装。",
    inputSchema: objSchema({ key: S("条目或附件 key"), offset: { type: "integer", minimum: 0 }, length: { type: "integer", minimum: 1, maximum: 1048576 } }, ["key"]), annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["app"] } } },
  { name: "zotero_get_pdf_asset", title: "PDF 字体资源", description: "读取 pdf.js 所需的 CMap 或标准字体资源（base64）。",
    inputSchema: objSchema({ kind: { type: "string", enum: ["cmap", "font"] }, name: S("资源文件名") }, ["kind", "name"]), annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["app"] } } },
  { name: "zotero_authorize_write", title: "授权 Zotero 写权限", description: "申请本地 API 写权限，会在 Zotero 弹出授权框；请用户选「始终允许」以永久保存。仅在用户明确要求写操作时调用，不要自动重试。",
    inputSchema: objSchema({}), annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "zotero_create_note", title: "新建笔记", description: "[写入 Zotero] 在某条目下新建笔记，正文为 HTML（纯文本包成 <p>）。需先开启写入并授权。",
    inputSchema: objSchema({ itemKey: S("父条目 key（8 位）"), note: S("笔记正文 HTML") }, ["itemKey", "note"]), annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "zotero_update_note", title: "更新笔记", description: "[写入 Zotero] 整篇替换笔记正文 HTML（非追加）。含引文/标注锚点的笔记须原样带回 data-citation/data-annotation 属性。",
    inputSchema: objSchema({ key: S("笔记 key"), note: S("完整正文 HTML") }, ["key", "note"]), annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "zotero_delete_note", title: "删除笔记", description: "[写入 Zotero][破坏性] 硬删除笔记，不进回收站、不可撤销。执行前必须向用户确认具体对象。",
    inputSchema: objSchema({ key: S("笔记 key") }, ["key"]), annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: "zotero_update_annotation", title: "更新标注", description: "[写入 Zotero] 改高亮/下划线的颜色、评论、类型、页码标签、标签（整表替换）。颜色取色板 #ffd400/#ff6666/#5fb236/#2ea8e5/#a28ae5/#e56eee/#f19837/#aaaaaa。",
    inputSchema: objSchema({ key: S("标注 key"), color: S("色板色值"), comment: S("评论，空串清除"), type: { type: "string", enum: ["highlight", "underline"] }, pageLabel: S("印刷页码"), tags: { type: "array", items: { type: "string" } } }, ["key"]), annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "zotero_delete_annotation", title: "删除标注", description: "[写入 Zotero][破坏性] 硬删除标注，不可撤销。执行前必须向用户确认具体对象。",
    inputSchema: objSchema({ key: S("标注 key") }, ["key"]), annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: "zotero_create_annotation", title: "新建高亮", description: "[写入 Zotero] 在 PDF 附件上新建高亮/下划线，rects 由阅读页文本层算出（PDF 用户空间坐标）。",
    inputSchema: objSchema({ attachmentKey: S("PDF 附件 key"), type: { type: "string", enum: ["highlight", "underline"] }, color: S("色板色值"), text: S("标注原文"), comment: S("评论"), pageIndex: { type: "integer", minimum: 0 }, pageLabel: S("印刷页码"), rects: { type: "array", items: { type: "array", items: { type: "number" } } }, sortIndex: S("排序索引") }, ["attachmentKey", "pageIndex", "rects"]), annotations: { readOnlyHint: false, destructiveHint: false }, _meta: { ui: { visibility: ["app"] } } },
  { name: "zotero_get_reading_state", title: "阅读进度", description: "只读。返回最近阅读列表与某条目的续读页码/缩放。",
    inputSchema: objSchema({ key: S("可选：条目 key") }), annotations: { readOnlyHint: true } },
  { name: "zotero_set_reading_state", title: "记录阅读进度", description: "记录某条目的阅读页码/缩放并更新最近阅读（服务端持久化，跨会话续读）。",
    inputSchema: objSchema({ key: S("条目 key"), page: { type: "integer", minimum: 1 }, scale: { type: "number" }, title: S("可选标题") }, ["key", "page"]), annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "zotero_export_items", title: "导出文献文件", description: "只读。把条目导出为 RIS / BibTeX / BibLaTeX / CSV / Markdown 文本（BibTeX/BibLaTeX 经 Better BibTeX）。返回 filename/mime/text 供下载。",
    inputSchema: objSchema({ keys: { type: "array", items: { type: "string" } }, format: { type: "string", enum: ["ris", "bibtex", "biblatex", "csv", "markdown"] } }, ["keys"]), annotations: { readOnlyHint: true } },
  { name: "zotero_translate", title: "划词翻译", description: "只读。免密钥翻译选中文本（Edge 引擎，中英互译自动判断，可指定 target）。网络不可用时优雅报错。",
    inputSchema: objSchema({ text: S("待译文本"), target: S("目标语言，如 zh-Hans / en / auto") }, ["text"]), annotations: { readOnlyHint: true } },
  { name: "settings_read", title: "读取设置", description: "读取插件设置表单。", inputSchema: objSchema({}), annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["app"] } }, _settings: true },
  { name: "settings_update", title: "更新设置", description: "更新插件设置（部分字段）。", inputSchema: { type: "object", properties: { set: { type: "object" } }, required: ["set"] }, annotations: { readOnlyHint: false }, _meta: { ui: { visibility: ["app"] } }, _settings: true },
]

// ---- UI resource -----------------------------------------------------------
let htmlCache = null
function esc(code) { return code.replaceAll("</script", "<\\/script") }
async function buildHtml() {
  if (htmlCache) return htmlCache
  const [shell, worker, lib, app] = await Promise.all([
    readFile(join(ROOT, "app.html"), "utf8"),
    readFile(join(ROOT, "assets", "pdf.worker.min.js"), "utf8"),
    readFile(join(ROOT, "assets", "pdf.min.js"), "utf8"),
    readFile(join(ROOT, "app.js"), "utf8"),
  ])
  htmlCache = shell
    .replace("/*PDF_WORKER*/", () => esc(worker))
    .replace("/*PDF_LIB*/", () => esc(lib))
    .replace("/*APP_SCRIPT*/", () => esc(app))
  return htmlCache
}
let iconCache = null
function icons() {
  if (iconCache) return iconCache
  const light = readFileSync(join(ROOT, "assets", "icon-light.png")).toString("base64")
  const dark = readFileSync(join(ROOT, "assets", "icon-dark.png")).toString("base64")
  iconCache = [{ src: `data:image/png;base64,${light}`, theme: "light" }, { src: `data:image/png;base64,${dark}`, theme: "dark" }]
  return iconCache
}

// ---- dispatch --------------------------------------------------------------
const READ_DISPATCH = {
  zotero_status: async () => {
    const local = await probeLocal()
    const tools = await probeBridge(true)
    return { local: { ok: local.ok, url: settings.zoteroBaseUrl, version: local.version || null }, bridge: { ok: tools.length > 0, url: settings.mcpUrl, toolCount: tools.length }, write: { enabled: settings.writeEnabled, authorized: Boolean(writeKey), remembered: writeKey?.remembered === true } }
  },
  zotero_list_collections: listCollections,
  zotero_list_items: listItems,
  zotero_search: a => listItems({ q: a.query, qmode: a.mode === "everything" ? "everything" : "titleCreatorYear", limit: a.limit }),
  zotero_get_item: getItem,
  zotero_get_fulltext: getFulltext,
  zotero_get_annotations: getAnnotations,
  zotero_get_notes: getNotes,
  zotero_list_tags: listTags,
  zotero_format_bibliography: formatBibliography,
  zotero_get_attachment_info: attachmentInfo,
  zotero_read_attachment_chunk: readAttachmentChunk,
  zotero_get_pdf_asset: getPdfAsset,
  zotero_authorize_write: authorizeWrite,
  zotero_create_note: createNote,
  zotero_update_note: updateNote,
  zotero_delete_note: deleteNote,
  zotero_update_annotation: updateAnnotation,
  zotero_delete_annotation: deleteAnnotation,
  zotero_create_annotation: createAnnotation,
  zotero_get_reading_state: getReadingState,
  zotero_set_reading_state: setReadingState,
  zotero_export_items: exportItems,
  zotero_translate: translateText,
}
function textResult(data, summary) {
  const text = summary ?? (typeof data === "string" ? data : JSON.stringify(data, null, 2))
  return { content: [{ type: "text", text }], structuredContent: data }
}
async function callTool(name, args) {
  if (name === "open_library") {
    const local = await probeLocal()
    const status = { connected: local.ok, focusItemKey: typeof args.itemKey === "string" ? args.itemKey : null, writeEnabled: settings.writeEnabled, writeAuthorized: Boolean(writeKey) }
    return { content: [{ type: "text", text: local.ok ? "已打开 Zotero 文献库。" : "Zotero 本地 API 未连接：请确认 Zotero 正在运行并已允许本机通信。" }], structuredContent: status }
  }
  if (name === "settings_read") return settingsRead()
  if (name === "settings_update") return settingsUpdate(args)
  if (READ_DISPATCH[name]) {
    const data = await READ_DISPATCH[name](args || {})
    let summary
    if (name === "zotero_search" || name === "zotero_list_items") summary = `命中 ${data.total ?? data.items.length} 条，返回 ${data.items.length} 条：\n` + data.items.map(i => `- [${i.key}] ${i.title}${i.creators ? `（${i.creators}${i.year ? ", " + i.year : ""}）` : ""}`).join("\n")
    else if (name === "zotero_format_bibliography") summary = data.entries.join("\n\n")
    else if (name === "zotero_get_fulltext") summary = data.content
    else if (typeof data?.message === "string") summary = data.message
    return textResult(data, summary)
  }
  const bt = bridgeTools.find(t => t.name === name)
  if (bt) {
    if (WRITE_RE.test(name) && !settings.writeEnabled) throw new ZError("bad_request", "Zotero 写入未开启：请在插件设置中打开「允许写入 Zotero」。")
    return await bridgeCall(name, args || {})
  }
  throw new ZError("bad_request", `未知工具：${name}`)
}

// ---- JSON-RPC over stdio ---------------------------------------------------
let offersApps = false
const reply = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n")
function publicTools() {
  const bridge = bridgeToolDefs()
  const all = [...NATIVE_TOOLS, ...bridge]
  return all
    .filter(t => offersApps || !t._meta?.["qoder/ui"]?.entrypoints)
    .map(t => {
      const { _bridge, _entry, _settings, ...rest } = t
      if (_entry) rest.icons = icons()
      return rest
    })
}
async function handle(req) {
  if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") return reply({ id: null, error: { code: -32600, message: "Invalid request" } })
  if (req.id === undefined) return // notification
  refreshState()
  const { id, method, params = {} } = req
  const fail = (code, message) => reply({ id, error: { code, message } })
  try {
    switch (method) {
      case "initialize": {
        const mime = params.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes
        offersApps = Array.isArray(mime) && mime.includes("text/html;profile=mcp-app")
        await probeBridge()
        return reply({ id, result: {
          protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25",
          capabilities: { tools: { listChanged: true }, resources: {}, extensions: { "qoder/settings": { readTool: "settings_read", updateTool: "settings_update" } } },
          serverInfo: { name: "zotero-library", version: "0.1.0" },
        } })
      }
      case "ping": return reply({ id, result: {} })
      case "tools/list": return reply({ id, result: { tools: publicTools() } })
      case "resources/list": return reply({ id, result: { resources: [{ uri: RESOURCE_URI, name: "Zotero 文献库", mimeType: "text/html;profile=mcp-app" }] } })
      case "resources/read": {
        if (params.uri !== RESOURCE_URI) return fail(-32602, "Resource not found")
        const html = await buildHtml()
        return reply({ id, result: { contents: [{ uri: RESOURCE_URI, mimeType: "text/html;profile=mcp-app", text: html, _meta: { "qoder/ui": { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" } } }] } })
      }
      case "tools/call": {
        const name = params.name
        const args = params.arguments ?? {}
        if (!args || typeof args !== "object" || Array.isArray(args)) return fail(-32602, "Tool arguments must be an object")
        try {
          const result = await callTool(name, args)
          return reply({ id, result })
        } catch (e) {
          const code = e instanceof ZError ? e.code : "internal_error"
          return reply({ id, result: { isError: true, content: [{ type: "text", text: `[${code}] ${short(e)}` }], structuredContent: { error: code, message: short(e) } } })
        }
      }
      default: return fail(-32601, "Method not supported")
    }
  } catch (e) { return fail(-32603, short(e)) }
}
const MAX_LINE = 8 * 1024 * 1024
let buffer = Buffer.alloc(0)
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk])
  let end
  while ((end = buffer.indexOf(10)) !== -1) {
    const line = buffer.subarray(0, end); buffer = buffer.subarray(end + 1)
    if (line.length > MAX_LINE) { process.stderr.write("request too large\n"); process.exit(1) }
    if (!line.toString("utf8").trim()) continue
    let msg; try { msg = JSON.parse(line.toString("utf8")) } catch { reply({ id: null, error: { code: -32700, message: "Invalid JSON" } }); continue }
    void handle(msg)
  }
  if (buffer.length > MAX_LINE) { process.stderr.write("request too large\n"); process.exit(1) }
})
process.stdin.on("end", () => process.exit(0))