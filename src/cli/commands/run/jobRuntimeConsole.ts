import { JOB_RUNTIME_LOG_ENTRY_MARK } from '@nosana/job-runtime/host';

import type { NodeLogEntry } from '../../../NodeManager/monitoring/log/NodeLog.js';

type Stream = 'stdout' | 'stderr';

/**
 * Reads a sidecar's `entries` console (see JobRuntimeConsole) as it arrives:
 * each marked line is a job-log entry, handed to `render` (the node's console
 * logger, for its spinners and progress bars); any other line is written out
 * as it is. A line split across chunks is held until its end arrives.
 */
export function readJobRuntimeConsole(
  render: (entry: NodeLogEntry) => void,
  write: (text: string, stream: Stream) => void,
): (stream: Stream, text: string) => void {
  const partial: Record<Stream, string> = { stdout: '', stderr: '' };

  return (stream, text) => {
    const lines = (partial[stream] + text).split('\n');
    partial[stream] = lines.pop() ?? '';

    for (const line of lines) {
      if (line.startsWith(JOB_RUNTIME_LOG_ENTRY_MARK)) {
        try {
          render(JSON.parse(line.slice(JOB_RUNTIME_LOG_ENTRY_MARK.length)));
          continue;
        } catch {
          // Not an entry after all: shown as it is.
        }
      }
      write(`${line}\n`, stream);
    }
  };
}
