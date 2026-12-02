/**
 * Pure, single-source-of-truth resolver for approval decision evidence (Diff, Test, Review).
 * Shared by both backend (`TaskStore.getRun()`, `Orchestrator.resolveApproval()`)
 * and frontend (`ui/app.js` approval card & drawer), enforcing strict commit and
 * explicit `integrationArtifactId` scoping with zero cross-branch/cross-version fallback.
 */
const DIFF_KINDS = new Set(['integration_diff', 'merge_conflict', 'git_diff']);

export function resolveApprovalEvidence(approval, { artifacts = [], workspaces = [], tasks = [] } = {}) {
  const payload = approval?.payload || {};
  const targetBranch = payload.integrationBranch || payload.branch || null;
  const targetCommit = payload.expectedHeadCommit || payload.headCommit || null;
  const targetWorkspaceId = payload.workspaceId || null;
  const targetArtifactId = payload.integrationArtifactId || null;

  const sourceBranches = new Set(Array.isArray(payload.sourceBranches) ? payload.sourceBranches.filter(Boolean) : []);
  const sourceCommits = new Set(Array.isArray(payload.sourceCommits) ? payload.sourceCommits.filter(Boolean) : []);
  const sourceTaskIds = new Set(Array.isArray(payload.sourceTaskIds) ? payload.sourceTaskIds.filter(Boolean) : []);

  const reversedWs = [...workspaces].reverse();
  const matchingWs = reversedWs.find(w => {
    if (targetBranch && w.branch && w.branch !== targetBranch) return false;
    if (targetCommit && w.headCommit !== targetCommit) return false;
    if (targetWorkspaceId && w.id !== targetWorkspaceId) return false;
    return Boolean(
      (targetWorkspaceId && w.id === targetWorkspaceId) ||
      (targetCommit && w.headCommit === targetCommit) ||
      (targetBranch && w.branch === targetBranch)
    );
  }) || null;

  let effectiveWorkspaceId = targetWorkspaceId || matchingWs?.id || null;
  let effectiveCommit = targetCommit || matchingWs?.headCommit || null;
  if (matchingWs?.taskId) sourceTaskIds.add(matchingWs.taskId);

  const reversedArts = [...artifacts].reverse();
  let matchingDiff = null;
  let explicitArtifactInvalid = false;

  if (targetArtifactId) {
    const explicit = artifacts.find(a => a.id === targetArtifactId) || null;
    if (!explicit || !DIFF_KINDS.has(explicit.kind)) {
      explicitArtifactInvalid = true;
    } else {
      const m = explicit.metadata || {};
      const aBranch = m.integrationBranch || m.branch || null;
      const aCommit = m.headCommit || null;
      const aWsId = m.workspaceId || null;

      const commitConflict = Boolean(effectiveCommit && aCommit !== effectiveCommit);
      const branchConflict = Boolean(targetBranch && aBranch && aBranch !== targetBranch);
      const wsConflict = Boolean(effectiveWorkspaceId && aWsId && aWsId !== effectiveWorkspaceId);

      if (commitConflict || branchConflict || wsConflict) {
        explicitArtifactInvalid = true;
      } else {
        matchingDiff = explicit;
        if (!effectiveCommit && aCommit) effectiveCommit = aCommit;
      }
    }
  } else {
    const matchesNonPinnedDiff = a => {
      const m = a.metadata || {};
      const aBranch = m.integrationBranch || m.branch || null;
      const aCommit = m.headCommit || null;
      const aWsId = m.workspaceId || null;

      if (effectiveCommit && aCommit !== effectiveCommit) return false;
      if (targetBranch && aBranch && aBranch !== targetBranch) return false;
      if (effectiveWorkspaceId && aWsId && aWsId !== effectiveWorkspaceId) return false;

      return Boolean(
        (effectiveCommit && aCommit === effectiveCommit) ||
        (effectiveWorkspaceId && aWsId === effectiveWorkspaceId) ||
        (targetBranch && aBranch === targetBranch)
      );
    };

    matchingDiff =
      reversedArts.find(a => (a.kind === 'integration_diff' || a.kind === 'merge_conflict') && matchesNonPinnedDiff(a)) ||
      reversedArts.find(a => a.kind === 'git_diff' && a.content && matchesNonPinnedDiff(a)) ||
      null;

    if (matchingDiff?.metadata?.headCommit && !effectiveCommit) {
      effectiveCommit = matchingDiff.metadata.headCommit;
    }
  }

  if (matchingDiff?.metadata) {
    for (const b of matchingDiff.metadata.sourceBranches || []) if (b) sourceBranches.add(b);
    for (const c of matchingDiff.metadata.sourceCommits || []) if (c) sourceCommits.add(c);
    for (const tid of matchingDiff.metadata.sourceTaskIds || []) if (tid) sourceTaskIds.add(tid);
  }

  const diffContent = explicitArtifactInvalid ? '' : (matchingDiff?.content || '');
  const diffSummary = explicitArtifactInvalid ? '' : (matchingDiff?.metadata?.diffSummary || matchingWs?.diffSummary || '');
  const changedFiles = explicitArtifactInvalid ? [] : (matchingDiff?.metadata?.changedFiles || []);

  const diff = (!explicitArtifactInvalid && (diffContent || diffSummary))
    ? {
        artifactId: matchingDiff?.id ?? null,
        branch: targetBranch || matchingDiff?.metadata?.integrationBranch || matchingDiff?.metadata?.branch || matchingWs?.branch || '',
        headCommit: effectiveCommit || matchingDiff?.metadata?.headCommit || matchingWs?.headCommit || null,
        summary: diffSummary,
        changedFiles,
        content: diffContent,
      }
    : null;

  const allowedSourceWsIds = new Set(
    workspaces
      .filter(w =>
        (effectiveWorkspaceId && w.id === effectiveWorkspaceId && (!effectiveCommit || w.headCommit === effectiveCommit)) ||
        (w.headCommit && sourceCommits.has(w.headCommit)) ||
        (!effectiveCommit && !sourceCommits.size && w.branch && sourceBranches.has(w.branch)) ||
        (!effectiveCommit && !sourceCommits.size && w.taskId && sourceTaskIds.has(w.taskId))
      )
      .map(w => w.id),
  );

  const testArt = reversedArts.find(a => {
    if (a.kind !== 'test_output') return false;
    const m = a.metadata || {};
    const aBranch = m.integrationBranch || m.branch || null;
    const aCommit = m.headCommit || null;
    const aWsId = m.workspaceId || null;

    if (effectiveCommit || sourceCommits.size > 0) {
      if (!aCommit || (aCommit !== effectiveCommit && !sourceCommits.has(aCommit))) return false;
    }
    if (aBranch && aBranch !== targetBranch && !sourceBranches.has(aBranch)) return false;
    if (aWsId && aWsId !== effectiveWorkspaceId && !allowedSourceWsIds.has(aWsId)) return false;

    return Boolean(
      (effectiveCommit && aCommit === effectiveCommit) ||
      (aCommit && sourceCommits.has(aCommit)) ||
      (effectiveWorkspaceId && aWsId === effectiveWorkspaceId) ||
      (targetBranch && aBranch === targetBranch) ||
      (aWsId && allowedSourceWsIds.has(aWsId)) ||
      (aBranch && sourceBranches.has(aBranch)) ||
      (!effectiveCommit && !sourceCommits.size && a.taskId && sourceTaskIds.has(a.taskId))
    );
  }) || null;

  const test = testArt
    ? {
        artifactId: testArt.id,
        ok: testArt.metadata?.ok === true,
        command: testArt.metadata?.command || '',
        exitCode: testArt.metadata?.exitCode ?? null,
        durationMs: testArt.metadata?.durationMs ?? null,
        output: testArt.content || '',
      }
    : null;

  const allDiffArtifactIds = new Set(
    artifacts.filter(a => DIFF_KINDS.has(a.kind)).map(a => a.id),
  );

  const matchesScopedReview = t => {
    if (t.kind !== 'review') return false;
    if (explicitArtifactInvalid) return false;

    if (t.integrationBranch && targetBranch && t.integrationBranch !== targetBranch) return false;
    if (t.integrationWorkspaceId && effectiveWorkspaceId && t.integrationWorkspaceId !== effectiveWorkspaceId) return false;

    if (targetArtifactId) {
      if (t.integrationArtifactId && t.integrationArtifactId !== targetArtifactId) return false;
      const refDiffIds = Array.isArray(t.artifactIds)
        ? t.artifactIds.filter(id => allDiffArtifactIds.has(id))
        : [];
      if (refDiffIds.length > 0 && !refDiffIds.includes(targetArtifactId)) return false;
      if (effectiveCommit && t.integrationHeadCommit && t.integrationHeadCommit !== effectiveCommit) return false;
      return Boolean(
        t.integrationArtifactId === targetArtifactId ||
        (Array.isArray(t.artifactIds) && t.artifactIds.includes(targetArtifactId))
      );
    }

    if (effectiveCommit) {
      if (t.integrationHeadCommit && t.integrationHeadCommit !== effectiveCommit) return false;
      if (!t.integrationHeadCommit) {
        const boundToMatchedDiff = Boolean(
          matchingDiff?.id && Array.isArray(t.artifactIds) && t.artifactIds.includes(matchingDiff.id),
        );
        if (!boundToMatchedDiff) return false;
      }
    }

    const artMatch = Boolean(
      matchingDiff?.id && Array.isArray(t.artifactIds) && t.artifactIds.includes(matchingDiff.id),
    );
    const wsMatch = Boolean(effectiveWorkspaceId && t.integrationWorkspaceId === effectiveWorkspaceId);
    const commitMatch = Boolean(effectiveCommit && t.integrationHeadCommit === effectiveCommit);
    const branchMatch = Boolean(targetBranch && t.integrationBranch === targetBranch);
    const taskMatch = Boolean(
      !effectiveCommit && sourceTaskIds.size > 0 && Array.isArray(t.reviewedTaskIds) && t.reviewedTaskIds.some(id => sourceTaskIds.has(id)),
    );
    return artMatch || wsMatch || commitMatch || branchMatch || taskMatch;
  };

  const reversedTasks = [...tasks].reverse();
  const reviewTask =
    reversedTasks.find(t => t.state === 'SUCCEEDED' && matchesScopedReview(t)) ||
    reversedTasks.find(t => matchesScopedReview(t)) ||
    null;

  const review = reviewTask
    ? {
        taskId: reviewTask.taskId,
        state: reviewTask.state,
        acceptanceState: reviewTask.acceptanceState || 'pending',
        roleName: reviewTask.roleName || '审查官',
        agent: reviewTask.agent || reviewTask.agentId || '',
        planKey: reviewTask.planKey || reviewTask.id || '',
        result: reviewTask.result || '',
      }
    : null;

  const versionLabel = targetBranch && effectiveCommit
    ? `${targetBranch} (${effectiveCommit.slice(0, 8)})`
    : (targetBranch || (effectiveCommit ? effectiveCommit.slice(0, 8) : ''));

  const isMergeLike = approval?.kind === 'git_merge' || approval?.kind === 'merge' || Boolean(targetBranch);
  const hasAny = Boolean(diff || test || review);
  const sig = JSON.stringify([
    versionLabel,
    diff?.artifactId || '',
    diff?.summary || '',
    diff?.content?.length || 0,
    test?.ok ?? null,
    test?.command || '',
    test?.output?.length || 0,
    review?.taskId || '',
    review?.state || '',
    review?.acceptanceState || '',
    review?.result?.length || 0,
  ]);

  return {
    versionLabel,
    isMergeLike,
    hasAny,
    matchingWs,
    matchingDiff,
    testArt,
    reviewTask,
    diff,
    test,
    review,
    sig,
  };
}
