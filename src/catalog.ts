import type { ChronaCalls } from 'chrona';

type RepositoryEntry = NonNullable<ChronaCalls['modules.compatibility']['output']['repository']>[number];

export type HistoryMigration = { from: string; to: string };

export type Release = {
  name: string;
  title: string;
  titleZh?: string;
  description: string;
  descriptionEn?: string;
  category: string;
  categoryZh?: string;
  icon?: string;
  commit: string;
  repository: string;
  package?: RepositoryEntry;
  historyMigration?: HistoryMigration;
  private?: true;
  custom?: boolean;
  visibility?: 'github-private' | 'github-public';
  branch?: string;
  unavailable?: string;
  unavailableEn?: string;
  scenes?: string[];
  notice?: string;
  noticeEn?: string;
  requires: string[];
  requirements?: string;
  requirementsEn?: string;
};

export type Upstream = { url: string; branch: string };
export type Workspace = { repository: string; sourceCommit: string; upstream: Upstream;
  origin?: 'host' | 'store' | 'configured'; upstreamConfigured?: boolean };

export type Publication = { commit: string; files: string[]; upstream?: Upstream; before?: string };

export type Offer = Pick<Release, 'name' | 'title' | 'titleZh' | 'description' | 'descriptionEn' | 'category' | 'categoryZh' | 'icon' | 'commit' | 'unavailable' | 'unavailableEn' | 'requirements' | 'requirementsEn' | 'scenes' | 'notice' | 'noticeEn'> & {
  queue?: 'queued' | 'waiting' | 'failed' | 'blocked';
  missing: string[];
  status: 'available' | 'unavailable' | 'checking' | 'pending_approval' | 'installed' | 'inactive' | 'rejected' | 'unconfirmed';
  approvalId?: string;
  retryUpdateReceiptId?: string;
  removableModuleId?: string;
  activeHash?: string;
  latestCommit?: string;
  officialUrl?: string;
  workspace?: Workspace;
  source?: string;
  version?: string;
  installedVersion?: string;
  sha256?: string;
  runtimeStatus?: string;
  installed?: { id: string; hash: string };
  retryReceiptId?: string;
  submission?: { commit: string; hash?: string; requestKey: string; admissionId: string; receiptId?: string; state: string; error?: string; reviewReason?:string };
  update?: 'unchecked' | 'current' | 'available' | 'ahead' | 'local' | 'modified' | 'unknown' | 'unavailable' | 'check_failed' | 'submission_failed' | 'validation_failed' | 'activation_failed' | 'not_approved' | 'updated' | 'unconfirmed';
  updateError?: string;
  updateOrder?: number;
  updateBlocked?: boolean;
  candidateContracts?: { name: string; provides?: Record<string, string>; requires?: Record<string, string> };
};

export type UpdateNotes = {
  from: string;
  commits: { commit: string; message: string }[];
  truncated: boolean;
};

export type Comparison = {
  path: string;
  status: 'added' | 'removed' | 'changed';
  patch?: string;
};

export const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const slug = /^[a-z][a-z0-9-]{1,40}$/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !!value.trim();
const optionalText = (value: unknown): value is string | undefined => value === undefined || text(value, 500);
const fullCommit = (value: unknown): value is string => typeof value === 'string' && commitId.test(value);

function readHistoryMigration(value: unknown, commit: string, name: string): HistoryMigration | undefined {
  if (value === undefined) return;
  if (!object(value) || !fullCommit(value.from) || !fullCommit(value.to) || value.from === value.to ||
    value.from.length !== commit.length || value.to.length !== commit.length || commit === value.from) {
    throw new Error(`Invalid official history migration: ${name}`);
  }
  return { from: value.from, to: value.to };
}

export function repositoryRelease(entry: RepositoryEntry): Release {
  const { name, manifest, source, sha256 } = entry;
  const providers = Object.keys(manifest.requires ?? {}).map(key => key.split('.')[0]);
  // The existing Web selection field carries an opaque revision bound to both source and archive.
  return { name, title: name, description: typeof manifest.description === 'string' ? manifest.description : '',
    category: source, package: entry, repository: '', commit: `repository:${source}:${sha256}`,
    requires: [...new Set(providers.filter(provider => provider !== 'kernel' && provider !== name))] };
}

export function readCatalog(value: unknown): Release[] {
  if (!object(value) || value.schema !== 1 || !object(value.applications)) throw new Error('Invalid application catalog');
  return Object.entries(value.applications).map(([name, entry]) => {
    if (!object(entry) || !slug.test(name) || !text(entry.title, 100) || !text(entry.description, 500) || !text(entry.category, 60) ||
      (entry.scenes !== undefined && (!Array.isArray(entry.scenes) || !entry.scenes.every(scene => ['daily', 'study', 'development'].includes(scene)) || !text(entry.notice, 500) || !text(entry.noticeEn, 500))) ||
      !optionalText(entry.titleZh) || !optionalText(entry.categoryZh) || !optionalText(entry.descriptionEn) ||
      !optionalText(entry.requirements) || !optionalText(entry.requirementsEn) ||
      !optionalText(entry.unavailable) || !optionalText(entry.unavailableEn) ||
      (entry.private !== undefined && entry.private !== true) ||
      (entry.icon !== undefined && (typeof entry.icon !== 'string' || !slug.test(entry.icon))) ||
      typeof entry.repository !== 'string' || !/^https:\/\/github\.com\/chrona-core\/chrona-module-[a-z0-9-]+$/.test(entry.repository) ||
      typeof entry.commit !== 'string' || !commitId.test(entry.commit) ||
      !Array.isArray(entry.requires) || !entry.requires.every(dep => typeof dep === 'string' && slug.test(dep) && dep !== name)) {
      throw new Error(`Invalid catalog entry: ${name}`);
    }
    const { title, titleZh, description, descriptionEn, category, categoryZh, icon, commit, repository, requires,
      requirements, requirementsEn, unavailable, unavailableEn } = entry;
    const historyMigration = readHistoryMigration(entry.historyMigration, commit, name);
    return { name, title, titleZh, description, descriptionEn, category, categoryZh,
      ...(typeof icon === 'string' ? { icon } : {}), commit, repository, requires,
      ...(Array.isArray(entry.scenes) ? { scenes: entry.scenes as string[], notice: String(entry.notice), noticeEn: String(entry.noticeEn) } : {}),
      ...(historyMigration ? { historyMigration } : {}),
      ...(entry.private === true ? { private: true } as const : {}),
      requirements, requirementsEn, unavailable, unavailableEn };
  });
}
