// Run locally: node --test .github/scripts/rename-scope.test.cjs
const assert = require('node:assert/strict');
const { test } = require('node:test');
const createChecks = require('./pr-check-common.cjs');
const checkSize = require('./check-file-size.cjs');
const checkExif = require('./check-exif.cjs');

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const mergeBase = 'c'.repeat(40);
const blob = 'd'.repeat(40);
const otherBlob = 'e'.repeat(40);
const params = { owner: 'upstream', repo: 'photos', pull_number: 42, request: { timeout: 15000 } };
const renamed = (overrides = {}) => ({
  status: 'renamed', filename: 'M/new/photo.jpg', previous_filename: 'M/old/photo.jpg', sha: blob,
  raw_url: 'https://untrusted.invalid/file', ...overrides,
});

function fixture(options = {}) {
  const files = options.files ?? [renamed()];
  const pr = {
    number: 42, state: 'open', body: '', changed_files: files.length,
    base: { sha: base, repo: { owner: { login: 'upstream' }, name: 'photos' } },
    head: { sha: head, repo: { owner: { login: 'forker' }, name: 'fork' } },
    ...options.pr,
  };
  const calls = { compare: [], contents: [], failures: [], logs: [], summary: [] };
  const core = {
    info: text => calls.logs.push(text), setFailed: text => calls.failures.push(text),
    summary: {
      addHeading: text => calls.summary.push(text), addRaw: text => calls.summary.push(text), write: async () => {},
    },
  };
  const github = {
    rest: {
      pulls: { get: async () => ({ data: pr }), listFiles: async () => ({ data: files }) },
      repos: { compareCommits: async input => {
        calls.compare.push(input);
        if (options.compareError) throw options.compareError;
        return { data: options.compareData ?? { merge_base_commit: { sha: mergeBase } } };
      } },
    },
    request: async (route, input) => {
      calls.contents.push({ route, ...input });
      if (options.contentError) throw options.contentError;
      return { data: options.content ? options.content(input) : { type: 'file', sha: blob, size: 1024 * 1024 + 1 } };
    },
  };
  return { pr, files, github, core, calls, checks: createChecks({ github, core }) };
}

test('shared selection exempts an unchanged image rename only after merge-base Contents verification', async () => {
  const f = fixture();
  assert.deepEqual(await f.checks.selectImages(params, f.pr, f.files), []);
  assert.deepEqual(f.calls.compare, [{
    owner: 'upstream', repo: 'photos', base, head, request: { timeout: 15000 },
  }]);
  assert.deepEqual(f.calls.contents, [{
    route: 'GET /repos/{owner}/{repo}/contents/M/old/photo.jpg',
    owner: 'upstream', repo: 'photos', ref: mergeBase,
    headers: { accept: 'application/vnd.github.object+json' }, request: { timeout: 15000 },
  }]);
});

test('size runner skips a verified unchanged rename without reading its oversized head', async () => {
  const f = fixture();
  await checkSize({ github: f.github, core: f.core, context: {
    repo: { owner: 'upstream', repo: 'photos' }, eventName: 'pull_request',
    payload: { pull_request: { number: 42, head: { sha: head }, base: { sha: base } } },
  } });
  assert.deepEqual(f.calls.failures, []);
  assert.equal(f.calls.contents.length, 1);
  assert.equal(f.calls.contents[0].ref, mergeBase);
  assert.match(f.calls.logs.join('\n'), /No changed images/);
});

test('EXIF runner skips a verified unchanged rename without head download, temporary files or parser execution', async () => {
  const f = fixture();
  const operations = [];
  const forbidden = name => () => { operations.push(name); throw new Error(`Unexpected ${name}`); };
  await checkExif({ github: f.github, core: f.core, context: {
    repo: { owner: 'upstream', repo: 'photos' }, eventName: 'pull_request',
    payload: { pull_request: { number: 42, head: { sha: head }, base: { sha: base } } },
  }, load: name => {
    if (name === 'node:child_process') return { execFile: forbidden('execFile') };
    if (name === 'node:fs/promises') return {
      mkdtemp: forbidden('mkdtemp'), writeFile: forbidden('writeFile'), rm: forbidden('rm'),
    };
    return require(name);
  } });
  assert.deepEqual(f.calls.failures, []);
  assert.deepEqual(operations, []);
  assert.equal(f.calls.compare.length, 1);
  assert.equal(f.calls.contents.length, 1);
  assert.equal(f.calls.contents[0].ref, mergeBase);
  assert.equal(f.calls.contents[0].owner, 'upstream');
  assert.match(f.calls.logs.join('\n'), /No changed images/);
});

test('scope keeps modified, added and copied images and non-image-to-image renames without comparison', async () => {
  const files = [renamed({ status: 'added' }), renamed({ status: 'modified' }), renamed({ status: 'copied' }),
    renamed({ previous_filename: 'M/source.txt' }), renamed({ previous_filename: undefined }),
    renamed({ status: 'removed' }), renamed({ filename: 'M/new.txt' })];
  const f = fixture({ files });
  assert.deepEqual(await f.checks.selectImages(params, f.pr, files), files.slice(0, 5));
  assert.deepEqual(f.calls.compare, []);
  assert.deepEqual(f.calls.contents, []);
});

test('renamed images with modifications, non-files or unverified responses remain in scope', async () => {
  for (const data of [{ type: 'file', sha: otherBlob }, { type: 'symlink', sha: blob },
    { type: 'dir', sha: blob }, { type: 'file', sha: blob, submodule_git_url: 'ignored' }, [], {}, null]) {
    const f = fixture({ content: () => data });
    assert.deepEqual(await f.checks.selectImages(params, f.pr, f.files), f.files);
  }
});

test('special old paths use encoded fixed Contents routes and upstream merge-base even without base.repo', async () => {
  const files = [renamed({ previous_filename: "#/旧 %?#{}name.jpg" }), renamed({ filename: 'M/new/two.png' })];
  const f = fixture({ files, pr: { base: { sha: base } } });
  assert.deepEqual(await f.checks.selectImages(params, f.pr, f.files), []);
  assert.equal(f.calls.compare.length, 1);
  assert.equal(f.calls.contents[0].route,
    'GET /repos/{owner}/{repo}/contents/%23/%E6%97%A7%20%25%3F%23%7B%7Dname.jpg');
  assert.ok(f.calls.contents.every(call => call.ref === mergeBase && call.owner === 'upstream' && call.repo === 'photos'));
  assert.ok(!JSON.stringify(f.calls).includes('untrusted.invalid'));
});

test('comparison failures, missing merge-base and unknown Contents errors fail closed', async () => {
  for (const options of [{ compareError: new Error('private API details') },
    { compareData: {} }, { compareData: { merge_base_commit: { sha: 'not-a-sha' } } },
    { contentError: Object.assign(new Error('private API details'), { status: 403 }) },
    { contentError: Object.assign(new Error('private API details'), { status: 404 }) },
    { files: [renamed({ sha: '' })] }]) {
    const f = fixture(options);
    await assert.rejects(() => f.checks.selectImages(params, f.pr, f.files));
    await checkSize({ github: f.github, core: f.core, context: {
      repo: { owner: 'upstream', repo: 'photos' }, eventName: 'pull_request',
      payload: { pull_request: { number: 42, head: { sha: head }, base: { sha: base } } },
    } });
    assert.match(f.calls.failures[0], /incomplete/);
    assert.ok(!f.calls.summary.join('\n').includes('private API details'));
  }
});

test('unsafe old or new paths cannot gain a rename exemption', async () => {
  for (const bad of ['../photo.jpg', '/photo.jpg', 'M//photo.jpg', 'M/./photo.jpg',
    'M/../photo.jpg', 'M\\photo.jpg', 'M/\u0000photo.jpg', 'M/\nphoto.jpg']) {
    for (const field of ['filename', 'previous_filename']) {
      const f = fixture({ files: [renamed({ [field]: bad })] });
      await assert.rejects(() => f.checks.selectImages(params, f.pr, f.files));
      assert.equal(f.calls.contents.length, 0);
    }
  }
});
