// Standalone host harness: embeds the real app HTML in an iframe and implements
// the Qoder MCP App host protocol, bridging tools/call to the real server over
// stdio. Validates UI rendering + interaction outside Qoder (not the Qoder sandbox).
import { spawn } from "node:child_process"
import http from "node:http"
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
child.stderr.on("data", d => process.stderr.write("[server] " + d))
function rpc(method, params, timeout = 60000) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { waiters.delete(id); reject(new Error("timeout " + method)) }, timeout)
    waiters.set(id, m => { clearTimeout(t); resolve(m) })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
}
await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }, clientInfo: { name: "harness", version: "0" } })
const rr = await rpc("resources/read", { uri: "ui://zotero-library/main.html" })
const appHtml = rr.result.contents[0].text

const parentPage = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Zotero App Harness</title>
<style>html,body{margin:0;height:100%}#wrap{display:flex;height:100vh}#frame{flex:1;border:0}#side{width:280px;border-left:1px solid #ccc;font:12px system-ui;padding:8px;overflow:auto;background:#fafafa}#log{white-space:pre-wrap;word-break:break-all}button{margin:2px}</style>
</head><body><div id="wrap"><iframe id="frame" title="app"></iframe><div id="side">
<b>Host harness</b><div><button id="light">Light</button><button id="dark">Dark</button></div>
<div>Context items: <span id="ctxn">0</span></div><div id="log"></div></div></div>
<script>
if(location.search.includes("showcase")){const st=document.createElement("style");st.textContent="#side{display:none}#wrap{display:block}#frame{flex:none;width:1280px;height:720px;border:0}body{margin:0}";document.head.appendChild(st);}
const frame=document.getElementById("frame");const log=document.getElementById("log");
function addLog(t){log.textContent+=t+"\\n";log.scrollTop=log.scrollHeight;}
let ctx=[];
async function serverRpc(method,params){const r=await fetch("/rpc",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({method,params})});return await r.json();}
function post(m){frame.contentWindow.postMessage({jsonrpc:"2.0",...m},"*");}
window.addEventListener("message",async e=>{
  if(e.source!==frame.contentWindow)return;const m=e.data;if(!m||m.jsonrpc!=="2.0")return;
  if(m.method==="ui/initialize"){
    post({id:m.id,result:{protocolVersion:"2026-01-26",hostCapabilities:{serverTools:{},serverResources:{},message:{text:{}},updateModelContext:{text:{},structuredContent:{}},openLinks:{},experimental:{"qoder/message":{sessionReceipt:true,background:true,permissionModes:["auto","acceptEdits"]},"qoder/modelContext":{}}},hostContext:{theme:"light",displayMode:"fullscreen",availableDisplayModes:["fullscreen"],containerDimensions:{maxWidth:1400,maxHeight:900},locale:"zh-CN",platform:"desktop"}}});
    addLog("ui/initialize ok");
    const init=await serverRpc("tools/call",{name:"open_library",arguments:{}});
    post({method:"ui/notifications/tool-result",params:init.result});
  } else if(m.method==="tools/call"){
    try{const r=await serverRpc("tools/call",m.params);post({id:m.id,result:r.result});}
    catch(err){post({id:m.id,error:{code:-32000,message:String(err)}});}
  } else if(m.method==="ui/update-model-context"){
    ctx=(m.params&&m.params.content)||[];document.getElementById("ctxn").textContent=ctx.length;
    addLog("context update: "+ctx.length+" items");ctx.forEach(c=>addLog("  • "+(c._meta&&c._meta["qoder/title"]||c.text.slice(0,40))));
    post({id:m.id,result:{_meta:{"qoder/modelContext":{updateId:"u"+Date.now()}}}});
  } else if(m.method==="ui/open-link"){addLog("open-link: "+(m.params&&m.params.url));post({id:m.id,result:{}});}
  else if(m.method==="ui/notifications/initialized"){addLog("app initialized");}
  else if(m.method==="ping"){post({id:m.id,result:{}});}
  else if(m.id!==undefined){post({id:m.id,result:{}});}
});
document.getElementById("light").onclick=()=>post({method:"ui/notifications/host-context-changed",params:{theme:"light"}});
document.getElementById("dark").onclick=()=>post({method:"ui/notifications/host-context-changed",params:{theme:"dark"}});
(async()=>{const r=await fetch("/apphtml");frame.srcdoc=await r.text();})();
</script></body></html>`

const server = http.createServer(async (req, res) => {
  if (req.url === "/apphtml") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(appHtml); return }
  if (req.url === "/rpc" && req.method === "POST") {
    let body = ""; for await (const c of req) body += c
    try { const { method, params } = JSON.parse(body); const r = await rpc(method, params); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(r)) }
    catch (e) { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: String(e) } })) }
    return
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(parentPage)
})
const PORT = 8765
server.listen(PORT, "127.0.0.1", () => console.log("harness ready: http://127.0.0.1:" + PORT))
process.on("SIGTERM", () => { child.kill(); server.close(); process.exit(0) })