import { describeError } from '@nosana/common';

import { isNoSpaceError } from '../../resources/reclaim/diskSpace.js';
import type { VfsFlushFailureReason, VfsFlushResult } from './rcloneConfig.js';

export type RcloneErrorClass = 'permanent' | 'out_of_space' | 'transient';

const MAX_EXTRACTED_ERROR_LINES = 3;
const MAX_ERROR_DETAIL_CHARS = 400;
const MAX_REPORTED_PENDING_FILES = 10;
const IGNORED_LOG_PATTERNS = [/rc:\s*"vfs\/stats":\s*error:\s*no VFS active/i];
const ERROR_LOG_LEVELS = new Set([
  'error',
  'critical',
  'fatal',
  'panic',
  'notice',
  'warning',
  'warn',
]);

const EXTRA_OUT_OF_SPACE_PATTERNS = [
  /disk quota exceeded/i,
  /\bEDQUOT\b/i,
  /out of space/i,
];

const FATAL_BUCKET_ERROR_PATTERNS = [
  /InvalidAccessKeyId/i,
  /SignatureDoesNotMatch/i,
  /AuthorizationHeaderMalformed/i,
  /AccountProblem/i,
  /ExpiredToken/i,
  /NoSuchBucket/i,
  /InvalidBucketName/i,
  /InvalidClientTokenId/i,
  /UnrecognizedClientException/i,
  /SignatureVersionNotSupported/i,
  /AllAccessDisabled/i,
  /InvalidSecurity/i,
  /InvalidToken/i,
  /AuthFailure/i,
];

const PERMANENT_ERROR_PATTERNS = [
  ...FATAL_BUCKET_ERROR_PATTERNS,
  /AccessDenied/i,
  /PermanentRedirect/i,
  /IllegalLocationConstraintException/i,
  /(?:status code|StatusCode):\s*40[13]\b/i,
  /\b40[13]\s+(?:Unauthorized|Forbidden)\b/i,
  /x509:\s*certificate/i,
  /unsupported protocol scheme/i,
  /invalid URL/i,
  /not a shared mount/i,
  /invalid mount config/i,
  /manifest unknown/i,
  /no such image/i,
  /\/dev\/fuse/i,
  /fusermount/i,
  /Operation not permitted/i,
  /permission denied/i,
  /invalid credentials/i,
  /bad credentials/i,
];

const HEADER_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/RCLONE_(?:CONFIG_REMOTE|RC)_[A-Z0-9_]+=[^\s,'"]+/gi, 'RCLONE_[REDACTED]'],
  [/(https?:\/\/)[^/\s@'"]+:[^/\s@'"]+@/gi, '$1[REDACTED]@'],
  [
    /((?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|AWSAccessKeyId|Signature|Credential)=)[^&\s,'"]+/gi,
    '$1[REDACTED]',
  ],
  [
    /("Authorization"\s*:\s*"(?:AWS4-HMAC-SHA256|AWS|Bearer|Basic)\s+)[^"]+"/gi,
    '$1[REDACTED]"',
  ],
  [
    /(Authorization:\s*(?:AWS4-HMAC-SHA256|AWS|Bearer|Basic)\s+)[^\r\n)]+/gi,
    '$1[REDACTED]',
  ],
];

/** Scrubs known secrets, encoded variants, URL userinfo, and auth headers from text. */
export function sanitizeRcloneText(text: string, secrets: readonly string[] = []): string {
  let cleaned = text;
  for (const variant of expandSecretVariants(secrets)) {
    cleaned = cleaned.split(variant).join('[REDACTED]');
  }
  for (const [pattern, replacement] of HEADER_SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned;
}

/** Classifies an rclone/runtime error to decide whether retrying can help. */
export function classifyRcloneError(error: unknown): RcloneErrorClass {
  if (isNoSpaceError(error)) return 'out_of_space';
  const message = describeError(error);
  if (EXTRA_OUT_OF_SPACE_PATTERNS.some((pattern) => pattern.test(message))) {
    return 'out_of_space';
  }
  if (PERMANENT_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
    return 'permanent';
  }
  return 'transient';
}

/** Whether an error indicates a bucket/account-level failure that affects every queued upload. */
export function isFatalBucketError(message: string): boolean {
  return FATAL_BUCKET_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Extracts concise, sanitized diagnostic lines from rclone sidecar logs,
 * preserving error-level `--use-json-log` entries and non-JSON stderr lines in
 * chronological order while dropping routine JSON info/debug lines.
 */
export function extractRcloneLogErrors(
  rawLogs: string,
  secrets: readonly string[] = [],
): string {
  const lines = rawLogs
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';

  const relevant: string[] = [];
  for (const line of lines) {
    const parsed = parseJsonLogLine(line);
    const candidate = !parsed ? line : parsed.isError ? parsed.text : undefined;
    if (!candidate || IGNORED_LOG_PATTERNS.some((pattern) => pattern.test(candidate))) {
      continue;
    }
    const sanitized = sanitizeRcloneText(candidate, secrets);
    const prevIdx = relevant.indexOf(sanitized);
    if (prevIdx >= 0) relevant.splice(prevIdx, 1);
    relevant.push(sanitized);
  }

  return truncateTailCleanly(
    relevant.slice(-MAX_EXTRACTED_ERROR_LINES).join(' | '),
    MAX_ERROR_DETAIL_CHARS,
  );
}

/**
 * Formats a user-facing error message for a cloud volume flush that did not
 * complete cleanly, or returns `undefined` when the flush succeeded cleanly.
 */
export function formatFlushOutcomeError(
  volumeName: string,
  result: VfsFlushResult,
  secrets: readonly string[] = [],
): string | undefined {
  if (result.flushed && !result.outOfSpace) {
    return undefined;
  }

  const details: string[] = [];
  if (!result.flushed) {
    details.push(describeFlushFailureReason(result.reason));
  }
  if (result.erroredFiles > 0) {
    details.push(`${result.erroredFiles} errored upload(s)`);
  }
  if (result.outOfSpace) {
    details.push('VFS cache ran out of disk space');
  }
  if (!result.flushed) {
    appendFlushFailureContext(details, result, secrets);
  }

  return `Cloud volume "${volumeName}" flush incomplete (${details.join('; ')})`;
}

function appendFlushFailureContext(
  details: string[],
  result: Extract<VfsFlushResult, { flushed: false }>,
  secrets: readonly string[],
): void {
  if (result.pendingFiles && result.pendingFiles.length > 0) {
    details.push(`unuploaded files: ${formatPendingFilesList(result.pendingFiles, secrets)}`);
  }
  if (result.lastError) {
    const cleaned = truncateTailCleanly(
      sanitizeRcloneText(result.lastError, secrets),
      MAX_ERROR_DETAIL_CHARS,
    );
    details.push(`last error: ${cleaned}`);
  }
}

function expandSecretVariants(secrets: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const raw of secrets) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    variants.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) variants.add(encoded);
    const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
    if (jsonEscaped !== trimmed) variants.add(jsonEscaped);
  }
  // Longest first so shorter substrings do not partially mask longer secrets.
  return [...variants].sort((a, b) => b.length - a.length);
}

function formatPendingFilesList(
  files: readonly string[],
  secrets: readonly string[],
): string {
  const shown = files
    .slice(0, MAX_REPORTED_PENDING_FILES)
    .map((file) => sanitizeRcloneText(file, secrets));
  const extra = files.length - shown.length;
  return extra > 0 ? `${shown.join(', ')} (+${extra} more)` : shown.join(', ');
}

function truncateTailCleanly(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(-maxChars);
  // Avoid leaving a broken leading fragment of `[REDACTED]`.
  const brokenTag = sliced.match(/^[A-Z]*\]/);
  return brokenTag ? sliced.slice(brokenTag[0].length).trimStart() : sliced;
}

function describeFlushFailureReason(reason: VfsFlushFailureReason): string {
  switch (reason) {
    case 'drained_with_errors':
      return 'queue drained with upload errors';
    case 'permanent_error':
      return 'aborted after permanent remote error';
    case 'stalled':
      return 'upload stalled before completing';
    case 'max_wait':
      return 'reached maximum flush wait time';
    case 'unreachable':
      return 'rclone sidecar became unreachable';
  }
}

function parseJsonLogLine(line: string): { isError: boolean; text: string } | undefined {
  if (!line.startsWith('{') || !line.endsWith('}')) return undefined;
  try {
    const entry = JSON.parse(line) as Record<string, unknown>;
    if (typeof entry.msg !== 'string') return undefined;
    const level = readStringField(entry.level).toLowerCase();
    return {
      isError: ERROR_LOG_LEVELS.has(level),
      text: formatJsonLogMessage(entry, entry.msg),
    };
  } catch {
    return undefined;
  }
}

function formatJsonLogMessage(entry: Record<string, unknown>, message: string): string {
  const object = readStringField(entry.object);
  const error = readStringField(entry.error);
  const prefix = object ? `${object}: ` : '';
  const suffix = error ? ` (${error})` : '';
  return `${prefix}${message.trim()}${suffix}`;
}

function readStringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
