import { Request } from 'express';
import type { Address } from '@nosana/kit';
import { NodeRepository } from '../../../repository/NodeRepository.js';
import ApiEventEmitter from '../ApiEventEmitter.js';
import { Provider } from '../../../provider/Provider.js';

export type WSBody = { jobAddress: string };

export type NodeAPIRequest<Params = {}, Body = {}> = Request<
  Params,
  {},
  Body
> & {
  address?: Address;
  eventEmitter?: ApiEventEmitter;
  repository?: NodeRepository;
  provider?: Provider;
  signature?: string;
};
