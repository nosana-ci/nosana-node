import {
  HFResource,
  Resource,
  S3Resource,
} from '@nosana/sdk/dist/types/resources.js';

/**
 * Whether a resource is fetched from an auth-gated remote — S3 behind IAM
 * credentials or a Hugging Face repo behind an access token. Such a resource is
 * private to the credentials that fetched it, so its cached volume must be
 * locked to the fetching project rather than shared: a later job must present
 * its own credentials, not reuse a cache it was never entitled to.
 */
export function isAuthGatedResource(resource: Resource): boolean {
  return (
    (resource.type === 'S3' && !!(resource as S3Resource).IAM) ||
    (resource.type === 'HF' && !!(resource as HFResource).accessToken)
  );
}
