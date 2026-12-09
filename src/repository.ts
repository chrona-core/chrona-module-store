import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Release } from './catalog';

const recordPath = 'chrona-material.json';
const safePath = (path: string) => path.split('/').every(part => /^[\w.-]+$/.test(part) &&
  !['.', '..', '.git', 'node_modules'].includes(part.toLowerCase()));

export async function stageRepository(release: Release, stage: string) {
  const git = Bun.which('git');
  if (!git) throw new Error('Git is required to install official apps');
  const directory = await mkdtemp(join(dirname(stage), 'store-git-'));
  const signal = AbortSignal.timeout(20_000);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  async function run(args: string[]) {
    const child = Bun.spawn([git!, '-c', 'credential.helper=', '-c', 'http.followRedirects=false', ...args], {
      cwd: directory, env, signal, stdout: 'pipe', stderr: 'ignore',
    });
    const bytes = await new Response(child.stdout).bytes();
    if (await child.exited !== 0) throw new Error(`Git ${args[0]} failed for ${release.name}`);
    return bytes;
  }
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  try {
    await run(['init', '--bare', '--template=']);
    await run(['fetch', '--no-tags', '--depth=1', release.repository, release.commit]);
    if (decode(await run(['rev-parse', 'FETCH_HEAD^{commit}'])).trim() !== release.commit) {
      throw new Error('Fetched commit differs from the official catalog');
    }
    const entries = decode(await run(['ls-tree', '-rlz', release.commit])).split('\0');
    const blobs = new Map<string, { id: string; size: number; executable: boolean }>();
    for (const entry of entries) {
      const match = /^(100644|100755) blob ([a-f0-9]{40}) +([0-9]+)\t(.*)$/s.exec(entry);
      if (match) blobs.set(match[4]!, { id: match[2]!, size: Number(match[3]), executable: match[1] === '100755' });
    }
    const record = blobs.get(recordPath);
    if (!record || record.size > 128 * 1024) throw new Error('Repository requires a valid chrona-material.json');
    const recordBytes = await run(['cat-file', 'blob', record.id]);
    const material = JSON.parse(decode(recordBytes));
    if (material.schema !== 1 || !Array.isArray(material.source) || !Array.isArray(material.artifacts)) {
      throw new Error('Invalid repository material record');
    }
    const paths: unknown[] = [...material.source, ...material.artifacts.map((artifact: { path?: unknown } | null) => artifact?.path)];
    if (!paths.includes('module.json') || paths.length > 400 || new Set([recordPath, ...paths]).size !== paths.length + 1) {
      throw new Error('Invalid repository material file list');
    }
    const selected = [recordPath, ...paths].map(path => {
      if (typeof path !== 'string' || !safePath(path)) throw new Error('Invalid repository material path');
      return path;
    }).sort((left, right) => left.localeCompare(right));
    const digest = createHash('sha256');
    let bytes = 0;
    for (const path of selected) {
      const blob = blobs.get(path);
      if (!blob) throw new Error(`Missing regular file in repository: ${path}`);
      bytes += blob.size;
      if (bytes > 130 * 1024 * 1024) throw new Error('Repository material exceeds the size limit');
      const dest = join(stage, path);
      await mkdir(dirname(dest), { recursive: true });
      const contents = path === recordPath ? recordBytes : await run(['cat-file', 'blob', blob.id]);
      const executable = process.platform !== 'win32' && blob.executable;
      await writeFile(dest, contents, { mode: executable ? 0o755 : 0o644 });
      digest.update(path).update('\0').update(`${executable ? '755' : '644'}:${contents.byteLength}:`).update(contents).update('\0');
    }
    return digest.digest('hex');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
