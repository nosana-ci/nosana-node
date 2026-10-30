import { describe, expect, it } from 'vitest';
import { parseMemoryToMiB } from '../VmSpec.js';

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
