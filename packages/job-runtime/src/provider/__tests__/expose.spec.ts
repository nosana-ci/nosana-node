import { getExposeIdHash, type ExposedPort, type Operation } from '@nosana/kit';
import { describe, expect, it } from 'vitest';

import { generateProxies, isTcpPort } from '../expose.js';

const serverAddr = 'node.k8s.dev.nos.ci';

const op = {
  id: 'agent',
  type: 'container/run',
  args: { image: 'nosana/agent' },
} as Operation<'container/run'>;

const tcp = (port: number): ExposedPort => ({ port, type: 'tcp' });

describe('expose', () => {
  it('tells a tcp port from the http ones', () => {
    expect(isTcpPort(tcp(2222))).toBe(true);
    expect(isTcpPort({ port: 8080, type: 'websocket' })).toBe(false);
    expect(isTcpPort({ port: 8080 })).toBe(false);
  });

  it('publishes a tcp port as a tcpmux proxy behind HTTP CONNECT', () => {
    const { proxies } = generateProxies(serverAddr, 'flow', op, 0, [tcp(2222)], 'flow-0', op.id);

    expect(proxies).toHaveLength(1);
    expect(proxies[0]).toMatchObject({
      type: 'tcpmux',
      multiplexer: 'httpconnect',
      localIp: 'flow-0',
      localPorts: '2222',
    });
  });

  it('leaves an http port untyped, so frpc keeps its http default', () => {
    const { proxies } = generateProxies(
      serverAddr,
      'flow',
      op,
      0,
      [{ port: 8080, type: 'api' }],
      'flow-0',
      op.id,
    );

    expect(proxies[0]).not.toHaveProperty('type');
    expect(proxies[0]).not.toHaveProperty('multiplexer');
  });

  it('keeps a tcp port out of the deployment endpoint, but not the http ports beside it', () => {
    const { proxies } = generateProxies(
      serverAddr,
      'flow',
      op,
      0,
      [tcp(2222), { port: 8080, type: 'api' }],
      'flow-0',
      op.id,
      'deployment-hash',
    );

    const [tcpProxy, httpProxy] = proxies as Record<string, unknown>[];
    expect(tcpProxy).not.toHaveProperty('deploymentDomain');
    expect(tcpProxy).not.toHaveProperty('deploymentLoadBalancerGroup');
    expect(httpProxy).toHaveProperty('deploymentDomain');
  });

  it.each([false, true])('sends what each hostname is a hash of (private: %s)', (isPrivate) => {
    const { proxies } = generateProxies(
      serverAddr,
      'flow',
      { ...op, args: { ...op.args, private: isPrivate } },
      0,
      [{ port: 8080 }],
      'flow-0',
      op.id,
      'deployment-hash',
    );
    const proxy = proxies[0] as Record<string, string>;
    const host = (exposeId: string, flow: string) => {
      const [id, port] = exposeId.split(':');
      return `${getExposeIdHash(flow, id, port)}.${serverAddr}`;
    };

    expect(proxy.customDomain).toBe(host(proxy.exposeId, 'flow'));
    expect(proxy.deploymentDomain).toBe(host(proxy.deploymentExposeId, 'deployment-hash'));
    expect(proxy.exposeId === '0:8080').toBe(!isPrivate);
  });

  describe('the health check frpc probes for the deployment endpoint', () => {
    const get = (path: string, extra: object = {}) => ({
      type: 'http',
      path,
      method: 'GET',
      expected_status: 200,
      continuous: false,
      ...extra,
    });

    /** The proxy as the frpc image reads it: serialised, unset keys dropped. */
    const deploymentProxy = (...health_checks: object[]) => {
      const { proxies } = generateProxies(
        serverAddr,
        'flow',
        op,
        0,
        [{ port: 8080, type: 'api', health_checks } as ExposedPort],
        'flow-0',
        op.id,
        'deployment-hash',
      );
      return JSON.parse(JSON.stringify(proxies[0]));
    };

    it('takes the continuous check, with its settings, over a startup-only one before it', () => {
      const proxy = deploymentProxy(
        get('/startup'),
        get('/readiness', {
          continuous: true,
          interval_seconds: 30,
          timeout_seconds: 10,
          failure_threshold: 4,
        }),
      );

      expect(proxy).toMatchObject({
        deploymentHealthCheckPath: '/readiness',
        deploymentHealthCheckIntervalSeconds: 30,
        deploymentHealthCheckTimeoutSeconds: 10,
        deploymentHealthCheckMaxFailed: 4,
      });
    });

    it('leaves settings a continuous check does not set to frpc', () => {
      const proxy = deploymentProxy(get('/health', { continuous: true }));

      expect(proxy.deploymentHealthCheckPath).toBe('/health');
      expect(proxy).not.toHaveProperty('deploymentHealthCheckIntervalSeconds');
      expect(proxy).not.toHaveProperty('deploymentHealthCheckTimeoutSeconds');
      expect(proxy).not.toHaveProperty('deploymentHealthCheckMaxFailed');
    });

    it('falls back to a startup-only check, on frpc defaults, when no continuous one fits', () => {
      const proxy = deploymentProxy(
        get('/startup'),
        get('/liveness', { continuous: true, method: 'POST' }),
      );

      expect(proxy.deploymentHealthCheckPath).toBe('/startup');
      expect(proxy).not.toHaveProperty('deploymentHealthCheckMaxFailed');
    });

    it('gives frpc no check it cannot probe', () => {
      const proxy = deploymentProxy(get('/created', { expected_status: 201 }));

      expect(proxy).toHaveProperty('deploymentDomain');
      expect(proxy).not.toHaveProperty('deploymentHealthCheckPath');
    });
  });
});
