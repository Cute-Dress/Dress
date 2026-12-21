'use strict';

// Runtime dependencies are injected so workflow behavior is directly testable.
async function acknowledge({ github, context, core }) {
  try {
    await github.rest.reactions.createForIssueComment({
      owner: context.repo.owner,
      repo: context.repo.repo,
      comment_id: context.payload.comment.id,
      content: "rocket"
    });
  } catch {
    core.warning('Unable to add the auto-fix acknowledgement reaction; continuing.');
  }
  try {
    const response = await github.rest.issues.createComment({
      owner: context.repo.owner,
      repo: context.repo.repo,
      issue_number: context.issue.number,
      body: "自动修复工作中... (Auto-fix initiated! Processing images...)"
    });
    core.setOutput("comment_id", response.data.id);
  } catch {
    core.warning('Unable to create the auto-fix progress comment; continuing.');
  }
}

async function resolveHead({ github, context, core }) {
  const { data: pr } = await github.rest.pulls.get({
    owner: context.repo.owner,
    repo: context.repo.repo,
    pull_number: context.issue.number,
  });
  if (pr.state !== 'open' || !pr.head.repo?.clone_url) {
    core.setFailed('PR is closed or its head repository is unavailable.');
    return;
  }
  core.setOutput('head_ref', pr.head.ref);
  core.setOutput('head_sha', pr.head.sha);
  core.setOutput('base_sha', pr.base.sha);
  core.setOutput('push_url', pr.head.repo.clone_url);
}

async function dispatch({ github, context, core, process, setTimeout }) {
  const { owner, repo } = context.repo;
  const pull_number = context.issue.number;
  const { HEAD_SHA: head, PREVIOUS_SHA: previous } = process.env;
  const ref = context.payload.repository.default_branch;
  const workflows = ['check_file_size.yml', 'check_exif.yml'];
  const requested = [];
  core.setOutput('requests', '');

  async function currentHead() {
    const { data } = await github.rest.pulls.get({ owner, repo, pull_number });
    if (data.state !== 'open') throw new Error('PR is no longer open.');
    return data.head.sha;
  }

  if (![head, previous].every(sha => /^[a-f0-9]{40}$/.test(sha || '')) || head === previous) {
    core.setFailed('Invalid pushed or previous commit.');
    return;
  }
  try {
    let current;
    for (let attempt = 0; attempt < 20; attempt++) {
      current = await currentHead();
      if (current === head) break;
      if (current !== previous) throw new Error('PR head has moved to a different commit.');
      if (attempt < 19) await new Promise(resolve => setTimeout(resolve, 3000));
    }
    if (current !== head) throw new Error('Timed out waiting for the PR head.');

    for (const workflow_id of workflows) {
      if (await currentHead() !== head) throw new Error('PR head moved before dispatch.');
      try {
        await github.rest.actions.createWorkflowDispatch({
          owner, repo, workflow_id, ref,
          inputs: { pr_number: String(pull_number), head_sha: head },
        });
        requested.push(workflow_id);
        core.setOutput('requests', requested.join(', '));
      } catch (error) {
        core.warning(`${workflow_id}: dispatch request failed (${error.status || 'unknown status'}).`);
      }
    }
  } catch (error) {
    core.warning(`Stopped requesting rechecks: ${error.message}`);
  }
  if (requested.length !== workflows.length) core.setFailed('Not all image rechecks were requested.');
}

async function report({ github, context, core, process }) {
  const compressOutcome = process.env.COMPRESS_OUTCOME;
  const pushOutcome = process.env.PUSH_OUTCOME;
  const pushReason = process.env.PUSH_REASON;
  const requests = (process.env.REQUESTS || '').split(', ').filter(Boolean);
  const failedList = process.env.FAILED_LIST || '';
  const commentId = Number(process.env.COMMENT_ID);

  let message = "";
  if (compressOutcome === 'failure' && failedList.trim().length > 0) {
    message = `**自动修复未完全成功 (Auto-fix failed to compress some files).**

经多次压缩仍无法将以下文件压至 1 MiB 以内 (已回滚, 未推送):
(Still over 1 MiB after repeated compression; changes were reverted and not pushed:)

${failedList}

**如何手动修复 (How to fix manually):**
请在本地缩小分辨率或改用更高压缩率格式后再次提交.
(Please scale down resolution or use a more efficient format, then push again.)`;
  } else if (pushReason === 'push_denied') {
    message = `**自动修复失败: 无权推送回 PR 分支 (Auto-fix failed: cannot push back).**

工作流 token 无法推送到此 PR 分支。请在本地处理图片并推送。

The workflow token cannot push to this PR branch. Please fix the images locally and push the changes.`;
  } else if (pushReason === 'push_rejected') {
    message = `**自动修复失败: 推送被拒绝 (Auto-fix failed: push rejected).**

PR 分支在处理期间有了新的提交, 为避免覆盖你的改动, 本次结果没有推送. 请稍后重新评论 \`/auto-fix\`.

The PR branch moved while this job was running, so nothing was pushed (to avoid overwriting your commits). Please comment \`/auto-fix\` again.`;
  } else if (compressOutcome !== 'success' || pushOutcome !== 'success') {
    message = "**自动修复失败 (Auto-fix failed).**\n请查看 [Actions Log](" + context.serverUrl + "/" + context.repo.owner + "/" + context.repo.repo + "/actions/runs/" + context.runId + ") 获取详情。(Please check the Actions Log for details.)";
  } else {
    const recheckNote = pushReason === 'no_changes'
      ? "\n本次无文件改动，未请求补跑。(No changes were needed; no rechecks requested.)"
      : requests.length === 2
        ? "\n已请求补跑 size / EXIF 检查；结果请查看 Actions。(Both rechecks requested; see Actions for results.)"
        : requests.length === 1
          ? `\n仅成功请求补跑 ${requests[0]}。(Only this recheck was requested successfully.)`
          : "\n图片已推送，但未能请求补跑；请查看 Actions 日志。(Changes pushed, but no rechecks were requested; see Actions for details.)";
    message = "**自动修复成功 (Auto-fix completed successfully)!**\n已完成元数据清理（保留方向和 ICC 色彩配置）及超限图片压缩，并通过敏感字段与大小验证。无变更时无需推送。" + recheckNote;
  }

  try {
    if (Number.isSafeInteger(commentId) && commentId > 0) {
      await github.rest.issues.updateComment({
        owner: context.repo.owner,
        repo: context.repo.repo,
        comment_id: parseInt(commentId, 10),
        body: message
      });
    } else {
      await github.rest.issues.createComment({
        owner: context.repo.owner,
        repo: context.repo.repo,
        issue_number: context.issue.number,
        body: message
      });
    }
  } catch {
    core.warning('Unable to publish the auto-fix completion comment; continuing.');
    await core.summary
      .addHeading('Auto-fix notification unavailable')
      .addRaw('Image processing/recheck outcomes are shown in this workflow; the completion comment could not be published.', true)
      .write();
  }
}

module.exports = { acknowledge, resolveHead, dispatch, report };
