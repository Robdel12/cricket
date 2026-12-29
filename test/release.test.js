import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { releasePlan } from '../test-support/verify-release.js';

let stable = { version: '0.1.0', tag: 'v0.1.0', prerelease: false, tarball: Buffer.from('release') };
let preview = { ...stable, version: '0.1.0-rc.1', tag: 'v0.1.0-rc.1', prerelease: true };

test('stable releases go to latest and release candidates only go to next', () => {
  assert.deepEqual(releasePlan(stable), { publish: true, tag: 'latest' });
  assert.deepEqual(releasePlan(preview), { publish: true, tag: 'next' });
  assert.throws(() => releasePlan({ ...stable, tag: 'v0.2.0' }), /must match package.json/);
  assert.throws(() => releasePlan({ ...preview, prerelease: false }), /prerelease/);
  assert.throws(() => releasePlan({ ...stable, prerelease: true }), /prerelease/);
});

test('a release retry skips npm only when the existing tarball matches', () => {
  let integrity = 'sha512-' + createHash('sha512').update(stable.tarball).digest('base64');
  let published = { dist: { integrity } };
  assert.equal(releasePlan({ ...stable, published }).publish, false);
  assert.throws(() => releasePlan({ ...stable, published, tarball: Buffer.from('other') }), /different contents/);
  assert.throws(() => releasePlan({ ...stable, published: {} }), /different contents/);
});
