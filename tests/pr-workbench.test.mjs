import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildComparePrUrl,
  getPrWorkbenchStatus,
  parseGhPrStatusJson,
  parseGitRemoteUrl,
} from '../runtime/pr-workbench.mjs';

test('parseGitRemoteUrl supports SSH, ssh://, HTTPS, and GitLab subgroups', () => {
  const ssh = parseGitRemoteUrl('git@github.com:orca-team/orca-workbench.git');
  assert.deepEqual(ssh, {
    host: 'github.com',
    owner: 'orca-team',
    repo: 'orca-workbench',
    pathSegments: ['orca-team', 'orca-workbench'],
    webBaseUrl: 'https://github.com/orca-team/orca-workbench',
    provider: 'github',
  });

  const sshUri = parseGitRemoteUrl('ssh://git@github.com:22/acme/app.git');
  assert.equal(sshUri?.webBaseUrl, 'https://github.com/acme/app');
  assert.equal(sshUri?.provider, 'github');

  const gl = parseGitRemoteUrl('https://gitlab.example.com/group/sub/service.git');
  assert.equal(gl?.provider, 'gitlab');
  assert.equal(gl?.owner, 'group/sub');
  assert.equal(gl?.repo, 'service');
  assert.equal(gl?.webBaseUrl, 'https://gitlab.example.com/group/sub/service');

  assert.equal(parseGitRemoteUrl('not a valid remote'), null);
});

test('buildComparePrUrl constructs GitHub and GitLab new-PR links safely', () => {
  const ghInfo = parseGitRemoteUrl('git@github.com:org/repo.git');
  const ghUrl = buildComparePrUrl({
    remoteInfo: ghInfo,
    baseBranch: 'main',
    headBranch: 'feat/p1-pr',
    title: 'feat: PR card',
    body: 'Summary body',
  });
  assert.ok(ghUrl?.startsWith('https://github.com/org/repo/compare/main...feat%2Fp1-pr?'));
  assert.ok(ghUrl?.includes('expand=1'));
  assert.ok(ghUrl?.includes('title=feat%3A+PR+card'));

  const glInfo = parseGitRemoteUrl('https://gitlab.com/org/repo.git');
  const glUrl = buildComparePrUrl({
    remoteInfo: glInfo,
    baseBranch: 'main',
    headBranch: 'fix/bug',
    title: 'Fix bug',
  });
  assert.ok(glUrl?.startsWith('https://gitlab.com/org/repo/-/merge_requests/new?'));
  assert.ok(glUrl?.includes('merge_request%5Bsource_branch%5D=fix%2Fbug'));

  assert.equal(
    buildComparePrUrl({ remoteInfo: ghInfo, baseBranch: 'main', headBranch: 'main' }),
    null,
  );
});

test('parseGhPrStatusJson aggregates CheckRun and StatusContext pass/fail/pending counts', () => {
  const parsed = parseGhPrStatusJson(JSON.stringify({
    number: 42,
    title: 'Add embedded terminal',
    url: 'https://github.com/org/repo/pull/42',
    state: 'OPEN',
    isDraft: false,
    headRefName: 'feat/term',
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    reviewDecision: 'CHANGES_REQUESTED',
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'unit-tests', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/org/repo/runs/1', workflowName: 'CI' },
      { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/org/repo/runs/2', workflowName: 'CI' },
      { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS', conclusion: null, workflowName: 'CI' },
      { __typename: 'StatusContext', context: 'deploy/preview', state: 'SUCCESS', targetUrl: 'https://preview.example.com' },
      { __typename: 'StatusContext', context: 'security/scan', state: 'ERROR', targetUrl: 'https://scan.example.com' },
    ],
  }));

  assert.ok(parsed);
  assert.equal(parsed.number, 42);
  assert.equal(parsed.passingChecksCount, 2);
  assert.equal(parsed.failedChecksCount, 2);
  assert.equal(parsed.pendingChecksCount, 1);
  assert.equal(parsed.reviewDecision, 'CHANGES_REQUESTED');
  assert.equal(parsed.checks[1].state, 'FAIL');
  assert.equal(parsed.checks[2].state, 'PENDING');
});

test('getPrWorkbenchStatus inspects local git branch, ahead commits, and compareUrl cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-pr-test-'));
  try {
    const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    writeFileSync(path.join(dir, 'README.md'), '# hello\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    git(['remote', 'add', 'origin', 'git@github.com:acme/demo-app.git']);
    git(['checkout', '-b', 'feat/pr-workbench']);
    writeFileSync(path.join(dir, 'feature.txt'), 'new work\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'feat commit']);

    const status = await getPrWorkbenchStatus(dir);
    assert.equal(status.isGit, true);
    assert.equal(status.branch, 'feat/pr-workbench');
    assert.equal(status.baseBranch, 'main');
    assert.equal(status.hasRemote, true);
    assert.equal(status.commitsAheadOfBase, 1);
    assert.equal(status.remoteInfo?.webBaseUrl, 'https://github.com/acme/demo-app');
    assert.ok(status.compareUrl?.includes('https://github.com/acme/demo-app/compare/main...feat%2Fpr-workbench'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
