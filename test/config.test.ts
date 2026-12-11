import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { policyViolation } from '../shared/domain.js';
import { assertNoApiKey, childEnv, loadConfig, resolveAllowedCwd, workerCaps } from '../worker/config.js';
import { tempDir } from './helpers.js';

describe('folder allowlist', () => {
  const base = fs.realpathSync.native(tempDir());
  const root = path.join(base, 'work');
  const sibling = path.join(base, 'work-secret');
  const denied = path.join(root, 'game');
  for (const d of [root, sibling, denied, path.join(root, 'repo')]) fs.mkdirSync(d, { recursive: true });
  const config = { allowedRoots: [root], deniedRoots: [denied] };

  it('allows folders inside the root', () => {
    expect(resolveAllowedCwd(path.join(root, 'repo'), config)).toBe(path.join(root, 'repo'));
  });

  it('rejects a sibling that only shares a name prefix', () => {
    expect(() => resolveAllowedCwd(sibling, config)).toThrow(/outside the allowed roots/);
  });

  it('rejects parent traversal, denied folders and missing folders', () => {
    expect(() => resolveAllowedCwd(path.join(root, '..'), config)).toThrow(/outside/);
    expect(() => resolveAllowedCwd(path.join(denied), config)).toThrow(/deny list/);
    expect(() => resolveAllowedCwd(path.join(root, 'nope'), config)).toThrow(/does not exist/);
  });

  it('rejects a folder that contains a denied folder', () => {
    expect(() => resolveAllowedCwd(root, config)).toThrow(/deny list/);
  });
});

describe('API key guard', () => {
  it('refuses to start when ANTHROPIC_API_KEY is present in any case, even empty', () => {
    expect(() => assertNoApiKey({ ANTHROPIC_API_KEY: 'x' })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => assertNoApiKey({ anthropic_api_key: '' })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => assertNoApiKey({ PATH: '/bin' })).not.toThrow();
  });

  it('keeps tokens and the API key out of the environment Claude sees', () => {
    expect(childEnv({ PATH: '/bin', WORKER_TOKEN: 't', HUB_BOT_TOKEN: 't', Anthropic_Api_Key: 'k' })).toEqual({ PATH: '/bin' });
  });
});

describe('worker config', () => {
  it('accepts * as a cap that covers every tool rule', () => {
    const file = path.join(tempDir(), 'worker.config.json');
    fs.writeFileSync(file, JSON.stringify({ hubUrl: 'ws://x', workerId: 'w', allowedRoots: [tempDir()], maxAllowedTools: ['*'] }));
    const config = loadConfig(file);
    expect(config.maxAllowedTools).toEqual(['*']);
    expect(policyViolation({ mode: 'dontAsk', allowedTools: ['Bash(rm:*)', 'mcp__x__y'], disallowedTools: [] }, workerCaps(config))).toBeUndefined();
  });
});
