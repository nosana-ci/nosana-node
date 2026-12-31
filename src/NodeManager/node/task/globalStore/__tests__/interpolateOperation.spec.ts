import { describe, expect, it } from 'vitest';

import { interpolateOperation } from '../interpolateOperation.js';

type ContainerRunOp = {
  type: 'container/run';
  id: string;
  args: {
    image: string;
    cmd?: unknown;
    env?: Record<string, unknown>;
  };
};

/**
 * interpolateOperation is a TaskManager method that only reads `globalStore`
 * and `globalOpStore` off `this`, so a minimal stand-in is enough here.
 */
function interpolate(
  op: ContainerRunOp,
  overrides: {
    globalStore?: Record<string, unknown>;
    globalOpStore?: Record<string, unknown>;
  } = {},
): ContainerRunOp {
  const context = {
    globalStore: {
      job: 'test-job',
      host: 'http://localhost',
      project: 'test-project',
      frps_address: 'frps.test',
      version: '0.0.0',
      ...overrides.globalStore,
    },
    globalOpStore: overrides.globalOpStore ?? {},
  };

  return (
    interpolateOperation as unknown as (
      this: unknown,
      op: ContainerRunOp,
    ) => ContainerRunOp
  ).call(context, op);
}

function envOp(env: Record<string, unknown>): ContainerRunOp {
  return {
    type: 'container/run',
    id: 'env-test',
    args: { image: 'docker.io/library/alpine:3.20', env },
  };
}

describe('interpolateOperation', () => {
  describe('values without placeholders are passed through untouched', () => {
    it('keeps a JSON object string in env intact', () => {
      const result = interpolate(envOp({ CONFIG: '{"lr":0.1}' }));

      expect(result.args.env).toEqual({ CONFIG: '{"lr":0.1}' });
    });

    it('keeps a JSON array string in env intact', () => {
      const result = interpolate(envOp({ CONFIG: '["a","b c"]' }));

      expect(result.args.env).toEqual({ CONFIG: '["a","b c"]' });
    });

    it('keeps an empty JSON array string in env intact', () => {
      const result = interpolate(envOp({ CONFIG: '[]' }));

      expect(result.args.env).toEqual({ CONFIG: '[]' });
    });

    it('keeps an empty JSON object string in env intact', () => {
      const result = interpolate(envOp({ CONFIG: '{}' }));

      expect(result.args.env).toEqual({ CONFIG: '{}' });
    });

    it('keeps a surrounding-whitespace JSON string in env intact', () => {
      const result = interpolate(envOp({ CONFIG: '  {"x":1}  ' }));

      expect(result.args.env).toEqual({ CONFIG: '  {"x":1}  ' });
    });

    it('keeps a plain string in env intact', () => {
      const result = interpolate(envOp({ CONFIG: 'hello' }));

      expect(result.args.env).toEqual({ CONFIG: 'hello' });
    });

    it('keeps a malformed JSON string in env intact', () => {
      const result = interpolate(envOp({ CONFIG: '{not json' }));

      expect(result.args.env).toEqual({ CONFIG: '{not json' });
    });

    it('keeps a JSON string element inside cmd intact', () => {
      const result = interpolate({
        type: 'container/run',
        id: 'cmd-test',
        args: {
          image: 'docker.io/library/alpine:3.20',
          cmd: ['sh', '-c', 'echo "$CONFIG"', '{"a":1}'],
        },
      });

      expect(result.args.cmd).toEqual([
        'sh',
        '-c',
        'echo "$CONFIG"',
        '{"a":1}',
      ]);
    });
  });

  describe('interpolation behaviour is unchanged', () => {
    it('still flattens a resolved array into a space-separated string', () => {
      const result = interpolate(
        envOp({ CONFIG: 'prefix %%ops.other.results.items%%' }),
        {
          globalOpStore: {
            other: { results: { items: ['a', 'b c'] } },
          },
        },
      );

      expect(result.args.env).toEqual({ CONFIG: 'prefix a b c' });
    });

    it('still resolves an exact placeholder to its raw value', () => {
      const result = interpolate(envOp({ CONFIG: '%%global.job%%' }));

      expect(result.args.env).toEqual({ CONFIG: 'test-job' });
    });

    it('still substitutes a placeholder inside a larger string', () => {
      const result = interpolate(envOp({ CONFIG: 'job-%%global.job%%-end' }));

      expect(result.args.env).toEqual({ CONFIG: 'job-test-job-end' });
    });

    it('still expands a resolved array into separate cmd tokens', () => {
      const result = interpolate(
        {
          type: 'container/run',
          id: 'cmd-interp',
          args: {
            image: 'docker.io/library/alpine:3.20',
            cmd: ['%%ops.other.results.items%%'],
          },
        },
        {
          globalOpStore: {
            other: { results: { items: ['a', 'b c'] } },
          },
        },
      );

      expect(result.args.cmd).toEqual(['a', 'b c']);
    });

    it('still throws when a placeholder cannot be resolved', () => {
      expect(() =>
        interpolate(envOp({ CONFIG: '%%ops.missing.results%%' })),
      ).toThrow(/Unresolved literal/);
    });
  });
});
