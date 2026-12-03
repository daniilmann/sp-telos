import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ZIP_FILES } from '../../scripts/bundle-checks.mjs';

describe('pack', () => {
  it('produces identical ZIP bytes for identical contents regardless of file metadata and timezone', () => {
    expect(ZIP_FILES).toEqual([
      'manifest.json',
      'plugin.js',
      'index.html',
      'assistant.html',
      'assistant/ui.js',
      'LICENSE',
      'THIRD_PARTY_NOTICES.txt',
    ]);
    const root = mkdtempSync(join(tmpdir(), 'sp-telos-pack-'));
    try {
      mkdirSync(join(root, 'scripts'));
      mkdirSync(join(root, 'server'));
      mkdirSync(join(root, 'dist', 'assistant'), { recursive: true });
      for (const script of ['pack.mjs', 'bundle-checks.mjs']) {
        copyFileSync(resolve('scripts', script), join(root, 'scripts', script));
      }
      symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
      writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.1.0' }));
      writeFileSync(join(root, 'server', 'supersync-image'), 'example/image:v20.0.0\n');
      for (const file of ZIP_FILES) {
        const path = join(root, 'dist', file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(
          path,
          file === 'manifest.json'
            ? JSON.stringify({ id: 'sp-telos', version: '0.1.0', minSupVersion: '20.0.0' })
            : `fixture ${file}\n`,
        );
      }
      const pack = (timezone: string, mode: number, date: Date, zipopt = '') => {
        for (const file of ZIP_FILES) {
          const path = join(root, 'dist', file);
          chmodSync(path, mode);
          utimesSync(path, date, date);
        }
        const env = { ...process.env, TZ: timezone, GITHUB_REF_TYPE: '', ZIP: '', ZIPOPT: zipopt };
        execFileSync(process.execPath, [join(root, 'scripts', 'pack.mjs')], { env });
        return readFileSync(join(root, 'sp-telos.zip'));
      };
      const first = pack('America/Los_Angeles', 0o755, new Date('2022-05-01T12:34:56Z'));
      const second = pack('Asia/Tokyo', 0o600, new Date('2024-09-10T01:02:04Z'), '-0');
      expect(second.equals(first)).toBe(true);
      writeFileSync(join(root, 'dist', 'assistant', 'ui.js'), 'changed content\n');
      expect(pack('UTC', 0o644, new Date('2022-05-01T12:34:56Z')).equals(first)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
