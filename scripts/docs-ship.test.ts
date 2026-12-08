import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { expectedDocs, lockIdentity, shipDocs, shipOnce } from './docs-ship.ts';
import { checkDocsInTarball, checkSkillsInTarball, expectedSkills } from './pack-check.ts';
import { tempDir } from './test/temp-dir.js';

/** A repository with two pages, a policy page and the three policies; `target` is its `packages/cli`. */
function repository(): { root: string; target: string } {
  const root = tempDir('marmeon-docs-ship-');

  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'apps/website'), { recursive: true });
  mkdirSync(join(root, 'packages/cli'), { recursive: true });
  writeFileSync(join(root, 'docs/routing.md'), '# Routing\r\n\nSee [upgrading](../UPGRADING.md).\n```md\n# not a title\n```\n');
  writeFileSync(join(root, 'docs/mail.md'), '# Mail\n');
  for (const name of ['UPGRADING', 'SECURITY', 'CONTRIBUTING']) writeFileSync(join(root, `${name}.md`), `# ${name}\n`);
  writeFileSync(join(root, 'packages/cli/package.json'), JSON.stringify({ name: 'marmeon', version: '1.2.3' }));
  writeFileSync(
    join(root, 'apps/website/docs.config.ts'),
    `export default { sections: [
      { title: 'Basics', pages: [{ slug: 'routing', label: 'Routing' }, { slug: 'mail', label: 'Mail' }] },
      { title: 'Prologue', pages: [{ slug: 'upgrading', label: 'Upgrade Guide', file: 'UPGRADING.md' }] },
    ] };\n`,
  );

  return { root, target: join(root, 'packages/cli') };
}

const HINT = 'the docs in the tarball are not the repository\'s — is every path named in "files" of packages/cli/package.json?';
const read = (target: string, path: string) => readFileSync(join(target, path));
const tree = (target: string) => (readdirSync(join(target, 'docs'), { recursive: true }) as string[]).sort();

describe('shipDocs', () => {
  it('copies the pages and the policies byte for byte', async () => {
    const { root, target } = repository();

    await shipDocs(root, target);
    for (const path of ['docs/routing.md', 'docs/mail.md', 'UPGRADING.md', 'SECURITY.md', 'CONTRIBUTING.md']) {
      expect(read(target, path).equals(readFileSync(join(root, path)))).toBe(true);
    }
  });

  it('writes index.json (format 1) with the titles and the order of the config', async () => {
    const { root, target } = repository();

    await shipDocs(root, target);
    expect(JSON.parse(read(target, 'docs/index.json').toString('utf8'))).toEqual({
      format: 1,
      version: '1.2.3',
      sections: [
        {
          title: 'Basics',
          pages: [
            { slug: 'routing', label: 'Routing', title: 'Routing', file: 'docs/routing.md' },
            { slug: 'mail', label: 'Mail', title: 'Mail', file: 'docs/mail.md' },
          ],
        },
        { title: 'Prologue', pages: [{ slug: 'upgrading', label: 'Upgrade Guide', title: 'UPGRADING', file: 'UPGRADING.md' }] },
      ],
    });
  });

  it('writes llms.txt with relative links only', async () => {
    const { root, target } = repository();

    await shipDocs(root, target);
    const text = read(target, 'docs/llms.txt').toString('utf8');

    expect(text).toContain('- [Routing](routing.md)');
    expect(text).toContain('- [UPGRADING](../UPGRADING.md)');
    expect(text).not.toMatch(/https?:/);
  });

  it('is the same on a second run', async () => {
    const { root, target } = repository();

    await shipDocs(root, target);
    const first = new Map((await expectedDocs(root)).entries());

    await shipDocs(root, target);
    for (const [path, bytes] of first) expect(read(target, path).equals(bytes)).toBe(true);
    expect(tree(target)).toEqual(['index.json', 'llms.txt', 'mail.md', 'routing.md']);
  });

  it('removes a page that is gone from the repository', async () => {
    const { root, target } = repository();

    writeFileSync(join(root, 'docs/extra.md'), '# Extra\n');
    await shipDocs(root, target);
    expect(existsSync(join(target, 'docs/extra.md'))).toBe(true);
    rmSync(join(root, 'docs/extra.md'));
    await shipDocs(root, target);
    expect(existsSync(join(target, 'docs/extra.md'))).toBe(false);
  });

  it('refuses a symlink in docs/', async () => {
    const { root } = repository();

    symlinkSync(join(root, 'SECURITY.md'), join(root, 'docs/evil.md'));
    await expect(expectedDocs(root)).rejects.toThrow('docs/evil.md is not a regular .md file');
  });

  it('skips a .DS_Store in docs/', async () => {
    const { root } = repository();

    writeFileSync(join(root, 'docs/.DS_Store'), 'x');
    expect([...(await expectedDocs(root)).keys()]).not.toContain('docs/.DS_Store');
  });

  it('refuses a directory in docs/', async () => {
    const { root } = repository();

    mkdirSync(join(root, 'docs/images'));
    await expect(expectedDocs(root)).rejects.toThrow('docs/images is not a regular .md file');
  });

  it('refuses a policy that is a symlink', async () => {
    const { root } = repository();

    rmSync(join(root, 'SECURITY.md'));
    symlinkSync(join(root, 'docs/mail.md'), join(root, 'SECURITY.md'));
    await expect(expectedDocs(root)).rejects.toThrow('SECURITY.md is not a regular file');
  });

  it('is run by the root build script', () => {
    const scripts = (
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }
    ).scripts;

    expect(scripts.build).toContain('scripts/docs-ship.ts');
  });

  it('refuses a page the config lists and the repository lacks', async () => {
    const { root } = repository();

    rmSync(join(root, 'docs/mail.md'));
    await expect(expectedDocs(root)).rejects.toThrow('docs/mail.md does not exist');
  });
});

describe('checkDocsInTarball', () => {
  async function shipped() {
    const { root, target } = repository();

    await shipDocs(root, target);
    const expected = await expectedDocs(root);

    return { target, expected, files: [...expected.keys()] };
  }

  it('accepts the docs of the repository', async () => {
    const { target, expected, files } = await shipped();

    expect(checkDocsInTarball({ files }, target, expected)).toEqual([]);
  });

  it('names a missing page', async () => {
    const { target, expected, files } = await shipped();
    const problems = checkDocsInTarball({ files: files.filter((file) => file !== 'docs/mail.md') }, target, expected);

    expect(problems).toEqual(['docs/mail.md is missing', HINT]);
  });

  it('names a changed page', async () => {
    const { target, expected, files } = await shipped();

    writeFileSync(join(target, 'docs/mail.md'), '# Mail, edited\n');
    const problems = checkDocsInTarball({ files }, target, expected);

    expect(problems).toEqual(["docs/mail.md is not the repository's", HINT]);
  });

  it('names an additional page', async () => {
    const { target, expected, files } = await shipped();
    const problems = checkDocsInTarball({ files: [...files, 'docs/extra.md'] }, target, expected);

    expect(problems).toEqual(["docs/extra.md is no page of the repository's docs", HINT]);
  });
});

describe('checkSkillsInTarball', () => {
  const HINT = 'the skills in the tarball are not the repository\'s — is "skills" named in "files" of packages/cli/package.json?';

  /** A repository with two skills and an unpacked tarball that holds them. */
  function skillful() {
    const root = tempDir('marmeon-skills-ship-');
    const target = tempDir('marmeon-skills-tarball-');

    for (const base of [join(root, 'packages/cli'), target]) {
      for (const name of ['marmeon-one', 'marmeon-two']) {
        mkdirSync(join(base, 'skills', name), { recursive: true });
        writeFileSync(join(base, 'skills', name, 'SKILL.md'), `# ${name}\n`);
      }
    }

    const expected = expectedSkills(root);

    return { target, expected, files: [...expected.keys()] };
  }

  it('lists the files of the repository by their path in the tarball', () => {
    expect(skillful().files.sort()).toEqual(['skills/marmeon-one/SKILL.md', 'skills/marmeon-two/SKILL.md']);
  });

  it('accepts the skills of the repository', () => {
    const { target, expected, files } = skillful();

    expect(checkSkillsInTarball({ files }, target, expected)).toEqual([]);
  });

  it('names a missing skill', () => {
    const { target, expected, files } = skillful();
    const problems = checkSkillsInTarball({ files: files.filter((file) => !file.includes('marmeon-two')) }, target, expected);

    expect(problems).toEqual(['skills/marmeon-two/SKILL.md is missing', HINT]);
  });

  it('names a changed skill', () => {
    const { target, expected, files } = skillful();

    writeFileSync(join(target, 'skills/marmeon-one/SKILL.md'), '# edited\n');
    expect(checkSkillsInTarball({ files }, target, expected)).toEqual([
      "skills/marmeon-one/SKILL.md is not the repository's",
      HINT,
    ]);
  });

  it('names a file that is no skill of the repository', () => {
    const { target, expected, files } = skillful();

    expect(checkSkillsInTarball({ files: [...files, 'skills/marmeon-three/SKILL.md'] }, target, expected)).toEqual([
      'skills/marmeon-three/SKILL.md is no skill of the repository',
      HINT,
    ]);
  });

  it('refuses a repository without skills', () => {
    expect(checkSkillsInTarball({ files: [] }, tempDir('marmeon-skills-none-'), new Map())).toEqual([
      'the repository has no skills under packages/cli/skills',
      HINT,
    ]);
  });
});

describe('shipDocs order', () => {
  it('writes docs/index.json last, so its presence means the copy is complete', async () => {
    const { root, target } = repository();
    const written = await shipDocs(root, target);

    expect(written.at(-1)).toBe('docs/index.json');
    expect(written.indexOf('docs/llms.txt')).toBeLessThan(written.indexOf('docs/index.json'));
  });
});

describe('shipOnce', () => {
  const noWait = async () => {};
  const target = () => {
    const dir = tempDir('marmeon-ship-once-');

    mkdirSync(join(dir, 'docs'), { recursive: true });

    return dir;
  };
  const lockOf = (dir: string) => join(dir, '.docs-ship.lock');

  it('returns at once when docs/index.json exists, without looking at the lock', async () => {
    const dir = target();

    writeFileSync(join(dir, 'docs/index.json'), '{}');
    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'pid'), '4242');
    writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
    let shipped = 0;

    await shipOnce(dir, async () => void shipped++, {
      isAlive: () => true,
      sleep: async () => {
        throw new Error('waited');
      },
    });
    expect(shipped).toBe(0);
    expect(readFileSync(join(lockOf(dir), 'pid'), 'utf8')).toBe('4242');
  });

  it('ships under the lock and removes it afterwards, also when shipping throws', async () => {
    const dir = target();

    await shipOnce(dir, async () => {
      expect(readFileSync(join(lockOf(dir), 'pid'), 'utf8')).toBe(String(process.pid));
    });
    expect(existsSync(lockOf(dir))).toBe(false);
    await expect(shipOnce(dir, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(existsSync(lockOf(dir))).toBe(false);
  });

  it('takes over the lock of a process that is gone', async () => {
    const dir = target();

    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'pid'), '999999');
    writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
    let shipped = 0;

    await shipOnce(dir, async () => void shipped++, { isAlive: () => false, sleep: noWait });
    expect(shipped).toBe(1);
    expect(existsSync(lockOf(dir))).toBe(false);
  });

  it('waits while the holder lives and ships nothing once the holder has written docs/index.json', async () => {
    const dir = target();

    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'pid'), '4242');
    writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
    let polls = 0;
    let shipped = 0;

    await shipOnce(dir, async () => void shipped++, {
      isAlive: () => true,
      sleep: async () => {
        if (++polls === 3) writeFileSync(join(dir, 'docs/index.json'), '{}');
      },
    });
    expect(polls).toBe(3);
    expect(shipped).toBe(0);
    expect(existsSync(lockOf(dir))).toBe(true); // the holder's lock is not ours to remove
  });

  it('gives up with a message when a live holder never finishes, leaving its lock alone', async () => {
    const dir = target();

    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'pid'), '4242');
    writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
    let polls = 0;
    let shipped = 0;

    await expect(
      shipOnce(dir, async () => void shipped++, {
        isAlive: () => true,
        sleep: async () => void polls++,
        pollMilliseconds: 100,
        timeoutMilliseconds: 300,
      }),
    ).rejects.toThrow(/\.docs-ship\.lock \(or .*\.docs-ship\.lock\.takeover\) is held by another run/);
    expect(polls).toBe(3);
    expect(shipped).toBe(0);
    expect(readFileSync(join(lockOf(dir), 'pid'), 'utf8')).toBe('4242');
  });

  it("ships once when two waiters find the same dead lock and the first completes its takeover inside the second one's look", async () => {
    const dir = target();

    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'pid'), '4242');
    writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
    let shipping = 0;
    let shipped = 0;
    let peak = 0;
    const release = Promise.withResolvers<void>();
    const ship = async () => {
      shipped++;
      peak = Math.max(peak, ++shipping);
      await release.promise;
      writeFileSync(join(dir, 'docs/index.json'), '{}');
      shipping--;
    };
    let first: Promise<void> | undefined;
    let started = false;
    // The second waiter has judged the lock dead; before it acts, the first one takes the lock over and starts shipping.
    const secondAlive = (pid: number) => {
      if (pid === 4242 && !started) {
        started = true;
        first = shipOnce(dir, ship, { isAlive: (other) => other !== 4242, sleep: noWait });
      }

      return pid !== 4242;
    };
    const second = shipOnce(dir, ship, { isAlive: secondAlive, sleep: async () => release.resolve() });

    await second;
    await first;
    expect(shipped).toBe(1);
    expect(peak).toBe(1);
  });

  it('does not ship when docs/index.json appears while it waits for the lock', async () => {
    const dir = target();

    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'pid'), '4242');
    writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
    let shipped = 0;

    await shipOnce(dir, async () => void shipped++, {
      isAlive: () => {
        writeFileSync(join(dir, 'docs/index.json'), '{}');

        return false;
      },
      sleep: noWait,
    });
    expect(shipped).toBe(0);
  });

  it('treats a lock directory without a pid as live and ends at the timeout message', async () => {
    const dir = target();

    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'other'), 'tampered');
    const old = new Date(Date.now() - 60_000);

    utimesSync(lockOf(dir), old, old);
    let polls = 0;
    let shipped = 0;

    await expect(
      shipOnce(dir, async () => void shipped++, {
        sleep: async () => void polls++,
        pollMilliseconds: 100,
        timeoutMilliseconds: 200,
      }),
    ).rejects.toThrow(/held by another run/);
    expect(polls).toBe(2);
    expect(shipped).toBe(0);
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  it('writes the pid before the lock appears, and removes its temporary directory when the rename loses', async () => {
    const dir = target();
    const left = () => readdirSync(dir).filter((name) => name.includes('.new-'));
    // Won: the pid is inside the directory at the moment it is moved onto the lock path.
    let seen: string | undefined;

    await shipOnce(dir, async () => {}, {
      rename: (from, to) => {
        seen = readFileSync(join(from, 'pid'), 'utf8');
        renameSync(from, to);
      },
    });
    expect(seen).toBe(String(process.pid));
    expect(left()).toEqual([]);
    // Lost: a foreign lock with its pid appears just before the rename.
    let shipped = 0;
    let polls = 0;

    await expect(
      shipOnce(dir, async () => void shipped++, {
        isAlive: () => true,
        sleep: async () => void polls++,
        pollMilliseconds: 100,
        timeoutMilliseconds: 200,
        rename: (from, to) => {
          if (!existsSync(to)) {
            mkdirSync(to);
            writeFileSync(join(to, 'pid'), '4242');
            writeFileSync(join(to, 'identity'), lockIdentity());
          }

          renameSync(from, to);
        },
      }),
    ).rejects.toThrow(/held by another run/);
    expect(shipped).toBe(0);
    expect(polls).toBe(2);
    expect(left()).toEqual([]);
    expect(readFileSync(join(lockOf(dir), 'pid'), 'utf8')).toBe('4242');
  });

  it.each(['abc', '0', ''])('treats a pid file holding %j as live and ends at the timeout message', async (content) => {
    const dir = target();

    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'pid'), content);
    writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
    let shipped = 0;

    await expect(
      shipOnce(dir, async () => void shipped++, { isAlive: () => false, sleep: noWait, timeoutMilliseconds: 100 }),
    ).rejects.toThrow(/held by another run/);
    expect(shipped).toBe(0);
  });

  it('times out instead of spinning when the lock path is a dangling symlink', { timeout: 5_000 }, async () => {
    const dir = target();

    symlinkSync(join(dir, 'nowhere'), lockOf(dir));
    let polls = 0;
    let shipped = 0;

    await expect(
      shipOnce(dir, async () => void shipped++, {
        sleep: async () => void polls++,
        pollMilliseconds: 100,
        timeoutMilliseconds: 300,
      }),
    ).rejects.toThrow(/held by another run/);
    expect(polls).toBe(3);
    expect(shipped).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)('treats a pid file it cannot read as a live holder', { timeout: 5_000 }, async () => {
    const dir = target();

    mkdirSync(lockOf(dir));
    writeFileSync(join(lockOf(dir), 'pid'), '4242');
    writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
    chmodSync(join(lockOf(dir), 'pid'), 0o000);
    let polls = 0;
    let shipped = 0;

    try {
      await expect(
        shipOnce(dir, async () => void shipped++, {
          isAlive: () => false,
          sleep: async () => void polls++,
          pollMilliseconds: 100,
          timeoutMilliseconds: 200,
        }),
      ).rejects.toThrow(/held by another run/);
    } finally {
      chmodSync(join(lockOf(dir), 'pid'), 0o600);
    }

    expect(polls).toBe(2);
    expect(shipped).toBe(0);
  });

  it('does not delete the lock path in place: the release still ends cleanly when removing the lock directory itself would fail', async () => {
    const dir = target();
    const real = fs.rmSync;

    // What a rename onto the briefly empty lock directory does to the releaser's final rmdir.
    fs.rmSync = ((path: string, ...rest: [fs.RmOptions?]) => {
      if (path === lockOf(dir)) throw Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' });

      return real(path, ...rest);
    }) as typeof fs.rmSync;
    syncBuiltinESMExports();
    try {
      await shipOnce(dir, async () => {});
    } finally {
      fs.rmSync = real;
      syncBuiltinESMExports();
    }

    expect(existsSync(lockOf(dir))).toBe(false);
    expect(readdirSync(dir).filter((name) => name.includes('.gone-'))).toEqual([]);
  });

  it('leaves a lock alone that names another process when its own run ends', async () => {
    const dir = target();

    await shipOnce(dir, async () => writeFileSync(join(lockOf(dir), 'pid'), '4242'));
    expect(readFileSync(join(lockOf(dir), 'pid'), 'utf8')).toBe('4242');
  });

  it('asks the operating system by default: an ended child does not live, an unclear answer keeps the lock', async () => {
    const child = spawnSync(process.execPath, ['-e', '']);

    expect(child.pid).toBeGreaterThan(0);
    const probe = async (pid: number) => {
      const dir = target();

      mkdirSync(lockOf(dir));
      writeFileSync(join(lockOf(dir), 'pid'), String(pid));
      writeFileSync(join(lockOf(dir), 'identity'), lockIdentity());
      let shipped = 0;

      await shipOnce(dir, async () => void shipped++, { sleep: noWait, pollMilliseconds: 100, timeoutMilliseconds: 100 }).catch(
        () => {},
      );

      return shipped;
    };

    expect(await probe(child.pid)).toBe(1);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('invalid'), { code: 'EINVAL' });
    });

    try {
      expect(await probe(4242)).toBe(0);
    } finally {
      kill.mockRestore();
    }
  });
});

describe("shipOnce and a lock of another identity or with this process's pid", () => {
  const dir = () => tempDir('marmeon-docs-ship-lock-');
  const withLock = (path: string, pid: string, identity?: string) => {
    mkdirSync(join(path, '.docs-ship.lock'), { recursive: true });
    writeFileSync(join(path, '.docs-ship.lock', 'pid'), pid);
    if (identity !== undefined) writeFileSync(join(path, '.docs-ship.lock', 'identity'), identity);
  };
  const noSleep = async () => {};

  it("takes over a lock that names this process's own pid: the pid was reused, and this process holds nothing", async () => {
    const path = dir();

    mkdirSync(join(path, 'docs'));
    withLock(path, String(process.pid), lockIdentity());
    let shipped = 0;

    await shipOnce(path, async () => void shipped++, { sleep: noSleep, timeoutMilliseconds: 100 });
    expect(shipped).toBe(1);
    expect(existsSync(join(path, '.docs-ship.lock'))).toBe(false);
  });

  it('does not take over the lock of a call of this same process that still holds it', async () => {
    const path = dir();

    mkdirSync(join(path, 'docs'));
    let shipped = 0;
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const first = shipOnce(path, async () => {
      shipped++;
      entered.resolve();
      await release.promise;
      writeFileSync(join(path, 'docs/index.json'), '{}');
    });

    await entered.promise;
    let polls = 0;

    await shipOnce(path, async () => void shipped++, {
      sleep: async () => {
        if (++polls === 2) release.resolve();
      },
    });
    // A takeover would have shipped already, without waiting: let the first call end, then count.
    release.resolve();
    await first;
    expect(shipped).toBe(1);
    expect(polls).toBeGreaterThanOrEqual(2);
  });

  it('keeps the lock of another host or pid namespace as live even when its pid is gone, and names how to remove it', async () => {
    const path = dir();

    withLock(path, '999999', 'another-host|pid:[4026531836]');
    let shipped = 0;

    await expect(
      shipOnce(path, async () => void shipped++, { isAlive: () => false, sleep: noSleep, timeoutMilliseconds: 100 }),
    ).rejects.toThrow(
      new RegExp(
        `held by another run for more than 0\\.1 s — if its holder is gone, remove it: rm -r '${join(path, '.docs-ship.lock').replaceAll('.', '\\.')}' `,
      ),
    );
    expect(shipped).toBe(0);
    expect(readFileSync(join(path, '.docs-ship.lock', 'pid'), 'utf8')).toBe('999999');
  });

  it('quotes the paths of the command it suggests, so a space or a quote in the checkout cannot point it elsewhere', async () => {
    const path = join(dir(), "my checkout's copy");

    mkdirSync(path);
    withLock(path, '999999', 'another-host|');
    const lock = join(path, '.docs-ship.lock');
    const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

    await expect(
      shipOnce(path, async () => {}, { isAlive: () => false, sleep: noSleep, timeoutMilliseconds: 100 }),
    ).rejects.toThrow(`rm -r ${quoted(lock)} ${quoted(`${lock}.takeover`)}`);
  });

  it('keeps a lock without an identity line as live', async () => {
    const path = dir();

    withLock(path, '999999');
    let shipped = 0;

    await expect(
      shipOnce(path, async () => void shipped++, { isAlive: () => false, sleep: noSleep, timeoutMilliseconds: 100 }),
    ).rejects.toThrow(/held by another run/);
    expect(shipped).toBe(0);
  });

  it('writes its identity next to the pid, before the lock appears', async () => {
    const path = dir();
    let seen = '';

    await shipOnce(path, async () => void (seen = readFileSync(join(path, '.docs-ship.lock', 'identity'), 'utf8')), {
      sleep: noSleep,
    });
    expect(seen).toBe(lockIdentity());
  });

  it('reads the host by its first label and keeps the pid namespace', () => {
    const none = () => {
      throw new Error('no namespace');
    };

    expect(lockIdentity('a.fritz.box', none)).toBe(lockIdentity('a.local', none));
    expect(lockIdentity('a', none)).not.toBe(lockIdentity('b', none));
    expect(lockIdentity('a', () => 'pid:[1]')).not.toBe(lockIdentity('a', () => 'pid:[2]'));
  });
});

describe('shipDocs index.json', () => {
  it('writes a docs/index.json that parses, without leaving a temporary file', async () => {
    const { root, target } = repository();

    await shipDocs(root, target);
    expect(() => JSON.parse(read(target, 'docs/index.json').toString('utf8'))).not.toThrow();
    expect(tree(target)).not.toContain('index.json.tmp');
  });
});
