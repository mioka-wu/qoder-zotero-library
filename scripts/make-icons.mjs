// Generate monochrome PNG entrypoint icons (light/dark) with no dependencies.
import { deflateSync } from "node:zlib"
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "assets")
const S = 64
const SS = 3 // supersample factor for anti-aliasing

// Bookshelf glyph: three spines standing on a shelf, drawn as rounded rects.
function roundedRect(x, y, w, h, r) {
  return (px, py) => {
    if (px < x || px > x + w || py < y || py > y + h) return false
    const cx = Math.max(x + r, Math.min(px, x + w - r))
    const cy = Math.max(y + r, Math.min(py, y + h - r))
    const dx = px - cx, dy = py - cy
    if (cx === px || cy === py) return true
    return dx * dx + dy * dy <= r * r
  }
}
const shapes = [
  roundedRect(11, 13, 11, 39, 2.5),
  roundedRect(26, 19, 11, 33, 2.5),
  roundedRect(41, 24, 11, 28, 2.5),
  roundedRect(8, 53, 48, 3.5, 1.5),
]
const inside = (px, py) => shapes.some(s => s(px, py))

function crc32(buf) {
  let c, table = crc32.table
  if (!table) {
    table = crc32.table = []
    for (let n = 0; n < 256; n++) {
      c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c >>> 0
    }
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
function encodePNG(rgba, w, h) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4)
  }
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))])
}
function render(rgb) {
  const rgba = Buffer.alloc(S * S * 4)
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let hit = 0
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        if (inside(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS)) hit++
      }
      const a = Math.round((hit / (SS * SS)) * 255)
      const i = (y * S + x) * 4
      rgba[i] = rgb[0]; rgba[i + 1] = rgb[1]; rgba[i + 2] = rgb[2]; rgba[i + 3] = a
    }
  }
  return encodePNG(rgba, S, S)
}
writeFileSync(join(root, "icon-light.png"), render([58, 58, 60]))
writeFileSync(join(root, "icon-dark.png"), render([232, 232, 234]))
console.log("icons written")