import { createHash as sha256 } from 'crypto';
import { describe, expect, it } from 'vitest';
import * as kit from '@nosana/kit';

import { deploymentExposeId, generateExposeId } from '../expose-id.js';

/**
 * The endpoint URLs a node publishes are built from these ids, so moving from
 * @nosana/sdk to @nosana/kit must not change a single one. The expected values
 * were captured from @nosana/sdk 0.4.87 before it was removed: a digest of
 * every id in the grid below (any changed id, or order, changes it), and the
 * helpers' answers as they are.
 */
const digest = (values: string[]) => sha256('sha256').update(values.join('\n')).digest('hex');
const FLOW_IDS = [
  '7aHSYzxHmyd4kpYBdJ6mpmYPwuVMQRxRUjwq3A3pD7Mc',
  'flow-123',
  deploymentExposeId('dep-1', 'proj'),
  '',
];
const OPS: Array<number | string> = [0, 1, 7, 'my-op', 'op.with.dots'];
const PORTS: Array<number | string> = [80, 8080, 65535, '9000-9010', '3000'];

describe('expose ids', () => {
  it('match the old SDK for every job, op and port', () => {
    const fromKit: string[] = [];
    const fromNode: string[] = [];
    for (const flowId of FLOW_IDS) {
      for (const op of OPS) {
        for (const port of PORTS) {
          fromKit.push(kit.getExposeIdHash(flowId, op, port));
          fromNode.push(generateExposeId(flowId, op, port));
        }
      }
    }
    const OLD_SDK = '9095a28df6055aaf9a31d6c33bac0f4a9d04f75dbd6fa9b48b40aadfce27b290';
    expect(digest(fromKit)).toBe(OLD_SDK);
    expect(digest(fromNode)).toBe(OLD_SDK);
  });

  it('match the old SDK for deployment ids and hash lengths', () => {
    const hashes: string[] = [];
    for (const input of ['dep-1:proj', 'a', '', 'üñí©ødé:project']) {
      for (const length of [undefined, 44, 45, 10]) {
        hashes.push(kit.createHash(input, length));
      }
    }
    expect(digest(hashes)).toBe(
      '7b99da5e7484e2bdd28b98341f4472afaef33d2e740abea1992607c0bf1cbd83',
    );
    for (const [deploymentId, project] of [
      ['dep-1', 'proj'],
      ['4oTnXSuqmzWtHL9gtjn3wdwjM98H11j5C6yjFrFvQL3L', 'project'],
    ]) {
      expect(deploymentExposeId(deploymentId, project)).toBe(
        kit.createHash(`${deploymentId}:${project}`, 45),
      );
    }
  });

  it('are the values nodes publish today', () => {
    expect(
      generateExposeId('7aHSYzxHmyd4kpYBdJ6mpmYPwuVMQRxRUjwq3A3pD7Mc', 0, 8080),
    ).toBe('cKgH18ZsAmPthNV8KAHxnV9DqiKhRKgbsedWCTeQ6PV6');
    expect(
      generateExposeId(
        '7aHSYzxHmyd4kpYBdJ6mpmYPwuVMQRxRUjwq3A3pD7Mc',
        1,
        '9000-9010',
      ),
    ).toBe('XtyiEbbidzzzqd8vV5unowEfH6Vcx4fcimrXFDqygLGB');
    expect(generateExposeId('flow-123', 'my-op', 3000)).toBe(
      '4oTnXSuqmzWtHL9gtjn3wdwjM98H11j5C6yjFrFvQL3L',
    );
    expect(deploymentExposeId('dep-1', 'proj')).toBe(
      '2MP2doCjxDWLdvsqnw2yruTxyBWXQhZaJ4ByLRgktuLd4',
    );
  });

  it('keep private ids random and 45 characters', () => {
    const a = generateExposeId('flow-123', 0, 8080, true);
    const b = generateExposeId('flow-123', 0, 8080, true);
    expect(a).not.toBe(b);
    expect(a).toHaveLength(45);
  });
});

describe('expose helpers', () => {
  const healthChecked = {
    port: 8000,
    type: 'api',
    health_checks: [
      {
        type: 'http',
        path: '/health',
        method: 'GET',
        expected_status: 200,
        continuous: false,
      },
    ],
  };
  const exposes: unknown[] = [
    undefined,
    0,
    8080,
    '9000-9010',
    '%%ops.template.results.port%%',
    '%%globals.port%%',
    [],
    [8080, '9000-9010'],
    [8080, '%%ops.a.results.port%%', { __spread__: '%%ops.a.results.ports%%' }],
    [healthChecked, { port: 3000 }],
  ];

  it('read the same ports from an op as the old SDK', () => {
    // [getExposePorts, isOpExposed] per expose above, as the old SDK answered.
    const OLD_SDK = [
      [[], false],
      [[], false],
      [[{ port: 8080, type: 'none' }], true],
      [[{ port: '9000-9010', type: 'none' }], true],
      [[], false],
      [[], false],
      [[], false],
      [[{ port: 8080, type: 'none' }, { port: '9000-9010', type: 'none' }], true],
      [[{ port: 8080, type: 'none' }], true],
      [[healthChecked, { port: 3000 }], true],
    ];
    exposes.forEach((expose, i) => {
      const op = {
        type: 'container/run',
        id: 'op',
        args: { image: 'ubuntu', expose },
      } as any;
      expect([kit.getExposePorts(op), kit.isOpExposed(op)]).toEqual(OLD_SDK[i]);
    });
  });

  it('recognise the same markers as the old SDK', () => {
    const values: Array<string | number | object> = [
      '%%ops.a.results.port%%',
      '%%globals.x%%',
      '%%global.x%%',
      '%%ops.%%',
      'plain',
      8080,
      { __spread__: '%%ops.a.results.ports%%' },
      { port: 8080 },
      [],
    ];
    // [isOperator, isSpreadMarker] per value above, as the old SDK answered.
    const OLD_SDK = [
      [true, false],
      [true, false],
      [false, false],
      [false, false],
      [false, false],
      [false, false],
      [false, true],
      [false, false],
      [false, false],
    ];
    values.forEach((value, i) => {
      expect([kit.isOperator(value), kit.isSpreadMarker(value)]).toEqual(OLD_SDK[i]);
    });
  });
});
