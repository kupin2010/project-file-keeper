import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const output = path.resolve('build')
fs.mkdirSync(output, { recursive: true })

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const name = Buffer.from(type)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])))
  return Buffer.concat([length, name, data, crc])
}

function mix(base, overlay, alpha) {
  return Math.round(base * (1 - alpha) + overlay * alpha)
}

function insideRounded(x, y, left, top, right, bottom, radius) {
  const nearestX = Math.max(left + radius, Math.min(x, right - radius))
  const nearestY = Math.max(top + radius, Math.min(y, bottom - radius))
  return Math.hypot(x - nearestX, y - nearestY) <= radius
}

function colorAt(nx, ny) {
  // Rounded forest-green tile.
  if (!insideRounded(nx, ny, 0.035, 0.035, 0.965, 0.965, 0.21)) return [0, 0, 0, 0]
  let color = [30, 64, 56, 255]
  const blend = (next, alpha) => {
    color = [mix(color[0], next[0], alpha), mix(color[1], next[1], alpha), mix(color[2], next[2], alpha), 255]
  }
  // Warm leaf-shaped accent in the top-right corner.
  if (Math.hypot(nx - 0.73, ny - 0.26) < 0.105) blend([209, 155, 91], 0.95)
  // Three stacked sheets form the version/time metaphor.
  if (nx > 0.265 && nx < 0.765 && ny > 0.205 && ny < 0.65) blend([213, 223, 210], 0.88)
  if (nx > 0.235 && nx < 0.735 && ny > 0.245 && ny < 0.69) blend([235, 215, 173], 0.96)
  if (nx > 0.205 && nx < 0.705 && ny > 0.285 && ny < 0.735) blend([250, 245, 229], 1)
  // Draw a small box on the front sheet.
  if (nx > 0.285 && nx < 0.625 && ny > 0.365 && ny < 0.655) {
    const edge = nx < 0.315 || nx > 0.595 || ny < 0.395 || ny > 0.625
    if (edge) blend([38, 82, 69], 0.95)
    if (Math.abs(nx - 0.455) < 0.012 && ny > 0.39 && ny < 0.515) blend([38, 82, 69], 0.9)
    if (Math.abs(ny - 0.51) < 0.012 && nx > 0.315 && nx < 0.595) blend([38, 82, 69], 0.9)
  }
  // Thin baseline adds definition at small icon sizes.
  if (nx > 0.28 && nx < 0.66 && Math.abs(ny - 0.79) < 0.018) blend([237, 218, 174], 0.88)
  return color
}

function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 4 + 1)
    raw[row] = 0
    for (let x = 0; x < size; x += 1) {
      const [r, g, b, a] = colorAt((x + 0.5) / size, (y + 0.5) / size)
      const at = row + 1 + x * 4
      raw[at] = r; raw[at + 1] = g; raw[at + 2] = b; raw[at + 3] = a
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const sizes = [16, 24, 32, 48, 64, 128, 256]
const images = sizes.map(size => ({ size, data: png(size) }))
const header = Buffer.alloc(6)
header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4)
let offset = 6 + images.length * 16
const directory = []
for (const image of images) {
  const item = Buffer.alloc(16)
  item[0] = image.size === 256 ? 0 : image.size
  item[1] = image.size === 256 ? 0 : image.size
  item[2] = 0; item[3] = 0
  item.writeUInt16LE(1, 4); item.writeUInt16LE(32, 6)
  item.writeUInt32LE(image.data.length, 8); item.writeUInt32LE(offset, 12)
  directory.push(item); offset += image.data.length
}
fs.writeFileSync(path.join(output, 'icon.ico'), Buffer.concat([header, ...directory, ...images.map(image => image.data)]))
fs.writeFileSync(path.join(output, 'icon.png'), images.at(-1).data)
console.log(`Generated build/icon.ico with ${images.length} sizes`)
