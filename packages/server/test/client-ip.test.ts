import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { cloudflareClientIp } from '../src/hosting/client-ip.ts';

async function ipFor(headers: Record<string, string>): Promise<string | undefined> {
  let seen: string | undefined = 'not called';
  const app = new Hono().get('/', (c) => {
    seen = cloudflareClientIp(c);
    return c.body(null, 204);
  });
  await app.request('/', { headers });
  return seen;
}

describe('cloudflareClientIp', () => {
  it('reads CF-Connecting-IP, which Cloudflare sets on every request', async () => {
    expect(await ipFor({ 'cf-connecting-ip': '203.0.113.8' })).toBe('203.0.113.8');
    expect(await ipFor({ 'cf-connecting-ip': '2001:db8::1' })).toBe('2001:db8::1');
  });

  it('never trusts the headers a client can write itself', async () => {
    const written = { 'x-forwarded-for': '198.51.100.1', 'true-client-ip': '198.51.100.66' };
    expect(await ipFor(written)).toBeUndefined();
    expect(await ipFor({ ...written, 'cf-connecting-ip': '203.0.113.8' })).toBe('203.0.113.8');
  });

  it.each([
    ['no header', {}],
    ['an empty header', { 'cf-connecting-ip': '' }],
    ['something that is not an IP', { 'cf-connecting-ip': 'evil"}; drop table' }],
    ['a far too long value', { 'cf-connecting-ip': '1'.repeat(100) }],
  ])('treats %s as unknown', async (_, headers) => {
    expect(await ipFor(headers)).toBeUndefined();
  });
});
