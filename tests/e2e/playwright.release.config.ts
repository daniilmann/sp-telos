import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';
import base from './playwright.config';

const manifest = JSON.parse(
  execFileSync('/bin/bash', ['-c', 'jq -n -f scripts/validate-browser-report.jq'], {
    env: { ...process.env, BROWSER_REPORT_MODE: 'manifest' },
    encoding: 'utf8',
  }),
) as [string, string[]][];
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export default defineConfig(base, {
  testMatch: [...new Set(manifest.map(([file]) => file))],
  grep: new RegExp(
    manifest
      .map(([file, titles]) => `${escape(file)}.*${titles.map(escape).join('.*')}$`)
      .join('|'),
  ),
});
