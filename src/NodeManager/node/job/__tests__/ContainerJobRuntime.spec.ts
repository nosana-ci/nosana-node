import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

import { ContainerJobRuntime } from '../ContainerJobRuntime.js';

const TEST_SERVER_ADDRESS = 'test.frp.server.com';
const TEST_FRPC_IMAGE = 'test-frpc-image:latest';
const TEST_JOB_RUNTIME_IMAGE = 'test-job-runtime:latest';
const TEST_JOB = 'job-abc';
const TEST_RPC = 'https://rpc.example.com';
const TEST_HOST_DIR = '/root/.nosana/jobs/job-abc';

const TEST_NODE = 'node-xyz';

/** An error as dockerode throws it, with the runtime's HTTP status. */
const runtimeError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

const kit: { config: { solana: { rpcEndpoint?: string } } } = {
  config: { solana: {} },
};

vi.mock('../../../configs/configs.js', () => ({
  configs: () => ({
    frp: {
      serverAddr: TEST_SERVER_ADDRESS,
      serverPort: 7000,
      containerImage: TEST_FRPC_IMAGE,
      nodeInternalHostName: 'nosana-node',
    },
    network: 'devnet',
    jobRuntime: { containerImage: TEST_JOB_RUNTIME_IMAGE },
    resourceManager: { containerImage: 'test-resource-manager:latest' },
  }),
}));

vi.mock('../../../sdk/index.js', () => ({
  getKit: () => kit,
  nodeAddress: () => TEST_NODE,
  signFrpToken: async (subject: string) => `signed-${subject}`,
}));

vi.mock('fs/promises', () => ({
  default: { stat: vi.fn(), chmod: vi.fn() },
}));

vi.mock('@nosana/common', async () => {
  const { EventEmitter } = await import('events');
  return {
    applyLoggingProxyToClass: vi.fn(),
    logEmitter: new EventEmitter(),
  };
});

describe('ContainerJobRuntime', () => {
  let orchestration: any;
  let resourceManager: any;
  let runtime: ContainerJobRuntime;
  let inspectSidecar: ReturnType<typeof vi.fn>;
  let sidecar: any;

  const sidecarArgs = () =>
    orchestration.runFlowContainer.mock.calls.find(
      ([, args]: [string, { name: string }]) => args.name === `job-runtime-${TEST_JOB}`,
    )?.[1];

  /** A socket as fs.stat reports it: a group-usable one unless said otherwise. */
  const socket = (gid: number, mode = 0o660) =>
    vi.mocked(fs.stat).mockResolvedValue({ gid, mode: 0o140000 | mode } as any);

  beforeEach(() => {
    kit.config.solana.rpcEndpoint = TEST_RPC;
    socket(999);
    vi.mocked(fs.chmod).mockResolvedValue(undefined);
    orchestration = {
      name: 'docker',
      gpu: 'all',
      socketPath: '/var/run/docker.sock',
      resolveHostPath: vi.fn(async (path: string) =>
        path === '/var/run/docker.sock' ? '/host/docker.sock' : `/host${path}`,
      ),
      stopAndDeleteContainer: vi.fn().mockResolvedValue(undefined),
      pullImage: vi.fn().mockResolvedValue(undefined),
      createNetwork: vi.fn().mockResolvedValue(undefined),
      listVolumes: vi.fn().mockResolvedValue([]),
      hasVolume: vi.fn().mockResolvedValue(false),
      runFlowContainer: vi.fn().mockResolvedValue({
        id: 'container',
        wait: vi.fn(async () => ({ StatusCode: 0 })),
      }),
      getContainersByLabels: vi.fn().mockResolvedValue([]),
      listContainersByLabels: vi.fn().mockResolvedValue([]),
      doesContainerExist: vi.fn().mockResolvedValue(true),
      deleteVolume: vi.fn().mockResolvedValue(undefined),
      getContainer: vi.fn(() => sidecar),
      getImage: vi.fn(async () => ({
        inspect: async () => ({ Id: 'sha256:current' }),
      })),
    };
    sidecar = {
      inspect: (...args: unknown[]) => inspectSidecar(...args),
      wait: vi.fn(async () => ({ StatusCode: 0 })),
      start: vi.fn(async () => undefined),
    };
    inspectSidecar = vi.fn(async () => ({
      State: { Running: true },
      NetworkSettings: { Networks: { NOSANA_GATEWAY: { IPAddress: '192.168.101.7' } } },
    }));
    resourceManager = {
      volumes: { resourceManagerImage: 'test-resource-manager:latest' },
      images: { setImage: vi.fn().mockResolvedValue(undefined) },
      jobCacheSnapshot: vi.fn(() => ({ images: {}, volumes: {}, marketImages: ['m:1'], marketVolumes: [] })),
      applyJobCacheChanges: vi.fn(),
    };
    runtime = new ContainerJobRuntime(orchestration, resourceManager);
  });

  describe('isOutdated', () => {
    const sidecarOn = (image: string, running = true) =>
      inspectSidecar.mockResolvedValue({ State: { Running: running }, Image: image });

    it('is so for a running sidecar on another image than the configured one, as pulled', async () => {
      sidecarOn('sha256:previous');

      expect(await runtime.isOutdated(TEST_JOB)).toBe(true);
      expect(orchestration.getImage).toHaveBeenCalledWith(TEST_JOB_RUNTIME_IMAGE);
    });

    it('is not for a sidecar on the configured image', async () => {
      sidecarOn('sha256:current');

      expect(await runtime.isOutdated(TEST_JOB)).toBe(false);
    });

    it('is not for a sidecar that exited: it is finished from what it wrote', async () => {
      sidecarOn('sha256:previous', false);

      expect(await runtime.isOutdated(TEST_JOB)).toBe(false);
    });

    it('is not when the configured image is not there, or the sidecar cannot be read', async () => {
      sidecarOn('sha256:previous');
      orchestration.getImage.mockRejectedValue(runtimeError(404, 'no such image'));
      expect(await runtime.isOutdated(TEST_JOB)).toBe(false);

      orchestration.getImage.mockResolvedValue({ inspect: async () => ({ Id: 'sha256:current' }) });
      inspectSidecar.mockRejectedValue(runtimeError(500, 'daemon starting'));
      expect(await runtime.isOutdated(TEST_JOB)).toBe(false);
    });
  });

  describe('start', () => {
    it('runs the sidecar with the job address, the host it runs on and its socket', async () => {
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(orchestration.pullImage).toHaveBeenCalledWith(TEST_JOB_RUNTIME_IMAGE);
      // No restart policy: the node starts it again (see JobRuntimeSession).
      expect(sidecarArgs()).toEqual({
        name: `job-runtime-${TEST_JOB}`,
        group_add: ['999'],
        networks: { NOSANA_GATEWAY: {} },
        aliases: [`job-runtime-${TEST_JOB}`],
        env: {
          JOB_ADDRESS: TEST_JOB,
          JOB_KIND: 'onchain',
          NODE_ADDRESS: TEST_NODE,
          NOSANA_NETWORK: 'devnet',
          SOLANA_RPC: TEST_RPC,
          CONTAINER_RUNTIME: 'docker',
          DOCKER_SOCKET: '/var/run/docker.sock',
          GPU: 'all',
          FRP_SERVER_ADDR: TEST_SERVER_ADDRESS,
          FRP_SERVER_PORT: '7000',
          FRP_SERVER_IMAGE: TEST_FRPC_IMAGE,
          FRP_TOKEN: `signed-${TEST_JOB}`,
          RESOURCE_MANAGER_IMAGE: 'test-resource-manager:latest',
          NOSANA_NODE_VERSION: expect.any(String),
          JOB_RUNTIME_PORT: '8080',
          VOLUME_BINDS: 'enabled',
        },
        volumes: [
          {
            type: 'bind',
            name: '/host/docker.sock',
            dest: '/var/run/docker.sock',
            readonly: true,
          },
          { name: `job-runtime-${TEST_JOB}`, dest: '/nosana-job-runtime' },
          { type: 'bind', name: `/host${TEST_HOST_DIR}`, dest: '/nosana-host' },
        ],
        labels: {
          'com.nosana.job': TEST_JOB,
          'com.nosana.node': TEST_NODE,
          'com.nosana.service': 'job-runtime',
        },
        security: {
          capDrop: ['ALL'],
          capAdd: ['SYS_ADMIN', 'SYS_CHROOT', 'SYS_PTRACE', 'DAC_OVERRIDE'],
          hostPid: true,
          unconfined: true,
          pidsLimit: 256,
        },
      });
    });

    it("runs the sidecar as the image's user, in the group of the runtime socket it leaves as is", async () => {
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(fs.stat).toHaveBeenCalledWith('/var/run/docker.sock');
      expect(fs.chmod).not.toHaveBeenCalled();
      expect(sidecarArgs()).not.toHaveProperty('user');
      expect(sidecarArgs().group_add).toEqual(['999']);
    });

    it("opens a socket that is root's alone to its group, as podman serves it", async () => {
      socket(0, 0o600);

      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(fs.chmod).toHaveBeenCalledWith('/var/run/docker.sock', 0o660);
      expect(sidecarArgs().group_add).toEqual(['0']);
    });

    it('runs the sidecar as root, with a warning, when the socket cannot be shared', async () => {
      vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(sidecarArgs().user).toBe('0:0');
      expect(sidecarArgs()).not.toHaveProperty('group_add');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('runs as root'));
      warn.mockRestore();
    });

    it('leaves a new data volume to take ownership from the image', async () => {
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(orchestration.hasVolume).toHaveBeenCalledWith(`job-runtime-${TEST_JOB}`);
      expect(orchestration.runFlowContainer).toHaveBeenCalledTimes(1);
    });

    it("gives a data volume a previous sidecar left to the sidecar's user before starting", async () => {
      orchestration.hasVolume.mockResolvedValue(true);

      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      const [[image, chown], [, sidecar]] = orchestration.runFlowContainer.mock.calls;
      expect(image).toBe(TEST_JOB_RUNTIME_IMAGE);
      expect(chown).toEqual({
        name: `job-runtime-${TEST_JOB}-chown`,
        user: '0:0',
        entrypoint: ['chown', '-R', '1000:1000', '/nosana-job-runtime'],
        volumes: [{ name: `job-runtime-${TEST_JOB}`, dest: '/nosana-job-runtime' }],
        labels: {
          'com.nosana.job': TEST_JOB,
          'com.nosana.node': TEST_NODE,
          'com.nosana.service': 'job-runtime-chown',
        },
      });
      expect(sidecar.name).toBe(`job-runtime-${TEST_JOB}`);
      expect(orchestration.stopAndDeleteContainer).toHaveBeenLastCalledWith(
        `job-runtime-${TEST_JOB}-chown`,
      );
    });

    it('does not start the sidecar when that chown fails', async () => {
      orchestration.hasVolume.mockResolvedValue(true);
      orchestration.runFlowContainer.mockResolvedValue({
        id: 'chown',
        wait: vi.fn(async () => ({ StatusCode: 1 })),
      });

      await expect(
        runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain'),
      ).rejects.toThrow('chown exited 1');
      expect(sidecarArgs()).toBeUndefined();
    });

    it('starts an inline run’s sidecar as one, on a gateway network it makes sure of', async () => {
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'inline');

      expect(sidecarArgs().env.JOB_KIND).toBe('inline');
      expect(orchestration.createNetwork).toHaveBeenCalledWith('NOSANA_GATEWAY');
      expect(orchestration.createNetwork.mock.invocationCallOrder[0]).toBeLessThan(
        orchestration.runFlowContainer.mock.invocationCallOrder[0],
      );
    });

    it('records each start as a use of the sidecar image', async () => {
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(resourceManager.images.setImage).toHaveBeenCalledWith(TEST_JOB_RUNTIME_IMAGE);
    });

    it('starts no frpc of its own: the sidecar publishes its job API', async () => {
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(orchestration.runFlowContainer).toHaveBeenCalledTimes(1);
    });

    it('replaces a sidecar a previous node left, keeping its volume', async () => {
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledWith(
        `job-runtime-${TEST_JOB}`,
      );
      expect(
        orchestration.stopAndDeleteContainer.mock.invocationCallOrder[0],
      ).toBeLessThan(orchestration.runFlowContainer.mock.invocationCallOrder[0]);
      expect(orchestration.deleteVolume).not.toHaveBeenCalled();
    });

    it('passes the TEE runtime the node offers', async () => {
      orchestration.teeRuntime = 'SEV-GUEST';

      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(sidecarArgs().env.TEE_RUNTIME).toBe('SEV-GUEST');
    });

    it('mounts the podman socket where the sidecar expects it on podman', async () => {
      orchestration.name = 'podman';

      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      const args = sidecarArgs();
      expect(args.env).toMatchObject({
        CONTAINER_RUNTIME: 'podman',
        DOCKER_SOCKET: '/run/podman/podman.sock',
      });
      expect(args.volumes[0]).toMatchObject({ dest: '/run/podman/podman.sock' });
    });

    it('asks for an entries console, in colour, only when told to', async () => {
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'inline', 'entries');
      expect(sidecarArgs().env).toMatchObject({ JOB_RUNTIME_CONSOLE: 'entries', FORCE_COLOR: '1' });

      orchestration.runFlowContainer.mockClear();
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'inline');
      expect(sidecarArgs().env).not.toHaveProperty('JOB_RUNTIME_CONSOLE');
      expect(sidecarArgs().env).not.toHaveProperty('FORCE_COLOR');
    });

    it('leaves SOLANA_RPC unset when the client has no RPC endpoint', async () => {
      kit.config.solana.rpcEndpoint = undefined;

      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(sidecarArgs().env).not.toHaveProperty('SOLANA_RPC');
    });

    it('sweeps the volumes of other jobs once, keeping this job’s', async () => {
      orchestration.listVolumes.mockResolvedValue([
        { Name: 'job-runtime-old' },
        { Name: `job-runtime-${TEST_JOB}` },
        { Name: 'unrelated' },
      ]);

      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');
      await runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain');

      expect(orchestration.listVolumes).toHaveBeenCalledTimes(1);
      expect(orchestration.deleteVolume).toHaveBeenCalledTimes(1);
      expect(orchestration.deleteVolume).toHaveBeenCalledWith('job-runtime-old');
    });

    it('throws when the sidecar cannot be pulled or run', async () => {
      orchestration.pullImage.mockRejectedValueOnce(new Error('registry down'));
      await expect(
        runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain'),
      ).rejects.toThrow('registry down');

      orchestration.runFlowContainer.mockRejectedValueOnce(new Error('no space'));
      await expect(
        runtime.start(TEST_JOB, TEST_HOST_DIR, 'onchain'),
      ).rejects.toThrow('no space');
    });
  });

  describe('url', () => {
    it('answers the sidecar’s address on the gateway network', async () => {
      expect(await runtime.url(TEST_JOB)).toBe('http://192.168.101.7:8080');
      expect(orchestration.getContainer).toHaveBeenCalledWith(`job-runtime-${TEST_JOB}`);
    });

    it('answers nothing for a sidecar that is not running', async () => {
      inspectSidecar.mockResolvedValue({ State: { Running: false } });
      expect(await runtime.url(TEST_JOB)).toBeUndefined();

      inspectSidecar.mockRejectedValue(new Error('no such container'));
      expect(await runtime.url('another-job')).toBeUndefined();
    });

    it('looks the address up once for a burst of requests, and again once the job is gone', async () => {
      await runtime.url(TEST_JOB);
      await runtime.url(TEST_JOB);
      expect(inspectSidecar).toHaveBeenCalledTimes(1);

      await runtime.remove(TEST_JOB);
      await runtime.url(TEST_JOB);
      expect(inspectSidecar).toHaveBeenCalledTimes(2);
    });
  });

  describe('has', () => {
    it('finds the job’s sidecar, running or exited, by its name', async () => {
      expect(await runtime.has(TEST_JOB)).toBe(true);
      expect(orchestration.doesContainerExist).toHaveBeenCalledWith(`job-runtime-${TEST_JOB}`);

      orchestration.doesContainerExist.mockResolvedValue(false);
      expect(await runtime.has(TEST_JOB)).toBe(false);
    });

    describe('when the runtime fails to answer', () => {
      beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout'] }));
      afterEach(() => vi.useRealTimers());

      it('asks again, and answers once it does', async () => {
        orchestration.doesContainerExist
          .mockRejectedValueOnce(runtimeError(500, 'server error'))
          .mockRejectedValueOnce(new Error('connect ENOENT /var/run/docker.sock'))
          .mockResolvedValue(true);

        const found = runtime.has(TEST_JOB);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await found).toBe(true);
        expect(orchestration.doesContainerExist).toHaveBeenCalledTimes(3);
      });

      it('throws its last error after about two minutes', async () => {
        orchestration.doesContainerExist.mockRejectedValue(
          runtimeError(500, 'server error'),
        );

        const found = runtime.has(TEST_JOB);
        const failed = expect(found).rejects.toThrow('server error');
        await vi.advanceTimersByTimeAsync(110_000);
        expect(orchestration.doesContainerExist).toHaveBeenCalledTimes(23);
        await vi.advanceTimersByTimeAsync(5_000);

        await failed;
        expect(orchestration.doesContainerExist).toHaveBeenCalledTimes(24);
      });
    });
  });

  describe('wait', () => {
    it('answers the exit code of a sidecar that has exited, without waiting', async () => {
      inspectSidecar.mockResolvedValue({ State: { Running: false, ExitCode: 3 } });

      expect(await runtime.wait(TEST_JOB)).toEqual({ exitCode: 3 });
      expect(sidecar.wait).not.toHaveBeenCalled();
    });

    it('waits for a running one, again when the runtime drops the wait', async () => {
      inspectSidecar
        .mockResolvedValueOnce({ State: { Running: true } })
        .mockResolvedValueOnce({ State: { Running: true } })
        .mockResolvedValue({ State: { Running: false, ExitCode: 0 } });
      sidecar.wait.mockRejectedValueOnce(new Error('socket hang up'));

      expect(await runtime.wait(TEST_JOB)).toEqual({ exitCode: 0 });
      expect(sidecar.wait).toHaveBeenCalledTimes(2);
      expect(sidecar.wait).toHaveBeenCalledWith({ condition: 'not-running' });
    });

    it('answers nothing once the sidecar is gone', async () => {
      inspectSidecar.mockRejectedValue(runtimeError(404, 'no such container'));

      expect(await runtime.wait(TEST_JOB)).toBeUndefined();
      expect(inspectSidecar).toHaveBeenCalledTimes(1);
    });

    describe('when the runtime fails to answer', () => {
      beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout'] }));
      afterEach(() => vi.useRealTimers());

      it('keeps asking, and still answers the exit code', async () => {
        inspectSidecar
          .mockResolvedValueOnce({ State: { Running: true } })
          .mockRejectedValueOnce(runtimeError(500, 'server error'))
          .mockRejectedValueOnce(new Error('socket hang up'))
          .mockResolvedValue({ State: { Running: false, ExitCode: 7 } });
        sidecar.wait.mockRejectedValueOnce(new Error('socket hang up'));

        const exit = runtime.wait(TEST_JOB);
        await vi.advanceTimersByTimeAsync(11_000);

        expect(await exit).toEqual({ exitCode: 7 });
        expect(inspectSidecar).toHaveBeenCalledTimes(4);
      });

      it('answers nothing only once the runtime says the sidecar is gone', async () => {
        inspectSidecar.mockRejectedValue(runtimeError(500, 'server error'));
        let answered = false;

        const exit = runtime.wait(TEST_JOB).then((result) => {
          answered = true;
          return result;
        });
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(answered).toBe(false);

        inspectSidecar.mockRejectedValue(runtimeError(404, 'no such container'));
        await vi.advanceTimersByTimeAsync(5_000);

        expect(await exit).toBeUndefined();
      });
    });
  });

  it('starts an exited sidecar again', async () => {
    await runtime.restart(TEST_JOB);

    expect(orchestration.getContainer).toHaveBeenCalledWith(`job-runtime-${TEST_JOB}`);
    expect(sidecar.start).toHaveBeenCalled();
  });

  describe('sweep', () => {
    it('removes what this node’s sidecars left, but the live job’s', async () => {
      orchestration.listContainersByLabels.mockResolvedValue([
        { Id: 'old-op', Labels: { 'com.nosana.job': 'old' } },
        { Id: 'live-op', Labels: { 'com.nosana.job': TEST_JOB } },
      ]);

      await runtime.sweep(TEST_JOB);

      expect(orchestration.listContainersByLabels).toHaveBeenCalledWith(
        [`com.nosana.node=${TEST_NODE}`],
        { all: true },
      );
      expect(orchestration.stopAndDeleteContainer.mock.calls).toEqual([['old-op']]);
    });
  });

  describe('output', () => {
    /** A Docker log frame: stream type, big-endian length, payload. */
    const frame = (type: 1 | 2, text: string) => {
      const payload = Buffer.from(text);
      const header = Buffer.alloc(8);
      header.writeUInt8(type, 0);
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    };

    it('follows the sidecar’s log, by stream, a frame split across chunks included', async () => {
      const { PassThrough } = await import('stream');
      const logs = new PassThrough();
      sidecar.logs = vi.fn(async () => logs);
      const read = vi.fn();

      const stop = await runtime.output(TEST_JOB, read);
      const both = Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n')]);
      logs.write(both.subarray(0, 10));
      logs.write(both.subarray(10));
      await new Promise((resolve) => setImmediate(resolve));

      expect(orchestration.getContainer).toHaveBeenCalledWith(`job-runtime-${TEST_JOB}`);
      expect(sidecar.logs).toHaveBeenCalledWith({ follow: true, stdout: true, stderr: true });
      expect(read.mock.calls).toEqual([
        ['stdout', 'out\n'],
        ['stderr', 'err\n'],
      ]);

      stop!();
      expect(logs.destroyed).toBe(true);
    });

    it('is undefined when the runtime cannot give the log', async () => {
      sidecar.logs = vi.fn(async () => {
        throw runtimeError(404, 'no such container');
      });

      expect(await runtime.output(TEST_JOB, vi.fn())).toBeUndefined();
    });
  });

  describe('cache', () => {
    let dir: string;
    const changes = (version: number) => ({ version, images: { 'img:1': { usage: 1 } }, volumes: {} });

    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'cjr-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('seeds the sidecar with the node’s records', () => {
      expect(runtime.cacheSnapshot()).toEqual(resourceManager.jobCacheSnapshot());
    });

    it('takes back what the job changed in them', () => {
      writeFileSync(path.join(dir, 'resources.json'), JSON.stringify(changes(1)));

      runtime.writeBackCache(dir, TEST_JOB);

      expect(resourceManager.applyJobCacheChanges).toHaveBeenCalledWith(changes(1));
    });

    it('leaves out changes of a version it does not know, and a job that left none', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      writeFileSync(path.join(dir, 'resources.json'), JSON.stringify(changes(2)));

      runtime.writeBackCache(dir, TEST_JOB);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('version 2'));

      rmSync(path.join(dir, 'resources.json'));
      runtime.writeBackCache(dir, TEST_JOB);

      expect(resourceManager.applyJobCacheChanges).not.toHaveBeenCalled();
    });
  });

  describe('prepare', () => {
    it('pulls the configured image', async () => {
      await runtime.prepare();

      expect(orchestration.pullImage).toHaveBeenCalledWith(TEST_JOB_RUNTIME_IMAGE);
    });

    it('records the pull in the image cache', async () => {
      await runtime.prepare();

      expect(resourceManager.images.setImage).toHaveBeenCalledWith(TEST_JOB_RUNTIME_IMAGE);
    });
  });

  describe('remove', () => {
    it('removes the sidecar, then whatever of the job is left, then its volume', async () => {
      orchestration.getContainersByLabels.mockResolvedValue([
        { id: 'frpc' },
        { id: 'op' },
      ]);

      await runtime.remove(TEST_JOB);

      expect(orchestration.stopAndDeleteContainer.mock.calls).toEqual([
        [`job-runtime-${TEST_JOB}`],
        ['frpc'],
        ['op'],
      ]);
      expect(orchestration.getContainersByLabels).toHaveBeenCalledWith(
        [`com.nosana.job=${TEST_JOB}`],
        { all: true },
      );
      expect(orchestration.deleteVolume).toHaveBeenCalledWith(
        `job-runtime-${TEST_JOB}`,
      );
    });

    it('throws when a container will not go', async () => {
      orchestration.stopAndDeleteContainer.mockRejectedValueOnce(new Error('busy'));

      await expect(runtime.remove(TEST_JOB)).rejects.toThrow('busy');
      expect(orchestration.deleteVolume).not.toHaveBeenCalled();
    });

    it('also removes leftover rclone cache volumes belonging to the job', async () => {
      orchestration.listVolumes.mockResolvedValue([
        { Name: `rclone-cache-${TEST_JOB}-abcd1234ef56` },
        { Name: 'rclone-cache-other-job-abcd1234ef56' },
      ]);

      await runtime.remove(TEST_JOB);

      expect(orchestration.deleteVolume).toHaveBeenCalledWith(
        `job-runtime-${TEST_JOB}`,
      );
      expect(orchestration.deleteVolume).toHaveBeenCalledWith(
        `rclone-cache-${TEST_JOB}-abcd1234ef56`,
      );
      expect(orchestration.deleteVolume).not.toHaveBeenCalledWith(
        'rclone-cache-other-job-abcd1234ef56',
      );
    });
  });
});
