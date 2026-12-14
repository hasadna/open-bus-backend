import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { DeleteMessageCommand, GetQueueAttributesCommand, GetQueueUrlCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { expect } from 'chai';
import f from 'fastify';
import { LRUCache } from 'lru-cache';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import sinon from 'sinon';

import { ses, simulatorRecipients } from '../src/jobs/complaints/delivery.js';
import { clearComplaintQueueCache, sqs } from '../src/jobs/complaints/queue.js';
import { processComplaintMessage, startComplaintWorkers } from '../src/jobs/complaints/worker.js';
import { data } from './complaintFixture.js';

describe('complaint queue workers', () => {
  let originalEnv;
  let send;
  let sesSend;
  let log;
  const message = (payload = { pairKey: randomUUID(), data, debug: false }) => ({
    MessageId: 'message-123',
    ReceiptHandle: 'receipt-123',
    Body: JSON.stringify(payload),
  });
  beforeEach(() => {
    clearComplaintQueueCache();
    originalEnv = { ...process.env };
    process.env.SES_EMAIL = 'complaints@verified.example';
    process.env.SES_COMPLAINTS_EMAIL = 'target@example.com';
    delete process.env.SES_CONFIGURATION_SET;
    send = sinon.stub(sqs, 'send');
    send.withArgs(sinon.match.instanceOf(DeleteMessageCommand)).resolves({});
    send
      .withArgs(sinon.match.instanceOf(GetQueueUrlCommand))
      .callsFake((command) => Promise.resolve({ QueueUrl: command.input.QueueName === 'complaints-dlq' ? 'dlq' : 'complaints' }));
    const dlqArn = 'arn:aws:sqs:us-east-1:123456789012:complaints-dlq';
    send.withArgs(sinon.match.instanceOf(GetQueueAttributesCommand)).callsFake((command) => {
      const Attributes =
        command.input.QueueUrl === 'dlq'
          ? { QueueArn: dlqArn }
          : { RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: 5 }) };
      return Promise.resolve({ Attributes });
    });
    sesSend = sinon.stub(ses, 'send').resolves({ MessageId: 'email-123' });
    log = { error: sinon.stub(), info: sinon.stub() };
  });
  afterEach(() => {
    clearComplaintQueueCache();
    sinon.restore();
    for (const name of ['SES_EMAIL', 'SES_COMPLAINTS_EMAIL', 'SES_CONFIGURATION_SET']) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  it('sends the complaint and returns it for acknowledgement', async () => {
    const queued = message();
    expect(await processComplaintMessage(queued, log)).to.equal(queued);
    const command = sesSend.firstCall.args[0];
    expect(command).to.be.instanceOf(SendEmailCommand);
    expect(command.input.FromEmailAddress).to.equal(process.env.SES_EMAIL);
    expect(command.input.Destination.ToAddresses).to.deep.equal(['target@example.com']);
    expect(command.input.ReplyToAddresses).to.deep.equal([data.email]);
    expect(command.input).not.to.have.property('ConfigurationSetName');
    expect(sesSend.firstCall.args[1].abortSignal).to.be.instanceOf(AbortSignal);
    expect(send.called).to.equal(false);
  });

  it('preserves an optional SES configuration set', async () => {
    process.env.SES_CONFIGURATION_SET = 'complaints';
    await processComplaintMessage(message(), log);
    expect(sesSend.firstCall.args[0].input.ConfigurationSetName).to.equal('complaints');
  });

  it('leaves an exhausted SES send for SQS redelivery', async () => {
    expect(await ses.config.maxAttempts()).to.equal(5);
    sesSend.onFirstCall().rejects(Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }));
    await expectFailure(processComplaintMessage(message(), log));
    expect(sesSend.calledOnce).to.equal(true);
  });

  it('retries a failed send and skips SES on redelivery after acceptance', async () => {
    const queued = message();
    const accepted = new LRUCache({ max: 10 });
    sesSend.onFirstCall().rejects(new Error('SES unavailable'));
    await expectFailure(processComplaintMessage(queued, log, accepted));
    expect(await processComplaintMessage(queued, log, accepted)).to.equal(queued);

    const redelivered = { ...queued, ReceiptHandle: 'new-receipt' };
    expect(await processComplaintMessage(redelivered, log, accepted)).to.equal(redelivered);
    expect(sesSend.callCount).to.equal(2);
  });

  for (const lang of ['he', 'en', 'ru', 'ar']) {
    it(`preserves ${lang} in the target email`, async () => {
      const queued = message({ pairKey: randomUUID(), data: { ...data, lang } });
      await processComplaintMessage(queued, log);
      const target = sesSend.firstCall.args[0].input;
      expect(target.EmailTags).to.deep.include({ Name: 'lang', Value: lang });
      expect(target.Content.Simple.Body.Html.Data).to.include('lang="he" dir="rtl"');
    });
  }

  it('sends the debug complaint directly to the submitter in one SES request', async () => {
    const queued = message({ pairKey: randomUUID(), data, debug: true });
    expect(await processComplaintMessage(queued, log)).to.equal(queued);
    expect(sesSend.calledOnce).to.equal(true);
    const complaint = sesSend.firstCall.args[0].input;
    expect(complaint.Destination.ToAddresses).to.deep.equal([data.email]);
    expect(complaint.EmailTags).to.deep.include({ Name: 'purpose', Value: 'complaint' });
    expect(complaint.EmailTags).to.deep.include({ Name: 'debug', Value: 'true' });
    expect(complaint.Content.Simple.Body.Text.Data).to.include(data.details);
  });

  it('leaves a failed debug complaint for redrive', async () => {
    sesSend.onFirstCall().rejects(new Error('SES unavailable'));
    const queued = message({ pairKey: randomUUID(), data, debug: true });
    await expectFailure(processComplaintMessage(queued, log));
    expect(log.error.calledOnce).to.equal(true);
  });

  it('leaves a bounce debug complaint for redrive', async () => {
    const queued = message({ pairKey: randomUUID(), data, debug: 'bounce' });
    const accepted = new LRUCache({ max: 10 });
    expect(await processComplaintMessage(queued, log, accepted)).to.equal(undefined);
    expect(await processComplaintMessage(queued, log, accepted)).to.equal(undefined);
    expect(sesSend.calledOnce).to.equal(true);
    expect(sesSend.firstCall.args[0].input.Destination.ToAddresses).to.deep.equal([simulatorRecipients.bounce]);
    expect(log.error.called).to.equal(false);
  });

  for (const failure of ['rejected request', 'missing SES ID', 'missing sender', 'missing target']) {
    it(`leaves the source message for redrive on ${failure}`, async () => {
      if (failure === 'rejected request') sesSend.rejects(new Error('SES unavailable'));
      if (failure === 'missing SES ID') sesSend.resolves({});
      if (failure === 'missing sender') delete process.env.SES_EMAIL;
      if (failure === 'missing target') delete process.env.SES_COMPLAINTS_EMAIL;
      await expectFailure(processComplaintMessage(message(), log));
      expect(send.called).to.equal(false);
      expect(log.error.calledOnce).to.equal(true);
    });
  }

  for (const [name, payload] of [
    ['null', null],
    ['empty object', {}],
    ['invalid email', { pairKey: randomUUID(), data: { ...data, email: 'invalid' } }],
    ['invalid debug flag', { pairKey: randomUUID(), data, debug: 'true' }],
  ]) {
    it(`redrives invalid source payloads: ${name}`, async () => {
      await expectFailure(processComplaintMessage(message(payload), log));
      expect(send.called).to.equal(false);
      expect(sesSend.called).to.equal(false);
      expect(send.called).to.equal(false);
    });
  }

  it('handles malformed JSON without sending email', async () => {
    const queued = { ...message(), Body: '{broken' };
    await expectFailure(processComplaintMessage(queued, log));
    expect(send.called).to.equal(false);
    expect(sesSend.called).to.equal(false);
    expect(send.called).to.equal(false);
  });

  it('rejects messages missing receipt handles or IDs before sending', async () => {
    for (const field of ['ReceiptHandle', 'MessageId']) {
      const queued = message();
      delete queued[field];
      try {
        await processComplaintMessage(queued, log);
        expect.fail('Expected invalid metadata to fail');
      } catch (error) {
        expect(error.message).to.include('receipt handle or message ID');
      }
    }
    expect(sesSend.called).to.equal(false);
  });

  async function expectFailure(pending) {
    let failed = false;
    try {
      await pending;
    } catch {
      failed = true;
    }
    expect(failed).to.equal(true);
  }

  async function consumeOne(queued = message()) {
    let deliver;
    const delivered = new Promise((resolve) => {
      deliver = resolve;
    });
    send.withArgs(sinon.match.instanceOf(ReceiveMessageCommand)).callsFake((command) => {
      if (command.input.QueueUrl === 'complaints') {
        return delivered.then(() => ({ Messages: [queued] }));
      }
      return Promise.resolve({});
    });
    const app = f();
    const consumers = await startComplaintWorkers(app);
    const consumer = consumers[0];
    return { app, consumers, consumer, deliver };
  }

  it('lets sqs-consumer delete successfully processed messages', async () => {
    const { app, consumer, deliver } = await consumeOne();
    const processed = once(consumer, 'message_processed');
    deliver();
    try {
      await processed;
      const deletion = send.getCalls().find((call) => call.args[0] instanceof DeleteMessageCommand);
      expect(deletion.args[0].input).to.deep.equal({ QueueUrl: 'complaints', ReceiptHandle: 'receipt-123' });
      expect(sesSend.firstCall.calledBefore(deletion)).to.equal(true);
    } finally {
      await app.close();
    }
  });

  it('does not acknowledge failed target sends', async () => {
    sesSend.rejects(new Error('SES unavailable'));
    const { app, consumer, deliver } = await consumeOne();
    const failed = once(consumer, 'processing_error');
    deliver();
    try {
      await failed;
      expect(send.calledWith(sinon.match.instanceOf(DeleteMessageCommand))).to.equal(false);
    } finally {
      await app.close();
    }
  });

  it('leaves simulated bounces unacknowledged without emitting a processing error', async () => {
    const queued = message({ pairKey: randomUUID(), data, debug: 'bounce' });
    const { app, consumer, deliver } = await consumeOne(queued);
    const processingError = sinon.spy();
    consumer.on('processing_error', processingError);
    const processed = once(consumer, 'response_processed');
    deliver();
    try {
      await processed;
      expect(sesSend.calledOnce).to.equal(true);
      expect(send.calledWith(sinon.match.instanceOf(DeleteMessageCommand))).to.equal(false);
      expect(processingError.called).to.equal(false);
    } finally {
      await app.close();
    }
  });

  it('leaves accepted messages for manual review if deletion fails', async () => {
    send.withArgs(sinon.match.instanceOf(DeleteMessageCommand)).rejects(new Error('Delete failed'));
    const { app, consumer, deliver } = await consumeOne();
    // error is an EventEmitter special event, so listen directly rather than using once().
    const failed = new Promise((resolve) => consumer.once('error', resolve));
    deliver();
    try {
      const error = await failed;
      expect(error.message).to.include('Delete failed');
      expect(sesSend.calledOnce).to.equal(true);
      expect(
        send
          .getCalls()
          .filter((call) => call.args[0] instanceof ReceiveMessageCommand)
          .map((call) => call.args[0].input.QueueUrl),
      ).to.deep.equal(['complaints']);
    } finally {
      await app.close();
    }
  });

  it('polls only the source queue and waits for its final poll on close', async function () {
    this.timeout(5_000);
    const polls = [];
    send.withArgs(sinon.match.instanceOf(ReceiveMessageCommand)).callsFake(
      (command, options) =>
        new Promise((resolve) => {
          polls.push({ command, signal: options.abortSignal, finish: resolve });
        }),
    );
    const app = f();
    const consumers = await startComplaintWorkers(app);
    expect(polls.map((poll) => poll.command.input.QueueUrl)).to.deep.equal(['complaints']);
    for (const poll of polls) {
      expect(poll.command.input).to.include({ MaxNumberOfMessages: 1, WaitTimeSeconds: 20, VisibilityTimeout: 60 });
    }
    const closing = app.close();
    for (const poll of polls) poll.finish({});
    await closing;
    expect(consumers.every((consumer) => !consumer.status.isRunning && !consumer.status.isPolling)).to.equal(true);
    expect(polls.every((poll) => !poll.signal.aborted)).to.equal(true);
  });

  it('waits for active SES processing and acknowledgement during shutdown', async function () {
    this.timeout(5_000);
    let finishSend;
    let started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    sesSend.callsFake(() => {
      started();
      return new Promise((resolve) => {
        finishSend = resolve;
      });
    });
    const { app, deliver } = await consumeOne();
    deliver();
    await ready;
    let closed = false;
    const closing = app.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).to.equal(false);
    finishSend({ MessageId: 'email-123' });
    await closing;
    const deletion = send.getCalls().find((call) => call.args[0] instanceof DeleteMessageCommand);
    expect(deletion).to.exist;
    expect(deletion.args[1].abortSignal.aborted).to.equal(false);
  });

  it('lets sqs-consumer back off polling errors and stop scheduled polling', async function () {
    this.timeout(10_000);
    const receive = send.withArgs(sinon.match.instanceOf(ReceiveMessageCommand)).rejects(new Error('SQS unavailable'));
    const app = f();
    try {
      await startComplaintWorkers(app);
      await new Promise((resolve) => setImmediate(resolve));
      expect(receive.callCount).to.equal(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(receive.callCount).to.equal(1);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(receive.callCount).to.equal(2);
      await app.close();
      expect(receive.callCount).to.equal(2);
    } finally {
      await app.close();
    }
  });
});
