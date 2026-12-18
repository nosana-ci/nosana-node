import type { Readable } from 'node:stream';
import type Dockerode from 'dockerode';

type EventSource = Pick<Dockerode, 'getEvents'>;

export type ContainerStartWatch = { stop(): void };

type ContainerEvent = {
  time?: number;
  Actor?: { ID?: string; Attributes?: Record<string, string> };
};

const DEFAULT_RECONNECT_DELAY_MS = 1_000;

/**
 * Calls `onStart` with the id of every container matching all `labels` (each
 * `key=value`, or `key` for any value) that starts, restarts included, until
 * stopped. A dropped event stream is reopened from the last event seen, so a
 * start in between may be reported twice but is not missed.
 */
export function watchContainerStarts(
  docker: EventSource,
  labels: readonly string[],
  onStart: (containerId: string) => void,
  reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
): ContainerStartWatch {
  const stopped = new AbortController();
  let since = Math.floor(Date.now() / 1000);
  const onEvent = (event: ContainerEvent) => {
    if (event.time) since = event.time;
    const { ID, Attributes = {} } = event.Actor ?? {};
    if (ID && labels.every((label) => hasLabel(Attributes, label))) onStart(ID);
  };

  void (async () => {
    while (!stopped.signal.aborted) {
      try {
        const stream = await docker.getEvents({
          since,
          filters: { type: ['container'], event: ['start'], label: [...labels] },
          abortSignal: stopped.signal,
        });
        await readEvents(stream, onEvent);
      } catch (error) {
        if (stopped.signal.aborted) return;
        console.warn(`Container event stream failed, reopening: ${String(error)}`);
      }
      await delay(reconnectDelayMs, stopped.signal);
    }
  })();

  return { stop: () => stopped.abort() };
}

/**
 * Whether an event's attributes, which carry the container's labels, include
 * `label`. The runtime's own filter is not enough: Podman 4 lets through a
 * container that has any one of several labels asked for, not all of them.
 */
function hasLabel(attributes: Record<string, string>, label: string): boolean {
  const separator = label.indexOf('=');
  if (separator === -1) return label in attributes;
  return attributes[label.slice(0, separator)] === label.slice(separator + 1);
}

/**
 * Feeds each newline-delimited JSON event to `onEvent` until the stream ends.
 * An unreadable event fails the stream, which is closed so it can be reopened.
 */
function readEvents(
  stream: NodeJS.ReadableStream,
  onEvent: (event: ContainerEvent) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let pending = '';
    stream.on('data', (chunk: Buffer | string) => {
      const lines = (pending + chunk.toString()).split('\n');
      pending = lines.pop() ?? '';
      try {
        for (const line of lines) {
          if (line.trim()) onEvent(JSON.parse(line) as ContainerEvent);
        }
      } catch (error) {
        (stream as Readable).destroy();
        reject(error);
      }
    });
    stream.on('end', resolve);
    stream.on('close', resolve);
    stream.on('error', reject);
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
