
import { type Resource } from '@nosana/sdk';

export type RequiredResource = Omit<Resource, 'target'>;

export type StdOptions = 'stdin' | 'stdout' | 'stderr' | 'nodeerr';

export type HealthcheckPayload = {
  id: string;
  flowId: string;
  port: number | string;
  service?: string;
};