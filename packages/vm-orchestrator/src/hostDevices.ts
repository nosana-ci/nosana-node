/** Where sysfs lists PCI devices and their drivers. */
export const SYSFS_PCI_ROOT = '/sys/bus/pci';

/** The KVM device QEMU runs the guest on. */
export const KVM_DEVICE = '/dev/kvm';

/** The vhost-vsock device behind the guest's vsock (see buildQemuArgs). */
export const VSOCK_DEVICE = '/dev/vhost-vsock';

/** The AMD SEV device QEMU opens to launch a confidential (SEV-SNP) VM. */
export const SEV_DEVICE = '/dev/sev';

/** The iommufd device QEMU's GPU passthrough opens (see buildQemuArgs). */
export const IOMMUFD_DEVICE = '/dev/iommu';

/** Where the kernel puts each vfio-pci device's node, which iommufd passthrough opens. */
export const VFIO_DEVICES_DIR = '/dev/vfio/devices';

/** The driver a passed-through device must be bound to. */
export const VFIO_DRIVER = 'vfio-pci';
