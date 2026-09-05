import 'rpc-websockets/dist/lib/client.js';
import NodeManager from '../../../NodeManager/index.js';
import { requestExit } from '../../../exitCodes.js';
import { validateCLIVersion } from '../../../version/index.js';

/** Failures no restart resolves: the node reports them and stops. */
const TERMINAL_ERRORS = ['NodeBannedError', 'NodeNotQualifiedError'];

export async function startNode(
  market: string,
  options: {
    [key: string]: any;
  },
): Promise<void> {
  options.provider = process.argv.some(arg => arg === '--docker') ? 'docker' : 'podman';
  console.log('MARKET', market);

  const nodeManager = new NodeManager(options);

  while (true) {
    try {
      await nodeManager.init();
      await nodeManager.start(market);
    } catch (error: any) {
      // Failed because the node is stopping, and that shutdown owns the exit.
      if (nodeManager.isStopping()) return;

      if (error.name === 'WSLBlockedError') {
        await nodeManager.stop();
        process.exit(1);
      }

      const formattedError = `
      ========== ERROR ==========
      Timestamp: ${new Date().toISOString()}
      Error Name: ${error.name || 'Unknown Error'}
      Message: ${error.message || 'No message available'}${options.verbose
          ? `
      Trace: ${error.stack ?? error.trace}`
          : ''
        }
      ============================
      `;

      console.error(formattedError);
      console.error('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
      console.error('Get support in our Discord Server. Join:');
      console.error('https://nosana.com/discord');
      console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

      // Terminal, and exits without stopping the node: the market position and
      // run belong to the node holding this key.
      if (error.name == 'NodeAlreadyActiveError') {
        process.exit();
      }

      if (nodeManager.inJobLoop) {
        try {
          await nodeManager.clean();
        } catch (error) { }

        await nodeManager.delay(60);

        // Checked here too, as `start()` is out of reach when `init()` fails.
        await validateCLIVersion(true);

        continue;
      } else {
        await nodeManager.error();
        await nodeManager.stop();
        if (TERMINAL_ERRORS.includes(error.name)) process.exit(0);
        await requestExit({ type: 'restart', inJobLoop: nodeManager.inJobLoop });
      }
    }
  }
}
