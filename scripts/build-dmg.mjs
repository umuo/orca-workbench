import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, cp, symlink, copyFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(repoRoot, 'package.json'), 'utf8'));

const appPath = path.join(repoRoot, 'dist', 'mac-arm64', 'Super Agent.app');
const outDmg = path.join(repoRoot, 'dist', `Super Agent-${pkg.version}-arm64.dmg`);

async function main() {
  if (!existsSync(appPath)) {
    throw new Error(`Built app bundle not found: ${appPath}`);
  }
  const stageDir = await mkdtemp(path.join(tmpdir(), 'sa-dmg-stage-'));
  const localDmg = path.join(tmpdir(), `super-agent-${pkg.version}-arm64-${Date.now()}.dmg`);
  try {
    await cp(appPath, path.join(stageDir, 'Super Agent.app'), { recursive: true, verbatimSymlinks: true });
    await symlink('/Applications', path.join(stageDir, 'Applications'));
    await execFileAsync('hdiutil', [
      'create',
      '-volname', 'Super Agent',
      '-srcfolder', stageDir,
      '-ov',
      '-format', 'UDZO',
      localDmg,
    ], { maxBuffer: 20 * 1024 * 1024 });
    await copyFile(localDmg, outDmg);
    const info = await stat(outDmg);
    console.log(`Built macOS DMG: ${outDmg} (${(info.size / (1024 * 1024)).toFixed(1)} MB)`);
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    await rm(localDmg, { force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
