import net from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'host.docker.internal',
  'host.containers.internal',
]);

/** First-octet / second-octet ranges covering private, loopback, CGNAT, IMDS, and multicast IPv4. */
const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 0, 255],
  [10, 10, 0, 255],
  [100, 100, 64, 127],
  [127, 127, 0, 255],
  [169, 169, 254, 254],
  [172, 172, 16, 31],
  [192, 192, 168, 168],
  [224, 255, 0, 255],
];

export type EndpointValidationResult =
  | { ok: true; endpoint: string }
  | { ok: false; reason: string };

/**
 * Parses and validates an S3-compatible endpoint URL. Rejects credentials in
 * userinfo, query/fragment components, and — unless `allowPrivateEndpoints` is
 * explicitly enabled — loopback, link-local/IMDS, private/RFC1918, and single-label
 * internal hostnames to prevent SSRF from the privileged mount sidecar.
 */
export function validateS3EndpointUrl(
  rawUrl: string,
  options: { allowPrivateEndpoints?: boolean } = {},
): EndpointValidationResult {
  const parsed = parseCleanHttpUrl(rawUrl);
  if (!parsed.ok) return parsed;

  const host = stripIpv6Brackets(parsed.url.hostname.toLowerCase());
  if (!host) return { ok: false, reason: 'endpoint URL is missing a hostname' };

  if (!options.allowPrivateEndpoints && isPrivateOrInternalHost(host)) {
    return {
      ok: false,
      reason: `endpoint host "${host}" is blocked (private, loopback, link-local, or internal host)`,
    };
  }

  return { ok: true, endpoint: rawUrl.replace(/\/+$/, '') };
}

/** Whether a hostname or IP literal targets loopback, IMDS/link-local, RFC1918, or internal DNS. */
export function isPrivateOrInternalHost(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost.toLowerCase()).replace(/\.+$/, '');
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost')) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) return isPrivateIpv4(host);
  if (ipVersion === 6) return isPrivateIpv6(host);

  // Single-label hostnames (e.g. `local-s3`, `job-runtime-...`) target container/LAN DNS.
  return !host.includes('.');
}

function parseCleanHttpUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  if (rawUrl !== rawUrl.trim() || /[\s\0]/.test(rawUrl) || /%%/.test(rawUrl)) {
    return { ok: false, reason: 'endpoint URL contains invalid whitespace or placeholders' };
  }
  if (!/^https?:\/\//.test(rawUrl)) {
    return { ok: false, reason: 'endpoint URL must start with http:// or https://' };
  }
  try {
    const url = new URL(rawUrl);
    if (hasDisallowedUrlParts(url)) {
      return {
        ok: false,
        reason: 'endpoint URL must not include credentials, query, or fragment',
      };
    }
    return { ok: true, url };
  } catch {
    return { ok: false, reason: 'endpoint URL is malformed' };
  }
}

function hasDisallowedUrlParts(url: URL): boolean {
  return Boolean(url.username || url.password || url.search || url.hash);
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
  const [a, b] = parts;
  return BLOCKED_IPV4_RANGES.some(
    ([aMin, aMax, bMin, bMax]) => a >= aMin && a <= aMax && b >= bMin && b <= bMax,
  );
}

function isPrivateIpv6(ip: string): boolean {
  const mapped = extractIpv4FromMappedIpv6(ip);
  if (mapped) return isPrivateIpv4(mapped);
  return (
    ip === '::' ||
    ip === '::1' ||
    ip === 'fd00:ec2::254' ||
    /^(?:fe[89ab]|f[cd][0-9a-f]|ff[0-9a-f])[0-9a-f]:/i.test(ip)
  );
}

function extractIpv4FromMappedIpv6(ip: string): string | undefined {
  const dotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dotted?.[1]) return dotted[1];
  const hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hex?.[1] || !hex?.[2]) return undefined;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}
