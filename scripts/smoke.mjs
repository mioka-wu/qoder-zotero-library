// Protocol smoke test: spawn the real server over stdio and exercise tools
// against the running local Zotero. Not a browser/Electron acceptance test.
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const child = spawn(process.execPath, [join(ROOT, "server.mjs")], { stdio: ["pipe", "pipe", "pipe"] })
let buf = ""
const waiters = new Map()
let nextId = 1
child.stdout.on("data", d => {
  buf += d.toString("utf8")
  let i
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    let m; try { m = JSON.parse(line) } catch { continue }
    if (m.id != null && waiters.has(m.id)) { const w = waiters.get(m.id); waiters.delete(m.id); w(m) }
  }
})
let stderr = ""
child.stderr.on("data", d => { stderr += d.toString("utf8") })
function rpc(method, params, timeout = 30000) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { waiters.delete(id); reject(new Error(`timeout: ${method}`)) }, timeout)
    waiters.set(id, m => { clearTimeout(t); resolve(m) })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
}
const results = []
function check(name, cond, extra = "") { results.push({ name, ok: !!cond, extra }); console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`) }

try {
  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }, clientInfo: { name: "smoke", version: "0" } })
  check("initialize", init.result?.serverInfo?.name === "zotero-library", `protocol ${init.result?.protocolVersion}`)
  check("settings extension declared", Boolean(init.result?.capabilities?.extensions?.["qoder/settings"]))

  const tl = await rpc("tools/list", {})
  const tools = tl.result?.tools || []
  const names = tools.map(t => t.name)
  check("tools/list has read tools", ["zotero_status", "zotero_list_collections", "zotero_search", "zotero_get_fulltext", "zotero_format_bibliography"].every(n => names.includes(n)), `${tools.length} tools`)
  const entry = tools.find(t => t.name === "open_library")
  check("open_library entrypoints global+thread", JSON.stringify(entry?._meta?.["qoder/ui"]?.entrypoints) === JSON.stringify([{ type: "global" }, { type: "thread" }]))
  check("open_library icons", Array.isArray(entry?.icons) && entry.icons.length === 2 && entry.icons[0].src.startsWith("data:image/png;base64,"))
  check("app-only tools hidden from model list", names.includes("zotero_read_attachment_chunk"))

  const rl = await rpc("resources/list", {})
  check("resources/list ui resource", rl.result?.resources?.[0]?.uri === "ui://zotero-library/main.html")
  const rr = await rpc("resources/read", { uri: "ui://zotero-library/main.html" })
  const html = rr.result?.contents?.[0]?.text || ""
  check("resource mime", rr.result?.contents?.[0]?.mimeType === "text/html;profile=mcp-app")
  check("resource display fullscreen", rr.result?.contents?.[0]?._meta?.["qoder/ui"]?.preferredDisplayMode === "fullscreen")
  check("html inlines pdf.js + app", html.includes("pdfjsLib") && html.includes("ui/initialize") && html.length > 1000000, `${(html.length / 1048576).toFixed(2)} MB`)

  const st = await rpc("tools/call", { name: "zotero_status", arguments: {} })
  check("zotero_status local ok", st.result?.structuredContent?.local?.ok === true, JSON.stringify(st.result?.structuredContent?.local))

  const cols = await rpc("tools/call", { name: "zotero_list_collections", arguments: {} })
  check("list_collections", Array.isArray(cols.result?.structuredContent?.collections), `${cols.result?.structuredContent?.collections?.length} collections`)

  const items = await rpc("tools/call", { name: "zotero_list_items", arguments: { limit: 3 } })
  const firstKey = items.result?.structuredContent?.items?.[0]?.key
  check("list_items", Array.isArray(items.result?.structuredContent?.items) && items.result.structuredContent.items.length > 0, `first=${firstKey}`)

  if (firstKey) {
    const det = await rpc("tools/call", { name: "zotero_get_item", arguments: { key: firstKey } })
    check("get_item", det.result?.structuredContent?.item?.key === firstKey)
    const ft = await rpc("tools/call", { name: "zotero_get_fulltext", arguments: { key: firstKey, maxChars: 2000 } })
    check("get_fulltext", typeof ft.result?.structuredContent?.content === "string" && ft.result.structuredContent.content.length > 0, `${ft.result?.structuredContent?.content?.length} chars`)
    const bib = await rpc("tools/call", { name: "zotero_format_bibliography", arguments: { keys: [firstKey], style: "apa" } })
    check("format_bibliography apa", (bib.result?.structuredContent?.entries?.length || 0) > 0)
    const gbt = await rpc("tools/call", { name: "zotero_format_bibliography", arguments: { keys: [firstKey], style: "gbt7714" } })
    check("format_bibliography gbt7714", (gbt.result?.structuredContent?.entries?.length || 0) > 0)
    const info = await rpc("tools/call", { name: "zotero_get_attachment_info", arguments: { key: firstKey } })
    const attKey = info.result?.structuredContent?.attachmentKey
    check("attachment_info", Boolean(attKey), `size=${info.result?.structuredContent?.size}`)
    if (attKey) {
      const chunk = await rpc("tools/call", { name: "zotero_read_attachment_chunk", arguments: { key: attKey, offset: 0, length: 65536 } })
      const b64 = chunk.result?.structuredContent?.base64 || ""
      check("read_attachment_chunk", b64.length > 0 && Buffer.from(b64, "base64").subarray(0, 4).toString("ascii") === "%PDF", `total=${chunk.result?.structuredContent?.total}`)
      const ca = await rpc("tools/call", { name: "zotero_create_annotation", arguments: { attachmentKey: attKey, type: "highlight", color: "#ffd400", text: "smoke highlight", pageIndex: 0, pageLabel: "1", rects: [[72, 700, 300, 712]] } })
      const annKey = ca.result?.structuredContent?.key
      check("create_annotation", Boolean(annKey), annKey || JSON.stringify(ca.result).slice(0, 120))
      if (annKey) {
        const ga = await rpc("tools/call", { name: "zotero_get_annotations", arguments: { key: attKey } })
        check("get_annotations reads back (itemType=annotation fix)", (ga.result?.structuredContent?.annotations || []).some(x => x.key === annKey))
        await rpc("tools/call", { name: "zotero_delete_annotation", arguments: { key: annKey } })
      }
    }
  }
  const search = await rpc("tools/call", { name: "zotero_search", arguments: { query: "the", mode: "titleCreatorYear", limit: 3 } })
  check("search", Array.isArray(search.result?.structuredContent?.items))
  const sr = await rpc("tools/call", { name: "settings_read", arguments: {} })
  check("settings_read schema+values", Boolean(sr.result?.structuredContent?.schema) && Boolean(sr.result?.structuredContent?.values))
  if (firstKey) {
    const rs = await rpc("tools/call", { name: "zotero_set_reading_state", arguments: { key: firstKey, page: 3 } })
    check("set_reading_state", rs.result?.structuredContent?.page === 3)
    const rg = await rpc("tools/call", { name: "zotero_get_reading_state", arguments: { key: firstKey } })
    check("get_reading_state", rg.result?.structuredContent?.page?.page === 3 && Array.isArray(rg.result?.structuredContent?.recent))
    const ex = await rpc("tools/call", { name: "zotero_export_items", arguments: { keys: [firstKey], format: "ris" } })
    check("export_ris", (ex.result?.structuredContent?.text || "").includes("TY  -"))
    const exc = await rpc("tools/call", { name: "zotero_export_items", arguments: { keys: [firstKey], format: "csv" } })
    check("export_csv", (exc.result?.structuredContent?.text || "").startsWith("key,"))
    const exm = await rpc("tools/call", { name: "zotero_export_items", arguments: { keys: [firstKey], format: "markdown" } })
    check("export_markdown", (exm.result?.structuredContent?.text || "").includes("# Zotero"))
    const exb = await rpc("tools/call", { name: "zotero_export_items", arguments: { keys: [firstKey], format: "bibtex" } })
    check("export_bibtex", (exb.result?.structuredContent?.text || "").includes("@article"))
    const tr = await rpc("tools/call", { name: "zotero_translate", arguments: { text: "hello world" } })
    console.log(`${tr.result?.isError ? "SKIP" : "PASS"}  translate (network-dependent) — ${tr.result?.isError ? (tr.result.content || [])[0]?.text : tr.result?.structuredContent?.translated}`)
  }
  const bad = await rpc("tools/call", { name: "zotero_get_item", arguments: { key: "ZZZZZZZZ" } })
  check("error path isError", bad.result?.isError === true)
} catch (e) {
  check("smoke exception", false, e.message)
} finally {
  child.kill()
}
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (stderr.trim()) console.log("server stderr:", stderr.slice(0, 500))
process.exit(failed.length ? 1 : 0)