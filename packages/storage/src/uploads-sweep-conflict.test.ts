import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DiskOptions, StorageOptions } from './config.ts';
import { sweepConflict } from './storage.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const s3 = (extra: Partial<Extract<DiskOptions, { driver: 's3' }>> = {}): DiskOptions => ({
  driver: 's3',
  bucket: 'files',
  ...extra,
});

/** `uploads` plus the others, with `main` as the default disk — unless `main` is replaced. */
const storage = (disks: Record<string, DiskOptions>, standard = 'main'): StorageOptions => ({
  default: standard,
  disks: { main: { driver: 'memory' }, ...disks },
});

describe('uploads:prune does not sweep a disk that can share storage with another', () => {
  const root = '/app';

  it('the default disk is never swept', () => {
    expect(sweepConflict(storage({ uploads: { driver: 'memory' } }, 'uploads'), root, 'uploads')).toEqual({
      reason: 'it is the default disk',
    });
  });

  it('a disk of its own is swept', () => {
    const options = storage({
      uploads: { driver: 'local', root: 'storage/uploads' },
      other: { driver: 'local', root: 'storage/other' },
      remote: s3(),
      scratch: { driver: 'memory' },
    });

    expect(sweepConflict(options, root, 'uploads')).toBeUndefined();
  });

  describe('local disks', () => {
    it('another disk with the same root', () => {
      const options = storage({
        uploads: { driver: 'local', root: 'storage/uploads' },
        other: { driver: 'local', root: './storage/uploads/' },
      });

      expect(sweepConflict(options, root, 'uploads')).toMatchObject({ disk: 'other' });
    });

    it('another disk whose root is above the uploads root', () => {
      const options = storage({
        uploads: { driver: 'local', root: 'storage/app/uploads' },
        other: { driver: 'local', root: 'storage' },
      });

      expect(sweepConflict(options, root, 'uploads')).toMatchObject({ disk: 'other' });
    });

    it('another disk below the uploads root is no overlap: the sweep reads only the files in the root', () => {
      const options = storage({
        uploads: { driver: 'local', root: 'storage/uploads' },
        other: { driver: 'local', root: 'storage/uploads/nested' },
      });

      expect(sweepConflict(options, root, 'uploads')).toBeUndefined();
    });

    it('a sibling whose name starts like the uploads root is no overlap', () => {
      const options = storage({
        uploads: { driver: 'local', root: 'storage/up' },
        other: { driver: 'local', root: 'storage/uploads' },
      });

      expect(sweepConflict(options, root, 'uploads')).toBeUndefined();
    });

    it('a link to the uploads root counts as the same root', () => {
      const directory = tempDir('marmeon-sweep-conflict-');

      mkdirSync(join(directory, 'real'));
      symlinkSync(join(directory, 'real'), join(directory, 'link'));
      const options = storage({
        uploads: { driver: 'local', root: 'real' },
        other: { driver: 'local', root: 'link' },
      });

      expect(sweepConflict(options, directory, 'uploads')).toMatchObject({ disk: 'other' });
      rmSync(directory, { recursive: true, force: true });
    });

    it.skipIf(process.getuid?.() === 0)('a root that cannot be inspected (not ENOENT) is skipped, not trusted', () => {
      const directory = tempDir('marmeon-sweep-conflict-');
      const locked = join(directory, 'locked');

      mkdirSync(join(locked, 'x'), { recursive: true });
      chmodSync(locked, 0o000);

      try {
        const options = storage({
          uploads: { driver: 'local', root: 'uploads' },
          other: { driver: 'local', root: 'locked/x' },
        });

        expect(sweepConflict(options, directory, 'uploads')).toMatchObject({
          disk: 'other',
          reason: 'its storage cannot be compared with the disk',
          cause: expect.stringContaining('cannot be inspected'),
        });
      } finally {
        chmodSync(locked, 0o755);
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });

  describe('the same directory under another name', () => {
    /** Directories by path as `[device, inode]`: a path that is not listed is not there; equal pairs are one directory. */
    const ids = (numbers: Record<string, [number, number]>) => (path: string) => {
      const found = numbers[path];

      return found === undefined ? undefined : { dev: BigInt(found[0]), ino: BigInt(found[1]) };
    };
    const options = storage({
      uploads: { driver: 'local', root: 'storage/uploads' },
      other: { driver: 'local', root: 'STORAGE' },
    });

    it('a root with the device and inode of the uploads root, or of a parent of it, is a conflict', () => {
      expect(
        sweepConflict(options, root, 'uploads', ids({ '/app/storage/uploads': [1, 7], '/app/STORAGE': [1, 7] })),
      ).toMatchObject({ disk: 'other' });
      expect(sweepConflict(options, root, 'uploads', ids({ '/app/storage': [1, 9], '/app/STORAGE': [1, 9] }))).toMatchObject({
        disk: 'other',
      });
    });

    it('the parents of the real path of the uploads root count too, when it runs through a link', () => {
      const directory = tempDir('marmeon-sweep-conflict-');

      try {
        mkdirSync(join(directory, 'real'));
        symlinkSync(join(directory, 'real'), join(directory, 'link'));
        const linked = storage({
          uploads: { driver: 'local', root: 'link/uploads' },
          other: { driver: 'local', root: 'ALIAS' },
        });
        // Only the real chain (`<real directory>/real`) matches the alias; the path as written never does.
        const found = ids({ [join(realpathSync.native(directory), 'real')]: [1, 5], [join(directory, 'ALIAS')]: [1, 5] });

        expect(sweepConflict(linked, directory, 'uploads', found)).toMatchObject({ disk: 'other' });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('other directories are no conflict, and neither is a root that is not there', () => {
      expect(
        sweepConflict(options, root, 'uploads', ids({ '/app/storage/uploads': [1, 7], '/app/STORAGE': [1, 8] })),
      ).toBeUndefined();
      expect(sweepConflict(options, root, 'uploads', ids({ '/app/storage/uploads': [1, 7] }))).toBeUndefined();
    });

    it('the same inode on another device is another directory', () => {
      expect(
        sweepConflict(options, root, 'uploads', ids({ '/app/storage/uploads': [1, 7], '/app/STORAGE': [2, 7] })),
      ).toBeUndefined();
    });

    it('an error other than a missing path is a conflict, and so is an inode of 0', () => {
      const denied = () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      };
      const missing = () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      };
      const unknownInode = (path: string) =>
        path === '/app/STORAGE' ? { dev: 1n, ino: 0n } : { dev: 1n, ino: BigInt(path.length) };

      expect(sweepConflict(options, root, 'uploads', denied)).toMatchObject({ disk: 'other', cause: 'permission denied' });
      expect(sweepConflict(options, root, 'uploads', missing)).toBeUndefined();
      expect(sweepConflict(options, root, 'uploads', unknownInode)).toMatchObject({
        disk: 'other',
        cause: expect.stringContaining('inode'),
      });
    });
  });

  describe('S3 disks', () => {
    it.each([
      ['the same prefix', 'uploads', 'uploads'],
      ['a prefix above', 'app/uploads', 'app'],
      ['the whole bucket', 'uploads', undefined],
    ])('one bucket and %s', (_name, uploadsRoot, otherRoot) => {
      const options = storage({ uploads: s3({ root: uploadsRoot }), other: s3({ root: otherRoot }) });

      expect(sweepConflict(options, root, 'uploads')).toMatchObject({ disk: 'other' });
    });

    it('endpoints compare without a trailing slash', () => {
      const options = storage({
        uploads: s3({ endpoint: 'http://store.test/', root: 'uploads' }),
        other: s3({ endpoint: 'http://store.test', root: 'uploads' }),
      });

      expect(sweepConflict(options, root, 'uploads')).toMatchObject({ disk: 'other' });
    });

    it.each([
      ['another bucket', s3({ bucket: 'elsewhere', root: 'uploads' })],
      ['a prefix below the uploads prefix', s3({ root: 'uploads/nested' })],
      ['a sibling prefix that starts alike', s3({ root: 'upload' })],
    ])('%s is no overlap', (_name, other) => {
      const options = storage({ uploads: s3({ root: 'uploads' }), other });

      expect(sweepConflict(options, root, 'uploads')).toBeUndefined();
    });

    it.each([
      ['no endpoint and an AWS URL', undefined, 'https://s3.us-east-1.amazonaws.com'],
      ['another host', 'http://store.test', 'http://other.test'],
      ['a port written out', 'https://store.test', 'https://STORE.test:443'],
    ])('one bucket name is a conflict whatever the endpoints say: %s', (_name, first, second) => {
      const options = storage({
        uploads: s3({ endpoint: first, root: 'uploads' }),
        other: s3({ endpoint: second, root: 'uploads' }),
      });

      expect(sweepConflict(options, root, 'uploads')).toMatchObject({ disk: 'other' });
    });

    it('a bucket that is not set cannot be compared', () => {
      const options = storage({ uploads: s3({ bucket: undefined }), other: s3() });

      expect(sweepConflict(options, root, 'uploads')).toMatchObject({ disk: 'other' });
    });
  });

  describe('custom drivers', () => {
    const custom = { driver: 'gcs', bucket: 'files' } as unknown as DiskOptions;

    it('another disk of a custom driver cannot be compared', () => {
      const options = storage({ uploads: { driver: 'local', root: 'storage/uploads' }, other: custom });

      expect(sweepConflict(options, root, 'uploads')).toMatchObject({ disk: 'other' });
    });

    it('an uploads disk of a custom driver cannot be compared', () => {
      expect(sweepConflict(storage({ uploads: custom }), root, 'uploads')).toMatchObject({
        reason: expect.stringContaining('cannot be compared'),
      });
    });
  });
});
