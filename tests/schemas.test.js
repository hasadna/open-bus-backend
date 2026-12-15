import { expect } from 'chai';
import f from 'fastify';
import { describe, it } from 'mocha';

import { swaggerConfig } from '../src/config/swagger.config.js';
import { registerRoutes } from '../src/routes/index.js';
import { sendComplaintSchema } from '../src/schemas/complaints.schema.js';
import { createIssueSchema } from '../src/schemas/issues.schema.js';
import { loadModels } from '../src/schemas/loadModels.js';
import { isValidIsraeliId } from '../src/utils/idValidator.js';
import { data, train } from './complaintFixture.js';

describe('TypeBox route schemas', () => {
  it('requires trip details to match the selected complaint transport and rejects Russian', async () => {
    const app = f({ ajv: { customOptions: { formats: { 'israeli-id': isValidIsraeliId } } } });
    try {
      loadModels(app);
      app.post('/complaints/send', { schema: sendComplaintSchema }, (_request, reply) =>
        reply.code(202).send({ success: true, state: 'PROCESSING', messageId: 'test' }),
      );
      const trainData = { ...data, bus: undefined, train };
      for (const [index, [complaint, status]] of [
        [data, 202],
        [{ ...trainData, transport: { dataText: 'Train', dataCode: 2 } }, 202],
        [trainData, 400],
        [{ ...data, transport: { dataText: 'Train', dataCode: '2' } }, 400],
        [{ ...data, train }, 400],
        [{ ...data, transport: { dataText: 'Other', dataCode: '3' } }, 400],
        [{ ...data, lang: 'ru' }, 400],
      ].entries()) {
        const response = await app.inject({
          method: 'POST',
          url: '/complaints/send',
          remoteAddress: `192.0.2.${index + 1}`,
          headers: { 'idempotency-key': '12345678-1234-4123-8123-123456789abc' },
          payload: { data: complaint },
        });
        expect(response.statusCode).to.equal(status);
      }
    } finally {
      await app.close();
    }
  });

  it('registers model references and generates Swagger documentation', async () => {
    const app = f({ ajv: { customOptions: { formats: { 'israeli-id': isValidIsraeliId } } } });
    try {
      await app.register(import('@fastify/rate-limit'), { global: false });
      await app.register(import('@fastify/swagger'), swaggerConfig);
      registerRoutes(app);
      await app.ready();

      const document = app.swagger();
      const { schemas } = document.components;
      expect(schemas).to.have.property('ComplaintFormSchema');
      const complaint = schemas.ComplaintFormSchema;
      for (const transport of ['bus', 'train']) {
        expect(complaint.required).not.to.include(transport);
        const modelName = `${transport[0].toUpperCase()}${transport.slice(1)}Schema`;
        expect(complaint.properties[transport].$ref).to.equal(`#/components/schemas/${modelName}`);
        expect(schemas).to.have.property(modelName);
      }
      expect(document.components.schemas).to.have.property('ComplaintFormSchema');
      expect(document.components.schemas).to.have.property('GithubIssueModel');
      expect(document.paths['/'].get.operationId).to.equal('healthGet');
      expect(document.paths['/issues/create'].post.operationId).to.equal('issuesCreatePost');
      expect(document.paths['/complaints/send'].post.operationId).to.equal('complaintsSendPost');
    } finally {
      await app.close();
    }
  });

  it('enforces issue required fields and applies the debug default', async () => {
    const app = f();
    try {
      app.post('/validate', { schema: { body: createIssueSchema.body } }, (request) => request.body);
      await app.ready();
      const missing = await app.inject({ method: 'POST', url: '/validate', payload: {} });
      expect(missing.statusCode).to.equal(400);

      const valid = {
        type: 'bug',
        title: 'Test issue',
        contactName: 'Jane',
        contactEmail: 'jane@example.com',
        description: 'A long enough description',
        environment: 'Browser',
        expectedBehavior: 'Expected result',
        actualBehavior: 'Actual result',
        reproducibility: 'always',
      };
      const defaults = await app.inject({ method: 'POST', url: '/validate', payload: valid });
      expect(defaults.statusCode).to.equal(200);
      expect(defaults.json().debug).to.equal(false);
      expect(defaults.json().publishContactEmail).to.equal(false);

      const withoutEmail = { ...valid };
      delete withoutEmail.contactEmail;
      const anonymous = await app.inject({ method: 'POST', url: '/validate', payload: withoutEmail });
      expect(anonymous.statusCode).to.equal(200);

      const badEmail = await app.inject({ method: 'POST', url: '/validate', payload: { ...valid, contactEmail: 'not-an-email' } });
      expect(badEmail.statusCode).to.equal(400);
    } finally {
      await app.close();
    }
  });

  it('validates complaint fields through registered model references', async () => {
    const app = f({ ajv: { customOptions: { formats: { 'israeli-id': isValidIsraeliId } } } });
    try {
      await app.register(import('@fastify/rate-limit'), { global: false });
      registerRoutes(app);
      await app.ready();
      const response = await app.inject({
        method: 'POST',
        url: '/complaints/send',
        headers: { 'idempotency-Key': '12345678-1234-4123-8123-123456789abc' },
        payload: {
          data: {
            firstName: 'אביבה',
            lastName: 'ישראלי',
            id: '123456782',
            passport: '',
            email: 'rider@example.com',
            mobile: 'invalid',
            eventHour: '08:00',
            eventDate: '2026-10-09T08:00:00.000Z',
            details: 'Complaint',
            transport: {},
            subject: {},
            bus: {
              lineNumberText: '1',
              operator: { dataText: 'Operator', dataCode: '3' },
              direction: { dataText: 'Direction', dataCode: '1' },
              raisingStation: { dataText: 'Station', dataCode: '123' },
            },
          },
        },
      });
      expect(response.statusCode).to.equal(400);
      expect(response.json().message).to.include('mobile');
    } finally {
      await app.close();
    }
  });
});
