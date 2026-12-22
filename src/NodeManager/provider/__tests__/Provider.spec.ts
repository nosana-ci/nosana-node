import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Provider } from '../Provider.js';
import { Readable } from 'stream';

const TEST_SERVER_ADDRESS = 'test.frp.server.com';
const TEST_SERVER_PORT = 7000;
const TEST_FRPC_IMAGE = 'test-frpc-image:latest';

vi.mock('../../configs/configs.js', () => ({
  configs: () => ({
    frp: {
      serverAddr: TEST_SERVER_ADDRESS,
      serverPort: TEST_SERVER_PORT,
      containerImage: TEST_FRPC_IMAGE,
      nodeInternalHostName: 'nosana-node',
    },
    resourceManager: { containerImage: 'test-resource-manager:latest' },
  }),
}));

vi.mock('../../sdk/index.js', () => ({
  signFrpToken: async (subject: string) => `signed-${subject}`,
}));

vi.mock('@nosana/common', () => ({
  applyLoggingProxyToClass: vi.fn(),
}));

const TEST_CONTAINER_ID = 'container-id';
const TEST_API_PORT = '12345';

const TEST_ADDRESS = 'test-address';

describe('Provider', () => {
  let provider: Provider;
  let mockContainerOrchestration: any;
  let mockResourceManager: any;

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

    mockResourceManager = {
      images: {
        setImage: vi.fn(),
        requiresReauth: vi.fn().mockReturnValue(false),
      },
      getResourceVolumes: vi.fn().mockResolvedValue([]),
    };

    provider = new Provider(
      mockContainerOrchestration,
      mockResourceManager,
    );
  });

  describe('generateApiFrpcProxies', () => {
    it('publishes only the node API; SSH is served per operation', () => {
      expect(provider.generateApiFrpcProxies(TEST_ADDRESS, TEST_API_PORT))
        .toStrictEqual([
          {
            name: 'API-' + TEST_ADDRESS,
            localIp: 'nosana-node',
            localPorts: TEST_API_PORT,
            customDomain: TEST_ADDRESS + '.' + TEST_SERVER_ADDRESS,
          },
        ]);
    });
  });

  describe('setUpReverseProxyApi', () => {
    const testAddress = TEST_ADDRESS;

    it('should pull the frpcImage', async () => {
      await provider.setUpReverseProxyApi(testAddress, TEST_API_PORT);

      expect(mockContainerOrchestration.pullImage).toHaveBeenCalledWith(
        TEST_FRPC_IMAGE,
        undefined,
        expect.any(AbortController),
      );
    });

    it('should register frpcImage with resource manager', async () => {
      await provider.setUpReverseProxyApi(testAddress, TEST_API_PORT);

      expect(mockResourceManager.images.setImage).toHaveBeenCalledWith(
        TEST_FRPC_IMAGE,
      );
    });

    it('should run frpc container with frpcImage when container does not exist', async () => {
      mockContainerOrchestration.doesContainerExist.mockResolvedValue(false);

      await provider.setUpReverseProxyApi(testAddress, TEST_API_PORT);

      const runFlowContainerCalls =
        mockContainerOrchestration.runFlowContainer.mock.calls;
      const frpcContainerCall = runFlowContainerCalls.find(
        (call: any[]) => call[0] === TEST_FRPC_IMAGE,
      );

      expect(frpcContainerCall).toBeDefined();
      expect(frpcContainerCall[0]).toBe(TEST_FRPC_IMAGE);
    });

    it('passes the proof that this is the node', async () => {
      await provider.setUpReverseProxyApi(testAddress, TEST_API_PORT);

      const [, args] = mockContainerOrchestration.runFlowContainer.mock.calls[0];
      expect(args.env).toMatchObject({
        FRP_USER: TEST_ADDRESS,
        FRP_TOKEN: `signed-${TEST_ADDRESS}`,
      });
    });

    it('should run frpc container with frpcImage when container has exited', async () => {
      mockContainerOrchestration.doesContainerExist.mockResolvedValueOnce(true); // frpc check
      mockContainerOrchestration.isContainerExited.mockResolvedValue(true);

      await provider.setUpReverseProxyApi(testAddress, TEST_API_PORT);

      const runFlowContainerCalls =
        mockContainerOrchestration.runFlowContainer.mock.calls;
      const frpcContainerCall = runFlowContainerCalls.find(
        (call: any[]) => call[0] === TEST_FRPC_IMAGE,
      );

      expect(frpcContainerCall).toBeDefined();
      expect(frpcContainerCall[0]).toBe(TEST_FRPC_IMAGE);
    });

    it('runs the API proxy in managed mode', async () => {
      await provider.setUpReverseProxyApi(testAddress, TEST_API_PORT);

      const args = mockContainerOrchestration.runFlowContainer.mock.calls.find(
        (call: any[]) => call[0] === TEST_FRPC_IMAGE,
      )[1];

      expect(args.name).toBe('frpc-api-' + testAddress);
      expect(args.env.APP_MODE).toBe('managed');
    });

    it('requests a GPU only on a node that runs its jobs in containers', async () => {
      const containerNode = new Provider(
        mockContainerOrchestration,
        mockResourceManager,
        true,
      );
      const vmNode = new Provider(
        mockContainerOrchestration,
        mockResourceManager,
        false,
      );

      const gpuOf = async (p: Provider) => {
        mockContainerOrchestration.runFlowContainer.mockClear();
        await p.setUpReverseProxyApi(testAddress, TEST_API_PORT);
        return mockContainerOrchestration.runFlowContainer.mock.calls.find(
          (call: any[]) => call[0] === TEST_FRPC_IMAGE,
        )[1].gpu;
      };

      expect(await gpuOf(containerNode)).toBe(true);
      expect(await gpuOf(vmNode)).toBe(false);
    });
  });
});
