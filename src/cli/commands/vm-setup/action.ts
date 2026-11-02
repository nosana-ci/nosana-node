import { prepareVmHost } from '../../../NodeManager/provider/vmHost/setup/index.js';
import { resolveGpuSelection } from '../../../NodeManager/provider/vmHost/index.js';

export interface VmSetupOptions {
  /** The user the node will run as; sudo's invoking user by default. */
  user?: string;
  /** The GPUs its VMs pass through (`--gpu`). */
  gpu?: string;
  /** The node's data directory (`--config`). */
  config: string;
}

/** Prepares this host, as root, for a `--vm` node its user runs without root. */
export async function vmSetup(options: VmSetupOptions): Promise<void> {
  const user = options.user ?? process.env.SUDO_USER;
  if (!user) {
    throw new Error(
      'vm-setup needs the user the node will run as: run it with sudo, or pass --user',
    );
  }
  const gpus = resolveGpuSelection(options.gpu);
  const done = await prepareVmHost({ user, gpus, configDir: options.config });
  for (const line of done) console.log(`✔ ${line}`);
  console.log(
    `\n${user} can now start the node with --vm, without sudo. Run vm-setup again after a reboot.`,
  );
}
