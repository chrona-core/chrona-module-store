import { join } from 'node:path';
import { launcherIcons } from '../../chrona-module-web/src/system/registered-pages';
import { readCatalog } from '../src/catalog';
import { storeIcons } from '../src/icons';

const args = process.argv.slice(2);
const write = args[0] === '--write';
if (args.length !== (write ? 1 : 0)) throw new Error('Usage: bun scripts/sync-meta.ts [--write]');

const catalogPath = join(import.meta.dir, '../catalog.json');
const catalog = await Bun.file(catalogPath).json() as { applications: Record<string, Record<string, unknown>> };
const textLimits = { title: 80, titleZh: 80, description: 160, descriptionEn: 160, category: 60, categoryZh: 60 };
const displayFields = [...Object.keys(textLimits), 'icon'];
const stale: string[] = [];

for (const { name } of readCatalog(catalog)) {
  const path = join(import.meta.dir, `../../chrona-module-${name}/meta.json`);
  const meta = await Bun.file(path).json() as Record<string, unknown>;
  if (!meta || meta.schema !== 1 || Object.keys(meta).some(key => key !== 'schema' && !displayFields.includes(key))) {
    throw new Error(`Invalid metadata schema: ${path}`);
  }
  for (const [field, limit] of Object.entries(textLimits)) {
    const value = meta[field];
    if (typeof value !== 'string' || !value.trim() || value.length > limit) {
      throw new Error(`Invalid ${field} in ${path}`);
    }
  }
  if (Object.hasOwn(meta, 'icon')) {
    const { icon } = meta;
    if (typeof icon !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(icon)) {
      throw new Error(`Invalid icon in ${path}`);
    }
    const storeIcon = storeIcons.get(icon);
    const webIcon = launcherIcons.get(icon);
    if (!storeIcon || !webIcon || storeIcon.displayName !== webIcon.displayName) {
      throw new Error(`Add matching Lucide mappings for ${icon} in Store and Web (${name})`);
    }
  }

  const entry = catalog.applications[name]!;
  for (const field of displayFields) {
    if (entry[field] === meta[field]) continue;
    stale.push(`${name}.${field}`);
    if (Object.hasOwn(meta, field)) entry[field] = meta[field];
    else delete entry[field];
  }
}

if (stale.length && !write) {
  throw new Error(`Catalog metadata differs: ${stale.join(', ')}. Run bun scripts/sync-meta.ts --write.`);
}
if (stale.length) {
  readCatalog(catalog);
  await Bun.write(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
}
console.log(`Verified display metadata for ${Object.keys(catalog.applications).length} catalog modules.`);
