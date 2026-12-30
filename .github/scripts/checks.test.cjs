// Run locally: node --test .github/scripts/checks.test.cjs
// Optional real parser test: CHECKS_TEST_EXIFTOOL=/path/to/exiftool node --test .github/scripts/checks.test.cjs
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');

const workflowDir = path.join(__dirname, '../workflows');
const names = { size: 'file_size', exif: 'exif', content: 'pr_content' };
const workflows = Object.fromEntries(Object.entries(names).map(([id, name]) => [id,
  fs.readFileSync(path.join(workflowDir, `check_${name}.yml`), 'utf8').replace(/\r\n/g, '\n'),
]));
const runners = Object.fromEntries(Object.entries(names).map(([id, name]) => [id,
  require(`./check-${name.replaceAll('_', '-')}.cjs`),
]));

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const blobSha = 'c'.repeat(40);
const moved = 'd'.repeat(40);
const secret = 'metadata-value-must-not-be-logged';
const mib = 1024 * 1024;
const image = (filename = 'M/moe/photo.JPG', status = 'added') => ({ filename, status, sha: blobSha });
const imgBody = '- [x] Submitted';
const body = type => `<!-- pr-type: ${type} -->\r\n- [X] Confirmed`;
const baseContext = { repo: { owner: 'upstream', repo: 'photos' } };
const fileData = { type: 'file', sha: blobSha, size: 3, encoding: 'base64', content: 'YWJj' };
const originalPull = (files, values) => ({
  number: 42, state: 'open', body: imgBody, changed_files: files.length,
  head: { sha: head, repo: { owner: { login: 'forker' }, name: 'photos-fork' } }, base: { sha: base }, ...values,
});
const dispatch = (number, sha) => ({ ...baseContext, eventName: 'workflow_dispatch', payload: {
  inputs: { pr_number: number, head_sha: sha },
} });

async function run(id, options = {}) {
  const files = options.files ?? [image()];
  const before = originalPull(files, options.before);
  const after = { ...before, ...options.after };
  const context = options.context ?? { ...baseContext, eventName: 'pull_request', payload: {
    pull_request: { number: 42, body: 'old event body that should not be used', head: { sha: head }, base: { sha: base } },
  } };
  const calls = { get: [], pages: [], content: [], blob: [] };
  const logs = [];
  const failures = [];
  const lines = [];
  const core = {
    info: text => logs.push(text), setFailed: text => failures.push(text),
    summary: { addHeading: text => lines.push(text), addRaw: text => lines.push(text), write: async () => {} },
  };
  const github = {
    rest: {
      pulls: {
        get: async params => { calls.get.push(params); return { data: calls.get.length === 1 ? before : after }; },
        listFiles: async params => {
          calls.pages.push(params);
          return { data: options.page?.(params.page) ?? files.slice((params.page - 1) * params.per_page, params.page * params.per_page) };
        },
      },
      git: { getBlob: async params => { calls.blob.push(params); return { data: options.blob }; } },
    },
    request: async (route, params) => {
      calls.content.push({ route, ...params });
      if (options.downloadError) throw new Error(secret);
      return { data: options.content?.(calls.content.length) ?? fileData };
    },
  };
  const load = name => options.exec && name === 'node:child_process' ? { execFile: options.exec } : require(name);
  await runners[id]({ github, context, core, load });
  return { calls, failure: failures[0], summary: lines.join('\n'), logs: logs.join('\n') };
}

for (const id of Object.keys(names)) {
  test(`${id}: fork workflow uses read-only permissions and credential-free sparse checkout`, () => {
    const yaml = workflows[id];
    assert.match(yaml, /pull_request:\n\s+types: \[opened, synchronize, reopened, edited\]/);
    assert.match(yaml, /permissions:\n  contents: read\n  pull-requests: read\n\n/);
    assert.doesNotMatch(yaml, /pull_request_target|secrets\.|issues\.|\.createComment/);
    assert.match(yaml, /fetch-depth: 1\n\s+persist-credentials: false\n\s+sparse-checkout: \.github\/scripts/);
    assert.ok(yaml.includes(`/.github/scripts/check-${names[id].replaceAll('_', '-')}.cjs`));
    assert.doesNotMatch(yaml.split('          script: |\n')[1], /\$\{\{/);
  });
  test(`${id}: lists every page and checks snapshots before reading images`, async () => {
    const files = [...Array.from({ length: 100 }, (_, i) => image(`M/moe/${i}.txt`)), image('M/moe/last.JPG')];
    const result = await run(id, { files, exec: fakeExif() });
    assert.equal(result.failure, undefined);
    assert.deepEqual(result.calls.pages.map(x => x.page), [1, 2]);
    assert.ok(result.calls.pages.every(call => call.per_page === 100));
    assert.equal(result.calls.get.length, 2);
    assert.equal(result.calls.content.length, id === 'content' ? 0 : 1);
  });
  test(`${id}: count mismatch, duplicate, head/base moves and cap fail closed`, async () => {
    for (const options of [
      { before: { changed_files: 5 } }, { before: { changed_files: 0 } },
      { files: [image(), image()] }, { before: { changed_files: 3001 } },
      { before: { base: { sha: moved } } },
      { after: { changed_files: 3 } }, { after: { head: { sha: moved } } },
      { after: { base: { sha: moved } } }, { after: { body: body('docs') } },
    ]) {
      const result = await run(id, options);
      assert.match(result.failure, /incomplete/);
      assert.deepEqual(result.calls.content, []);
    }
    const capped = await run(id, { before: { changed_files: 3001 } });
    assert.deepEqual(capped.calls.pages, []);
  });
}

test('accepts exactly 3,000 entries without requesting an unavailable page', async () => {
  const files = [image(), ...Array.from({ length: 2999 }, (_, i) => image(`M/moe/${i}.txt`))];
  const result = await run('content', { files });
  assert.equal(result.failure, undefined);
  assert.equal(result.calls.pages.length, 30);
});

for (const id of ['size', 'exif']) {
  test(`${id}: dispatch is isolated, validates positive integers and 40-hex SHA`, async () => {
    assert.match(workflows[id], /group: .*github\.event_name.*inputs\.pr_number/);
    for (const [number, sha] of [[0, head], ['01', head], ['1e2', head], [' 42', head], [true, head],
      [42.2, head], ['9007199254740992', head], ['42', head + '\n'], ['42', 'not hex'], ['42', ['a']]]) {
      const result = await run(id, { context: dispatch(number, sha) });
      assert.match(result.failure, /incomplete/);
      assert.equal(result.calls.get.length, 0);
    }
    for (const [input, before] of [[moved, {}], [head, { state: 'closed' }]]) {
      const result = await run(id, { context: dispatch('42', input), before });
      assert.match(result.failure, /incomplete/);
      assert.deepEqual(result.calls.pages, []);
    }
    const valid = await run(id, { context: dispatch('42', head.toUpperCase()), exec: fakeExif() });
    assert.equal(valid.failure, undefined);
    assert.equal(valid.calls.get[0].pull_number, 42);
  });
  test(`${id}: skips non-image submissions and removed images`, async () => {
    const docs = await run(id, { before: { body: body('docs') } });
    assert.equal(docs.failure, undefined);
    assert.equal(docs.calls.pages.length, 0);
    const removed = await run(id, { files: [image('M/moe/removed.png', 'removed')] });
    assert.equal(removed.failure, undefined);
    assert.deepEqual(removed.calls.content, []);
  });
}

test('size: at most 1 MiB, with SHA-bound renamed path and escaped summary', async () => {
  const special = image("#/0xVssblt/照 骗%#?'<img>.jpg", 'renamed');
  const equal = await run('size', { files: [special], content: () => ({ ...fileData, size: mib }) });
  assert.equal(equal.failure, undefined);
  assert.deepEqual(equal.calls.content, [{
    route: "GET /repos/{owner}/{repo}/contents/%23/0xVssblt/%E7%85%A7%20%E9%AA%97%25%23%3F'%3Cimg%3E.jpg",
    owner: 'forker', repo: 'photos-fork', ref: head, request: { timeout: 15000 },
    headers: { accept: 'application/vnd.github.object+json' },
  }]);
  const over = await run('size', { files: [special], content: () => ({ ...fileData, size: mib + 1 }) });
  assert.equal(over.failure, 'File size check failed.');
  assert.match(over.summary, /&lt;img&gt;.*1048577 bytes/);
  for (const options of [{ downloadError: true }, { content: () => ({ ...fileData, sha: moved }) },
    { content: () => ({ ...fileData, type: 'symlink' }) }, { content: () => ({ ...fileData, size: null }) }]) {
    const failed = await run('size', options);
    assert.match(failed.failure, /incomplete/);
    assert.doesNotMatch(failed.summary, new RegExp(secret));
  }
});

test('content: image default, checklist with CRLF, placement and exemptions', async () => {
  assert.equal((await run('content', { files: [image('#/0xVssblt/2020-05-20/照 骗.jpg'), image('README.md'), image('PARTIAL_CLONE.md'),
    image('.github/workflows/x.yml'), image('bad/photo.jpg', 'removed')] })).failure, undefined);
  const missing = await run('content', { files: [image('M/moe/removed.jpg', 'removed')], before: { body: '' } });
  assert.match(missing.summary, /Missing checklist[\s\S]*No changed images/);
  const wrong = await run('content', { files: [image('B/moe/wrong.avif'), image('M/root.webp'), image('Z/moe/notes.txt')],
    before: { body: '<!-- pr-type: images -->\r\n- [x] Checked\r\n- [ ] <img src=x>' } });
  assert.equal(wrong.failure, 'PR content check failed.');
  assert.match(wrong.summary, /Complete all checklist items[\s\S]*&lt;img src=x&gt;[\s\S]*B\/moe\/wrong[\s\S]*M\/root[\s\S]*Z\/moe\/notes/);
});

test('content: CI changes stay in .github; docs/others only need a checklist', async () => {
  assert.equal((await run('content', { before: { body: body('ci_wf') }, files: [
    image('.github/workflows/x.yml'),
    image('.github/workflows/old.yml', 'removed'),
    { ...image('.github/scripts/new.cjs', 'renamed'), previous_filename: '.github/scripts/old.cjs' },
    { ...image('.github/scripts/copied.md', 'copied'), previous_filename: 'README.md' },
  ] })).failure, undefined);
  const outside = await run('content', { before: { body: body('ci_wf') }, files: [image('.github\\bad.jpg'), image('README.md')] });
  assert.match(outside.summary, /CI changes must stay/);
  const removedOutside = await run('content', { before: { body: body('ci_wf') }, files: [image('README.md', 'removed')] });
  assert.equal(removedOutside.failure, 'PR content check failed.');
  assert.match(removedOutside.summary, /CI changes must stay[\s\S]*README\.md/);
  const renamedIntoGithub = await run('content', { before: { body: body('ci_wf') }, files: [
    { ...image('.github/moved.md', 'renamed'), previous_filename: 'README.md' },
  ] });
  assert.equal(renamedIntoGithub.failure, 'PR content check failed.');
  assert.match(renamedIntoGithub.summary, /CI changes must stay[\s\S]*README\.md/);
  for (const type of ['docs', 'others', 'typo']) {
    const result = await run('content', { before: { body: body(type) } });
    assert.deepEqual(result.calls.pages, []);
    assert.equal(Boolean(result.failure), type === 'typo');
  }
});

function fakeExif({ tags = {}, fail = false, stdout, stderr = '', onCall = () => {} } = {}) {
  const fake = () => assert.fail('expected promisified execFile');
  fake[promisify.custom] = async (cmd, args, options) => {
    const localFile = args.at(-1);
    onCall({ cmd, args, options, localFile });
    if (fail) throw new Error(secret);
    return { stdout: stdout ?? JSON.stringify([{
      SourceFile: localFile.split(path.sep).join('/'), 'File:FileType': 'JPEG', 'File:MIMEType': 'image/jpeg', ...tags,
    }]), stderr };
  };
  return fake;
}

test('EXIF: uses controlled execFile arguments, with no field values in reports', async () => {
  let call;
  const name = "M/moe/1'$(touch sentinel)#%?.jpg";
  const result = await run('exif', { files: [image(name)], exec: fakeExif({
    tags: { 'XMP-iptcCore:CreatorWorkEmail': secret }, onCall: value => {
      call = value;
      assert.equal(fs.readFileSync(call.localFile, 'utf8'), 'abc');
    },
  }) });
  assert.equal(result.failure, 'High-sensitivity EXIF data detected.');
  assert.ok(result.summary.includes(name));
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(call.cmd, '/usr/bin/exiftool');
  assert.ok(call.args.includes('-GPS:GPSLatitude'));
  assert.ok(call.args.includes('-XMP-iptcCore:CreatorWorkEmail'));
  assert.deepEqual(call.args.slice(-2), ['--', call.localFile]);
  assert.equal(path.basename(call.localFile), 'image');
  assert.equal(call.options.timeout, 10000);
  assert.deepEqual(Object.keys(call.options.env), ['PATH']);
  assert.ok(!fs.existsSync(call.localFile));
  const placeholder = await run('exif', { exec: fakeExif({
    tags: { 'GPS:GPSTimeStamp': '00:00:00', 'GPS:GPSDateStamp': 'undef', 'IPTC:City': ' ' },
  }) });
  assert.equal(placeholder.failure, undefined);
});

test('EXIF: permits the audited namespace repair category and retains every diagnostic', async () => {
  let args;
  const repaired = await run('exif', { exec: fakeExif({
    tags: { 'ExifTool:Warning': '[minor] Fixed incorrect URI for xmlns:customPrefix',
      'ExifTool:Copy1:Warning': '[minor] Fixed incorrect URI for xmlns:otherPrefix' },
    onCall: call => { args = call.args; },
  }) });
  assert.equal(repaired.failure, undefined);
  assert.ok(args.includes('-G1:4'));
  assert.match((await run('exif', { exec: fakeExif({ tags: {
    'ExifTool:Warning': '[minor] Fixed incorrect URI for xmlns:customPrefix',
    'ExifTool:Copy1:Warning': 'Truncated metadata block',
  } }) })).failure, /incomplete/);
});

test('EXIF: permits the confirmed URI repair and still detects sensitive tags', async () => {
  const warning = '[minor] Fixed incorrect URI for xmlns:MicrosoftPhoto';
  const clean = await run('exif', { exec: fakeExif({ tags: { 'ExifTool:Warning': warning } }) });
  assert.equal(clean.failure, undefined);
  const sensitive = await run('exif', { exec: fakeExif({ tags: {
    'ExifTool:Warning': warning, 'XMP-iptcCore:CreatorWorkEmail': secret,
  } }) });
  assert.equal(sensitive.failure, 'High-sensitivity EXIF data detected.');
  for (const tags of [
    { 'ExifTool:Warning': warning + ' extra' },
    { 'ExifTool:Warning': [warning, 'Unknown warning'] },
    { 'ExifTool:Error': warning },
    { 'XMP:Warning': warning },
  ]) {
    assert.match((await run('exif', { exec: fakeExif({ tags }) })).failure, /incomplete/);
  }
});

test('EXIF: an allowed first warning cannot hide a Copy1 Error', async () => {
  const result = await run('exif', { exec: fakeExif({ tags: {
    'ExifTool:Warning': '[minor] Fixed incorrect URI for xmlns:MicrosoftPhoto',
    'ExifTool:Copy1:Error': secret,
  } }) });
  assert.match(result.failure, /EXIF check incomplete/);
  assert.match(result.summary, /Could not download or parse images/);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('EXIF: two allowed warnings cannot hide repeated sensitive tag values', async () => {
  const result = await run('exif', { exec: fakeExif({ tags: {
    'ExifTool:Warning': '[minor] Fixed incorrect URI for xmlns:MicrosoftPhoto',
    'ExifTool:Copy1:Warning': '[minor] Fixed incorrect URI for xmlns:customPrefix',
    'XMP-iptcCore:CreatorWorkEmail': secret,
    'XMP-iptcCore:Copy1:CreatorWorkEmail': secret,
  } }) });
  assert.equal(result.failure, 'High-sensitivity EXIF data detected.');
  assert.match(result.summary, /High-sensitivity EXIF/);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('EXIF: an empty first sensitive tag cannot hide a populated Copy1 tag', async () => {
  const result = await run('exif', { exec: fakeExif({ tags: {
    'XMP-iptcCore:CreatorWorkEmail': '',
    'XMP-iptcCore:Copy1:CreatorWorkEmail': secret,
  } }) });
  assert.equal(result.failure, 'High-sensitivity EXIF data detected.');
  assert.match(result.summary, /High-sensitivity EXIF/);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('EXIF: an unknown diagnostic group cannot borrow the warning allowance', async () => {
  const result = await run('exif', { exec: fakeExif({ tags: {
    'ExifTool:Warning': '[minor] Fixed incorrect URI for xmlns:MicrosoftPhoto',
    'Unknown:Copy1:Warning': '[minor] Fixed incorrect URI for xmlns:customPrefix',
  } }) });
  assert.match(result.failure, /EXIF check incomplete/);
  assert.match(result.summary, /Could not download or parse images/);
});

test('EXIF: fetches a verified Git blob when Contents has no inline data', async () => {
  const result = await run('exif', {
    content: () => ({ ...fileData, encoding: 'none', content: '', download_url: 'https://invalid.example/' }),
    blob: fileData, exec: fakeExif(),
  });
  assert.equal(result.failure, undefined);
  assert.deepEqual(result.calls.blob, [{ owner: 'forker', repo: 'photos-fork', file_sha: blobSha, request: { timeout: 15000 } }]);
});

test('EXIF: API/download/parse failures or warnings are never clean results', async () => {
  for (const options of [
    { downloadError: true }, { content: () => ({ ...fileData, size: 4 }) },
    { content: () => ({ ...fileData, content: 'YW?Jj' }) },
    { exec: fakeExif({ fail: true }) }, { exec: fakeExif({ stdout: secret }) },
    { exec: fakeExif({ tags: { 'ExifTool:Warning': secret } }) },
    { exec: fakeExif({ stderr: secret }) }, { exec: fakeExif({ tags: { 'File:MIMEType': 'text/plain' } }) },
  ]) {
    const result = await run('exif', options);
    assert.match(result.failure, /EXIF check incomplete/);
    assert.match(result.summary, /Could not download or parse images/);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

const realExif = process.env.CHECKS_TEST_EXIFTOOL;
test('EXIF: real parser accepts a clean PNG and rejects sensitive/corrupt inputs', { skip: !realExif }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-fixture-'));
  try {
    // Small PNG fixture, not from a contributor. Exercise two tags by writing them with ExifTool.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP8//8/AwMDEwMYAAAkBgMBXaJOiAAAAABJRU5ErkJggg==', 'base64');
    const fixture = path.join(temp, 'tiny.png');
    const exec = () => assert.fail('expected promisified execFile');
    const invoke = (args, options = {}) => process.env.CHECKS_TEST_EXIFTOOL_PERL
      ? execFileSync(process.env.CHECKS_TEST_EXIFTOOL_PERL, [realExif, ...args], options)
      : execFileSync(realExif, args, options);
    exec[promisify.custom] = (_cmd, args, options) => process.env.CHECKS_TEST_EXIFTOOL_PERL
      ? promisify(execFile)(process.env.CHECKS_TEST_EXIFTOOL_PERL, [realExif, ...args], options)
      : promisify(execFile)(realExif, args, options);
    const check = bytes => run('exif', {
      files: [image('M/moe/tiny.png')], exec,
      content: () => ({ ...fileData, size: bytes.length, content: bytes.toString('base64') }),
    });
    fs.writeFileSync(fixture, png);
    assert.equal((await check(png)).failure, undefined);
    invoke(['-overwrite_original', '-EXIF:ISO=200', fixture], { stdio: 'pipe' });
    assert.equal((await check(fs.readFileSync(fixture))).failure, undefined);
    invoke(['-overwrite_original', `-XMP-iptcCore:CreatorWorkEmail=${secret}`, fixture], { stdio: 'pipe' });
    const sensitive = await check(fs.readFileSync(fixture));
    assert.equal(sensitive.failure, 'High-sensitivity EXIF data detected.');
    assert.ok(!JSON.stringify(sensitive).includes(secret));
    assert.match((await check(Buffer.from('not a PNG'))).failure, /incomplete/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
