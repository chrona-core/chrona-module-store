import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { chrona, ModelError } from 'chrona';
import { compareCommits, ensureUpstream, fetchInstall, fetchUpstream, findOfficialMaterial, isAncestor, moduleAtCommit, readCommitNotes, workspaceState } from './repository';
import { admit, confirmActivatedMigration, db, migrationsFromWorkspaceHead, observe, requests, type Receipt, type Target } from './submissions';
import { commitId, type HistoryMigration, type Offer, type Release, type Workspace } from './catalog';
import { githubUrl, privateGitToken } from './access';

export type App = { name: string; id: string; activeHash: string | null; status: string; description?: string };
export type ActiveApp = App & { activeHash: string };
type Check = Pick<Offer, 'latestCommit' | 'officialUrl' | 'updateError' | 'workspace' | 'source' | 'candidateContracts'> & {
  update: NonNullable<Offer['update']>;
  historyMigration?: HistoryMigration;
};

// Keep the old Store's exact material evidence available for legacy Git onboarding.
db.exec(`CREATE TABLE IF NOT EXISTS official_material (repository TEXT NOT NULL, commit_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(repository, commit_id));
CREATE TABLE IF NOT EXISTS baselines (module_id TEXT NOT NULL, repository TEXT NOT NULL, commit_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(module_id, repository, hash));
CREATE TABLE IF NOT EXISTS legacy_git_sources (module_id TEXT NOT NULL, url TEXT NOT NULL, hash TEXT NOT NULL,
  verified INTEGER NOT NULL, PRIMARY KEY(module_id, url, hash));
CREATE TABLE IF NOT EXISTS git_checks (module_id TEXT PRIMARY KEY, hash TEXT NOT NULL, result TEXT NOT NULL);`);
const knownLegacy = db.query<{ commit: string }, [string, string, string]>('SELECT commit_id AS "commit" FROM baselines WHERE module_id=? AND repository=? AND hash=?');
const matchingMaterials = db.query<{ commit: string }, [string, string]>('SELECT commit_id AS "commit" FROM official_material WHERE repository=? AND hash=? LIMIT 2');
const legacyOrigin = db.query('SELECT 1 FROM legacy_git_sources WHERE module_id=? AND url=? AND verified=1 LIMIT 1');
const seededLegacy = db.query<{ verified: number }, [string, string, string]>('SELECT verified FROM legacy_git_sources WHERE module_id=? AND url=? AND hash=?');
const saveLegacy = db.query('INSERT OR REPLACE INTO legacy_git_sources VALUES (?, ?, ?, ?)');
const savedCheck = db.query<{ hash: string; result: string }, [string]>('SELECT hash, result FROM git_checks WHERE module_id=?');

function exactTarget(app: ActiveApp): Target {
  return { name: app.name, moduleId: app.id, expectedActiveHash: app.activeHash };
}

async function discoverInstalledCommit(release: Release, app: ActiveApp, admissionId: string, root: string, gitDir: string) {
  const path = `${basename(root)}/installed`;
  await chrona.call('modules.source', { moduleId: app.id, hash: app.activeHash, admissionId, to: path });
  return findOfficialMaterial(gitDir, release, join(chrona.paths.content, path));
}

async function readWorkspace(release: Release, app: ActiveApp) {
  const admissionId = await admit(exactTarget(app), `store:source:${crypto.randomUUID()}`);
  const selector = { format: 'git' as const, moduleId: app.id, hash: app.activeHash, admissionId };
  const matches = matchingMaterials.all(release.repository, app.activeHash);
  const seedCommit = knownLegacy.get(app.id, release.repository, app.activeHash)?.commit ?? (matches.length === 1 ? matches[0]?.commit : undefined);
  const checked = seededLegacy.get(app.id, release.repository, app.activeHash);
  const knownCommit = !checked && seedCommit && commitId.test(seedCommit) ? seedCommit : undefined;
  const submitted = requests(release).some(row => row.receiptJson && (JSON.parse(row.receiptJson) as Receipt).member.hash === app.activeHash);
  // A migration source must be retained locally. The official remote may no longer serve that commit.
  const rewrittenSeed = release.historyMigration && knownCommit === release.historyMigration.from;
  if (!release.custom && !rewrittenSeed && !checked?.verified && !submitted && (!release.private || await privateGitToken())) {
    const root = await mkdtemp(join(chrona.paths.content, 'store-seed-'));
    const gitDir = join(root, 'source');
    try {
      await mkdir(gitDir);
      if (knownCommit) await fetchInstall(gitDir, release, knownCommit);
      const match = knownCommit ?? await discoverInstalledCommit(release, app, admissionId, root, gitDir);
      if (match) {
        const source = await chrona.call('modules.source', { ...selector, seed: { dir: `${basename(root)}/source`, commit: match } });
        if ('sourceCommit' in source && source.moduleId === app.id && source.hash === app.activeHash && source.sourceCommit === match) {
          saveLegacy.run(app.id, release.repository, app.activeHash, 1);
          return source;
        }
        saveLegacy.run(app.id, release.repository, app.activeHash, 0);
      }
    } catch (error) {
      // A rejected seed can fall back to retained local source. Keep a network failure visible.
      if (!(error instanceof ModelError) || !['conflict', 'invalid'].includes(error.code)) throw error;
      if (knownCommit) saveLegacy.run(app.id, release.repository, app.activeHash, 0);
      console.error(JSON.stringify({ component: 'store', event: 'legacy_seed_rejected', app: app.name, error: error.message }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const source = await chrona.call('modules.source', selector);
  if (!('repository' in source) || source.moduleId !== app.id || source.hash !== app.activeHash) {
    throw new ModelError('conflict', 'Chrona did not return the exact Git workspace');
  }
  return source;
}

export async function openWorkspace(release: Release, app: ActiveApp, configure = true): Promise<Workspace> {
  const source = await readWorkspace(release, app);
  const { repository, sourceCommit } = source;
  const catalogUpstream = { url: release.repository, branch: release.branch ?? 'main' };
  let workspace: Workspace = { repository, sourceCommit, upstream: catalogUpstream };
  if (source.upstream) workspace = { ...workspace, upstream: source.upstream, origin: 'host' };
  else if (legacyOrigin.get(app.id, release.repository)) workspace.origin = 'store';
  else {
    for (const request of requests(release)) {
      if (request.moduleId && request.moduleId !== app.id) continue;
      const { receipt } = await observe(request);
      if (receipt?.member.moduleId !== app.id || receipt.state === 'rejected') continue;
      // A new Store version cannot read the old version's routed receipt. Its saved exact
      // receipt and Chrona's approved source for the same active hash prove activation.
      const selected = receipt.member.hash === app.activeHash && receipt.member.sourceCommit === sourceCommit;
      if (receipt.state === 'approved' || selected) {
        workspace = { ...workspace, origin: 'store', upstream: { url: request.url, branch: request.branch } };
        break;
      }
    }
  }
  if (release.custom && !workspace.origin && release.repository) {
    workspace = { ...workspace, origin: 'configured' };
  }
  if (workspace.origin && configure && !release.custom) workspace.upstreamConfigured = await ensureUpstream(repository, workspace.upstream);
  return workspace;
}

function verifiedMigrationUpstream(release: Release, workspace: Workspace) {
  return !release.custom && (workspace.origin === 'host' || workspace.origin === 'store') &&
    workspace.upstream.url === release.repository && workspace.upstream.branch === (release.branch ?? 'main') &&
    workspace.upstreamConfigured === true;
}

async function hasMigratedHead(release: Release, app: ActiveApp, workspace: Workspace, head: string) {
  if (!verifiedMigrationUpstream(release, workspace)) return false;
  const { repository, sourceCommit, upstream } = workspace;
  for (const request of migrationsFromWorkspaceHead(release.name, app.id, upstream.url, upstream.branch, head)) {
    const receipt = JSON.parse(request.receiptJson!) as Receipt;
    if (receipt.state === 'rejected') continue;
    // An exact active hash proves activation even when Store missed the final receipt.
    if (receipt.member.hash === app.activeHash && request.commitId === sourceCommit) {
      if (!request.activated) confirmActivatedMigration(request.key);
      return true;
    }
    if ((request.activated || receipt.state === 'approved') && await isAncestor(repository, request.commitId, sourceCommit)) return true;
  }
  return false;
}

async function inspect(release: Release, app: ActiveApp, workspace: Workspace, latestCommit: string): Promise<Check> {
  const { repository, sourceCommit, upstream, origin } = workspace;
  const result = { workspace, latestCommit, officialUrl: upstream.url };
  if (!origin) {
    const prior = db.query('SELECT 1 FROM baselines WHERE module_id=? AND repository=? LIMIT 1').get(app.id, release.repository);
    return { ...result, update: prior ? 'modified' : 'unknown' };
  }
  const activeCanFollow = await isAncestor(repository, sourceCommit, latestCommit);
  const { head, dirty } = await workspaceState(repository);
  const migration = release.historyMigration;
  if (!activeCanFollow && !dirty && migration && sourceCommit === migration.from && head === migration.from &&
    verifiedMigrationUpstream(release, workspace) && await isAncestor(repository, release.commit, latestCommit) &&
    await isAncestor(repository, migration.to, release.commit)) {
    return { ...result, latestCommit: release.commit, update: release.unavailable ? 'unavailable' : 'available', historyMigration: migration };
  }
  if (!activeCanFollow || dirty || !await isAncestor(repository, head, latestCommit) && !await hasMigratedHead(release, app, workspace, head)) {
    const noIncoming = sourceCommit === latestCommit || await isAncestor(repository, latestCommit, sourceCommit);
    const approvedAhead = release.custom && !dirty && head === sourceCommit && sourceCommit !== latestCommit && noIncoming;
    return { ...result, update: approvedAhead ? 'ahead' : noIncoming ? 'local' : 'modified' };
  }
  if (sourceCommit === latestCommit) return { ...result, update: 'current' };
  if (release.unavailable && release.commit === latestCommit) return { ...result, update: 'unavailable' };
  return { ...result, update: 'available' };
}

function saveCheck(app: ActiveApp, result: Check) {
  db.query('INSERT OR REPLACE INTO git_checks VALUES (?, ?, ?)').run(app.id, app.activeHash, JSON.stringify(result));
  return result;
}

export function failedCheck(app: ActiveApp, error: unknown, workspace?: Workspace, source?: Offer['source']) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ component: 'store', event: 'update_check_failed', app: app.name, error: message }));
  return saveCheck(app, { update: 'check_failed', workspace, source, updateError: message.slice(0, 500) });
}

export async function checkUpdate(release: Release, app: ActiveApp, source?: Offer['source'],
  resolved?: { workspace?: Workspace; discoveredHead?: string }): Promise<Check> {
  let result: Check;
  let workspace = resolved?.workspace;
  try {
    workspace ??= await openWorkspace(release, app);
    if (release.custom && !source) {
      const url = workspace.upstream.url;
      source = !url ? 'local' : githubUrl(url) ? 'github' : 'remote';
      if (source === 'github') {
        const saved = savedCheck.get(app.id);
        const previous: Check | undefined = saved && JSON.parse(saved.result);
        if (previous?.workspace?.upstream.url === url && (previous.source === 'github-public' || previous.source === 'github-private')) source = previous.source;
        else if (url === release.repository && release.visibility) source = release.visibility;
      }
    }
    if (!workspace.upstream.url) result = { update: 'unchecked', workspace };
    else {
      const latestCommit = await fetchUpstream(chrona.paths.content, workspace.repository, workspace.sourceCommit, workspace.upstream, release, resolved?.discoveredHead);
      result = await inspect(release, app, workspace, latestCommit);
      if (result.update === 'available') await checkCompatibility(result, app, workspace);
    }
  } catch (error) {
    return failedCheck(app, error, workspace, checkSource(release, workspace, source));
  }
  return saveCheck(app, { ...result, source: checkSource(release, result.workspace, source) });
}

function checkSource(release: Release, workspace?: Workspace, source?: Offer['source']) {
  return !release.custom && workspace?.origin && workspace.upstream.url === release.repository ? 'official' : source;
}

async function checkCompatibility(result: Check, app: ActiveApp, workspace: Workspace) {
  const manifest = await moduleAtCommit(workspace.repository, result.latestCommit!);
  if (manifest.name !== app.name) throw new Error('Candidate manifest name differs from installed application');
  const { blockers, warnings, dependencyConflict } = await chrona.call('modules.compatibility', { manifest });
  if (!blockers.length || dependencyConflict) {
    const { provides, requires } = manifest as NonNullable<Offer['candidateContracts']>;
    result.candidateContracts = { name: app.name, provides, requires };
  }
  if (blockers.length) result.update = 'unavailable';
  if (blockers.length || warnings.length) result.updateError = [...blockers, ...warnings].join(' ').slice(0, 500);
}

export async function cachedUpdate(release: Release, app: ActiveApp): Promise<Check> {
  const saved = savedCheck.get(app.id);
  if (!saved) return { update: 'unchecked' };
  const previous = JSON.parse(saved.result) as Check;
  if (saved.hash === app.activeHash) {
    // Providers and the kernel can change without changing this app or the cached Git tip.
    if (previous.workspace && previous.latestCommit && (previous.update === 'available' || previous.update === 'unavailable' && previous.updateError)) {
      const result: Check = { ...previous, update: 'available', candidateContracts: undefined, updateError: undefined };
      await checkCompatibility(result, app, previous.workspace);
      return result;
    }
    return previous;
  }
  // Activation may happen while Store is restarted. Recover the new active commit against
  // the same previously fetched ref, without network access during a catalog read.
  const submitted = requests(release).some(row => row.moduleId === app.id && row.commitId === previous.latestCommit && row.receiptJson &&
    (JSON.parse(row.receiptJson) as Receipt).member.hash === app.activeHash);
  if (!submitted || !previous.latestCommit || !previous.workspace) return { update: 'unchecked' };
  try {
    const workspace = await openWorkspace(release, app, false);
    if (workspace.upstream.url !== previous.officialUrl || workspace.upstream.branch !== previous.workspace.upstream.branch) return { update: 'unchecked' };
    return { ...await inspect(release, app, { ...workspace, upstreamConfigured: previous.workspace.upstreamConfigured }, previous.latestCommit), source: previous.source };
  } catch (error) {
    console.error(JSON.stringify({ component: 'store', event: 'cached_check_failed', app: app.name, error: String(error) }));
    return { update: 'unchecked' };
  }
}

export async function exportActive(app: ActiveApp, to: string) {
  const admissionId = await admit(exactTarget(app), `store:export:${crypto.randomUUID()}`);
  return chrona.call('modules.source', { moduleId: app.id, hash: app.activeHash, to, admissionId });
}

export async function updateNotes(release: Release, app: ActiveApp, commit: string) {
  const { latestCommit, workspace } = await cachedUpdate(release, app);
  if (latestCommit !== commit || !workspace?.origin) throw new ModelError('conflict', 'Official version changed. Check updates again.');
  return readCommitNotes(workspace.repository, workspace.sourceCommit, commit);
}

export async function compareActive(release: Release, app: ActiveApp, commit: string) {
  const { latestCommit } = await cachedUpdate(release, app);
  if (latestCommit !== commit) throw new ModelError('conflict', 'Official version changed. Check updates again.');
  const { repository, sourceCommit } = await openWorkspace(release, app, false);
  return compareCommits(repository, sourceCommit, commit);
}
