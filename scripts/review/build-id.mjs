import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// Identify the actual working-tree implementation, including uncommitted fixes.
export function reviewBuildId() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const hash = createHash('sha256');
  function add(path) {
    hash.update(relative(root, path).replaceAll('\\', '/') + '\0');
    hash.update(readFileSync(path));
  }
  function walk(path) {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, 'en'),
    )) {
      const next = join(path, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile()) add(next);
    }
  }
  for (const path of [
    'apps/web/src',
    'apps/server/src',
    'packages/contracts/src',
    'packages/content/src',
    'packages/engine/src',
    'scripts/review',
  ])
    walk(join(root, path));
  for (const path of ['pnpm-lock.yaml', 'apps/web/vite.config.ts']) add(join(root, path));
  return 'sha256:' + hash.digest('hex');
}
