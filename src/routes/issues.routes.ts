import { rateLimitConfig } from '../config/server.config.js';
import { createIssue } from '../controllers/issues.controller.js';
import { createEmailRateLimit } from '../middleware/emailRateLimit.js';
import { createIssueSchema } from '../schemas/issues.schema.js';
import type { AppServer } from '../types.js';

export function issuesRoutes(fastify: AppServer) {
  const preHandler = createEmailRateLimit(fastify, ({ body }) => (body as { contactEmail?: string } | undefined)?.contactEmail);
  fastify.post('/create', { config: { rateLimit: rateLimitConfig.submission }, schema: createIssueSchema, preHandler }, createIssue);
}
