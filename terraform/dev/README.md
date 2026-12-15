# Complaint infrastructure for development

Run all commands from `terraform/dev`. Both setups provision the `complaints`
SQS queue and its dead-letter queue, `complaints-dlq`. Terraform keeps AWS dev
and Floci in separate workspaces.

| Target          | Terraform workspace            | Email                                                     |
| --------------- | ------------------------------ | --------------------------------------------------------- |
| AWS dev account | `default` for a new deployment | Amazon SES with a verified sender and a configuration set |
| Floci           | `floci`                        | Local SES sender and captured messages                    |

Both setups require Terraform 1.5 or later. The backend's complaint submission
endpoint currently returns HTTP 501.

## AWS dev account

1. Configure AWS credentials for the dedicated dev account. The SES sender
   address or domain must already be verified in the target region.
2. Copy [terraform.tfvars.example](terraform.tfvars.example) to
   `terraform.tfvars`. Set `aws_account_id` and `ses_identity`. Set
   `aws_region` if the verified identity is outside `us-east-1`.
3. Run the commands below. If you already have AWS dev state in a different
   workspace, select that workspace in place of `default`.

```sh
terraform init
terraform workspace select default
terraform plan
terraform apply
```

Terraform creates the backend IAM credentials. It also creates an SES
configuration set with Mail Manager archiving. For a new deployment that
uses an existing configuration set, set `ses_configuration_set` in
`terraform.tfvars` before the first apply.

If this workspace already manages an archive, Terraform blocks a plan that
would destroy it. Before switching to an existing configuration set,
transfer management of the archive to a separate Terraform state or
explicitly retain it outside Terraform. Keep the archive available for
previously stored mail, then review the plan for the configuration-set switch.

Use the Terraform outputs `backend_access_key_id`,
`backend_secret_access_key`, and `ses_configuration_set` for the backend's
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `SES_CONFIGURATION_SET`.
Use the same AWS region as Terraform.

## Local Floci

Start Floci with Docker Compose and wait for `Ready.` in the logs. Press
Ctrl+C to exit the log stream.

```sh
docker compose up -d floci
docker compose logs -f floci
```

Initialize Terraform and apply in the `floci` workspace.

```sh
terraform init
terraform workspace select -or-create floci
terraform apply '-var=aws_account_id=000000000000' '-var=aws_region=us-east-1' '-var=ses_identity=complaints@example.com'
```

Terraform verifies the local SES sender `complaints@example.com`. Configure your AWS CLI or SDK with
`http://127.0.0.1:4566`, region `us-east-1`, and `test` for both the access key
ID and secret access key. Captured email is available at
[the Floci mailbox](http://127.0.0.1:4566/_aws/ses).

For local email, leave `SES_CONFIGURATION_SET` unset.

Run `docker compose stop floci` from `terraform/dev` to stop the emulator.
Floci keeps resources and email in memory. After restarting it, run the same
`terraform apply` command to recreate the resources.
