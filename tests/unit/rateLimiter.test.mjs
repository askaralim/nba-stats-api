import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { standardRateLimiter, strictRateLimiter } from '../../middleware/rateLimiter.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-16T01:00:00Z'));
});
afterEach(() => vi.useRealTimers());

function request(ip, summary = false) {
  const headers = {};
  const res = {
    setHeader(key, value) { headers[key] = value; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  const done = () => { res.code = 200; };
  standardRateLimiter({ ip }, res, () => {
    if (summary) strictRateLimiter({ ip }, res, done);
    else done();
  });
  return { ...res, headers };
}

it('counts a summary once globally, with an independent 150-request subset', () => {
  const ip = '192.0.2.1';
  for (let i = 0; i < 150; i++) expect(request(ip, true).code).toBe(200);
  expect(request(ip, true)).toMatchObject({ code: 429, headers: { 'X-RateLimit-Limit': 150 } });
  for (let i = 151; i < 180; i++) expect(request(ip).code).toBe(200);
  expect(request(ip)).toMatchObject({ code: 429, headers: { 'X-RateLimit-Limit': 180 } });
});

it('rounds Retry-After up and resets each window at its own deadline', () => {
  const ip = '192.0.2.2';
  request(ip);
  vi.advanceTimersByTime(1000);
  for (let i = 0; i < 150; i++) request(ip, true);
  vi.advanceTimersByTime(899000);
  expect(request(ip, true)).toMatchObject({
    code: 429, headers: { 'Retry-After': 1 }, body: { error: { retryAfter: 1 } },
  });
  expect(request(ip).headers['X-RateLimit-Remaining']).toBe(178);
  vi.advanceTimersByTime(999);
  expect(request(ip, true).headers['Retry-After']).toBe(1);
  vi.advanceTimersByTime(1);
  expect(request(ip, true)).toMatchObject({ code: 200, headers: { 'X-RateLimit-Remaining': 149 } });
});
