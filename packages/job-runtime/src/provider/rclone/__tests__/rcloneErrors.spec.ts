import { describe, expect, it } from 'vitest';

import {
  classifyRcloneError,
  extractRcloneLogErrors,
  formatFlushOutcomeError,
  isFatalBucketError,
  sanitizeRcloneText,
} from '../rcloneErrors.js';

describe('rcloneErrors', () => {
  describe('sanitizeRcloneText', () => {
    it('redacts raw, short, URL-encoded, and JSON-escaped credentials plus headers and URL userinfo', () => {
      const awsSecret = 'ab+cd/ef=gh';
      const raw = [
        `RCLONE_CONFIG_REMOTE_SECRET_ACCESS_KEY=${awsSecret} RCLONE_RC_PASS=rcpass123`,
        `raw=${awsSecret} url=${encodeURIComponent(awsSecret)} short=k1`,
        'https://myuser:mypass@r2.example.com/obj?X-Amz-Signature=cafebabe&X-Amz-Security-Token=tok999',
        'Authorization: AWS4-HMAC-SHA256 Credential=abc/2026, Signature=deadbeef',
        '{"Authorization": "Basic bm9zYW5hOnNlY3JldA=="}',
      ].join('\n');

      const sanitized = sanitizeRcloneText(raw, ['k1', awsSecret, 'rcpass123']);

      expect(sanitized).not.toContain(awsSecret);
      expect(sanitized).not.toContain(encodeURIComponent(awsSecret));
      expect(sanitized).not.toContain('rcpass123');
      expect(sanitized).not.toContain('mypass');
      expect(sanitized).not.toContain('cafebabe');
      expect(sanitized).not.toContain('tok999');
      expect(sanitized).not.toContain('deadbeef');
      expect(sanitized).not.toContain('bm9zYW5hOnNlY3JldA==');
      expect(sanitized).toContain('RCLONE_[REDACTED]');
      expect(sanitized).toContain('https://[REDACTED]@r2.example.com');
      expect(sanitized).toContain('X-Amz-Signature=[REDACTED]');
      expect(sanitized).toContain('X-Amz-Security-Token=[REDACTED]');
    });
  });

  describe('classifyRcloneError', () => {
    it.each([
      'AccessDenied: Access Denied',
      'InvalidAccessKeyId: The AWS Access Key Id you provided does not exist',
      'SignatureDoesNotMatch',
      'NoSuchBucket: The specified bucket does not exist',
      'status code: 403',
      'StatusCode: 401',
      'x509: certificate signed by unknown authority',
      'path /mnt/rclone is mounted on / but it is not a shared mount',
      'open /dev/fuse: no such file or directory',
      'fusermount: Operation not permitted',
    ])('classifies permanent error: %s', (message) => {
      expect(classifyRcloneError(new Error(message))).toBe('permanent');
    });

    it.each([
      'write /cache/chunk: ENOSPC',
      'no space left on device',
      'not enough space',
      'disk full',
      'VFS cache out of space',
    ])('classifies out-of-space error: %s', (message) => {
      expect(classifyRcloneError(new Error(message))).toBe('out_of_space');
    });

    it.each([
      'dial tcp: i/o timeout',
      'read tcp: ECONNRESET',
      '503 SlowDown',
      'rclone rc /vfs/stats timed out',
    ])('classifies transient error: %s', (message) => {
      expect(classifyRcloneError(new Error(message))).toBe('transient');
    });

    it('distinguishes bucket-level fatal errors from per-object permission errors', () => {
      expect(isFatalBucketError('InvalidAccessKeyId')).toBe(true);
      expect(isFatalBucketError('NoSuchBucket')).toBe(true);
      expect(isFatalBucketError('permission denied on single object')).toBe(false);
    });
  });

  describe('extractRcloneLogErrors', () => {
    it('preserves fatal/warning JSON logs and plain crashes while sanitizing each line independently', () => {
      const logs = [
        JSON.stringify({ level: 'info', msg: 'Starting mount' }),
        JSON.stringify({
          level: 'warning',
          object: 'checkpoint.pt',
          msg: 'Failed to copy',
          error: 'Authorization: Bearer secret-bearer',
        }),
        'fusermount3: mount failed with my-secret-value',
      ].join('\n');

      const extracted = extractRcloneLogErrors(logs, ['my-secret-value']);

      expect(extracted).toContain('checkpoint.pt: Failed to copy (Authorization: Bearer [REDACTED])');
      expect(extracted).toContain('fusermount3: mount failed with [REDACTED]');
      expect(extracted).not.toContain('secret-bearer');
      expect(extracted).not.toContain('my-secret-value');
    });

    it('drops readiness-probe no-VFS-active noise and deduplicates repeated error lines', () => {
      const logs = [
        JSON.stringify({ level: 'error', msg: 'dial tcp 10.0.0.1:9999: connect: connection refused' }),
        JSON.stringify({ level: 'error', msg: 'dial tcp 10.0.0.1:9999: connect: connection refused' }),
        JSON.stringify({
          level: 'error',
          msg: 'rc: "vfs/stats": error: no VFS active and "fs" parameter not supplied',
        }),
        JSON.stringify({
          level: 'error',
          msg: 'rc: "vfs/stats": error: no VFS active and "fs" parameter not supplied',
        }),
      ].join('\n');

      expect(extractRcloneLogErrors(logs)).toBe('dial tcp 10.0.0.1:9999: connect: connection refused');
    });
  });

  describe('formatFlushOutcomeError', () => {
    it('returns undefined for a clean drained flush', () => {
      expect(
        formatFlushOutcomeError('workspace', {
          flushed: true,
          reason: 'drained',
          erroredFiles: 0,
          outOfSpace: false,
          bytesTransferred: 1024,
        }),
      ).toBeUndefined();
    });

    it('formats errored, stalled, outOfSpace, and bounded sanitized lastError details', () => {
      const huge = `${'x'.repeat(600)} AccessDenied using my-secret-token`;
      const message = formatFlushOutcomeError(
        'checkpoints',
        {
          flushed: false,
          reason: 'permanent_error',
          erroredFiles: 2,
          outOfSpace: true,
          bytesTransferred: 512,
          lastError: huge,
        },
        ['my-secret-token'],
      );

      expect(message).toContain('Cloud volume "checkpoints" flush incomplete');
      expect(message).toContain('aborted after permanent remote error');
      expect(message).toContain('2 errored upload(s)');
      expect(message).toContain('VFS cache ran out of disk space');
      expect(message).toContain('AccessDenied using [REDACTED]');
      expect(message).not.toContain('my-secret-token');
      expect((message ?? '').length).toBeLessThan(600);
    });

    it('lists up to 10 sanitized unuploaded files with overflow count', () => {
      const files = Array.from({ length: 12 }, (_, idx) => `dir/model-${idx}.bin`);
      files[0] = 'dir/my-secret-token-file.bin';
      const message = formatFlushOutcomeError(
        'workspace',
        {
          flushed: false,
          reason: 'stalled',
          erroredFiles: 0,
          outOfSpace: false,
          bytesTransferred: 0,
          pendingFiles: files,
        },
        ['my-secret-token'],
      );

      expect(message).toContain('Cloud volume "workspace" flush incomplete');
      expect(message).toContain('unuploaded files: dir/[REDACTED]-file.bin, dir/model-1.bin');
      expect(message).toContain('(+2 more)');
      expect(message).not.toContain('model-10.bin');
      expect(message).not.toContain('my-secret-token');
    });
  });
});
