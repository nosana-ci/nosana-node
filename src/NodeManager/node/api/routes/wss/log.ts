import WebSocket from 'ws';
import { logStreaming } from '../../../../monitoring/streaming/LogStreamer.js';
import { nodeAddress } from '../../../../sdk/index.js';

/**
 * this is for log streaming, this is going to be used by the basic job poster
 * just to show that clients logs, both from the node and the container
 */
export async function wssLogRoute(
  ws: WebSocket,
  _: string,
  { jobAddress }: { jobAddress: string },
) {
  logStreaming(nodeAddress()).subscribe(ws, jobAddress);
}
