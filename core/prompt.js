export const RESULT_SCHEMA = {
  type: 'object', required: ['summary', 'comments'],
  properties: {
    summary: { type: 'string' },
    comments: { type: 'array', items: { type: 'object', required: ['path', 'line', 'body'], properties: {
      path: { type: 'string' }, line: { type: 'integer' }, body: { type: 'string' } } } },
  },
};

// The reviewer reads code; it never changes it, runs anything or goes online. No Bash at all (even
// "read-only" git commands take flags like --output=<file>): the diff and the commit list are handed to
// it as files inside the checkout. Reads are limited to the checkout (anything else needs a permission
// that print mode never grants); a few system paths are denied outright as well.
export const ALLOWED_TOOLS = 'Read(./**),Grep,Glob,LS';
export const DISALLOWED_TOOLS = 'Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Read(//proc/**),Read(//sys/**),Read(//etc/**)';
export const DIFF_FILE = '.pr-review/changes.diff';
export const LOG_FILE = '.pr-review/commits.txt';

export function buildPrompt({ bot, repo, pr, base, head }) {
  return `You are ${bot}, an automated code reviewer for GitHub pull request ${repo}#${pr.number}: "${pr.title}".
The working directory is a checkout of the PR head (${head}). The PR's changes (\`git diff ${base}...${head}\`) are in
${DIFF_FILE} and its commits in ${LOG_FILE}; those two files are not part of the PR.

PR description:
${(pr.body || '(none)').slice(0, 6000)}

Do this:
1. Read the repository's AGENTS.md / CLAUDE.md / CONTRIBUTING.md / .github/copilot-instructions.md / .github/review-bot.md (root and in directories the PR touches) if present; their rules count.
2. Read the full diff (${DIFF_FILE}), then read the surrounding code as needed to understand it.
3. Find real problems only: bugs, security issues, data loss, broken contracts/edge cases, and clear design problems, plus violations of the repo's own rules. No style nits, no naming preferences, no "consider adding tests" unless a missing test hides a real bug.
4. Verify every suspicion against the code before reporting it. Drop anything you cannot back with a concrete scenario.
5. Do not modify any files.

Your final answer is structured output of this shape:
{"summary": "<1-3 sentences: what the PR does and the overall verdict>",
 "comments": [{"path": "<file path relative to repo root>", "line": <line number in the NEW version of the file, on a line the diff added or kept>, "body": "<**[P1|P2|P3] short title**\\n\\nwhat is wrong, a concrete failure scenario, and the fix>"}]}
P1 = will break in normal use or is a security issue, P2 = breaks in an edge case, P3 = minor but real. Use an empty comments array when nothing survives verification.`;
}

// For providers that only have the diff (the in-Worker reviewer): same standards, but it must not guess
// about code it cannot see.
export function buildDiffPrompt({ bot, repo, pr, diff, truncated }) {
  return `You are ${bot}, an automated code reviewer for GitHub pull request ${repo}#${pr.number}: "${pr.title}".
You only have the PR's unified diff below; you cannot open other files.

PR description:
${(pr.body || '(none)').slice(0, 6000)}

Find real problems only: bugs, security issues, data loss, broken contracts/edge cases, and clear design problems.
No style nits, no naming preferences, no "consider adding tests". Report only what the diff itself shows to be
wrong, with a concrete failure scenario; do not speculate about code outside the diff.

Submit the review with the submit_review tool:
- summary: 1-3 sentences, what the PR does and the overall verdict${truncated ? ' (say that the diff was too large and only its start was reviewed)' : ''};
- comments: [{path, line, body}], line = line number in the NEW version of the file, on a line the diff added or kept;
  body = "**[P1|P2|P3] short title**\n\nwhat is wrong, a concrete failure scenario, and the fix".
P1 = will break in normal use or is a security issue, P2 = breaks in an edge case, P3 = minor but real.
Use an empty comments array when nothing survives scrutiny.

<diff>
${diff}
</diff>`;
}
