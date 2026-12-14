import type { AppServer } from '../types.js';
import { busSchema, complaintFormSchema, trainSchema } from './complaints.schema.js';
import { commonErrorResponse, dataCodeModel } from './index.js';
import { githubIssueModel } from './issues.schema.js';

export function loadModels(fastify: AppServer) {
  fastify.addSchema(commonErrorResponse);
  fastify.addSchema(dataCodeModel);

  fastify.addSchema(busSchema);
  fastify.addSchema(trainSchema);
  fastify.addSchema(complaintFormSchema);

  fastify.addSchema(githubIssueModel);
}
