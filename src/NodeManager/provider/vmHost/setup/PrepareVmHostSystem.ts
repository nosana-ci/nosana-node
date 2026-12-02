import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

import {
  bindGpusToVfio,
  IOMMUFD_DEVICE,
  SEV_DEVICE,
  SYSFS_PCI_ROOT,
  VFIO_DEVICES_DIR,
  VSOCK_DEVICE,
} from '@nosana/vm-orchestrator';

import type { Chown } from './fileOwnership.js';
import { lookupGroupId, lookupUser, type HostUser } from './hostUser.js';
import { MEMLOCK_LIMITS_FILE } from './memlockLimits.js';
import { findSudoCaller } from './sudoCaller.js';

/** What preparing the host touches; tests inject a fake one. */
export interface PrepareVmHostSystem {
  isRoot: boolean;
  /** The user of that name; throws when there is none. */
  lookupUser: (name: string) => HostUser;
  /** The id of the group of that name; throws when there is none. */
  lookupGroupId: (name: string) => number;
  /** Runs a host command to completion; throws when it fails. */
  run: (command: string, args: string[]) => void;
  /** Moves the GPUs to vfio-pci and loads the modules QEMU's passthrough needs. */
  bindGpus: (gpus: string[]) => Promise<void>;
  chown: Chown;
  /** The pid of the shell that ran sudo; undefined when sudo did not run this. */
  findSudoCaller: () => number | undefined;
  /** The sysfs PCI root (`/sys/bus/pci`). */
  pciRoot: string;
  vsockDevice: string;
  iommufdDevice: string;
  /** The SEV device a confidential VM's launch opens; present only on an SEV host. */
  sevDevice: string;
  /** Where the kernel puts each vfio-pci device's node (`/dev/vfio/devices`). */
  vfioDevicesDir: string;
  /** The pam_limits file the user's memlock limit is written to. */
  limitsFile: string;
}

/** The real host. */
export function defaultPrepareVmHostSystem(): PrepareVmHostSystem {
  return {
    isRoot: process.geteuid?.() === 0,
    lookupUser,
    lookupGroupId,
    run: (command, args) => {
      execFileSync(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    },
    bindGpus: bindGpusToVfio,
    chown: fs.lchownSync,
    findSudoCaller: () => findSudoCaller(process.pid),
    pciRoot: SYSFS_PCI_ROOT,
    vsockDevice: VSOCK_DEVICE,
    iommufdDevice: IOMMUFD_DEVICE,
    sevDevice: SEV_DEVICE,
    vfioDevicesDir: VFIO_DEVICES_DIR,
    limitsFile: MEMLOCK_LIMITS_FILE,
  };
}
