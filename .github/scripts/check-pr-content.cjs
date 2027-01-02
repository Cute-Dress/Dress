const createChecks = require('./pr-check-common.cjs');
module.exports = async function check({ github, context, core }) {
  const { SHA, request, ACTIVE, isImage, getType, Incomplete, validateSnapshot, listFiles, addItems } = createChecks({ github, core });
  const { owner, repo } = context.repo;
  const ROOT_EXEMPTIONS = new Set([
    '.gitattributes', '.gitignore', 'CONTRIBUTING.md', 'EXIF.md',
    'GUIDE.md', 'LICENSE', 'PARTIAL_CLONE.md', 'README.md', 'Q&A.md',
  ]);

  function misplacedFiles(files) {
    const misplaced = [];
    for (const { filename, status } of files) {
      if (!ACTIVE.has(status)) continue;
      const parts = filename.split('/'); // Git paths use '/', not Windows separators.
      const [bucket, contributor = ''] = parts;
      if (bucket === '.github' || (parts.length === 1 && ROOT_EXEMPTIONS.has(bucket))) continue;
      const first = contributor.trim().charAt(0);
      const expected = /^[a-z]$/i.test(first) ? first.toUpperCase() : '#';
      if (parts.length < 3 || bucket !== expected) {
        misplaced.push(JSON.stringify(filename) + ' (expected ' + expected + '/' + JSON.stringify(contributor) + '/…)');
      }
    }
    return misplaced;
  }

  async function run() {
    const prNumber = context.payload.pull_request?.number;
    const expectedHead = context.payload.pull_request?.head?.sha;
    if (context.eventName !== 'pull_request' || !Number.isSafeInteger(prNumber) || prNumber <= 0 ||
        typeof expectedHead !== 'string' || !SHA.test(expectedHead)) {
      throw new Incomplete('Missing or invalid pull_request snapshot.');
    }
    const params = { owner, repo, pull_number: prNumber, request };
    const { data: pr } = await github.rest.pulls.get(params);
    validateSnapshot(pr, expectedHead);
    const eventBase = context.payload.pull_request?.base?.sha;
    if (eventBase && eventBase !== pr.base.sha) {
      throw new Incomplete('The PR base changed after the triggering event.');
    }
    const body = pr.body || '';
    const type = getType(body);
    const sections = [];
    const boxes = body.split(/\r?\n/).map(line => line.match(/^\s*-\s*\[([ xX])\]\s*(.*)$/)).filter(Boolean);
    if (!boxes.length) {
      sections.push(['缺少自查清单 / Missing checklist', ['Use the PR template and keep its checklist.']]);
    } else {
      const unchecked = boxes.filter(box => box[1] === ' ').map(box => JSON.stringify(box[2].trim() || '(untitled item)'));
      if (unchecked.length) sections.push(['请勾选所有清单项 / Complete all checklist items', unchecked]);
    }

    if (!type || type === 'images' || type === 'ci_wf') {
      const files = await listFiles(params, pr, expectedHead);
      if (type === 'ci_wf') {
        const inGithub = name => name === '.github' || name.startsWith('.github/');
        const outside = [];
        for (const f of files) {
          if (f.status === 'unchanged') continue;
          if (!inGithub(f.filename)) outside.push(JSON.stringify(f.filename));
          if (f.status === 'renamed' && typeof f.previous_filename === 'string' && f.previous_filename && !inGithub(f.previous_filename)) {
            outside.push(JSON.stringify(f.previous_filename));
          }
        }
        if (outside.length) sections.push(['CI 改动须在 .github/ 内 / CI changes must stay under .github/', outside]);
      } else {
        if (!files.some(isImage)) sections.push(['未检测到图片 / No changed images', [type
          ? 'Add a photo, or use the corresponding CI / docs / others template.'
          : 'No pr-type tag: treated as images. Add a photo or use the corresponding CI / docs / others template.']]);
        const misplaced = misplacedFiles(files);
        if (misplaced.length) sections.push(['路径不符 / Expected A-Z or # / nickname / file', misplaced]);
      }
    } else if (type !== 'docs' && type !== 'others') {
      sections.push(['未知 PR 类型 / Unrecognized pr-type', ['Use images / ci_wf / docs / others from the templates.']]);
    }

    if (sections.length) {
      core.setFailed('PR content check failed.');
      for (const [title, items] of sections) addItems(title, items);
      await core.summary.write();
    } else {
      core.info('PR content check passed.');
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
