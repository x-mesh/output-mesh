import { describe, expect, test } from 'bun:test';
import { changelogNotes, commandFor, nextStep } from '../scripts/release.mjs';

const CHANGELOG = `# Changelog

## [Unreleased]

## [0.2.0] - 2026-01-02

### Added

- **a:** two

## [0.1.0] - 2026-01-01

- one
`;

const DONE = {
  version: '0.2.0',
  current: true,
  sectionHasNotes: true,
  unreleasedHasNotes: false,
  releaseCommit: 'abc123',
  tagLocal: true,
  tagRemote: true,
  run: { id: 7, status: 'completed', conclusion: 'success' },
  npm: true,
  ghRelease: true,
  branchesMissingTag: [],
  tagAgeS: 3600,
  runAgeS: 3500,
};

describe('changelogNotes', () => {
  test('takes one section without its heading or surrounding blank lines', () => {
    expect(changelogNotes(CHANGELOG, '0.2.0')).toBe('### Added\n\n- **a:** two');
  });
  test('reads the last section to the end of the file', () => {
    expect(changelogNotes(CHANGELOG, '0.1.0')).toBe('- one');
  });
  test('an empty or missing section is empty', () => {
    expect(changelogNotes(CHANGELOG, 'Unreleased')).toBe('');
    expect(changelogNotes(CHANGELOG, '9.9.9')).toBe('');
  });
  test('does not match a version that only starts the same', () => {
    expect(changelogNotes('## [0.1.0]\n\n- x\n', '0.1')).toBe('');
  });
});

describe('nextStep', () => {
  const at = (patch) => nextStep({ ...DONE, ...patch });

  test('a finished release with nothing new is done', () => {
    expect(at({})).toBe('done');
  });
  test('new notes on the current version mean the next release can ship', () => {
    expect(at({ unreleasedHasNotes: true })).toBe('ship');
    expect(at({ unreleasedHasNotes: true, current: false })).toBe('done');
  });
  test('nothing to release without a tag or notes', () => {
    expect(at({ tagLocal: false, tagRemote: false, sectionHasNotes: false })).toBe('nothing-to-release');
  });
  test('a release commit without its tag is tagged, not shipped again', () => {
    expect(at({ tagLocal: false, tagRemote: false, unreleasedHasNotes: true })).toBe('tag');
    expect(at({ tagLocal: false, tagRemote: false, releaseCommit: null })).toBe('inspect');
  });
  test('a tag only on one side is pushed or fetched', () => {
    expect(at({ tagRemote: false })).toBe('push-tag');
    expect(at({ tagLocal: false })).toBe('fetch-tags');
  });
  test('the workflow is waited for, started, or rerun until npm has the version', () => {
    expect(at({ npm: false, run: { id: 7, status: 'in_progress', conclusion: '' } })).toBe('wait-workflow');
    expect(at({ npm: false, run: null })).toBe('run-workflow');
    expect(at({ npm: false, run: { id: 7, status: 'completed', conclusion: 'failure' } })).toBe('rerun-workflow');
  });
  test('a run not listed yet right after the tag push is waited for, not started twice', () => {
    expect(at({ npm: false, ghRelease: false, run: null, tagAgeS: 5 })).toBe('wait-workflow-start');
  });
  test('a successful run whose version npm does not show yet is waited for, not rerun', () => {
    expect(at({ npm: false, runAgeS: 30 })).toBe('wait-registry');
    expect(at({ npm: false, runAgeS: 3600 })).toBe('inspect');
  });
  test('a published version without a GitHub release gets one', () => {
    expect(at({ ghRelease: false })).toBe('create-release');
  });
  test('branches that do not contain the tag are synced before done', () => {
    expect(at({ branchesMissingTag: ['develop'] })).toBe('sync-branches');
  });
});

describe('commandFor', () => {
  test('fills the version, commit and run id', () => {
    expect(commandFor('tag', DONE)).toBe('git tag -a v0.2.0 abc123 -m v0.2.0 && git push origin v0.2.0');
    expect(commandFor('wait-workflow', DONE)).toBe('gh run watch 7 --exit-status');
    expect(commandFor('wait-registry', DONE)).toBe('npm view output-mesh@0.2.0 version --prefer-online');
  });
  test('terminal steps have no command', () => {
    expect(commandFor('done', DONE)).toBeNull();
  });
});
