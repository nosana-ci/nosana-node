import { describe, it, expect } from 'vitest';

import { Resource } from '@nosana/sdk/dist/types/resources.js';

import { isAuthGatedResource } from '../isAuthGatedResource.js';

const resource = (r: Partial<Resource> & { type: Resource['type'] }) =>
  r as unknown as Resource;

describe('isAuthGatedResource', () => {
  it('flags an S3 resource fetched with IAM credentials', () => {
    expect(
      isAuthGatedResource(
        resource({
          type: 'S3',
          url: 's3://bucket/model',
          IAM: { REGION: 'x', ACCESS_KEY_ID: 'k', SECRET_ACCESS_KEY: 's' },
        }),
      ),
    ).toBe(true);
  });

  it('flags a Hugging Face repo behind an access token', () => {
    expect(
      isAuthGatedResource(
        resource({ type: 'HF', repo: 'org/model', accessToken: 'hf_xxx' }),
      ),
    ).toBe(true);
  });

  it('leaves a public S3 resource unlocked', () => {
    expect(
      isAuthGatedResource(resource({ type: 'S3', url: 's3://bucket/model' })),
    ).toBe(false);
  });

  it('leaves a public Hugging Face repo unlocked', () => {
    expect(
      isAuthGatedResource(resource({ type: 'HF', repo: 'org/model' })),
    ).toBe(false);
  });

  it('never locks an Ollama resource, which carries no credentials', () => {
    expect(
      isAuthGatedResource(resource({ type: 'Ollama', model: 'llama3' })),
    ).toBe(false);
  });
});
