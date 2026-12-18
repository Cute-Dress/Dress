import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { acknowledge, resolveHead, dispatch, report } = require('./auto-fix.cjs');
const yaml = readFileSync(new URL('../workflows/auto_fix.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('all privileged jobs load only scripts checked out from the trusted event SHA', () => {
  for (const job of ['auto-fix', 'recheck', 'report']) {
    const block = yaml.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
    assert.match(block, /contents: (?:read|write)/);
    const checkout = block.indexOf('- name: Checkout trusted automation');
    assert.ok(checkout >= 0, `${job} has a trusted checkout`);
    const settings = block.slice(checkout).split(/\n      - name:/)[0];
    for (const setting of [
      'repository: ${{ github.repository }}', 'ref: ${{ github.sha }}',
      'persist-credentials: false', 'fetch-depth: 1',
      'sparse-checkout: .github/scripts', 'path: auto-fix-trusted',
    ]) assert.ok(settings.includes(setting), `${job}: ${setting}`);
    const calls = [...block.matchAll(/script: \|\n((?: {12}[^\n]*(?:\n|$))+)/g)];
    assert.ok(calls.length > 0);
    for (const [, body] of calls) {
      const call = body.trimEnd();
      assert.match(call, /^ {12}await require\(process\.env\.GITHUB_WORKSPACE \+ '\/auto-fix-trusted\/\.github\/scripts\/auto-fix\.cjs'\)\.(acknowledge|resolveHead|dispatch|report)\(\{ [\w, ]+ \}\);$/);
      assert.ok(checkout < block.indexOf(call), 'trusted checkout precedes execution');
    }
    assert.equal((block.match(/script: \|/g) || []).length, calls.length);
  }
});

test('PR checkout cannot replace the sibling trusted script tree', () => {
  const block = yaml.split('\n  auto-fix:\n')[1].split('\n  recheck:\n')[0];
  assert.match(block, /defaults:\n      run:\n        working-directory: auto-fix-images/);
  const root = block.indexOf('- name: Checkout Repository');
  const trusted = block.indexOf('- name: Checkout trusted automation');
  const pr = block.indexOf('- name: Checkout PR branch');
  assert.ok(root < trusted && trusted < pr);
  assert.match(block.slice(root, trusted), /path: auto-fix-images/);
  assert.match(block.slice(root, trusted), /persist-credentials: false/);
  assert.equal((block.match(/uses: actions\/checkout@/g) || []).length, 2);
});
const head = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const other = 'c'.repeat(40);
const context = {
  repo: { owner: 'owner', repo: 'repo' }, issue: { number: 505 },
  payload: { repository: { default_branch: 'master' } },
};
const size = 'check_file_size.yml';
const exif = 'check_exif.yml';

test('acknowledgement reacts and exposes the progress comment ID', async () => {
  const calls = [];
  const github = { rest: {
    reactions: { createForIssueComment: async data => calls.push(data) },
    issues: { createComment: async data => { calls.push(data); return { data: { id: 123 } }; } },
  } };
  const output = {};
  await acknowledge({ github, context: { ...context, payload: { comment: { id: 42 } } }, core: {
    setOutput: (key, value) => { output[key] = value; },
  } });
  assert.deepEqual(calls[0], { owner: 'owner', repo: 'repo', comment_id: 42, content: 'rocket' });
  assert.equal(calls[1].issue_number, 505);
  assert.match(calls[1].body, /Auto-fix initiated/);
  assert.deepEqual(output, { comment_id: 123 });
});

test('acknowledgement still creates a progress comment when the reaction is forbidden', async () => {
  const secret = 'reaction-secret-token';
  const error = Object.freeze(Object.assign(new Error(secret), {
    status: 403, response: { data: secret }, request: { headers: { authorization: secret } },
  }));
  const calls = [];
  const warnings = [];
  const output = {};
  const github = { rest: {
    reactions: { createForIssueComment: async () => { calls.push('reaction'); throw error; } },
    issues: { createComment: async () => { calls.push('comment'); return { data: { id: 123 } }; } },
  } };
  await acknowledge({ github, context: { ...context, payload: { comment: { id: 42 } } }, core: {
    setOutput: (key, value) => { output[key] = value; },
    warning: (...args) => warnings.push(args),
  } });
  assert.deepEqual(calls, ['reaction', 'comment']);
  assert.deepEqual(output, { comment_id: 123 });
  assert.deepEqual(warnings, [['Unable to add the auto-fix acknowledgement reaction; continuing.']]);
  assert.ok(!JSON.stringify(warnings).includes(secret));
  assert.equal(error.message, secret);
  assert.equal(error.status, 403);
});

test('acknowledgement completes without a comment ID when the progress comment is rejected', async () => {
  const secret = 'comment-secret-token';
  const error = Object.freeze(Object.assign(new Error(secret), {
    status: 403, response: { data: secret }, request: { headers: { authorization: secret } },
  }));
  const calls = [];
  const warnings = [];
  const output = {};
  const github = { rest: {
    reactions: { createForIssueComment: async () => { calls.push('reaction'); } },
    issues: { createComment: async () => { calls.push('comment'); throw error; } },
  } };
  await acknowledge({ github, context: { ...context, payload: { comment: { id: 42 } } }, core: {
    setOutput: (key, value) => { output[key] = value; },
    warning: (...args) => warnings.push(args),
  } });
  assert.deepEqual(calls, ['reaction', 'comment']);
  assert.deepEqual(output, {});
  assert.deepEqual(warnings, [['Unable to create the auto-fix progress comment; continuing.']]);
  assert.ok(!JSON.stringify(warnings).includes(secret));
  assert.equal(error.message, secret);
  assert.equal(error.status, 403);
});

test('acknowledgement completes when both APIs reject without exposing error metadata', async () => {
  const secret = 'both-apis-secret-token';
  const errors = [403, 500].map(status => Object.freeze(Object.assign(new Error(secret), {
    status, response: { data: secret }, request: { headers: { authorization: secret } },
  })));
  const calls = [];
  const warnings = [];
  const output = {};
  const github = { rest: {
    reactions: { createForIssueComment: async () => { calls.push('reaction'); throw errors[0]; } },
    issues: { createComment: async () => { calls.push('comment'); throw errors[1]; } },
  } };
  await acknowledge({ github, context: { ...context, payload: { comment: { id: 42 } } }, core: {
    setOutput: (key, value) => { output[key] = value; },
    warning: (...args) => warnings.push(args),
  } });
  assert.deepEqual(calls, ['reaction', 'comment']);
  assert.deepEqual(output, {});
  assert.deepEqual(warnings, [
    ['Unable to add the auto-fix acknowledgement reaction; continuing.'],
    ['Unable to create the auto-fix progress comment; continuing.'],
  ]);
  assert.ok(!JSON.stringify(warnings).includes(secret));
  assert.deepEqual(errors.map(error => [error.message, error.status]), [[secret, 403], [secret, 500]]);
});

test('head resolution outputs push metadata only for an available open PR', async () => {
  for (const [state, repo, valid] of [
    ['open', { clone_url: 'https://github.com/fork/repo.git' }, true],
    ['closed', { clone_url: 'https://github.com/fork/repo.git' }, false],
    ['open', null, false],
  ]) {
    const output = {};
    const failures = [];
    const github = { rest: { pulls: { get: async data => {
      assert.deepEqual(data, { owner: 'owner', repo: 'repo', pull_number: 505 });
      return { data: { state, head: { repo, ref: 'master', sha: head }, base: { sha: previous } } };
    } } } };
    await resolveHead({ github, context, core: {
      setOutput: (key, value) => { output[key] = value; }, setFailed: value => failures.push(value),
    } });
    assert.deepEqual(output, valid ? {
      head_ref: 'master', head_sha: head, base_sha: previous, push_url: repo.clone_url,
    } : {});
    assert.equal(failures.length, valid ? 0 : 1);
  }
});

async function runDispatch({ heads, failed = [], pushed = head }) {
  const attempted = [];
  const output = {};
  const failures = [];
  let queries = 0;
  let waits = 0;
  const github = { rest: {
    pulls: { get: async () => {
      const sha = heads[Math.min(queries++, heads.length - 1)];
      return { data: { state: sha === 'closed' ? 'closed' : 'open', head: { sha } } };
    } },
    actions: { createWorkflowDispatch: async data => {
      attempted.push(data.workflow_id);
      assert.equal(data.ref, 'master');
      assert.deepEqual(data.inputs, { pr_number: '505', head_sha: head });
      if (failed.includes(data.workflow_id)) throw new Error('Unavailable');
    } },
  } };
  const core = {
    setOutput: (key, value) => { output[key] = value; },
    setFailed: value => failures.push(value), warning: () => {},
  };
  await dispatch({ github, context, core, process: { env: { HEAD_SHA: pushed, PREVIOUS_SHA: previous } }, setTimeout: fn => { waits++; fn(); } });
  return { attempted, requests: output.requests, failed: failures.length > 0, queries, waits };
}

test('dispatch waits for the pushed commit and requests both checks', async () => {
  assert.deepEqual(await runDispatch({ heads: [previous, head] }), {
    attempted: [size, exif], requests: `${size}, ${exif}`, failed: false, queries: 4, waits: 1,
  });
});

test('second check is still requested when the first dispatch fails', async () => {
  const result = await runDispatch({ heads: [head], failed: [size] });
  assert.deepEqual(result.attempted, [size, exif]);
  assert.equal(result.requests, exif);
  assert.equal(result.failed, true);
});

test('head moving between requests keeps only the accepted request', async () => {
  const result = await runDispatch({ heads: [head, head, other] });
  assert.deepEqual(result.attempted, [size]);
  assert.equal(result.requests, size);
  assert.equal(result.failed, true);
});

test('invalid, stale, closed and timed-out requests never dispatch', async () => {
  for (const input of [{ heads: [], pushed: '' }, { heads: [other] }, { heads: ['closed'] }, { heads: [previous] }]) {
    const result = await runDispatch(input);
    assert.deepEqual(result.attempted, []);
    assert.equal(result.failed, true);
    assert.ok(result.waits < 20);
  }
});

test('compression failure remains a failed job even when notification succeeds', () => {
  const block = yaml.split('\n  auto-fix:\n')[1].split('\n  recheck:\n')[0];
  assert.match(block, /name: Fail when compression did not complete\s+if:.*always\(\).*steps\.compress\.outcome == 'failure'[\s\S]*?exit 1/);
});

test('workflow never grants action-write to the image processing job', () => {
  assert.match(yaml, /\n  recheck:[\s\S]+?if:.*push_reason == 'pushed'[\s\S]+?actions: write/);
  assert.doesNotMatch(yaml.split('\n  recheck:')[0], /actions: write/);
});

test('completion comment publication is best effort with a safe summary for create and update failures', async () => {
  for (const commentId of ['', '5050']) {
    const secret = 'report-secret-token';
    const error = Object.freeze(Object.assign(new Error(secret), {
      status: 403, response: { data: secret }, request: { headers: { authorization: secret } },
    }));
    const warnings = [];
    const summaryCalls = [];
    const calls = [];
    const summary = {
      addHeading: (...args) => { summaryCalls.push(['heading', ...args]); return summary; },
      addRaw: (...args) => { summaryCalls.push(['raw', ...args]); return summary; },
      write: async () => { summaryCalls.push(['write']); },
    };
    const github = { rest: { issues: {
      createComment: async () => { calls.push('create'); throw error; },
      updateComment: async () => { calls.push('update'); throw error; },
    } } };
    await report({ github, context, core: {
      warning: (...args) => warnings.push(args), summary,
    }, process: { env: {
      COMPRESS_OUTCOME: 'failure', PUSH_OUTCOME: 'failure',
      COMMENT_ID: commentId, FAILED_LIST: secret,
    } } });
    assert.deepEqual(calls, [commentId ? 'update' : 'create']);
    assert.deepEqual(warnings, [['Unable to publish the auto-fix completion comment; continuing.']]);
    assert.deepEqual(summaryCalls, [
      ['heading', 'Auto-fix notification unavailable'],
      ['raw', 'Image processing/recheck outcomes are shown in this workflow; the completion comment could not be published.', true],
      ['write'],
    ]);
    assert.ok(!JSON.stringify([warnings, summaryCalls]).includes(secret));
    assert.equal(error.message, secret);
    assert.equal(error.status, 403);
  }
});

test('completion distinguishes no change, denied push and every dispatch result', async () => {
  for (const [reason, requests, outcome, expected] of [
    ['no_changes', '', 'success', /no rechecks requested/i],
    ['push_denied', '', 'failure', /fix the images locally/i],
    ['push_rejected', '', 'failure', /nothing was pushed/i],
    ['pushed', '', 'success', /no rechecks were requested/i],
    ['pushed', exif, 'success', /only this recheck was requested/i],
    ['pushed', `${size}, ${exif}`, 'success', /both rechecks requested/i],
  ]) {
    let comment;
    const github = { rest: { issues: { updateComment: async data => { comment = data; } } } };
    await report({ github, context, core: { warning: () => assert.fail('successful publication must not warn') }, process: { env: {
      COMPRESS_OUTCOME: 'success', PUSH_OUTCOME: outcome, PUSH_REASON: reason,
      REQUESTS: requests, COMMENT_ID: '5050', FAILED_LIST: '${not_evaluated}',
    } } });
    assert.equal(comment.comment_id, 5050);
    assert.match(comment.body, expected);
  }
});
