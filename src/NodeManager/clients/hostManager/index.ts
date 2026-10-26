import createClient from 'openapi-fetch';

import { paths } from './schema.js';
import { getKit, nodeAddress } from '../../sdk/index.js';
import { configs } from '../../configs/configs.js';
import { retryFetch } from '../retryFetch.js';
import { maintenanceMiddleware } from '../maintenanceMiddleware.js';

import type { AuthenticatedClient } from '../types.utils.js';

export type HostManagerClient = AuthenticatedClient<paths>;

let instance: HostManagerClient | undefined = undefined;

export const hostManagerClientSelector = (): HostManagerClient => {
  if (!instance) {
    const sdk = getKit();
    const address = nodeAddress();

    instance = createClient<paths>({
      baseUrl: configs().hostManagerBaseUrl,
      fetch: retryFetch,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    instance.use(maintenanceMiddleware);
    instance.use({
      async onRequest({ request }) {
        const authHeader = await sdk.authorization.generate(address);
        request.headers.set('Authorization', authHeader);
      }
    });
  }

  return instance;
};
