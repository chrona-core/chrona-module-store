export type Release = {
  name: string;
  title: string;
  titleZh?: string;
  description: string;
  descriptionEn?: string;
  category: string;
  categoryZh?: string;
  commit: string;
  repository: string;
  unavailable?: string;
  unavailableEn?: string;
  requires: string[];
  requirements?: string;
  requirementsEn?: string;
};

export type Offer = Pick<Release, 'name' | 'title' | 'titleZh' | 'description' | 'descriptionEn' | 'category' | 'categoryZh' | 'commit' | 'unavailable' | 'unavailableEn' | 'requirements' | 'requirementsEn'> & {
  missing: string[];
  status: 'available' | 'unavailable' | 'checking' | 'pending_approval' | 'installed' | 'inactive' | 'rejected' | 'unconfirmed';
  approvalId?: string;
};

const slug = /^[a-z][a-z0-9-]{1,40}$/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !!value.trim();
const optionalText = (value: unknown): value is string | undefined => value === undefined || text(value, 500);

export function readCatalog(value: unknown): Release[] {
  if (!object(value) || value.schema !== 1 || !object(value.applications)) throw new Error('Invalid application catalog');
  return Object.entries(value.applications).map(([name, entry]) => {
    if (!object(entry) || !slug.test(name) || !text(entry.title, 100) || !text(entry.description, 500) || !text(entry.category, 60) ||
      !optionalText(entry.titleZh) || !optionalText(entry.categoryZh) || !optionalText(entry.descriptionEn) ||
      !optionalText(entry.requirements) || !optionalText(entry.requirementsEn) ||
      !optionalText(entry.unavailable) || !optionalText(entry.unavailableEn) ||
      typeof entry.repository !== 'string' || !/^https:\/\/github\.com\/chrona-core\/chrona-module-[a-z0-9-]+$/.test(entry.repository) ||
      typeof entry.commit !== 'string' || !/^[a-f0-9]{40}$/.test(entry.commit) ||
      !Array.isArray(entry.requires) || !entry.requires.every(dep => typeof dep === 'string' && slug.test(dep) && dep !== name)) {
      throw new Error(`Invalid catalog entry: ${name}`);
    }
    const { title, titleZh, description, descriptionEn, category, categoryZh, commit, repository, requires,
      requirements, requirementsEn, unavailable, unavailableEn } = entry;
    return { name, title, titleZh, description, descriptionEn, category, categoryZh, commit, repository, requires,
      requirements, requirementsEn, unavailable, unavailableEn };
  });
}
