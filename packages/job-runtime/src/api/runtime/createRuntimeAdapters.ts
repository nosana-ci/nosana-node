import { createRuntimeFiles } from '../files/runtimeFiles.js';
import type { ContainerFilesPort } from '../files/types.js';
import type { JobTerminalPort } from '../types.js';
import type { ContainerRuntime } from './findJobContainer.js';
import { createRuntimeTerminal } from './terminal.js';

/** Container-runtime-backed Job API adapters (`files`, `terminal`). */
export function createRuntimeAdapters(orchestration: ContainerRuntime): {
  files: ContainerFilesPort;
  terminal: JobTerminalPort;
} {
  return {
    files: createRuntimeFiles(orchestration),
    terminal: createRuntimeTerminal(orchestration),
  };
}
