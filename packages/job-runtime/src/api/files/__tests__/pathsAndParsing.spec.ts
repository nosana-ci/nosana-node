import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { describe, expect, it } from 'vitest';

import {
  assertDownloadablePath,
  assertMutablePath,
  normalizeContainerPath,
} from '../containerPath.js';
import {
  formatContentDisposition,
  resolveInlineContentType,
} from '../downloadHeaders.js';
import {
  mapDockerChangeKind,
  parseGoFileMode,
  parsePosixMode,
} from '../fileMode.js';
import {
  LIST_DIRECTORY_SCRIPT,
  parseDirectoryListing,
} from '../parseListing.js';

const execFileAsync = promisify(execFile);

describe('container file path and mode helpers', () => {
  it('normalizes valid absolute POSIX paths and rejects unsafe ones', () => {
    expect(normalizeContainerPath('/')).toBe('/');
    expect(normalizeContainerPath('/app/logs/')).toBe('/app/logs');
    expect(normalizeContainerPath('/app/a/../b/./c')).toBe('/app/b/c');

    expect(() => normalizeContainerPath('')).toThrow('Expected non-empty path');
    expect(() => normalizeContainerPath('relative/path')).toThrow(
      'must be an absolute path',
    );
    expect(() => normalizeContainerPath('/app/\0bad')).toThrow('NUL byte');
    expect(() => normalizeContainerPath(`/${'a'.repeat(5000)}`)).toThrow(
      'maximum length',
    );
  });

  it('blocks mutations and downloads on protected/virtual paths', () => {
    expect(() => assertMutablePath('/', 'delete')).toThrow("Cannot delete root directory '/'");
    expect(() => assertMutablePath('/proc', 'delete')).toThrow('virtual filesystem');
    expect(() => assertMutablePath('/proc/1/mem', 'delete')).toThrow('virtual filesystem');
    expect(() => assertMutablePath('/sys/kernel', 'upload to')).toThrow('virtual filesystem');
    expect(() => assertMutablePath('/dev/null', 'move')).toThrow('virtual filesystem');
    expect(() => assertMutablePath('/app/dev/data', 'delete')).not.toThrow();

    expect(() => assertDownloadablePath('/dev/zero')).toThrow('virtual filesystem');
    expect(() => assertDownloadablePath('/proc/kcore')).toThrow('virtual filesystem');
    expect(() => assertDownloadablePath('/')).not.toThrow();
  });

  it('decodes Go fs.FileMode and POSIX st_mode values accurately', () => {
    expect(parseGoFileMode(0o644)).toEqual({
      type: 'file',
      mode: '0644',
      isSpecial: false,
    });
    expect(parseGoFileMode(0x80000000 | 0o755)).toEqual({
      type: 'directory',
      mode: '0755',
      isSpecial: false,
    });
    expect(parseGoFileMode(0x08000000 | 0o777)).toEqual({
      type: 'symlink',
      mode: '0777',
      isSpecial: false,
    });
    expect(parseGoFileMode(0x02000000 | 0o600)).toEqual({
      type: 'other',
      mode: '0600',
      isSpecial: true,
    });
    expect(parseGoFileMode(0x00800000 | 0o755)).toEqual({
      type: 'file',
      mode: '4755',
      isSpecial: false,
    });

    expect(parsePosixMode(0o100644)).toEqual({ type: 'file', mode: '0644' });
    expect(parsePosixMode(0o040755)).toEqual({ type: 'directory', mode: '0755' });
    expect(parsePosixMode(0o120777)).toEqual({ type: 'symlink', mode: '0777' });
    expect(parsePosixMode(0o010600)).toEqual({ type: 'other', mode: '0600' });
  });

  it('maps Docker change kinds, safe inline MIME types, and Content-Disposition', () => {
    expect(mapDockerChangeKind(0)).toBe('modified');
    expect(mapDockerChangeKind(1)).toBe('added');
    expect(mapDockerChangeKind(2)).toBe('deleted');
    expect(mapDockerChangeKind(9)).toBeNull();

    expect(resolveInlineContentType('config.json')).toBe(
      'application/json; charset=utf-8',
    );
    expect(resolveInlineContentType('chart.png')).toBe('image/png');
    // HTML and SVG must render as plain text on the Job API origin.
    expect(resolveInlineContentType('index.html')).toBe(
      'text/plain; charset=utf-8',
    );
    expect(resolveInlineContentType('diagram.svg')).toBe(
      'text/plain; charset=utf-8',
    );
    expect(resolveInlineContentType('weights.safetensors')).toBe(
      'application/octet-stream',
    );

    expect(formatContentDisposition("report 'a' (1)*\r\n.txt")).toBe(
      `attachment; filename="report 'a' (1)*__.txt"; filename*=UTF-8''report%20%27a%27%20%281%29%2A%0D%0A.txt`,
    );
    expect(formatContentDisposition('app.log', 'inline')).toBe(
      `inline; filename="app.log"; filename*=UTF-8''app.log`,
    );
  });
});

describe('LIST_DIRECTORY_SCRIPT + parseDirectoryListing (real /bin/sh)', () => {
  it('lists dotfiles, spaces, quotes, leading dashes, symlinks, and newlines losslessly', async () => {
    const tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'nosana-list-test-'),
    );
    try {
      await fs.promises.mkdir(path.join(tmpDir, 'subdir'));
      await fs.promises.writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n');
      await fs.promises.writeFile(path.join(tmpDir, 'hello world.txt'), 'abc');
      await fs.promises.writeFile(path.join(tmpDir, '-weird "file"'), '12345');
      await fs.promises.writeFile(path.join(tmpDir, 'line1\nline2.log'), 'x');
      await fs.promises.symlink('./.env', path.join(tmpDir, 'link-to-env'));
      await fs.promises.symlink('./subdir', path.join(tmpDir, 'link-to-dir'));
      await fs.promises.symlink('/nonexistent', path.join(tmpDir, 'broken-link'));

      const { stdout } = await execFileAsync(
        '/bin/sh',
        ['-c', LIST_DIRECTORY_SCRIPT, '--', tmpDir, '100'],
        { encoding: 'buffer' },
      );

      const result = parseDirectoryListing(stdout, '/workspace');
      expect(result.truncated).toBe(false);
      expect(result.path).toBe('/workspace');

      // Directories sorted first.
      expect(result.entries[0]).toMatchObject({
        name: 'subdir',
        path: '/workspace/subdir',
        type: 'directory',
      });

      const byName = new Map(result.entries.map((e) => [e.name, e]));
      expect(byName.get('.env')).toMatchObject({
        type: 'file',
        size: 9,
      });
      expect(byName.get('hello world.txt')).toMatchObject({
        type: 'file',
        size: 3,
      });
      expect(byName.get('-weird "file"')).toMatchObject({
        type: 'file',
        size: 5,
      });
      expect(byName.get('line1\nline2.log')).toMatchObject({
        type: 'file',
        size: 1,
      });
      expect(byName.get('link-to-env')).toMatchObject({
        type: 'symlink',
        symlinkTarget: './.env',
        symlinkTargetType: 'file',
      });
      expect(byName.get('link-to-dir')).toMatchObject({
        type: 'symlink',
        symlinkTarget: './subdir',
        symlinkTargetType: 'directory',
      });
      expect(byName.get('broken-link')).toMatchObject({
        type: 'symlink',
        symlinkTarget: '/nonexistent',
        symlinkTargetType: 'broken',
      });
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('truncates cleanly when directory exceeds limit and handles empty/missing/file paths', async () => {
    const tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'nosana-list-trunc-'),
    );
    try {
      const emptyDir = path.join(tmpDir, 'empty');
      await fs.promises.mkdir(emptyDir);
      const emptyRun = await execFileAsync(
        '/bin/sh',
        ['-c', LIST_DIRECTORY_SCRIPT, '--', emptyDir, '10'],
        { encoding: 'buffer' },
      );
      expect(parseDirectoryListing(emptyRun.stdout, '/empty')).toEqual({
        path: '/empty',
        entries: [],
        truncated: false,
      });

      for (let i = 0; i < 5; i++) {
        await fs.promises.writeFile(path.join(tmpDir, `f${i}.txt`), 'x');
      }
      const truncRun = await execFileAsync(
        '/bin/sh',
        ['-c', LIST_DIRECTORY_SCRIPT, '--', tmpDir, '3'],
        { encoding: 'buffer' },
      );
      const truncated = parseDirectoryListing(truncRun.stdout, '/app', 3);
      expect(truncated.truncated).toBe(true);
      expect(truncated.entries).toHaveLength(3);

      const notDirRun = await execFileAsync(
        '/bin/sh',
        ['-c', LIST_DIRECTORY_SCRIPT, '--', path.join(tmpDir, 'f0.txt'), '10'],
        { encoding: 'buffer' },
      );
      expect(() => parseDirectoryListing(notDirRun.stdout, '/app/f0.txt')).toThrow(
        'Not a directory',
      );

      const missingRun = await execFileAsync(
        '/bin/sh',
        ['-c', LIST_DIRECTORY_SCRIPT, '--', path.join(tmpDir, 'nope'), '10'],
        { encoding: 'buffer' },
      );
      expect(() => parseDirectoryListing(missingRun.stdout, '/app/nope')).toThrow(
        'Path not found',
      );
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses fallback records with symlink target kinds when stat is unavailable', () => {
    const raw = Buffer.from(
      'F\0d -\0src\0\0F\0l d\0latest\0./v2\0F\0f -\0README.md\0\0',
    );
    expect(parseDirectoryListing(raw, '/')).toEqual({
      path: '/',
      truncated: false,
      entries: [
        {
          name: 'src',
          path: '/src',
          type: 'directory',
          size: 0,
          mode: '0000',
          mtime: null,
        },
        {
          name: 'latest',
          path: '/latest',
          type: 'symlink',
          size: 0,
          mode: '0000',
          mtime: null,
          symlinkTarget: './v2',
          symlinkTargetType: 'directory',
        },
        {
          name: 'README.md',
          path: '/README.md',
          type: 'file',
          size: 0,
          mode: '0000',
          mtime: null,
        },
      ],
    });
  });
});
