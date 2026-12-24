import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chrona, ModelError } from 'chrona';
import { githubUrl, privateGitToken } from './access';
import { commitId, type Release, type Upstream, type Workspace } from './catalog';
import { bindOrigin, commitFiles, fetchInstall, fetchUpstream, inspectRemote, isAncestor, publishCommit, workspaceRemote, workspaceState } from './repository';
import { db, contentPath, workspace as storeWorkspace } from './submissions';
import type { App } from './updates';

const slug = /^[a-z][a-z0-9-]{1,40}$/;
const repoName = /^[a-z\d][a-z\d_.-]{0,99}$/i;
export const githubAccess = 'store_github';

db.exec(`CREATE TABLE IF NOT EXISTS custom_git_sources (
  name TEXT PRIMARY KEY, release TEXT NOT NULL
); CREATE TABLE IF NOT EXISTS published_git_sources (
  module_id TEXT PRIMARY KEY, url TEXT, head TEXT NOT NULL, repository_name TEXT NOT NULL, private INTEGER NOT NULL, pushed INTEGER NOT NULL DEFAULT 0
);`);

export function customReleases(): Release[] {
  return db.query<{ release: string }, []>('SELECT release FROM custom_git_sources ORDER BY name').all().map(row => JSON.parse(row.release));
}

export function saveCustomRelease(release: Release) {
  db.query('INSERT OR REPLACE INTO custom_git_sources VALUES (?, ?)').run(release.name, JSON.stringify(release));
}

export function customRelease(app: App, remote?: { url: string; branch?: string }): Release {
  const address = remote && (githubUrl(remote.url)?.url ?? safeRemote(remote.url));
  return { name: app.name, title: app.name, description: app.description ?? '', category: 'Installed apps', categoryZh: '已安装应用',
    commit: '', repository: address ?? '', branch: remote?.branch, custom: true, requires: [] };
}

function safeRemote(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href;
    return undefined;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    console.error(JSON.stringify({ component: 'store', event: 'unsupported_workspace_remote' }));
    return undefined;
  }
}

async function api(path: string, token?: string, body?: object) {
  const response = await fetch(`https://api.github.com${path}`, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'Chrona App Store',
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return response;
}

const visibility = new Map<string, { until: number; kind: 'github-private' | 'github-public' | 'github-auth' }>();
export async function githubVisibility(url: string) {
  const repo = githubUrl(url);
  if (!repo) return 'remote' as const;
  const saved = visibility.get(repo.url);
  if (saved && saved.until > Date.now()) return saved.kind;
  const token = await privateGitToken(githubAccess);
  const response = await api(`/repos/${repo.owner}/${repo.name}`, token);
  if (![200, 401, 403, 404].includes(response.status)) throw new ModelError('unavailable', `GitHub repository lookup returned HTTP ${response.status}`);
  const kind = response.ok ? (await response.json()).private ? 'github-private' : 'github-public' : 'github-auth';
  visibility.set(repo.url, { kind, until: Date.now() + 60_000 });
  return kind;
}

export async function previewGitHub(input: string, expected?: string): Promise<Release> {
  const repo = githubUrl(input.trim());
  if (!repo || (expected !== undefined && !commitId.test(expected))) throw new ModelError('invalid', 'Enter an HTTPS GitHub repository URL');
  const stage = await mkdtemp(join(storeWorkspace, 'store-preview-'));
  try {
    const token = await privateGitToken(githubAccess);
    const { branch, commit } = await inspectRemote(stage, repo.url, token).catch(error => {
      if (!token) throw new ModelError('unavailable', 'Could not read this GitHub repository. For a private repository, configure a GitHub access token in Store settings.');
      throw error;
    });
    if (expected && expected !== commit) throw new ModelError('conflict', 'GitHub HEAD changed. Preview the repository again.');
    const release: Release = { name: '', title: '', description: '', category: 'GitHub', categoryZh: 'GitHub', commit, branch, repository: repo.url, custom: true, requires: [] };
    if (!token) release.visibility = 'github-public';
    else if (expected) {
      const kind = await githubVisibility(repo.url).catch(error => {
        console.error(JSON.stringify({ component: 'store', event: 'visibility_unavailable', error: String(error) }));
      });
      if (kind === 'github-private' || kind === 'github-public') release.visibility = kind;
    }
    const source = join(stage, 'source');
    await mkdir(source);
    await fetchInstall(source, release, commit);
    const { candidate: manifest } = await chrona.call('modules.compatibility', { git: { dir: contentPath(source), commit } });
    if (typeof manifest?.name !== 'string' || !slug.test(manifest.name)) throw new ModelError('invalid', 'The selected GitHub commit has no valid Chrona module name');
    return { ...release, name: manifest.name, title: manifest.name, description: typeof manifest.description === 'string' ? manifest.description.slice(0, 300) : '' };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export function publishedRemote(moduleId: string) {
  const remote = db.query<{ url: string }, [string]>('SELECT url FROM published_git_sources WHERE module_id=? AND pushed=1').get(moduleId);
  return remote ? { url: remote.url, branch: 'main' } : undefined;
}

export async function previewPublication(repository: string, commit: string) {
  const worktree = await workspaceState(repository);
  if (worktree.dirty || worktree.head !== commit) throw new ModelError('conflict', 'Publish requires a clean workspace at the approved commit');
  const files = await commitFiles(repository, commit);
  return { commit, files };
}

export async function previewPush(release: Release, workspace: Workspace) {
  const remote = githubUrl(workspace.upstream.url);
  if (!remote || remote.url !== release.repository) throw new ModelError('conflict', 'Push requires a configured GitHub repository');
  const preview = await previewPublication(workspace.repository, workspace.sourceCommit);
  const before = await fetchUpstream(storeWorkspace, workspace.repository, workspace.sourceCommit, workspace.upstream, release);
  if (before === preview.commit || !await isAncestor(workspace.repository, before, preview.commit)) {
    throw new ModelError('conflict', 'The approved commit must be ahead of the GitHub branch');
  }
  return { ...preview, upstream: workspace.upstream, before };
}

export async function push(release: Release, workspace: Workspace, upstream: Upstream, before: string) {
  const token = await privateGitToken(githubAccess);
  if (!token) throw new ModelError('unavailable', 'Configure GitHub access in Store settings before publishing');
  const preview = await previewPush(release, workspace);
  if (preview.before !== before || preview.upstream.url !== upstream.url || preview.upstream.branch !== upstream.branch) {
    throw new ModelError('conflict', 'The GitHub branch changed. Preview the push again.');
  }
  await publishCommit(storeWorkspace, workspace.repository, upstream.url, preview.commit, token, upstream.branch);
  return { url: upstream.url };
}

export async function publish(app: App, repository: string, commit: string, name: string, isPrivate: boolean) {
  if (!repoName.test(name) || name === '.' || name === '..') throw new ModelError('invalid', 'Enter a valid GitHub repository name');
  await previewPublication(repository, commit);
  const token = await privateGitToken(githubAccess);
  if (!token) throw new ModelError('unavailable', 'Configure GitHub access in Store settings before publishing');
  const existing = db.query<{ url: string | null; head: string; name: string; private: number }, [string]>(
    'SELECT url, head, repository_name AS name, private FROM published_git_sources WHERE module_id=?',
  ).get(app.id);
  if (existing) {
    if (existing.name !== name || existing.private !== Number(isPrivate) || existing.head !== app.activeHash) {
      throw new ModelError('conflict', 'Retry with the original repository name, visibility and approved version');
    }
    if (!existing.url) throw new ModelError('conflict', 'Repository creation outcome is unknown. Check GitHub before retrying.');
    await publishCommit(storeWorkspace, repository, existing.url, commit, token);
    db.query('UPDATE published_git_sources SET pushed=1 WHERE module_id=?').run(app.id);
    await bindOrigin(repository, existing.url, 'main');
    return { url: existing.url };
  }
  if (await workspaceRemote(repository)) throw new ModelError('conflict', 'This workspace already has a Git remote');
  db.query('INSERT INTO published_git_sources (module_id, url, head, repository_name, private) VALUES (?, NULL, ?, ?, ?)').run(app.id, app.activeHash, name, Number(isPrivate));
  const response = await api('/user/repos', token, { name, private: isPrivate });
  if (!response.ok) {
    if (response.status < 500 && response.status !== 408) db.query('DELETE FROM published_git_sources WHERE module_id=?').run(app.id);
    throw new ModelError('conflict', `GitHub repository creation returned HTTP ${response.status}`);
  }
  const created = githubUrl((await response.json()).html_url ?? '');
  if (!created || created.name.toLowerCase() !== name.toLowerCase()) throw new ModelError('conflict', 'GitHub returned an unexpected repository');
  db.query('UPDATE published_git_sources SET url=? WHERE module_id=?').run(created.url, app.id);
  await publishCommit(storeWorkspace, repository, created.url, commit, token);
  db.query('UPDATE published_git_sources SET pushed=1 WHERE module_id=?').run(app.id);
  await bindOrigin(repository, created.url, 'main');
  return { url: created.url };
}
