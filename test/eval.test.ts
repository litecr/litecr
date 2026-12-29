import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  compareScorecards,
  formatScorecardMarkdown,
  formatScorecardText,
  matchFinding,
  scoreCase,
  scoreSuite,
  validateDataset,
  type EvalCase,
} from '../eval/scorer.ts';

test('built-in eval/cases.json validates cleanly and includes both defects and clean controls', () => {
  const raw = JSON.parse(fs.readFileSync(path.resolve('eval/cases.json'), 'utf8'));
  const dataset = validateDataset(raw);
  const defects = dataset.cases.filter(c => c.kind === 'defect');
  const controls = dataset.cases.filter(c => c.kind === 'clean_control');
  assert.ok(defects.length >= 5, 'expected at least 5 defect cases');
  assert.ok(controls.length >= 3, 'expected at least 3 clean control cases');
  for (const c of dataset.cases) {
    assert.ok(c.diff && c.diff.includes('@@ '), `case ${c.id} should contain a unified diff`);
  }
});

test('matchFinding applies path normalization, line tolerance, and keyword checks', () => {
  const expected = {
    id: 'sqli',
    path: 'src/metrics.ts',
    lineRange: [22, 29] as [number, number],
    expectedSeverity: 'blocking' as const,
    anyKeywords: ['sql injection', 'parameteriz'],
  };
  assert.equal(
    matchFinding(expected, { path: './src/metrics.ts', line: 31, severity: 'blocking', body: 'Possible SQL injection via repo filter.' }),
    true,
  );
  assert.equal(
    matchFinding(expected, { path: 'src/metrics.ts', line: 50, severity: 'blocking', body: 'Possible SQL injection.' }),
    false,
  );
  assert.equal(
    matchFinding(expected, { path: 'src/metrics.ts', line: 24, severity: 'blocking', body: 'Consider renaming variable.' }),
    false,
  );
});

test('scoreCase and scoreSuite compute union/mean/strict recall, FP rate, unnecessary blocking, and regressions', () => {
  const defectCase: EvalCase = {
    id: 'bug-1',
    kind: 'defect',
    category: 'security',
    title: 'Bug 1',
    diff: '@@ -1 +1 @@',
    expectedFindings: [
      { id: 'f1', path: 'src/a.ts', lineRange: [10, 12], expectedSeverity: 'blocking', anyKeywords: ['bypass'] },
      { id: 'f2', path: 'src/a.ts', lineRange: [20, 22], expectedSeverity: 'note', anyKeywords: ['timer'] },
    ],
  };
  const cleanCase: EvalCase = {
    id: 'clean-1',
    kind: 'clean_control',
    category: 'refactor',
    title: 'Clean 1',
    diff: '@@ -1 +1 @@',
    expectedFindings: [],
    maxBlocking: 0,
  };

  const c1 = scoreCase(defectCase, [
    {
      runIndex: 1,
      latencyMs: 500,
      estCostUsd: 0.01,
      comments: [
        { path: 'src/a.ts', line: 11, severity: 'blocking', body: 'Auth bypass here' },
        { path: 'src/a.ts', line: 21, severity: 'blocking', body: 'Unclear timer leak' }, // expected note -> unnecessary blocking
      ],
    },
    {
      runIndex: 2,
      latencyMs: 600,
      estCostUsd: 0.01,
      comments: [
        { path: 'src/a.ts', line: 11, severity: 'blocking', body: 'Auth bypass here' },
      ],
    },
  ]);

  assert.equal(c1.unionRecall, 1);
  assert.equal(c1.meanRecall, 0.75);
  assert.equal(c1.strictRecall, 0.5);
  assert.equal(c1.runs[0]!.unnecessaryBlocking, 1);

  const c2 = scoreCase(cleanCase, [
    { runIndex: 1, latencyMs: 300, estCostUsd: 0.005, comments: [] },
    { runIndex: 2, latencyMs: 300, estCostUsd: 0.005, comments: [{ path: 'src/x.ts', line: 2, severity: 'blocking', body: 'spurious' }] },
  ]);
  assert.equal(c2.cleanPassRate, 0.5);
  assert.equal(c2.unnecessaryBlockingRate, 1);

  const baseline = scoreSuite([c1, scoreCase(cleanCase, [{ runIndex: 1, comments: [] }])], {
    model: 'test:base',
    verifyMode: 'blocking',
    runsPerCase: 1,
  });
  const degraded = scoreSuite([c1, c2], {
    model: 'test:cand',
    verifyMode: 'off',
    runsPerCase: 2,
  });
  const diff = compareScorecards(baseline, degraded);
  assert.equal(diff.regressed, true);
  assert.ok(diff.reasons.some(r => r.includes('cleanControlPassRate')));

  const md = formatScorecardMarkdown(degraded, diff);
  assert.match(md, /LiteCR Eval Scorecard — Grade/);
  assert.match(md, /REGRESSION DETECTED/);
  const txt = formatScorecardText(degraded, diff);
  assert.match(txt, /Unnecessary Blocking Rate:/);
});

import { materializeCaseCheckout, parseEvalArgs } from '../eval/run.ts';
import { DIFF_FILE, LOG_FILE } from '../core/prompt.ts';

test('eval/run.ts --dry-run executes end-to-end and outputs Grade A scorecard', () => {
  const out = execFileSync(process.execPath, ['eval/run.ts', '--dry-run', '--runs', '2'], {
    encoding: 'utf8',
  });
  assert.match(out, /Grade A/);
  assert.match(out, /Union Recall:\s+100\.0%/);
  assert.match(out, /Clean Control Pass Rate:\s+100\.0%/);
});

test('multi-file checkout fixtures validate, materialize safely, and reject path traversal', () => {
  const raw = JSON.parse(fs.readFileSync(path.resolve('eval/cases.json'), 'utf8'));
  const dataset = validateDataset(raw);
  const multifile = dataset.cases.filter(c => c.files && Object.keys(c.files).length > 0);
  assert.ok(multifile.length >= 3, 'expected at least 3 multi-file checkout cases');

  const sample = multifile[0]!;
  const mat = materializeCaseCheckout(sample, sample.diff!);
  try {
    assert.ok(fs.existsSync(path.join(mat.dir, DIFF_FILE)));
    assert.ok(fs.existsSync(path.join(mat.dir, LOG_FILE)));
    for (const rel of Object.keys(sample.files!)) {
      assert.equal(fs.readFileSync(path.join(mat.dir, rel), 'utf8'), sample.files![rel]);
    }
  } finally {
    mat.cleanup();
  }
  assert.equal(fs.existsSync(mat.dir), false);

  assert.throws(
    () => validateDataset({
      version: 1,
      cases: [{
        id: 'bad-path',
        kind: 'clean_control',
        category: 'test',
        title: 'Bad',
        diff: '@@ -1 +1 @@',
        files: { '../escape.ts': 'x' },
        expectedFindings: [],
      }],
    }),
    /unsafe fixture path/,
  );

  assert.equal(parseEvalArgs(['--mode', 'checkout']).mode, 'checkout');
  assert.throws(() => parseEvalArgs(['--mode', 'invalid']), /--mode must be/);
});
