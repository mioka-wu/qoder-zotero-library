// Generate the marketplace extension icon: Zotero-style rounded red square + bold white "Z".
import { deflateSync } from "node:zlib"
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const S = 256, SS = 3
function rr(x, y, w, h, r) {
  return (px, py) => {
    if (px < x || px > x + w || py < y || py > y + h) return false
    const cx = Math.max(x + r, Math.min(px, x + w - r))
    const cy = Math.max(y + r, Math.min(py, y + h - r))
    const dx = px - cx, dy = py - cy
    if (cx === px || cy === py) return true
    return dx * dx + dy * dy <= r * r
  }
}
const bg = rr(0, 0, S, S, 56)
// Bold white "Z": top bar, bottom bar, and a thick diagonal from top-right to bottom-left.
const bars = [rr(64, 64, 128, 28, 6), rr(64, 164, 128, 28, 6)]
function diag(px, py) {
  const x1 = 178, y1 = 80, x2 = 78, y2 = 176
  const dx = x2 - x1, dy = y2 - y1
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)))
  const cx = x1 + t * dx, cy = y1 + t * dy
  const ddx = px - cx, ddy = py - cy
  return ddx * ddx + ddy * ddy <= 14 * 14
}
const inGlyph = (px, py) => bars.some(s => s(px, py)) || diag(px, py)
function crc32(buf) {
  let table = crc32.table
  if (!table) {
    table = crc32.table = []
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0 }
  }
  let crc = 0xffffffff
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
const rgba = Buffer.alloc(S * S * 4)
for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
  let b = 0, g = 0
  for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
    const px = x + (sx + .5) / SS, py = y + (sy + .5) / SS
    if (bg(px, py)) b++
    if (inGlyph(px, py)) g++
  }
  const nb = b / (SS * SS), ng = g / (SS * SS)
  const i = (y * S + x) * 4
  // red bg (#CC2936) with white glyph composited over it
  const r = Math.round(204 * (1 - ng) + 255 * ng)
  const gg = Math.round(41 * (1 - ng) + 255 * ng)
  const bb = Math.round(54 * (1 - ng) + 255 * ng)
  rgba[i] = r; rgba[i + 1] = gg; rgba[i + 2] = bb; rgba[i + 3] = Math.round(nb * 255)
}
const raw = Buffer.alloc((S * 4 + 1) * S)
for (let y = 0; y < S; y++) { raw[y * (S * 4 + 1)] = 0; rgba.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4) }
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))])
writeFileSync(join(root, "assets", "icon-market.png"), png)
writeFileSync(join(root, "..", "submission", "icon.png"), png)
console.log("market icon bytes:", png.length)