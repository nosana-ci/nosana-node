/** Seccomp profile in the JSON format Docker and podman read. */
export interface SeccompProfile {
  defaultAction: string;
  syscalls: SeccompRule[];
  [key: string]: unknown;
}

export interface SeccompRule {
  names: string[];
  action: string;
  args?: SeccompArg[] | null;
  [key: string]: unknown;
}

export interface SeccompArg {
  index: number;
  value: number;
  valueTwo?: number;
  op: string;
}
