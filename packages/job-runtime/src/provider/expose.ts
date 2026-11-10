import {
  ExposedPort,
  HttpHealthCheck,
  Operation,
  ServiceType,
} from '@nosana/kit';
import { generateExposeId } from '@nosana/common';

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
  proxyHTTPHealthCheckPath: undefined | string,
): Object {
  return {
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
      deploymentDomain: generatedDeploymentId + '.' + serverAddr,
      deploymentLoadBalancerGroup: `${generatedDeploymentId}-${exposedPort.port}`,
      ...(exposedPort.health_checks && {
        deploymentHealthCheckPath: proxyHTTPHealthCheckPath,
      }),
    }),
  };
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
    const generatedId = generateExposeId(
      flowId,
      opIndex,
      exposedPort.port,
      op.args.private,
    );

    // When an op exposes more than one port, include the port in the id so each
    // port gets a distinct deployment endpoint instead of colliding on a shared one.
    // A TCP port never joins the deployment's endpoint: that is an HTTP
    // load-balancer group, and a TCP session has to land on this replica.
    const generatedDeploymentId = deploymentId && !isTcpPort(exposedPort)
      ? generateExposeId(
          deploymentId,
          op.id,
          ports.length > 1 ? exposedPort.port : 0,
          false,
        )
      : undefined;

    let proxyHTTPHealthCheckPath: string | undefined = undefined;

    if (exposedPort.health_checks && exposedPort.health_checks.length > 0) {
      const http_checks = exposedPort.health_checks.filter(
        (healthCheck) =>
          healthCheck.type === 'http' &&
          healthCheck.method === 'GET' &&
          healthCheck.expected_status === 200,
      );
      if (http_checks.length > 0) {
        proxyHTTPHealthCheckPath = (http_checks[0] as HttpHealthCheck).path;
      }
    }

    proxies.push(
      generateProxyConfig(
        serverAddr,
        generatedId,
        operationId,
        name,
        exposedPort,
        op,
        generatedDeploymentId,
        proxyHTTPHealthCheckPath,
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
