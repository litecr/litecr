import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitDiffSections,
  partitionDiffShards,
  mergeShardResults,
  mapWithConcurrency,
  scopePreviousForShard,
} from '../core/shard.ts';

function fakeSection(file: string, bodySize = 100): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,2 +1,2 @@`,
    `-old`,
    `+${'x'.repeat(bodySize)}`,
    '',
  ].join('\n');
}

test('splitDiffSections extracts per-file diff blocks with byte sizes, including C-quoted deleted/binary files', () => {
  const deletedQuoted = [
    'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"',
    'deleted file mode 100644',
    '--- "a/docs/caf\\303\\251.md"',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
    '',
  ].join('\n');
  const binaryQuoted = [
    'diff --git "a/assets/logo \\303\\251.png" "b/assets/logo \\303\\251.png"',
    'Binary files /dev/null and "b/assets/logo \\303\\251.png" differ',
    '',
  ].join('\n');
  const diff = fakeSection('src/a.ts', 20) + fakeSection('worker/b.ts', 50) + deletedQuoted + binaryQuoted;
  const sections = splitDiffSections(diff);
  assert.equal(sections.length, 4);
  assert.equal(sections[0]!.path, 'src/a.ts');
  assert.equal(sections[1]!.path, 'worker/b.ts');
  assert.equal(sections[2]!.path, 'docs/café.md');
  assert.equal(sections[3]!.path, 'assets/logo é.png');
  assert.ok(sections[1]!.bytes > sections[0]!.bytes);
});

test('scopePreviousForShard assigns findings to their owning shard and unmapped findings to shard 0', () => {
  const shards = [
    { index: 0, label: 'core', files: ['core/a.ts'], diff: '', bytes: 10 },
    { index: 1, label: 'worker', files: ['worker/b.ts'], diff: '', bytes: 10 },
  ];
  const prev = {
    lastSha: 'abc1234',
    latestAt: '2026-01-01T00:00:00Z',
    block: [],
    findings: [
      { ref: 1, path: 'core/a.ts', line: 10, title: 'Core bug', body: 'Core bug', resolved: false, outdated: false, replies: [] },
      { ref: 2, path: 'worker/b.ts', line: 20, title: 'Worker bug', body: 'Worker bug', resolved: false, outdated: false, replies: [] },
      { ref: 3, path: 'other/c.ts', line: 5, title: 'Off-diff bug', body: 'Off-diff bug', resolved: false, outdated: false, replies: [] },
    ],
    overflow: [],
    unlistedOpen: 0,
    moreThreads: false,
  };
  const s0 = scopePreviousForShard(prev, shards[0]!, shards);
  const s1 = scopePreviousForShard(prev, shards[1]!, shards);
  assert.deepEqual(s0.scoped?.findings.map(f => f.ref), [1, 3]);
  assert.deepEqual(s0.otherFindings.map(f => f.ref), [2]);
  assert.deepEqual(s1.scoped?.findings.map(f => f.ref), [2]);
  assert.deepEqual(s1.otherFindings.map(f => f.ref), [1, 3]);
});

test('partitionDiffShards returns null for small diffs and balances large diffs by directory', () => {
  const small = fakeSection('src/a.ts', 20) + fakeSection('src/b.ts', 20);
  assert.equal(partitionDiffShards(small), null);

  const large = [
    fakeSection('core/a.ts', 200),
    fakeSection('core/b.ts', 200),
    fakeSection('worker/c.ts', 200),
    fakeSection('worker/d.ts', 200),
    fakeSection('runner/e.ts', 200),
    fakeSection('test/f.ts', 200),
  ].join('');
  const shards = partitionDiffShards(large, { minFiles: 5, minBytes: 500, maxShards: 3 });
  assert.ok(shards);
  assert.equal(shards.length, 3);
  const allFiles = shards.flatMap(s => s.files).sort();
  assert.deepEqual(allFiles, [
    'core/a.ts',
    'core/b.ts',
    'runner/e.ts',
    'test/f.ts',
    'worker/c.ts',
    'worker/d.ts',
  ]);
  for (const s of shards) {
    assert.ok(s.diff.includes(`diff --git a/${s.files[0]}`));
  }

  // maxShards <= 1 disables sharding
  assert.equal(partitionDiffShards(large, { minFiles: 2, maxShards: 1 }), null);
});

test('mergeShardResults deduplicates comments by path/line/body and prefers higher severity', () => {
  const merged = mergeShardResults([
    {
      summary: 'Core changes look solid.',
      comments: [
        { path: 'core/a.ts', line: 10, severity: 'minor', body: 'Potential null deref on req.user.' },
        { path: 'core/b.ts', line: 22, severity: 'blocking', body: 'Missing auth check.' },
      ],
      previous: [{ ref: 1, status: 'fixed', note: 'handled' }],
    },
    {
      summary: 'Worker changes have a race condition.',
      comments: [
        { path: 'core/a.ts', line: 10, severity: 'blocking', body: 'Potential null deref on req.user.' },
        { path: 'worker/c.ts', line: 5, severity: 'major', body: 'Unbounded queue growth.' },
      ],
      previous: [{ ref: 1, status: 'still_present', note: 'still missing on path B' }],
    },
  ]);

  assert.equal(merged.comments?.length, 3);
  const deduped = merged.comments?.find(c => c.path === 'core/a.ts' && c.line === 10);
  assert.equal(deduped?.severity, 'blocking');
  assert.equal(merged.previous?.length, 1);
  assert.equal(merged.previous?.[0]?.status, 'still_present');
  assert.match(merged.summary || '', /Core changes look solid/);
  assert.match(merged.summary || '', /Worker changes have a race condition/);
});

test('mapWithConcurrency bounds parallel execution and preserves result order', async () => {
  let active = 0;
  let maxActive = 0;
  const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async n => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(r => setTimeout(r, 15));
    active--;
    return n * 10;
  });
  assert.deepEqual(results, [10, 20, 30, 40, 50]);
  assert.ok(maxActive <= 2);
});

test('partitionDiffShards falls back to default when maxShards is NaN or non-finite', () => {
  const diff = [
    fakeSection('core/a.ts', 60),
    fakeSection('core/b.ts', 60),
    fakeSection('worker/c.ts', 60),
    fakeSection('worker/d.ts', 60),
  ].join('\n');
  const shards = partitionDiffShards(diff, { minFiles: 2, minBytes: 10, maxShards: Number.NaN });
  assert.ok(shards && shards.length >= 2);
});
