import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitDiffSections,
  partitionDiffShards,
  mergeShardResults,
  mapWithConcurrency,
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

test('splitDiffSections extracts per-file diff blocks with byte sizes', () => {
  const diff = fakeSection('src/a.ts', 20) + fakeSection('worker/b.ts', 50);
  const sections = splitDiffSections(diff);
  assert.equal(sections.length, 2);
  assert.equal(sections[0]!.path, 'src/a.ts');
  assert.equal(sections[1]!.path, 'worker/b.ts');
  assert.ok(sections[1]!.bytes > sections[0]!.bytes);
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
