import type { ExposedPort, Operation } from '@nosana/kit';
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
});
