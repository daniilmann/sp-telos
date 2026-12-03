const original = {
  'goals.spec.ts': [
    'owner creates edits and closes the three records',
    'invalid Objective and KR cannot be saved',
    'owner revises the KR and sees one previous version',
    'owner revises a closed KR without changing its closure',
    'A committed draft survives a journal write failure',
  ],
  'save-confirmation.spec.ts': [
    'server acknowledgement is visible in the form and data arrives on a second client',
    'offline input survives closing the form and retry obtains a new acknowledgement',
    'concurrent writes leave one intact value and history',
    'The version changes between status and value reads',
    'Import revokes confirmation for identical data',
    'A newer draft intent arrives during deletion',
    'A newer draft intent arrives during deletion (the deletion aborts)',
  ],
} as const;

const candidate = {
  ...original,
  'initiative-task-links.spec.ts': [
    'Mark a project and reopen the same initiative',
    'Move a task or change its initiative without rewriting direct KR',
    'Resolve renamed base objects by their original IDs',
  ],
  'initiative-task-sync.spec.ts': [
    'Resolve either delivery order and return of the original ID',
    'Converge concurrent changes by whole key',
    'Confirm on the writer and read independently on a second client',
  ],
  'initiative-task-backup.spec.ts': ['Import a full synthetic backup in an isolated profile'],
} as const;

// The required list from the published v0.3.0 release gate.
const published = {
  ...candidate,
  'kr-values.spec.ts': [
    'Record measurements and read them on two devices',
    'Keep a visible measurement unconfirmed when its receipt is unavailable',
  ],
} as const;

export const quarterReviewFile = 'quarter-review.spec.ts';

export const historicalScenarios = {
  original,
  candidate,
  published,
  firstQuarterCandidate: {
    ...published,
    [quarterReviewFile]: ['Show recorded facts at quarter close'],
  },
} as const;

export const quarterReviewTitles = [
  ...historicalScenarios.firstQuarterCandidate[quarterReviewFile],
  'Refresh quarter facts on two devices',
];

export const finalCandidateScenarios = {
  ...historicalScenarios.firstQuarterCandidate,
  [quarterReviewFile]: quarterReviewTitles,
};

export type ScenarioList = Record<string, readonly string[]>;

export function completedBrowserReport(scenarios: ScenarioList = original) {
  return {
    suites: Object.entries(scenarios).map(([file, titles]) => ({
      title: file,
      file,
      specs: titles.map((title, index) => ({
        title,
        file,
        id: `${file}-${String(index)}`,
        ok: true,
        tests: [
          {
            expectedStatus: 'passed',
            status: 'expected',
            results: [{ status: 'passed' }] as { status: string; retry?: number }[],
          },
        ],
      })),
    })),
  };
}

export type BrowserReport = ReturnType<typeof completedBrowserReport>;
type BrowserSpecs = BrowserReport['suites'][number]['specs'];

function reviseFirstTest(
  specs: BrowserSpecs,
  patch: Partial<BrowserSpecs[number]['tests'][number]>,
) {
  Object.assign(specs[0]!.tests[0]!, patch);
  return specs;
}

export const reportChanges = {
  missing: (specs: BrowserSpecs) => specs.slice(1),
  extra: (specs: BrowserSpecs) => [...specs, { ...specs[0]!, title: 'Unlisted scenario' }],
  duplicate: (specs: BrowserSpecs) => [specs[0]!, structuredClone(specs[0]!), ...specs.slice(2)],
  skipped: (specs: BrowserSpecs) => reviseFirstTest(specs, { expectedStatus: 'skipped' }),
  retried: (specs: BrowserSpecs) =>
    reviseFirstTest(specs, { results: [{ status: 'passed', retry: 1 }] }),
  failed: (specs: BrowserSpecs) => reviseFirstTest(specs, { results: [{ status: 'failed' }] }),
};
