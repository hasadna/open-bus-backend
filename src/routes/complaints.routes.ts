import { rateLimitConfig } from '../config/server.config.js';
import { sendComplaint } from '../controllers/complaints.controller.js';
import { createEmailRateLimit } from '../middleware/emailRateLimit.js';
import { sendComplaintSchema } from '../schemas/complaints.schema.js';
import type { AppServer } from '../types.js';

export function complaintsRoutes(fastify: AppServer) {
  const preHandler = createEmailRateLimit(
    fastify,
    ({ body }) => (body as { data?: { personalDetails?: { email?: string } } } | undefined)?.data?.personalDetails?.email,
  );
  fastify.post('/send', { config: { rateLimit: rateLimitConfig.submission }, schema: sendComplaintSchema, preHandler }, sendComplaint);
}
