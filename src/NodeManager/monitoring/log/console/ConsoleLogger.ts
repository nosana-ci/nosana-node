import chalk from 'chalk';
import ora, { Ora } from 'ora';
import { MultiBar, Presets, SingleBar } from 'cli-progress';

import { log, LogObserver, NodeLogEntry } from '../NodeLog.js';
import { VM_SETUP_NODE_LOG_METHOD } from '../vmSetupLog.js';
import { convertFromBytes } from '../../../utils/convertFromBytes.js';
import { formatTime } from '@nosana/common';
import type { StopAfterJob } from '../../../node/Node.js';

const STOP_AFTER_JOB_PLATES: Record<StopAfterJob, string> = {
  off: chalk.dim('[s] reject extensions & shut down'),
  confirming: chalk.yellow.bold("Reject extensions & shut down after this job? Can't be undone [y/N]"),
  rejecting: chalk.yellow('Rejecting extensions...'),
  armed: chalk.red.bold('Extensions rejected · shutting down after this job'),
  failed: `${chalk.red('Rejecting extensions failed')} ${chalk.dim('[s] retry')}`,
};

export const consoleLogging = (() => {
  let instance: ConsoleLogger | null = null;

  return () => {
    if (!instance) {
      instance = new ConsoleLogger();
      instance.addObserver();
    }
    return instance;
  };
})();

export class ConsoleLogger implements LogObserver {
  private pending: boolean = false;
  private expecting: string | undefined;
  private progressBar: SingleBar | undefined;
  private layerIds: Map<string, SingleBar> | undefined;
  private multiProgressBar: MultiBar | undefined;
  private kill: boolean = false;
  private benchmarking: boolean = false;
  private taskManagerActive: boolean = false;
  private taskManagerLabel: string = '  RUNNING JOB  ';
  private taskManagerStartMethod: string = 'TaskManager.start';
  private benchmarkProgress: { completed: number; total: number } = { completed: 0, total: 0 };
  private stopAfterJob: StopAfterJob = 'off';
  /** A job VM is being set up inside the task window: its bar says so until the ops run. */
  private settingUpVm = false;
  private renderTaskManagerBar: (() => string) | undefined;

  private expiry: number | undefined;
  private taskManagerRunInterval: NodeJS.Timeout | undefined;

  spinner!: Ora;

  constructor(public isNode: boolean = true) { }

  addObserver() {
    log().addObserver(this);
  }

  public isNodeObserver() {
    return this.isNode;
  }

  private isBenchmarkWindow(): boolean {
    return this.taskManagerStartMethod === 'BenchmarkTaskManager.start';
  }

  /**
   * A job VM set up inside the task window: its bar says so while the VM boots and, in a
   * benchmark, until the first op reports (its progress clears it); not once the setup fails.
   */
  private showVmSetupInWindow(type: string): void {
    this.settingUpVm = type === 'process' || (type === 'success' && this.isBenchmarkWindow());
    if (this.renderTaskManagerBar) this.spinner.text = this.renderTaskManagerBar();
  }

  public update(log: NodeLogEntry, isNode: boolean = true) {
    const renderBase = `${chalk.bgGreenBright.black.bold(this.taskManagerLabel)} ${chalk.reset('')}`;

    // Handled first so a change is never swallowed by the job's quiet window.
    // The running-job line carries the command plate, so a change re-renders it.
    if (log.method === 'BasicNode.stopAfterJob') {
      this.stopAfterJob = log.payload?.state;
      if (this.taskManagerActive && this.renderTaskManagerBar) {
        this.spinner.text = this.renderTaskManagerBar();
      }
      return;
    }

    if (!this.kill && log.type == 'kill-process') {
      if (this.pending) {
        this.spinner.stop();
      }
      if (this.progressBar) {
        this.progressBar.stop();
      }
      if (this.multiProgressBar) {
        this.multiProgressBar.stop();
      }

      this.kill = true;
      this.pending = true;
      this.expecting = log.pending?.expecting;

      if (isNode && this.taskManagerActive) {
        this.spinner.succeed(
          renderBase + ' Exited',
        );
      }

      this.spinner = ora({ text: log.log, discardStdin: false }).start();
    }

    if (this.kill) {
      if (log.type == 'kill-success') {
        this.spinner.succeed(log.log);
        this.kill = false;
        this.pending = false;
      } else if (log.type == 'kill-error') {
        this.spinner.fail(log.log);
        this.kill = false;
        this.pending = false;
      } else {
        return;
      }
      return;
    }

    if (isNode) {
      if (log.method === 'Job:ExpiryUpdated') {
        this.expiry = log.payload?.expiry;
      }
      // --- TaskManager quiet window ---
      if (
        (log.method === 'TaskManager.start' ||
          log.method === 'BenchmarkTaskManager.start') &&
        log.type === 'process'
      ) {
        // Stop anything currently animating
        if (this.pending) this.spinner.stop();
        if (this.progressBar) this.progressBar.stop();
        if (this.multiProgressBar) this.multiProgressBar.stop();

        this.taskManagerStartMethod = log.method;
        this.taskManagerLabel =
          log.method === 'BenchmarkTaskManager.start'
            ? '  COLLECTING METRICS  '
            : '  RUNNING JOB  ';
        const activeRenderBase = `${chalk.bgGreenBright.black.bold(this.taskManagerLabel)} ${chalk.reset('')}`;

        this.taskManagerActive = true;
        this.settingUpVm = false;
        this.pending = true;
        this.expiry = log.payload?.expiry;
        // From the run's start onchain when known, so a job taken over after
        // a restart shows its whole duration.
        const startTime: number = log.payload?.startedAt ?? Date.now();

        const isBenchmark = log.method === 'BenchmarkTaskManager.start';
        if (isBenchmark) this.benchmarkProgress = { completed: 0, total: 0 };
        // Command plate: what pressing the key does next, which also reads as the mode.
        const modePlate = () => STOP_AFTER_JOB_PLATES[this.stopAfterJob];
        const setupPlate = `${chalk.bgYellow.black.bold('  Setting up VM  ')} ${chalk.reset('')}`;
        const renderBar = (duration = 0) => this.settingUpVm
          ? `${activeRenderBase} ${setupPlate}`
          : isBenchmark
          ? `${activeRenderBase} ${chalk.bgYellow.black.bold(`  Ops: ${this.benchmarkProgress.completed}/${this.benchmarkProgress.total}  `)} ${chalk.reset('')}`
          : `${activeRenderBase} ${chalk.bgYellow.black.bold(`  ⏱ Duration: ${formatTime(duration)}  `)} ${chalk.reset('')} ${chalk.bgBlue.black.bold(`  ⚡ Max Duration: ${formatTime(this.expiry ?? 0)}  `)} ${modePlate()}`;
        this.renderTaskManagerBar = () => renderBar((Date.now() - startTime) / 1000);

        this.spinner = ora({ text: this.renderTaskManagerBar(), discardStdin: false }).start();

        this.taskManagerRunInterval = setInterval(() => {
          if (this.taskManagerActive) {
            this.spinner.text = this.renderTaskManagerBar!();
          } else {
            clearInterval(this.taskManagerRunInterval!);
          }
        }, 5000);

        // Block everything else until we see TaskManager.stop
        return;
      }

      // While TaskManager is active, swallow all logs except the stop signal
      if (this.taskManagerActive) {
        if (log.method === this.taskManagerStartMethod) {
          const endingSuffix = this.isBenchmarkWindow()
            ? ' Completed'
            : ` Ending ${log.job}...`;
          this.spinner.succeed(renderBase + endingSuffix);
          this.taskManagerActive = false;
          this.pending = false;
          return;
        }

        if (log.method === VM_SETUP_NODE_LOG_METHOD) {
          this.showVmSetupInWindow(log.type);
          return;
        }

        if (
          log.method === 'BenchmarkTaskManager.progress' &&
          this.isBenchmarkWindow()
        ) {
          this.settingUpVm = false;
          const { completed, total } = log.payload ?? {};
          if (typeof completed === 'number' && typeof total === 'number') {
            this.benchmarkProgress = { completed, total };
            this.spinner.text = `${renderBase} ${chalk.bgYellow.black.bold(`  Ops: ${completed}/${total}  `)} ${chalk.reset('')}`;
          }
          return;
        }

        // Still inside TaskManager window: block other logs
        return;
      }
    }

    if (
      !this.benchmarking &&
      log.method == 'BasicNode.specs' &&
      log.type == 'process'
    ) {
      this.benchmarking = true;
      this.pending = true;

      this.spinner = ora({
        text: chalk.green(`${chalk.bgGreen.bold(' Checking Specs ')}`),
        discardStdin: false,
      }).start();
      return;
    }

    if (this.benchmarking) {
      // this.spinner.text =
      //   chalk.cyan(`${this.spinner.text}\n`) + chalk.cyan(` \t➡️  ${log.log}`);
    }

    if (this.benchmarking && log.method == 'BasicNode.specs') {
      this.benchmarking = false;
      this.pending = false;
      if (log.type == 'success') {
        this.spinner.succeed(log.log);
      } else if (log.type == 'error') {
        this.spinner.fail(log.log);
      }
      return;
    } else if (this.benchmarking) {
      return;
    }

    // if (log.job && isNode) {
    //   if (this.pending) {
    //     this.spinner.stop();
    //   }

    //   this.spinner = ora(
    //     chalk.green(
    //       `${chalk.bgGreen.bold(' RUNNING ')} job ${chalk.bold(log.job)}`,
    //     ),
    //   ).start();
    //   return;
    // }

    if (log.type == 'log') {
      if (!isNode) {
        process.stdout.write(log.log);
      }
      return;
    }

    if (log.type == 'process-bar-start') {
      if (this.pending) {
        this.spinner.stop();
      }
      if (this.progressBar) {
        this.progressBar.stop();
      }

      this.progressBar = new SingleBar(
        {
          ...log.payload?.optProgressBar,
          clearOnComplete: true,
        },
        log.payload.progressBarPreset,
      );
      this.progressBar.start(
        log.payload?.total,
        log.payload?.startValue,
        log.payload?.payload,
      );

      return;
    }

    if (log.type == 'process-bar-update') {
      this.progressBar?.update(log.payload?.current, log.payload?.payload);
      return;
    }

    if (log.type == 'process-bar-stop') {
      this.progressBar?.stop();
      this.progressBar = undefined;
      return;
    }

    if (log.type == 'multi-process-bar-start') {
      if (this.pending) {
        this.spinner.stop();
      }
      if (this.multiProgressBar) {
        this.multiProgressBar.stop();
      }

      if (!this.layerIds) {
        this.layerIds = new Map<string, SingleBar>();
      }

      this.multiProgressBar = new MultiBar(
        {
          fps: 200,
          clearOnComplete: true,
          hideCursor: true,
          ...log.payload?.optProgressBar,
        },
        Presets.shades_grey,
      );

      return;
    }

    if (log.type == 'multi-process-bar-update') {
      const { id, status, progressDetail } = log.payload?.event;

      if (status === 'Pulling fs layer') return;

      let progressBar = this.layerIds?.get(id);

      if (status === 'Downloading') {
        const { current, total } = progressDetail;

        const { format, value: totalValue } = convertFromBytes(total);
        const { value } = convertFromBytes(current, format);
        if (!progressBar) {
          progressBar = this.multiProgressBar?.create(totalValue, value, {
            status,
            layerId: id,
            format,
          });
          this.layerIds?.set(id, progressBar as SingleBar);
        }
        progressBar?.update(value, { status });
        return;
      }

      if (status === 'Download complete' || status === 'Already exists') {
        let progressBar = this.layerIds?.get(id);
        if (!progressBar) {
          progressBar = this.multiProgressBar?.create(100, 100, {
            status,
            layerId: id,
            format: 'kb',
          });
        }
        progressBar?.update(progressBar?.getTotal(), { status });
      }

      if (progressBar) {
        progressBar.update(progressBar.getTotal(), { status });
      }
      return;
    }

    if (log.type == 'multi-process-bar-stop') {
      this.multiProgressBar?.stop();
      this.multiProgressBar = undefined;
      this.layerIds = undefined;
      return;
    }

    if (this.pending) {
      if (log.type == 'update') {
        this.spinner.text = log.log;
        return;
      }

      if (log.type == 'add') {
        console.log(log.log);
        return;
      }

      if (
        log.type == 'error' ||
        log.method == this.expecting ||
        log.type == 'stop'
      ) {
        if (log.type == 'error' && log.method !== this.expecting) {
          this.spinner.stop();
          this.pending = false;
        }

        if (log.type == 'stop') {
          this.spinner.stop();
          if (log.log == '') {
            return;
          } else {
            console.log(log.log);
          }
          this.pending = false;
        } else {
          if (log.type == 'success') {
            if (this.spinner.text.includes('\n')) {
              // Split the text by the first newline and keep the part after it
              const [, rest] = this.spinner.text.split(/\n(.+)/); // Match the first occurrence and keep the rest
              // Update the spinner text by replacing the part before the first newline
              this.spinner.succeed(`${log.log}\n${rest}`);
            } else {
              this.spinner.succeed(log.log);
            }
          } else if (log.type == 'error' || log.type == 'kill-error') {
            if (this.spinner.text.includes('\n')) {
              const [, rest] = this.spinner.text.split(/\n(.+)/);
              this.spinner.fail(`${log.log}\n${rest}`);
            } else {
              this.spinner.fail(log.log);
            }
          }
          this.pending = false;
        }
      }
    } else {
      if (log.pending?.isPending) {
        this.pending = true;
        this.expecting = log.pending?.expecting;
        this.spinner = ora({ text: log.log, discardStdin: false }).start();
      } else {
        console.log(log.log);
      }
    }

    if (log.method == 'BasicNode.restartDelay' && log.type == 'success') {
      this.expecting = undefined;
      this.kill = false;
      this.benchmarking = false;
      this.taskManagerActive = false;
      this.spinner.stop();
    }
  }
}
