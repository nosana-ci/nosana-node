import fs from 'fs';
import os from 'os';
import chalk from 'chalk';
import {
  createNosanaClient,
  createWalletFromBase58,
  createWalletFromBytes,
  generateWalletToFile,
  loadWalletFromFile,
  type Address,
  type NosanaClient,
  type Wallet,
} from '@nosana/kit';

import { colors } from '../utils/utils.js';
import { OptionValues } from 'commander';
import { OUTPUT_EVENTS } from '../../output-formatter/outputEvents.js';
import { outputFormatSelector } from '../../output-formatter/outputFormatSelector.js';
import { HostManager } from '../node/market/hostManager.js';

/** One SOL, in lamports: what a devnet airdrop asks for. */
const LAMPORTS_PER_SOL = 1_000_000_000;

let kit: NosanaClient;

export async function setSDK(
  network: 'mainnet' | 'devnet',
  rpc: string | undefined,
  keyfile: string,
  options: OptionValues,
): Promise<NosanaClient> {
  const formatter = outputFormatSelector(options.format);

  const createNewKeyfile = (filePath: string): Promise<Wallet> => {
    formatter.output(OUTPUT_EVENTS.CREATE_KEYFILE, { keyfile: keyfile });
    return generateWalletToFile(filePath);
  };

  // `SOLANA_WALLET` wins over the keyfile: a base58 secret key, or a keyfile's
  // JSON byte array.
  let wallet: Wallet | undefined;
  const secret = process.env.SOLANA_WALLET?.trim();
  if (secret) {
    wallet = secret.startsWith('[')
      ? await createWalletFromBytes(JSON.parse(secret) as number[])
      : await createWalletFromBase58(secret);
  } else if (keyfile) {
    if (keyfile[0] === '~') {
      keyfile = keyfile.replace('~', os.homedir());
    }
    if (!fs.existsSync(keyfile)) {
      wallet = await createNewKeyfile(keyfile);
    } else if (fs.readFileSync(keyfile, 'utf8') === '') {
      formatter.output(OUTPUT_EVENTS.EMPTY_KEYFILE, { keyfile: keyfile });
      fs.rmSync(keyfile);
      wallet = await createNewKeyfile(keyfile);
    } else {
      formatter.output(OUTPUT_EVENTS.READ_KEYFILE, { keyfile: keyfile });
      wallet = await loadWalletFromFile(keyfile);
    }
  }

  let rpcEndpoint = rpc;
  if (!rpc && network === 'mainnet' && wallet) {
    try {
      const rpcFromHostManager = await HostManager.getRpcUrl();
      if (typeof rpcFromHostManager === 'string') {
        rpcEndpoint = rpcFromHostManager;
      } else {
        console.log(
          chalk.yellow(
            'Using default solana RPC. Some commands might not work, please provide your own with the --rpc option',
          ),
        );
      }
    } catch (e) {
      console.log(
        chalk.yellow(
          'Using default solana RPC. Some commands might not work, please provide your own with the --rpc option',
        ),
      );
    }
  }

  // Priority fees are the kit's dynamic default; a market is passed per call.
  // The node's console is its own: the kit only reports errors there (its
  // default on devnet is every debug line).
  kit = createNosanaClient(network, {
    logLevel: 'error',
    ...(rpcEndpoint ? { solana: { rpcEndpoint } } : {}),
    ...(options.api ? { api: { apiKey: options.api } } : {}),
    ...(wallet ? { wallet } : {}),
  });

  if (network) {
    formatter.output(OUTPUT_EVENTS.OUTPUT_NETWORK, { network });
  }
  if (keyfile && kit.wallet) {
    const address = kit.wallet.address;
    const solBalance = await kit.solana.getBalanceInfo(address);
    const nosBalance = await kit.nos.getBalanceInfo(address);

    formatter.output(OUTPUT_EVENTS.OUTPUT_WALLET, { publicKey: address });
    formatter.output(OUTPUT_EVENTS.OUTPUT_BALANCES, {
      nos: nosBalance.tokenAccount ? nosBalance.uiAmount.toString() : '0',
      sol: solBalance.uiAmount,
    });

    if (options.airdrop && network.includes('devnet') && solBalance.uiAmount < 0.01) {
      console.log('\nNot enough SOL, requesting airdrop');
      try {
        await kit.solana.airdrop({ recipient: address, amount: LAMPORTS_PER_SOL });
        console.log(`Received airdrop of ${colors.CYAN}1 SOL!${colors.RESET}`);
      } catch (error) {
        formatter.throw(OUTPUT_EVENTS.OUTPUT_AIRDROP_REQUEST_FAILED_ERROR, {
          error: error as Error,
        });
      }
    }
  }
  return kit;
}

/** The node's client (see setSDK). */
export function getKit(): NosanaClient {
  return kit;
}

/** Proves to the frp server that this node is, or runs, `subject` (a node or job address). */
export async function signFrpToken(subject: string): Promise<string> {
  const message = `frp-${subject}`;
  const signed = await getKit().authorization.generate(message, { skipCache: true });
  return signed.slice(message.length + 1);
}

/** This node's address: its wallet's. */
export function nodeAddress(): Address {
  const address = kit?.wallet?.address;
  if (!address) throw new Error('The node has no wallet');
  return address;
}
