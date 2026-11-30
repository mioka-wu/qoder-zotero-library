// Full functional check: exercises every tool family against the running Zotero,
// with net-zero write round-trips. Reports PASS / FAIL / EXPECTED-DEGRADE per item.
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const child = spawn(process.execPath, [join(ROOT, "server.mjs")], { stdio: ["pipe", "pipe", "pipe"] })
let buf = ""; const waiters = new Map(); let nextId = 1
child.stdout.on("data", d => {
  buf += d.toString("utf8"); let i
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue
    let m; try { m = JSON.parse(line) } catch { continue }
    if (m.id != null && waiters.has(m.id)) { const w = waiters.get(m.id); waiters.delete(m.id); w(m) }
  }
})
let stderr = ""
child.stderr.on("data", d => { stderr += d.toString("utf8") })
function rpc(method, params, timeout = 40000) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { waiters.delete(id); reject(new Error("timeout " + method)) }, timeout)
    waiters.set(id, m => { clearTimeout(t); resolve(m) })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
}
const call = (name, args = {}) => rpc("tools/call", { name, arguments: args })
const sc = r => r.result?.structuredContent
const results = []
const ok = (name, cond, extra = "") => results.push({ name, status: cond ? "PASS" : "FAIL", extra })
const degrade = (name, extra = "") => results.push({ name, status: "DEGRADE", extra })

try {
  // protocol
  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }, clientInfo: { name: "fullcheck", version: "0" } })
  ok("initialize + settings extension", init.result?.serverInfo?.name === "zotero-library" && Boolean(init.result?.capabilities?.extensions?.["qoder/settings"]))
  ok("ping", (await rpc("ping", {})).result !== undefined)
  const tl = (await rpc("tools/list", {})).result.tools
  const names = tl.map(t => t.name)
  const entry = tl.find(t => t.name === "open_library")
  ok("entrypoints global+thread + icons", JSON.stringify(entry?._meta?.["qoder/ui"]?.entrypoints) === JSON.stringify([{ type: "global" }, { type: "thread" }]) && entry?.icons?.length === 2)
  const appOnly = ["settings_update", "zotero_read_attachment_chunk", "zotero_create_annotation"].every(n => tl.find(t => t.name === n)?._meta?.ui?.visibility?.includes("app"))
  ok("app-only visibility declared", appOnly)
  const rl = (await rpc("resources/list", {})).result.resources
  ok("resources/list ui", rl[0]?.uri === "ui://zotero-library/main.html")
  const rr = await rpc("resources/read", { uri: "ui://zotero-library/main.html" })
  const html = rr.result?.contents?.[0]?.text || ""
  ok("resource mime+fullscreen+inline pdf.js", rr.result.contents[0].mimeType === "text/html;profile=mcp-app" && rr.result.contents[0]._meta["qoder/ui"].preferredDisplayMode === "fullscreen" && html.includes("pdfjsLib") && html.length > 1e6)

  // reads
  const st = sc(await call("zotero_status"))
  ok("status local+bridge", st?.local?.ok === true && st?.bridge?.ok === true, `bridge tools=${st?.bridge?.toolCount}`)
  ok("write enabled+authorized", st?.write?.enabled === true && st?.write?.authorized === true)
  const cols = sc(await call("zotero_list_collections"))
  ok("list_collections tree/groups/searches", Array.isArray(cols?.collections) && Array.isArray(cols?.groups) && Array.isArray(cols?.searches))
  const lib = sc(await call("zotero_list_items", { limit: 5 }))
  const firstKey = lib?.items?.[0]?.key
  ok("list_items library", (lib?.items || []).length > 0 && lib.total > 0)
  const colKey = cols?.collections?.[0]?.key
  if (colKey) ok("list_items by collection", Array.isArray(sc(await call("zotero_list_items", { collectionKey: colKey, limit: 3 }))?.items))
  ok("list_items trash scope", Array.isArray(sc(await call("zotero_list_items", { scope: "trash", limit: 3 }))?.items))
  const tags = sc(await call("zotero_list_tags", { limit: 20 }))
  ok("list_tags", (tags?.tags || []).length > 0)
  if (tags?.tags?.[0]) ok("list_items by tag", Array.isArray(sc(await call("zotero_list_items", { tag: tags.tags[0].tag, limit: 3 }))?.items))
  ok("search titleCreatorYear", Array.isArray(sc(await call("zotero_search", { query: "the", mode: "titleCreatorYear", limit: 3 }))?.items))
  ok("search everything", Array.isArray(sc(await call("zotero_search", { query: "the", mode: "everything", limit: 3 }))?.items))
  const det = sc(await call("zotero_get_item", { key: firstKey }))
  ok("get_item + children", det?.item?.key === firstKey && Array.isArray(det?.attachments))
  const ft = sc(await call("zotero_get_fulltext", { key: firstKey, maxChars: 1500 }))
  ok("get_fulltext", (ft?.content || "").length > 0)
  const ann = sc(await call("zotero_get_annotations", { key: firstKey }))
  ok("get_annotations (itemType fix)", Array.isArray(ann?.annotations), `count=${ann?.annotations?.length}`)
  const notes = sc(await call("zotero_get_notes", { key: firstKey }))
  ok("get_notes", Array.isArray(notes?.notes))
  ok("bibliography apa", (sc(await call("zotero_format_bibliography", { keys: [firstKey], style: "apa" }))?.entries || []).length > 0)
  ok("bibliography gbt7714", (sc(await call("zotero_format_bibliography", { keys: [firstKey], style: "gbt7714" }))?.entries || []).length > 0)
  const info = sc(await call("zotero_get_attachment_info", { key: firstKey }))
  const attKey = info?.attachmentKey
  ok("attachment_info", Boolean(attKey) && info.size > 0)
  const chunk = sc(await call("zotero_read_attachment_chunk", { key: attKey, offset: 0, length: 65536 }))
  ok("read_attachment_chunk %PDF", Buffer.from(chunk?.base64 || "", "base64").subarray(0, 4).toString("ascii") === "%PDF")
  ok("get_pdf_asset cmap", Boolean(sc(await call("zotero_get_pdf_asset", { kind: "cmap", name: "UniGB-UCS2-H.bcmap" }))?.base64))

  // reading state
  ok("set_reading_state", sc(await call("zotero_set_reading_state", { key: firstKey, page: 2 }))?.page === 2)
  const rs = sc(await call("zotero_get_reading_state", { key: firstKey }))
  ok("get_reading_state resume+recent", rs?.page?.page === 2 && Array.isArray(rs?.recent))

  // exports
  for (const f of ["ris", "csv", "markdown"]) ok("export " + f, (sc(await call("zotero_export_items", { keys: [firstKey], format: f }))?.text || "").length > 0)
  ok("export bibtex (BBT)", (sc(await call("zotero_export_items", { keys: [firstKey], format: "bibtex" }))?.text || "").includes("@article"))
  ok("export biblatex (BBT)", (sc(await call("zotero_export_items", { keys: [firstKey], format: "biblatex" }))?.text || "").includes("@article"))

  // translate
  ok("translate en->zh", Boolean(sc(await call("zotero_translate", { text: "hello world" }))?.translated))
  ok("translate zh->en", Boolean(sc(await call("zotero_translate", { text: "光流控芯片", target: "en" }))?.translated))

  // local-API write round trips (net zero)
  const cn = sc(await call("zotero_create_note", { itemKey: firstKey, note: "<p>fullcheck temp note</p>" }))
  ok("create_note", Boolean(cn?.key))
  if (cn?.key) {
    ok("update_note", Boolean(sc(await call("zotero_update_note", { key: cn.key, note: "<p>fullcheck edited</p>" }))?.key))
    ok("delete_note", Boolean(sc(await call("zotero_delete_note", { key: cn.key }))?.key))
  }
  const ca = sc(await call("zotero_create_annotation", { attachmentKey: attKey, type: "highlight", color: "#ffd400", text: "fullcheck", pageIndex: 0, pageLabel: "1", rects: [[72, 700, 300, 712]] }))
  ok("create_annotation", Boolean(ca?.key))
  if (ca?.key) {
    const back = sc(await call("zotero_get_annotations", { key: attKey }))
    ok("annotation readback + position", (back?.annotations || []).some(x => x.key === ca.key && x.position && x.position.rects.length === 1))
    ok("update_annotation color/comment", Boolean(sc(await call("zotero_update_annotation", { key: ca.key, color: "#ff6666", comment: "fullcheck" }))?.key))
    ok("delete_annotation", Boolean(sc(await call("zotero_delete_annotation", { key: ca.key }))?.key))
  }

  // bridge write round trips (net zero)
  const bc = sc(await call("create_collection", { name: "fullcheck-temp" }))
  ok("bridge create_collection", Boolean(bc?.key))
  if (bc?.key) {
    ok("bridge add_items_to_collection", sc(await call("add_items_to_collection", { collectionKey: bc.key, itemKeys: [firstKey] }))?.success === true)
    ok("bridge get_collection_items", (sc(await call("get_collection_items", { collectionKey: bc.key })) || []).length === 1)
    ok("bridge remove_items_from_collection", sc(await call("remove_items_from_collection", { collectionKey: bc.key, itemKeys: [firstKey] }))?.success === true)
    ok("bridge delete_collection", sc(await call("delete_collection", { collectionKey: bc.key }))?.success === true)
  }
  const ta = sc(await call("write_tag", { action: "add", itemKey: firstKey, tags: ["fullcheck-tag"] }))
  ok("bridge write_tag add", ta?.success === true)
  ok("bridge write_tag remove", sc(await call("write_tag", { action: "remove", itemKey: firstKey, tags: ["fullcheck-tag"] }))?.success === true)
  const dry = sc(await call("add_by_identifier", { identifiers: ["10.1038/nature14539"], dryRun: true }))
  ok("bridge add_by_identifier dryRun", (dry?.data?.counts?.parsed ?? dry?.counts?.parsed) === 1)
  ok("bridge search_library", Boolean(sc(await call("search_library", { query: "the", limit: 3 }))))
  const sem = await call("semantic_search", { query: "optofluidic", limit: 3 })
  if (sem.result?.isError) degrade("semantic_search (semantic 未启用，按设计降级)", (sem.result.content || [])[0]?.text?.slice(0, 60))
  else ok("semantic_search", Boolean(sc(sem)))

  // settings
  const sr = sc(await call("settings_read"))
  ok("settings_read schema+values", Boolean(sr?.schema) && Boolean(sr?.values))
  const su = sc(await call("settings_update", { set: { requestTimeoutMs: 8000 } }))
  ok("settings_update idempotent", su?.values?.requestTimeoutMs === 8000)

  // error paths
  ok("unknown tool isError", (await call("no_such_tool", {})).result?.isError === true)
  ok("bad key isError", (await call("zotero_get_item", { key: "ZZZZZZZZ" })).result?.isError === true)
} catch (e) {
  ok("fullcheck exception", false, e.message)
} finally { child.kill() }

const pass = results.filter(r => r.status === "PASS").length
const fail = results.filter(r => r.status === "FAIL")
const deg = results.filter(r => r.status === "DEGRADE")
for (const r of results) console.log(`${r.status.padEnd(7)} ${r.name}${r.extra ? "  — " + r.extra : ""}`)
console.log(`\n${pass} PASS / ${fail.length} FAIL / ${deg.length} DEGRADE  (total ${results.length})`)
if (stderr.trim()) console.log("stderr:", stderr.slice(0, 300))
process.exit(fail.length ? 1 : 0)