'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');

const api = () => require('./auto-fix-images.cjs');

test('workflow runs trusted list/clean/verify and commits only after verification, never swallowing commit errors', async () => {
  const workflow = await fs.readFile(path.join(__dirname, '../workflows/auto_fix.yml'), 'utf8');
  const trusted = 'node "$GITHUB_WORKSPACE/auto-fix-trusted/.github/scripts/auto-fix-images.cjs"';
  assert.ok(workflow.includes(`${trusted} list`));
  const clean = workflow.indexOf(`${trusted} clean`);
  const compress = workflow.indexOf('id: compress');
  const verify = workflow.indexOf(`${trusted} verify`);
  const commit = workflow.indexOf('git commit -m');
  const push = workflow.indexOf('out=$(git push');
  assert.ok(clean > 0 && clean < compress && compress < verify && verify < commit && commit < push);
  assert.equal((workflow.match(/git commit -m/g) || []).length, 1);
  assert.doesNotMatch(workflow, /git commit[^\n]*\|\| true/);
  assert.doesNotMatch(workflow, /exiftool -EXIF:all/);
  assert.match(workflow, /id: verify[\s\S]*?if: steps\.compress\.outcome != 'failure'/);
  assert.match(workflow, /id: push\s+if: steps\.compress\.outcome != 'failure' && steps\.verify\.outcome == 'success'/);
});

test('list excludes identical renames and symlinks but includes changed rename content from merge-base', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-fix-list-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  // Disposable fixture commits must not invoke the developer's global signing key.
  git('config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(cwd, 'old.jpg'), 'unchanged image');
  await fs.writeFile(path.join(cwd, 'edit.jpg'), 'original image');
  await fs.writeFile(path.join(cwd, 'document.txt'), 'new image extension');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await fs.rename(path.join(cwd, 'old.jpg'), path.join(cwd, 'new.jpg'));
  await fs.rename(path.join(cwd, 'edit.jpg'), path.join(cwd, 'edited.jpg'));
  await fs.rename(path.join(cwd, 'document.txt'), path.join(cwd, 'document.jpg'));
  await fs.writeFile(path.join(cwd, 'edited.jpg'), 'modified image');
  await fs.writeFile(path.join(cwd, 'new image.PNG'), 'new image');
  git('add', '-A');
  // Construct a Git symlink even on Windows without symlink privileges.
  const blob = git('hash-object', '-w', 'new image.PNG');
  git('update-index', '--add', '--cacheinfo', `120000,${blob},link.jpg`);
  git('commit', '-qm', 'images');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'base-advanced', base);
  await fs.writeFile(path.join(cwd, 'base-only.jpg'), 'base advancement');
  git('add', '.'); git('commit', '-qm', 'advance base');
  const advancedBase = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', head);
  const output = path.join(cwd, 'list.bin');
  await api().list(head, advancedBase, output, { cwd });
  assert.deepEqual((await fs.readFile(output, 'utf8')).split('\0').filter(Boolean).sort(), ['document.jpg', 'edited.jpg', 'new image.PNG']);
});

const exiftool = process.env.AUTO_FIX_TEST_EXIFTOOL || process.env.CHECKS_TEST_EXIFTOOL;
const perl = process.env.AUTO_FIX_TEST_PERL || process.env.CHECKS_TEST_EXIFTOOL_PERL;
const tool = perl ? (_bin, args, options, callback) => execFile(perl, [exiftool, ...args], options, callback) : execFile;
if (perl) tool[promisify.custom] = (_bin, args, options) => promisify(execFile)(perl, [exiftool, ...args], options);
const runTool = args => promisify(tool)(exiftool, args, { encoding: 'utf8' });
// Minimal JPEG and ICC profile from ExifTool's Writer/ICC_Profile test fixtures.
const jpeg = '/9j/2wCEABQQEBkSGScXFycyJh8mMi4mJiYmLj41NTU1NT5EQUFBQUFBREREREREREREREREREREREREREREREREREREREQBFRkZIBwgJhgYJjYmICY2RDYrKzZERERCNUJERERERERERERERERERERERERERERERERERERERERERERERERERP/AABEIAAgACAMBIgACEQEDEQH/xABLAAEBAAAAAAAAAAAAAAAAAAAABgEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AswAf/9k=';
const icc = 'AAAB7E5LT04CIAAAbW50clJHQiBYWVogB88ADAAHABIAOwAWYWNzcEFQUEwAAAAAbm9uZQAAAAEAAAAAAAAAAAAAAAAAAPbWAAEAAAAA0y0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJZGVzYwAAAPAAAABNclhZWgAAAUAAAAAUZ1hZWgAAAVQAAAAUYlhZWgAAAWgAAAAUclRSQwAAAXwAAAAOZ1RSQwAAAYwAAAAOYlRSQwAAAZwAAAAOd3RwdAAAAawAAAAUY3BydAAAAcAAAAAsZGVzYwAAAAAAAAAbTmlrb24gQWRvYmUgUkdCIDQuMC4wLjMwMDAAAAAAAAAAAAAAABtOaWtvbiBBZG9iZSBSR0IgNC4wLjAuMzAwMAAAAABYWVogAAAAAAAAnBkAAE+mAAAE/FhZWiAAAAAAAAA0iwAAoCsAAA+VWFlaIAAAAAAAACYyAAAQLwAAvqBjdXJ2AAAAAAAAAAECMwAAY3VydgAAAAAAAAABAjMAAGN1cnYAAAAAAAAAAQIzAABYWVogAAAAAAAA81QAAQAAAAEWz3RleHQAAAAATmlrb24gSW5jLiAmIE5pa29uIENvcnBvcmF0aW9uIDIwMDEA';

test('real exiftool cleans IPTC/XMP without an EXIF gate, preserves Orientation and ICC, and verifies after processing', { skip: !exiftool }, async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-fix-clean-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'image.jpg');
  const profile = path.join(cwd, 'profile.icc');
  const list = path.join(cwd, 'list.bin');
  await fs.writeFile(file, Buffer.from(jpeg, 'base64'));
  await fs.writeFile(profile, Buffer.from(icc, 'base64'));
  await fs.writeFile(list, 'image.jpg\0');
  await runTool(['-config', '', '-overwrite_original', '-IPTC:City=private-city', '-XMP-iptcCore:CreatorWorkEmail=private-email', file]);
  const before = JSON.parse((await runTool(['-j', '-EXIF:all', file])).stdout)[0];
  assert.deepEqual(Object.keys(before), ['SourceFile']);
  await assert.rejects(api().verify(list, { cwd, execFile: tool, exiftool }), /sensitive/i);
  await api().clean(list, { cwd, execFile: tool, exiftool });
  await api().verify(list, { cwd, execFile: tool, exiftool });
  await runTool(['-config', '', '-overwrite_original', '-Orientation#=6', `-ICC_Profile<=${profile}`, '-Artist=broad-cleaning', '-XMP-photoshop:City=private-city', file]);
  const profileBefore = (await runTool(['-b', '-ICC_Profile', file])).stdout;
  await api().clean(list, { cwd, execFile: tool, exiftool });
  const after = JSON.parse((await runTool(['-j', '-n', '-Orientation', '-Artist', '-IPTC:City', '-XMP-photoshop:City', file])).stdout)[0];
  assert.equal(after.Orientation, 6);
  assert.equal(after.Artist, undefined);
  assert.equal(after.City, undefined);
  assert.equal((await runTool(['-b', '-ICC_Profile', file])).stdout, profileBefore);
  await api().verify(list, { cwd, execFile: tool, exiftool });
  // Simulate a compressor reintroducing metadata: verification must stop commit/push.
  await runTool(['-config', '', '-overwrite_original', '-IPTC:City=private-again', file]);
  await assert.rejects(api().verify(list, { cwd, execFile: tool, exiftool }), error => /sensitive/i.test(error.message) && !error.message.includes('private-again'));
  await fs.writeFile(file, 'not an image');
  await assert.rejects(api().verify(list, { cwd, execFile: tool, exiftool }));
  await fs.writeFile(file, Buffer.concat([Buffer.from(jpeg, 'base64'), Buffer.alloc(1024 * 1024)]));
  await assert.rejects(api().verify(list, { cwd, execFile: tool, exiftool }), /1 MiB/);
});
