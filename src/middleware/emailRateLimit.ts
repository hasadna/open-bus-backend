import type { FastifyReply, FastifyRequest } from 'fastify';

import { rateLimitConfig } from '../config/server.config.js';
import type { AppServer } from '../types.js';

export function createEmailRateLimit(fastify: AppServer, getEmail: (request: FastifyRequest) => string | undefined) {
  // The manual limiter can run alongside the automatic IP hook on the same request.
  const limit = fastify.createRateLimit({
    ...rateLimitConfig.submission,
    keyGenerator: (request) => getEmail(request)?.trim().toLowerCase() ?? '',
    allowList: (_request, key) => key === '',
  });

  return async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await limit(request);
    if (result.isAllowed) return;

    const ipRemaining = Number(reply.getHeader('x-ratelimit-remaining'));
    const ipReset = Number(reply.getHeader('x-ratelimit-reset'));
    const hasIpQuota = Number.isFinite(ipRemaining) && Number.isFinite(ipReset);
    const tied = hasIpQuota && result.remaining === ipRemaining;
    const reset = tied ? Math.max(ipReset, result.ttlInSeconds) : result.ttlInSeconds;

    if (result.isExceeded || !hasIpQuota || result.remaining < ipRemaining || (tied && reset > ipReset)) {
      reply.headers({
        'x-ratelimit-limit': result.max,
        'x-ratelimit-remaining': result.remaining,
        'x-ratelimit-reset': reset,
      });
    }

    if (result.isExceeded) {
      reply.header('retry-after', reset);
      throw Object.assign(new Error('Email rate limit exceeded'), { statusCode: 429 });
    }
  };
}
