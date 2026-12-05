import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseActionEvent,
  parseCheckLevel,
  parseBool,
  isForkPullRequest,
  resolveBotThreads,
  executeAction,
  type ActionEventPayload,
} from '../action/run.ts';
import { loadConfig } from '../core/config.ts';
import { parseCommand } from '../core/repo-config.ts';
import { runControlTask } from '../core/task.ts';
import type { GitHubClient, TaskPayload } from '../core/types.ts';

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'litecr-action-test-'));
}

function writeJson(dir: string, name: string, data: unknown): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  return file;
}

describe('parseCommand with multiple handles & loadConfig commandBot', () => {
  it('matches both bot_slug and mention alias, preferring the last command', () => {
    const handles = ['github-actions', 'litecr'];
    assert.equal(parseCommand('@litecr review', handles), 'review');
    assert.equal(parseCommand('@github-actions pause', handles), 'pause');
    assert.equal(parseCommand('@LITECR resume', handles), 'resume');
    assert.equal(parseCommand('@github-actions pause\nactually @litecr review', handles), 'review');
    assert.equal(parseCommand('> @litecr review\n`@litecr pause`', handles), null);
    assert.equal(parseCommand('hello @other review', handles), null);
  });

  it('sets commandBot and command prompt handle in loadConfig', () => {
    const cfg = loadConfig({ BOT_SLUG: 'github-actions', REVIEW_COMMAND_BOT: '@litecr' });
    assert.equal(cfg.bot, 'github-actions');
    assert.equal(cfg.botLogin, 'github-actions[bot]');
    assert.equal(cfg.commandBot, 'litecr');
    assert.equal(cfg.command, '@litecr review');
  });

  it('uses commandBot in runControlTask confirmation comments', async () => {
    const posted: string[] = [];
    const gh: GitHubClient = async <T = unknown>(method: string, url: string, opts?: { body?: unknown }): Promise<T> => {
      if (method === 'GET' && url.endsWith('/pulls/7')) return { number: 7, title: 't', state: 'open', head: { sha: 'abc', ref: 'f' }, base: { sha: 'def', ref: 'main' } } as T;
      if (method === 'GET' && url.endsWith('/issues/comments/99')) return { id: 99, body: '@litecr pause', created_at: '2026-12-05T00:00:00Z', user: { login: 'alice', type: 'User' } } as T;
      if (method === 'GET' && url.includes('/collaborators/alice/permission')) return { permission: 'write' } as T;
      if (method === 'POST' && url.endsWith('/graphql')) return { data: { repository: { pullRequest: { comments: { pageInfo: { hasPreviousPage: false }, nodes: [] } } } } } as T;
      if (method === 'GET' && url.includes('/reactions')) return [] as T;
      if (method === 'POST' && url.includes('/reactions')) return {} as T;
      if (method === 'POST' && url.endsWith('/issues/7/comments')) {
        posted.push(String((opts?.body as { body?: string })?.body || ''));
        return { id: 100 } as T;
      }
      throw new Error(`unexpected ${method} ${url}`);
    };
    const res = await runControlTask(
      { repo: 'acme/app', pr: 7, trigger: 'pause', commentId: 99 },
      {
        gh,
        config: {
          bot: 'github-actions',
          botLogin: 'github-actions[bot]',
          command: '@litecr review',
          commandBot: 'litecr',
          authors: [],
          api: 'https://api.github.com',
        },
      },
    );
    assert.equal(res.status, 'done');
    assert.equal(res.paused, true);
    assert.equal(posted.length, 1);
    assert.match(posted[0]!, /@litecr review/);
    assert.match(posted[0]!, /@litecr resume/);
    assert.doesNotMatch(posted[0]!, /@github-actions/);
  });
});

describe('parseActionEvent & helpers', () => {
  it('parses check levels and booleans', () => {
    assert.equal(parseCheckLevel(undefined), 'info');
    assert.equal(parseCheckLevel('STRICT'), 'strict');
    assert.equal(parseCheckLevel('full'), 'full');
    assert.throws(() => parseCheckLevel('invalid'));
    assert.equal(parseBool('', true), true);
    assert.equal(parseBool('false', true), false);
    assert.equal(parseBool('yes', false), true);
    assert.throws(() => parseBool('maybe', false));
  });

  it('detects fork pull requests accurately', () => {
    assert.equal(isForkPullRequest({
      repository: { full_name: 'acme/app' },
      pull_request: { number: 1, head: { sha: 'a', repo: { full_name: 'acme/app' } } },
    }), false);
    assert.equal(isForkPullRequest({
      repository: { full_name: 'acme/app' },
      pull_request: { number: 1, head: { sha: 'a', repo: { full_name: 'contributor/app' } } },
    }), true);
    assert.equal(isForkPullRequest({
      repository: { full_name: 'acme/app' },
      pull_request: { number: 1, head: { sha: 'a', repo: null } },
    }), true);
  });

  it('handles pull_request events with draft, closed, action, and author filters', () => {
    const base: ActionEventPayload = {
      action: 'opened',
      repository: { full_name: 'acme/app' },
      pull_request: { number: 12, draft: false, state: 'open', user: { login: 'Alice' }, head: { sha: 'deadbeef' } },
    };
    const ok = parseActionEvent('pull_request', base, { botSlug: 'github-actions', mention: 'litecr', verdicts: true, diagrams: true });
    assert.deepEqual(ok.task, { trigger: 'auto', repo: 'acme/app', pr: 12, headSha: 'deadbeef', verdicts: true, diagrams: true });

    assert.equal(parseActionEvent('pull_request', { ...base, action: 'edited' }, { botSlug: 'github-actions' }).task, null);
    assert.equal(parseActionEvent('pull_request', { ...base, pull_request: { ...base.pull_request!, draft: true } }, { botSlug: 'github-actions' }).task, null);
    assert.equal(parseActionEvent('pull_request', { ...base, pull_request: { ...base.pull_request!, state: 'closed' } }, { botSlug: 'github-actions' }).task, null);
    assert.equal(parseActionEvent('pull_request', base, { botSlug: 'github-actions', authors: ['bob'] }).task, null);
    assert.ok(parseActionEvent('pull_request', base, { botSlug: 'github-actions', authors: ['alice'] }).task);
    assert.ok(parseActionEvent('pull_request_target', base, { botSlug: 'github-actions' }).task);
  });

  it('handles issue_comment commands, thread replies, and workflow_dispatch', () => {
    const commentEvt: ActionEventPayload = {
      action: 'created',
      repository: { full_name: 'acme/app' },
      issue: { number: 5, pull_request: {} },
      comment: { id: 42, body: '@litecr review', user: { login: 'alice', type: 'User' } },
    };
    assert.deepEqual(
      parseActionEvent('issue_comment', commentEvt, { botSlug: 'github-actions', mention: 'litecr' }).task,
      { trigger: 'command', repo: 'acme/app', pr: 5, commentId: 42 },
    );
    assert.deepEqual(
      parseActionEvent('issue_comment', { ...commentEvt, comment: { ...commentEvt.comment!, body: '@litecr pause' } }, { botSlug: 'github-actions', mention: 'litecr' }).task,
      { trigger: 'pause', repo: 'acme/app', pr: 5, commentId: 42 },
    );
    assert.equal(
      parseActionEvent('issue_comment', { ...commentEvt, issue: { number: 5 } }, { botSlug: 'github-actions', mention: 'litecr' }).task,
      null,
    );
    assert.equal(
      parseActionEvent('issue_comment', { ...commentEvt, comment: { ...commentEvt.comment!, user: { login: 'github-actions[bot]', type: 'Bot' } } }, { botSlug: 'github-actions', mention: 'litecr' }).task,
      null,
    );

    const threadEvt: ActionEventPayload = {
      action: 'created',
      repository: { full_name: 'acme/app' },
      pull_request: { number: 5, head: { sha: 'abc' } },
      comment: { id: 88, in_reply_to_id: 77, body: 'fixed!', user: { login: 'alice', type: 'User' } },
    };
    assert.deepEqual(
      parseActionEvent('pull_request_review_comment', threadEvt, { botSlug: 'github-actions' }).task,
      { trigger: 'thread', repo: 'acme/app', pr: 5, commentId: 88, rootId: 77 },
    );
    assert.equal(
      parseActionEvent('pull_request_review_comment', { ...threadEvt, comment: { ...threadEvt.comment!, in_reply_to_id: null } }, { botSlug: 'github-actions' }).task,
      null,
    );

    assert.deepEqual(
      parseActionEvent('workflow_dispatch', { repository: { full_name: 'acme/app' }, sender: { login: 'alice' } }, { botSlug: 'github-actions', prOverride: 9 }).task,
      { trigger: 'rerun', repo: 'acme/app', pr: 9, requester: 'alice' },
    );
    assert.equal(
      parseActionEvent('workflow_dispatch', { repository: { full_name: 'acme/app' } }, { botSlug: 'github-actions' }).task,
      null,
    );
  });
});

describe('resolveBotThreads', () => {
  it('resolves only unresolved threads owned by the bot on the matching repo and PR', async () => {
    const resolvedIds: string[] = [];
    const gh: GitHubClient = async <T = unknown>(_method: string, _url: string, opts?: { body?: unknown }): Promise<T> => {
      const b = opts?.body as { query: string; variables: Record<string, unknown> };
      if (b.query.includes('nodes(ids:')) {
        return {
          data: {
            nodes: [
              { id: 'T_OK', isResolved: false, pullRequest: { number: 10, repository: { nameWithOwner: 'acme/app' } }, comments: { nodes: [{ author: { login: 'github-actions' } }] } },
              { id: 'T_ALREADY', isResolved: true, pullRequest: { number: 10, repository: { nameWithOwner: 'acme/app' } }, comments: { nodes: [{ author: { login: 'github-actions' } }] } },
              { id: 'T_OTHER_PR', isResolved: false, pullRequest: { number: 11, repository: { nameWithOwner: 'acme/app' } }, comments: { nodes: [{ author: { login: 'github-actions' } }] } },
              { id: 'T_HUMAN', isResolved: false, pullRequest: { number: 10, repository: { nameWithOwner: 'acme/app' } }, comments: { nodes: [{ author: { login: 'alice' } }] } },
            ],
          },
        } as T;
      }
      resolvedIds.push(String(b.variables.id));
      return { data: { resolveReviewThread: { thread: { isResolved: true } } } } as T;
    };

    const count = await resolveBotThreads(gh, {
      api: 'https://api.github.com',
      bot: 'github-actions',
      repo: 'acme/app',
      pr: 10,
      ids: ['T_OK', 'T_ALREADY', 'T_OTHER_PR', 'T_HUMAN', 'T_OK'],
    });
    assert.equal(count, 1);
    assert.deepEqual(resolvedIds, ['T_OK']);
  });
});

describe('executeAction', () => {
  it('writes outputs and summary, enforces strict/full gating, and downgrades thread/diagram errors to warnings', async () => {
    const dir = makeTmpDir();
    try {
      const eventPath = writeJson(dir, 'event.json', {
        action: 'opened',
        repository: { full_name: 'acme/app' },
        pull_request: {
          number: 3,
          draft: false,
          state: 'open',
          user: { login: 'alice' },
          head: { sha: 'abc1234', repo: { full_name: 'acme/app' } },
        },
      });
      const outPath = path.join(dir, 'out.txt');
      const sumPath = path.join(dir, 'sum.md');

      let capturedTask: TaskPayload | undefined;
      let resolveCalled = false;
      let diagramCalled = false;
      const logs: string[] = [];

      const outcome = await executeAction({
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outPath,
        GITHUB_STEP_SUMMARY: sumPath,
        ANTHROPIC_API_KEY: 'sk-ant-test',
        INPUT_MODEL: 'anthropic:claude-sonnet-5-5',
        INPUT_CHECK: 'strict',
        INPUT_DIAGRAM: 'auto',
      }, {
        checkGitFn: () => {},
        log: (...a) => logs.push(a.join(' ')),
        runTaskFn: async task => {
          capturedTask = task;
          return {
            status: 'done',
            verdict: 'blocking',
            findings: 2,
            head: 'abc1234',
            reviewUrl: 'https://github.com/acme/app/pull/3#pullrequestreview-1',
            resolve: ['T_1'],
            diagram: { head: 'abc1234', title: 't', summary: 's', stats: null, hero: { alt: 'a', light: 'a.svg' }, sections: [], assets: [] },
          };
        },
        resolveThreadsFn: async () => { resolveCalled = true; throw new Error('403 Resource not accessible'); },
        publishDiagramFn: async () => { diagramCalled = true; throw new Error('403 Resource not accessible'); },
      });

      assert.equal(outcome.exitCode, 1);
      assert.ok(capturedTask);
      const taskChecked = capturedTask as TaskPayload;
      assert.equal(taskChecked.trigger, 'auto');
      assert.equal(taskChecked.diagrams, true);
      assert.equal(taskChecked.verdicts, undefined);
      assert.equal(resolveCalled, true);
      assert.equal(diagramCalled, true);
      assert.ok(logs.some(l => l.includes('::warning::Could not resolve settled review threads')));
      assert.ok(logs.some(l => l.includes('::warning::Could not publish PR diagram')));

      const outText = fs.readFileSync(outPath, 'utf8');
      assert.match(outText, /status<<LITECR_[0-9a-f]+\ndone\n/);
      assert.match(outText, /verdict<<LITECR_[0-9a-f]+\nblocking\n/);
      assert.match(outText, /review_url<<LITECR_[0-9a-f]+\nhttps:\/\/github\.com\/acme\/app\/pull\/3#pullrequestreview-1\n/);
      const sumText = fs.readFileSync(sumPath, 'utf8');
      assert.match(sumText, /acme\/app#3/);
      assert.match(sumText, /blocking/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips fork pull_request gracefully when no model API key is available, but fails for same-repo PR', async () => {
    const dir = makeTmpDir();
    try {
      const forkEvent = writeJson(dir, 'fork.json', {
        action: 'opened',
        repository: { full_name: 'acme/app' },
        pull_request: {
          number: 8,
          draft: false,
          state: 'open',
          user: { login: 'outsider' },
          head: { sha: '111', repo: { full_name: 'outsider/app' } },
        },
      });
      const forkRes = await executeAction({
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: forkEvent,
      }, { checkGitFn: () => {}, log: () => {} });
      assert.equal(forkRes.exitCode, 0);
      assert.equal(forkRes.result.status, 'skipped');
      assert.match(forkRes.result.reason || '', /fork pull_request/i);

      // Fork PR review comment reply also withholds repository secrets
      const forkReplyEvent = writeJson(dir, 'fork-reply.json', {
        action: 'created',
        repository: { full_name: 'acme/app' },
        pull_request: {
          number: 8,
          draft: false,
          state: 'open',
          user: { login: 'outsider' },
          head: { sha: '111', repo: { full_name: 'outsider/app' } },
        },
        comment: { id: 901, in_reply_to_id: 900, body: 'fixed', user: { login: 'maintainer', type: 'User' } },
      });
      const forkReplyRes = await executeAction({
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_EVENT_NAME: 'pull_request_review_comment',
        GITHUB_EVENT_PATH: forkReplyEvent,
      }, { checkGitFn: () => {}, log: () => {} });
      assert.equal(forkReplyRes.exitCode, 0);
      assert.equal(forkReplyRes.result.status, 'skipped');
      assert.match(forkReplyRes.result.reason || '', /fork pull_request_review_comment/i);

      // Same-repo PR authored/triggered by dependabot[bot] only gets Dependabot secrets
      const sameEvent = writeJson(dir, 'same.json', {
        action: 'opened',
        repository: { full_name: 'acme/app' },
        pull_request: {
          number: 9,
          draft: false,
          state: 'open',
          user: { login: 'alice' },
          head: { sha: '222', repo: { full_name: 'acme/app' } },
        },
      });
      const depRes = await executeAction({
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_ACTOR: 'dependabot[bot]',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: sameEvent,
      }, { checkGitFn: () => {}, log: () => {} });
      assert.equal(depRes.exitCode, 0);
      assert.equal(depRes.result.status, 'skipped');
      assert.match(depRes.result.reason || '', /dependabot\[bot\]/i);

      // Regular same-repo PR missing an API key still fails loudly
      await assert.rejects(
        () => executeAction({
          GITHUB_TOKEN: 'ghs_test',
          GITHUB_ACTOR: 'alice',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: sameEvent,
        }, { checkGitFn: () => {}, log: () => {} }),
        /ANTHROPIC_API_KEY/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows pause/resume commands without a model API key', async () => {
    const dir = makeTmpDir();
    try {
      const pauseEvent = writeJson(dir, 'pause.json', {
        action: 'created',
        repository: { full_name: 'acme/app' },
        issue: { number: 4, pull_request: {} },
        comment: { id: 55, body: '@litecr pause', user: { login: 'alice', type: 'User' } },
      });
      const outcome = await executeAction({
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: pauseEvent,
      }, {
        log: () => {},
        runTaskFn: async task => {
          assert.equal(task.trigger, 'pause');
          return { status: 'done', paused: true };
        },
      });
      assert.equal(outcome.exitCode, 0);
      assert.equal(outcome.result.status, 'done');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
