const createChecks = require('./pr-check-common.cjs');
module.exports = async function check({ github, context, core, load = require }) {
  const { resolveSnapshot, request, selectImages, getType, Incomplete, listFiles, addItems, getImageAtHead } = createChecks({ github, core });
  const { execFile } = load('node:child_process');
  const fs = load('node:fs/promises');
  const path = load('node:path');
  const os = load('node:os');
  const { inspect } = require('./image-metadata.cjs');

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

  async function run() {
    const { params, pr, expectedHead } = await resolveSnapshot(context);
    if ((getType(pr.body) || 'images') !== 'images') {
      core.info('Non-image PR type; skipping image check.');
      return;
    }
    const images = await selectImages(params, pr, await listFiles(params, pr, expectedHead));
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
          if (await inspect(localFile, { execFile })) failed.push(JSON.stringify(image.filename));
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
        core.summary.addRaw('Remove GPS / address / contact tags and resubmit. Ordinary photo settings can stay. /auto-fix broadly cleans metadata while retaining orientation/ICC, compresses oversized images, and verifies before pushing.', true);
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
