import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const yaml = readFileSync(new URL('../workflows/auto_fix.yml', import.meta.url), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function script(job, source = yaml) {
  // Git checkouts on Windows may use CRLF; both extraction patterns expect LF.
  const normalized = source.replace(/\r\n/g, '\n');
  const block = normalized.split(`\n  ${job}:\n`)[1];
  const body = block.match(/\n          script: \|\n((?: {12}[^\n]*\n|\n)+)/)[1];
  return new AsyncFunction('github', 'context', 'core', 'process', 'setTimeout', body);
}

test('inline scripts load identically from LF and CRLF workflows', () => {
  const lf = yaml.replace(/\r\n/g, '\n');
  const crlf = lf.replace(/\n/g, '\r\n');
  for (const job of ['recheck', 'report']) {
    assert.equal(script(job, crlf).toString(), script(job, lf).toString());
  }
});

const dispatch = script('recheck');
const report = script('report');
const head = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const other = 'c'.repeat(40);
const context = {
  repo: { owner: 'owner', repo: 'repo' }, issue: { number: 505 },
  payload: { repository: { default_branch: 'master' } },
};
const size = 'check_file_size.yml';
const exif = 'check_exif.yml';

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
  await dispatch(github, context, core, { env: { HEAD_SHA: pushed, PREVIOUS_SHA: previous } }, fn => { waits++; fn(); });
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

test('workflow never grants action-write to the image processing job', () => {
  assert.match(yaml, /\n  recheck:[\s\S]+?if:.*push_reason == 'pushed'[\s\S]+?actions: write/);
  assert.doesNotMatch(yaml.split('\n  recheck:')[0], /actions: write/);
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
    await report(github, context, {}, { env: {
      COMPRESS_OUTCOME: 'success', PUSH_OUTCOME: outcome, PUSH_REASON: reason,
      REQUESTS: requests, COMMENT_ID: '5050', FAILED_LIST: '${not_evaluated}',
    } });
    assert.equal(comment.comment_id, 5050);
    assert.match(comment.body, expected);
  }
});
