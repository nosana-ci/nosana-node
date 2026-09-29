import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';

import { OperatorInput } from '../OperatorInput.js';

type FakeTty = PassThrough & { isTTY: boolean; setRawMode: ReturnType<typeof vi.fn> };

function fakeStdin(isTTY = true): FakeTty {
  const stream = new PassThrough() as FakeTty;
  stream.isTTY = isTTY;
  stream.setRawMode = vi.fn();
  return stream;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('OperatorInput', () => {
  let input: OperatorInput;

  afterEach(() => input?.stop());

  it('hands each key press to its listeners', async () => {
    const stdin = fakeStdin();
    input = new OperatorInput(stdin as unknown as NodeJS.ReadStream);
    const onKey = vi.fn();
    input.on('key', onKey);
    input.start();

    stdin.write('s');
    await flush();

    expect(stdin.setRawMode).toHaveBeenCalledWith(true);
    expect(onKey).toHaveBeenCalledWith('s');
  });

  it('turns Ctrl+C back into SIGINT, which raw mode disables', async () => {
    const stdin = fakeStdin();
    input = new OperatorInput(stdin as unknown as NodeJS.ReadStream);
    const onKey = vi.fn();
    input.on('key', onKey);
    // Vitest's own SIGINT handlers would tear the worker down; swap them out.
    const others = process.rawListeners('SIGINT') as NodeJS.SignalsListener[];
    process.removeAllListeners('SIGINT');
    const onSigint = vi.fn();
    process.once('SIGINT', onSigint);
    input.start();

    stdin.write(Buffer.from([0x03]));
    await flush();

    process.removeAllListeners('SIGINT');
    others.forEach((listener) => process.on('SIGINT', listener));

    expect(onSigint).toHaveBeenCalledTimes(1);
    expect(onKey).not.toHaveBeenCalled();
  });

  it('does nothing without a terminal', async () => {
    const stdin = fakeStdin(false);
    input = new OperatorInput(stdin as unknown as NodeJS.ReadStream);
    const onKey = vi.fn();
    input.on('key', onKey);
    input.start();

    stdin.write('s');
    await flush();

    expect(stdin.setRawMode).not.toHaveBeenCalled();
    expect(onKey).not.toHaveBeenCalled();
  });

  it('re-arms the terminal after another reader reset it, as prompts do', async () => {
    const stdin = fakeStdin();
    input = new OperatorInput(stdin as unknown as NodeJS.ReadStream);
    const onKey = vi.fn();
    input.on('key', onKey);
    input.start();
    input.stop();

    // What a finished inquirer/readline prompt leaves behind.
    stdin.setRawMode(false);
    stdin.pause();
    stdin.setRawMode.mockClear();

    input.start();
    stdin.write('s');
    await flush();

    expect(stdin.setRawMode).toHaveBeenCalledWith(true);
    expect(onKey).toHaveBeenCalledWith('s');
  });

  it('hands the terminal back on stop', async () => {
    const stdin = fakeStdin();
    input = new OperatorInput(stdin as unknown as NodeJS.ReadStream);
    const onKey = vi.fn();
    input.on('key', onKey);
    input.start();
    input.stop();

    stdin.write('s');
    await flush();

    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    expect(onKey).not.toHaveBeenCalled();
  });
});
