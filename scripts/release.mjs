#!/usr/bin/env bun
// 배포가 어디까지 갔는지 원격에서 읽어 다음 한 단계를 고른다. 상태를 따로 적어 두지 않으므로
// 몇 번을 다시 돌려도, 어디서 끊겼어도 같은 답이 나온다.
//   bun scripts/release.mjs state [version]   사실 + 다음 단계(JSON)
//   bun scripts/release.mjs notes <version>   CHANGELOG 의 그 버전 칸

import { readFileSync } from 'node:fs';

const PACKAGE = 'output-mesh';
const WORKFLOW = 'publish.yml';
const BRANCHES = ['main', 'develop'];
const UNRELEASED = 'Unreleased';

export function changelogNotes(text, version) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## ['));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

export const STEPS = {
  ship: 'GK_AGENT=1 git-kit ship --dry-run --json  # 확인 뒤: GK_AGENT=1 git-kit ship -y --wait=false',
  tag: 'git tag -a v{v} {commit} -m v{v} && git push origin v{v}',
  'push-tag': 'git push origin v{v}',
  'fetch-tags': 'git fetch --tags',
  'run-workflow': `gh workflow run ${WORKFLOW} --ref v{v}`,
  'wait-workflow': 'gh run watch {run} --exit-status',
  'rerun-workflow': 'gh run view {run} --log-failed  # 원인을 본 뒤: gh run rerun {run} --failed',
  'create-release': 'bun scripts/release.mjs notes {v} > "$TMPDIR/notes.md" && gh release create v{v} --verify-tag --title v{v} --notes-file "$TMPDIR/notes.md"',
  'sync-branches': 'GK_AGENT=1 git-kit context --include=remotes  # main · develop 이 v{v} 를 담도록 맞춘다',
  inspect: null,
  done: null,
  'nothing-to-release': null,
};

export function nextStep(f) {
  if (!f.tagLocal && !f.tagRemote) {
    if (f.sectionHasNotes) return f.releaseCommit ? 'tag' : 'inspect';
    return f.current && f.unreleasedHasNotes ? 'ship' : 'nothing-to-release';
  }
  if (f.tagLocal && !f.tagRemote) return 'push-tag';
  if (!f.tagLocal) return 'fetch-tags';
  if (!f.npm || !f.ghRelease) {
    if (f.run && f.run.status !== 'completed') return 'wait-workflow';
    if (!f.npm) return f.run ? 'rerun-workflow' : 'run-workflow';
    return 'create-release';
  }
  if (f.branchesMissingTag.length) return 'sync-branches';
  return f.current && f.unreleasedHasNotes ? 'ship' : 'done';
}

export function commandFor(step, f) {
  const template = STEPS[step];
  if (!template) return null;
  return template
    .replaceAll('{v}', f.version)
    .replaceAll('{commit}', f.releaseCommit ?? '')
    .replaceAll('{run}', String(f.run?.id ?? ''));
}

function sh(cmd) {
  const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' });
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
}

function readFacts(version, current) {
  const changelog = readFileSync('CHANGELOG.md', 'utf8');
  const tag = `v${version}`;
  const runs = sh(['gh', 'run', 'list', '--workflow', WORKFLOW, '--branch', tag, '--limit', '1',
    '--json', 'databaseId,status,conclusion']);
  const run = runs.ok ? JSON.parse(runs.out || '[]')[0] : undefined;
  sh(['git', 'fetch', '--quiet', 'origin', ...BRANCHES]);
  const tagLocal = sh(['git', 'rev-parse', '-q', '--verify', `refs/tags/${tag}`]).ok;
  return {
    version,
    current,
    sectionHasNotes: changelogNotes(changelog, version) !== '',
    unreleasedHasNotes: changelogNotes(changelog, UNRELEASED) !== '',
    releaseCommit: sh(['git', 'log', '--all', '-1', '--format=%H', `--grep=^release: ${tag}$`]).out || null,
    tagLocal,
    tagRemote: sh(['git', 'ls-remote', '--exit-code', '--tags', 'origin', `refs/tags/${tag}`]).ok,
    run: run ? { id: run.databaseId, status: run.status, conclusion: run.conclusion } : null,
    npm: sh(['npm', 'view', `${PACKAGE}@${version}`, 'version']).out === version,
    ghRelease: sh(['gh', 'release', 'view', tag, '--json', 'tagName']).ok,
    branchesMissingTag: tagLocal
      ? BRANCHES.filter((b) => !sh(['git', 'merge-base', '--is-ancestor', tag, `origin/${b}`]).ok)
      : [],
  };
}

if (import.meta.main) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'notes' && arg) {
    const notes = changelogNotes(readFileSync('CHANGELOG.md', 'utf8'), arg.replace(/^v/, ''));
    if (!notes) {
      console.error(`CHANGELOG.md has no notes for [${arg}]`);
      process.exit(1);
    }
    console.log(notes);
  } else if (cmd === 'state') {
    const pkgVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
    const version = (arg ?? pkgVersion).replace(/^v/, '');
    const facts = readFacts(version, version === pkgVersion);
    const next = nextStep(facts);
    console.log(JSON.stringify({ facts, next, command: commandFor(next, facts) }, null, 2));
  } else {
    console.error('usage: bun scripts/release.mjs state [version] | notes <version>');
    process.exit(2);
  }
}
