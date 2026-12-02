import fs from 'node:fs';

import { missingVfioNodeMessage, readVfioDeviceNodes } from '@nosana/vm-orchestrator';

import { vmWorkRootPath } from '../workRoot.js';
import { chownTree, grantToGroup } from './fileOwnership.js';
import { expandHome, type HostUser } from './hostUser.js';
import { unlimitedMemlockLimits, unlimitedMemlockPrlimitArgs } from './memlockLimits.js';
import { defaultPrepareVmHostSystem, type PrepareVmHostSystem } from './PrepareVmHostSystem.js';

/** The group given QEMU's devices; a user in it may boot VMs. */
const KVM_GROUP = 'kvm';

export interface PrepareVmHostOptions {
  /** The user the node will run as. */
  user: string;
  /** The BDFs of the GPUs its VMs pass through. */
  gpus: string[];
  /** The node's data directory (`--config`); `~` is the user's home. */
  configDir: string;
}

/**
 * Prepares the host, as root, for a `--vm` or `--cvm` node run by `user`: puts the user in the
 * kvm group, moves the GPUs to vfio-pci, gives the kvm group QEMU's devices (vhost-vsock,
 * iommufd, the GPUs' VFIO nodes, and on an SEV host the SEV device), lifts the user's
 * locked-memory limit (VFIO pins the guest's RAM) and hands the user the VM work root an
 * earlier root run left. The binding and the devices'
 * modes last until reboot. Answers what it did, one line each.
 */
export async function prepareVmHost(
  { user, gpus, configDir }: PrepareVmHostOptions,
  system: PrepareVmHostSystem = defaultPrepareVmHostSystem(),
): Promise<string[]> {
  if (!system.isRoot) throw new Error('vm-setup needs root: run it with sudo');
  const account = system.lookupUser(user);
  if (account.uid === 0) {
    throw new Error(
      'vm-setup prepares the host for a node run as a normal user, not root: name the user ' +
        'with --user',
    );
  }
  // Looked up before anything changes: a host without it has no QEMU/KVM to prepare.
  const kvmGid = system.lookupGroupId(KVM_GROUP);

  const done = joinKvmGroup(account, system);
  // Every VM needs vhost-vsock; GPU VMs also need the GPUs, iommufd and their RAM locked.
  system.run('modprobe', ['vhost_vsock']);
  const devices = [system.vsockDevice];
  if (gpus.length > 0) {
    done.push(...(await bindGpus(gpus, system)), ...liftMemlockLimit(account, system));
    devices.push(system.iommufdDevice, ...vfioNodes(gpus, system));
  }
  // On an SEV host the user's node may launch confidential VMs (`--cvm`).
  if (fs.existsSync(system.sevDevice)) devices.push(system.sevDevice);
  done.push(...grantDevices(devices, kvmGid, system));
  done.push(...handOverWorkRoot(account, configDir, system));
  return done;
}

function joinKvmGroup(user: HostUser, system: PrepareVmHostSystem): string[] {
  if (user.groups.includes(KVM_GROUP)) return [];
  system.run('usermod', ['-aG', KVM_GROUP, user.name]);
  return [`Added ${user.name} to the ${KVM_GROUP} group (it applies at their next login)`];
}

/** Moves the GPUs to vfio-pci, which loads the modules QEMU's passthrough needs. */
async function bindGpus(gpus: string[], system: PrepareVmHostSystem): Promise<string[]> {
  await system.bindGpus(gpus);
  // The VFIO nodes appear once udev has handled the binds.
  system.run('udevadm', ['settle']);
  return [`Bound GPU ${gpus.join(', ')} to vfio-pci (until reboot)`];
}

/** Gives the kvm group the devices QEMU opens. */
function grantDevices(devices: string[], kvmGid: number, system: PrepareVmHostSystem): string[] {
  for (const device of devices) grantToGroup(device, kvmGid, system.chown);
  return [`Gave the ${KVM_GROUP} group ${devices.join(', ')} (until reboot)`];
}

function vfioNodes(gpus: string[], system: PrepareVmHostSystem): string[] {
  return gpus.flatMap((gpu) => {
    const nodes = readVfioDeviceNodes(system.pciRoot, system.vfioDevicesDir, gpu);
    if (nodes.length === 0) throw new Error(missingVfioNodeMessage(gpu));
    return nodes;
  });
}

/**
 * Lifts the user's locked-memory limit for their next login (pam_limits), and at once in the
 * shell that ran sudo, so it can start the node now.
 */
function liftMemlockLimit(user: HostUser, system: PrepareVmHostSystem): string[] {
  fs.writeFileSync(system.limitsFile, unlimitedMemlockLimits(user.name));
  const done = [
    `Lifted ${user.name}'s locked-memory limit in ${system.limitsFile} (it applies at their ` +
      'next login; a systemd unit needs LimitMEMLOCK=infinity)',
  ];
  const caller = system.findSudoCaller();
  if (caller !== undefined) {
    system.run('prlimit', unlimitedMemlockPrlimitArgs(caller));
    done.push(`Lifted the locked-memory limit of the shell that ran sudo (pid ${caller})`);
  }
  return done;
}

/** Gives the user the VM work root, which an earlier run as root left root's. */
function handOverWorkRoot(
  user: HostUser,
  configDir: string,
  system: PrepareVmHostSystem,
): string[] {
  const workRoot = vmWorkRootPath(expandHome(configDir, user));
  if (!fs.existsSync(workRoot)) return [];
  chownTree(workRoot, user.uid, user.gid, system.chown);
  return [`Gave ${user.name} the VM work root ${workRoot}`];
}
