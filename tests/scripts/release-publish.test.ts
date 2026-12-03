/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(new URL('../../.github/workflows/gate.yml', import.meta.url), 'utf8'),
) as { jobs: { publish: { steps: { run?: string }[] } } };
const script = workflow.jobs.publish.steps.find(({ run }) =>
  run?.includes('gh release create'),
)?.run;
if (!script) throw new Error('Expected the workflow to publish a verified release');

it.each(['transient', 'lightweight', 'digest', 'target', 'existing', 'tag-changed'] as const)(
  'publishes only a verified draft: %s',
  (scenario) => {
    const directory = mkdtempSync(join(tmpdir(), 'sp-telos-publish-'));
    try {
      const bin = join(directory, 'bin');
      const artifact = join(directory, 'release-plugin');
      mkdirSync(bin);
      mkdirSync(artifact);
      writeFileSync(join(artifact, 'sp-telos.zip'), 'archive');
      const sha = 'a'.repeat(40);
      const oid = scenario === 'lightweight' ? sha : 'b'.repeat(40);
      const digest = 'c'.repeat(64);
      const draft = {
        tag_name: 'v1.2.3',
        target_commitish: scenario === 'target' ? 'd'.repeat(40) : sha,
        html_url: 'https://github.com/daniilmann/sp-telos/releases/untagged-example',
        draft: true,
        prerelease: false,
        body: null,
        assets: [
          {
            name: 'sp-telos.zip',
            state: 'uploaded',
            size: 7,
            digest: `sha256:${scenario === 'digest' ? 'd'.repeat(64) : digest}`,
          },
        ],
      };
      writeFileSync(join(directory, 'draft.json'), JSON.stringify([[draft]]));
      const scripts: Record<string, string> = {
        sha256sum: 'exit 0',
        unzip:
          'if [[ "$1" == "-p" ]]; then printf \'%s\\n\' \'{"id":"sp-telos","version":"1.2.3"}\'; fi',
        sleep: 'exit 0',
        git: `count=0; [[ ! -f "$TEST_DIR/git-count" ]] || read -r count < "$TEST_DIR/git-count"
count=$((count + 1)); printf '%s\\n' "$count" > "$TEST_DIR/git-count"
printf '%s\\t%s\\n' "$TAG_OID" "$GITHUB_REF"
if [[ "$SCENARIO" == lightweight || ( "$SCENARIO" == tag-changed && "$count" -gt 1 ) ]]; then exit 0; fi
printf '%s\\t%s^{}\\n' "$GITHUB_SHA" "$GITHUB_REF"`,
        gh: `if [[ "$1" == api ]]; then
  count=0; [[ ! -f "$TEST_DIR/api-count" ]] || read -r count < "$TEST_DIR/api-count"
  count=$((count + 1)); printf '%s\\n' "$count" > "$TEST_DIR/api-count"
  if [[ "$count" == 1 && "$SCENARIO" != existing ]]; then printf '[[]]\\n'
  elif [[ "$count" == 2 && "$SCENARIO" == transient ]]; then printf '[[{"tag_name":"v1.2.3"}]]\\n'
  else cat "$TEST_DIR/draft.json"; fi
elif [[ "$1 $2" == 'release create' ]]; then
  printf 'create\\n' >> "$TEST_DIR/actions"; printf 'https://example.invalid/untagged-other\\n'
elif [[ "$1 $2" == 'release edit' ]]; then printf 'publish\\n' >> "$TEST_DIR/actions"
else exit 1; fi`,
      };
      for (const [name, script] of Object.entries(scripts)) {
        writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${script}\n`, { mode: 0o755 });
      }
      const result = spawnSync('/bin/bash', ['-c', script], {
        encoding: 'utf8',
        timeout: 10000,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          TEST_DIR: directory,
          SCENARIO: scenario,
          RUNNER_TEMP: directory,
          GITHUB_REPOSITORY: 'daniilmann/sp-telos',
          GITHUB_REF: 'refs/tags/v1.2.3',
          GITHUB_REF_NAME: 'v1.2.3',
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_SHA: sha,
          TAG_OID: oid,
          ZIP_SHA256: digest,
        },
      });
      const actions =
        scenario === 'existing' ? '' : readFileSync(join(directory, 'actions'), 'utf8');
      const reads = Number(readFileSync(join(directory, 'api-count'), 'utf8'));
      const expectedReads = {
        transient: 3,
        lightweight: 2,
        existing: 1,
        'tag-changed': 2,
        digest: 6,
        target: 6,
      };
      expect(reads).toBe(expectedReads[scenario]);
      if (scenario === 'transient' || scenario === 'lightweight') {
        expect(result.status, result.stderr).toBe(0);
        expect(actions).toBe('create\npublish\n');
      } else {
        expect(result.status, result.stderr).not.toBe(0);
        expect(actions).not.toContain('publish');
        expect(actions).toBe(scenario === 'existing' ? '' : 'create\n');
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
