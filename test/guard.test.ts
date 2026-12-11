import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunCommand } from '../shared/domain.js';
import { preToolUseHook, sdkOptions, toEvents } from '../worker/claude.js';
import { commandPaths, nativePath, toolCallViolation } from '../worker/guard.js';
import { tempDir } from './helpers.js';

const base = fs.realpathSync.native(tempDir());
const work = path.join(base, 'work');
const game = path.join(base, 'Games', 'WoW');
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(game, { recursive: true });
const link = path.join(work, 'shortcut');
fs.symlinkSync(game, link, process.platform === 'win32' ? 'junction' : 'dir');
const deniedRoots = [game];
const check = (toolName: string, input: unknown, cwd = work) => toolCallViolation({ toolName, input, cwd, deniedRoots });

describe('tool call guard', () => {
  it('denies file tools that reach into a denied root, directly or through a link', () => {
    expect(check('Read', { file_path: path.join(game, 'Interface', 'x.lua') })).toMatch(/deny list/);
    expect(check('Write', { file_path: path.join(link, 'new', 'file.lua') })).toMatch(/deny list/);
    expect(check('Edit', { file_path: path.join('shortcut', 'x.lua') })).toMatch(/deny list/);
    expect(check('Read', { file_path: path.join(work, 'notes.md') })).toBeUndefined();
  });

  it('denies a search rooted above a denied folder, but not a read of a sibling file there', () => {
    expect(check('Grep', { pattern: 'x', path: base })).toMatch(/deny list/);
    expect(check('Glob', { pattern: `${path.join(base, 'Games')}/**/*.lua` })).toMatch(/deny list/);
    expect(check('Read', { file_path: path.join(base, 'Games', 'readme.txt') })).toBeUndefined();
  });

  it('denies shell tools that run in, or name a path in, a denied root', () => {
    expect(check('Bash', { command: 'ls' }, game)).toMatch(/may not run/);
    expect(check('Bash', { command: 'ls' }, base)).toMatch(/may not run/);
    expect(check('Bash', { command: `cat "${path.join(game, 'a b.txt')}"` })).toMatch(/refers to/);
    expect(check('PowerShell', { command: `Get-ChildItem ${game}` })).toMatch(/refers to/);
    expect(check('Bash', { command: 'npm test && git status' })).toBeUndefined();
  });

  it('checks a search with no path in its cwd, and absolute paths passed to any other tool', () => {
    expect(check('Grep', { pattern: 'x' }, base)).toMatch(/deny list/);
    expect(check('Grep', { pattern: 'x' })).toBeUndefined();
    expect(check('mcp__fs__read_file', { path: path.join(game, 'x.lua') })).toMatch(/argument path/);
    expect(check('mcp__fs__read_file', { path: path.join(work, 'x.lua'), note: 'hello' })).toBeUndefined();
  });

  it('keeps Claude from rewriting its own settings files', () => {
    expect(check('Write', { file_path: path.join(work, '.claude', 'settings.local.json') })).toMatch(/settings/);
    expect(check('Bash', { command: 'echo {} > .claude/settings.json' })).toMatch(/settings/);
    expect(check('Read', { file_path: path.join(work, '.claude', 'settings.json') })).toBeUndefined();
  });

  it('reads Windows path spellings that point at the same folder', () => {
    expect(nativePath('/d/Games/WoW', 'win32')).toBe('d:/Games/WoW');
    expect(nativePath('/mnt/d/Games', 'win32')).toBe('d:/Games');
    expect(nativePath('\\\\?\\D:\\Games', 'win32')).toBe('D:\\Games');
    expect(nativePath('\\\\localhost\\D$\\Games', 'win32')).toBe('D:\\Games');
    expect(nativePath('/d/Games', 'linux')).toBe('/d/Games');
    const win = (command: string) =>
      toolCallViolation({ toolName: 'Bash', input: { command }, cwd: 'C:\\work', deniedRoots: ['D:\\Games'], platform: 'win32' });
    expect(win('ls /d/games/WoW')).toMatch(/refers to/);
    expect(win('type D:\\Games\\WoW\\x.lua')).toMatch(/refers to/);
    expect(win('curl https://example.com/d/Games')).toBeUndefined();
  });

  it('finds quoted and unquoted absolute paths in a command', () => {
    expect(commandPaths(`cp "C:\\Program Files (x86)\\World of Warcraft\\a" /tmp/b && ls D:/x`)).toEqual(
      expect.arrayContaining(['C:\\Program Files (x86)\\World of Warcraft\\a', '/tmp/b', 'D:/x']),
    );
  });
});

describe('SDK options', () => {
  const cmd: RunCommand = {
    type: 'run',
    sessionId: 's',
    messageId: 'm',
    cwd: work,
    mode: 'dontAsk',
    model: 'opus',
    allowedTools: ['Read'],
    disallowedTools: ['WebFetch'],
    text: 'hi',
  };
  const ctx = { cmd, cwd: work, deniedRoots, askPermission: async () => false, log: () => {} };

  it('passes the session policy through and registers the guard hook in every mode', () => {
    for (const mode of ['dontAsk', 'bypassPermissions', 'acceptEdits'] as const) {
      const o = sdkOptions({ ...ctx, cmd: { ...cmd, mode } });
      expect(o).toMatchObject({ permissionMode: mode, model: 'opus', allowedTools: ['Read'], disallowedTools: ['WebFetch'] });
      expect(o.allowDangerouslySkipPermissions).toBe(mode === 'bypassPermissions');
      expect(o.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    }
  });

  it('logs every tool call and denies one into a denied root', async () => {
    const lines: string[] = [];
    const hook = preToolUseHook(deniedRoots, work, (l) => lines.push(l));
    const call = (tool_name: string, tool_input: unknown) =>
      hook(
        { hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: work },
        't',
        { signal: new AbortController().signal },
      );
    expect(await call('Read', { file_path: path.join(work, 'a') })).toEqual({});
    expect(await call('Write', { file_path: path.join(game, 'a') })).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/deny list/) },
    });
    expect(lines.filter((l) => l.startsWith('tool '))).toHaveLength(2);
  });

  it('fails closed when the check itself throws', async () => {
    const hook = preToolUseHook(deniedRoots, work, () => {
      throw new Error('log broke');
    });
    const out = await hook(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: work },
      't',
      { signal: new AbortController().signal },
    );
    expect(out).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  });

  it('reports the model and permission mode from the init message', () => {
    const init = { type: 'system', subtype: 'init', session_id: 'cs', model: 'claude-opus-5-5', permissionMode: 'dontAsk' };
    expect(toEvents(init as never)).toEqual([
      { type: 'claude_session', claudeSessionId: 'cs', model: 'claude-opus-5-5', permissionMode: 'dontAsk' },
    ]);
  });
});
