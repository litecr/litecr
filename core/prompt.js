export const RESULT_SCHEMA = {
  type: 'object', required: ['summary', 'comments'],
  properties: {
    summary: { type: 'string' },
    comments: { type: 'array', items: { type: 'object', required: ['path', 'line', 'body'], properties: {
      path: { type: 'string' }, line: { type: 'integer' }, body: { type: 'string' } } } },
  },
};

// The reviewer reads code; it never changes it, runs it or goes online.
export const ALLOWED_TOOLS = 'Read,Grep,Glob,LS,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(git blame:*),Bash(git ls-files:*)';
export const DISALLOWED_TOOLS = 'Edit,Write,NotebookEdit,WebFetch,WebSearch';

export function buildPrompt({ bot, repo, pr, base, head }) {
  return `You are ${bot}, an automated code reviewer for GitHub pull request ${repo}#${pr.number}: "${pr.title}".
The working directory is a checkout of the PR head (${head}). The PR's changes are \`git diff ${base}...${head}\`.

PR description:
${(pr.body || '(none)').slice(0, 6000)}

Do this:
1. Read the repository's AGENTS.md / CLAUDE.md / CONTRIBUTING.md / .github/copilot-instructions.md / .github/review-bot.md (root and in directories the PR touches) if present; their rules count.
2. Read the full diff, then read the surrounding code as needed to understand it.
3. Find real problems only: bugs, security issues, data loss, broken contracts/edge cases, and clear design problems, plus violations of the repo's own rules. No style nits, no naming preferences, no "consider adding tests" unless a missing test hides a real bug.
4. Verify every suspicion against the code before reporting it. Drop anything you cannot back with a concrete scenario.
5. Do not modify any files.

Your final answer is structured output of this shape:
{"summary": "<1-3 sentences: what the PR does and the overall verdict>",
 "comments": [{"path": "<file path relative to repo root>", "line": <line number in the NEW version of the file, on a line the diff added or kept>, "body": "<**[P1|P2|P3] short title**\\n\\nwhat is wrong, a concrete failure scenario, and the fix>"}]}
P1 = will break in normal use or is a security issue, P2 = breaks in an edge case, P3 = minor but real. Use an empty comments array when nothing survives verification.`;
}
