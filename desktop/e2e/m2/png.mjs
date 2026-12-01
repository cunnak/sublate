import fs from "node:fs";
import zlib from "node:zlib";

/**
 * Minimal PNG reader for 8-bit RGB/RGBA, non-interlaced screenshots.
 * Playwright and System.Drawing both emit this subset. Returns
 * { width, height, channels, data } with unfiltered scanlines.
 */
export function readPng(file) {
  const bytes = fs.readFileSync(file);
  if (bytes.length < 33 || bytes.toString("ascii", 1, 4) !== "PNG") {
    throw new Error("not a PNG: " + file);
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error("unsupported PNG (bitDepth=" + bitDepth + ", interlace=" + interlace + "): " + file);
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!channels) throw new Error("unsupported PNG colorType=" + colorType + ": " + file);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let pos = 0;
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const row = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? row[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value = (value + a) & 0xff;
      else if (filter === 2) value = (value + b) & 0xff;
      else if (filter === 3) value = (value + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        value = (value + predictor) & 0xff;
      } else if (filter !== 0) {
        throw new Error("unsupported PNG filter " + filter + " at row " + y);
      }
      row[x] = value;
    }
    prev = row;
  }
  return { width, height, channels, data: out, bytes: bytes.length };
}

export function pixelAt(image, x, y) {
  const px = Math.max(0, Math.min(image.width - 1, Math.round(x)));
  const py = Math.max(0, Math.min(image.height - 1, Math.round(y)));
  const index = (py * image.width + px) * image.channels;
  const r = image.data[index];
  const g = image.data[index + 1];
  const b = image.data[index + 2];
  return { x: px, y: py, r, g, b, hex: "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase() };
}

export function averageRegion(image, x, y, width, height) {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let py = Math.max(0, y); py < Math.min(image.height, y + height); py += 1) {
    for (let px = Math.max(0, x); px < Math.min(image.width, x + width); px += 1) {
      const index = (py * image.width + px) * image.channels;
      r += image.data[index];
      g += image.data[index + 1];
      b += image.data[index + 2];
      count += 1;
    }
  }
  if (!count) return null;
  const toHex = (v) => Math.round(v / count).toString(16).padStart(2, "0");
  return { r: Math.round(r / count), g: Math.round(g / count), b: Math.round(b / count), hex: ("#" + toHex(r) + toHex(g) + toHex(b)).toUpperCase(), count };
}

/** Most frequent exact color in a rectangle (tolerates text/icon pixels). */
export function dominantColor(image, x, y, width, height) {
  const counts = new Map();
  for (let py = Math.max(0, y); py < Math.min(image.height, y + height); py += 1) {
    for (let px = Math.max(0, x); px < Math.min(image.width, x + width); px += 1) {
      const index = (py * image.width + px) * image.channels;
      const key = image.data[index] + "," + image.data[index + 1] + "," + image.data[index + 2];
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  let best = null;
  for (const [key, count] of counts) {
    if (!best || count > best.count) {
      const [r, g, b] = key.split(",").map(Number);
      best = { r, g, b, hex: "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase(), count };
    }
  }
  return best;
}

/** Sample a horizontal band of the top titlebar and return the set of colors. */
export function sampleTitleBar(image, heightPx, xs) {
  const ys = [6, 12, 18, 24, 30].filter((value) => value < heightPx);
  const samples = [];
  for (const y of ys) {
    for (const x of xs) {
      if (x >= image.width) continue;
      samples.push(pixelAt(image, x, y));
    }
  }
  const colors = [...new Set(samples.map((sample) => sample.hex))];
  return { samples, colors, rowCount: ys.length, xCount: xs.length };
}
