import { describeError } from '@nosana/common';

import type { JobRuntimeErrorReport } from '../../host/contract.js';
import type { VfsFlushFailureReason, VfsFlushResult } from './rcloneConfig.js';
import { sanitizeRcloneText } from './rcloneErrors.js';

const MAX_REPORTED_PENDING_FILES = 10;

type UserCauseRule = {
  pattern: RegExp;
  short: string;
  guidance?: string;
};

// Ordered from most specific (e.g. expired token, region mismatch) to broader
// categories so user-actionable causes win over generic HTTP/network errors.
const USER_CAUSE_RULES: readonly UserCauseRule[] = [
  {
    pattern: /ExpiredToken/i,
    short: 'S3 credentials have expired',
  },
  {
    pattern:
      /InvalidAccessKeyId|SignatureDoesNotMatch|InvalidClientTokenId|InvalidSecurity|InvalidToken|AuthFailure|SignatureVersionNotSupported|invalid credentials|bad credentials|(?:status code|StatusCode):\s*401\b|\b401\s+Unauthorized\b/i,
    short: 'authentication failed',
    guidance: 'Check your S3 access key, secret key, and region',
  },
  {
    pattern: /PermanentRedirect|IllegalLocationConstraintException|AuthorizationHeaderMalformed/i,
    short: 'bucket region mismatch',
    guidance: 'Check the configured S3 region and endpoint',
  },
  {
    pattern: /NoSuchBucket|InvalidBucketName/i,
    short: 'bucket not found',
    guidance: 'Check the bucket name and region',
  },
  {
    pattern:
      /AccessDenied|AccountProblem|AllAccessDisabled|(?:status code|StatusCode):\s*403\b|\b403\s+Forbidden\b/i,
    short: 'access denied',
    guidance: 'Check that your S3 credentials have permission to access the bucket',
  },
  {
    pattern: /x509:\s*certificate|tls:|certificate/i,
    short: 'TLS/SSL certificate error connecting to the S3 endpoint',
  },
  {
    pattern: /no such host|Temporary failure in name resolution|\bEAI_AGAIN\b|\bENOTFOUND\b/i,
    short: 'could not resolve the S3 endpoint hostname',
    guidance: 'Check the configured URL',
  },
  {
    pattern: /connection refused|\bECONNREFUSED\b|no route to host|network is unreachable/i,
    short: 'could not connect to the S3 endpoint',
    guidance: 'Verify the endpoint URL is reachable',
  },
  {
    pattern: /i\/o timeout|\bETIMEDOUT\b|Timed out|context deadline exceeded/i,
    short: 'timed out connecting to the S3 endpoint',
    guidance: 'Check the endpoint URL and network availability',
  },
  {
    pattern: /ENOSPC|no space left|out of space|disk quota exceeded|\bEDQUOT\b/i,
    short: 'the node ran out of local disk space',
  },
  {
    pattern:
      /SlowDown|ServiceUnavailable|TooManyRequests|(?:status code|StatusCode):\s*(?:429|503)\b|\b(?:429|503)\b/i,
    short: 'the S3 service is temporarily unavailable or rate-limiting requests',
  },
  {
    pattern:
      /\/dev\/fuse|fusermount|not a shared mount|manifest unknown|no such image|Operation not permitted|invalid mount config|permission denied/i,
    short: 'host storage setup failed on this node',
  },
];

/** Formats a job-poster-readable mount failure without exposing internal tooling. */
export function formatUserMountError(volumeName: string, rawMessage: string): string {
  const rule = matchUserCause(rawMessage);
  if (!rule) {
    return `Failed to mount cloud volume "${volumeName}": storage service error.`;
  }
  const detail = rule.guidance ? `${rule.short}. ${rule.guidance}` : rule.short;
  return `Failed to mount cloud volume "${volumeName}": ${detail}.`;
}

/** Short job-poster-readable reason for a live retry log line. */
export function formatUserMountRetryReason(rawMessage: string): string {
  return matchUserCause(rawMessage)?.short ?? 'temporary storage error';
}

/**
 * Formats a job-poster-readable flush failure for `FlowState.errors` and live
 * logs: includes the volume name, failure summary, bounded list of unuploaded
 * files, and parsed plain-English cause without leaking internal details.
 */
export function formatUserFlushError(
  volumeName: string,
  result: VfsFlushResult,
  secrets: readonly string[] = [],
): string | undefined {
  if (result.flushed && !result.outOfSpace) {
    return undefined;
  }

  const details: string[] = [];
  if (!result.flushed) {
    details.push(describeUserFlushReason(result.reason));
  }
  if (result.erroredFiles > 0) {
    details.push(`${result.erroredFiles} file(s) failed`);
  }
  if (result.outOfSpace) {
    details.push('node ran out of local disk space');
  }
  if (!result.flushed) {
    appendUserFlushContext(details, result, secrets);
  }

  return `Cloud volume "${volumeName}" failed to finish uploading (${details.join('; ')})`;
}

/** Builds a secret-redacted raw diagnostic payload for host-manager `/errors/report`. */
export function buildCloudVolumeNodeError(options: {
  errorType: 'cloudVolumeMount' | 'cloudVolumeFlush' | 'cloudVolumeTeardown' | 'cloudVolumeConfig';
  errorName: string;
  message: string;
  error?: unknown;
  secrets?: readonly string[];
}): JobRuntimeErrorReport {
  const secrets = options.secrets ?? [];
  const rawStack = options.error instanceof Error ? options.error.stack ?? '' : '';
  const suffix =
    options.error !== undefined ? `: ${describeError(options.error)}` : '';
  return {
    error_type: options.errorType,
    error_name: options.errorName,
    error_message: sanitizeRcloneText(`${options.message}${suffix}`, secrets),
    error_stack: sanitizeRcloneText(rawStack, secrets),
  };
}

function matchUserCause(rawMessage: string): UserCauseRule | undefined {
  return USER_CAUSE_RULES.find((rule) => rule.pattern.test(rawMessage));
}

function appendUserFlushContext(
  details: string[],
  result: Extract<VfsFlushResult, { flushed: false }>,
  secrets: readonly string[],
): void {
  if (result.pendingFiles && result.pendingFiles.length > 0) {
    details.push(`unuploaded files: ${formatPendingFiles(result.pendingFiles, secrets)}`);
  }
  if (result.lastError) {
    const cause = matchUserCause(result.lastError)?.short;
    if (cause) details.push(`cause: ${cause}`);
  }
}

function formatPendingFiles(
  files: readonly string[],
  secrets: readonly string[],
): string {
  const shown = files
    .slice(0, MAX_REPORTED_PENDING_FILES)
    .map((file) => sanitizeRcloneText(file, secrets));
  const extra = files.length - shown.length;
  return extra > 0 ? `${shown.join(', ')} (+${extra} more)` : shown.join(', ');
}

function describeUserFlushReason(reason: VfsFlushFailureReason): string {
  switch (reason) {
    case 'drained_with_errors':
      return 'some files failed to upload';
    case 'permanent_error':
      return 'upload failed due to a storage error';
    case 'stalled':
      return 'upload timed out before completing';
    case 'max_wait':
      return 'upload exceeded the maximum sync time';
    case 'unreachable':
      return 'storage sync was interrupted on this node';
  }
}
