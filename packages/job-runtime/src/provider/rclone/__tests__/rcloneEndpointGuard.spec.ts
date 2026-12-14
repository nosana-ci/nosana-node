import { describe, expect, it } from 'vitest';

import {
  isPrivateOrInternalHost,
  validateS3EndpointUrl,
} from '../rcloneEndpointGuard.js';

describe('rcloneEndpointGuard', () => {
  it.each([
    'https://acct.r2.cloudflarestorage.com',
    'https://s3.us-west-2.amazonaws.com/',
    'https://gateway.storjshare.io/custom',
    'http://s3.public-provider.example:9000',
  ])('accepts public S3 endpoint %s', (url) => {
    expect(validateS3EndpointUrl(url)).toEqual({
      ok: true,
      endpoint: url.replace(/\/+$/, ''),
    });
  });

  it.each([
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal',
    'http://localhost:9000',
    'http://sub.localhost:9000',
    'http://127.0.0.1:9000',
    'http://[::1]:9000',
    'http://[::ffff:169.254.169.254]',
    'http://10.0.0.5:9000',
    'http://172.16.0.1:9000',
    'http://192.168.101.1:8080',
    'http://100.64.0.1:9000',
    'http://local-s3:9000',
    'http://job-runtime-abc:8080',
    'http://host.docker.internal:9000',
  ])('blocks SSRF/private/internal endpoint %s by default', (url) => {
    expect(validateS3EndpointUrl(url).ok).toBe(false);
  });

  it('allows private/internal endpoints only when allowPrivateEndpoints is true', () => {
    expect(
      validateS3EndpointUrl('http://local-s3:9000', { allowPrivateEndpoints: true }),
    ).toEqual({ ok: true, endpoint: 'http://local-s3:9000' });
  });

  it.each([
    'https://',
    'http://bad host',
    'https://user:pass@r2.example.com',
    'https://r2.example.com?foo=bar',
    'https://r2.example.com#section',
    'HTTPS://r2.example.com',
    's3://my-bucket',
    ' https://r2.example.com ',
  ])('rejects malformed or credential-bearing URL %s even with allowPrivateEndpoints', (url) => {
    expect(validateS3EndpointUrl(url, { allowPrivateEndpoints: true }).ok).toBe(false);
  });

  it('detects private IPv6 ULA and link-local addresses', () => {
    expect(isPrivateOrInternalHost('fe80::1')).toBe(true);
    expect(isPrivateOrInternalHost('fc00::1')).toBe(true);
    expect(isPrivateOrInternalHost('fd00:ec2::254')).toBe(true);
    expect(isPrivateOrInternalHost('2606:4700:4700::1111')).toBe(false);
  });
});
