/**
 * Converts seconds into a formatted time string (e.g., "2d 3h 4m 5s", "1h 23m 45s", "5m 30s", "45s")
 * @param seconds - The number of seconds to format
 * @returns Formatted time string with days, hours, minutes, and/or seconds
 */
export function formatTime(seconds: number): string {
  const totalSeconds = Math.floor(seconds);

  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;

  const parts: string[] = [];

  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (hours > 0 || days > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0 || hours > 0 || days > 0) {
    parts.push(`${minutes}m`);
  }
  parts.push(`${secs}s`);

  return parts.join(' ');
}
