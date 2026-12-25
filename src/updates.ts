import { chrona, ModelError } from 'chrona';
import { compareCommits, ensureUpstream, fetchUpstream, isAncestor, readCommitNotes, workspaceState } from './repository';
import { admit, confirmActivatedMigration, db, workspace as storeWorkspace, migrationsFromWorkspaceHead, observe, requests, type Receipt, type Target } from './submissions';
import { type HistoryMigration, type Offer, type Release, type Workspace } from './catalog';
import { githubUrl } from './access';

export type App = { name: string; id: string; activeHash: string | null; status: string; description?: string };
export type ActiveApp = App & { activeHash: string };
type Check = Pick<Offer, 'latestCommit' | 'officialUrl' | 'updateError' | 'workspace' | 'source' | 'candidateContracts'> & {
  update: NonNullable<Offer['update']>;
  historyMigration?: HistoryMigration;
};

db.exec('CREATE TABLE IF NOT EXISTS git_checks (module_id TEXT PRIMARY KEY, hash TEXT NOT NULL, result TEXT NOT NULL)');
const savedCheck = db.query<{ hash: string; result: string }, [string]>('SELECT hash, result FROM git_checks WHERE module_id=?');

function exactTarget(app: ActiveApp): Target {
  return { name: app.name, moduleId: app.id, expectedActiveHash: app.activeHash };
}

async function readWorkspace(app: ActiveApp) {
  const admissionId = await admit(exactTarget(app), `store:source:${crypto.randomUUID()}`);
  const selector = { format: 'git' as const, moduleId: app.id, hash: app.activeHash, admissionId };
  const source = await chrona.call('modules.source', selector);
  if (!('repository' in source) || source.moduleId !== app.id || source.hash !== app.activeHash) {
    throw new ModelError('conflict', 'Chrona did not return the exact Git workspace');
  }
  return source;
}

export async function openWorkspace(release: Release, app: ActiveApp, configure = true): Promise<Workspace> {
  const source = await readWorkspace(app);
  const { repository, sourceCommit } = source;
  const catalogUpstream = { url: release.repository, branch: release.branch ?? 'main' };
  let workspace: Workspace = { repository, sourceCommit, upstream: catalogUpstream };
  if (source.upstream) workspace = { ...workspace, upstream: source.upstream, origin: 'host' };
  else {
    for (const request of requests(release)) {
      if (request.moduleId && request.moduleId !== app.id) continue;
      const { receipt } = await observe(request);
      if (receipt?.member.moduleId !== app.id || receipt.state === 'rejected') continue;
      // A matching approved source also proves activation if the receipt is temporarily unavailable.
      const selected = receipt.member.hash === app.activeHash && receipt.member.sourceCommit === sourceCommit;
      if (selected || receipt.state === 'approved' && receipt.member.selected) {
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
  if (!origin) return { ...result, update: 'unknown' };
  const activeCanFollow = await isAncestor(repository, sourceCommit, latestCommit);
  const { head, dirty } = await workspaceState(repository);
  const migration = release.historyMigration;
  if (!activeCanFollow && !dirty && migration && sourceCommit === migration.from && head === migration.from &&
    verifiedMigrationUpstream(release, workspace) && await isAncestor(repository, release.commit, latestCommit) &&
    await isAncestor(repository, migration.to, release.commit)) {
    return { ...result, latestCommit: release.commit, update: release.unavailable ? 'unavailable' : 'available', historyMigration: migration };
  }
  if (!activeCanFollow || dirty || (head !== sourceCommit && !await isAncestor(repository, head, latestCommit) &&
    !await hasMigratedHead(release, app, workspace, head))) {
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

export function failedCheck(app: ActiveApp, error: unknown, workspace?: Workspace, source?: Offer['source'], archive = false) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ component: 'store', event: 'update_check_failed', app: app.name, error: message }));
  const check: Check = { update: 'check_failed', workspace, source, updateError: message.slice(0, 500) };
  return archive ? check : saveCheck(app, check);
}

export async function checkUpdate(release: Release, app: ActiveApp, source?: Offer['source'],
  resolved?: { workspace?: Workspace; discoveredHead?: string; prepare?: boolean }): Promise<Check> {
  let result: Check;
  let workspace = resolved?.workspace;
  try {
    if (release.package) {
      const { source, version, installedVersion, manifest } = release.package;
      if (!installedVersion) return { source, update: 'unknown' };
      const order = Bun.semver.order(version, installedVersion);
      if (order <= 0) return { source, update: order === 0 ? 'current' : 'ahead' };
      const check: Check = { source, latestCommit: release.commit, update: 'available' };
      if (!resolved?.prepare) await checkCompatibility(check, app, manifest);
      return check;
    }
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
      const latestCommit = await fetchUpstream(storeWorkspace, workspace.repository, workspace.sourceCommit, workspace.upstream, release, resolved?.discoveredHead);
      result = await inspect(release, app, workspace, latestCommit);
      if (resolved?.prepare) return result;
      if (result.update === 'available') await checkCompatibility(result, app);
    }
  } catch (error) {
    return failedCheck(app, error, workspace, release.package?.source ?? checkSource(release, workspace, source), !!release.package);
  }
  return saveCheck(app, { ...result, source: checkSource(release, result.workspace, source) });
}

function checkSource(release: Release, workspace?: Workspace, source?: Offer['source']) {
  return !release.custom && workspace?.origin && workspace.upstream.url === release.repository ? 'official' : source;
}

async function checkCompatibility(result: Check, app: ActiveApp, manifest?: Record<string, unknown>) {
  const { candidate, blockers, warnings, dependencyConflict, requiresBuild } = await chrona.call('modules.compatibility',
    manifest ? { manifest } : { git: { moduleId: app.id, commit: result.latestCommit! } });
  const selected = manifest ?? candidate;
  if (selected?.name !== app.name) throw new Error('Candidate manifest name differs from installed application');
  if (requiresBuild) {
    result.updateError = warnings.join(' ');
    return;
  }
  if (!blockers.length || dependencyConflict) {
    const { provides, requires } = selected as NonNullable<Offer['candidateContracts']>;
    result.candidateContracts = { name: app.name, provides, requires };
  }
  if (blockers.length) result.update = 'unavailable';
  if (blockers.length || warnings.length) result.updateError = [...blockers, ...warnings].join(' ').slice(0, 500);
}

export async function cachedUpdate(release: Release, app: ActiveApp): Promise<Check> {
  if (release.package) return checkUpdate(release, app);
  const saved = savedCheck.get(app.id);
  if (!saved) return { update: 'unchecked' };
  const previous = JSON.parse(saved.result) as Check;
  if (saved.hash === app.activeHash) {
    // Providers and the kernel can change without changing this app or the cached Git tip.
    if (previous.workspace && previous.latestCommit && (previous.update === 'available' || previous.update === 'unavailable' && previous.updateError)) {
      const result: Check = { ...previous, update: 'available', candidateContracts: undefined, updateError: undefined };
      await checkCompatibility(result, app);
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
