import test from 'node:test';
import assert from 'node:assert/strict';
import { loadFailedChecks, formatFailedChecks } from '../core/checks.ts';
import type { GitHubClient } from '../core/types.ts';

test('loadFailedChecks filters failing completed checks, excludes bot checks, and fetches annotations', async () => {
  const calls: string[] = [];
  const gh = (async (_method: string, p: string) => {
    calls.push(p);
    if (p.includes('/check-runs/103/annotations')) {
      return [
        { path: 'src/a.ts', start_line: 12, end_line: 12, annotation_level: 'failure', message: "Property 'foo' does not exist.", title: 'TS2339' },
        { path: 'src/b.ts', start_line: 3, end_line: 5, annotation_level: 'warning', message: 'Unused variable x.' },
        { path: 'src/c.ts', start_line: 1, end_line: 1, annotation_level: 'notice', message: 'Info note ignored.' },
      ];
    }
    if (p.includes('/check-runs')) {
      return {
        check_runs: [
          {
            id: 101,
            name: 'LiteCR Review',
            status: 'completed',
            conclusion: 'failure',
            output: { title: 'own check', summary: '', annotations_count: 2 },
          },
          {
            id: 102,
            name: 'test-suite',
            status: 'completed',
            conclusion: 'success',
            output: { title: 'passed', summary: '', annotations_count: 0 },
          },
          {
            id: 103,
            name: 'typecheck',
            status: 'completed',
            conclusion: 'failure',
            html_url: 'https://github.com/acme/app/runs/103',
            output: { title: 'tsc failed', summary: '2 errors found', annotations_count: 2 },
          },
          {
            id: 104,
            name: 'eslint',
            status: 'in_progress',
            conclusion: null,
            output: { title: 'running', summary: '', annotations_count: 0 },
          },
        ],
      };
    }
    throw new Error(`unexpected path: ${p}`);
  }) as unknown as GitHubClient;

  const failed = await loadFailedChecks(gh, 'acme/app', 'deadbeef1234', { excludeNames: ['LiteCR Review'] });
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.name, 'typecheck');
  assert.equal(failed[0]!.conclusion, 'failure');
  assert.equal(failed[0]!.annotations.length, 2);
  assert.deepEqual(failed[0]!.annotations[0], {
    path: 'src/a.ts',
    startLine: 12,
    endLine: 12,
    level: 'failure',
    title: 'TS2339',
    message: "Property 'foo' does not exist.",
  });
  assert.equal(calls.length, 2);

  const formatted = formatFailedChecks(failed, 'deadbeef1234');
  assert.match(formatted, /CI check failures on head deadbee/);
  assert.match(formatted, /do NOT duplicate lint, formatting, typecheck, or build errors/);
  assert.match(formatted, /### typecheck \(failure\)/);
  assert.match(formatted, /`src\/a\.ts:12` \[failure\] TS2339: Property 'foo' does not exist\./);
  assert.match(formatted, /`src\/b\.ts:3-5` \[warning\] Unused variable x\./);
  assert.equal(formatFailedChecks([], 'deadbeef1234'), '');
});

test('loadFailedChecks fails open on 403 or API errors', async () => {
  const gh = (async () => {
    const err = new Error('Resource not accessible by integration') as Error & { status?: number };
    err.status = 403;
    throw err;
  }) as unknown as GitHubClient;
  const failed = await loadFailedChecks(gh, 'acme/app', 'deadbeef');
  assert.deepEqual(failed, []);
});

test('loadFailedChecks waits for pending non-excluded checks when waitTimeoutMs > 0', async () => {
  let pollCount = 0;
  const sleeps: number[] = [];
  const gh = (async (_method: string, p: string) => {
    if (p.includes('/check-runs')) {
      pollCount++;
      return {
        check_runs: [
          {
            id: 1,
            name: 'pr-review-bot',
            status: 'in_progress',
            conclusion: null,
          },
          {
            id: 2,
            name: 'ci-test',
            status: pollCount < 3 ? 'in_progress' : 'completed',
            conclusion: pollCount < 3 ? null : 'failure',
            output: { title: 'unit tests failed', summary: '', annotations_count: 0 },
          },
        ],
      };
    }
    throw new Error(`unexpected path: ${p}`);
  }) as unknown as GitHubClient;

  const failed = await loadFailedChecks(gh, 'acme/app', 'deadbeef', {
    excludeNames: ['pr-review-bot'],
    waitTimeoutMs: 10_000,
    pollIntervalMs: 100,
    sleep: async ms => { sleeps.push(ms); },
  });
  assert.equal(pollCount, 3);
  assert.equal(sleeps.length, 2);
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.name, 'ci-test');
});

test('loadFailedChecks returns immediately when only excluded check is pending', async () => {
  let pollCount = 0;
  const gh = (async () => {
    pollCount++;
    return {
      check_runs: [
        { id: 1, name: 'pr-review-bot', status: 'in_progress', conclusion: null },
      ],
    };
  }) as unknown as GitHubClient;

  const failed = await loadFailedChecks(gh, 'acme/app', 'deadbeef', {
    excludeNames: ['pr-review-bot'],
    waitTimeoutMs: 10_000,
    pollIntervalMs: 100,
    sleep: async () => { throw new Error('should not sleep'); },
  });
  assert.equal(pollCount, 1);
  assert.deepEqual(failed, []);
});
