import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Flow } from '@nosana/sdk';

import { Provider } from '../Provider.js';
import { TaskManagerRegistry } from '../../node/task/TaskManagerRegistry.js';
import type TaskManager from '../../node/task/TaskManager.js';

const TEST_SERVER_ADDRESS = 'test.frp.server.com';
const TEST_FRPC_IMAGE = 'test-frpc-image:latest';
const TEST_JOB_RUNTIME_IMAGE = 'test-job-runtime:latest';
const TEST_JOB = 'job-abc';
const TEST_NODE = 'node-address';
const TEST_RPC = 'https://rpc.example.com';

const solana: { connection?: { rpcEndpoint: string } } = {};

vi.mock('../../configs/configs.js', () => ({
  configs: () => ({
    frp: {
      serverAddr: TEST_SERVER_ADDRESS,
      serverPort: 7000,
      containerImage: TEST_FRPC_IMAGE,
      nodeInternalHostName: 'nosana-node',
    },
    network: 'devnet',
    jobRuntime: { containerImage: TEST_JOB_RUNTIME_IMAGE },
  }),
}));

vi.mock('../../configs/NodeConfigs.js', () => ({
  NodeConfigsSingleton: {
    getInstance: vi.fn().mockReturnValue({ options: { isNodeRun: false } }),
  },
}));

vi.mock('../../sdk/index.js', () => ({
  getSDK: () => ({
    solana: {
      ...solana,
      wallet: { publicKey: { toString: () => TEST_NODE } },
    },
  }),
}));

vi.mock('../../monitoring/proxy/loggingProxy.js', async () => {
  const { EventEmitter } = await import('events');
  return {
    applyLoggingProxyToClass: vi.fn(),
    logEmitter: new EventEmitter(),
  };
});

const flow = {
  id: TEST_JOB,
  project: 'project',
  jobDefinition: {
    version: '0.1',
    type: 'container',
    ops: [
      { type: 'container/run', id: 'run', args: { image: 'ubuntu', gpu: true } },
    ],
  },
  state: {},
} as unknown as Flow;

describe('Provider job runtime sidecar', () => {
  let orchestration: any;
  let resourceManager: any;
  let provider: Provider;

  beforeEach(() => {
    solana.connection = { rpcEndpoint: TEST_RPC };
    orchestration = {
      name: 'docker',
      host: '/var/run/docker.sock',
      getProtocol: vi.fn().mockReturnValue('socket'),
      resolveHostPath: vi.fn(async () => '/host/docker.sock'),
      stopAndDeleteContainer: vi.fn().mockResolvedValue(undefined),
      pullImage: vi.fn().mockResolvedValue(undefined),
      hasImage: vi.fn().mockResolvedValue(true),
      listVolumes: vi.fn().mockResolvedValue([]),
      runFlowContainer: vi.fn().mockResolvedValue({ id: 'container' }),
      deleteVolume: vi.fn().mockResolvedValue(undefined),
    };
    resourceManager = { images: { setImage: vi.fn() } };
    provider = new Provider(orchestration, {} as any, resourceManager);
    TaskManagerRegistry.getInstance().register(
      TEST_JOB,
      {} as unknown as TaskManager,
    );
  });

  afterEach(() => {
    TaskManagerRegistry.getInstance().remove(TEST_JOB);
  });

  describe('startJobRuntimeSidecar', () => {
    it('runs the sidecar with the runtime socket, host pids and a GPU', async () => {
      await provider.startJobRuntimeSidecar(flow);

      expect(orchestration.hasImage).toHaveBeenCalledWith(TEST_JOB_RUNTIME_IMAGE);
      expect(orchestration.pullImage).not.toHaveBeenCalledWith(
        TEST_JOB_RUNTIME_IMAGE,
      );
      expect(resourceManager.images.setImage).toHaveBeenCalledWith(
        TEST_JOB_RUNTIME_IMAGE,
      );
      expect(orchestration.runFlowContainer).toHaveBeenNthCalledWith(
        1,
        TEST_JOB_RUNTIME_IMAGE,
        {
          name: `job-runtime-${TEST_JOB}`,
          gpu: true,
          pid_mode: 'host',
          networks: { NOSANA_GATEWAY: {} },
          aliases: [`job-runtime-${TEST_JOB}`],
          restart_policy: 'on-failure',
          env: {
            JOB_ADDRESS: TEST_JOB,
            NOSANA_NETWORK: 'devnet',
            SOLANA_RPC: TEST_RPC,
            NODE_ADDRESS: TEST_NODE,
            DOCKER_SOCKET: '/var/run/docker.sock',
            JOB_RUNTIME_PORT: '8080',
          },
          volumes: [
            {
              type: 'bind',
              name: '/host/docker.sock',
              dest: '/var/run/docker.sock',
              readonly: true,
            },
            { name: `job-runtime-${TEST_JOB}`, dest: '/nosana-job-runtime' },
          ],
          labels: {
            'com.nosana.job': TEST_JOB,
            'com.nosana.service': 'job-runtime',
          },
          security: { capDrop: ['ALL'], noNewPrivileges: true, pidsLimit: 256 },
        },
      );
      // Tracked like any job container, so a resync reaps it.
      expect(orchestration.runFlowContainer.mock.calls[0][1].track).toBeUndefined();
    });

    it('publishes the sidecar at <jobId>.<frp server>', async () => {
      await provider.startJobRuntimeSidecar(flow);

      expect(orchestration.pullImage).toHaveBeenCalledWith(TEST_FRPC_IMAGE);
      expect(resourceManager.images.setImage).toHaveBeenCalledWith(
        TEST_FRPC_IMAGE,
      );
      const [image, args] = orchestration.runFlowContainer.mock.calls[1];
      expect(image).toBe(TEST_FRPC_IMAGE);
      expect(args).toMatchObject({
        name: `frpc-job-runtime-${TEST_JOB}`,
        cmd: ['/entrypoint.sh'],
        networks: { NOSANA_GATEWAY: {} },
        requires_network_mode: true,
        restart_policy: 'on-failure',
        labels: {
          'com.nosana.job': TEST_JOB,
          'com.nosana.service': 'job-runtime-frpc',
        },
      });
      expect(args.env).toEqual({
        FRP_SERVER_ADDR: TEST_SERVER_ADDRESS,
        FRP_SERVER_PORT: '7000',
        NOSANA_ID: TEST_JOB,
        JOB_ID: TEST_JOB,
        DEPLOYMENT_ID: '',
        FRP_PROXIES: JSON.stringify([
          {
            name: `job-runtime-${TEST_JOB}`,
            localIp: `job-runtime-${TEST_JOB}`,
            localPorts: '8080',
            customDomain: `${TEST_JOB}.${TEST_SERVER_ADDRESS}`,
          },
        ]),
      });
    });

    it('removes a leftover pair before creating it again', async () => {
      await provider.startJobRuntimeSidecar(flow);

      expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledWith(
        `job-runtime-${TEST_JOB}`,
      );
      expect(orchestration.stopAndDeleteContainer).toHaveBeenCalledWith(
        `frpc-job-runtime-${TEST_JOB}`,
      );
      expect(
        orchestration.stopAndDeleteContainer.mock.invocationCallOrder[1],
      ).toBeLessThan(orchestration.runFlowContainer.mock.invocationCallOrder[0]);
      expect(orchestration.deleteVolume).not.toHaveBeenCalled();
    });

    it('mounts the podman socket where the sidecar expects it on podman', async () => {
      orchestration.name = 'podman';

      await provider.startJobRuntimeSidecar(flow);

      const args = orchestration.runFlowContainer.mock.calls[0][1];
      expect(args.env.DOCKER_SOCKET).toBe('/run/podman/podman.sock');
      expect(args.volumes[0]).toEqual({
        type: 'bind',
        name: '/host/docker.sock',
        dest: '/run/podman/podman.sock',
        readonly: true,
      });
    });

    it('leaves SOLANA_RPC unset when the SDK has no connection', async () => {
      solana.connection = undefined;

      await provider.startJobRuntimeSidecar(flow);

      const args = orchestration.runFlowContainer.mock.calls[0][1];
      expect(args.env).not.toHaveProperty('SOLANA_RPC');
    });

    it('skips the sidecar without pulling when its image is not local', async () => {
      orchestration.hasImage.mockResolvedValue(false);

      await provider.startJobRuntimeSidecar(flow);

      expect(orchestration.pullImage).not.toHaveBeenCalled();
      expect(orchestration.runFlowContainer).not.toHaveBeenCalled();
    });

    it('requests no GPU for a job without GPU ops', async () => {
      const cpuFlow = {
        ...flow,
        jobDefinition: {
          ...flow.jobDefinition,
          ops: [{ type: 'container/run', id: 'run', args: { image: 'ubuntu' } }],
        },
      } as unknown as Flow;

      await provider.startJobRuntimeSidecar(cpuFlow);

      const args = orchestration.runFlowContainer.mock.calls[0][1];
      expect(args).not.toHaveProperty('gpu');
    });

    it('requests a GPU when the job sets it globally', async () => {
      const globalFlow = {
        ...flow,
        jobDefinition: {
          ...flow.jobDefinition,
          global: { gpu: true },
          ops: [{ type: 'container/run', id: 'run', args: { image: 'ubuntu' } }],
        },
      } as unknown as Flow;

      await provider.startJobRuntimeSidecar(globalFlow);

      expect(orchestration.runFlowContainer.mock.calls[0][1].gpu).toBe(true);
    });

    it('does nothing for a flow the job handler did not register (benchmark, local run)', async () => {
      TaskManagerRegistry.getInstance().remove(TEST_JOB);

      await provider.startJobRuntimeSidecar(flow);

      expect(orchestration.stopAndDeleteContainer).not.toHaveBeenCalled();
      expect(orchestration.listVolumes).not.toHaveBeenCalled();
      expect(orchestration.runFlowContainer).not.toHaveBeenCalled();
    });

    it('does nothing when the runtime is not reached over a socket', async () => {
      orchestration.getProtocol.mockReturnValue('http');

      await provider.startJobRuntimeSidecar(flow);

      expect(orchestration.runFlowContainer).not.toHaveBeenCalled();
    });

    it('sweeps volumes of jobs that are no longer registered, once', async () => {
      TaskManagerRegistry.getInstance().register(
        'job-live',
        {} as unknown as TaskManager,
      );
      orchestration.listVolumes.mockResolvedValue([
        { Name: 'job-runtime-job-dead' },
        { Name: 'job-runtime-job-live' },
        { Name: 'some-resource' },
      ]);
      orchestration.deleteVolume.mockImplementation(async (name: string) => {
        if (name === 'job-runtime-job-dead') throw new Error('in use');
      });

      try {
        await expect(provider.startJobRuntimeSidecar(flow)).resolves.toBeUndefined();
        await provider.startJobRuntimeSidecar(flow);
      } finally {
        TaskManagerRegistry.getInstance().remove('job-live');
      }

      expect(orchestration.listVolumes).toHaveBeenCalledTimes(1);
      expect(orchestration.deleteVolume.mock.calls).toEqual([
        ['job-runtime-job-dead'],
      ]);
      expect(orchestration.runFlowContainer).toHaveBeenCalledTimes(4);
    });

    it('throws on failure, for the task manager to report', async () => {
      orchestration.runFlowContainer.mockRejectedValue(new Error('no network'));

      await expect(provider.startJobRuntimeSidecar(flow)).rejects.toThrow(
        'no network',
      );
    });

    it('throws when the proxy fails to start', async () => {
      orchestration.runFlowContainer
        .mockResolvedValueOnce({ id: 'sidecar' })
        .mockRejectedValueOnce(new Error('frpc failed'));

      await expect(provider.startJobRuntimeSidecar(flow)).rejects.toThrow(
        'frpc failed',
      );
    });
  });

  describe('stopJobRuntimeSidecar', () => {
    it('removes the proxy, the sidecar and its volume', async () => {
      await provider.stopJobRuntimeSidecar(TEST_JOB);

      expect(orchestration.stopAndDeleteContainer.mock.calls).toEqual([
        [`frpc-job-runtime-${TEST_JOB}`],
        [`job-runtime-${TEST_JOB}`],
      ]);
      expect(orchestration.deleteVolume).toHaveBeenCalledWith(
        `job-runtime-${TEST_JOB}`,
      );
    });

    it('does nothing for an unregistered flow', async () => {
      await provider.stopJobRuntimeSidecar('benchmark-id');

      expect(orchestration.stopAndDeleteContainer).not.toHaveBeenCalled();
      expect(orchestration.deleteVolume).not.toHaveBeenCalled();
    });

    it('throws when a container will not go', async () => {
      orchestration.stopAndDeleteContainer.mockRejectedValue(new Error('busy'));

      await expect(provider.stopJobRuntimeSidecar(TEST_JOB)).rejects.toThrow(
        'busy',
      );
    });
  });
});
