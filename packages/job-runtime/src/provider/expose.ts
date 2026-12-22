import { randomBytes } from 'crypto';
import {
  ExposedPort,
  HttpHealthCheck,
  Operation,
  ServiceType,
} from '@nosana/kit';
import { generateExposeId } from '@nosana/common';

import type { ContinuousHealthCheck } from './ContinuousProbe.js';

/**
 * A port exposed as raw TCP (`type: 'tcp'` in the job definition). It is
 * published as a tcpmux proxy behind the FRP server's HTTP CONNECT port, the
 * way the SSH sidecar publishes sshgw, instead of as an HTTP vhost.
 */
export const isTcpPort = (exposedPort: ExposedPort): boolean =>
  exposedPort.type === ServiceType.TCP;

export function generateProxyConfig(
  serverAddr: string,
  generatedId: string,
  operationId: string | null,
  name: string,
  exposedPort: ExposedPort,
  op: Operation<'container/run'>,
  generatedDeploymentId: string | undefined,
  /** What the hostnames are hashes of, for the frp server to check. */
  exposeId: string,
  deploymentExposeId: string,
): Object {
  return {
    exposeId,
    name: `${generatedId}-${operationId}`,
    localIp: name,
    localPorts: exposedPort.port.toString(),
    opId: op.id,
    customDomain: generatedId + '.' + serverAddr,
    ...(isTcpPort(exposedPort) && {
      type: 'tcpmux',
      multiplexer: 'httpconnect',
    }),
    ...(generatedDeploymentId && {
      deploymentExposeId,
      deploymentDomain: generatedDeploymentId + '.' + serverAddr,
      deploymentLoadBalancerGroup: `${generatedDeploymentId}-${exposedPort.port}`,
      ...gatewayHealthCheck(exposedPort),
    }),
  };
}

/** The health check fields of a proxy config, as the frpc image reads them. */
type GatewayHealthCheck = {
  deploymentHealthCheckPath: string;
  deploymentHealthCheckIntervalSeconds?: number;
  deploymentHealthCheckTimeoutSeconds?: number;
  deploymentHealthCheckMaxFailed?: number;
};

/**
 * The check frpc probes to decide whether the deployment's load balancer sends
 * this replica traffic; a replica it leaves out for long is stopped and
 * replaced. frpc can only probe a GET for a 2xx answer, so it takes a GET check
 * expecting 200: the first continuous one, with its settings, since that is
 * the check the job asked to keep watching. Without one it falls back to the
 * first startup-only such check, on frpc's own settings, so the replica still
 * joins the group only once it answers.
 */
function gatewayHealthCheck(
  exposedPort: ExposedPort,
): GatewayHealthCheck | undefined {
  const candidates = (exposedPort.health_checks ?? []).filter(
    (check): check is HttpHealthCheck =>
      check.type === 'http' &&
      check.method === 'GET' &&
      check.expected_status === 200,
  );

  const continuous = candidates.find(
    (check): check is HttpHealthCheck & ContinuousHealthCheck =>
      check.continuous,
  );
  if (continuous) {
    return {
      deploymentHealthCheckPath: continuous.path,
      deploymentHealthCheckIntervalSeconds: continuous.interval_seconds,
      deploymentHealthCheckTimeoutSeconds: continuous.timeout_seconds,
      deploymentHealthCheckMaxFailed: continuous.failure_threshold,
    };
  }

  const startupOnly = candidates.at(0);
  return startupOnly && { deploymentHealthCheckPath: startupOnly.path };
}

export const generateProxies = (
  serverAddr: string,
  flowId: string,
  op: Operation<'container/run'>,
  opIndex: number,
  ports: ExposedPort[],
  name: string,
  operationId: string | null,
  deploymentId?: string | undefined,
) => {
  const proxies = [];

  const idMap: Map<string, ExposedPort> = new Map();

  for (let exposedPort of ports) {
    // TODO: use ids generated in the taskmanager to make secerts
    // A private port's hostname can't be guessed: it hashes a random value.
    const opKey = op.args.private ? randomBytes(32).toString('hex') : opIndex;
    const generatedId = generateExposeId(flowId, opKey, exposedPort.port);

    // When an op exposes more than one port, include the port in the id so each
    // port gets a distinct deployment endpoint instead of colliding on a shared one.
    // A TCP port never joins the deployment's endpoint: that is an HTTP
    // load-balancer group, and a TCP session has to land on this replica.
    const deploymentPort = ports.length > 1 ? exposedPort.port : 0;
    const generatedDeploymentId = deploymentId && !isTcpPort(exposedPort)
      ? generateExposeId(deploymentId, op.id, deploymentPort)
      : undefined;

    proxies.push(
      generateProxyConfig(
        serverAddr,
        generatedId,
        operationId,
        name,
        exposedPort,
        op,
        generatedDeploymentId,
        `${opKey}:${exposedPort.port}`,
        `${op.id}:${deploymentPort}`,
      ),
    );

    idMap.set(generatedId, exposedPort);
  }

  return { proxies, idMap };
};

export const generateUrlSecretObject = (
  serverAddr: string,
  idMap: Map<string, ExposedPort>,
  operationId: string,
): Record<
  string,
  {
    opID: string;
    port: number | string;
    url: string;
    status: 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
  }
> =>
  Object.fromEntries(
    Array.from(idMap, ([id, exposedPort]) => {
      const hasHealthChecks = Array.isArray(exposedPort.health_checks)
        ? exposedPort.health_checks.length > 0
        : false;
      const initialStatus: 'OFFLINE' | 'UNKNOWN' = hasHealthChecks
        ? 'OFFLINE'
        : 'UNKNOWN';

      return [
        id,
        {
          opID: operationId,
          port: exposedPort.port,
          url: `https://${id + '.' + serverAddr}`,
          status: initialStatus,
        },
      ];
    }),
  );
