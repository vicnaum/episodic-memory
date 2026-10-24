#!/usr/bin/env node
// Export a small, dependency-free bundle before installing from a working tree.
// Codex's local-source installer copies ignored files too, including node_modules.
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function packageCodex(root, destination) {
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, 'codex-package-'));
  try {
    for (const name of ['.codex-plugin', '.codex-mcp.json', 'skills', 'hooks', 'cli', 'dist', 'scripts', 'package.json', 'package-lock.json', 'README.md', 'LICENSE']) {
      cpSync(join(root, name), join(staging, name), { recursive: true });
    }
    rmSync(destination, { recursive: true, force: true });
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const destination = join(root, 'tmp', 'codex-plugin');
  packageCodex(root, destination);
  console.log(destination);
}
