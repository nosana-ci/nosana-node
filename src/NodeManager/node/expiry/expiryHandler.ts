import EventEmitter from 'events';
import type { Job, Run } from '@nosana/kit';

import { logEmitter } from '@nosana/common';

export class ExpiryHandler {
  public expiryEndTime: number = 0;
  public expiryTimer: NodeJS.Timeout | null = null;
  public warningTimer: NodeJS.Timeout | null = null;
  private onExpireCallback: (() => Promise<unknown>) | null = null;

  private resolving = false;

  public init<T>(
    run: Run,
    job: Job,
    accountEmitter: EventEmitter,
    onExpireCallback: () => Promise<T>,
  ): number {
    this.resolving = false;

    // the run's start and the job's timeout, in seconds
    this.expiryEndTime = (Number(run.time) + Number(job.timeout)) * 1000;

    accountEmitter.on('changed', ({ timeout }: Job) => {
      const newExpiryTime = (Number(run.time) + Number(timeout)) * 1000;

      if (newExpiryTime != this.expiryEndTime) {
        this.extendExpiryTime(newExpiryTime - this.expiryEndTime, Number(timeout));
      }
    });

    this.onExpireCallback = onExpireCallback;
    this.start();
    return this.expiryEndTime;
  }

  public start() {
    this.startOrResetTimer();
  }

  public stop() {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    if (this.warningTimer) clearTimeout(this.warningTimer);
    this.expiryTimer = null;
    this.warningTimer = null;
  }

  private startOrResetTimer() {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    if (this.warningTimer) clearTimeout(this.warningTimer);
    this.expiryTimer = null;
    this.warningTimer = null;

    const remainingTime = this.expiryEndTime - Date.now();
    const warningTime = remainingTime - 2 * 60 * 1000; // 2 minutes before expiry

    // Set up the warning timer
    if (warningTime > 0) {
      this.warningTimer = setTimeout(() => { }, warningTime);
    }

    // Set up the expiry timer
    this.expiryTimer = setTimeout(async () => {
      if (!this.resolving) {
        this.resolving = true;
        this.stop();
        await this.onExpireCallback?.(); // Trigger expiration callback
      }
    }, remainingTime);
  }

  public extendExpiryTime(additionalTimeMs: number, timeout: number) {
    // Manually emit log event since internal calls bypass the proxy
    logEmitter.emit('log', {
      class: 'ExpiryHandler',
      method: 'extendExpiryTime',
      arguments: [timeout],
      timestamp: new Date().toISOString(),
      type: 'call',
    });
    this.expiryEndTime += additionalTimeMs;
    this.startOrResetTimer();
  }

  public expired(run: Run, job: Job): boolean {
    const now = Date.now() / 1000;
    const expirationTime = Number(run.time) + Number(job.timeout);
    return expirationTime < now;
  }

  public async waitUntilExpired(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.stop();
      resolve();
    });
  }
}
