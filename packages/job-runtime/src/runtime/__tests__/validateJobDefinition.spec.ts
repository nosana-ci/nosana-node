import { describe, expect, it } from 'vitest';
import { TrustedExecutionEnv, validateJobDefinition } from '@nosana/kit';

/**
 * The kit's validator, which runJob checks every definition with before it
 * runs: it takes what the node runs (a TEE op among them, which the published
 * kit refused) and still refuses what the node cannot.
 */
const definition = (ops: unknown, extra: Record<string, unknown> = {}) => ({
  version: '0.1',
  type: 'container',
  ops,
  ...extra,
});

const run = (args: Record<string, unknown>, id = 'work') => ({
  type: 'container/run',
  id,
  args,
});

describe('validateJobDefinition', () => {
  it('accepts a container/run op that asks for a TEE', () => {
    for (const env of Object.values(TrustedExecutionEnv)) {
      expect(
        validateJobDefinition(
          definition([run({ image: 'ubuntu', trusted_execution_env: env })]),
        ).success,
      ).toBe(true);
    }
  });

  it('accepts the args the node reads: required_vram, output, vm/run', () => {
    expect(
      validateJobDefinition(
        definition([run({ image: 'ubuntu', required_vram: 8, output: 'stdout' })]),
      ).success,
    ).toBe(true);
    expect(
      validateJobDefinition(
        definition([{ type: 'vm/run', id: 'vm', args: { image: 'ubuntu' } }]),
      ).success,
    ).toBe(true);
  });

  it('refuses a TEE it does not know', () => {
    expect(
      validateJobDefinition(
        definition([run({ image: 'ubuntu', trusted_execution_env: 'NOPE' })]),
      ).success,
    ).toBe(false);
  });

  it('refuses an op that asks for both a GPU and a TEE', () => {
    expect(
      validateJobDefinition(
        definition([
          run({ image: 'ubuntu', gpu: true, trusted_execution_env: 'SEV-SNP' }),
        ]),
      ).success,
    ).toBe(false);
  });

  it('accepts stay_alive true, false, and empty ops with stay_alive', () => {
    expect(
      validateJobDefinition(definition([run({ image: 'ubuntu' })], { stay_alive: true }))
        .success,
    ).toBe(true);
    expect(
      validateJobDefinition(definition([run({ image: 'ubuntu' })], { stay_alive: false }))
        .success,
    ).toBe(true);
    expect(
      validateJobDefinition(definition([], { stay_alive: true })).success,
    ).toBe(true);
  });

  it('refuses non-boolean stay_alive values', () => {
    for (const value of ['true', 1, null, {}]) {
      expect(
        validateJobDefinition(
          definition([run({ image: 'ubuntu' })], { stay_alive: value }),
        ).success,
      ).toBe(false);
    }
  });

  it('refuses what the node cannot run', () => {
    const refused = [
      definition('not ops'),
      definition([run({})]),
      definition([{ type: 'foo/bar', id: 'work', args: { image: 'ubuntu' } }]),
      definition([run({ image: 'ubuntu' }), run({ image: 'ubuntu' })]),
      { type: 'container', ops: [run({ image: 'ubuntu' })] },
    ];
    for (const value of refused) {
      expect(validateJobDefinition(value as never).success).toBe(false);
    }
  });

  it('validates shared volumes with optional readonly flag', () => {
    expect(
      validateJobDefinition(
        definition([
          run(
            {
              image: 'ubuntu',
              volumes: [{ name: 'model-cache', dest: '/cache', readonly: false }],
            },
            'writer',
          ),
          run(
            {
              image: 'ubuntu',
              volumes: [{ name: 'model-cache', dest: '/models', readonly: true }],
            },
            'reader',
          ),
        ]),
      ).success,
    ).toBe(true);

    expect(
      validateJobDefinition(
        definition([
          run({
            image: 'ubuntu',
            volumes: [{ name: 'bad:name', dest: '/cache' }],
          }),
        ]),
      ).success,
    ).toBe(false);

    expect(
      validateJobDefinition(
        definition([
          run({
            image: 'ubuntu',
            volumes: [{ name: 'model-cache', dest: 'relative/path' }],
          }),
        ]),
      ).success,
    ).toBe(false);

    expect(
      validateJobDefinition(
        definition(
          [run({ image: 'ubuntu', volumes: [{ name: 'model-cache', dest: '/cache' }] })],
          { volumes: { 'model-cache': { type: 'local' } } },
        ),
      ).success,
    ).toBe(true);

    expect(
      validateJobDefinition(
        definition([run({ image: 'ubuntu' })], {
          volumes: { 'bad:name': { type: 'local' } },
        }),
      ).success,
    ).toBe(false);
  });
});
