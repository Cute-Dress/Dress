const createChecks = require('./pr-check-common.cjs');
module.exports = async function check({ github, context, core }) {
  const { resolveSnapshot, SHA, request, isImage, getType, Incomplete, validateSnapshot, listFiles, addItems, getImageAtHead } = createChecks({ github, core });
  const { owner, repo } = context.repo;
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
    for (const image of images) {
      try {
        const { size } = await getImageAtHead(pr, image);
        if (size > 1024 * 1024) failed.push(`${JSON.stringify(image.filename)} (${size} bytes)`);
      } catch {
        incomplete.push(JSON.stringify(image.filename));
      }
    }
    if (failed.length || incomplete.length) {
      core.setFailed(incomplete.length ? 'File size check incomplete; see the job summary.' : 'File size check failed.');
      if (failed.length) {
        addItems('图片超过 1 MiB / Images over 1 MiB', failed);
        core.summary.addRaw('Compress these files and resubmit, or use `/auto-fix` (also strips all EXIF).', true);
      }
      if (incomplete.length) addItems('无法读取大小 / Could not verify image sizes', incomplete);
      await core.summary.write();
    } else {
      core.info('All changed images are at most 1 MiB.');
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
