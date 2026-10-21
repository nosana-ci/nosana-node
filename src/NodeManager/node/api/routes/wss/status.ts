import WebSocket from 'ws';

import { nodeAddress } from '../../../../sdk/index.js';
import { stateStreaming } from '../../../../monitoring/streaming/StateStreamer.js';

/**
 * this is to handle state streaming, this would be used for external
 * sevices to follow a job or node state
 */
export async function wssStatusRoute(
  ws: WebSocket,
  _: string,
  { jobAddress }: { jobAddress: string },
) {
  stateStreaming(nodeAddress()).subscribe(ws, jobAddress);
}
