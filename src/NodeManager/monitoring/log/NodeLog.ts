import chalk from 'chalk';
import { describeError, logEmitter, LogEntry, translateJobPhaseLog } from '@nosana/common';
import { SECONDS_PER_DAY } from '../../utils/utils.js';
import { LogMonitoringRegistry } from '../LogMonitoringRegistry.js';
import {
  VM_SETUP_LOG_CLASS,
  VM_SETUP_LOG_METHOD,
  VM_SETUP_NODE_LOG_METHOD,
} from './vmSetupLog.js';
import type { Job, Run } from '@nosana/kit';

export interface LogObserver {
  isNodeObserver(): boolean;
  update(log: NodeLogEntry, isNode?: boolean): void;
}

export const log = (() => {
  let instance: NodeLog | null = null;

  return () => {
    if (!instance) {
      instance = new NodeLog();
    }
    return instance;
  };
})();

export interface NodeLogEntryPending {
  isPending: boolean;
  expecting: string | undefined;
}

export interface NodeLogEntry {
  log: string;
  method: string;
  type: string; // success, error, info, process, stop, log, update, process-bar, add, kill
  pending?: NodeLogEntryPending;
  timestamp: number;
  job: string | undefined;
  payload?: any;
}

class NodeLog {
  private observers: LogObserver[] = [];
  private shared: { [key: string]: string | boolean | number } = {};
  private job: string | undefined;
  private expiry: number | undefined;
  /**
   * When the job's run started onchain (ms), which the running-job bar counts
   * from: a node that took a job over after a restart shows how long it has
   * really run.
   */
  private startedAt: number | undefined;

  constructor() {
    logEmitter.on('log', (data) => this.process(data));
  }

  public addObserver(observer: LogObserver) {
    this.observers.push(observer);
  }

  public removeObserver(observer: LogObserver) {
    this.observers = this.observers.filter((obs) => obs !== observer);
  }

  private notifyObservers(log: NodeLogEntry) {
    for (const observer of this.observers) {
      observer.update(log, observer.isNodeObserver());
    }
  }

  private addLog(log: NodeLogEntry) {
    this.notifyObservers(log);
  }

  private process(data: LogEntry) {
    // The job's phases (pulls, resource downloads, containers) read the same
    // here as in the job runtime sidecar, which also writes their lines into
    // the job's own log from what the node streams it.
    const translated = translateJobPhaseLog(data);
    if (translated) {
      for (const entry of translated.entries) {
        this.addLog({ ...entry, job: this.job });
      }
    }

    if (data.class === VM_SETUP_LOG_CLASS && data.method === VM_SETUP_LOG_METHOD) {
      this.handleVmSetup(data);
    }

    if (data.class === 'BenchmarkTaskManager' && data.method === 'progress') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: '',
        timestamp: Date.now(),
        type: 'update',
        payload: data.payload,
      });
    }

    if (data.class === 'BenchmarkTaskManager') {
      if (data.method === 'start') {
        if (data.type === 'call') {
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: '',
            timestamp: Date.now(),
            type: 'process',
            payload: {
              expiry: this.expiry
            }
          });
        }

        if (data.type === 'return') {
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: '',
            timestamp: Date.now(),
            type: 'success',
          });
        }
      }
    }

    if (
      data.class === 'PodmanContainerOrchestration' ||
      data.class === 'DockerContainerOrchestration'
    ) {
      const provider =
        data.class === 'PodmanContainerOrchestration' ? 'podman' : 'docker';

      if (data.method === 'getConnection' && data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: `Provider:\t${chalk.greenBright.bold(provider)}`, // Changed 'g' to 'G', 'b' to 'B'
          timestamp: Date.now(),
          type: 'info',
          pending: { isPending: false, expecting: '' },
        });
      }

      if (data.method === 'healthy') {
        this.handleHealthy(data, provider);
      }

      if (data.method === 'check') {
        this.handleContainerCheckHandler(data, provider);
      }
    }

    if (data.class === 'ApiHandler') {
      this.handleApiHandler(data);
    }

    if (data.class === 'MarketHandler') {
      this.handleMarketHandler(data);
    }

    if (data.class === 'BasicNode' && data.method === 'pending') {
      this.handlePending(data);
    }

    if (data.class === 'BasicNode' && data.method === 'stop') {
      this.handleStop(data);
    }

    if (data.class === 'BasicNode' && data.method === 'clean') {
      this.handleClean(data);
    }

    if (data.class === 'BasicNode' && data.method === 'exit') {
      this.handleExit(data);
    }

    // The stop after job, as the operator's keys and its send leave it, and
    // as each claimed job starts it: armed if a restart left it confirmed.
    const stopAfterJob =
      data.type !== 'return' ? undefined
      : data.class === 'BasicNode' && (data.method === 'stopAfterJobKey' || data.method === 'rejectExtensions') ? data.result
      : data.class === 'JobHandler' && data.method === 'claim' ? (data.result?.extensionRejected ? 'armed' : 'off')
      : undefined;
    if (stopAfterJob) {
      this.addLog({
        method: 'BasicNode.stopAfterJob',
        job: this.job,
        log: '',
        timestamp: Date.now(),
        type: 'update',
        payload: { state: stopAfterJob },
      });
    }

    if (
      data.class === 'BasicNode' &&
      (data.method === 'restartDelay' || data.method === 'delay')
    ) {
      this.handleRestart(data);
    }



    if (data.class === 'BasicNode' && data.method === 'recommend') {
      this.handleRecommend(data);
    }

    if (data.class === 'BasicNode' && data.method === 'register') {
      this.handleRegister(data);
    }

    // if (data.class === 'BasicNode' && data.method === 'queue') {
    //   this.handleQueue(data);
    // }

    if (data.class === 'JobHandler') {
      this.handleJobHandler(data);
    }

    if (data.class === 'FlowHandler') {
      this.handleFlowHandler(data);
    }

    if (data.class === 'Provider') {
      this.handleProvider(data);
    }

    if (data.class === 'HealthHandler') {
      this.handleHealthHandler(data);
    }

    if (data.class === 'StakeHandler') {
      this.handleStakeHandler(data);
    }

    if (data.class === 'ExpiryHandler') {
      this.handleExpiryHandler(data);
    }
  }

  /**
   * A job VM's setup is one spinner; its boot steps are not shown (see vmSetupLog). A failed
   * setup says why: otherwise only the job's result, on IPFS, does.
   */
  private handleVmSetup(data: LogEntry) {
    const outcome = {
      call: { type: 'process', log: chalk.cyan('Setting up VM') },
      return: { type: 'success', log: chalk.green('VM is ready') },
      error: {
        type: 'error',
        log: chalk.red(`Failed to set up the VM: ${describeError(data.error)}`),
      },
    }[data.type];
    this.addLog({
      method: VM_SETUP_NODE_LOG_METHOD,
      job: this.job,
      timestamp: Date.now(),
      ...outcome,
      ...(data.type === 'call' && {
        pending: { isPending: true, expecting: VM_SETUP_NODE_LOG_METHOD },
      }),
    });
  }

  private handleRecommend(data: LogEntry) {
    if (data.type === 'call') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.cyan('Grid is recommending market for node'),
        timestamp: Date.now(),
        type: 'info',
      });
    }
    if (data.type === 'return') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.green(
          `Grid recommended ${chalk.bold(
            data.result,
          )} market to node successfully`,
        ),
        timestamp: Date.now(),
        type: 'success',
      });
    }
    if (data.type === 'error') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.red('Error recommended market to node'),
        timestamp: Date.now(),
        type: 'error',
      });
    }
  }

  // private handleQueue(data: LogEntry) {
  //   if (data.type === 'call') {
  //     this.addLog({
  //       method: `${data.class}.${data.method}`,
  //       job: this.job,
  //       log: chalk.cyan(`Joining market ${data.arguments[0]}`),
  //       timestamp: Date.now(),
  //       // type: 'info',
  //       type: 'process',
  //       pending: {
  //         isPending: true,
  //         expecting: `${data.class}.${data.method}`,
  //       },
  //     });
  //   }
  // }

  private handleRegister(data: LogEntry) {
    if (data.type === 'call') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.cyan('Node is unregistered, Registering Node..'),
        timestamp: Date.now(),
        type: 'info',
      });
    }
    if (data.type === 'return') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.green('Node registered successfully'),
        timestamp: Date.now(),
        type: 'success',
      });
    }
    if (data.type === 'error') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.red('Node registeration failed'),
        timestamp: Date.now(),
        type: 'error',
      });
    }
  }

  private handleExpiryHandler(data: LogEntry) {
    if (data.method === 'init') {
      if (data.type === 'return') {
        this.shared.expiry = data.result;
      }
    }

    if (data.method === 'extendExpiryTime') {
      if (data.type === 'call') {
        this.expiry = data.arguments[0];
        this.addLog({
          method: `Job:ExpiryUpdated`,
          job: this.job,
          log: 'Job expiry time extended',
          timestamp: Date.now(),
          type: 'update',
          payload: {
            expiry: this.expiry
          }
        })

      }
    }

    if (data.method === 'waitUntilExpired') {
      if (data.type === 'call') {
        if (this.shared.exposed) {
          const date = new Date(parseInt(this.shared.expiry as string));
          const dateString = date.toLocaleString('en-GB', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
          });

          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: chalk.cyanBright(
              `Waiting for job ${chalk.bold(this.job)} to finish (${chalk.bold(
                dateString,
              )})`,
            ),
            timestamp: Date.now(),
            type: 'info',
          });
        } else {
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: chalk.cyanBright(
              `Waiting for job ${chalk.bold(this.job)} to finish`,
            ),
            timestamp: Date.now(),
            type: 'info',
          });
        }
      }

      // if (data.type === 'return' || data.type === 'error') {
      //   this.addLog({
      //     method: `${data.class}.${data.method}`,
      //     job: this.job,
      //     log: chalk.green(`Job run time finished`),
      //     timestamp: Date.now(),
      //     type: data.type == 'return' ? 'success' : 'error',
      //   });
      // }
    }
  }

  private handleContainerCheckHandler(data: LogEntry, provider: string) {
    if (data.type == 'return') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.green(
          `${chalk.bold(provider)} is running at ${chalk.bold(data.result)}`,
        ),
        timestamp: Date.now(),
        type: 'info',
      });
    }
  }

  private handleStakeHandler(data: LogEntry) {
    if (data.method === 'getStakeAccount') {
      if (data.type == 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green(
            `Stake found with ${chalk.bold(
              data.result.amount / 1e6,
            )} NOS staked with unstake duration of ${chalk.bold(
              data.result.duration / SECONDS_PER_DAY,
            )} days`,
          ),
          timestamp: Date.now(),
          type: 'info',
        });
      }
    }
  }

  private handleHealthHandler(data: LogEntry) {
    if (data.method === 'run') {
      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan('Running health check'),
          timestamp: Date.now(),
          type: 'process',
          pending: {
            isPending: true,
            expecting: `${data.class}.${data.method}`,
          },
        });
      }

      if (data.type === 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green('Health check completed'),
          timestamp: Date.now(),
          type: 'success',
        });
      }

      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(`Health check failed: ${data.error}`),
          timestamp: Date.now(),
          type: 'error',
        });
      }
    }
  }

  private handleProvider(data: LogEntry) {
    if (data.method === 'runOperation') {
      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan(
            `Running action ${chalk.bold(
              data.arguments[0],
            )}, for flow ${chalk.bold(
              data.arguments[1].id,
            )} operation ${chalk.bold(data.arguments[1].name)}`,
          ),
          timestamp: Date.now(),
          type: 'info',
        });
      }

      if (data.type === 'return') {
        if (data.result) {
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: chalk.green(
              `Action ${chalk.bold(data.arguments[0])}, for flow ${chalk.bold(
                data.arguments[1].id,
              )} operation ${chalk.bold(data.arguments[1].name)} was completed`,
            ),
            timestamp: Date.now(),
            type: 'info',
          });
        } else {
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: chalk.red(
              `Action ${chalk.bold(data.arguments[0])}, for flow ${chalk.bold(
                data.arguments[1].id,
              )} operation ${chalk.bold(data.arguments[1].name)} failed`,
            ),
            timestamp: Date.now(),
            type: 'info',
          });
        }
      }
    }
  }

  private handleHealthy(data: LogEntry, provider: string) {
    if (data.type === 'call') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.cyan(
          `Checking if provider is healthy (${chalk.bold(provider)})`,
        ),
        timestamp: Date.now(),
        type: 'process',
        pending: { isPending: true, expecting: `${data.class}.${data.method}` },
      });
    }

    if (data.type === 'return') {
      const log = {
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.cyan(
          `Checking if provider is healthy (${chalk.bold(provider)})`,
        ),
        timestamp: Date.now(),
        type: 'process',
      };

      if (!data.error) {
        log.log = chalk.green(`Provider is healthy (${chalk.bold(provider)})`);
        log.type = 'success';
      } else {
        log.log = chalk.red(
          `Provider is not healthy (${chalk.bold(provider)}): ${data.result.error
          }`,
        );
        log.type = 'error';
      }
      this.addLog(log);
    }
  }

  private handleApiHandler(data: LogEntry) {
    if (data.method === 'start' && data.type === 'call') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.cyan('Starting node api (https & ws)'),
        timestamp: Date.now(),
        type: 'process',
        pending: { isPending: true, expecting: `${data.class}.${data.method}` },
      });
    }

    if (data.method === 'start' && data.type === 'return') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.cyan(
          `Node api (https & ws) running at ${chalk.bold(data.result)}`,
        ),
        timestamp: Date.now(),
        type: 'success',
      });
    }

    if (data.method === 'start' && data.type === 'error') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.red('Could not start node api (https & ws)'),
        timestamp: Date.now(),
        type: 'error',
      });
    }
  }

  private handleMarketHandler(data: LogEntry) {
    if (
      data.method === 'processMarketQueuePosition' &&
      data.type === 'return'
    ) {
      if (data.arguments[1]) {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          timestamp: Date.now(),
          log: chalk.yellow(
            `${chalk.bgYellow.bold(' QUEUED ')} In market ${chalk.bold(
              data.arguments[0].address,
            )} at position ${data.result.position}/${data.result.count}`,
          ),
          type: 'process',
          pending: { isPending: true, expecting: `JobHandler.claim` },
        });
      } else {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          timestamp: Date.now(),
          log: chalk.yellow(
            `${chalk.bgYellow.bold(' QUEUED ')} In market ${chalk.bold(
              data.arguments[0].address,
            )} at position ${data.result.position}/${data.result.count}`,
          ),
          type: 'update',
        });
      }
    }

    if (data.method === 'join' && data.type === 'error') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.red.bold('Could not join market'),
        timestamp: Date.now(),
        type: 'error',
      });
    }

    if (data.method === 'check') {
      if (data.type === 'return') {
        this.shared.market = data.arguments[0];
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green(
            `Market ${chalk.greenBright.bold(
              data.arguments[0],
            )} checked successfully`,
          ),
          timestamp: Date.now(),
          type: 'info',
        });
      }

      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(
            `Could not retrieve market ${chalk.bold(data.arguments[0])}`,
          ),
          timestamp: Date.now(),
          type: 'error',
        });
      }
    }
  }

  private handleExit(data: LogEntry) {
    LogMonitoringRegistry.getInstance().setLoggable(true);

    this.job = undefined;
    this.shared = {};
    if (data.type === 'call') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.cyan('Shutting down node'),
        timestamp: Date.now(),
        type: 'kill-process',
      });
    }
  }

  private handleClean(data: LogEntry) {
    LogMonitoringRegistry.getInstance().setLoggable(true);

    this.job = undefined;

    if (data.type === 'call') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.cyan('Cleaning node'),
        timestamp: Date.now(),
        type: 'process',
        pending: { isPending: true, expecting: `${data.class}.${data.method}` },
      });
    }

    if (data.type === 'return') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.greenBright('Node cleaning successfully'),
        timestamp: Date.now(),
        type: 'success',
      });
    }

    if (data.type === 'error') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.redBright('Node cleaning failed'),
        timestamp: Date.now(),
        type: 'error',
      });
    }
  }

  private handleStop(data: LogEntry) {
    LogMonitoringRegistry.getInstance().setLoggable(true);

    // if (data.type === 'call') {
    //   this.addLog({
    //     method: `${data.class}.${data.method}`,
    //     job: this.job,
    //     log: chalk.cyan('Shutting down node'),
    //     timestamp: Date.now(),
    //     type: 'process',
    //     pending: { isPending: true, expecting: `${data.class}.${data.method}` },
    //   });
    // }

    if (data.type === 'return') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.greenBright('Node shutdown successfully'),
        timestamp: Date.now(),
        type: 'kill-success',
      });
    }

    if (data.type === 'error') {
      this.addLog({
        method: `${data.class}.${data.method}`,
        job: this.job,
        log: chalk.redBright('Node shutdown failed'),
        timestamp: Date.now(),
        type: 'kill-error',
      });
    }
    this.job = undefined;
  }

  private handleRestart(data: LogEntry) {
    LogMonitoringRegistry.getInstance().setLoggable(true);

    this.job = undefined;

    if (data.method === 'restartDelay') {
      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.yellow(
            `${chalk.bgYellow.bold(' RESTARTING ')} In ${chalk.bold(
              data.arguments[0],
            )} seconds`,
          ),
          timestamp: Date.now(),
          type: 'process',
          pending: {
            isPending: true,
            expecting: `${data.class}.${data.method}`,
          },
        });

        let count = data.arguments[0];
        const intervalId = setInterval(() => {
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: chalk.yellow(
              `${chalk.bgYellow.bold(' RESTARTING ')} In ${chalk.bold(
                count,
              )} seconds`,
            ),
            timestamp: Date.now(),
            type: 'update',
          });

          count--;

          if (count === 0) {
            clearInterval(intervalId);
          }
        }, 1000);
      }

      if (data.type == 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.yellow('Node has restarted successfully'),
          timestamp: Date.now(),
          type: 'success',
        });
      }
    }
  }

  private handlePending(data: LogEntry) {
    // No changes needed since no text was present
  }

  private handleJobHandler(data: LogEntry) {
    if (data.method === 'exposed') {
      if (data.type === 'return') {
        if (data.result) {
          this.shared.exposed = true;
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: chalk.green(`Job ${chalk.bold(this.job)} is now exposed`),
            timestamp: Date.now(),
            type: 'info',
          });
        } else {
          this.shared.exposed = false;
        }
      }
    }

    if (data.method === 'register') {
      if (data.type === 'call') {
        const timeout = (data.arguments[2] as Job).timeout;
        this.expiry = typeof timeout === 'number' ? timeout : Number(timeout);
        // The run account's time, in seconds.
        const time = Number((data.arguments[1] as Run | undefined)?.time);
        this.startedAt = Number.isFinite(time) && time > 0 ? time * 1000 : undefined;
      }
    }

    if (data.method === 'claim') {
      if (data.type === 'call') {
        this.job = data.arguments[0];
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          timestamp: Date.now(),
          type: 'stop',
          log: chalk.green(
            `Node has found job ${chalk.bold(data.arguments[0])}`,
          ),
        });

        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan(
            `Node is claiming job ${chalk.bold(data.arguments[0])}`,
          ),
          timestamp: Date.now(),
          type: 'process',
          pending: {
            isPending: true,
            expecting: `${data.class}.${data.method}`,
          },
        });
      }

      if (data.type === 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green(
            `Node has claimed job ${chalk.bold(data.arguments[0])}`,
          ),
          timestamp: Date.now(),
          type: 'success',
        });
        LogMonitoringRegistry.getInstance().setLoggable(false);
      }

      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(`Error claiming job ${chalk.bold(data.arguments[0])}`),
          timestamp: Date.now(),
          type: 'error',
        });
      }
    }

    if (data.method === 'expired') {
      if (data.type === 'return' && data.result) {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.yellow(`Job ${chalk.bold(this.job)} is already expired`),
          timestamp: Date.now(),
          type: 'info',
        });
      }
    }

    if (data.method === 'start') {
      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan(`Job ${chalk.bold(this.job)} is starting`),
          timestamp: Date.now(),
          type: 'info',
        });
      }
      if (data.type === 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green(`Job ${chalk.bold(this.job)} started successfully`),
          timestamp: Date.now(),
          type: 'success',
        });
      }
      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(`Error starting job ${chalk.bold(this.job)}`),
          timestamp: Date.now(),
          type: 'error',
        });
      }
    }

    if (data.method === 'finish') {
      LogMonitoringRegistry.getInstance().setLoggable(false);

      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan(`Job ${chalk.bold(this.job)} is finishing`),
          timestamp: Date.now(),
          type: 'info',
        });
      }

      if (data.type === 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green(`Job ${chalk.bold(this.job)} finished successfully`),
          timestamp: Date.now(),
          type: 'success',
        });
        this.job = undefined;
      }

      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(`Error finishing job ${chalk.bold(this.job)}`),
          timestamp: Date.now(),
          type: 'error',
        });
        this.job = undefined;
      }
    }

    if (data.method === 'runWithErrorHandling') {
      // The job's task manager runs in its runtime sidecar; this is where the
      // node waits on it, so it is what the console shows as the job running.
      if (data.type === 'call') {
        this.addLog({
          method: 'TaskManager.start',
          job: this.job,
          log: '',
          timestamp: Date.now(),
          type: 'process',
          payload: {
            expiry: this.expiry,
            startedAt: this.startedAt,
          },
        });
      }

      if (data.type === 'return') {
        this.addLog({
          method: 'TaskManager.start',
          job: this.job,
          log: '',
          timestamp: Date.now(),
          type: 'success',
        });
      }

      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(`Error occured running job ${chalk.bold(this.job)}`),
          timestamp: Date.now(),
          type: 'error',
        });
        this.job = undefined;
      }
    }
  }

  private handleFlowHandler(data: LogEntry) {
    if (data.method === 'init') {
      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan(
            `Flow ${chalk.bold(data.arguments[0])} is intializing`,
          ),
          timestamp: Date.now(),
          type: 'process',
          pending: {
            isPending: true,
            expecting: `${data.class}.${data.method}`,
          },
        });
      }

      if (data.type === 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green(
            `Flow ${chalk.bold(data.arguments[0])} is initialized`,
          ),
          timestamp: Date.now(),
          type: 'success',
        });
      }

      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(
            `Flow ${chalk.bold(data.arguments[0])} failed to initialized`,
          ),
          timestamp: Date.now(),
          type: 'error',
        });
      }
    }

    if (data.method === 'start') {
      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan(`Flow ${chalk.bold(data.arguments[0])} is starting`),
          timestamp: Date.now(),
          type: 'process',
          pending: {
            isPending: true,
            expecting: `${data.class}.${data.method}`,
          },
        });
      }

      if (data.type === 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green(`Flow ${chalk.bold(data.arguments[0])} started`),
          timestamp: Date.now(),
          type: 'success',
        });
      }

      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(
            `Flow ${chalk.bold(data.arguments[0])} failed to start`,
          ),
          timestamp: Date.now(),
          type: 'error',
        });
      }
    }

    if (data.method === 'resume') {
      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan(`Flow ${chalk.bold(data.arguments[0])} is resuming`),
          timestamp: Date.now(),
          type: 'process',
          pending: {
            isPending: true,
            expecting: `${data.class}.${data.method}`,
          },
        });
      }

      if (data.type === 'return') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.green(`Flow ${chalk.bold(data.arguments[0])} resumed`),
          timestamp: Date.now(),
          type: 'success',
        });
      }

      if (data.type === 'error') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.red(
            `Flow ${chalk.bold(data.arguments[0])} failed to resume`,
          ),
          timestamp: Date.now(),
          type: 'error',
        });
      }
    }

    if (data.method === 'run') {
      if (data.type === 'call') {
        this.addLog({
          method: `${data.class}.${data.method}`,
          job: this.job,
          log: chalk.cyan(`Flow ${chalk.bold(data.arguments[0])} is running`),
          timestamp: Date.now(),
          type: 'info',
        });
      }
    }

    if (data.method === 'operationExposed') {
      if (data.type === 'return') {
        if (data.arguments[1] == null || data.arguments[1]) {
          this.shared.exposed = true;
          const healtcheckstring = data.arguments[1]
            ? '✅  Healthcheck Passed'
            : '⚠️  No Healthcheck Provided';
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: chalk.green(
              `[ ${healtcheckstring} ] Job ${chalk.bold(this.job)} (Port ${data.arguments[0].port
              }) is now exposed (${chalk.bold(data.result)})`,
            ),
            timestamp: Date.now(),
            type: 'info',
          });
        } else {
          this.addLog({
            method: `${data.class}.${data.method}`,
            job: this.job,
            log: chalk.green(
              `Job ${chalk.bold(this.job)} (Port${data.arguments[0].port
              }) failed healthchecks (${chalk.bold(data.result)})`,
            ),
            timestamp: Date.now(),
            type: 'info',
          });
        }
      }
    }
  }
}
