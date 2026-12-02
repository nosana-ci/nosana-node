import fs from 'fs';

import { canOpen, cannotOpenMessage, type VmHostAccess } from './VmHostAccess.js';

/** What stops the user from opening the devices every VM needs: KVM and vhost-vsock. */
export function deviceProblems(host: VmHostAccess): string[] {
  const problems: string[] = [];
  // A missing /dev/kvm is refused before this, with how to enable KVM.
  if (fs.existsSync(host.kvmDevice) && !canOpen(host, host.kvmDevice)) {
    problems.push(`cannot open ${host.kvmDevice}: add this user to the kvm group`);
  }
  if (!fs.existsSync(host.vsockDevice)) {
    problems.push(`${host.vsockDevice} is missing: load the vhost_vsock kernel module`);
  } else if (!canOpen(host, host.vsockDevice)) {
    problems.push(cannotOpenMessage(host.vsockDevice));
  }
  return problems;
}

/** What stops the user from opening the SEV device a confidential VM's launch needs. */
export function sevDeviceProblems(host: VmHostAccess): string[] {
  if (!fs.existsSync(host.sevDevice)) {
    return [`${host.sevDevice} is missing: load kvm_amd with SEV-SNP enabled`];
  }
  return canOpen(host, host.sevDevice) ? [] : [cannotOpenMessage(host.sevDevice)];
}
