/// <reference types="node" />
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  run?: string;
  if?: string;
  'continue-on-error'?: boolean;
  env?: Record<string, string>;
}

interface Job {
  if?: string;
  needs?: string[];
  steps: Step[];
}

const workflowFile = new URL('../../.github/workflows/plugin-api-branch-gate.yml', import.meta.url);
const branch = parse(readFileSync(workflowFile, 'utf8')) as {
  on: { push: { branches: string[] }; workflow_dispatch?: unknown };
  jobs: Record<string, Job>;
  env: Record<string, string>;
};
const pack = /^npm run pack\b/m;
const stand = /^npm run test:e2e\b/m;
const standAssets = /SP_TELOS_E2E_WEB_DIR=%s/;
const reportCheck =
  /^jq -es -f scripts\/validate-browser-report\.jq "\$PLAYWRIGHT_JSON_OUTPUT_FILE"(?: |$)/m;

function checkRequiredStep(job: Job, command: RegExp): Step {
  const step = job.steps.find((candidate) => command.test(candidate.run ?? ''));
  expect(step, `Missing required command ${command.source}`).toBeDefined();
  expect(step?.['continue-on-error'] ?? false).toBe(false);
  expect(step?.if).toBeUndefined();
  return step!;
}

it('routes pushes and manual runs on the assistant workflow branch to all three jobs', () => {
  const ref = "github.ref == 'refs/heads/codex/assistant-workflow'";
  expect(branch.on.push.branches).toEqual(['codex/assistant-workflow']);
  expect(branch.on).toHaveProperty('workflow_dispatch');
  expect(branch.env.FORK_SHA).toBe('c1bf29b4c121330aea2f449c356758364f4cefa7');
  expect(branch.env.PACKAGE_VERSION).toBe('20.0.0-fork.11');
  expect(branch.jobs['package-types']?.if).toBe(ref);
  expect(branch.jobs['fork-web']?.if).toBe(ref);
  expect(branch.jobs['branch-gate']?.if).toBe(`always() && ${ref}`);
});

it('runs the branch stand with the verified fork and the ZIP from this job', () => {
  const job = branch.jobs['branch-gate']!;
  expect(job.needs).toEqual(expect.arrayContaining(['package-types', 'fork-web']));
  const webJob = branch.jobs['fork-web']!;
  expect(webJob.steps).toContainEqual(
    expect.objectContaining({
      uses: expect.stringMatching(/^actions\/checkout@/),
      with: {
        repository: 'daniilmann/super-productivity',
        ref: '${{ env.FORK_SHA }}',
        'persist-credentials': false,
      },
    }),
  );
  const buildWeb = /^GITHUB_SHA="\$fork_head" npm run buildFrontend:prodWeb\b/m;
  const webScript = checkRequiredStep(webJob, buildWeb).run!;
  const forkCheck = webScript.indexOf('[[ "$fork_head" == "$FORK_SHA" ]]');
  const install = webScript.search(/^npm ci$/m);
  expect(forkCheck).toBeGreaterThanOrEqual(0);
  expect(install).toBeGreaterThan(forkCheck);
  expect(install).toBeLessThan(webScript.search(/^node fork\/apply-identity\.mjs\b/m));
  expect(
    webScript.search(/^git diff --exit-code "\$fork_head" -- package-lock\.json$/m),
  ).toBeGreaterThan(webScript.search(buildWeb));
  const steps = job.steps;
  const packStep = checkRequiredStep(job, pack);
  const standStep = checkRequiredStep(job, stand);
  const verifyStep = checkRequiredStep(job, standAssets);
  expect(steps.indexOf(packStep)).toBeLessThan(steps.indexOf(verifyStep));
  expect(steps.indexOf(verifyStep)).toBeLessThan(steps.indexOf(standStep));
  expect(standStep.run?.search(reportCheck)).toBeGreaterThan(standStep.run?.search(stand) ?? -1);
  expect(verifyStep.env).toMatchObject({
    WEB_FORK_SHA: '${{ needs.fork-web.outputs.fork-sha }}',
    WEB_SHA256: '${{ needs.fork-web.outputs.web-sha256 }}',
    ZIP_SHA256: '${{ steps.zip.outputs.sha256 }}',
  });
  expect(steps.slice(0, steps.indexOf(verifyStep))).toContainEqual(
    expect.objectContaining({
      uses: expect.stringMatching(/^actions\/download-artifact@/),
      with: {
        'artifact-ids': '${{ needs.fork-web.outputs.artifact-id }}',
        path: '${{ runner.temp }}/stand-fork',
      },
    }),
  );
});

it('rejects a mismatched fork SHA or digest before exporting either stand input', () => {
  const job = branch.jobs['branch-gate']!;
  const script = checkRequiredStep(job, standAssets).run!;
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'sp-telos-branch-assets-'));
  try {
    const fork = join(directory, 'stand-fork');
    const web = join(fork, 'superProductivityTelos-web.zip');
    const plugin = join(directory, 'sp-telos.zip');
    const githubEnv = join(directory, 'github-env');
    writeFileSync(join(directory, 'index.html'), '<html>fixture</html>');
    writeFileSync(join(directory, 'manifest.json'), '{"id":"sp-telos"}');
    mkdirSync(fork);
    execFileSync('/usr/bin/zip', ['-q', web, 'index.html'], { cwd: directory });
    execFileSync('/usr/bin/zip', ['-q', plugin, 'manifest.json'], { cwd: directory });
    const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    const sha = '1'.repeat(40);
    const env = {
      PATH: process.env.PATH,
      RUNNER_TEMP: directory,
      GITHUB_ENV: githubEnv,
      GITHUB_STEP_SUMMARY: join(directory, 'summary'),
      GITHUB_RUN_ID: '123',
      GITHUB_SHA: '2'.repeat(40),
      FORK_SHA: sha,
      PACKED_SHA: sha,
      WEB_FORK_SHA: sha,
      WEB_ARTIFACT_ID: '3',
      WEB_SHA256: digest(web),
      ZIP_SHA256: digest(plugin),
    };
    for (const patch of [
      { WEB_FORK_SHA: '0'.repeat(40) },
      { PACKED_SHA: '0'.repeat(40) },
      { WEB_SHA256: '0'.repeat(64) },
      { ZIP_SHA256: '0'.repeat(64) },
      {},
    ]) {
      writeFileSync(githubEnv, '');
      const result = spawnSync('/bin/bash', ['-c', script], {
        cwd: directory,
        env: { ...env, ...patch },
        encoding: 'utf8',
        timeout: 5000,
      });
      const matches = Object.keys(patch).length === 0;
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(matches ? 0 : 1);
      expect(readFileSync(githubEnv, 'utf8')).toBe(
        matches
          ? `SP_TELOS_E2E_WEB_DIR=${join(directory, 'fork-web')}\nSP_TELOS_E2E_PLUGIN_ZIP=${plugin}\n`
          : '',
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
