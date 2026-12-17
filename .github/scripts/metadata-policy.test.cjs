const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { inspect } = require('./image-metadata.cjs');
const { classify } = require('./exiftool-policy.cjs');
const { clean, verify } = require('./auto-fix-images.cjs');

const repair = '[minor] Fixed incorrect URI for xmlns:alias';
test('diagnostic classification does not trust fixed/minor substrings', () => {
  for (const key of ['ExifTool:Warning', 'ExifTool:Copy1:Warning', 'ExifTool:Copy25:Warning']) {
    assert.equal(classify(key, repair), 'repaired-namespace');
    for (const value of ['Fixed broken metadata', '[minor] Fixed MakerNote entry count',
      '[Minor] Fixed incorrect URI for xmlns:alias', repair + '\nother', repair + '\n', repair + '\r', repair + ' extra',
      '[error] ' + repair, [repair, 'Other warning']]) {
      assert.equal(classify(key, value), 'blocking');
    }
  }
  assert.equal(classify('ExifTool:Copy1:Error', repair), 'blocking');
  assert.equal(classify('XMP:Warning', repair), 'blocking');
});

test('parser output without a runtime version does not block clean or sensitive images', async () => {
  for (const sensitive of [false, true]) {
    const fake = () => {};
    fake[promisify.custom] = async () => ({ stdout: JSON.stringify([{
      SourceFile: 'fixture', 'File:FileType': 'JPEG', 'File:MIMEType': 'image/jpeg',
      ...(sensitive ? { 'XMP-photoshop:City': 'fixture-private-city' } : {}),
    }]), stderr: '' });
    assert.equal(await inspect('fixture', { execFile: fake }), sensitive);
  }
});

const parser = process.env.CHECKS_TEST_EXIFTOOL;
const perl = process.env.CHECKS_TEST_EXIFTOOL_PERL;
const execute = (args, options = {}) => promisify(execFile)(perl || parser,
  perl ? [parser, ...args] : args, { encoding: 'utf8', ...options });
const jpeg = '/9j/2wCEABQQEBkSGScXFycyJh8mMi4mJiYmLj41NTU1NT5EQUFBQUFBREREREREREREREREREREREREREREREREREREREQBFRkZIBwgJhgYJjYmICY2RDYrKzZERERCNUJERERERERERERERERERERERERERERERERERERERERERERERERERP/AABEIAAgACAMBIgACEQEDEQH/xABLAAEBAAAAAAAAAAAAAAAAAAAABgEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AswAf/9k=';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP8//8/AwMDEwMYAAAkBgMBXaJOiAAAAABJRU5ErkJggg==';
const realAdapter = () => {};
realAdapter[promisify.custom] = (_cmd, args, options) => execute(args, options);

const xmpGps = [
  ['GPSLatitude', '37.7749'],
  ['GPSLongitude', '-122.4194'],
  ['GPSAltitude', '123.5'],
  ['GPSDateTime', '2026:01:02 03:04:05Z'],
  ['GPSSpeed', '42.5'],
  ['GPSTrack', '123.4'],
  ['GPSImgDirection', '234.5'],
  ['GPSDestLatitude', '48.8566'],
  ['GPSDestLongitude', '2.3522'],
];

test('real JPEG and PNG independently detect every XMP-exif GPS field and auto-fix removes them', { skip: !parser }, async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'metadata-policy-gps-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const options = { cwd, execFile: realAdapter, exiftool: parser };
  for (const [ext, bytes] of [['jpg', jpeg], ['png', png]]) {
    const names = [];
    for (const [tag, value] of xmpGps) {
      const name = `${tag}.${ext}`;
      names.push(name);
      const file = path.join(cwd, name);
      await fs.writeFile(file, Buffer.from(bytes, 'base64'));
      await execute(['-config', '', '-overwrite_original', `-XMP-exif:${tag}=${value}`, file]);
      await t.test(`${ext}: isolated XMP-exif:${tag} is sensitive`, async () => {
        // Query the real packet independently: an unwritten/unsupported tag must
        // fail the fixture, never turn the policy assertion into a false green.
        const { stdout, stderr } = await execute(['-config', '', '-j', '-G1', '-n', '-XMP-exif:all', '--', file]);
        assert.equal(stderr, '');
        const tags = JSON.parse(stdout)[0];
        assert.ok(Object.hasOwn(tags, `XMP-exif:${tag}`), `parser must write XMP-exif:${tag}`);
        assert.notEqual(String(tags[`XMP-exif:${tag}`]).trim(), '');
        const populatedGps = Object.keys(tags).filter(key => /^XMP-exif:GPS/.test(key));
        assert.deepEqual(populatedGps, [`XMP-exif:${tag}`], 'each fixture must isolate exactly one GPS field');
        assert.equal(await inspect(file, options), true);
      });
    }
    // One clean/verify round per carrier covers every isolated field fixture.
    const listfile = path.join(cwd, `images-${ext}.nul`);
    await fs.writeFile(listfile, names.join('\0') + '\0');
    await clean(listfile, options);
    await verify(listfile, options);
    for (const name of names) {
      const file = path.join(cwd, name);
      assert.equal(await inspect(file, options), false);
      const { stdout } = await execute(['-config', '', '-j', '-G1', '-XMP-exif:all', '--', file]);
      assert.deepEqual(Object.keys(JSON.parse(stdout)[0]).filter(key => key.startsWith('XMP-exif:')), []);
    }
  }
});

test('real JPEG and PNG retain multiple repaired namespace diagnostics and sensitive extraction', { skip: !parser }, async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'metadata-policy-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const packet = path.join(cwd, 'packet.xmp');
  for (const [ext, bytes] of [['jpg', jpeg], ['png', png]]) {
    const file = path.join(cwd, `image.${ext}`);
    for (const sensitive of [false, true]) {
      for (const repaired of [false, true]) {
        await fs.writeFile(file, Buffer.from(bytes, 'base64'));
        // Both arbitrary aliases require a trailing-slash repair in repaired mode.
        const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:photoAlias="http://ns.adobe.com/photoshop/1.0${repaired ? '' : '/'}" xmlns:contactAlias="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns${repaired ? '' : '/'}"${sensitive ? ' photoAlias:City="fixture-private-city"' : ''}>${sensitive ? '<contactAlias:CreatorContactInfo rdf:parseType="Resource"><contactAlias:CiEmailWork>fixture@example.invalid</contactAlias:CiEmailWork></contactAlias:CreatorContactInfo>' : ''}</rdf:Description></rdf:RDF></x:xmpmeta>`;
        await fs.writeFile(packet, xml);
        await execute(['-config', '', '-overwrite_original', `-XMP<=${packet}`, file]);
        let output;
        const adapter = () => {};
        adapter[promisify.custom] = async (_cmd, args, options) => {
          const result = await execute(args, options);
          output = JSON.parse(result.stdout)[0];
          return result;
        };
        assert.equal(await inspect(file, { execFile: adapter, exiftool: parser }), sensitive);
        const warnings = Object.entries(output).filter(([key]) => /:Warning$/.test(key));
        assert.equal(warnings.length, repaired ? 2 : 0);
        if (repaired) assert.ok(warnings.every(([key, value]) => classify(key, value) === 'repaired-namespace'));
        if (sensitive) {
          assert.equal(output['XMP-photoshop:City'], 'fixture-private-city');
          assert.equal(output['XMP-iptcCore:CreatorWorkEmail'], 'fixture@example.invalid');
        }
      }
    }
  }
});
