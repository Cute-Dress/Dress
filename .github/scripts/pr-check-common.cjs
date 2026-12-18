// Shared snapshot, pagination, image metadata and safe-summary implementation.
module.exports = function createChecks({ github, core }) {
  const SHA = /^[a-f0-9]{40}$/i;
  const PAGE_SIZE = 100;
  const MAX_FILES = 3000; // pulls.listFiles hard limit
  const request = { timeout: 15000 };
  const IMAGE_EXT = /\.(jpe?g|jfif|png|webp|tiff?|hei[cf]|avif|gif|bmp)$/i;
  const ACTIVE = new Set(['added', 'modified', 'renamed', 'copied']);
  const isImage = f => ACTIVE.has(f.status) && IMAGE_EXT.test(f.filename);
  const getType = body => (body || '').match(/<!--\s*pr-type:\s*(\S+)\s*-->/)?.[1];

  class Incomplete extends Error {}
  function validateSnapshot(pr, expectedHead) {
    if (pr?.state !== 'open' || !SHA.test(pr?.head?.sha || '') ||
        pr.head.sha.toLowerCase() !== expectedHead.toLowerCase() ||
        !SHA.test(pr?.base?.sha || '')) {
      throw new Incomplete('The open PR no longer matches the requested head, or its refs are unavailable.');
    }
  }

  async function listFiles(params, before, expectedHead) {
    const count = before.changed_files;
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_FILES) {
      throw new Incomplete('Invalid or unsupported changed_files (GitHub limits the list to 3,000 files).');
    }
    const files = [];
    const seen = new Set();
    // Check a final short page, except at the API's hard limit.
    for (let page = 1; page <= MAX_FILES / PAGE_SIZE; page++) {
      const { data } = await github.rest.pulls.listFiles({ ...params, per_page: PAGE_SIZE, page });
      const expected = Math.min(PAGE_SIZE, count - files.length);
      if (!Array.isArray(data) || data.length !== expected) {
        throw new Incomplete('The changed-file list does not match changed_files.');
      }
      for (const file of data) {
        if (typeof file?.filename !== 'string' || !file.filename ||
            typeof file.status !== 'string' || seen.has(file.filename)) {
          throw new Incomplete('The changed-file list contains invalid or duplicate entries.');
        }
        seen.add(file.filename);
        files.push(file);
      }
      if (data.length < PAGE_SIZE) break;
    }
    const { data: after } = await github.rest.pulls.get(params);
    validateSnapshot(after, expectedHead);
    if (files.length !== count || after.changed_files !== count ||
        after.head.sha !== before.head.sha || after.base.sha !== before.base.sha ||
        after.body !== before.body) {
      throw new Incomplete('The PR changed while its files were being listed.');
    }
    return files;
  }

  // Both callers pass the upstream context.repo in params, never a fork or raw_url.
  async function selectImages(params, pr, files) {
    const images = files.filter(isImage);
    const candidates = images.filter(file => file.status === 'renamed' &&
      typeof file.previous_filename === 'string' && IMAGE_EXT.test(file.previous_filename));
    if (!candidates.length) return images;
    if (!SHA.test(pr?.base?.sha || '') || !SHA.test(pr?.head?.sha || '')) {
      throw new Incomplete('Rename comparison refs are unavailable.');
    }
    const { data: comparison } = await github.rest.repos.compareCommits({
      owner: params.owner, repo: params.repo, base: pr.base.sha, head: pr.head.sha, request,
    });
    const mergeBase = comparison?.merge_base_commit?.sha;
    if (!SHA.test(mergeBase || '')) throw new Incomplete('Rename merge base is unavailable.');
    const unchanged = new Set();
    for (const file of candidates) {
      const segments = file.previous_filename.split('/');
      const invalidPath = value => value.split('/').some(s => !s || s === '.' || s === '..') ||
        /[\\\u0000-\u001f\u007f]/.test(value);
      if (!SHA.test(file.sha || '') || invalidPath(file.previous_filename) || invalidPath(file.filename)) {
        throw new Incomplete('Rename source path or blob SHA is unavailable.');
      }
      const encodedPath = segments.map(encodeURIComponent).join('/');
      const { data } = await github.request(`GET /repos/{owner}/{repo}/contents/${encodedPath}`, {
        owner: params.owner, repo: params.repo, ref: mergeBase,
        headers: { accept: 'application/vnd.github.object+json' }, request,
      });
      if (data?.type === 'file' && !data.submodule_git_url && data.sha === file.sha) unchanged.add(file);
    }
    return images.filter(file => !unchanged.has(file));
  }

  // Render untrusted paths/text literally, never as Markdown or workflow commands.
  function addItems(title, items) {
    core.summary.addHeading(title, 3);
    if (!items.length) return;
    const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    core.summary.addRaw(`<pre>${items.slice(0, 40).map(item => escape(item.slice(0, 800))).join('\n')}</pre>`, true);
    if (items.length > 40) core.summary.addRaw(`… and ${items.length - 40} more.`, true);
  }

  async function getImageAtHead(pr, file) {
    const headRepo = pr.head.repo;
    const segments = file.filename.split('/');
    if (!headRepo?.owner?.login || !headRepo.name || !SHA.test(file.sha || '') ||
        segments.some(s => !s || s === '.' || s === '..')) {
      throw new Incomplete('Image location or blob SHA is unavailable.');
    }
    // Use a fixed API route and encode each path segment once (not the '/' separators).
    // Do not follow PR-provided raw_url/download_url values.
    const encodedPath = segments.map(encodeURIComponent).join('/');
    const { data } = await github.request(`GET /repos/{owner}/{repo}/contents/${encodedPath}`, {
      owner: headRepo.owner.login,
      repo: headRepo.name,
      ref: pr.head.sha,
      // The object media type still returns metadata for files over 1 MiB.
      headers: { accept: 'application/vnd.github.object+json' },
      request,
    });
    if (data?.type !== 'file' || data.submodule_git_url || data.sha !== file.sha ||
        !Number.isSafeInteger(data.size) || data.size < 0) {
      throw new Incomplete('The head path did not resolve to the expected file.');
    }
    return data;
  }

  async function resolveSnapshot(context) {
    const { owner, repo } = context.repo;
    let prNumber;
    let expectedHead;
    if (context.eventName === 'workflow_dispatch') {
      const { pr_number: rawNumber, head_sha: rawHead } = context.payload.inputs || {};
      if (!((typeof rawNumber === 'string' && /^[1-9][0-9]*$/.test(rawNumber)) ||
            typeof rawNumber === 'number') || !Number.isSafeInteger(Number(rawNumber)) ||
          Number(rawNumber) <= 0 || typeof rawHead !== 'string' || !SHA.test(rawHead)) {
        throw new Incomplete('Invalid workflow_dispatch inputs: use a positive PR number and a 40-hex head SHA.');
      }
      prNumber = Number(rawNumber);
      expectedHead = rawHead;
    } else if (context.eventName === 'pull_request') {
      prNumber = context.payload.pull_request?.number;
      expectedHead = context.payload.pull_request?.head?.sha;
    }
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0 ||
        typeof expectedHead !== 'string' || !SHA.test(expectedHead)) {
      throw new Incomplete('Missing or invalid pull_request snapshot.');
    }
    const params = { owner, repo, pull_number: prNumber, request };
    const { data: pr } = await github.rest.pulls.get(params);
    validateSnapshot(pr, expectedHead);
    const eventBase = context.eventName === 'pull_request' && context.payload.pull_request?.base?.sha;
    if (eventBase && eventBase !== pr.base.sha) {
      throw new Incomplete('The PR base changed after the triggering event.');
    }
    return { params, pr, expectedHead };
  }

  return { resolveSnapshot, SHA, request, ACTIVE, isImage, getType, Incomplete, validateSnapshot, listFiles, selectImages, addItems, getImageAtHead };
};
