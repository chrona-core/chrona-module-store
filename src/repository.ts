import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { commitId, type Comparison, type Release, type Upstream } from './catalog';
import { releaseToken } from './access';

const disabled = process.platform === 'win32' ? 'NUL' : '/dev/null';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMPDIR|TEMP|TMP|LANG)$/i.test(key)));
const storeHead = 'refs/chrona/store/upstream';

function git(directory: string, args: string[], options: { allow?: number; maxBuffer?: number; objects?: string; auth?: { url: string; token: string } } = {}) {
  const auth = options.auth;
  const authorization = auth && `Authorization: Basic ${Buffer.from(`x-access-token:${auth.token}`).toString('base64')}`;
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    execFile('git', ['--no-replace-objects', '--no-optional-locks', '-c', `core.hooksPath=${disabled}`,
      '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'credential.helper=',
      '-c', 'http.followRedirects=false', '-c', 'protocol.ext.allow=never',
      ...(auth ? [`--config-env=http.${auth.url}.extraHeader=CHRONA_STORE_AUTHORIZATION`] : []), ...args], {
      cwd: directory, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: disabled, GIT_TERMINAL_PROMPT: '0',
        GIT_CEILING_DIRECTORIES: dirname(directory), GIT_LITERAL_PATHSPECS: '1',
        ...(options.objects ? { GIT_OBJECT_DIRECTORY: options.objects } : {}),
        ...(authorization ? { CHRONA_STORE_AUTHORIZATION: authorization } : {}) },
      timeout: 30_000, maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
    }, (error, stdout) => {
      if (!error) return resolve({ code: 0, output: stdout });
      if (options.allow !== undefined && error.code === options.allow) return resolve({ code: options.allow, output: stdout });
      const reason = error.code === 'ENOENT' ? 'Git is required for App Store' : `Git ${args[0]} failed`;
      console.error(JSON.stringify({ component: 'store', event: 'git_failed', operation: args[0], code: error.code, signal: error.signal }));
      reject(new Error(reason));
    });
  });
}

function initBare(directory: string, commit: string) {
  return git(directory, ['init', '--bare', '--template=', `--object-format=${commit.length === 64 ? 'sha256' : 'sha1'}`]);
}

export async function fetchInstall(directory: string, release: Release, commit: string) {
  const url = release.repository;
  const token = await releaseToken(release);
  await initBare(directory, commit);
  await git(directory, ['fetch', '--no-tags', '--no-recurse-submodules', url, commit], { auth: token ? { url, token } : undefined });
  const { output } = await git(directory, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
  if (output.trim() !== commit) throw new Error('Fetched commit differs from the official catalog');
}

export async function inspectRemote(directory: string, url: string, token?: string) {
  await initBare(directory, '0'.repeat(40));
  const auth = token ? { url, token } : undefined;
  const { output } = await git(directory, ['ls-remote', '--symref', '--exit-code', url, 'HEAD'], { auth });
  const [, branch] = /^ref: refs\/heads\/([^\t\r\n]+)\tHEAD$/m.exec(output) ?? [];
  const [, commit] = /^([a-f0-9]{40})\tHEAD$/m.exec(output) ?? [];
  if (!branch || !commit) throw new Error('Could not resolve the default Git branch');
  return { branch, commit };
}

export async function moduleAtCommit(directory: string, commit: string) {
  const { output } = await git(directory, ['show', `${commit}:module.json`], { maxBuffer: 256 * 1024 });
  return JSON.parse(output) as { name?: string; description?: string };
}

export async function workspaceRemote(directory: string) {
  for (const remote of ['upstream', 'origin']) {
    const url = (await git(directory, ['remote', 'get-url', remote], { allow: 2 })).output.trim();
    if (!url) continue;
    const ref = (await git(directory, ['for-each-ref', '--format=%(symref)', `refs/remotes/${remote}/HEAD`])).output.trim();
    const prefix = `refs/remotes/${remote}/`;
    return { url, branch: ref.startsWith(prefix) ? ref.slice(prefix.length) : undefined };
  }
}

export async function publishCommit(content: string, workspace: string, url: string, commit: string, token: string, branch = 'main') {
  const stage = await mkdtemp(join(content, 'store-publish-'));
  try {
    await initBare(stage, commit);
    await git(stage, ['fetch', '--no-tags', '--no-recurse-submodules', workspace, commit]);
    await git(stage, ['check-ref-format', `refs/heads/${branch}`]);
    await git(stage, ['push', '--no-verify', url, `${commit}:refs/heads/${branch}`], { auth: { url, token } });
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export async function bindOrigin(repository: string, url: string, branch: string) {
  const current = await git(repository, ['remote', 'get-url', 'origin'], { allow: 2 });
  if (current.code === 2) await git(repository, ['remote', 'add', '-t', branch, 'origin', url]);
}

export async function commitFiles(repository: string, commit: string) {
  const { output } = await git(repository, ['ls-tree', '--name-only', '-rz', commit], { maxBuffer: 512 * 1024 });
  return output.split('\0').filter(Boolean);
}

export async function findOfficialMaterial(directory: string, release: Release, exported: string) {
  const algorithm = release.commit.length === 64 ? 'sha256' : 'sha1';
  const url = release.repository;
  const token = await releaseToken(release);
  await initBare(directory, release.commit);
  await git(directory, ['fetch', '--no-tags', '--no-recurse-submodules', url, 'refs/heads/main'], { auth: token ? { url, token } : undefined });
  const descriptor = await Bun.file(join(exported, 'chrona-material.json')).json() as { source: string[]; artifacts: { path: string }[] };
  const paths = ['chrona-material.json', ...descriptor.source, ...descriptor.artifacts.map(artifact => artifact.path)];
  const installed = new Map(await Promise.all(paths.map(async path => {
    const entry = join(exported, path);
    const [bytes, metadata] = await Promise.all([readFile(entry), lstat(entry)]);
    const oid = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    return [path, `${metadata.mode & 0o111 ? '100755' : '100644'} blob ${oid}`] as const;
  })));
  const { output } = await git(directory, ['rev-list', '--max-count=32', 'FETCH_HEAD']);
  for (const commit of output.trim().split('\n')) {
    const tree = await git(directory, ['ls-tree', '-rz', commit, '--', ...paths]);
    const entries = tree.output.split('\0').filter(Boolean);
    if (entries.length === installed.size && entries.every(entry => {
      const tab = entry.indexOf('\t');
      return installed.get(entry.slice(tab + 1)) === entry.slice(0, tab);
    })) return commit;
  }
}

export async function fetchUpstream(content: string, repository: string, sourceCommit: string, { url, branch }: Upstream, release: Release, discoveredHead?: string) {
  const token = await releaseToken(release, url);
  const directory = await mkdtemp(join(content, 'store-refs-'));
  try {
    // Network Git uses a clean config while negotiating against the app's existing objects.
    await initBare(directory, sourceCommit);
    const ref = `refs/heads/${branch}`;
    await git(directory, ['check-ref-format', ref]);
    const auth = token ? { url, token } : undefined;
    const head = discoveredHead ?? (await git(directory, ['ls-remote', '--refs', '--exit-code', url, ref], { auth })).output
      .split('\n').find(line => line.endsWith(`\t${ref}`))?.split('\t')[0];
    if (!head || !commitId.test(head)) throw new Error('Could not resolve the upstream Git branch');
    if (head === sourceCommit) return head;
    const { output: previous } = await git(repository, ['for-each-ref', '--format=%(objectname)', storeHead]);
    if (head === previous.trim()) return head;
    const { output: objectPath } = await git(repository, ['rev-parse', '--git-path', 'objects']);
    const options = { objects: resolve(repository, objectPath.trimEnd()) };
    await git(directory, ['update-ref', 'refs/heads/installed', sourceCommit], options);
    if (previous.trim()) await git(directory, ['update-ref', storeHead, previous.trim()], options);
    await git(directory, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', url, `+${ref}:${storeHead}`],
      { ...options, auth });
    const commit = (await git(directory, ['rev-parse', '--verify', `${storeHead}^{commit}`], options)).output.trim();
    await git(repository, ['update-ref', storeHead, commit]);
    return commit;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function ensureUpstream(repository: string, { url, branch }: Upstream, configure = true) {
  const expectedFetch = `+refs/heads/${branch}:refs/remotes/upstream/${branch}`;
  const urls = await git(repository, ['remote', 'get-url', '--all', 'upstream'], { allow: 2 });
  const fetches = await git(repository, ['config', '--get-all', 'remote.upstream.fetch'], { allow: 1 });
  if (configure && urls.code === 2 && fetches.code === 1 && !(await git(repository, ['remote'])).output.split('\n').includes('upstream')) {
    await git(repository, ['remote', 'add', '-t', branch, 'upstream', url]);
    return true;
  }
  return urls.output.trim() === url && fetches.output.trim() === expectedFetch;
}

export async function isAncestor(repository: string, before: string, after: string) {
  return (await git(repository, ['merge-base', '--is-ancestor', before, after], { allow: 1 })).code === 0;
}

export async function workspaceState(repository: string) {
  const { output } = await git(repository, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const status = await git(repository, ['status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none']);
  return { head: output.trim(), dirty: status.output.length > 0 };
}

export async function readCommitNotes(repository: string, before: string, after: string) {
  const limit = 20;
  const { output } = await git(repository, ['log', '--no-show-signature', '--no-notes', '--encoding=UTF-8',
    '--format=%H%x00%B', '-z', `--max-count=${limit + 1}`, `${before}..${after}`, '--']);
  const fields = output ? output.slice(0, -1).split('\0') : [];
  const commits = [];
  for (let index = 0; index < Math.min(fields.length, limit * 2); index += 2) {
    const commit = fields[index]!;
    const message = fields[index + 1]!.trim();
    commits.push({ commit, message: message.length > 2000 ? `${message.slice(0, 2000)}…` : message });
  }
  return { from: before, commits, truncated: fields.length > limit * 2 };
}

export async function compareCommits(repository: string, before: string, after: string) {
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  const { output } = await git(repository, [...args, '--name-status', '-z', before, after, '--']);
  const entries = output ? output.slice(0, -1).split('\0') : [];
  const files: Comparison[] = [];
  let previews = 0;
  let previewBytes = 0;
  for (let index = 0; index < entries.length; index += 2) {
    const code = entries[index];
    const file: Comparison = { path: entries[index + 1]!, status: code === 'A' ? 'added' : code === 'D' ? 'removed' : 'changed' };
    if (file.status === 'changed' && previews < 8 && previewBytes < 32 * 1024) {
      previews++;
      try {
        const patch = (await git(repository, [...args, before, after, '--', file.path], { maxBuffer: 32 * 1024 })).output;
        const bytes = Buffer.byteLength(patch);
        if (patch.includes('\n@@') && previewBytes + bytes <= 32 * 1024) {
          file.patch = patch;
          previewBytes += bytes;
        }
      } catch (error) {
        console.error(JSON.stringify({ component: 'store', event: 'preview_failed', error: String(error) }));
      }
    }
    files.push(file);
  }
  return files;
}
