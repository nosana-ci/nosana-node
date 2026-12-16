import { describe, expect, it } from 'vitest';

import { repoTagsContainsImage } from '../repoTagsContainsImage.js';

const PINNED_DIGEST =
  'sha256:74c51b8817e5431bd6d7ed27cb2a50d8ee78d77f6807b72a41ef6f898845942b';

describe('repoTagsContainsImage', () => {
  it('matches tagged images across Docker Hub prefixes', () => {
    expect(repoTagsContainsImage('rclone/rclone:1.68.2', ['docker.io/rclone/rclone:1.68.2'])).toBe(
      true,
    );
    expect(repoTagsContainsImage('alpine', ['docker.io/library/alpine:latest'])).toBe(true);
    expect(repoTagsContainsImage('rclone/rclone:1.68.2', ['docker.io/rclone/rclone:1.69.0'])).toBe(
      false,
    );
  });

  it('matches digest-pinned images against RepoDigests even when RepoTags is empty', () => {
    const ref = `rclone/rclone@${PINNED_DIGEST}`;
    expect(
      repoTagsContainsImage(ref, [], [`docker.io/rclone/rclone@${PINNED_DIGEST}`]),
    ).toBe(true);
    expect(
      repoTagsContainsImage(ref, undefined, [`rclone/rclone@${PINNED_DIGEST}`]),
    ).toBe(true);
    expect(
      repoTagsContainsImage(ref, [], ['docker.io/rclone/rclone@sha256:deadbeef']),
    ).toBe(false);
    expect(repoTagsContainsImage(ref, ['docker.io/rclone/rclone:1.68.2'], undefined)).toBe(false);
  });
});
