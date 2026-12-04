/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  completedBrowserReport,
  finalCandidateScenarios,
  historicalScenarios,
  quarterReviewFile,
  quarterReviewTitles,
  reportChanges,
  type BrowserReport,
  type ScenarioList,
} from './release-gate-scenarios.fixture';

interface Step {
  uses?: string;
  run?: string;
  if?: string | boolean;
  'continue-on-error'?: boolean | string;
  'working-directory'?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}

interface Job extends Step {
  name?: string;
  needs?: string | string[];
  permissions?: Permissions;
  steps?: Step[];
}

type Permissions = string | Record<string, string>;

interface Workflow {
  permissions?: Permissions;
  jobs: Record<string, Job>;
}

function read(path: string): string {
  return readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
}

function workflow(file: string): Workflow {
  return parse(read('.github/workflows/' + file)) as Workflow;
}

const gate = workflow('gate.yml');
const jobs = Object.entries(gate.jobs);
const pack = /^npm run pack\b/m;
const stand = /^npm run test:e2e\b/m;
const audit = /^npm audit --omit=dev --audit-level=high\b/m;

function runs(job: Job, command: RegExp): boolean {
  return (job.steps ?? []).some((step) => command.test(step.run ?? ''));
}

function canWriteContents(permissions: Permissions | undefined): boolean {
  return (
    permissions === 'write-all' ||
    (typeof permissions === 'object' && permissions.contents === 'write')
  );
}

function publishes(step: Step): boolean {
  return (
    /\bgh\s+release\s+(?:create|upload)\b/.test(step.run ?? '') ||
    /(?:action-gh-release|actions\/create-release)@/.test(step.uses ?? '')
  );
}

function publishers(): [string, Job][] {
  const candidates = jobs.filter(
    ([, job]) => canWriteContents(job.permissions) || (job.steps ?? []).some(publishes),
  );
  expect(candidates.length, 'gate.yml must define a release publication job').toBeGreaterThan(0);
  return candidates;
}

function needs(job: Job): string[] {
  return typeof job.needs === 'string' ? [job.needs] : (job.needs ?? []);
}

// Check the mandatory conjuncts of the job's actual expression. A disjunction
// cannot establish a mandatory check with this restricted form.
function conjuncts(condition: Job['if']): string[] {
  if (typeof condition !== 'string' || condition.includes('||')) return [];
  const terms = condition
    .replace(/\s/g, '')
    .replace(/^\$\{\{|\}\}$/g, '')
    .split('&&');
  if (terms.some((term) => term.split('(').length !== term.split(')').length)) return [];
  return terms.map((term) => {
    while (term.startsWith('(') && term.endsWith(')')) term = term.slice(1, -1);
    return term;
  });
}

function requiresSuccess(job: Job, dependency: string): boolean {
  const condition = String(job.if ?? '');
  // Actions supplies success() unless the expression uses a status function.
  if (!/\b(?:always|cancelled|failure|success)\s*\(/i.test(condition)) return true;
  const terms = conjuncts(job.if);
  return terms.includes('success()') || terms.includes(`needs.${dependency}.result=='success'`);
}

function mandatoryJobs(job: Job, visited = new Set<string>()): Set<string> {
  for (const id of needs(job)) {
    const dependency = gate.jobs[id];
    expect(dependency, `Missing dependency job: ${id}`).toBeDefined();
    if (!dependency || visited.has(id) || !requiresSuccess(job, id)) continue;
    expect(dependency['continue-on-error'] ?? false, id).toBe(false);
    visited.add(id);
    mandatoryJobs(dependency, visited);
  }
  return visited;
}

function checkRequiredStep(job: Job, command: RegExp): Step | undefined {
  const step = job.steps?.find((candidate) => command.test(candidate.run ?? ''));
  expect(step, `Missing required command ${command.source}`).toBeDefined();
  expect(step?.['continue-on-error'] ?? false).toBe(false);
  expect([undefined, true, 'success()', '${{ success() }}']).toContain(step?.if);
  return step;
}

function checkCandidateCheckout(job: Job): void {
  const checkouts = (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@'));
  expect(checkouts.length).toBeGreaterThan(0);
  for (const step of checkouts) {
    if (step.with?.path) continue;
    expect([undefined, '${{ github.repository }}']).toContain(step.with?.repository);
    expect([undefined, '${{ github.sha }}']).toContain(step.with?.ref);
  }
  expect(checkouts.some((step) => !step.with?.path)).toBe(true);
}

it('ordinary plugin tag requires stand audit and zip before publication', () => {
  for (const [id, publication] of publishers()) {
    const mandatory = mandatoryJobs(publication);
    expect(
      jobs.some(([candidate, job]) => mandatory.has(candidate) && job.name === 'Fast gate'),
      `${id} must require a successful Fast gate`,
    ).toBe(true);
    for (const command of [stand, audit, pack]) {
      // A mandatory needs edge blocks failure, skipped, and cancelled results.
      const required = jobs.find(
        ([candidate, job]) => mandatory.has(candidate) && runs(job, command),
      );
      expect(required, `${id} must require successful ${command.source}`).toBeDefined();
      if (!required) continue;
      checkRequiredStep(required[1], command);
      if (command === pack) checkCandidateCheckout(required[1]);
    }
    const releaseStep = publication.steps?.find(publishes);
    expect(releaseStep, `${id} must publish the gated ZIP`).toBeDefined();
    const target = releaseStep?.with?.target_commitish;
    if (target !== '${{ github.sha }}') {
      expect(releaseStep?.run).toMatch(
        /--target(?:=|\s+)["']?(?:\$\{?GITHUB_SHA\}?|\$\{\{\s*github\.sha\s*\}\})/,
      );
    }
  }
});

const {
  original: browserScenarios,
  candidate: candidateScenarios,
  published: publishedScenarios,
  firstQuarterCandidate: firstQuarterScenarios,
} = historicalScenarios;
const journalSuite = 'journal-entries.spec.ts';
const liveBrowserScenarios = {
  ...finalCandidateScenarios,
  'weekly-task-overview.spec.ts': [
    'shows the week and return date with the right certainty (confirmed)',
    'shows the week and return date with the right certainty (localEstimate)',
    'shows the week and return date with the right certainty (crossesWeekBoundary)',
    'advances the open overview at the cutoff (fresh first read)',
    'advances the open overview at the cutoff (stale first read)',
    'advances the open overview at the cutoff (error first read)',
  ],
  [journalSuite]: [
    'Create a journal entry and read it on a second client',
    'Keep a journal reference through archive and backup import',
    'Recover journal input without assistant access',
  ],
};

function validateBrowserReport(
  report: ReturnType<typeof completedBrowserReport>,
  scenarios: ScenarioList | 'live' = browserScenarios,
) {
  const sharedPath = 'scripts/validate-browser-report.jq';
  if (scenarios === 'live') {
    const command =
      /^jq -es -f scripts\/validate-browser-report\.jq "\$PLAYWRIGHT_JSON_OUTPUT_FILE"(?: |$)/m;
    const releaseStep = checkRequiredStep(gate.jobs.browser!, stand)?.run ?? '';
    expect(releaseStep.search(command)).toBeGreaterThan(releaseStep.search(stand));
    expect(runs(workflow('plugin-api-branch-gate.yml').jobs['branch-gate']!, command)).toBe(true);
  }

  const directory = mkdtempSync(join(tmpdir(), 'sp-telos-release-report-'));
  try {
    let validatorFile = fileURLToPath(new URL('../../' + sharedPath, import.meta.url));
    if (scenarios !== 'live') {
      // Replay the historical list with the same predicate as the live gate.
      const requiredList = `def required_scenarios: ${JSON.stringify(scenarios)}`;
      const listPattern = /def required_scenarios:\s*\{[^}]+\}/;
      validatorFile = join(directory, 'historical-report.jq');
      writeFileSync(validatorFile, read(sharedPath).replace(listPattern, requiredList));
    }
    const result = spawnSync('/bin/bash', ['-c', 'jq -es -f "$1"', 'jq', validatorFile], {
      env: { PATH: process.env.PATH },
      input: JSON.stringify(report),
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it('accepts the report with all twelve required browser scenarios passed', () => {
  const result = validateBrowserReport(completedBrowserReport());
  expect(result.status, result.stderr).toBe(0);
});

it.each(Object.values(browserScenarios).flat())('rejects a report missing %s', (title) => {
  const report = completedBrowserReport();
  for (const suite of report.suites)
    suite.specs = suite.specs.filter((spec) => spec.title !== title);
  const result = validateBrowserReport(report);
  expect(result.status, result.stderr).toBeGreaterThan(0);
});

it('rejects a twelve-entry report with a repeated scenario and a missing scenario', () => {
  const report = completedBrowserReport();
  const specs = report.suites[1]!.specs;
  specs[0] = structuredClone(specs[1]!);
  const result = validateBrowserReport(report);
  expect(result.status, result.stderr).toBeGreaterThan(0);
});

it.each([
  ['skipped', 'skipped', 'skipped', [{ status: 'skipped' }]],
  ['cancelled', 'passed', 'skipped', [{ status: 'interrupted' }]],
  ['failed', 'passed', 'unexpected', [{ status: 'failed' }]],
  ['never started', 'passed', 'skipped', []],
] as const)(
  'rejects a report with a %s required scenario',
  (_name, expectedStatus, status, results) => {
    const report = completedBrowserReport();
    const spec = report.suites[1]!.specs[0]!;
    spec.ok = status === 'skipped';
    spec.tests = [{ expectedStatus, status, results: [...results] }];
    const result = validateBrowserReport(report);
    expect(result.status, result.stderr).toBeGreaterThan(0);
  },
);

const candidateReport = () => completedBrowserReport(candidateScenarios);

it('accepts the candidate report with all nineteen required browser scenarios passed once', () => {
  const report = candidateReport();
  expect(report.suites.flatMap(({ specs }) => specs)).toHaveLength(19);
  expect(validateBrowserReport(report, browserScenarios).status).toBe(1);
  const result = validateBrowserReport(report, candidateScenarios);
  expect(result.status, result.stderr).toBe(0);
});

const changes = Object.keys(reportChanges) as (keyof typeof reportChanges)[];
function changeReport(
  report: BrowserReport,
  file: string,
  change: keyof typeof reportChanges,
  title?: string,
) {
  const suite = report.suites.find((entry) => entry.file === file)!;
  if (title === undefined) {
    suite.specs = reportChanges[change](suite.specs);
  } else {
    const index = suite.specs.findIndex((spec) => spec.title === title);
    expect(index, `${file}: ${title}`).toBeGreaterThanOrEqual(0);
    suite.specs.splice(index, 1, ...reportChanges[change]([suite.specs[index]!]));
  }
  return report;
}

it.each(changes)('rejects a candidate report with a %s scenario', (change) => {
  const report = changeReport(candidateReport(), 'initiative-task-links.spec.ts', change);
  const result = validateBrowserReport(report, candidateScenarios);
  expect(result.status, result.stderr).toBe(1);
});

it('requires all twenty-one browser scenarios to pass on their first attempt', () => {
  const file = 'kr-values.spec.ts';
  const report = completedBrowserReport(publishedScenarios);
  expect(report.suites.flatMap(({ specs }) => specs)).toHaveLength(21);
  const result = validateBrowserReport(report, publishedScenarios);
  expect(result.status, result.stderr).toBe(0);
  for (const change of changes) {
    const invalid = changeReport(structuredClone(report), file, change);
    const result = validateBrowserReport(invalid, publishedScenarios);
    expect(result.status, `${change}: ${result.stderr}`).toBe(1);
  }
});

it('requires all twenty-two browser scenarios for the first quarter review candidate', () => {
  const report = completedBrowserReport(firstQuarterScenarios);
  expect(report.suites.flatMap(({ specs }) => specs)).toHaveLength(22);
  const complete = validateBrowserReport(report, firstQuarterScenarios);
  expect(complete.status, complete.stderr).toBe(0);

  const withoutQuarterClose = validateBrowserReport(
    completedBrowserReport(publishedScenarios),
    firstQuarterScenarios,
  );
  expect(withoutQuarterClose.status, withoutQuarterClose.stderr).toBe(1);
});

it('requires all twenty-three browser scenarios in the historical quarter candidate', () => {
  const report = completedBrowserReport(finalCandidateScenarios);
  expect(report.suites.flatMap(({ specs }) => specs)).toHaveLength(23);
  const replay = validateBrowserReport(report, finalCandidateScenarios);
  expect(replay.status, replay.stderr).toBe(0);
});

const quarterReviewChanges = quarterReviewTitles.flatMap((title) =>
  changes.map((change) => ({ title, change })),
);

it.each(quarterReviewChanges)('rejects a $change report for $title', ({ change, title }) => {
  const report = changeReport(
    completedBrowserReport(finalCandidateScenarios),
    quarterReviewFile,
    change,
    title,
  );
  const result = validateBrowserReport(report, finalCandidateScenarios);
  expect(result.status, result.stderr).toBe(1);
});

it.each(quarterReviewChanges)('rejects a live $change report for $title', ({ change, title }) => {
  const report = changeReport(
    completedBrowserReport(liveBrowserScenarios),
    quarterReviewFile,
    change,
    title,
  );
  const result = validateBrowserReport(report, 'live');
  expect(result.status, result.stderr).toBe(1);
});

it('accepts the live report with all thirty-two required scenarios', () => {
  const report = completedBrowserReport(liveBrowserScenarios);
  expect(report.suites.flatMap(({ specs }) => specs)).toHaveLength(32);
  const result = validateBrowserReport(report, 'live');
  expect(result.status, result.stderr).toBe(0);
});

it.each(changes)('rejects a live report with a %s journal scenario', (change) => {
  const report = changeReport(completedBrowserReport(liveBrowserScenarios), journalSuite, change);
  const result = validateBrowserReport(report, 'live');
  expect(result.status, result.stderr).toBe(1);
});

it('branch and manual runs cannot publish', () => {
  expect(canWriteContents(gate.permissions)).toBe(false);
  for (const [id, job] of publishers()) {
    const terms = conjuncts(job.if);
    expect(terms, `${id} must exclude workflow_dispatch even on a tag`).toContain(
      "github.event_name=='push'",
    );
    expect(
      terms.some((term) =>
        ["github.ref_type=='tag'", "startswith(github.ref,'refs/tags/')"].includes(
          term.toLowerCase(),
        ),
      ),
      `${id} must exclude branch pushes`,
    ).toBe(true);
  }
});

it('branch types cannot satisfy the release gate', () => {
  const branchFile = 'plugin-api-branch-gate.yml';
  const branchJobs = Object.keys(workflow(branchFile).jobs);
  for (const [, job] of jobs) {
    expect(needs(job).filter((id) => branchJobs.includes(id))).toEqual([]);
    expect(job.uses ?? '').not.toContain(branchFile);
  }

  const api = '@super-productivity/plugin-api';
  const manifest = JSON.parse(read('package.json')) as { dependencies: Record<string, string> };
  const lock = JSON.parse(read('package-lock.json')) as {
    packages: Record<
      string,
      { dependencies?: Record<string, string>; resolved?: string; integrity?: string }
    >;
  };
  const release = manifest.dependencies[api];
  expect(release).toMatch(
    /^https:\/\/github\.com\/[^/]+\/super-productivity\/releases\/download\/[^/]+\/super-productivity-plugin-api-[^/]+\.tgz$/,
  );
  expect(lock.packages['']?.dependencies?.[api]).toBe(release);
  expect(lock.packages['node_modules/' + api]?.resolved).toBe(release);
  expect(lock.packages['node_modules/' + api]?.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);

  for (const command of [pack, stand]) {
    const consumers = jobs.filter(([, job]) => runs(job, command));
    expect(
      consumers.length,
      `gate.yml must run ${command.source} against Release types`,
    ).toBeGreaterThan(0);
    for (const [, job] of consumers) {
      checkCandidateCheckout(job);
      const steps = job.steps ?? [];
      const install = steps.findIndex(
        (step) => /^npm ci$/m.test(step.run ?? '') && !step['working-directory'],
      );
      checkRequiredStep(job, /^npm ci$/m);
      const consume = steps.findIndex((step) => command.test(step.run ?? ''));
      expect(install).toBeGreaterThanOrEqual(0);
      expect(install).toBeLessThanOrEqual(consume);
      for (const step of steps.slice(0, consume + 1)) {
        const script = step.run ?? '';
        expect(script).not.toMatch(/plugin-api-branch-gate|plugin-api-types-|npm pkg set/);
        for (const line of script.split('\n')) {
          if (line.includes('plugin-api')) {
            expect(line).not.toMatch(/npm (?:i|install|link) |file:/);
          }
        }
        if (step.uses?.startsWith('actions/download-artifact@')) {
          expect(step.with?.['run-id']).toBeUndefined();
          expect(step.with?.repository).toBeUndefined();
        }
      }
    }
  }
});
