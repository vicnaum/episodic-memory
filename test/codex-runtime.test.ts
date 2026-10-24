import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareCodexRuntime } from '../cli/codex-runtime.js';

describe('Codex immutable plugin runtime', () => {
  let root: string;
  let plugin: string;
  let env: Record<string, string>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'episodic-codex-runtime-'));
    plugin = join(root, 'plugin');
    mkdirSync(plugin);
    for (const name of ['cli', 'dist', 'scripts']) {
      mkdirSync(join(plugin, name));
      writeFileSync(join(plugin, name, 'entry.js'), '// original source\n');
    }
    writeFileSync(join(plugin, 'package.json'), '{"name":"fixture","version":"1.0.0"}');
    writeFileSync(join(plugin, 'package-lock.json'), '{"lockfileVersion":3}');
    env = { EPISODIC_MEMORY_CONFIG_DIR: join(root, 'data') };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('keeps npm links and model downloads outside the plugin and reuses the prepared runtime', async () => {
    const install = vi.fn(async (runtime: string) => {
      mkdirSync(join(runtime, 'node_modules', '.bin'), { recursive: true });
      symlinkSync('../../cli/entry.js', join(runtime, 'node_modules', '.bin', 'fixture'));
    });
    const runtime = await prepareCodexRuntime(plugin, { env, install });
    expect(runtime.startsWith(env.EPISODIC_MEMORY_CONFIG_DIR)).toBe(true);
    expect(existsSync(join(plugin, 'node_modules'))).toBe(false);
    expect(readFileSync(join(runtime, 'dist', 'entry.js'), 'utf8')).toBe('// original source\n');
    // A model download or an npm-created executable must not modify the
    // approved plugin or force another dependency installation.
    mkdirSync(join(runtime, 'node_modules', '.cache'));
    writeFileSync(join(runtime, 'node_modules', '.cache', 'model.onnx'), 'model');
    expect(await prepareCodexRuntime(plugin, { env, install })).toBe(runtime);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('uses a fresh runtime when source or the dependency lock changes', async () => {
    const install = vi.fn(async () => {});
    const first = await prepareCodexRuntime(plugin, { env, install });
    writeFileSync(join(plugin, 'dist', 'entry.js'), '// updated source\n');
    const second = await prepareCodexRuntime(plugin, { env, install });
    expect(second).not.toBe(first);
    writeFileSync(join(plugin, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
    expect(await prepareCodexRuntime(plugin, { env, install })).not.toBe(second);
    expect(readFileSync(join(first, 'dist', 'entry.js'), 'utf8')).toBe('// original source\n');
  });

  it('serializes simultaneous hook and MCP startup into a single install', async () => {
    const install = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const runtimes = await Promise.all([
      prepareCodexRuntime(plugin, { env, install }),
      prepareCodexRuntime(plugin, { env, install }),
    ]);
    expect(runtimes[0]).toBe(runtimes[1]);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('retries a failed install without declaring it ready', async () => {
    await expect(prepareCodexRuntime(plugin, {
      env, install: async () => { throw new Error('install interrupted'); },
    })).rejects.toThrow('install interrupted');
    const install = vi.fn(async () => {});
    const runtime = await prepareCodexRuntime(plugin, { env, install });
    expect(install).toHaveBeenCalledTimes(1);
    expect(existsSync(join(runtime, '.ready'))).toBe(true);
  });

  it('refuses an unlocked install or a writable data directory inside the plugin', async () => {
    const install = vi.fn(async () => {});
    await expect(prepareCodexRuntime(plugin, {
      env: { EPISODIC_MEMORY_CONFIG_DIR: join(plugin, 'data') }, install,
    })).rejects.toThrow('outside the plugin bundle');
    rmSync(join(plugin, 'package-lock.json'));
    await expect(prepareCodexRuntime(plugin, { env, install })).rejects.toThrow();
    expect(install).not.toHaveBeenCalled();
  });
});
