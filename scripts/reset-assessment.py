#!/usr/bin/env python3
"""Plan or apply a clean slate to the company data of one dedicated, email-enabled assessment.

The default operation inventories the target. It does not stop employees, invoke agents,
change infrastructure, read secrets or retain copies of company messages or files.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import runpy
import tempfile
import time

retire = runpy.run_path(str(Path(__file__).with_name("retire-workforce.py")))
Retirement, require, key = (retire[name] for name in ("Retirement", "require", "key"))
CONTROL = retire["CONTROL"]
RESET = "ASSESSMENT_RESET"
MARKER = retire["MARKER"]


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def target(pk, sk):
    if pk == CONTROL:
        if sk in {"COMPANY", MARKER, RESET} or sk.startswith(("CF#", "OWNER#", "LOST#")):
            return False
        if sk in {"CHIEF_EXECUTIVE", "SEATS"} or sk.startswith(("RUN#", "WAIT#", "RETIREMENT#")):
            return True
    elif pk == "COMPANY#GATE" and sk == "STATE":
        return False
    elif pk == "V2#settings" and (sk == "company" or sk.startswith("role#")):
        return False
    elif pk in {"V2#governance:policy", "V2#billing:readers"} and sk in {"company", "owner"}:
        return False
    elif pk in {"DIRECTORY", "FACTORY#ROSTER"} or pk.startswith(("V2#", "AGENT#")):
        return True
    raise RuntimeError("Unrecognized state-table partition or factory control; review the inventory.")


def subset_or_exact(original, current, resumed):
    """Only a reset already marked in DynamoDB can have removed some planned records."""
    previous = {tuple(row) for row in original}
    remaining = {tuple(row) for row in current}
    return remaining <= previous if resumed else remaining == previous


def private_file(path, data):
    with open(path,"x", encoding="utf-8", opener=lambda p,f: os.open(p,f,0o600)) as out:
        json.dump(data, out, sort_keys=True, separators=(",", ":"))
        out.write("\n")


class Assessment(Retirement):
    def __init__(self, args):
        super().__init__(args)
        self.account = args.account
        mail = self.aws("cloudformation", "describe-stacks", "--stack-name", args.mail_stack)["Stacks"][0]
        self.mail_stack = mail["StackId"]
        require(self.mail_stack != self.stack and self.mail_stack.split(":")[3:5] == [self.region, self.account],
                "Unexpected mail stack.")
        params = {p["ParameterKey"]:p.get("ParameterValue") for p in mail.get("Parameters", [])}
        require(params.get("StateTableName") == self.table and mail["StackStatus"] in
                ("CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"), "Mail stack is not bound to this company's state table.")
        def resources(stack):
            return {r["LogicalResourceId"]:r for r in self.aws("cloudformation", "list-stack-resources",
                        "--stack-name", stack)["StackResourceSummaries"] if r["ResourceStatus"] != "DELETE_COMPLETE"}
        hosted, mailing = resources(self.stack), resources(self.mail_stack)
        def physical(rows, lid, kind):
            record=rows[lid]
            require(record["ResourceType"]==kind, "Missing expected stack-owned resource.")
            return record["PhysicalResourceId"]
        self.bucket = physical(hosted,"CorporateFiles","AWS::S3::Bucket")
        self.raw_bucket = physical(mailing,"RawMail","AWS::S3::Bucket") if "RawMail" in mailing else None
        self.receipt = None
        if self.raw_bucket:
            rule_name = ("co-"+params["ProjectScope"]+"-mail" if params["ExistingDeployment"]=="true"
                         else params["ResourceNamePrefix"]+"-mail-receipt")
            self.receipt = {"set":params["ActiveReceiptRuleSet"], "name":rule_name, "domain":params["MailDomain"],
                            "action":{"S3Action":{"BucketName":self.raw_bucket, "ObjectKeyPrefix":"incoming/",
                                                 "TopicArn":physical(mailing,"Topic","AWS::SNS::Topic")}}}
        self.queue = physical(mailing,"Failures","AWS::SQS::Queue")
        clock = physical(mailing,"OutboxClock","AWS::Events::Rule")
        sender = physical(mailing,"Sender","AWS::Lambda::Function")
        partition = self.mail_stack.split(":")[1]
        self.clock = {"name":clock, "bus":"default", "arn":f"arn:{partition}:events:{self.region}:{self.account}:rule/{clock}",
                      "targetId":"mail-outbox", "targetArn":f"arn:{partition}:lambda:{self.region}:{self.account}:function:{sender}"}
        self.functions = sorted(r["PhysicalResourceId"] for group in (hosted,mailing)
                                for r in group.values() if r["ResourceType"]=="AWS::Lambda::Function")
        for lid in ("MailFunction","Sender"):
            name=physical(mailing,lid,"AWS::Lambda::Function")
            bound=self.aws("lambda","get-function-configuration","--function-name",name,
                           "--query","Environment.Variables.PEROTTINO_STATE_TABLE")
            require(bound==self.table, "Mail Lambda state table mismatch.")
        self.binding = {"account":self.account, "region":self.region, "hosted":self.stack,
                        "mail":self.mail_stack, "table":self.table, "cluster":self.cluster,
                        "files":self.bucket,"mailDlq":self.queue,"functions":self.functions,
                        "tableId":self.aws("dynamodb","describe-table","--table-name",self.table)["Table"]["TableId"]}
        if self.raw_bucket:
            self.binding.update(rawMail=self.raw_bucket, receipt=self.receipt)
        for bucket in (self.bucket, self.raw_bucket):
            if bucket:
                require(self.aws("s3api","get-bucket-versioning","--bucket",bucket,
                                 "--expected-bucket-owner",self.account).get("Status")=="Enabled", "Versioning must be enabled.")

    def enumerate_table(self):
        rows=[]
        start=None
        while True:
            args=["dynamodb","scan","--table-name",self.table,"--consistent-read","--no-paginate"]
            if start: args += ["--exclusive-start-key",json.dumps(start)]
            page=self.aws(*args)
            for row in page["Items"]:
                pk,sk=row["pk"]["S"],row["sk"]["S"]
                if target(pk,sk):
                    # Hash content so modifying an existing key also invalidates the plan. No bodies are saved.
                    rows.append([pk,sk,digest(row)])
            start=page.get("LastEvaluatedKey")
            if not start: return sorted(rows)

    def bucket_inventory(self,bucket):
        versioned=self.aws("s3api","list-object-versions","--bucket",bucket,"--expected-bucket-owner",self.account)
        uploads=self.aws("s3api","list-multipart-uploads","--bucket",bucket,"--expected-bucket-owner",self.account)
        versions=sorted([o["Key"],o["VersionId"],kind] for kind in ("Versions","DeleteMarkers") for o in versioned.get(kind) or [])
        parts=sorted([o["Key"],o["UploadId"]] for o in uploads.get("Uploads") or [])
        return versions,parts

    def inventory(self):
        versions,uploads = self.bucket_inventory(self.bucket)
        items = {"tableRows":self.enumerate_table(), "versions":versions, "uploads":uploads}
        if self.raw_bucket:
            items["rawMailVersions"],items["rawMailUploads"] = self.bucket_inventory(self.raw_bucket)
        return items

    def queue_size(self):
        names=["ApproximateNumberOfMessages","ApproximateNumberOfMessagesNotVisible","ApproximateNumberOfMessagesDelayed"]
        attrs=self.aws("sqs","get-queue-attributes","--queue-url",self.queue,"--attribute-names",*names)["Attributes"]
        return {name:int(attrs[name]) for name in names}

    def concurrency(self, name):
        return self.aws("lambda","get-function-concurrency","--function-name",name).get("ReservedConcurrentExecutions")

    def clock_state(self):
        clock = self.clock
        bus = ["--event-bus-name",clock["bus"]]
        rule = self.aws("events","describe-rule","--name",clock["name"],*bus)
        result = self.aws("events","list-targets-by-rule","--rule",clock["name"],*bus)
        targets = result.get("Targets",[])
        require(rule.get("Arn")==clock["arn"] and rule.get("Name")==clock["name"]
                and rule.get("EventBusName", "default")==clock["bus"] and not rule.get("ManagedBy")
                and rule.get("ScheduleExpression")=="rate(1 minute)" and not rule.get("EventPattern")
                and rule.get("State") in ("ENABLED","DISABLED"), "Mail outbox rule or schedule changed.")
        require(len(targets)==1 and not result.get("NextToken") and targets[0].get("Id")==clock["targetId"]
                and targets[0].get("Arn")==clock["targetArn"] and isinstance(targets[0].get("Input"),str)
                and json.loads(targets[0]["Input"])=={"operation":"dispatch"}, "Mail outbox rule target changed.")
        return rule["State"]

    def set_clock(self, state):
        op = "enable-rule" if state=="ENABLED" else "disable-rule"
        self.aws("events",op,"--name",self.clock["name"],"--event-bus-name",self.clock["bus"])
        for _ in range(15):
            if self.clock_state()==state:
                return
            time.sleep(2)
        raise RuntimeError("Mail outbox clock state change was not confirmed.")

    def receipt_rule(self):
        binding=self.receipt
        rule=self.aws("ses","describe-receipt-rule","--rule-set-name",binding["set"],"--rule-name",binding["name"]).get("Rule",{})
        require(rule.get("Name")==binding["name"] and rule.get("Recipients")==[binding["domain"]]
                and rule.get("Actions")==[binding["action"]] and rule.get("ScanEnabled") is True
                and isinstance(rule.get("Enabled"),bool), "Mail receipt rule or destination changed.")
        return rule

    def set_receiving(self,original,enabled):
        rule=self.receipt_rule()
        require({**rule,"Enabled":original["Enabled"]}==original,"Mail receipt rule changed since planning.")
        if rule["Enabled"]==enabled: return
        require(original["Enabled"],"Mail receipt rule was enabled independently.")
        self.aws("ses","update-receipt-rule","--rule-set-name",self.receipt["set"],"--rule",json.dumps({**rule,"Enabled":enabled}))
        for _ in range(15):
            if self.receipt_rule()=={**original,"Enabled":enabled}: return
            time.sleep(2)
        raise RuntimeError("Mail receipt rule state change was not confirmed.")

    def plan(self):
        company=self.item(CONTROL,"COMPANY","stackId,suspended,#v",{"#v":"version"})
        require(company.get("stackId",{}).get("S")==self.stack,"Company ownership mismatch.")
        return {"schema":2, "binding":self.binding,"companyVersion":company["version"],
                "suspended":company.get("suspended",{}).get("BOOL",False),
                "outboxClock":{**self.clock,"state":self.clock_state()},
                **({"receiptRule":self.receipt_rule()} if self.receipt else {}),
                "concurrency":{name:self.concurrency(name) for name in self.functions},
                "inventory":self.inventory(),"mailDlq":self.queue_size()}

    def validate_plan(self, plan, approval):
        require(plan.get("schema") in (1,2) and plan.get("binding")==self.binding and digest(plan)==approval,
                "Manifest checksum or bound resources do not match.")
        if plan["schema"]==2:
            saved = plan.get("outboxClock",{})
            require(saved.get("state") in ("ENABLED","DISABLED") and saved=={**self.clock,"state":saved["state"]},
                    "Mail outbox rule binding changed.")
        if self.receipt:
            rule = plan.get("receiptRule",{})
            require(isinstance(rule.get("Enabled"),bool)
                    and {**self.receipt_rule(),"Enabled":rule["Enabled"]}==rule, "Mail receipt rule binding changed.")
        require(set(plan["concurrency"])==set(self.functions),"Writer inventory changed.")
        require(plan["suspended"],"This was an online estimate. Pause the company and save a fresh plan.")
        self.drained()
        require(plan["companyVersion"]==self.version,"Company version changed since planning.")

    def prepare(self,plan,approval,path):
        self.validate_plan(plan,approval)
        require(plan["schema"]==2,"Save a new manifest with the mail outbox clock before preparation.")
        require(not path.exists(),"Refusing to overwrite an existing private manifest.")
        status=self.item(CONTROL,RESET,"#s",{"#s":"status"})
        require(status.get("status",{}).get("S")!="deleting","Resume the existing deletion instead.")
        try:
            self.freeze(plan)
            fresh=self.plan()
            require(fresh["companyVersion"]==self.version,"Company changed during preparation.")
            fresh["concurrency"]=plan["concurrency"]
            fresh["outboxClock"]=plan["outboxClock"]
            if self.receipt: fresh["receiptRule"]=plan["receiptRule"]
            private_file(path,fresh)
        except BaseException:
            self.restore(plan)
            raise
        return fresh

    def restore_preparation(self,plan,approval):
        self.validate_plan(plan,approval)
        status=self.item(CONTROL,RESET,"#s",{"#s":"status"})
        require(status.get("status",{}).get("S")!="deleting","A deletion has started. Resume it before restoring traffic.")
        self.restore(plan)

    def restore(self,plan):
        for name,n in plan["concurrency"].items():
            if self.concurrency(name)==n:continue
            require(self.concurrency(name)==0,"Lambda reservation changed independently.")
            if n is None: self.aws("lambda","delete-function-concurrency","--function-name",name)
            else: self.aws("lambda","put-function-concurrency","--function-name",name,"--reserved-concurrent-executions",str(n))
        require(all(self.concurrency(name)==n for name,n in plan["concurrency"].items()),"Traffic restoration incomplete.")
        if plan["schema"]==2:
            state = self.clock_state()
            original = plan["outboxClock"]["state"]
            if state!=original:
                require(original=="ENABLED","Mail outbox clock was enabled independently.")
                self.set_clock("ENABLED")
        if self.receipt: self.set_receiving(plan["receiptRule"],plan["receiptRule"]["Enabled"])

    def freeze(self,plan):
        if self.receipt: self.set_receiving(plan["receiptRule"],False)
        state = self.clock_state()
        if plan["schema"]==1:
            require(state=="DISABLED","Resuming a legacy deletion requires its operator to hold the mail outbox clock disabled.")
        else:
            original = plan["outboxClock"]["state"]
            require(state in (original,"DISABLED"),"Mail outbox clock changed independently.")
            if state=="ENABLED":
                self.set_clock("DISABLED")
            # EventBridge documents eventual propagation. Let a final tick reach the still-available sender.
            # Repeat this wait after an interrupted preparation where the clock was already disabled.
            if original=="ENABLED" and any(self.concurrency(name)!=0 for name in self.functions):
                time.sleep(65)
        require(self.clock_state()=="DISABLED","Mail outbox clock is still active.")
        timeout=0
        for name in self.functions:
            current=self.concurrency(name)
            require(current in (0,plan["concurrency"][name]), "Lambda concurrency drift; review again.")
            if current!=0:self.aws("lambda","put-function-concurrency","--function-name",name,"--reserved-concurrent-executions","0")
            timeout=max(timeout,self.aws("lambda","get-function-configuration","--function-name",name,"--query","Timeout"))
        require(all(self.concurrency(name)==0 for name in self.functions),"Ingress or a writer still has concurrency.")
        # A reservation of zero rejects new invocations; it does not interrupt an invocation already running.
        time.sleep(timeout+5)

    def delete_objects(self,items):
        self.delete_bucket_objects(self.bucket,items["versions"],items["uploads"])
        if self.raw_bucket:
            self.delete_bucket_objects(self.raw_bucket,items["rawMailVersions"],items["rawMailUploads"])

    def delete_bucket_objects(self,bucket,versions,uploads):
        for i in range(0,len(versions),500):
            objects=[{"Key":k,"VersionId":v} for k,v,_kind in versions[i:i+500]]
            # Pass an exact version on every deletion, including explicit delete markers.
            with tempfile.NamedTemporaryFile(mode="w",encoding="utf-8") as batch:
                json.dump({"Objects":objects,"Quiet":True},batch);batch.flush()
                response=self.aws("s3api","delete-objects","--bucket",bucket,"--expected-bucket-owner",self.account,
                                  "--delete","file://"+batch.name)
            require(not response.get("Errors"),"One or more object versions could not be deleted.")
        for name,uid in uploads:
            self.aws("s3api","abort-multipart-upload","--bucket",bucket,"--expected-bucket-owner",self.account,
                     "--key",name,"--upload-id",uid)

    def apply(self,plan,approval):
        self.validate_plan(plan,approval)
        status=self.item(CONTROL,RESET,"planDigest,#s",{"#s":"status"})
        same=status.get("planDigest",{}).get("S")==approval
        if same and status.get("status")=={"S":"completed"}:
            require(not sum(self.queue_size().values()) and not any(self.inventory().values()),
                    "New data arrived after the completed reset; review a new plan.")
            self.restore(plan)
            require(not sum(self.queue_size().values()) and not any(self.inventory().values()),
                    "New data arrived after the completed reset; review a new plan.")
            return {"verified":True,"planDigest":approval,"alreadyCompleted":True}
        require(same or status.get("status",{}).get("S") in (None,"completed"),"Finish the previous reset using its sealed plan.")
        require(plan["schema"]==2 or (same and status.get("status")=={"S":"deleting"}),
                "Save a new manifest with the mail outbox clock before starting deletion.")
        destructive_started=same
        try:
            self.freeze(plan)
            self.drained()
            require(plan["companyVersion"]==self.version,"Company activation changed during quiescence.")
            current=self.inventory()
            require(all(subset_or_exact(plan["inventory"][k],rows,same) for k,rows in current.items()),
                    "Target data changed. Save and review a fresh, drained manifest.")
            queued=self.queue_size()
            require(all(queued[k]<=plan["mailDlq"][k] for k in queued),"DLQ changed; review a fresh manifest.")
            if not same:
                row={**key(CONTROL,RESET),"planDigest":{"S":approval},"status":{"S":"deleting"}}
                # Once submitted, a lost response can mean the marker committed. Reconcile before reopening traffic.
                destructive_started=True
                self.checked([{"Put":{"TableName":self.table,"Item":row,"ConditionExpression":
                    "attribute_not_exists(pk) OR #s=:done","ExpressionAttributeNames":{"#s":"status"},
                    "ExpressionAttributeValues":{":done":{"S":"completed"}}}}])
            # Batches are fenced against company activation or a deployment changing the company version.
            self.delete_objects(current)
            for i in range(0,len(current["tableRows"]),50):
                self.checked([{"Delete":{"TableName":self.table,"Key":key(pk,sk)}} for pk,sk,_ in current["tableRows"][i:i+50]])
            if sum(plan["mailDlq"].values()):
                if sum(queued.values()):
                    self.aws("sqs","purge-queue","--queue-url",self.queue)
                time.sleep(65)   # SQS documents up to 60 seconds for a purge.
            require(not sum(self.queue_size().values()) and not any(self.inventory().values()),
                    "Assessment data remains; resume the same sealed plan.")
            self.drained()
            marker={**key(CONTROL,MARKER),"stackId":{"S":self.stack},"retiredAt":{"S":datetime.datetime.now(datetime.timezone.utc).isoformat()},"planDigest":{"S":approval},"originalProfiles":
                    {"N":str(sum(pk=="DIRECTORY" for pk,_,_ in plan["inventory"]["tableRows"]))}}
            self.checked([{"Put":{"TableName":self.table,"Item":marker}},
                          {"Update":{"TableName":self.table,"Key":key(CONTROL,RESET),"UpdateExpression":"SET #s = :done",
                           "ConditionExpression":"planDigest=:hash","ExpressionAttributeNames":{"#s":"status"},
                           "ExpressionAttributeValues":{":done":{"S":"completed"},":hash":{"S":approval}}}}])
        except BaseException:
            # After any data change, keep the exact writer set stopped. A retry revalidates every remaining target.
            if not destructive_started:self.restore(plan)
            raise
        self.restore(plan)
        return {"verified":True,"planDigest":approval,"suspended":True,"remainingRows":0,"remainingVersions":0,"dlq":0}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    for key_name in ("region","account","stack","mail-stack"):parser.add_argument("--"+key_name,required=True)
    group=parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--plan",type=Path,help="Write a new private manifest. An active company yields an estimate only.")
    group.add_argument("--apply",type=Path,help="Apply or resume this sealed, suspended-company manifest.")
    group.add_argument("--quiesce",type=Path,help="Temporarily stop writers for a consistent second inventory.")
    group.add_argument("--restore-traffic",type=Path,help="Cancel a preparation before deletion and restore concurrency.")
    parser.add_argument("--save-plan",type=Path,help="New private manifest destination when using --quiesce")
    parser.add_argument("--confirm",help="Exact SHA-256 of the input manifest")

    args=parser.parse_args()
    require(bool(args.save_plan)==bool(args.quiesce),"--quiesce requires --save-plan and vice versa.")
    operation=Assessment(args)
    if args.plan or args.quiesce:
        if args.plan:
            plan=operation.plan()
            private_file(args.plan,plan)
        else:
            plan=operation.prepare(json.loads(args.quiesce.read_text()),args.confirm,args.save_plan)
        print(json.dumps({"digest":digest(plan),"suspended":plan["suspended"],"targetCounts":
              {group:len(items) for group,items in plan["inventory"].items()},"mailDlq":plan["mailDlq"]}))
    elif args.restore_traffic:
        operation.restore_preparation(json.loads(args.restore_traffic.read_text()),args.confirm)
        print(json.dumps({"restored":True}))
    else:
        print(json.dumps(operation.apply(json.loads(args.apply.read_text()),args.confirm)))

if __name__ == "__main__":
    main()
