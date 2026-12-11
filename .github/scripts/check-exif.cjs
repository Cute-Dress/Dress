const createChecks = require('./pr-check-common.cjs');
module.exports = async function check({ github, context, core, load = require }) {
  const { resolveSnapshot, SHA, request, ACTIVE, isImage, getType, Incomplete, validateSnapshot, listFiles, addItems, getImageAtHead } = createChecks({ github, core });
  const { owner, repo } = context.repo;
  const { execFile } = load('node:child_process');
  const fs = load('node:fs/promises');
  const path = load('node:path');
  const os = load('node:os');
  const runExiftool = load('node:util').promisify(execFile);
  const HIGH_SENS_ARGS = [
    '-GPS:GPSLatitude', '-GPS:GPSLongitude', '-GPS:GPSAltitude',
    '-GPS:GPSDateStamp', '-GPS:GPSTimeStamp',
    '-GPS:GPSSpeed', '-GPS:GPSTrack', '-GPS:GPSImgDirection',
    '-IPTC:City', '-IPTC:Country-PrimaryLocationName',
    '-IPTC:Sub-location', '-IPTC:Province-State',
    '-XMP-photoshop:City', '-XMP-photoshop:Country', '-XMP-photoshop:State',
    '-XMP-iptcCore:CreatorWorkEmail', '-XMP-iptcCore:CreatorWorkTelephone',
    '-XMP-iptcCore:CreatorCity', '-XMP-iptcCore:CreatorCountry',
    '-XMP-iptcCore:CreatorPostalCode',
  ];

  async function downloadImage(pr, file) {
    const content = await getImageAtHead(pr, file);
    let blob = content;
    if (content.encoding === 'none') {
      // Contents omits inline data over 1 MiB; fetch the exact blob verified above.
      ({ data: blob } = await github.rest.git.getBlob({
        owner: pr.head.repo.owner.login, repo: pr.head.repo.name, file_sha: content.sha, request,
      }));
    }
    if (blob?.sha !== content.sha || blob.size !== content.size ||
        blob.encoding !== 'base64' || typeof blob.content !== 'string') {
      throw new Incomplete('Unexpected image blob response.');
    }
    const encoded = blob.content.replace(/\s/g, '');
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.length !== content.size || bytes.toString('base64') !== encoded) {
      throw new Incomplete('Image download was empty, truncated, or invalid.');
    }
    return bytes;
  }

  async function hasSensitiveExif(localFile) {
    // Avoid shell interpretation and do not pass job credentials to the parser.
    const { stdout, stderr } = await runExiftool('/usr/bin/exiftool', [
      '-config', '', '-j', '-G1', '-FileType', '-MIMEType', '-Warning', '-Error',
      ...HIGH_SENS_ARGS, '--', localFile,
    ], { encoding: 'utf8', timeout: 10000, maxBuffer: 512 * 1024, env: { PATH: '/usr/bin:/bin' } });
    const result = JSON.parse(stdout);
    const tags = result?.[0];
    if (stderr.trim() || !Array.isArray(result) || result.length !== 1 ||
        tags?.SourceFile !== localFile.split(path.sep).join('/') || !tags['File:FileType'] ||
        !/^image\//.test(tags['File:MIMEType'] || '') ||
        Object.keys(tags).some(key => /(?:^|:)(?:Error|Warning)$/i.test(key))) {
      throw new Incomplete('ExifTool could not reliably parse this image.');
    }
    const populated = value => Array.isArray(value) ? value.some(populated) :
      value !== null && !/^(?:undef|00:00:00)?$/.test(String(value).trim());
    const controls = new Set(['SourceFile', 'File:FileType', 'File:MIMEType']);
    return Object.entries(tags).some(([key, value]) => !controls.has(key) && populated(value));
  }

  async function run() {
    const { params, pr, expectedHead } = await resolveSnapshot(context);
    if ((getType(pr.body) || 'images') !== 'images') {
      core.info('Non-image PR type; skipping image check.');
      return;
    }
    const images = (await listFiles(params, pr, expectedHead)).filter(isImage);
    if (!images.length) {
      core.info('No changed images; skipping image check.');
      return;
    }
    const failed = [];
    const incomplete = [];
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-exif-'));
    const localFile = path.join(tempDir, 'image'); // Never derive a local name from a PR path.
    try {
      for (const image of images) {
        try {
          await fs.writeFile(localFile, await downloadImage(pr, image), { mode: 0o600 });
          if (await hasSensitiveExif(localFile)) failed.push(JSON.stringify(image.filename));
        } catch {
          // API/ExifTool exceptions can contain raw file data/metadata; never log them.
          incomplete.push(JSON.stringify(image.filename));
        }
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    if (failed.length || incomplete.length) {
      core.setFailed(incomplete.length ? 'EXIF check incomplete; see the job summary.' : 'High-sensitivity EXIF data detected.');
      if (failed.length) {
        addItems('高敏感 EXIF / High-sensitivity EXIF', failed);
        core.summary.addRaw('Remove GPS / address / contact tags and resubmit. Ordinary photo settings can stay. /auto-fix strips all EXIF and compresses images.', true);
      }
      if (incomplete.length) addItems('无法检查 / Could not download or parse images', incomplete);
      await core.summary.write();
    } else {
      core.info('No high-sensitivity EXIF data found.');
    }
  }

  try {
    await run();
  } catch (error) {
    core.setFailed('Check incomplete; see the job summary.');
    addItems('Check incomplete / 检查未完成', [error instanceof Incomplete
      ? error.message : 'A GitHub API or runner operation failed. Please retry.']);
    await core.summary.write();
  }
};
