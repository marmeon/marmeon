import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { agentFiles, staleAgentFiles, writeAgentFiles } from './agent-roles.ts';
import { tempDir } from './test/temp-dir.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** A repository with the role `reviewer` (preloading the skill `protocol`) and that skill. */
function repository(role = REVIEWER): string {
  const dir = tempDir('marmeon-agent-roles-');

  mkdirSync(join(dir, '.agents/roles'), { recursive: true });
  mkdirSync(join(dir, '.agents/skills/protocol'), { recursive: true });
  writeFileSync(join(dir, '.agents/roles/reviewer.md'), role);
  writeFileSync(join(dir, '.agents/skills/protocol/SKILL.md'), '---\nname: protocol\ndescription: How a pass runs.\n---\n');

  return dir;
}

const REVIEWER = [
  '---',
  'name: reviewer',
  'description: Reviews one change. Read-only.',
  'skills: protocol',
  'claude-model: sonnet',
  'claude-effort: high',
  'claude-tools: Read, Grep',
  'codex-model: gpt-x',
  'codex-effort: xhigh',
  '---',
  '',
  'You review one change.',
  '',
].join('\n');

describe('the coding agents', () => {
  it('of this repository are the ones its roles make', () => {
    expect(staleAgentFiles(root)).toEqual([]);
  });

  it('are written for Claude Code and Codex from one role', () => {
    const dir = repository();

    expect(writeAgentFiles(dir)).toEqual(['.claude/agents/reviewer.md', '.codex/agents/reviewer.toml']);
    expect(readFileSync(join(dir, '.claude/agents/reviewer.md'), 'utf8')).toBe(
      [
        '---',
        'name: reviewer',
        'description: Reviews one change. Read-only.',
        'model: sonnet',
        'effort: high',
        'tools: Read, Grep',
        'skills: [protocol]',
        '---',
        '',
        '<!-- Generated from .agents/roles/reviewer.md by `pnpm agents:roles`; change the source, not this file. -->',
        '',
        'You review one change.',
        '',
      ].join('\n'),
    );
    expect(readFileSync(join(dir, '.codex/agents/reviewer.toml'), 'utf8')).toBe(
      [
        '# Generated from .agents/roles/reviewer.md by `pnpm agents:roles`; change the source, not this file.',
        'name = "reviewer"',
        'description = "Reviews one change. Read-only."',
        'model = "gpt-x"',
        'model_reasoning_effort = "xhigh"',
        "developer_instructions = '''",
        'Before you start, read `.agents/skills/protocol/SKILL.md` and follow it.',
        '',
        'You review one change.',
        "'''",
        '',
      ].join('\n'),
    );
    expect(staleAgentFiles(dir)).toEqual([]);
  });

  it('read only the .md files of the roles folder, and none where there is no such folder', () => {
    const dir = repository();

    writeFileSync(join(dir, '.agents/roles/notes.txt'), 'Not a role.');

    expect([...agentFiles(dir).keys()]).toEqual(['.claude/agents/reviewer.md', '.codex/agents/reviewer.toml']);
    expect(agentFiles(tempDir('marmeon-agent-roles-'))).toEqual(new Map());
  });

  it('make --check exit with 1 and name the stale files, without writing them', () => {
    const dir = repository();

    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(root, 'scripts/agent-roles.ts'), join(dir, 'scripts/agent-roles.ts'));
    const run = () => spawnSync(process.execPath, ['scripts/agent-roles.ts', '--check'], { cwd: dir, encoding: 'utf8' });

    const stale = run();

    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('.claude/agents/reviewer.md');
    expect(existsSync(join(dir, '.claude/agents/reviewer.md'))).toBe(false);
    writeAgentFiles(dir);
    expect(run().status).toBe(0);
  });

  it('are stale when a role changed, and written again', () => {
    const dir = repository();

    writeAgentFiles(dir);
    writeFileSync(join(dir, '.agents/roles/reviewer.md'), REVIEWER.replace('one change.\n', 'one step.\n'));

    expect(staleAgentFiles(dir)).toEqual(['.claude/agents/reviewer.md', '.codex/agents/reviewer.toml']);
    writeAgentFiles(dir);
    expect(readFileSync(join(dir, '.codex/agents/reviewer.toml'), 'utf8')).toContain('You review one step.');
    expect(staleAgentFiles(dir)).toEqual([]);
  });

  it('are stale when a generated file was edited by hand', () => {
    const dir = repository();

    writeAgentFiles(dir);
    const file = join(dir, '.claude/agents/reviewer.md');

    writeFileSync(file, `${readFileSync(file, 'utf8')}One more rule.\n`);

    expect(staleAgentFiles(dir)).toEqual(['.claude/agents/reviewer.md']);
  });

  it('lose the files of a removed role, and keep a file written by hand', () => {
    const dir = repository();

    writeAgentFiles(dir);
    writeFileSync(join(dir, '.claude/agents/mine.md'), '---\nname: mine\ndescription: Written by hand.\n---\n');
    rmSync(join(dir, '.agents/roles/reviewer.md'));
    writeFileSync(join(dir, '.agents/roles/checker.md'), REVIEWER.replace('name: reviewer', 'name: checker'));

    expect(staleAgentFiles(dir)).toEqual([
      '.claude/agents/checker.md',
      '.claude/agents/reviewer.md',
      '.codex/agents/checker.toml',
      '.codex/agents/reviewer.toml',
    ]);
    writeAgentFiles(dir);
    expect(existsSync(join(dir, '.claude/agents/reviewer.md'))).toBe(false);
    expect(existsSync(join(dir, '.codex/agents/reviewer.toml'))).toBe(false);
    expect(existsSync(join(dir, '.codex/agents/checker.toml'))).toBe(true);
    expect(readFileSync(join(dir, '.claude/agents/mine.md'), 'utf8')).toContain('Written by hand.');
    expect(staleAgentFiles(dir)).toEqual([]);
  });

  it('stop before writing anything when one role cannot be read', () => {
    const dir = repository();

    writeAgentFiles(dir);
    writeFileSync(join(dir, '.agents/roles/reviewer.md'), REVIEWER.replace('one change.\n', 'one step.\n'));
    writeFileSync(join(dir, '.agents/roles/zzz.md'), '');

    expect(() => writeAgentFiles(dir)).toThrow('.agents/roles/zzz.md starts with no front matter');
    expect(readFileSync(join(dir, '.claude/agents/reviewer.md'), 'utf8')).toContain('You review one change.');
  });

  it('refuse a role they cannot write faithfully', () => {
    const dir = repository(`${REVIEWER}'''\n`);

    expect(() => agentFiles(dir)).toThrow("may not contain '''");

    writeFileSync(join(dir, '.agents/roles/reviewer.md'), REVIEWER.replace('skills: protocol', 'skills: missing'));
    expect(() => agentFiles(dir)).toThrow('the skill "missing" has no .agents/skills/missing/SKILL.md');

    writeFileSync(join(dir, '.agents/roles/reviewer.md'), REVIEWER.replace('claude-effort', 'clade-effort'));
    expect(() => agentFiles(dir)).toThrow('"clade-effort: high" is none of the keys');

    writeFileSync(join(dir, '.agents/roles/reviewer.md'), REVIEWER.replace('description: Reviews one change. Read-only.\n', ''));
    expect(() => agentFiles(dir)).toThrow('needs "description"');

    writeFileSync(join(dir, '.agents/roles/reviewer.md'), REVIEWER.replace('name: reviewer', 'name: checker'));
    expect(() => agentFiles(dir)).toThrow('the name "checker" is not the file\'s name');
  });
});
