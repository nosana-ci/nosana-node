import fs from 'fs';
import os from 'os';
import path from 'path';
import { generateKeyPairSync } from 'crypto';
import chalk from 'chalk';
import {
  createNosanaClient,
  createWalletFromBase58,
  createWalletFromBytes,
  type Address,
  type NosanaClient,
  type Wallet,
} from '@nosana/kit';

import { colors } from '../utils/utils.js';
import { OptionValues } from 'commander';
import { OUTPUT_EVENTS } from '../../output-formatter/outputEvents.js';
import { outputFormatSelector } from '../../output-formatter/outputFormatSelector.js';
import { HostManager } from '../node/market/hostManager.js';

const LAMPORTS_PER_SOL = 1_000_000_000;

let kit: NosanaClient;

/**
 * A wallet from its secret, as the node has always taken it: a keyfile's
 * JSON byte array, or a base58 secret key (`SOLANA_WALLET`).
 */
async function walletFromSecret(secret: string): Promise<Wallet> {
  const trimmed = secret.trim();
  return trimmed.startsWith('[')
    ? createWalletFromBytes(Uint8Array.from(JSON.parse(trimmed) as number[]))
    : createWalletFromBase58(trimmed);
}

/**
 * A new keypair's 64-byte secret key, seed then public key: the layout the
 * Solana CLI and the node's keyfiles have always used.
 */
function generateSecretKey(): Uint8Array {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return Uint8Array.from([...seed, ...key]);
}

export async function setSDK(
  network: 'mainnet' | 'devnet',
  rpc: string | undefined,
  keyfile: string,
  options: OptionValues,
): Promise<NosanaClient> {
  const formatter = outputFormatSelector(options.format);

  const createNewKeyfile = (filePath: string): string => {
    formatter.output(OUTPUT_EVENTS.CREATE_KEYFILE, { keyfile: keyfile });
    const secret = JSON.stringify(Array.from(generateSecretKey()));
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, secret);
    return secret;
  };

  // `SOLANA_WALLET` wins over the keyfile.
  let secret = process.env.SOLANA_WALLET;
  if (keyfile && !secret) {
    if (keyfile[0] === '~') {
      keyfile = keyfile.replace('~', os.homedir());
    }
    if (fs.existsSync(keyfile)) {
      formatter.output(OUTPUT_EVENTS.READ_KEYFILE, { keyfile: keyfile });
      secret = fs.readFileSync(keyfile, 'utf8');
      if (secret === '') {
        formatter.output(OUTPUT_EVENTS.EMPTY_KEYFILE, { keyfile: keyfile });
        secret = createNewKeyfile(keyfile);
      }
    } else {
      secret = createNewKeyfile(keyfile);
    }
  }

  let rpcEndpoint = rpc;
  if (!rpc && network === 'mainnet' && secret) {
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
    ...(secret ? { wallet: await walletFromSecret(secret) } : {}),
  });

  if (network) {
    formatter.output(OUTPUT_EVENTS.OUTPUT_NETWORK, { network });
  }
  if (keyfile && kit.wallet) {
    const address = kit.wallet.address;
    const solBalance = Number(await kit.solana.getBalance(address));
    const nosBalance = await kit.nos.getBalanceInfo(address);

    formatter.output(OUTPUT_EVENTS.OUTPUT_WALLET, { publicKey: address });
    formatter.output(OUTPUT_EVENTS.OUTPUT_BALANCES, {
      nos: nosBalance.tokenAccount ? nosBalance.uiAmount.toString() : '0',
      sol: solBalance / LAMPORTS_PER_SOL,
    });

    if (
      options.airdrop &&
      network.includes('devnet') &&
      solBalance < 0.01 * LAMPORTS_PER_SOL
    ) {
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

/** This node's address: its wallet's. */
export function nodeAddress(): Address {
  const address = kit?.wallet?.address;
  if (!address) throw new Error('The node has no wallet');
  return address;
}
