import { describe, expect, it } from 'vitest';

import { OperationError } from '../OperationError.js';

describe('OperationError', () => {
  it('classifies an Error, keeping its message, stack and cause', () => {
    const cause = new Error('pull failed');
    const wrapped = OperationError.wrap(cause, 'image-pull-error');

    expect(wrapped).toBeInstanceOf(OperationError);
    const error = wrapped as OperationError;
    expect(error.eventType).toBe('image-pull-error');
    expect(error.message).toBe('pull failed');
    expect(error.stack).toBe(cause.stack);
    expect(error.cause).toBe(cause);
  });

  it('passes a non-Error through unchanged', () => {
    const thrown = { message: 'image not known' };
    expect(OperationError.wrap(thrown, 'container-runtime-error')).toBe(thrown);
  });

  it('lets an outer classification win over an inner one', () => {
    const inner = OperationError.wrap(new Error('x'), 'image-pull-error');
    const outer = OperationError.wrap(inner, 'container-runtime-error');
    expect((outer as OperationError).eventType).toBe('container-runtime-error');
  });
});
