# Tofu's Nuon wrapper module

Installs one vendor release in the customer's AWS account, in two parts:

1. `aws_iam_role.reader`: a role the vendor's status job assumes with the external id. It trusts the vendor's account
   root narrowed to `reader_principal` by `aws:PrincipalArn`, so a re-created job role still reads. It may read only
   this stack and the stacks nested in it, and call `sso:ListInstances` to find the AWS access portal.
2. `aws_cloudformation_stack.release`: the release at `template_url`, byte for byte, with `parameters`. It waits for
   the reader and goes before it.

CloudFormation gives up at 50 minutes, Terraform at 55, Nuon's deploy at 60 (Nuon's limit).

| Input | What it is |
|---|---|
| `template_url` | the release in the vendor's S3 bucket; the bucket policy must admit the customer's account |
| `parameters` | the release's parameters, a map of strings (or the same map as JSON text, as Nuon passes inputs) |
| `stack_name` | the stack's name; the reader is `<stack_name>-reader` |
| `reader_principal` | the vendor's status job role ARN |
| `external_id` | what the job presents when it assumes the reader |
| `region` | the stack's Region |

Outputs: `reader_role_arn`, `stack_id`, `stack_outputs`. Everything it makes is tagged `tofu-demo = nuon-wrapper`.
