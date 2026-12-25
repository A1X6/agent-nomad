import type { ClientIp } from '../http/rate-limit.ts';

/** An IPv4 or IPv6 address: only these characters, and a sane length. */
const IP_PATTERN = /^[0-9a-fA-F:.]{2,45}$/;

/**
 * The visitor's IP behind Cloudflare. The server is reached only through a Cloudflare Tunnel
 * (it has no open port), and Cloudflare sets CF-Connecting-IP on every request, replacing
 * whatever the client sent.
 * X-Forwarded-For and True-Client-IP are NOT used: a client can write both itself.
 * Anything that does not look like an IP counts as unknown (one shared, stricter bucket).
 */
export const cloudflareClientIp: ClientIp = (c) => {
  const ip = c.req.header('cf-connecting-ip')?.trim();
  return ip && IP_PATTERN.test(ip) ? ip : undefined;
};
