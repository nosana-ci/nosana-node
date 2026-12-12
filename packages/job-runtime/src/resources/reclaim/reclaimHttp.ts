import http from 'http';

const MAX_BODY_BYTES = 64 * 1024;

export type ParsedNeededBytes =
  | { ok: true; neededBytes?: number }
  | { ok: false; error: string };

export async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('request body too large');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function parseNeededBytes(raw: string): ParsedNeededBytes {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'invalid JSON body' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'request body must be a JSON object' };
  }

  const { neededBytes } = parsed as { neededBytes?: unknown };
  if (neededBytes === undefined) return { ok: true };
  if (
    typeof neededBytes !== 'number' ||
    !Number.isFinite(neededBytes) ||
    neededBytes < 0
  ) {
    return { ok: false, error: 'neededBytes must be a non-negative number' };
  }
  return { ok: true, neededBytes };
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
