import { describe, expect, it } from 'vitest';

import { formatTime } from '../formatTime.js';

describe('formatTime', () => {
  it.each([
    [45, '45s'],
    [330, '5m 30s'],
    [5025, '1h 23m 45s'],
    [86399, '23h 59m 59s'],
    [86400, '1d 0h 0m 0s'],
    [2 * 86400 + 3 * 3600 + 4 * 60 + 5, '2d 3h 4m 5s'],
    [86400 + 7, '1d 0h 0m 7s'],
  ])('formats %d seconds as %s', (seconds, expected) => {
    expect(formatTime(seconds)).toBe(expected);
  });
});
