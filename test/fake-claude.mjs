import fs from 'node:fs';
// Stand-in for `claude -p` in tests: checks it was asked for read-only structured output and answers
// with FAKE_REVIEW (JSON) or one finding on line 2 of app.js. FAKE_CLAUDE_FAIL=1 makes it fail.
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', d => prompt += d);
process.stdin.on('end', () => {
  if (process.env.FAKE_CLAUDE_FAIL === '1') { console.error('model unavailable'); process.exit(3); }
  if (!args.includes('-p') || !args.includes('--json-schema') || !args.join(' ').includes('Edit,Write')) { console.error('bad args'); process.exit(4); }
  if (!prompt.includes('automated code reviewer')) { console.error('bad prompt'); process.exit(5); }
  if (!/^Bash,/.test(args[args.indexOf('--disallowedTools') + 1]) || !fs.readFileSync('.pr-review/changes.diff', 'utf8').includes('+++ b/app.js')) { console.error('no diff file or Bash allowed'); process.exit(7); }
  if (process.env.RUNNER_TOKEN || process.env.NOTIFY_WEBHOOK) { console.error('runner secrets leaked into the reviewer'); process.exit(6); }
  const review = process.env.FAKE_REVIEW ? JSON.parse(process.env.FAKE_REVIEW)
    : { summary: 'Adds app.js.', comments: [{ path: 'app.js', line: 2, body: '**[P2] off by one**\n\ndetails' }, { path: 'other.js', line: 9, body: 'outside' }] };
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: review }));
});
