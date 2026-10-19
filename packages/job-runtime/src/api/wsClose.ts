import type WebSocket from 'ws';

/**
 * A close reason is capped at 123 bytes on the wire; ws throws past that after
 * already moving to CLOSING, which would leave the socket hanging.
 */
export function closeWith(ws: WebSocket, code: number, reason: string): void {
  let text = reason;
  while (Buffer.byteLength(text, 'utf8') > 123) text = text.slice(0, -1);
  ws.close(code, text);
}
