import { rateLimitConfig } from '../config/server.config.js';
import { sendComplaint } from '../controllers/complaints.controller.js';
import { createEmailRateLimit } from '../middleware/emailRateLimit.js';
import { sendComplaintSchema } from '../schemas/complaints.schema.js';
import type { AppServer, ComplaintBody, ComplaintHeaders } from '../types.js';

export function complaintsRoutes(fastify: AppServer) {
  const preHandler = createEmailRateLimit(fastify, ({ body }) => (body as { data?: { email?: string } } | undefined)?.data?.email);
  fastify.post<{ Body: ComplaintBody; Headers: ComplaintHeaders }>(
    '/send',
    { config: { rateLimit: rateLimitConfig.submission }, schema: sendComplaintSchema, preHandler },
    sendComplaint,
  );
}
