import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Flow, Operation } from '@nosana/kit';
import { isOpExposed, getExposePorts } from '@nosana/kit';
import EventEmitter from 'events';
import { Readable } from 'stream';
import {
  JOB_LABEL,
  GROUP_LABEL,
  OP_INDEX_LABEL,
  OP_LABEL,
  REVISION_LABEL,
  SERVICE_LABEL,
} from '@nosana/container-orchestrator';

import { ContainerProvider } from '../ContainerProvider.js';
import { generateProxies } from '../expose.js';
import { SSH_SIDECAR_SERVICE } from '../sshSidecar.js';

const TEST_SERVER_ADDRESS = 'test.frp.server.com';
const TEST_SERVER_PORT = 7000;
const TEST_FRPC_IMAGE = 'test-frpc-image:latest';
const TEST_SECCOMP = { profile: '{"defaultAction":"SCMP_ACT_ERRNO"}', path: '/host/job/seccomp.json' };
const workloadSeccomp = () => Promise.resolve(TEST_SECCOMP);

vi.mock('@nosana/kit', async () => {
  const actual = await vi.importActual('@nosana/kit');
  return {
    ...actual,
    isOpExposed: vi.fn(),
    getExposePorts: vi.fn().mockReturnValue([]),
  };
});

vi.mock('../expose.js', () => ({
  generateProxies: vi.fn().mockReturnValue({ proxies: [], idMap: new Map() }),
  generateUrlSecretObject: vi.fn().mockReturnValue({}),
}));

vi.mock('../timeoutPromiseWrapper.js', () => ({
  promiseTimeoutWrapper: vi.fn((promise) => promise),
}));

const TEST_CONTAINER_ID = 'container-id';
const TEST_CONTAINER_NAME = 'container-name';
const TEST_FRPC_CONTAINER_NAME = `frpc-${TEST_CONTAINER_NAME}`;
const TEST_FLOW_ID = 'flow-123';
const TEST_DEPLOYMENT_HASH = 'deployment-hash-456';
const TEST_DEPLOYMENT_ID = 'my-deployment-id';
const TEST_PROXY_NAME_1 = 'proxy-1';
const TEST_CONTAINER_NAME_1 = 'container-1';
const TEST_CONTAINER_PORT_1 = '8080';
const TEST_CUSTOM_DOMAIN_1 = 'test1.domain.com';
const TEST_PROXY_NAME_2 = 'proxy-2';
const TEST_CONTAINER_NAME_2 = 'container-2';
const TEST_CONTAINER_PORT_2 = '3000';
const TEST_CUSTOM_DOMAIN_2 = 'test2.domain.com';
const TEST_CUSTOM_FLOW_ID = 'custom-flow-id-789';

const TEST_JOB_DEFINITION_TYPE = 'container';
const TEST_JOB_DEFINITION_VERSION = '0.1';
const TEST_PROJECT = 'test-project';
const TEST_STATE_RUNNING = 'running';
const TEST_NOW = Date.now();
const TEST_OP_ID = 'op-1';
const TEST_OP_TYPE = 'container/run';
const TEST_OP_CONTAINER_IMAGE = 'test-image:latest';

describe('ContainerProvider', () => {
  let provider: ContainerProvider;
  let mockContainerOrchestration: any;
  let mockFlows: any;
  let mockResources: any;
  let seedSshSidecar: any;

  beforeEach(() => {
    vi.clearAllMocks();

    mockContainerOrchestration = {
      pullImage: vi.fn().mockResolvedValue(undefined),
      runFlowContainer: vi.fn().mockResolvedValue({
        id: TEST_CONTAINER_ID,
        logs: vi.fn().mockImplementation(async () => Readable.from([])),
        wait: vi.fn().mockResolvedValue(undefined),
        inspect: vi.fn().mockResolvedValue({ State: { ExitCode: 0 } }),
        exec: vi.fn().mockResolvedValue({
          start: vi.fn(async () => Readable.from([])),
          inspect: vi.fn().mockResolvedValue({ ExitCode: 0 }),
        }),
      }),
      doesContainerExist: vi.fn().mockResolvedValue(false),
      isContainerExited: vi.fn().mockResolvedValue(false),
      stopAndDeleteContainer: vi.fn().mockResolvedValue(undefined),
      createNetwork: vi.fn().mockResolvedValue(undefined),
      deleteNetwork: vi.fn().mockResolvedValue(undefined),
      hasNetwork: vi.fn().mockResolvedValue(false),
      getContainersByName: vi.fn().mockResolvedValue([]),
      getContainersByLabels: vi.fn().mockResolvedValue([]),
      resolveHostPath: vi.fn(async (path: string) => path),
      getContainerByName: vi.fn().mockResolvedValue(undefined),
      name: 'docker',
      socketPath: '/var/run/docker.sock',
    };

    mockFlows = {
      getOpState: vi.fn().mockReturnValue(undefined),
      updateflowStateSecret: vi.fn(),
      getFlowSecret: vi.fn().mockReturnValue({}),
      updateOpStateExitCode: vi.fn(),
      setOpStateDiagnosticsState: vi.fn(),
    };

    mockResources = {
      pullImage: vi.fn().mockResolvedValue(undefined),
      getResourceVolumes: vi.fn().mockResolvedValue([]),
    };

    seedSshSidecar = vi.fn().mockResolvedValue(undefined);

    provider = new ContainerProvider(
      mockContainerOrchestration,
      mockFlows,
      mockResources,
      seedSshSidecar,
      {
        frp: {
          serverAddr: TEST_SERVER_ADDRESS,
          serverPort: TEST_SERVER_PORT,
          containerImage: TEST_FRPC_IMAGE,
        },
        workloadSeccomp,
      },
    );
  });

  describe('generateFrpcContainerConfig', () => {
    const baseFlow: Flow = {
      id: TEST_FLOW_ID,
      jobDefinition: {
        version: TEST_JOB_DEFINITION_VERSION,
        type: TEST_JOB_DEFINITION_TYPE,
        ops: [],
      },
      project: TEST_PROJECT,
      state: {
        status: TEST_STATE_RUNNING,
        startTime: TEST_NOW,
        endTime: null,
        opStates: [],
      },
    };

    const baseNetworks = { 'network-1': {} };
    const baseProxies = [
      {
        name: TEST_PROXY_NAME_1,
        localIp: TEST_CONTAINER_NAME_1,
        localPorts: TEST_CONTAINER_PORT_1,
        customDomain: TEST_CUSTOM_DOMAIN_1,
      },
    ];

    it('should generate basic config without load balancing', () => {
      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        baseFlow,
        baseProxies,
        false,
        undefined,
      );

      expect(result).toStrictEqual({
        name: TEST_FRPC_CONTAINER_NAME,
        cmd: ['/entrypoint.sh'],
        networks: baseNetworks,
        requires_network_mode: true,
        env: {
          FRP_SERVER_ADDR: TEST_SERVER_ADDRESS,
          FRP_SERVER_PORT: TEST_SERVER_PORT.toString(),
          NOSANA_ID: TEST_FLOW_ID,
          FRP_PROXIES: JSON.stringify(baseProxies),
          DEPLOYMENT_ID: '',
          JOB_ID: TEST_FLOW_ID,
        },
      });
    });

    it("passes on the node's proof that it runs the job", () => {
      (provider as any).config.frp.token = 'signature';

      const { env } = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        baseFlow,
        baseProxies,
        false,
        undefined,
      );

      expect(env).toMatchObject({ FRP_USER: TEST_FLOW_ID, FRP_TOKEN: 'signature' });
    });

    it('should not include FRP_LB_GROUP_KEY when load balancing is disabled', () => {
      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        baseFlow,
        baseProxies,
        false,
        undefined,
      );

      expect(result.env).not.toHaveProperty('FRP_LB_GROUP_KEY');
    });

    it('should include FRP_LB_GROUP_KEY when load balancing is enabled', () => {
      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        baseFlow,
        baseProxies,
        true,
        TEST_DEPLOYMENT_HASH,
      );

      expect(result.env.FRP_LB_GROUP_KEY).toBe(TEST_DEPLOYMENT_HASH);
    });

    it('should set DEPLOYMENT_ID from flow.jobDefinition.deployment_id when present', () => {
      const flowWithDeployment: Flow = {
        ...baseFlow,
        jobDefinition: {
          ...baseFlow.jobDefinition,
          deployment_id: TEST_DEPLOYMENT_ID,
        },
      };

      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        flowWithDeployment,
        baseProxies,
        false,
        undefined,
      );

      expect(result.env.DEPLOYMENT_ID).toBe(TEST_DEPLOYMENT_ID);
    });

    it('should set DEPLOYMENT_ID to empty string when deployment_id is not present', () => {
      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        baseFlow,
        baseProxies,
        false,
        undefined,
      );

      expect(result.env.DEPLOYMENT_ID).toBe('');
    });

    it('should serialize proxies array to JSON string', () => {
      const multipleProxies = [
        {
          name: TEST_PROXY_NAME_1,
          localIp: TEST_CONTAINER_NAME_1,
          localPorts: TEST_CONTAINER_PORT_1,
          customDomain: TEST_CUSTOM_DOMAIN_1,
        },
        {
          name: TEST_PROXY_NAME_2,
          localIp: TEST_CONTAINER_NAME_2,
          localPorts: TEST_CONTAINER_PORT_2,
          customDomain: TEST_CUSTOM_DOMAIN_2,
        },
      ];

      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        baseFlow,
        multipleProxies,
        false,
        undefined,
      );

      expect(result.env.FRP_PROXIES).toBe(JSON.stringify(multipleProxies));
      expect(JSON.parse(result.env.FRP_PROXIES)).toStrictEqual(multipleProxies);
    });

    it('should use flow.id for both NOSANA_ID and JOB_ID', () => {
      const flowWithCustomId: Flow = {
        ...baseFlow,
        id: TEST_CUSTOM_FLOW_ID,
      };

      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        flowWithCustomId,
        baseProxies,
        false,
        undefined,
      );

      expect(result.env.NOSANA_ID).toBe(TEST_CUSTOM_FLOW_ID);
      expect(result.env.JOB_ID).toBe(TEST_CUSTOM_FLOW_ID);
    });

    it('should prefix container name with frpc-', () => {
      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        baseNetworks,
        baseFlow,
        baseProxies,
        false,
        undefined,
      );

      expect(result.name).toBe(TEST_FRPC_CONTAINER_NAME);
    });

    it('should pass networks through unchanged', () => {
      const customNetworks = {
        'network-a': {},
        'network-b': {},
      };

      const result = provider.generateFrpcContainerConfig(
        TEST_CONTAINER_NAME,
        customNetworks,
        baseFlow,
        baseProxies,
        false,
        undefined,
      );

      expect(result.networks).toBe(customNetworks);
    });
  });

  describe('taskManagerContainerRunOperation', () => {
    const baseFlow: Flow = {
      id: TEST_FLOW_ID,
      jobDefinition: {
        version: TEST_JOB_DEFINITION_VERSION,
        type: TEST_JOB_DEFINITION_TYPE,
        ops: [
          {
            id: TEST_OP_ID,
            type: TEST_OP_TYPE,
            args: {
              image: TEST_OP_CONTAINER_IMAGE,
            },
          },
        ],
      },
      project: TEST_PROJECT,
      state: {
        status: TEST_STATE_RUNNING,
        startTime: TEST_NOW,
        endTime: null,
        opStates: [],
      },
    };

    const baseOp: Operation<'container/run'> = {
      id: TEST_OP_ID,
      type: TEST_OP_TYPE,
      args: {
        image: TEST_OP_CONTAINER_IMAGE,
      },
    };

    describe('when operation is exposed', () => {
      beforeEach(() => {
        (isOpExposed as any).mockReturnValue(true);
        (getExposePorts as any).mockReturnValue([
          // @ts-ignore
          { port: parseInt(TEST_CONTAINER_PORT_1), type: 'http' },
        ]);
        (generateProxies as any).mockReturnValue({
          proxies: [],
          idMap: new Map(),
        });
      });

      it('should pull the frpcImage', async () => {
        const emitter = new EventEmitter();
        const controller = new AbortController();

        const operationPromise = provider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          controller,
          emitter,
        );

        await operationPromise;

        expect(mockResources.pullImage).toHaveBeenCalledWith(TEST_FRPC_IMAGE, {
          controller,
        });
      });

      it('should pull the op image with its registry login, for the job project', async () => {
        const auth = { username: 'user', password: 'pass' } as any;
        const controller = new AbortController();

        await provider.taskManagerContainerRunOperation(
          baseFlow,
          { ...baseOp, args: { ...baseOp.args, authentication: { docker: auth } } },
          controller,
          new EventEmitter(),
        );

        expect(mockResources.pullImage).toHaveBeenCalledWith(TEST_OP_CONTAINER_IMAGE, {
          auth,
          controller,
          project: TEST_PROJECT,
        });
      });

      it('should run frpc container with frpcImage', async () => {
        const emitter = new EventEmitter();
        const controller = new AbortController();

        const operationPromise = provider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          controller,
          emitter,
        );

        await operationPromise;

        const runFlowContainerCalls =
          mockContainerOrchestration.runFlowContainer.mock.calls;
        const frpcContainerCall = runFlowContainerCalls.find(
          (call: any[]) => call[0] === TEST_FRPC_IMAGE,
        );
        expect(frpcContainerCall).toBeDefined();
        expect(frpcContainerCall[0]).toBe(TEST_FRPC_IMAGE);
      });
    });

    describe('when operation requests a TEE', () => {
      const teeFlow: Flow = {
        ...baseFlow,
        jobDefinition: {
          ...baseFlow.jobDefinition,
          ops: [
            {
              id: TEST_OP_ID,
              type: TEST_OP_TYPE,
              args: {
                image: TEST_OP_CONTAINER_IMAGE,
                trusted_execution_env: 'SEV-SNP',
              },
            },
          ],
        },
      };

      const teeOp: Operation<'container/run'> = {
        id: TEST_OP_ID,
        type: TEST_OP_TYPE,
        args: {
          image: TEST_OP_CONTAINER_IMAGE,
          trusted_execution_env: 'SEV-SNP',
        },
      };

      beforeEach(() => {
        (isOpExposed as any).mockReturnValue(false);
        (getExposePorts as any).mockReturnValue([]);
      });

      const findOpContainerCall = () =>
        mockContainerOrchestration.runFlowContainer.mock.calls.find(
          (call: any[]) => call[0] === TEST_OP_CONTAINER_IMAGE,
        );

      const findBridgeContainerCall = () =>
        mockContainerOrchestration.runFlowContainer.mock.calls.find(
          (call: any[]) => call[0] === 'busybox',
        );

      it('on a SEV-SNP node, runs the op behind a bridge container with the custom runtime', async () => {
        mockContainerOrchestration.teeRuntime = 'SEV-SNP';

        await provider.taskManagerContainerRunOperation(
          teeFlow,
          teeOp,
          new AbortController(),
          new EventEmitter(),
        );

        expect(mockResources.pullImage).toHaveBeenCalledWith('busybox');
        const bridgeCall = findBridgeContainerCall();
        expect(bridgeCall[1].name).toBe(`bridge-${TEST_FLOW_ID}-0`);

        const opCall = findOpContainerCall();
        expect(opCall[1].runtime).toBe('SEV-SNP');
        expect(opCall[1].bind_network_to_container).toBe(
          `container:bridge-${TEST_FLOW_ID}-0`,
        );
        expect(opCall[1].aliases).toBeUndefined();
      });

      it('on a SEV-GUEST node, runs the op directly with the SEV-GUEST runtime', async () => {
        mockContainerOrchestration.teeRuntime = 'SEV-GUEST';

        await provider.taskManagerContainerRunOperation(
          teeFlow,
          teeOp,
          new AbortController(),
          new EventEmitter(),
        );

        expect(findBridgeContainerCall()).toBeUndefined();

        const opCall = findOpContainerCall();
        expect(opCall[1].runtime).toBe('SEV-GUEST');
        expect(opCall[1].bind_network_to_container).toBeUndefined();
      });

      it('without a TEE request, passes no runtime even on a TEE-capable node', async () => {
        mockContainerOrchestration.teeRuntime = 'SEV-GUEST';

        await provider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          new AbortController(),
          new EventEmitter(),
        );

        expect(findBridgeContainerCall()).toBeUndefined();

        const opCall = findOpContainerCall();
        expect(opCall[1].runtime).toBeUndefined();
        expect(opCall[1].bind_network_to_container).toBeUndefined();
      });
    });

    describe('when operation is NOT exposed', () => {
      beforeEach(() => {
        (isOpExposed as any).mockReturnValue(false);
        (getExposePorts as any).mockReturnValue([]);
      });

      it('should label workload containers by job and operation', async () => {
        const emitter = new EventEmitter();
        const controller = new AbortController();

        await provider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          controller,
          emitter,
        );

        const workloadCall = mockContainerOrchestration.runFlowContainer.mock.calls.find(
          (call: any[]) => call[0] === TEST_OP_CONTAINER_IMAGE,
        );

        expect(workloadCall).toBeDefined();
        expect(workloadCall[1].labels).toStrictEqual({
          [JOB_LABEL]: TEST_FLOW_ID,
          [OP_LABEL]: TEST_OP_ID,
          [GROUP_LABEL]: TEST_OP_ID,
          [OP_INDEX_LABEL]: '0',
          [REVISION_LABEL]: '1',
        });
      });

      const findWorkloadArgs = () =>
        mockContainerOrchestration.runFlowContainer.mock.calls.find(
          (call: any[]) => call[0] === TEST_OP_CONTAINER_IMAGE,
        )[1];

      it('passes shm_size to the workload container in bytes', async () => {
        await provider.taskManagerContainerRunOperation(
          baseFlow,
          { ...baseOp, args: { ...baseOp.args, shm_size: '8g' } },
          new AbortController(),
          new EventEmitter(),
        );

        expect(findWorkloadArgs().shm_size).toBe(8 * 1024 ** 3);
      });

      it('keeps the workload out of swap when the run asks for it', async () => {
        const noSwapProvider = new ContainerProvider(
          mockContainerOrchestration,
          mockFlows,
          mockResources,
          seedSshSidecar,
          {
            frp: {
              serverAddr: TEST_SERVER_ADDRESS,
              serverPort: TEST_SERVER_PORT,
              containerImage: TEST_FRPC_IMAGE,
            },
            workloadSeccomp,
            noSwap: true,
          },
        );
        await noSwapProvider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          new AbortController(),
          new EventEmitter(),
        );

        expect(findWorkloadArgs().security).toEqual({ seccomp: TEST_SECCOMP, noSwap: true });
      });

      it('leaves swap alone otherwise', async () => {
        await provider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          new AbortController(),
          new EventEmitter(),
        );

        expect(findWorkloadArgs().security).toEqual({ seccomp: TEST_SECCOMP });
      });

      it('does not run the operation without its seccomp profile', async () => {
        const failing = new ContainerProvider(
          mockContainerOrchestration,
          mockFlows,
          mockResources,
          seedSshSidecar,
          {
            frp: {
              serverAddr: TEST_SERVER_ADDRESS,
              serverPort: TEST_SERVER_PORT,
              containerImage: TEST_FRPC_IMAGE,
            },
            workloadSeccomp: () => Promise.reject(new Error('no profile')),
          },
        );
        await failing
          .taskManagerContainerRunOperation(
            baseFlow,
            baseOp,
            new AbortController(),
            new EventEmitter(),
          )
          .catch(() => undefined);

        expect(
          mockContainerOrchestration.runFlowContainer.mock.calls.some(
            (call: unknown[]) => call[0] === TEST_OP_CONTAINER_IMAGE,
          ),
        ).toBe(false);
      });

      it('leaves shm_size unset when the op does not set it', async () => {
        await provider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          new AbortController(),
          new EventEmitter(),
        );

        expect(findWorkloadArgs()).not.toHaveProperty('shm_size');
      });

      it('mounts op.args.volumes with rw default and explicit readonly mode, creating each volume once', async () => {
        const created = new Set<string>();
        mockContainerOrchestration.hasVolume = vi.fn(async (name: string) =>
          created.has(name),
        );
        mockContainerOrchestration.createVolume = vi.fn(async (name?: string) => {
          if (name) created.add(name);
          return { Name: name };
        });

        const controller = new AbortController();
        const opWithVolumes: Operation<'container/run'> = {
          ...baseOp,
          args: {
            ...baseOp.args,
            volumes: [
              { name: 'model-cache', dest: '/cache' },
              { name: 'weights', dest: '/weights', readonly: true },
            ],
          },
        };
        const flowWithVolumes: Flow = {
          ...baseFlow,
          jobDefinition: { ...baseFlow.jobDefinition, ops: [opWithVolumes] },
        };

        await provider.taskManagerContainerRunOperation(
          flowWithVolumes,
          opWithVolumes,
          controller,
          new EventEmitter(),
        );

        expect(mockContainerOrchestration.createVolume).toHaveBeenCalledWith(
          `${TEST_FLOW_ID}-model-cache`,
          controller,
        );
        expect(mockContainerOrchestration.createVolume).toHaveBeenCalledWith(
          `${TEST_FLOW_ID}-weights`,
          controller,
        );
        expect(findWorkloadArgs().volumes).toEqual([
          { name: `${TEST_FLOW_ID}-model-cache`, dest: '/cache', readonly: false },
          { name: `${TEST_FLOW_ID}-weights`, dest: '/weights', readonly: true },
        ]);
      });

      it('resolves legacy container/create-volume and op.args.volumes to the same job-scoped volume without deleting on op stop', async () => {
        const created = new Set<string>();
        mockContainerOrchestration.hasVolume = vi.fn(async (name: string) =>
          created.has(name),
        );
        mockContainerOrchestration.createVolume = vi.fn(async (name?: string) => {
          if (name) created.add(name);
          return { Name: name };
        });
        mockContainerOrchestration.deleteVolume = vi.fn();

        const controller = new AbortController();
        const createVolOp: Operation<'container/create-volume'> = {
          id: 'create-cache',
          type: 'container/create-volume',
          args: { name: 'model-cache' },
        };
        const runOp: Operation<'container/run'> = {
          ...baseOp,
          args: {
            ...baseOp.args,
            volumes: [{ name: 'model-cache', dest: '/models', readonly: true }],
          },
        };
        const flowWithCreateVol: Flow = {
          ...baseFlow,
          jobDefinition: {
            ...baseFlow.jobDefinition,
            ops: [createVolOp, runOp],
          },
        };

        const volEmitter = new EventEmitter();
        const hosts: { name: string }[] = [];
        volEmitter.on('updateOpHost', (h) => hosts.push(h));

        await provider.runTaskManagerOperation(
          flowWithCreateVol,
          createVolOp,
          controller,
          volEmitter,
        );
        await provider.taskManagerContainerRunOperation(
          flowWithCreateVol,
          runOp,
          controller,
          new EventEmitter(),
        );
        await provider.stopTaskManagerOperation(flowWithCreateVol, createVolOp);

        expect(mockContainerOrchestration.createVolume).toHaveBeenCalledTimes(1);
        expect(hosts).toEqual([{ name: `${TEST_FLOW_ID}-model-cache` }]);
        expect(findWorkloadArgs().volumes).toEqual([
          { name: `${TEST_FLOW_ID}-model-cache`, dest: '/models', readonly: true },
        ]);
        expect(mockContainerOrchestration.deleteVolume).not.toHaveBeenCalled();
      });

      it('shares one job-scoped volume across concurrent rw/ro operations and sequential operations', async () => {
        const createdVolumes = new Set<string>();
        mockContainerOrchestration.hasVolume = vi.fn(async (name: string) =>
          createdVolumes.has(name),
        );
        mockContainerOrchestration.createVolume = vi.fn(async (name?: string) => {
          if (name) createdVolumes.add(name);
          return { Name: name };
        });

        const writerOp: Operation<'container/run'> = {
          id: 'writer',
          type: 'container/run',
          args: {
            image: 'writer:1',
            volumes: [{ name: 'model-cache', dest: '/cache' }],
          },
        };
        const readerOp: Operation<'container/run'> = {
          id: 'reader',
          type: 'container/run',
          args: {
            image: 'reader:1',
            volumes: [{ name: 'model-cache', dest: '/models', readonly: true }],
          },
        };
        const syncOp: Operation<'container/run'> = {
          id: 'sync',
          type: 'container/run',
          args: {
            image: 'sync:1',
            volumes: [{ name: 'model-cache', dest: '/upload', readonly: true }],
          },
        };
        const multiOpFlow: Flow = {
          ...baseFlow,
          jobDefinition: {
            ...baseFlow.jobDefinition,
            ops: [writerOp, readerOp, syncOp],
          },
        };

        // Journey 1: Concurrent operations mount the exact same volume (rw + ro)
        await Promise.all([
          provider.taskManagerContainerRunOperation(
            multiOpFlow,
            writerOp,
            new AbortController(),
            new EventEmitter(),
          ),
          provider.taskManagerContainerRunOperation(
            multiOpFlow,
            readerOp,
            new AbortController(),
            new EventEmitter(),
          ),
        ]);

        // Journey 2: Sequential operation after completion mounts the exact same volume
        await provider.taskManagerContainerRunOperation(
          multiOpFlow,
          syncOp,
          new AbortController(),
          new EventEmitter(),
        );

        expect(mockContainerOrchestration.createVolume).toHaveBeenCalledTimes(1);

        const mountsFor = (image: string) =>
          mockContainerOrchestration.runFlowContainer.mock.calls.find(
            (call: unknown[]) => call[0] === image,
          )[1].volumes;

        expect(mountsFor('writer:1')).toEqual([
          { name: `${TEST_FLOW_ID}-model-cache`, dest: '/cache', readonly: false },
        ]);
        expect(mountsFor('reader:1')).toEqual([
          { name: `${TEST_FLOW_ID}-model-cache`, dest: '/models', readonly: true },
        ]);
        expect(mountsFor('sync:1')).toEqual([
          { name: `${TEST_FLOW_ID}-model-cache`, dest: '/upload', readonly: true },
        ]);
      });
    });

    describe('when SSH is enabled', () => {
      const runOperation = async () => {
        await provider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          new AbortController(),
          new EventEmitter(),
        );
        return mockContainerOrchestration.runFlowContainer.mock.calls.find(
          (call: any[]) => call[0] === TEST_FRPC_IMAGE,
        );
      };

      beforeEach(() => {
        (isOpExposed as any).mockReturnValue(false);
        (getExposePorts as any).mockReturnValue([]);
      });

      it('runs a sidecar for an operation without exposed ports and seeds it before start', async () => {
        const sidecarCall = await runOperation();

        expect(sidecarCall).toBeDefined();
        expect(sidecarCall[1]).toMatchObject({
          name: `frpc-${TEST_FLOW_ID}-0`,
          restart_policy: 'on-failure',
          env: {
            FRP_PROXIES: '[]',
            SSH_GATEWAY_ENABLED: '1',
            SSHGW_JOB_ID: TEST_FLOW_ID,
            SSHGW_OP_INDEX: '0',
            DOCKER_HOST: 'unix:///var/run/docker.sock',
          },
          labels: {
            [JOB_LABEL]: TEST_FLOW_ID,
            [OP_INDEX_LABEL]: '0',
            [SERVICE_LABEL]: SSH_SIDECAR_SERVICE,
          },
        });
        expect(mockFlows.updateflowStateSecret).not.toHaveBeenCalled();

        // The seed runs between create and start, through the hook.
        expect(sidecarCall[1].beforeStart).toEqual(expect.any(Function));
        expect(seedSshSidecar).not.toHaveBeenCalled();
        const created = { putArchive: vi.fn() };
        await sidecarCall[1].beforeStart(created);
        expect(seedSshSidecar).toHaveBeenCalledWith(TEST_FLOW_ID, created);
      });


      it('keeps the exposed proxies and the SSH settings on one sidecar', async () => {
        (isOpExposed as any).mockReturnValue(true);
        (getExposePorts as any).mockReturnValue([
          // @ts-ignore
          { port: parseInt(TEST_CONTAINER_PORT_1), type: 'http' },
        ]);
        (generateProxies as any).mockReturnValue({
          proxies: [{ name: TEST_PROXY_NAME_1 }],
          idMap: new Map(),
        });

        const sidecarCall = await runOperation();

        expect(JSON.parse(sidecarCall[1].env.FRP_PROXIES)).toStrictEqual([
          { name: TEST_PROXY_NAME_1 },
        ]);
        expect(sidecarCall[1].env.SSH_GATEWAY_ENABLED).toBe('1');
        expect(mockFlows.updateflowStateSecret).toHaveBeenCalled();
      });
    });

    describe('when the sidecar before this one left the operation’s containers', () => {
      const OP_CONTAINER = `${TEST_FLOW_ID}-0`;
      const STARTED = '2026-10-22T10:00:00.000Z';
      let opContainer: any;
      let frpcContainer: any;

      /** What `getContainerByName` finds, by name. */
      const left = (containers: Record<string, any>) =>
        mockContainerOrchestration.getContainerByName.mockImplementation(
          async (name: string) => containers[name],
        );

      const runOperation = async (
        emitter = new EventEmitter(),
        op = baseOp,
        flow = baseFlow,
      ) => {
        await provider.taskManagerContainerRunOperation(
          flow,
          op,
          new AbortController(),
          emitter,
        );
      };

      beforeEach(() => {
        (isOpExposed as any).mockReturnValue(false);
        (getExposePorts as any).mockReturnValue([]);
        opContainer = {
          id: 'left-running',
          logs: vi.fn().mockImplementation(async () => Readable.from([])),
          wait: vi.fn().mockResolvedValue(undefined),
          inspect: vi.fn().mockResolvedValue({
            State: { Status: 'running', Running: true, StartedAt: STARTED, ExitCode: 0 },
            Config: { Labels: { [REVISION_LABEL]: '1' } },
            NetworkSettings: { Networks: { NOSANA_GATEWAY: { IPAddress: '10.0.0.9' } } },
          }),
        };
        frpcContainer = { id: 'left-frpc' };
      });

      it('follows the running container on instead of starting the operation again', async () => {
        left({ [OP_CONTAINER]: opContainer, [`frpc-${OP_CONTAINER}`]: frpcContainer });
        const emitter = new EventEmitter();
        const events: unknown[] = [];
        for (const event of ['start', 'container:started', 'updateOpState', 'setContainerInternalIp', 'exit']) {
          emitter.on(event, (payload) => events.push([event, payload]));
        }

        await runOperation(emitter);

        expect(mockContainerOrchestration.runFlowContainer).not.toHaveBeenCalled();
        expect(mockContainerOrchestration.stopAndDeleteContainer).not.toHaveBeenCalled();
        expect(mockContainerOrchestration.createNetwork).not.toHaveBeenCalled();
        expect(mockResources.pullImage).not.toHaveBeenCalled();
        expect(events).toEqual([
          ['start', { resumed: true }],
          ['container:started', { startedAt: Date.parse(STARTED) }],
          ['updateOpState', { providerId: 'left-running' }],
          ['setContainerInternalIp', '10.0.0.9'],
          ['exit', { exitCode: 0 }],
        ]);
      });

      it.each([
        { frpc: 'an unsigned frpc', env: ['FRP_PROXIES=[]'], args: {}, replaced: true },
        { frpc: 'a signed frpc', env: ['FRP_TOKEN=signature'], args: {}, replaced: false },
        { frpc: 'the frpc of a private port', env: ['FRP_PROXIES=[]'], args: { private: true }, replaced: false },
      ])('replaces only the frpc when it is unsigned: $frpc', async ({ env, args, replaced }) => {
        (provider as any).config.frp.token = 'signature';
        frpcContainer.inspect = vi.fn().mockResolvedValue({ Config: { Env: env } });
        left({ [OP_CONTAINER]: opContainer, [`frpc-${OP_CONTAINER}`]: frpcContainer });

        await runOperation(new EventEmitter(), { ...baseOp, args: { ...baseOp.args, ...args } });

        expect(mockContainerOrchestration.stopAndDeleteContainer.mock.calls).toEqual(
          replaced ? [[`frpc-${OP_CONTAINER}`]] : [],
        );
        expect(mockContainerOrchestration.runFlowContainer.mock.calls).toEqual(
          replaced
            ? [[TEST_FRPC_IMAGE, expect.objectContaining({ env: expect.objectContaining({ FRP_TOKEN: 'signature' }) })]]
            : [],
        );
      });

      it('takes the logs up after the last one recorded', async () => {
        left({ [OP_CONTAINER]: opContainer, [`frpc-${OP_CONTAINER}`]: frpcContainer });
        const lastRecorded = '2026-10-22T10:05:00.500Z';
        mockFlows.getOpState.mockReturnValue({
          logs: [
            { log: 'first', type: 'stdout', timestamp: STARTED },
            { log: 'last', type: 'stdout', timestamp: lastRecorded },
          ],
        });

        await runOperation();

        expect(mockFlows.getOpState).toHaveBeenCalledWith(TEST_FLOW_ID, 0);
        expect(opContainer.logs).toHaveBeenCalledWith(
          expect.objectContaining({
            since: Math.floor(Date.parse(lastRecorded) / 1000) + 1,
          }),
        );
      });

      it('recreates a running container of an older revision', async () => {
        opContainer.inspect.mockResolvedValue({ State: { Running: true }, Config: { Labels: {} } });
        left({ [OP_CONTAINER]: opContainer, [`frpc-${OP_CONTAINER}`]: frpcContainer });

        await runOperation();

        expect(mockContainerOrchestration.runFlowContainer).toHaveBeenCalledWith(
          TEST_OP_CONTAINER_IMAGE,
          expect.anything(),
        );
      });

      it('takes the exit of a container that exited meanwhile', async () => {
        opContainer.inspect.mockResolvedValue({
          State: { Status: 'exited', Running: false, StartedAt: STARTED, ExitCode: 3 },
        });
        left({ [OP_CONTAINER]: opContainer, [`frpc-${OP_CONTAINER}`]: frpcContainer });
        const emitter = new EventEmitter();
        const exit = vi.fn();
        emitter.on('exit', exit);

        await runOperation(emitter);

        expect(mockContainerOrchestration.runFlowContainer).not.toHaveBeenCalled();
        expect(exit).toHaveBeenCalledWith({ exitCode: 3 });
      });

      it('runs the operation again when its container was created but never started', async () => {
        opContainer.inspect.mockResolvedValue({
          State: { Status: 'created', Running: false, ExitCode: 0 },
        });
        left({ [OP_CONTAINER]: opContainer, [`frpc-${OP_CONTAINER}`]: frpcContainer });
        mockContainerOrchestration.doesContainerExist.mockImplementation(
          async (name: string) => name !== `bridge-${OP_CONTAINER}`,
        );
        const emitter = new EventEmitter();
        const start = vi.fn();
        emitter.on('start', start);

        await runOperation(emitter);

        expect(start).toHaveBeenCalledWith({ resumed: false });
        expect(mockContainerOrchestration.stopAndDeleteContainer.mock.calls.map(([name]: [string]) => name))
          .toEqual([OP_CONTAINER, `frpc-${OP_CONTAINER}`]);
        expect(mockContainerOrchestration.runFlowContainer).toHaveBeenCalledWith(
          TEST_OP_CONTAINER_IMAGE,
          expect.anything(),
        );
      });

      it('runs the operation again when the frpc beside its container is gone', async () => {
        left({ [OP_CONTAINER]: opContainer });
        mockContainerOrchestration.doesContainerExist.mockImplementation(
          async (name: string) => name === OP_CONTAINER,
        );

        await runOperation();

        expect(mockContainerOrchestration.stopAndDeleteContainer).toHaveBeenCalledWith(OP_CONTAINER);
        expect(mockContainerOrchestration.runFlowContainer).toHaveBeenCalledTimes(2);
      });

      it('follows a SEV-SNP operation on with its bridge, and runs it again without one', async () => {
        mockContainerOrchestration.teeRuntime = 'SEV-SNP';
        const teeOp = {
          ...baseOp,
          args: { ...baseOp.args, trusted_execution_env: 'SEV-SNP' },
        } as Operation<'container/run'>;
        const teeFlow = {
          ...baseFlow,
          jobDefinition: { ...baseFlow.jobDefinition, ops: [teeOp] },
        } as Flow;
        const bridge = {
          id: 'left-bridge',
          inspect: vi.fn().mockResolvedValue({
            NetworkSettings: { Networks: { NOSANA_GATEWAY: { IPAddress: '10.0.0.7' } } },
          }),
        };
        left({
          [OP_CONTAINER]: opContainer,
          [`frpc-${OP_CONTAINER}`]: frpcContainer,
          [`bridge-${OP_CONTAINER}`]: bridge,
        });
        const emitter = new EventEmitter();
        const ip = vi.fn();
        emitter.on('setContainerInternalIp', ip);

        await runOperation(emitter, teeOp, teeFlow);

        expect(mockContainerOrchestration.runFlowContainer).not.toHaveBeenCalled();
        expect(ip).toHaveBeenCalledWith('10.0.0.7');

        left({ [OP_CONTAINER]: opContainer, [`frpc-${OP_CONTAINER}`]: frpcContainer });
        await runOperation(new EventEmitter(), teeOp, teeFlow);

        expect(mockContainerOrchestration.runFlowContainer).toHaveBeenCalledWith('busybox', expect.anything());
      });
    });

    describe('cloud volumes', () => {
      it("forgets where the op's earlier containers had volumes before creating its new one", async () => {
        vi.mocked(isOpExposed).mockReturnValue(false);
        vi.mocked(getExposePorts).mockReturnValue([]);
        const cloudVolumes = {
          detachOp: vi.fn(async () => undefined),
          ensureMount: vi.fn(async () => '/host/jobs/flow-123/rclone/abc/mnt/data'),
          adoptMounts: vi.fn(async () => undefined),
        };
        const provider = new ContainerProvider(
          mockContainerOrchestration,
          mockFlows,
          mockResources,
          seedSshSidecar,
          {
            frp: {
              serverAddr: TEST_SERVER_ADDRESS,
              serverPort: TEST_SERVER_PORT,
              containerImage: TEST_FRPC_IMAGE,
            },
            workloadSeccomp,
            cloudVolumes,
          },
        );

        await provider.taskManagerContainerRunOperation(
          baseFlow,
          baseOp,
          new AbortController(),
          new EventEmitter(),
        );

        expect(cloudVolumes.detachOp).toHaveBeenCalledWith(baseOp.id);
      });

      it('forgets where the op had volumes once it stops, so an ended op holds none', async () => {
        const cloudVolumes = {
          detachOp: vi.fn(async () => undefined),
          ensureMount: vi.fn(async () => undefined),
          adoptMounts: vi.fn(async () => undefined),
        };
        const provider = new ContainerProvider(
          mockContainerOrchestration,
          mockFlows,
          mockResources,
          seedSshSidecar,
          {
            frp: {
              serverAddr: TEST_SERVER_ADDRESS,
              serverPort: TEST_SERVER_PORT,
              containerImage: TEST_FRPC_IMAGE,
            },
            workloadSeccomp,
            cloudVolumes,
          },
        );
        mockContainerOrchestration.getContainerByName.mockResolvedValue(undefined);
        mockContainerOrchestration.getContainersByName.mockResolvedValue([]);

        await provider.taskManagerContainerStopRunOperation(baseFlow, baseOp);

        expect(cloudVolumes.detachOp).toHaveBeenCalledExactlyOnceWith(baseOp.id);
      });
    });

    describe('taskManagerContainerStopRunOperation', () => {
      it('stops containers and network without deleting private Docker images', async () => {
        const privateOp = {
          ...baseOp,
          args: {
            ...baseOp.args,
            authentication: {
              docker: {
                server: 'registry.example',
                username: 'u',
                password: 'p',
              },
            },
          },
        } as Operation<'container/run'>;
        const privateFlow = {
          ...baseFlow,
          jobDefinition: { ...baseFlow.jobDefinition, ops: [privateOp] },
        } as Flow;
        mockContainerOrchestration.getContainerByName.mockResolvedValue({
          id: 'op-id',
        });
        mockContainerOrchestration.getContainersByName.mockResolvedValue([
          { id: 'frpc-id' },
        ]);
        mockContainerOrchestration.deleteImage = vi.fn().mockResolvedValue(undefined);

        await provider.taskManagerContainerStopRunOperation(
          privateFlow,
          privateOp,
        );

        expect(mockContainerOrchestration.stopAndDeleteContainer).toHaveBeenCalledWith('op-id');
        expect(mockContainerOrchestration.stopAndDeleteContainer).toHaveBeenCalledWith('frpc-id');
        expect(mockContainerOrchestration.deleteNetwork).toHaveBeenCalledWith(
          `${TEST_FLOW_ID}-0`,
        );
        expect(mockContainerOrchestration.deleteImage).not.toHaveBeenCalled();
      });
    });
  });
});

