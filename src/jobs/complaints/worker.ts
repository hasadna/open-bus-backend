import type { Message } from '@aws-sdk/client-sqs';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { LRUCache } from 'lru-cache';
import { Consumer } from 'sqs-consumer';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

import { busSchema, complaintFormSchema, sendComplaintSchema, trainSchema } from '../../schemas/complaints.schema.js';
import { dataCodeModel } from '../../schemas/index.js';
import { sendComplaintEmail } from './delivery.js';
import { getComplaintQueueUrl, sqs } from './queue.js';

const models = { DataCodeModel: dataCodeModel, BusSchema: busSchema, TrainSchema: trainSchema, ComplaintFormSchema: complaintFormSchema };
const queuedComplaintSchema = Type.Object({
  pairKey: sendComplaintSchema.headers.properties['pair-key'],
  data: Type.Ref('ComplaintFormSchema'),
  debug: sendComplaintSchema.body.properties.debug,
});

function parseComplaint(message: Message) {
  const payload: unknown = JSON.parse(message.Body ?? '');
  if (!Value.Check(models, queuedComplaintSchema, payload)) throw new Error('Invalid queued complaint');
  return payload;
}

type AcceptedComplaints = LRUCache<string, 'accepted' | 'bounce'>;

export async function processComplaintMessage(
  message: Message,
  log: FastifyBaseLogger,
  acceptedComplaints?: AcceptedComplaints,
) {
  if (!message.ReceiptHandle || !message.MessageId) throw new Error('SQS message omitted receipt handle or message ID');
  const previous = acceptedComplaints?.get(message.MessageId);
  if (previous === 'accepted') return message;
  if (previous === 'bounce') return undefined;

  try {
    const { data, debug = false } = parseComplaint(message);
    const context = { messageId: message.MessageId, debug };
    log.info(context, 'Sending complaint email through SES');
    const sesMessageId = await sendComplaintEmail(data, debug);
    // Record SES acceptance before sqs-consumer attempts deletion.
    acceptedComplaints?.set(message.MessageId, debug === 'bounce' ? 'bounce' : 'accepted');
    log.info({ ...context, sesMessageId }, 'SES accepted complaint email');
    if (debug === 'bounce') {
      log.info(context, 'Leaving bounce simulation message for SQS redrive');
      return undefined;
    }
  } catch (error) {
    log.error({ err: error, messageId: message.MessageId }, 'Failed to process complaint');
    throw error;
  }
  return message;
}

function createConsumer(queueUrl: string, log: FastifyBaseLogger, acceptedComplaints: AcceptedComplaints) {
  const consumer = Consumer.create({
    queueUrl,
    sqs,
    batchSize: 1,
    waitTimeSeconds: 20,
    visibilityTimeout: 60,
    pollingWaitTimeMs: 5_000,
    authenticationErrorTimeout: 5_000,
    pollingCompleteWaitTimeMs: 45_000,
    strictReturn: true,
    handleMessage: (message) => processComplaintMessage(message, log, acceptedComplaints),
  });
  consumer.on('message_processed', (message) => {
    log.info({ messageId: message.MessageId }, 'SQS acknowledged complaint message');
  });
  consumer.on('stopped', () => {
    log.info('Complaint queue worker stopped');
  });
  consumer.on('started', () => {
    log.info('Complaint queue worker started');
  });
  for (const event of ['error', 'processing_error', 'timeout_error'] as const) {
    consumer.on(event, (...[error, message]) => {
      log.error({ err: error, messageId: Array.isArray(message) ? undefined : message?.MessageId }, 'Complaint queue worker error');
    });
  }
  consumer.on('waiting_for_polling_to_complete_timeout_exceeded', () => {
    log.error('Complaint worker shutdown timed out');
  });
  return consumer;
}

// Explicit startup keeps route registration and tests free of background AWS calls.
export async function startComplaintWorkers(fastify: FastifyInstance) {
  const consumers: Consumer[] = [];
  let closing = false;
  fastify.addHook('onClose', async () => {
    closing = true;
    await Promise.all(
      consumers.map(
        (consumer) =>
          new Promise<void>((resolve) => {
            consumer.once('stopped', () => resolve());
            // Aborting would also cancel acknowledgements for messages already being processed.
            consumer.stop();
          }),
      ),
    );
  });

  const queueUrl = await getComplaintQueueUrl();
  if (closing) return consumers;

  const acceptedComplaints: AcceptedComplaints = new LRUCache({ max: 10_000 });
  const queueConsumers = [createConsumer(queueUrl, fastify.log, acceptedComplaints)];
  for (const consumer of queueConsumers) {
    consumer.start();
    consumers.push(consumer);
  }
  return consumers;
}
