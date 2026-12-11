import type {
  EndpointSecret,
  FlowSecrets,
  JobExposeSecrets,
} from '@nosana/kit';
import type { FlowRepository } from '../ports/index.js';

/**
 * Sets the status of the endpoint an operation publishes on `port`, in the
 * job's exposed-endpoint secrets. Returns whether any endpoint was found to
 * update, so the caller knows to announce the change.
 */
export function setEndpointStatus(
  repository: FlowRepository,
  job: string,
  opId: string,
  port: number | string,
  status: EndpointSecret['status'],
): boolean {
  const secrets = repository.getFlow(job)?.state?.secrets as
    FlowSecrets | undefined;
  const jobSecrets = exposeSecretsOf(secrets, job);

  let updated = false;
  const newJobSecrets: JobExposeSecrets = {};

  for (const [exposeId, value] of Object.entries(jobSecrets)) {
    const endpoint = value as EndpointSecret;
    const isTarget =
      endpoint &&
      typeof endpoint === 'object' &&
      endpoint.opID === opId &&
      String(endpoint.port) === String(port);

    newJobSecrets[exposeId] = isTarget ? { ...endpoint, status } : endpoint;
    updated ||= Boolean(isTarget);
  }

  if (updated) {
    repository.updateflowStateSecret(job, { [job]: newJobSecrets });
  }
  return updated;
}

/** A job's secrets hold its endpoints only once it exposes any. */
function exposeSecretsOf(
  secrets: FlowSecrets | undefined,
  job: string,
): JobExposeSecrets {
  const jobSecrets = secrets?.[job];
  if (!jobSecrets || typeof jobSecrets !== 'object') return {};
  return jobSecrets;
}
