import { describe, expect, it, vi } from 'vitest';
import { JOB_RUNTIME_LOG_ENTRY_MARK as MARK } from '@nosana/job-runtime/host';

import { readJobRuntimeConsole } from '../jobRuntimeConsole.js';

const entry = { log: 'Pulling image nginx', method: 'pullImage', type: 'process', timestamp: 1, job: 'j' };

function reader() {
  const render = vi.fn();
  const write = vi.fn();
  return { render, write, read: readJobRuntimeConsole(render, write) };
}

describe('readJobRuntimeConsole', () => {
  it('renders the entries, and writes the other lines as they are', () => {
    const { render, write, read } = reader();

    read('stdout', `${MARK}${JSON.stringify(entry)}\n✔ Job success — exit 0\n`);

    expect(render).toHaveBeenCalledWith(entry);
    expect(write.mock.calls).toEqual([['✔ Job success — exit 0\n', 'stdout']]);
  });

  it('holds a line split across chunks until its end arrives', () => {
    const { render, read } = reader();
    const line = `${MARK}${JSON.stringify(entry)}\n`;

    read('stdout', line.slice(0, 20));
    expect(render).not.toHaveBeenCalled();
    read('stdout', line.slice(20));

    expect(render).toHaveBeenCalledWith(entry);
  });

  it('writes a marked line that is not an entry as it is', () => {
    const { render, write, read } = reader();

    read('stderr', `${MARK}not json\n`);

    expect(render).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(`${MARK}not json\n`, 'stderr');
  });
});
