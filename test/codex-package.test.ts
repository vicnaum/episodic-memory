import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { packageCodex } from '../scripts/package-codex.js';

describe('Codex working-tree package', () => {
  it('exports the lock and runtime sources without developer dependencies or cache symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'episodic-codex-package-'));
    try {
      for (const name of ['.codex-plugin', 'skills', 'hooks', 'cli', 'dist', 'scripts']) {
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, 'source'), 'source');
      }
      for (const name of ['.codex-mcp.json', 'package.json', 'package-lock.json', 'README.md', 'LICENSE']) {
        writeFileSync(join(root, name), name);
      }
      mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
      symlinkSync('../../cli/source', join(root, 'node_modules', '.bin', 'fixture'));
      const bundle = join(root, 'tmp', 'codex-plugin');
      packageCodex(root, bundle);
      expect(existsSync(join(bundle, 'node_modules'))).toBe(false);
      expect(existsSync(join(bundle, 'tmp'))).toBe(false);
      expect(readFileSync(join(bundle, 'package-lock.json'), 'utf8')).toBe('package-lock.json');
      expect(readFileSync(join(bundle, 'cli', 'source'), 'utf8')).toBe('source');
      // Re-exporting replaces old artifacts instead of keeping stale files.
      writeFileSync(join(bundle, 'obsolete'), 'stale');
      packageCodex(root, bundle);
      expect(existsSync(join(bundle, 'obsolete'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
