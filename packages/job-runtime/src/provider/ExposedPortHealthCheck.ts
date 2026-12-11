import {
  ExposedPort,
  HealthCheck,
  HttpHealthCheck,
  WebSocketHealthCheck,
} from '@nosana/kit';
import Dockerode from 'dockerode';
import EventEmitter from 'events';

import {
  ContinuousHealthCheck,
  ContinuousProbe,
  ProbeTiming,
} from './ContinuousProbe.js';

export class ExposedPortHealthCheck {
  private exposedPortMap: Map<string, ExposedPort> = new Map();
  private frpcContainer: Dockerode.Container;
  private containerName: string;
  private startupIntervalMs: number;
  /** What a continuous check that leaves its own settings out probes with. */
  private continuousDefaults: ProbeTiming;
  private jobEmitter: EventEmitter;
  /** Startup probing per exposed port, until the port first passes. */
  private startupIntervals: Map<string, NodeJS.Timeout> = new Map();
  /** Continuous probing per exposed port, once it has passed startup. */
  private probes: Map<string, ContinuousProbe[]> = new Map();
  /**
   * Restarts the container in place. Set only when an exposed port declares a
   * `restart_on_failure` check; without it a failure is reported and no more.
   */
  private restartContainer?: () => Promise<boolean>;
  /** Health-triggered restarts so far, counted across every exposed port. */
  private restartCount = 0;
  private restartInFlight = false;
  private restartLimitLogged = false;
  private stopped = false;

  // Every curl is bounded: an unbounded one holds the startup check open and
  // nothing waiting on the service ever starts. The startup budget is generous
  // because a health check can be a real request against a model that is still
  // loading, and checks there never overlap. The default continuous budget
  // stays under the default interval.
  private readonly connectTimeoutSeconds = 2;
  private readonly startupMaxTimeSeconds = 60;
  private readonly continuousMaxTimeSeconds = 20;
  private readonly continuousFailureThreshold = 1;

  private flowId: string;

  constructor(
    flowId: string,
    frpcContainer: Dockerode.Container,
    jobEmitter: EventEmitter,
    containerName: string,
    restartContainer?: () => Promise<boolean>,
    startupIntervalMs = 5000,
    continuousIntervalMs = 30000,
  ) {
    this.flowId = flowId;
    this.frpcContainer = frpcContainer;
    this.jobEmitter = jobEmitter;
    this.containerName = containerName;
    this.restartContainer = restartContainer;
    this.startupIntervalMs = startupIntervalMs;
    this.continuousDefaults = {
      intervalMs: continuousIntervalMs,
      timeoutSeconds: this.continuousMaxTimeSeconds,
      failureThreshold: this.continuousFailureThreshold,
    };
  }

  addExposedPortsMap(exposedPortMap: Map<string, ExposedPort>) {
    this.exposedPortMap = exposedPortMap;
  }

  startServiceExposedUrlHealthCheck() {
    for (const [id, exposedPort] of this.exposedPortMap) {
      this.startStartupHealthCheck(id, exposedPort);
    }
  }

  private startStartupHealthCheck(id: string, exposedPort: ExposedPort) {
    let checkInFlight = false;

    const startupCheckInterval = setInterval(async () => {
      // Two checks in flight both report the service up.
      if (checkInFlight) return;
      checkInFlight = true;

      const healthy = await this.checkStartup(exposedPort).finally(() => {
        checkInFlight = false;
      });

      if (healthy === null) {
        this.stopStartupCheck(id);
        this.jobEmitter.emit('healthcheck:url:exposed', {
          id,
          flowId: this.flowId,
          port: exposedPort.port,
          service: exposedPort.type,
        });
        return;
      }

      if (healthy) {
        this.stopStartupCheck(id);

        this.jobEmitter.emit('healthcheck:startup:success', {
          id,
          flowId: this.flowId,
          port: exposedPort.port,
          service: exposedPort.type,
        });

        // **Start continuous health check only after startup success**
        this.startContinuousHealthCheck(id, exposedPort);
      }
    }, this.startupIntervalMs);

    this.startupIntervals.set(id, startupCheckInterval);
  }

  private stopStartupCheck(id: string) {
    clearInterval(this.startupIntervals.get(id));
    this.startupIntervals.delete(id);
  }

  /**
   * Every continuous check on the port probes on its own settings, whatever its
   * place in the list. The port is offline while any of them counts the service
   * as down.
   */
  private startContinuousHealthCheck(id: string, exposedPort: ExposedPort) {
    const checks = (exposedPort.health_checks ?? []).filter(
      (check): check is ContinuousHealthCheck => check.continuous,
    );

    const probes = checks.map((check) => {
      const probe: ContinuousProbe = new ContinuousProbe(
        check,
        this.continuousDefaults,
        (probed, timeoutSeconds) =>
          this.runCheck(exposedPort, probed, timeoutSeconds),
        (down) => this.reportProbeChange(id, exposedPort, probe, down),
      );
      return probe;
    });

    this.probes.set(id, probes);
    probes.forEach((probe) => probe.start());
  }

  private reportProbeChange(
    id: string,
    exposedPort: ExposedPort,
    probe: ContinuousProbe,
    down: boolean,
  ) {
    const probesDown = (this.probes.get(id) ?? []).filter(
      (portProbe) => portProbe.isDown,
    ).length;
    const payload = {
      id,
      flowId: this.flowId,
      port: exposedPort.port,
      service: exposedPort.type,
    };

    if (!down) {
      if (probesDown === 0) {
        this.jobEmitter.emit('healthcheck:continuous:recovered', payload);
      }
      return;
    }

    // Only the first check to go down takes the port offline.
    if (probesDown === 1) {
      this.jobEmitter.emit('healthcheck:continuous:failure', payload);
    }

    // A continuous check only ever runs once the service has passed startup,
    // so reaching here down is the liveness case: it worked, then stopped.
    if (probe.check.restart_on_failure) {
      void this.restartUnhealthyContainer(id, probe.check);
    }
  }

  /**
   * Restart the container behind a failed liveness probe.
   *
   * The restart is container-wide even though the probe belongs to one port, so
   * every port drops back to startup probing and reports itself online again as
   * it starts answering — the same path a first start takes.
   */
  private async restartUnhealthyContainer(
    id: string,
    failedCheck: ContinuousHealthCheck,
  ) {
    if (!this.restartContainer || this.restartInFlight || this.stopped) return;

    const maxRestarts = failedCheck.max_restarts;
    if (maxRestarts !== undefined && this.restartCount >= maxRestarts) {
      // The probe keeps running on its interval; say this once rather than
      // every time it goes down again.
      if (!this.restartLimitLogged) {
        this.restartLimitLogged = true;
        this.jobEmitter.emit(
          'log',
          `Health check for ${id} failed but its restart limit (${maxRestarts}) is reached, leaving the container alone`,
          'info',
        );
      }
      return;
    }

    this.restartInFlight = true;
    this.restartCount++;

    // Every port on this container is about to fail for the same reason, so
    // drop all the probes rather than let them race the restart.
    this.stopProbing();

    this.jobEmitter.emit(
      'log',
      `Health check for ${id} failed, restarting container (restart ${this.restartCount}${
        maxRestarts !== undefined ? `/${maxRestarts}` : ''
      })`,
      'info',
    );

    const restarted = await this.restartContainer().catch(() => false);
    this.restartInFlight = false;

    if (!restarted) {
      this.jobEmitter.emit(
        'log',
        'Restarting the container after a failed health check did not succeed',
        'error',
      );
      return;
    }

    // The op can be torn down while the restart is in flight; re-arming then
    // would leave probes running against a container that is going away.
    if (this.stopped) return;

    this.startServiceExposedUrlHealthCheck();
  }

  public stopAllHealthChecks() {
    this.stopped = true;
    this.stopProbing();
    this.exposedPortMap.clear();
  }

  private stopProbing() {
    this.startupIntervals.forEach((interval) => clearInterval(interval));
    this.startupIntervals.clear();
    this.probes.forEach((probes) => probes.forEach((probe) => probe.stop()));
    this.probes.clear();
  }

  /**
   * Runs every check on the port, continuous or not: the service is up once
   * all of them pass. `null` means no check ran at all, which is distinct from
   * a check that ran and failed — only the latter says anything about the
   * service.
   */
  private async checkStartup(
    exposedPort: ExposedPort,
  ): Promise<boolean | null> {
    const checks = exposedPort.health_checks ?? [];
    if (checks.length === 0) return null;

    for (const check of checks) {
      const passed = await this.runCheck(
        exposedPort,
        check,
        this.startupMaxTimeSeconds,
      );
      if (!passed) return false;
    }
    return true;
  }

  /** A port given as a range has no single address to probe, so it passes. */
  private runCheck(
    exposedPort: ExposedPort,
    check: HealthCheck,
    maxTimeSeconds: number,
  ): Promise<boolean> {
    if (typeof exposedPort.port !== 'number') return Promise.resolve(true);
    if (check.type === 'http') {
      return this.runHttpHealthCheck(exposedPort.port, check, maxTimeSeconds);
    }
    return this.runWebSocketHealthCheck(
      exposedPort.port,
      check,
      maxTimeSeconds,
    );
  }

  private async runHttpHealthCheck(
    port: number,
    healthCheck: HttpHealthCheck,
    maxTimeSeconds: number,
  ): Promise<boolean> {
    const url = `http://${this.containerName}:${port}${healthCheck.path}`;
    const cmd: string[] = [
      'curl',
      '-s',
      '--connect-timeout',
      String(this.connectTimeoutSeconds),
      '--max-time',
      String(maxTimeSeconds),
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      '-X',
      healthCheck.method,
      url,
    ];

    if (healthCheck.headers) {
      for (const [key, value] of Object.entries(healthCheck.headers)) {
        cmd.push('-H', `${key}: ${value}`);
      }
    }

    if (healthCheck.body && ['POST', 'PUT'].includes(healthCheck.method)) {
      const bodyString =
        typeof healthCheck.body === 'string'
          ? healthCheck.body
          : JSON.stringify(healthCheck.body);
      cmd.push('--data', bodyString);
    }

    try {
      const output = await this.execCommand(cmd);
      return (
        Buffer.from(output, 'utf-8')
          .toString()
          .replace(/[^\x20-\x7E]/g, '')
          .trim() == healthCheck.expected_status.toString()
      );
    } catch (error) {
      return false;
    }
  }

  private async runWebSocketHealthCheck(
    port: number,
    healthCheck: WebSocketHealthCheck,
    maxTimeSeconds: number,
  ): Promise<boolean> {
    const cmd = [
      'curl',
      '--include',
      '--no-buffer',
      '--connect-timeout',
      String(this.connectTimeoutSeconds),
      '--max-time',
      String(maxTimeSeconds),
      `ws://localhost:${port}`,
    ];

    try {
      const output = await this.execCommand(cmd);
      return output.includes(healthCheck.expected_response);
    } catch (error) {
      return false;
    }
  }

  private async execCommand(cmd: string[]): Promise<string> {
    try {
      const exec = await this.frpcContainer.exec({
        Cmd: cmd,
        AttachStdout: true,
        AttachStderr: true,
      });

      const stream = await exec.start({ hijack: true, stdin: true });

      return new Promise((resolve, reject) => {
        let output = '';

        stream.on('data', (chunk) => {
          output += chunk.toString();
        });

        stream.on('end', () => {
          resolve(output);
        });

        stream.on('error', (err) => {
          reject(err);
        });
      });
    } catch (error) {
      throw new Error(`Exec failed: ${error}`);
    }
  }
}
