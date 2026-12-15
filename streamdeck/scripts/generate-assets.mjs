import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(__dirname, "..", "com.orbtile.streamdeck.sdPlugin");
const imgsPluginDir = path.join(pluginDir, "imgs", "plugin");
const imgsActionsDir = path.join(pluginDir, "imgs", "actions");

// Approved brand images (the gold key mark that replaced the retired orb, 2026-12-03): copied as they are, never drawn here.
const brandDir = path.resolve(__dirname, "..", "brand");

mkdirSync(imgsPluginDir, { recursive: true });
mkdirSync(imgsActionsDir, { recursive: true });

function copyBrandImage(name, destDir) {
  const src = path.join(brandDir, name);
  if (!existsSync(src)) {
    throw new Error(`Missing approved brand image ${src}: it is the only source for ${name}.`);
  }
  copyFileSync(src, path.join(destDir, name));
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, renderPixel) {
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = renderPixel(x, y, width, height);
      const px = rowStart + 1 + x * 4;
      raw[px] = Math.max(0, Math.min(255, Math.round(r)));
      raw[px + 1] = Math.max(0, Math.min(255, Math.round(g)));
      raw[px + 2] = Math.max(0, Math.min(255, Math.round(b)));
      raw[px + 3] = Math.max(0, Math.min(255, Math.round(a)));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw, { level: 9 })),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function blendOver(dst, src) {
  const sa = src[3] / 255;
  const da = dst[3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (src[0] * sa + dst[0] * da * (1 - sa)) / outA,
    (src[1] * sa + dst[1] * da * (1 - sa)) / outA,
    (src[2] * sa + dst[2] * da * (1 - sa)) / outA,
    outA * 255,
  ];
}

function roundedRectSdf(x, y, cx, cy, halfW, halfH, r) {
  const qx = Math.abs(x - cx) - (halfW - r);
  const qy = Math.abs(y - cy) - (halfH - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function renderOrbtileKeyTile(variant) {
  return (x, y, w, h) => {
    const u = (x + 0.5) / w;
    const v = (y + 0.5) / h;

    // Warm obsidian base (#0B0908 -> #16120E)
    const radialBg = Math.hypot(u - 0.5, v - 0.45);
    let color = [
      11 + (1 - clamp01(radialBg * 1.4)) * 12,
      9 + (1 - clamp01(radialBg * 1.4)) * 9,
      8 + (1 - clamp01(radialBg * 1.4)) * 7,
      255,
    ];

    // Subtle brushed brass border bezel
    const bezel = roundedRectSdf(u, v, 0.5, 0.5, 0.44, 0.44, 0.14);
    const borderAlpha = smoothstep(0.015, 0.0, Math.abs(bezel));
    color = blendOver(color, [138, 106, 54, borderAlpha * 165]);

    if (variant === "hub") {
      // 3x3 mini-grid aggregate mark
      const step = 0.125;
      const start = 0.5 - step;
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
          const cx = start + c * step;
          const cy = start + r * step - 0.02;
          const sdf = roundedRectSdf(u, v, cx, cy, 0.042, 0.042, 0.014);
          const cellAlpha = smoothstep(0.012, 0.0, sdf);
          if (cellAlpha > 0) {
            const isHubCell = r === 2 && c === 2;
            const rgb = isHubCell ? [224, 122, 95] : [201, 180, 138];
            color = blendOver(color, [rgb[0], rgb[1], rgb[2], cellAlpha * (isHubCell ? 250 : 205)]);
          }
        }
      }
    } else {
      // Pad switcher: brass bezel rectangle + glowing corner node
      const box = roundedRectSdf(u, v, 0.5, 0.48, 0.24, 0.18, 0.05);
      const boxRing = smoothstep(0.02, 0.0, Math.abs(box));
      color = blendOver(color, [201, 180, 138, boxRing * 235]);
      const dot = Math.hypot(u - 0.62, v - 0.56);
      const dotAlpha = smoothstep(0.075, 0.055, dot);
      color = blendOver(color, [224, 122, 95, dotAlpha * 255]);
    }

    return color;
  };
}

// 1. Plugin Marketplace Icon (256x256 & 512x512): the approved gold key mark from brand/
copyBrandImage("marketplace.png", imgsPluginDir);
copyBrandImage("marketplace@2x.png", imgsPluginDir);

// 2. Category Icon (vector SVG only so streamdeck validate has 0 duplicate-asset warnings): the approved
//    white gold-key glyph from brand/
copyBrandImage("category-icon.svg", imgsPluginDir);

// 3. Action List Monochrome Icons (SVG) + Key Default Previews (PNG 72x72 & 144x144)
const actionGlyphSvgs = {
  hub: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="20" height="20">
  <rect x="3" y="3" width="3.8" height="3.8" rx="1" fill="#FFFFFF"/>
  <rect x="8.1" y="3" width="3.8" height="3.8" rx="1" fill="#FFFFFF"/>
  <rect x="13.2" y="3" width="3.8" height="3.8" rx="1" fill="#FFFFFF"/>
  <rect x="3" y="8.1" width="3.8" height="3.8" rx="1" fill="#FFFFFF"/>
  <rect x="8.1" y="8.1" width="3.8" height="3.8" rx="1" fill="#FFFFFF"/>
  <rect x="13.2" y="8.1" width="3.8" height="3.8" rx="1" fill="#FFFFFF"/>
  <rect x="3" y="13.2" width="3.8" height="3.8" rx="1" fill="#FFFFFF"/>
  <rect x="8.1" y="13.2" width="3.8" height="3.8" rx="1" fill="#FFFFFF"/>
  <circle cx="15.1" cy="15.1" r="1.9" fill="#FFFFFF"/>
</svg>\n`,
  pad: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="20" height="20">
  <rect x="2.5" y="4" width="15" height="12" rx="2.5" fill="none" stroke="#FFFFFF" stroke-width="1.8"/>
  <circle cx="13" cy="11.5" r="2.1" fill="#FFFFFF"/>
</svg>\n`,
};

for (const name of ["session", "hub", "pad"]) {
  if (name === "session") {
    // The Session Slot action glyph and default key are the approved gold key mark from brand/.
    copyBrandImage("session-icon.svg", imgsActionsDir);
    copyBrandImage("session-key.png", imgsActionsDir);
    copyBrandImage("session-key@2x.png", imgsActionsDir);
    continue;
  }
  writeFileSync(path.join(imgsActionsDir, `${name}-icon.svg`), actionGlyphSvgs[name], "utf8");
  writeFileSync(path.join(imgsActionsDir, `${name}-key.png`), encodeRgbaPng(72, 72, renderOrbtileKeyTile(name)));
  writeFileSync(path.join(imgsActionsDir, `${name}-key@2x.png`), encodeRgbaPng(144, 144, renderOrbtileKeyTile(name)));
}

console.log("Generated Stream Deck plugin PNG/SVG assets.");
