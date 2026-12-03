import { mkdir, rm } from 'node:fs/promises';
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

async function main() {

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
  console.log(`Built ${icnsPath} from ${pngPath}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
