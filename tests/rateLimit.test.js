import { expect } from 'chai';
import { describe, it } from 'mocha';
import sinon from 'sinon';

import { createServer } from '../src/config/server.config.js';
import { sqs } from '../src/jobs/complaints/queue.js';
import { globalErrorHandler } from '../src/middleware/errorHandler.js';
import { registerRoutes } from '../src/routes/index.js';
import { data } from './complaintFixture.js';

describe('rate limits', () => {
  it('enforces the default and submission limits separately for each client IP', async () => {
    const env = sinon.stub(process, 'env').value({ ...process.env, NODE_ENV: 'production', LOG_LEVEL: 'silent' });
    let app;
    try {
      app = await createServer();
      app.setErrorHandler(globalErrorHandler);
      registerRoutes(app);

      const submit = (url, clientIp = '192.0.2.10') =>
        app.inject({
          method: 'POST',
          url,
          payload: {},
          remoteAddress: clientIp,
        });

      for (const [url, status] of [
        ['/issues/create', 400],
        ['/complaints/send', 400],
      ]) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          expect((await submit(url)).statusCode).to.equal(status);
        }
        const limited = await submit(url);
        expect(limited.statusCode).to.equal(429);
        expect(Number(limited.headers['retry-after'])).to.be.within(1, 60);
        expect(limited.json().error).to.equal('Too many requests');
        expect((await submit(url, '192.0.2.20')).statusCode).to.equal(status);
      }

      const get = (url, clientIp = '192.0.2.10') => app.inject({ url, remoteAddress: clientIp });

      const docs = await get('/docs/json');
      expect(docs.statusCode).to.equal(200);
      expect(docs.headers['x-ratelimit-limit']).to.equal('100');
      for (let attempt = 0; attempt < 99; attempt += 1) {
        expect((await get('/')).statusCode).to.equal(200);
      }
      const limited = await get('/');
      expect(limited.statusCode).to.equal(429);
      expect(Number(limited.headers['retry-after'])).to.be.within(1, 60);
      expect((await get('/', '192.0.2.20')).statusCode).to.equal(200);
    } finally {
      env.restore();
      await app?.close();
    }
  });

  it('shares case-insensitive email quotas across IPs and reports the tighter limit', async () => {
    const env = sinon.stub(process, 'env').value({ ...process.env, NODE_ENV: 'production', LOG_LEVEL: 'silent' });
    const clock = sinon.useFakeTimers({ toFake: ['Date'] });
    const send = sinon.stub(sqs, 'send').rejects(new Error('Queue unavailable'));
    let app;
    try {
      app = await createServer();
      app.setErrorHandler(globalErrorHandler);
      app.addHook('preValidation', async (request, reply) => {
        if (request.headers['x-test-remove-ip-reset']) reply.removeHeader('x-ratelimit-reset');
      });
      registerRoutes(app);

      let nextIp = 1;
      const submit = (url, payload, remoteAddress = `192.0.2.${nextIp++}`) =>
        app.inject({ method: 'POST', url, payload, remoteAddress, headers: { 'idempotency-Key': '12345678-1234-4123-8123-123456789abc' } });
      const routes = [
        {
          url: '/issues/create',
          status: 200,
          payload: (contactEmail, invalid = false) => ({
            type: 'bug',
            title: invalid ? '' : 'Test Issue',
            contactName: 'Test Reporter',
            contactEmail,
            description: 'Test description',
            environment: 'Test environment',
            expectedBehavior: 'Should work',
            actualBehavior: 'Does not work',
            reproducibility: 'always',
            debug: true,
          }),
        },
        {
          url: '/complaints/send',
          status: 503,
          payload: (email, invalid = false) => ({
            data: { ...data, email: email ?? `fresh${nextIp}@example.com`, firstName: invalid ? '' : data.firstName },
          }),
        },
      ];

      const email = 'reporter@example.com';
      for (const { url, status, payload } of routes) {
        const withoutIpReset = await app.inject({
          method: 'POST',
          url,
          payload: payload('fallback@example.com'),
          headers: { 'x-test-remove-ip-reset': '1', 'idempotency-Key': '12345678-1234-4123-8123-123456789abc' },
        });
        expect(withoutIpReset.statusCode).to.equal(status);
        expect(withoutIpReset.headers).to.include({ 'x-ratelimit-remaining': '4', 'x-ratelimit-reset': '60' });
        expect((await submit(url, payload(`${email} `))).statusCode).to.equal(400);
        expect((await submit(url, payload(email, true))).statusCode).to.equal(400);
        for (let attempt = 0; attempt < 5; attempt += 1) {
          if (attempt === 4) clock.tick(1_000);
          const response = await submit(url, payload(email));
          expect(response.statusCode).to.equal(status);
          expect(response.headers).to.include({
            'x-ratelimit-limit': '5',
            'x-ratelimit-remaining': String(4 - attempt),
            'x-ratelimit-reset': attempt === 4 ? '59' : '60',
          });
        }

        const limited = await submit(url, payload(email.toUpperCase()));
        expect(limited.statusCode).to.equal(429);
        expect(limited.json().error).to.equal('Too many requests');
        expect(limited.headers).to.include({
          'x-ratelimit-limit': '5',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': '59',
          'retry-after': '59',
        });

        for (let attempt = 0; attempt < 6; attempt += 1) {
          expect((await submit(url, payload())).statusCode).to.equal(status);
          const response = await submit(url, payload(`fresh${attempt}@example.com`), '192.0.2.200');
          expect(response.statusCode).to.equal(attempt < 5 ? status : 429);
          expect(response.headers['x-ratelimit-remaining']).to.equal(String(Math.max(0, 4 - attempt)));
        }

        for (let attempt = 0; attempt < 4; attempt += 1) {
          expect((await submit(url, payload(), '192.0.2.201')).statusCode).to.equal(status);
        }
        const bothExhausted = await submit(url, payload(email), '192.0.2.201');
        expect(bothExhausted.statusCode).to.equal(429);
        expect(bothExhausted.headers['retry-after']).to.equal('60');
      }

      clock.tick(60_000);
      for (const { url, status, payload } of routes) {
        expect((await submit(url, payload(email))).statusCode).to.equal(status);
      }
    } finally {
      clock.restore();
      send.restore();
      env.restore();
      await app?.close();
    }
  });
});
