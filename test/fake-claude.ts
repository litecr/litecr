import fs from 'node:fs';
// Stand-in for `claude -p` in tests: checks it was asked for read-only structured output and answers
// with FAKE_REVIEW (JSON) or one finding on line 2 of app.js, marking every earlier finding it is shown
// as fixed. FAKE_CLAUDE_FAIL=1 makes it fail; FAKE_PROMPT_LOG appends each prompt to that file.
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (d: Buffer | string) => { prompt += String(d); });
process.stdin.on('end', () => {
  if (process.env.FAKE_PROMPT_LOG) fs.appendFileSync(process.env.FAKE_PROMPT_LOG, prompt + '\n=====\n');
  if (process.env.FAKE_DIFF_LOG && fs.existsSync('.pr-review/changes.diff')) fs.writeFileSync(process.env.FAKE_DIFF_LOG, fs.readFileSync('.pr-review/changes.diff', 'utf8'));
  if (process.env.FAKE_CLAUDE_CONFIG_LOG) {
    fs.writeFileSync(process.env.FAKE_CLAUDE_CONFIG_LOG, JSON.stringify({
      cwd: process.cwd(),
      configDir: process.env.CLAUDE_CONFIG_DIR || '',
      hasDotClaudeTaskConfig: fs.existsSync('.claude-task-config'),
    }));
  }
  if (process.env.FAKE_CLAUDE_FAIL === '1') { console.error('model unavailable'); process.exit(3); }
  if (!args.includes('-p') || !args.includes('--json-schema') || !args.join(' ').includes('Edit,Write')) { console.error('bad args'); process.exit(4); }
  if (!prompt.includes('automated code reviewer')) { console.error('bad prompt'); process.exit(5); }
  const disallowedIdx = args.indexOf('--disallowedTools');
  if (!/^Bash,/.test(args[disallowedIdx + 1] || '') || !fs.readFileSync('.pr-review/changes.diff', 'utf8').includes('+++ b/app.js')) { console.error('no diff file or Bash allowed'); process.exit(7); }
  if (process.env.RUNNER_TOKEN || process.env.NOTIFY_WEBHOOK) { console.error('runner secrets leaked into the reviewer'); process.exit(6); }
  if (prompt.includes('.pr-review/since-last.diff') && !fs.existsSync('.pr-review/since-last.diff')) { console.error('since-last diff promised but missing'); process.exit(8); }
  if (prompt.includes('visual architecture diagram')) {
    if (!prompt.includes('.pr-review/archify-schemas') || prompt.includes('node_modules')) {
      console.error('diagram prompt must reference relative .pr-review/archify-schemas path');
      process.exit(9);
    }
    if (!fs.existsSync('.pr-review/archify-schemas/erd.schema.json') || !fs.existsSync('.pr-review/archify-schemas/pr-pack.schema.json')) {
      console.error('archify schemas not staged under .pr-review/archify-schemas');
      process.exit(9);
    }
    if (process.env.FAKE_DIAGRAM_MODEL_LOG) {
      const mIdx = args.indexOf('--model');
      fs.appendFileSync(process.env.FAKE_DIAGRAM_MODEL_LOG, (mIdx >= 0 ? args[mIdx + 1] : '(default)') + '\n');
    }
    if (process.env.FAKE_DIAGRAM_FAIL === '1') { console.error('diagram model unavailable'); process.exit(3); }
    if (process.env.FAKE_DIAGRAM_REPAIR === '1' && !prompt.includes('Validation diagnostics:')) {
      const broken = {
        skip: false,
        skip_reason: null,
        title: 'App Architecture',
        summary: 'Adds app.js exporting b = a + 1.',
        views: [{
          id: 'architecture',
          title: 'Architecture',
          caption: null,
          type: 'architecture',
          collapsed: false,
          story_only: false,
          diagram_json: JSON.stringify({
            schema_version: 1,
            diagram_type: 'architecture',
            meta: { title: 'App Architecture', output: 'architecture.html' },
            components: [],
          }),
        }],
        story_json: null,
      };
      process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: broken }));
      return;
    }
    const diagram: unknown = process.env.FAKE_DIAGRAM ? JSON.parse(process.env.FAKE_DIAGRAM) : {
      skip: false,
      skip_reason: null,
      title: 'App Architecture',
      summary: 'Adds app.js exporting b = a + 1.',
      views: [{
        id: 'architecture',
        title: 'Architecture',
        caption: 'Shows README and the new app.js module.',
        type: 'architecture',
        collapsed: false,
        story_only: false,
        diagram_json: JSON.stringify({
          schema_version: 1,
          diagram_type: 'architecture',
          meta: { title: 'App Architecture', output: 'architecture.html' },
          layout: { mode: 'auto' },
          components: [
            { id: 'readme', type: 'external', label: 'README', sublabel: 'README.md', change: 'unchanged' },
            { id: 'app_js', type: 'backend', label: 'app.js', sublabel: 'app.js', change: 'added' },
          ],
          connections: [
            { from: 'readme', to: 'app_js', label: 'documents', change: 'added' },
          ],
        }),
      }],
      story_json: null,
    };
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: diagram }));
    return;
  }
  if (prompt.includes('verifying candidate findings')) {
    if (process.env.FAKE_VERIFY_MODEL_LOG) {
      const mIdx = args.indexOf('--model');
      fs.appendFileSync(process.env.FAKE_VERIFY_MODEL_LOG, (mIdx >= 0 ? args[mIdx + 1] : '(default)') + '\n');
    }
    if (process.env.FAKE_VERIFY_FAIL === '1') { console.error('verifier unavailable'); process.exit(3); }
    const ids = [...prompt.matchAll(/^### Candidate #(\d+)$/gm)].map(m => Number(m[1]));
    const verified: unknown = process.env.FAKE_VERIFY ? JSON.parse(process.env.FAKE_VERIFY) : {
      decisions: ids.map(id => ({ id, verdict: 'keep', drop_suggestion: false, reason: 'confirmed against app.js' })),
      validation: 'Checked candidate files in checkout. No code was run.',
    };
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: verified }));
    return;
  }
  if (prompt.includes('following up one of your review threads')) {
    if (!/LATEST REPLY by/.test(prompt)) { console.error('no latest reply in the thread prompt'); process.exit(9); }
    const status = process.env.FAKE_THREAD_STATUS || 'fixed';
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: { status, reply: `Checked app.js:2 (${status}).` } }));
    return;
  }
  const refs = [...prompt.matchAll(/^- Finding #(\d+) /gm)].map(m => Number(m[1]));
  const review: unknown = process.env.FAKE_REVIEW ? JSON.parse(process.env.FAKE_REVIEW) : {
    summary: 'Adds app.js.',
    comments: [{ path: 'app.js', line: 2, severity: 'blocking', body: '**[P2] off by one**\n\ndetails' }, { path: 'other.js', line: 9, severity: 'note', body: 'outside' }],
    previous: refs.map(ref => ({ ref, status: 'fixed', note: 'the line changed' })),
    validation: 'Read app.js and the diff.',
  };
  const delayMs = Number(process.env.FAKE_FIRST_PASS_DELAY_MS) || 0;
  const finish = (): void => { process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: review })); };
  if (delayMs > 0) setTimeout(finish, delayMs); else finish();
});
