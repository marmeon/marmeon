/**
 * `pnpm agents:roles` — writes the repository's subagents for Claude Code (`.claude/agents/<name>.md`) and Codex
 * (`.codex/agents/<name>.toml`) from the tool-neutral roles in `.agents/roles/<name>.md`, so both tools run the same roles.
 * `--check` writes nothing and exits with 1 when a file is missing, differs or is left over; `pnpm check:source` runs the same check.
 * The layout: CONTRIBUTING.md › "Coding agents".
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

export const ROLES = '.agents/roles';
export const SKILLS = '.agents/skills';
export const CLAUDE_AGENTS = '.claude/agents';
export const CODEX_AGENTS = '.codex/agents';

/** Marks a file this script writes; a file without it in the two target folders is left alone. */
export const GENERATED = 'by `pnpm agents:roles`';

/** The keys a role's front matter may hold; `name` and `description` are required. */
const KEYS = new Set([
  'name',
  'description',
  'skills',
  'claude-model',
  'claude-effort',
  'claude-tools',
  'codex-model',
  'codex-effort',
]);

/** The files the roles in `repository` make, by path relative to it. Throws on a role it cannot read. */
export function agentFiles(repository: string): Map<string, string> {
  const files = new Map<string, string>();
  const folder = join(repository, ROLES);

  if (!existsSync(folder)) return files;

  for (const file of readdirSync(folder)
    .filter((name) => name.endsWith('.md'))
    .sort()) {
    const source = `${ROLES}/${file}`;
    const match = /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/.exec(readFileSync(join(folder, file), 'utf8'));

    const [, head, text] = match ?? [];

    if (head === undefined || text === undefined) throw new Error(`${source} starts with no front matter.`);
    const fields = new Map<string, string>();

    for (const line of head.split('\n')) {
      const at = line.indexOf(':');
      const key = line.slice(0, at).trim();

      if (at < 1 || !KEYS.has(key)) throw new Error(`${source}: "${line}" is none of the keys ${[...KEYS].join(', ')}.`);
      fields.set(key, line.slice(at + 1).trim());
    }

    const required = (key: string): string => {
      const value = fields.get(key);

      if (!value) throw new Error(`${source} needs "${key}" in its front matter.`);

      return value;
    };
    const name = required('name');
    const description = required('description');

    if (`${name}.md` !== file) throw new Error(`${source}: the name "${name}" is not the file's name.`);
    const body = text.trimEnd();

    // The body becomes a TOML literal string, which has no escapes.
    if (body.includes("'''")) throw new Error(`${source}: the text may not contain ''' (Codex reads it as a TOML literal).`);
    const skills = (fields.get('skills') ?? '')
      .split(',')
      .map((skill) => skill.trim())
      .filter(Boolean);

    for (const skill of skills) {
      if (!existsSync(join(repository, SKILLS, skill, 'SKILL.md')))
        throw new Error(`${source}: the skill "${skill}" has no ${SKILLS}/${skill}/SKILL.md.`);
    }

    const note = `Generated from ${source} ${GENERATED}; change the source, not this file.`;

    const claude = ['---', `name: ${name}`, `description: ${description}`];

    for (const key of ['model', 'effort', 'tools']) {
      const value = fields.get(`claude-${key}`);

      if (value) claude.push(`${key}: ${value}`);
    }

    if (skills.length > 0) claude.push(`skills: [${skills.join(', ')}]`);
    claude.push('---', '', `<!-- ${note} -->`, '', body, '');
    files.set(`${CLAUDE_AGENTS}/${name}.md`, claude.join('\n'));

    // Codex has no preloaded skills: the role names the file to read first.
    const preload = skills.map((skill) => `Before you start, read \`${SKILLS}/${skill}/SKILL.md\` and follow it.\n\n`).join('');
    const codex = [`# ${note}`, `name = ${JSON.stringify(name)}`, `description = ${JSON.stringify(description)}`];
    const model = fields.get('codex-model');

    if (model) codex.push(`model = ${JSON.stringify(model)}`);
    const effort = fields.get('codex-effort');

    if (effort) codex.push(`model_reasoning_effort = ${JSON.stringify(effort)}`);
    codex.push(`developer_instructions = '''`, `${preload}${body}`, `'''`, '');
    files.set(`${CODEX_AGENTS}/${name}.toml`, codex.join('\n'));
  }

  return files;
}

/** The generated files of `repository` that are missing, differ or are left over — sorted; [] when all match. */
export function staleAgentFiles(repository: string, files = agentFiles(repository)): string[] {
  const stale: string[] = [];

  for (const [path, content] of files) {
    const file = join(repository, path);

    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) stale.push(path);
  }

  for (const folder of [CLAUDE_AGENTS, CODEX_AGENTS]) {
    if (!existsSync(join(repository, folder))) continue;

    for (const name of readdirSync(join(repository, folder))) {
      const path = `${folder}/${name}`;

      if (files.has(path) || !readFileSync(join(repository, path), 'utf8').includes(GENERATED)) continue;
      stale.push(path);
    }
  }

  return stale.sort();
}

/** Brings the generated files of `repository` up to date: writes what is missing or differs, removes what is left over. */
export function writeAgentFiles(repository: string): string[] {
  const files = agentFiles(repository);
  const stale = staleAgentFiles(repository, files);

  for (const path of stale) {
    const file = join(repository, path);
    const content = files.get(path);

    if (content === undefined) {
      rmSync(file);
      continue;
    }

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  return stale;
}

if (import.meta.main) {
  if (process.argv.includes('--check')) {
    const stale = staleAgentFiles(root);

    if (stale.length > 0) {
      console.error(`The agents are not the roles in ${ROLES}; run \`pnpm agents:roles\`:\n  ${stale.join('\n  ')}`);
      process.exit(1);
    }

    console.log('The agents match their roles.');
  } else {
    const written = writeAgentFiles(root);

    console.log(written.length > 0 ? `Wrote ${written.join(', ')}.` : 'The agents match their roles.');
  }
}
