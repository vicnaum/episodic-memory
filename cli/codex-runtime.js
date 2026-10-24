#!/usr/bin/env node
/**
 * Codex fingerprints every file in an approved plugin, rejecting symlinks.
 * Keep npm's mutable installation (including .bin links and model downloads)
 * in a content-addressed runtime outside that bundle. Both MCP and hooks use
 * this entrypoint, so neither needs node_modules in the installed plugin.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { acquireInstallLock, releaseInstallLock, runNpmInstall, waitForInstallLock } from './install-runner.js';

const RUNTIME_FILES = ['package.json', 'package-lock.json', 'cli', 'dist', 'scripts'];

function configDir(env) {
  return env.EPISODIC_MEMORY_CONFIG_DIR || env.PERSONAL_SUPERPOWERS_DIR ||
    join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'superpowers');
}

function sourceIdentity(pluginRoot) {
  const hash = createHash('sha256');
  hash.update(`codex-runtime-v1:${process.platform}:${process.arch}:${process.versions.modules}\0`);
  function visit(name) {
    const path = join(pluginRoot, name);
    const metadata = lstatSync(path);
    hash.update(`${name}\0`);
    if (metadata.isDirectory()) {
      hash.update('directory\0');
      for (const child of readdirSync(path).sort()) visit(join(name, child));
    } else if (metadata.isFile()) {
      hash.update(`file:${metadata.size}\0`);
      hash.update(readFileSync(path));
    } else {
      throw new Error(`Unsupported runtime source entry: ${path}`);
    }
  }
  for (const name of RUNTIME_FILES) visit(name);
  return hash.digest('hex');
}

export async function prepareCodexRuntime(pluginRoot, { env = process.env, install } = {}) {
  const identity = sourceIdentity(pluginRoot);
  const runtime = resolve(configDir(env), 'plugin-runtimes', identity);
  const withinPlugin = relative(resolve(pluginRoot), runtime);
  if (!withinPlugin || (!withinPlugin.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(withinPlugin))) {
    throw new Error('The Codex runtime directory must be outside the plugin bundle.');
  }
  const marker = join(runtime, '.ready');
  if (existsSync(marker) && readFileSync(marker, 'utf8') === identity) return runtime;

  mkdirSync(runtime, { recursive: true });
  let lock = acquireInstallLock(runtime);
  if (!lock) {
    if (!await waitForInstallLock(runtime)) {
      throw new Error(`Timed out waiting for the Codex runtime installation: ${runtime}`);
    }
    if (existsSync(marker) && readFileSync(marker, 'utf8') === identity) return runtime;
    lock = acquireInstallLock(runtime);
    if (!lock) throw new Error(`Codex runtime installation is busy: ${runtime}`);
  }
  try {
    for (const name of RUNTIME_FILES) cpSync(join(pluginRoot, name), join(runtime, name), { recursive: true });
    // npm ci refuses a stale lock instead of silently upgrading dependencies.
    // Use the existing killable installer and single-flight lock (#161).
    if (install) await install(runtime);
    else await runNpmInstall(runtime, { args: ['ci', '--omit=dev', '--no-audit', '--no-fund'] }).promise;
    writeFileSync(marker, identity);
    return runtime;
  } finally {
    releaseInstallLock(lock);
  }
}

async function main() {
  const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const [command, ...args] = process.argv.slice(2);
  if (!command) throw new Error('Usage: codex-runtime.js setup | mcp | <episodic-memory command>');
  const runtime = await prepareCodexRuntime(pluginRoot);
  if (command === 'setup') {
    console.log(runtime);
    return;
  }
  const script = command === 'mcp' ? join(runtime, 'dist', 'mcp-server.js') : join(runtime, 'cli', 'episodic-memory.js');
  const child = spawn(process.execPath, [script, ...(command === 'mcp' ? args : [command, ...args])], { stdio: 'inherit' });
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const handlers = signals.map(signal => {
    const handler = () => child.kill(signal);
    process.on(signal, handler);
    return handler;
  });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code, signal) => {
    signals.forEach((name, i) => process.removeListener(name, handlers[i]));
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`episodic-memory: ${error.message}`); process.exitCode = 1; });
}
