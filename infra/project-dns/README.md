# Delegate an application zone

The company uses a public child zone at `apps.<company mail domain>`. Employee project stacks can publish names such as `game.apps.co.example.test`. The mail domain, owner portal and other sites stay outside the child zone. An app can still use its AWS HTTPS endpoint while delegation is pending.

## One-time operator installation

The factory runner cannot create a hosted zone, delegate NS records or install a second permissions boundary. Use a separately authorized operator role in the same AWS account for this installation only. Keep the runner and employee permissions boundaries intact. No employee needs access to the parent zone.

The operator needs permission to inspect the proposed public zones, create the child zone, tag it, and create **one NS record** in the existing parent zone. Limit incoming parent changes to `CREATE`, the exact normalized child name and record type `NS`. The operator also needs CloudFormation creation and readback for the application DNS stack, IAM creation, attachment, tagging and readback for the two exact objects under `/factory/<scope>/dns/`, and Route 53 change status. Use an assumed role. Keep AWS account IDs, operator identity, hosted zone IDs, records, credentials, configuration and receipts outside the repository. Route 53 charges for the zone and applicable queries.

Use the platform's Node version, `npm ci`, AWS CLI v2 and the reviewed release commit. Keep a mode-700 inventory directory and mode-600 inputs. Set `CONFIG` to a private JSON file like this synthetic example. Set `PROVENANCE` to a fresh release provenance file following [the example](../example-provenance.json), with the platform project ID, environment, source revision and no resource overrides. Set `INVENTORY` to the new directory.

```json
{
  "account": "111111111111",
  "region": "us-east-1",
  "operatorRole": "ApplicationDnsOperator",
  "parentZoneId": "ZEXAMPLE",
  "parentDomain": "example.test",
  "domain": "apps.co.example.test"
}
```

Choose the authoritative parent. If the company mail domain is itself delegated, use its zone ID and domain. The desired name must equal `apps.` followed by the hosted configuration's `mailDomain`. Keep other DNS writers idle for the short delegation window. Route 53 cannot lock a whole subtree between preflight and creation.

1. Run the tests and read-only plan from the platform root.

   ```sh
   node --test infra/project-dns/operator.test.mjs
   node infra/project-dns/operator.mjs plan "$CONFIG" "$PROVENANCE" "$INVENTORY"
   ```

   Review `plan.json`. Its CloudFormation template contains exactly a retained zone, a dedicated managed policy and a CloudFormation execution role using that same policy as its ceiling. `plan` verifies the AWS account and role, public parent delegation, conflicting or duplicate child records, covering wildcard names, intervening delegations, role and policy collisions, and complete pagination. A conflict stops the operation.

2. Only after explicit authorization for the DNS and IAM changes, run the activation phase.

   ```sh
   node infra/project-dns/operator.mjs activate "$CONFIG" "$PROVENANCE" "$INVENTORY"
   ```

   Activation rechecks ownership, creates a termination-protected stack, verifies the service role and policy document, and checks that the new zone contains only its default NS and SOA. The operator adds provenance to the exact new managed policy if CloudFormation did not tag it. The parent change is a single explicit `CREATE` with the four Route 53 nameservers and a 300-second TTL. No UPSERT, parent deletion, replacement, automatic rollback or update of a pre-existing DNS record is available. The separately journaled delegation cannot disappear during a stack rollback.

3. Verify delegation. Public resolver caches can delay this step.

   ```sh
   node infra/project-dns/operator.mjs verify "$CONFIG" "$PROVENANCE" "$INVENTORY"
   ```

   Require `INSYNC`, a matching parent record, public resolution and verified role permissions. The private `verified.json` contains the base `projectDns` settings to add to the factory-scoped [hosted release](../PORTABILITY.md) configuration. Leave this setting absent until verification passes. The worker must receive its DNS environment through a platform release. Keep all receipts.

## What employees can change

Use [direct DNS](../DELIVERY.md#optional-dns-and-https) on the employee task role for the delegated application zone. Before rollout, check the child-zone inventory, set `projectDns.protectedRecords` to all protected names and verify the [worker boundary](../WORKER-BOUNDARY.md). Protect the parent delegation, apex, validation records and existing names. Employees can select new names below the child zone and manage their own records. Neither direct mode grants permission to pass the legacy DNS role or change its stacks.

For a custom HTTPS name backed by a team-owned public Lambda URL, see [Optional mapped application HTTPS](HTTPS.md). The DNS operator can install this after verifying the zone and wildcard certificate.

### Legacy installations without either direct DNS setting

The stack exposes `ZoneId`, `Domain` and `ServiceRoleArn`. The employee IAM policy constrains the role to CloudFormation and controls the DNS stack namespace, resource types and role ARN. Keep `iam:PassRole` for this role out of other workloads. [CloudFormation retains a passed role on its stack](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html). Restrict updates, deletion and change sets on those stacks as carefully as creation.

The role trusts only the CloudFormation service. The trust also checks the AWS account and DNS stack ARN when AWS supplies those fields. Ordinary stack calls do not guarantee the same source context as StackSets. The independent DNS-only permissions ceiling permits status checks, child-zone reads and changes to A, AAAA, CNAME, TXT and CAA records below the child apex. The apex, NS, SOA, DS, escaped wildcard records and names beginning with an underscore such as certificate validation records are excluded. Employees share this scope, so check project ownership before editing existing child records.

Use `AWS::Route53::RecordSet` with the exact `HostedZoneId` in a dedicated stack named with `PEROTTINO_PROJECT_DNS_STACK_PREFIX`. Supply `PEROTTINO_PROJECT_DNS_ROLE_ARN`, the standard project tags and `--resource-types AWS::Route53::RecordSet` on create and update. Check for active DNS stacks before migrating. CloudFormation retains service-role access, so enabling direct mode requires reviewing and resolving these stacks first. DNS alone does not provision HTTPS. Verify the TLS certificate, endpoint, expected content and private paths before advertising a hostname.

## Interruptions and recovery

Rerun with the original inventory. Once a stack intent exists, activation only reconciles that stack's identity, installation nonce, tags and state. A timed-out parent request that lacks a change receipt requires an operator to reconcile the original AWS event. Keep unknown outcomes on hold. Do not retry under a new inventory, adopt existing DNS records or turn a conflict into an update. A partial installation can accrue charges. Retire only after an approved inventory of the exact owned resources. Remove or redirect the parent delegation and confirm propagation before retiring an authoritative child zone.
