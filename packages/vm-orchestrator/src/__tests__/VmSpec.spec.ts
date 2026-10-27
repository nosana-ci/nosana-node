import { describe, expect, it } from 'vitest';
import { parseMemoryToMiB, resolveVmSpec } from '../VmSpec.js';

describe('parseMemoryToMiB', () => {
  it('treats a bare number as MiB', () => {
    expect(parseMemoryToMiB(2048)).toBe(2048);
  });

  it('treats a unit-less string as MiB', () => {
    expect(parseMemoryToMiB('2048')).toBe(2048);
  });

  it.each([
    ['4G', 4096],
    ['512M', 512],
    ['1G', 1024],
    ['1T', 1024 * 1024],
    ['1024K', 1],
    ['0.5G', 512],
    ['4GiB', 4096],
    ['512MB', 512],
  ])('parses %s as %i MiB', (input, expected) => {
    expect(parseMemoryToMiB(input)).toBe(expected);
  });

  it.each([0, -1, NaN])('rejects the non-positive number %s', (value) => {
    expect(() => parseMemoryToMiB(value)).toThrow(/invalid memory/);
  });

  it.each(['', 'lots', '4Q', '-2G'])('rejects the bad string %s', (value) => {
    expect(() => parseMemoryToMiB(value)).toThrow(/invalid memory/);
  });
});

describe('resolveVmSpec', () => {
  it('applies defaults for vcpus and memory', () => {
    const spec = resolveVmSpec();
    expect(spec).toEqual({
      vcpus: 1,
      memoryMiB: 512,
      diskMiB: undefined,
      gpu: false,
      expose: [],
    });
  });

  it('normalises vcpus/memory/disk/gpu/expose', () => {
    const spec = resolveVmSpec({
      vcpus: 4,
      memory: '8G',
      disk: '20G',
      gpu: true,
      expose: [9000, 9001, 9000],
    });
    expect(spec).toEqual({
      vcpus: 4,
      memoryMiB: 8192,
      diskMiB: 20480,
      gpu: true,
      expose: [9000, 9001],
    });
  });

  it('floors a fractional vcpu count to a whole vCPU count', () => {
    expect(resolveVmSpec({ vcpus: 2.9 }).vcpus).toBe(2);
  });

  it('uses the node capacity when vcpus/memory are omitted', () => {
    const spec = resolveVmSpec({}, { vcpus: 16, memoryMiB: 32768 });
    expect(spec).toMatchObject({ vcpus: 16, memoryMiB: 32768 });
  });

  it('lets an explicit vcpus/memory below capacity through unchanged', () => {
    const spec = resolveVmSpec(
      { vcpus: 2, memory: '1G' },
      { vcpus: 16, memoryMiB: 32768 },
    );
    expect(spec).toMatchObject({ vcpus: 2, memoryMiB: 1024 });
  });

  it('clamps an explicit vcpus/memory above capacity to the node budget', () => {
    const spec = resolveVmSpec(
      { vcpus: 64, memory: '128G' },
      { vcpus: 8, memoryMiB: 16384 },
    );
    expect(spec).toMatchObject({ vcpus: 8, memoryMiB: 16384 });
  });

  it('applies no ceiling when no capacity is supplied', () => {
    const spec = resolveVmSpec({ vcpus: 64, memory: '128G' });
    expect(spec).toMatchObject({ vcpus: 64, memoryMiB: 131072 });
  });
});
