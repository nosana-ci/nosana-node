import { describe, expect, it } from 'vitest';

import {
  buildCloudVolumeNodeError,
  formatUserFlushError,
  formatUserMountError,
  formatUserMountRetryReason,
} from '../rcloneUserErrors.js';

const INTERNAL_JARGON = /\b(rclone|sidecar|vfs|fuse|rc|operations\/list|127\.0\.0\.11)\b/i;

describe('rcloneUserErrors', () => {
  describe('formatUserMountError', () => {
    it.each([
      [
        'rclone rc /operations/list failed (500): api error InvalidAccessKeyId: bad key',
        'Failed to mount cloud volume "workspace": authentication failed. Check your S3 access key, secret key, and region.',
      ],
      [
        'ExpiredToken: The provided token has expired',
        'Failed to mount cloud volume "workspace": S3 credentials have expired.',
      ],
      [
        'operation error S3: ListObjects, StatusCode: 403, api error AccessDenied',
        'Failed to mount cloud volume "workspace": access denied. Check that your S3 credentials have permission to access the bucket.',
      ],
      [
        'api error NoSuchBucket: The specified bucket does not exist',
        'Failed to mount cloud volume "workspace": bucket not found. Check the bucket name and region.',
      ],
      [
        'PermanentRedirect: The bucket you are attempting to access must be addressed using the specified endpoint',
        'Failed to mount cloud volume "workspace": bucket region mismatch. Check the configured S3 region and endpoint.',
      ],
      [
        'x509: certificate signed by unknown authority',
        'Failed to mount cloud volume "workspace": TLS/SSL certificate error connecting to the S3 endpoint.',
      ],
      [
        'dial tcp: lookup bad.example.invalid on 127.0.0.11:53: no such host',
        'Failed to mount cloud volume "workspace": could not resolve the S3 endpoint hostname. Check the configured URL.',
      ],
      [
        'dial tcp 203.0.113.10:9000: connect: connection refused',
        'Failed to mount cloud volume "workspace": could not connect to the S3 endpoint. Verify the endpoint URL is reachable.',
      ],
      [
        'Timed out waiting for rclone mount',
        'Failed to mount cloud volume "workspace": timed out connecting to the S3 endpoint. Check the endpoint URL and network availability.',
      ],
      [
        'write /cache/chunk: no space left on device (ENOSPC)',
        'Failed to mount cloud volume "workspace": the node ran out of local disk space.',
      ],
      [
        '503 SlowDown: Please reduce your request rate',
        'Failed to mount cloud volume "workspace": the S3 service is temporarily unavailable or rate-limiting requests.',
      ],
      [
        'rclone sidecar exited before becoming ready: fusermount3: /dev/fuse permission denied',
        'Failed to mount cloud volume "workspace": host storage setup failed on this node.',
      ],
      [
        'some completely unexpected internal panic from rclone rc',
        'Failed to mount cloud volume "workspace": storage service error.',
      ],
    ])('translates raw mount error %s into clean user-facing text', (raw, expected) => {
      const formatted = formatUserMountError('workspace', raw);
      expect(formatted).toBe(expected);
      expect(formatted).not.toMatch(INTERNAL_JARGON);
    });
  });

  describe('formatUserMountRetryReason', () => {
    it('returns a concise plain-English cause without internal jargon', () => {
      expect(formatUserMountRetryReason('Timed out waiting for rclone mount')).toBe(
        'timed out connecting to the S3 endpoint',
      );
      expect(formatUserMountRetryReason('unrecognized internal glitch')).toBe(
        'temporary storage error',
      );
    });
  });

  describe('formatUserFlushError', () => {
    it('returns undefined for a clean flush', () => {
      expect(
        formatUserFlushError('workspace', {
          flushed: true,
          reason: 'drained',
          erroredFiles: 0,
          outOfSpace: false,
          bytesTransferred: 1024,
        }),
      ).toBeUndefined();
    });

    it('formats volume name, capped sanitized unuploaded files, and parsed plain-English cause', () => {
      const files = Array.from({ length: 12 }, (_, idx) => `checkpoints/epoch-${idx}.bin`);
      files[0] = 'checkpoints/secret-key-epoch-0.bin';
      const formatted = formatUserFlushError(
        'workspace',
        {
          flushed: false,
          reason: 'stalled',
          erroredFiles: 2,
          outOfSpace: true,
          bytesTransferred: 0,
          pendingFiles: files,
          lastError:
            'operation error S3: PutObject, Put "http://local-s3:9000/b/x?x-id=PutObject": dial tcp: lookup local-s3 on 127.0.0.11:53: no such host',
        },
        ['secret-key'],
      );

      expect(formatted).toContain('Cloud volume "workspace" failed to finish uploading');
      expect(formatted).toContain('upload timed out before completing');
      expect(formatted).toContain('2 file(s) failed');
      expect(formatted).toContain('node ran out of local disk space');
      expect(formatted).toContain('unuploaded files: checkpoints/[REDACTED]-epoch-0.bin');
      expect(formatted).toContain('(+2 more)');
      expect(formatted).toContain('cause: could not resolve the S3 endpoint hostname');
      expect(formatted).not.toContain('secret-key');
      expect(formatted).not.toContain('PutObject');
      expect(formatted).not.toMatch(INTERNAL_JARGON);
    });
  });

  describe('buildCloudVolumeNodeError', () => {
    it('keeps raw technical details and stack while redacting secrets', () => {
      const err = new Error('rclone rc failed for AKIA_SECRET with SK_SECRET');
      err.stack = 'Error: AKIA_SECRET\n    at probeRcloneRemote (rcloneRcClient.ts:144)';

      const report = buildCloudVolumeNodeError({
        errorType: 'cloudVolumeMount',
        errorName: 'CloudVolumeMountError',
        message: 'Failed to mount cloud volume "workspace"',
        error: err,
        secrets: ['AKIA_SECRET', 'SK_SECRET'],
      });

      expect(report.error_type).toBe('cloudVolumeMount');
      expect(report.error_name).toBe('CloudVolumeMountError');
      expect(report.error_message).toContain('rclone rc failed for [REDACTED] with [REDACTED]');
      expect(report.error_message).not.toContain('AKIA_SECRET');
      expect(report.error_message).not.toContain('SK_SECRET');
      expect(report.error_stack).toContain('probeRcloneRemote');
      expect(report.error_stack).not.toContain('AKIA_SECRET');
    });
  });
});
