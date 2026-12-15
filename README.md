# 🚌 Open Bus Backend

A backend service powering the Open-Bus platform.
Provides APIs for health checks, GitHub issue creation, and complaint submission.

## 📢 Get Involved

- 💬 For general help and system updates, join the Hasadna Slack: [#open-bus channel](https://join.slack.com/t/hasadna/shared_invite/zt-167h764cg-J18ZcY1odoitq978IyMMig)
- 🐞 Found a bug or have a feature request? [Open an issue](https://github.com/hasadna/open-bus-map-search/issues/new)
- 🤝 Want to contribute? See our [contributing guidelines](https://github.com/hasadna/open-bus-pipelines/blob/main/CONTRIBUTING.md)

## 📖 API Documentation

- 📄 Swagger UI (production): [https://open-bus-backend.k8s.hasadna.org.il/docs](https://open-bus-backend.k8s.hasadna.org.il/docs)
- 🖥️ Swagger UI (local): [http://localhost:3001/docs](http://localhost:3001/docs)

## 🔗 Related Projects

- [🗺️ Open Bus Map Search (Client App)](https://github.com/hasadna/open-bus-map-search) - [Live Website](https://open-bus-map-search.hasadna.org.il/dashboard)
- [📦 NPM Package](https://www.npmjs.com/package/@hasadna/open-bus-api-client)

## ⚙️ Installation

```bash
npm install
```

## 🌍 Environment Variables

Create a `.env` file:

```env
# Server Configuration
PORT=3001
HOST=0.0.0.0
NODE_ENV=development
LOG_LEVEL=info

# GitHub Configuration
GITHUB_TOKEN=your_github_token
GITHUB_OWNER=your_github_username
GITHUB_REPO=your_repository_name

# Complaint email delivery
AWS_REGION=us-east-1
# For local development; deployments can use an IAM role instead.
AWS_ACCESS_KEY_ID=your_access_key
AWS_SECRET_ACCESS_KEY=your_secret_key
SES_EMAIL=open_bus@your_verified_domain
SES_COMPLAINTS_EMAIL=complaints@domain
# Optional
# SES_CONFIGURATION_SET=complaints
```

## 🚀 Running the Server

### Development

```bash
npm run dev
```

### Production

```bash
npm run build
npm start
```

## 🧪 Testing

```bash
# Check TypeScript types
npm run typecheck

# Run all tests
npm test

# Run with coverage
npm run test:coverage

# Run lint checks
npm run test:lint

# Fix lint issues
npm run lint:fix
```

## 🐳 Running with Docker

1. **Build the image**

```bash
docker build -t open-bus-backend .
```

2. **Run the container**

Populate `.env` with your AWS and GitHub configuration, then pass it to the container at runtime:

```bash
docker run -it -p 3001:3001 \
  --env-file .env \
  -e NODE_ENV=production \
  -e LOG_LEVEL=info \
  open-bus-backend
```

## 🔗 API Endpoints

The default rate limit is 100 requests per minute across routes. `POST /issues/create` and `POST /complaints/send` each allow five requests per minute per IPv4 address or IPv6 /64 subnet. IP-based limits use the address of the direct connection to Fastify. Clients connecting through the same reverse proxy can therefore share an IP quota.

Each submission route also allows five validated requests per minute per supplied email address across IPs. Email quota keys are trimmed and matched case-insensitively. Submissions without an email use the IP limit. All limits are tracked per server instance. The `X-RateLimit-*` headers report the quota with the fewest remaining requests and use the later reset time if both quotas are tied. Excess requests return HTTP 429 with a `Retry-After` header.

### 🩺 Health Check

- `GET /` → Returns server status

### 🐞 GitHub Issues

- `POST /issues/create` → Create a new GitHub issue
  - **Required:** `title`, `contactName`, `description`, `environment`, `expectedBehavior`, `actualBehavior`, `reproducibility`
  - **Optional:** `contactEmail`, `publishContactEmail` (boolean, default `false`; the email is posted in the public issue only when `true`), `attachments[]` (array of URLs), `debugContext` (URL/context of the page the report was filed from)

### 📣 Complaints

Complaint data requires `firstName`, `lastName`, `email`, `mobile`, `eventHour`, `eventDate`, `details`, `title`, `transport`, and `subject`. `passport` is limited to 10 characters. Exactly one of `passport` or `id` must be non-empty. The unused identity may be omitted, null, or empty. Email is always required. If `bus` is provided, `bus.lineNumberText`, `bus.operator`, `bus.direction`, and `bus.raisingStation` are required. The line number must be non-empty, and each of the other three fields must contain a non-empty `dataText` and `dataCode`. `transport` and `subject` use `{ dataText, dataCode }` objects. `fromHour` and `toHour` are optional. Exactly one of `bus` or `train` is required. `details` is limited to 400 characters. Times use `HH:mm`; `eventDate` uses an ISO date-time. If `train` is provided, `trainType`, `startStation`, `destinationStation`, and `eventStation` are required; both stations must contain a non-empty `dataText` and `dataCode`. Train details accept `trainType` (`"1"` Israel Railways, `"2"` Jerusalem light rail, `"3"` Dankal), `startStation`, `destinationStation`, `eventStation` (`"start"` or `"destination"`), and `trainNumber`. Station fields use `{ dataText, dataCode }` objects. The former `requestSubject` and `taxi` fields are no longer part of the schema.

Complaint bodies accept optional `data.lang`: `he`, `en`, `ru`, or `ar` (Hebrew when omitted). Unsupported values return `400`. Complaint emails always use Hebrew labels and include the user's preferred language; submitted titles and descriptions are preserved as written. Complaint emails include HTML and plain-text versions.

- `POST /complaints/send` ? Requires a `idempotency-Key` UUID header and a validated complaint body. Enqueues the complaint in SQS and returns `202 { success: true, state: "PROCESSING", messageId }` once SQS accepts it. Returns `503` if enqueueing fails. The HTTP handler never calls SES. This replaces the synchronous `200 SENT` / `502 FAILED` delivery responses; there is no delivery-status endpoint.

Duplicate submissions share the enqueue result and return the same acceptance for up to one hour or 1,000 cached entries per server process. Identity uses the normalized UUID, email, and debug flag. Enqueue failures clear the cached attempt so callers can retry. This cache does not survive restarts or span server instances.

Server will be available at: [http://localhost:3001](http://localhost:3001)

### Complaint delivery workers

The server runs a long-polling worker using [`sqs-consumer`](https://bbc.github.io/sqs-consumer/), which handles polling, acknowledgements, message deletion, and shutdown:

1. `POST /complaints/send → complaints → server worker → SES target`.
2. After five receives without a successful deletion, SQS redrives the message to `complaints-dlq` for manual review.

The main worker sends from the verified `SES_EMAIL` identity to `SES_COMPLAINTS_EMAIL`, with the submitter as Reply-To. It deletes the SQS message only after SES returns a message ID. If SQS redelivers a message whose SES acceptance is still cached in the process, the worker retries deletion. Later bounces are not processed; there is no SNS subscription or webhook.

The application does not consume the DLQ or automatically notify users about its messages. This prevents a failed SQS deletion from causing a misleading failure notification after SES accepts a complaint. Set a CloudWatch alarm on `ApproximateNumberOfMessagesVisible` for the DLQ, assign an operator, and review messages promptly. The dev DLQ retains messages for 14 days; standard-queue retention is measured from the original enqueue time, so messages may have less time remaining after redrive. Production infrastructure must configure its own retention and alarm. SQS deletes messages when retention expires.

For each DLQ message, an authorized operator should inspect the message and its ID, check application logs for SES acceptance and deletion errors, and consult available SES delivery records or the recipient before deciding whether to resend or contact the submitter. Absence of an acceptance log does not prove SES rejected the email. Protect the complaint's personal information, and delete the DLQ message only after resolving it. Do not blindly redrive the queue; this can send duplicate complaints.

The worker receives one message per poll, using 20-second long polling and 60-second visibility, with five seconds between polling cycles. Each email send has a 15-second total deadline and uses up to five SDK attempts for retryable SES failures; an exhausted or timed-out target send is left for SQS redelivery. An uncertain send may already have been accepted, so retries can produce duplicates. SQS requests, retries, and deletion are managed by the SDK and `sqs-consumer`; authentication errors also pause polling for five seconds. Worker errors are logged. Successful handlers return the original message to acknowledge it; target-send failures throw. Shutdown stops new polling and waits up to 45 seconds for the final poll, active processing, and deletion, logging if this limit is exceeded. It does not abort SQS requests because that would also cancel acknowledgements. Registering routes alone does not start workers.

### AWS configuration and permissions

Use a verified `SES_EMAIL` identity and configure `SES_COMPLAINTS_EMAIL`. `SES_CONFIGURATION_SET` is optional. Region and credentials use the AWS SDK's normal configuration; deployments can use an IAM role. In the SES sandbox, real recipients must also be verified.

Use a valid complaint body and a verified SES sender for both debug modes. Both modes are available in production.

- `"debug": true` sends the complaint email directly to the submitted `data.email` and acknowledges the queue message after SES accepts it. Failed messages remain in the DLQ for review.
- `"debug": "bounce"` sends the complaint to `bounce@simulator.amazonses.com`. After SES accepts the request, the worker leaves the message unacknowledged and skips repeat sends while the acceptance is cached. After five receives, SQS moves the message to the DLQ for review.

The application identity requires `ses:SendEmail` for the configured identity (and configuration set, if used), plus `sqs:GetQueueUrl`, `sqs:GetQueueAttributes`, `sqs:SendMessage`, `sqs:ReceiveMessage`, and `sqs:DeleteMessage` for the complaint queues. Before deploying the backend, provision both queues and set the redrive policy on `complaints` to target `complaints-dlq` with `maxReceiveCount` set to 5. The backend looks up the queues by name in its configured AWS account and region and verifies the redrive policy at startup.

SQS provides at-least-once delivery. The acceptance cache holds up to 10,000 message IDs per process. Restarts, cache eviction, or redelivery to another instance can result in a duplicate target email. SQS redelivery after an uncertain SES outcome can also result in a duplicate email if SES accepted the original request before the response was lost. See [SQS visibility behavior](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html) and [SES sending behavior](https://docs.aws.amazon.com/ses/latest/dg/send-email-concepts-process.html).

### Deploying the queue-driven flow

For dev, [terraform/dev/main.tf](terraform/dev/main.tf) provisions the SQS queues and an IAM policy for the backend. Use a dedicated dev AWS account because the application uses the fixed queue names `complaints` and `complaints-dlq`.

Copy [terraform.tfvars.example](terraform/dev/terraform.tfvars.example) to `terraform/dev/terraform.tfvars` and fill in `aws_account_id` and `ses_identity`. Terraform also accepts `TF_VAR_*` variables exported in your shell. Configure AWS credentials through your shell environment or an AWS CLI profile.

```sh
npm run tf:init
npm run tf:up
npm run tf:down
```

Run `tf:init` before first use and after changing provider or backend settings. Use `tf:up` to provision or update the dev resources. Use `tf:down` to delete the dev queues, backend IAM user and access key, IAM policy, and SES configuration set stack while keeping the Mail Manager archive in Terraform state for the next `tf:up`. Terraform prompts for confirmation before making changes.

Use your dev account ID and an existing verified SES email address or domain. Terraform defaults to `us-east-1`. Set `aws_region` and `ses_configuration_set` as needed to match the backend. If either queue already exists, import it by queue URL into `aws_sqs_queue.complaints` or `aws_sqs_queue.complaints_dlq` before planning.

Terraform creates the `open-bus-backend-dev` IAM user, attaches the backend policy, and generates an access key. After applying, use the following outputs for `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, respectively.

```sh
terraform -chdir=terraform/dev output -raw backend_access_key_id
terraform -chdir=terraform/dev output -raw backend_secret_access_key
```

These commands print credentials. The secret is also stored in Terraform state, so restrict access to the state and keep credentials out of version control.

Leave `ses_configuration_set` unset to create a Mail Manager archive with six months of retention and link it to the `open-bus-backend-dev-archive` SES configuration set. If you added `ses_archive_arn` to your Terraform variables earlier, remove it. Terraform now returns the new archive ARN as an output.

After applying, set the backend's `SES_CONFIGURATION_SET` to the Terraform output `ses_configuration_set`. SES archives complaint emails sent with that configuration set, including debug messages. [SES email archiving](https://docs.aws.amazon.com/ses/latest/dg/eb-archiving.html)

1. Before starting workers, review both existing queues. The previous implementation retained queued complaints after sending emails, so blindly consuming the backlog can resend already delivered complaints. Resolve the backlog explicitly; this change never purges queues automatically. Old messages without a debug flag are treated as production messages, so historical debug submissions require particular care.
2. Grant the receive/delete IAM permissions above and deploy the server with its SES configuration. Update clients to treat `202 PROCESSING` as queue acceptance rather than completed delivery.
3. Stop all older instances that consume the DLQ before relying on manual review. Submit with `"debug": true` to verify queue acknowledgement, then submit with `"debug": "bounce"` to verify redrive and confirm the message remains in the DLQ without a failure notification.
4. Remove any existing SNS webhook subscription and unused SNS event publishing configuration. `/webhook/ses` and `/webhook/resend` are unavailable, and `SES_SNS_TOPIC_ARN` is no longer used. Retire old Resend credentials if still present.
5. Monitor application processing/deletion errors, queue age, and DLQ backlog. Configure an alarm and an owner for manual review before enabling the feature.
