import { deflateSync } from 'node:zlib';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const resourcesDir = path.join(repoRoot, 'resources');
const pngPath = path.join(resourcesDir, 'icon.png');
const iconsetDir = path.join(resourcesDir, 'icon.iconset');
const icnsPath = path.join(resourcesDir, 'icon.icns');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createIconPng(size = 1024) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const half = size / 2;
  const pad = size * 0.085;
  const halfBox = half - pad;
  const corner = size * 0.19;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter none
    const dy = Math.abs(y - half);
    for (let x = 0; x < size; x++) {
      const dx = Math.abs(x - half);
      // Rounded-square SDF for macOS squircle silhouette
      const qx = Math.max(dx - (halfBox - corner), 0);
      const qy = Math.max(dy - (halfBox - corner), 0);
      const sdf = Math.hypot(qx, qy) - corner;
      const alphaBg = Math.max(0, Math.min(1, 0.5 - sdf * 0.9));

      const px = rowStart + 1 + x * 4;
      if (alphaBg <= 0) {
        raw[px] = raw[px + 1] = raw[px + 2] = raw[px + 3] = 0;
        continue;
      }

      // Deep graphite/obsidian radial + vertical gradient
      const nx = (x - half) / halfBox;
      const ny = (y - half) / halfBox;
      const t = (ny + 1) * 0.5;
      const glow = Math.max(0, 1 - Math.hypot(nx, ny + 0.25) * 0.85);
      let r = 18 + (1 - t) * 20 + glow * 26;
      let g = 21 + (1 - t) * 24 + glow * 34;
      let b = 30 + (1 - t) * 32 + glow * 58;

      // Subtle inner rim highlight
      const rim = Math.max(0, 1 - Math.abs(sdf + 3) / 3.2) * 0.35;
      r += rim * 120;
      g += rim * 140;
      b += rim * 180;

      // Super Agent central diamond emblem + outer orbital ring
      const dDiamond = (dx + dy) / (size * 0.245);
      const dInner = (dx + dy) / (size * 0.105);
      const inOuterDiamond = dDiamond <= 1.0;
      const edgeDiamond = Math.max(0, Math.min(1, (1.0 - dDiamond) * 28));
      const cutInner = Math.max(0, Math.min(1, (dInner - 1.0) * 24));

      // Subtle concentric accent halo
      const distCenter = Math.hypot(x - half, y - half);
      const ringDist = Math.abs(distCenter - size * 0.315);
      const ringAlpha = Math.max(0, 1 - ringDist / (size * 0.008)) * 0.28;

      // Four cardinal accent nodes (representing parallel sub-agents)
      let nodeAlpha = 0;
      const nodeOffset = size * 0.315;
      const nodeRadius = size * 0.024;
      for (const [cx, cy] of [
        [half, half - nodeOffset],
        [half, half + nodeOffset],
        [half - nodeOffset, half],
        [half + nodeOffset, half],
      ]) {
        const nd = Math.hypot(x - cx, y - cy);
        nodeAlpha = Math.max(nodeAlpha, Math.max(0, Math.min(1, (nodeRadius - nd) * 0.9)));
      }

      // Blend ring
      r = r * (1 - ringAlpha) + 120 * ringAlpha;
      g = g * (1 - ringAlpha) + 180 * ringAlpha;
      b = b * (1 - ringAlpha) + 255 * ringAlpha;

      // Blend cardinal agent nodes (crisp blue/cyan accent)
      if (nodeAlpha > 0) {
        r = r * (1 - nodeAlpha) + 96 * nodeAlpha;
        g = g * (1 - nodeAlpha) + 165 * nodeAlpha;
        b = b * (1 - nodeAlpha) + 250 * nodeAlpha;
      }

      // Blend main diamond emblem (luminous crisp white/silver)
      const emblemAlpha = inOuterDiamond ? edgeDiamond * (0.22 + 0.78 * cutInner) : 0;
      if (emblemAlpha > 0) {
        const er = 244 - ny * 18;
        const eg = 248 - ny * 12;
        const eb = 255;
        r = r * (1 - emblemAlpha) + er * emblemAlpha;
        g = g * (1 - emblemAlpha) + eg * emblemAlpha;
        b = b * (1 - emblemAlpha) + eb * emblemAlpha;
      }

      raw[px] = Math.max(0, Math.min(255, Math.round(r)));
      raw[px + 1] = Math.max(0, Math.min(255, Math.round(g)));
      raw[px + 2] = Math.max(0, Math.min(255, Math.round(b)));
      raw[px + 3] = Math.max(0, Math.min(255, Math.round(alphaBg * 255)));
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  await mkdir(resourcesDir, { recursive: true });
  const pngBuf = createIconPng(1024);
  await writeFile(pngPath, pngBuf);

  if (process.platform === 'darwin') {
    await rm(iconsetDir, { recursive: true, force: true });
    await mkdir(iconsetDir, { recursive: true });
    const sizes = [16, 32, 128, 256, 512];
    for (const s of sizes) {
      await execFileAsync('sips', ['-z', String(s), String(s), pngPath, '--out', path.join(iconsetDir, `icon_${s}x${s}.png`)]);
      const s2 = s * 2;
      await execFileAsync('sips', ['-z', String(s2), String(s2), pngPath, '--out', path.join(iconsetDir, `icon_${s}x${s}@2x.png`)]);
    }
    await execFileAsync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath]);
    await rm(iconsetDir, { recursive: true, force: true });
  }
  console.log(`Generated ${pngPath} and ${icnsPath}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
