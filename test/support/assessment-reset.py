"""Exercise the operator flow with deterministic service controls or disposable S3/DynamoDB."""
import copy
import json
import os
import pathlib
import runpy
import subprocess
import sys
import tempfile
import uuid
from unittest.mock import patch

mod=runpy.run_path("scripts/reset-assessment.py")
Assessment,digest,target,key=(mod[k] for k in ("Assessment","digest","target","key"))
scope_digest=mod["scope_digest"]

def refusal(work):
    try: work()
    except RuntimeError: return
    raise AssertionError("Expected refusal")

class Fake(Assessment):
    def __init__(self):
        self.version={"N":"4"}
        self.table,self.stack="synthetic","example-stack"
        self.raw_bucket=self.receipt=None
        self.functions=["web","sender"]
        self.binding={"hosted":self.stack,"functions":self.functions}
        self.limits={"web":None,"sender":2}
        self.clock={"name":"outbox","arn":"arn:aws:events:us-east-1:123456789012:rule/outbox","bus":"default",
                    "targetId":"mail-outbox","targetArn":"arn:aws:lambda:us-east-1:123456789012:function:sender"}
        self.rule={"Name":"outbox","Arn":self.clock["arn"],"EventBusName":"default","State":"ENABLED","ScheduleExpression":"rate(1 minute)"}
        self.clock_targets=[{"Id":"mail-outbox","Arn":self.clock["targetArn"],"Input":'{"operation": "dispatch"}'}]
        self.mutations=[]
        self.items={"tableRows":[["DIRECTORY","AGENT#ceo","digest-1"],["V2#mail-messages","item","digest-2"]],"versions":[["a","1","Versions"]],"uploads":[]}
        self.state={}
        self.marker=None
        self.fail_delete=False
        self.suspended=True
        self.project_scope="synthetic-dev"
        self.mail_stack="synthetic-mail"
        self.environment="dev"
        self.queued=0

    def enable_raw_mail(self,bucket):
        self.raw_bucket=bucket
        self.receipt={"set":"receiving","name":"company","domain":"example.test","action":{"S3Action":{
            "BucketName":bucket,"ObjectKeyPrefix":"incoming/","TopicArn":"arn:aws:sns:us-east-1:123456789012:inbound"}}}
        self.binding.update(rawMail=bucket,receipt=self.receipt)
        self.receipt_config={"Name":"company","Enabled":True,"ScanEnabled":True,"TlsPolicy":"Optional",
                             "Recipients":["example.test"],"Actions":[copy.deepcopy(self.receipt["action"])]}
        self.items.update(rawMailVersions=[["incoming/msg","original","Versions"]],rawMailUploads=[])
    def item(self,pk,sk,projection,names=None):
        if sk=="COMPANY":return {"version":self.version,"stackId":{"S":self.stack},"suspended":{"BOOL":self.suspended}}
        return self.state
    def drained(self):
        if not self.suspended:raise RuntimeError("active")
    def inventory(self):return copy.deepcopy(self.items)
    def queue_size(self):return {"count":self.queued}
    def recheck_binding(self):self.check_assessment()
    def concurrency(self,n):return self.limits[n]
    def aws(self,*a):
        service,op=a[:2]
        if service=="cloudformation":
            assert a[:3]==("cloudformation","describe-stacks","--stack-name") and a[3] in (self.stack,self.mail_stack)
            return {"Stacks":[{"StackId":a[3],"StackStatus":"UPDATE_COMPLETE","Tags":[{"Key":"factory:s","Value":"synthetic-dev"},
                                       {"Key":"perottino:assessment","Value":"synthetic-dev"},
                                       {"Key":"factory:environment","Value":self.environment}]}]}
        if service=="sqs":
            assert a==("sqs","purge-queue","--queue-url",self.queue)
            self.mutations.append((op,self.queue))
            self.queued=0
            return {}
        if service=="ses":
            assert a[2:4]==("--rule-set-name","receiving")
            if op=="describe-receipt-rule":
                assert a[4:]==("--rule-name","company")
                return {"Rule":copy.deepcopy(self.receipt_config)}
            assert op=="update-receipt-rule" and a[4]=="--rule"
            self.receipt_config=json.loads(a[5])
            self.mutations.append((op,self.receipt_config["Enabled"]))
            return {}
        if service=="events":
            assert a[3]=="outbox" and a[4:]==("--event-bus-name","default")
            if op=="describe-rule":return dict(self.rule)
            if op=="list-targets-by-rule":return {"Targets":self.clock_targets}
            assert op in ("enable-rule","disable-rule")
            self.mutations.append((op,"outbox"))
            self.rule["State"]="ENABLED" if op=="enable-rule" else "DISABLED"
            return {}
        assert service=="lambda"
        name=a[a.index("--function-name")+1]
        if op=="get-function-configuration":return 0
        self.mutations.append((op,name))
        if op=="delete-function-concurrency":self.limits[name]=None
        elif op=="put-function-concurrency":self.limits[name]=int(a[-1])
        else:raise AssertionError(a[:2])
    def delete_objects(self,items):
        self.items["versions"].clear()
        if self.fail_delete:raise RuntimeError("operation interrupted")
        if self.raw_bucket: self.items["rawMailVersions"].clear()
    def checked(self,actions):
        self.drained()
        for op in actions:
            if "Delete" in op:
                addr=op["Delete"]["Key"]
                self.items["tableRows"]=[i for i in self.items["tableRows"] if i[:2]!=[addr["pk"]["S"],addr["sk"]["S"]]]
            elif "Put" in op:
                row=op["Put"]["Item"]
                if row["sk"]["S"]==mod["RESET"]: self.state=row
                elif row["sk"]["S"]==mod["MARKER"]: self.marker=row
                else:raise AssertionError(row)
            else:self.state["status"]={"S":"completed"}

def guards():
    for pk,sk in [("FACTORY#CONTROL","LOST#task"),("FACTORY#CONTROL","CF#release"),("FACTORY#CONTROL","OWNER#commission"),("COMPANY#GATE","STATE"),
                    ("V2#billing:model-rates","model#day"),("V2#billing:model-rate-requests","edit"),
                    ("V2#settings","company"),("V2#settings","role#cto"),("V2#governance:policy","company"),
                    ("V2#mail-references","owner-direct-v1")]:
        assert not target(pk,sk)
    for pk,sk in [("V2#mail-references","owner-seen#test"),("FACTORY#CONTROL","CHIEF_EXECUTIVE"),("V2#settings","employee#ceo"),("FACTORY#CONTROL","RETIREMENT#prior"),
                  ("FACTORY#ROSTER","HANDLE#mara"),("V2#billing:usage#run","day"),("V2#billing:usage-receipts#run#dev","call"),("V2#work-events","note"),("AGENT#ceo","TURN#1"),("V2#mail-inbox#e-old","queued")]:
        assert target(pk,sk)
    refusal(lambda:target("UNRELATED","STATE"))
    with patch("time.sleep"):
        op=Fake()
        before=op.plan();approval=digest(before)
        op.suspended=False;refusal(lambda:op.apply(before,approval));op.suspended=True
        refusal(lambda:op.apply(before,"wrong"))
        op.items["tableRows"][0][-1]="changed"
        refusal(lambda:op.apply(before,approval))
        assert op.limits=={"web":None,"sender":2} and op.state=={}
        # A crash during preparation may already have frozen just one Lambda.
        op.limits["web"]=0
        with tempfile.TemporaryDirectory() as private:
            path=pathlib.Path(private)/"quiesced.json"
            stable=op.prepare(before,approval,path)
            assert stable["concurrency"]==before["concurrency"] and op.limits=={"web":0,"sender":0}
            assert path.stat().st_mode & 0o077 == 0
        op.restore_preparation(before,approval)
        assert op.limits==before["concurrency"]
        actual=digest(stable)
        op.fail_delete=True;refusal(lambda:op.apply(stable,actual))
        assert op.state["status"]["S"]=="deleting" and not op.items["versions"] and op.rule["State"]=="DISABLED"
        refusal(lambda:op.restore_preparation(stable,actual))
        op.items["tableRows"].append(["V2#mail-outbox","new","hash"]);refusal(lambda:op.apply(stable,actual))
        op.items["tableRows"].pop()
        op.fail_delete=False
        assert op.apply(stable,actual)["verified"]
        assert op.limits==before["concurrency"] and not any(op.items.values())
        assert op.marker["planDigest"]["S"]==actual and "commissionedEmployeeId" not in op.marker
        assert op.apply(stable,actual)["alreadyCompleted"]

def clocks():
    with patch("time.sleep") as sleep, tempfile.TemporaryDirectory() as private:
        op=Fake()
        plan=op.plan();approval=digest(plan)
        path=pathlib.Path(private)/"stable.json"
        sealed=op.prepare(plan,approval,path)
        assert op.mutations[0]==("disable-rule","outbox") and op.rule["State"]=="DISABLED"
        sleep.assert_any_call(65)
        assert sealed["outboxClock"]==plan["outboxClock"] and sealed["outboxClock"]["state"]=="ENABLED"
        assert op.apply(sealed,digest(sealed))["verified"]
        assert op.mutations[-1]==("enable-rule","outbox") and op.limits==plan["concurrency"]
        before=list(op.mutations)
        assert op.apply(sealed,digest(sealed))["alreadyCompleted"] and op.mutations==before

        # A failure after any subset of reservations has been changed restores the original settings.
        op=Fake();plan=op.plan()
        previous=op.aws
        def fail(*args):
            if args[:2]==("lambda","put-function-concurrency") and args[3]=="sender" and args[-1]=="0":
                raise RuntimeError("sender freeze failed")
            return previous(*args)
        op.aws=fail
        refusal(lambda:op.prepare(plan,digest(plan),pathlib.Path(private)/"failed.json"))
        assert op.mutations==[("disable-rule","outbox"),("put-function-concurrency","web"),
                              ("delete-function-concurrency","web"),("enable-rule","outbox")]
        assert op.limits==plan["concurrency"]

        # An interrupted restoration must leave the timer off until the sender admits work again.
        op=Fake();plan=op.plan()
        stable=op.prepare(plan,digest(plan),pathlib.Path(private)/"restoring.json")
        previous=op.aws
        def fail_restore(*args):
            if args[:2]==("lambda","put-function-concurrency") and args[3]=="sender" and args[-1]=="2":
                raise RuntimeError("sender restoration failed")
            return previous(*args)
        op.aws=fail_restore
        refusal(lambda:op.apply(stable,digest(stable)))
        assert op.state["status"]=={"S":"completed"} and op.rule["State"]=="DISABLED" and op.limits["sender"]==0
        op.aws=previous
        assert op.apply(stable,digest(stable))["alreadyCompleted"] and op.rule["State"]=="ENABLED"

        op=Fake();op.rule["State"]="DISABLED";plan=op.plan()
        assert op.apply(plan,digest(plan))["verified"] and op.rule["State"]=="DISABLED"
        assert not any(action.endswith("-rule") for action,_ in op.mutations)
        op=Fake();plan=op.plan()
        op.clock_targets.append(dict(op.clock_targets[0]))
        refusal(lambda:op.apply(plan,digest(plan)))
        assert op.mutations==[]
        op.clock_targets.pop()
        op.clock_targets[0]["Input"]='{"operation":"other"}'
        refusal(lambda:op.plan())
        op.clock_targets[0]["Input"]='{"operation":"dispatch"}'
        op.clock_targets[0]["Arn"]="unrelated"
        refusal(lambda:op.plan())

        # V1 never owned the timer. It can restore its reservations or complete a sealed, marked
        # deletion under an independently suspended timer. It cannot start a new deletion.
        op=Fake();legacy=op.plan();legacy["schema"]=1;del legacy["outboxClock"];proof=digest(legacy)
        refusal(lambda:op.apply(legacy,proof))
        op.limits["sender"]=0
        op.restore_preparation(legacy,proof)
        assert op.rule["State"]=="ENABLED" and op.limits==legacy["concurrency"]
        op.state={"status":{"S":"deleting"},"planDigest":{"S":proof}}
        refusal(lambda:op.apply(legacy,proof))
        op.rule["State"]="DISABLED"
        assert op.apply(legacy,proof)["verified"] and op.apply(legacy,proof)["alreadyCompleted"]
        assert op.rule["State"]=="DISABLED" and not any(action.endswith("-rule") for action,_ in op.mutations)

def raw_mail():
    with patch("time.sleep"), tempfile.TemporaryDirectory() as private:
        op=Fake();op.enable_raw_mail("raw")
        plan=op.plan()
        stable=op.prepare(plan,digest(plan),pathlib.Path(private)/"stable.json")
        assert op.mutations[0]==("update-receipt-rule",False) and stable["receiptRule"]==plan["receiptRule"]
        assert not op.receipt_config["Enabled"]
        op.fail_delete=True
        refusal(lambda:op.apply(stable,digest(stable)))
        assert not op.receipt_config["Enabled"] and op.state["status"]=={"S":"deleting"}
        # Arrivals or replacements absent from the sealed plan are never erased on retry.
        op.items["rawMailVersions"].append(["incoming/msg","new","Versions"])
        op.fail_delete=False
        refusal(lambda:op.apply(stable,digest(stable)))
        op.items["rawMailVersions"].pop()
        assert op.apply(stable,digest(stable))["verified"] and not op.items["rawMailVersions"]
        assert op.mutations[-1]==("update-receipt-rule",True) and op.receipt_config==plan["receiptRule"]

        op=Fake();op.enable_raw_mail("raw");op.receipt_config["Enabled"]=False;plan=op.plan()
        assert op.apply(plan,digest(plan))["verified"] and not op.receipt_config["Enabled"]
        assert not any(mutation=="update-receipt-rule" for mutation,_value in op.mutations)
        op=Fake();op.enable_raw_mail("raw");plan=op.plan()
        op.receipt_config["Recipients"].append("other.test")
        refusal(lambda:op.prepare(plan,digest(plan),pathlib.Path(private)/"drifted.json"))
        assert not op.mutations

def scope():
    with patch("time.sleep") as sleep, tempfile.TemporaryDirectory() as private:
        path=pathlib.Path(private)/"sealed.json"
        op=Fake();op.queue="synthetic-queue";op.enable_raw_mail("raw")
        before=op.plan();approval=scope_digest(before)
        # A mail version and queue item can arrive before the last writer drains.
        original_freeze=op.freeze
        def finish_mail(plan):
            original_freeze(plan)
            op.items["rawMailVersions"].append(["incoming/msg","later","Versions"])
            op.items["tableRows"].append(["V2#mail-messages","last","digest-3"])
            op.queued=1
        op.freeze=finish_mail
        result=op.reset_scope(before,approval,path)
        sealed=json.loads(path.read_text())
        assert result["verified"] and result["planDigest"]==digest(sealed)!=digest(before)
        assert scope_digest(sealed)==approval and op.state["scopeDigest"]=={"S":approval}
        assert len(sealed["inventory"]["rawMailVersions"])==2 and len(sealed["inventory"]["tableRows"])==3
        assert sealed["mailDlq"]=={"count":1} and ("purge-queue",op.queue) in op.mutations
        assert not any(op.items.values()) and not op.queued and op.limits==before["concurrency"]
        assert path.stat().st_mode & 0o077==0 and op.receipt_config==before["receiptRule"]
        assert op.rule["State"]=="ENABLED" and [args.args[0] for args in sleep.call_args_list]==[65,5,65]
        # The same confirmation cannot authorize erasing new records after completion.
        op.items["versions"].append(["a","2","Versions"])
        refusal(lambda:op.reset_scope(before,approval,path.with_name("again.json")))
        assert op.items["versions"]

        op=Fake();op.enable_raw_mail("raw")
        before=op.plan();approval=scope_digest(before)
        retry=path.with_name("retry.json")
        refusal(lambda:op.reset_scope(before,digest(before),retry))
        refusal(lambda:op.reset_scope(before,approval,path))
        for attr,value in [("suspended",False),("environment","production"),("project_scope","other"),
                           ("version",{"N":"5"}),("limits",{"web":None,"sender":3})]:
            saved=getattr(op,attr);setattr(op,attr,value)
            refusal(lambda:op.reset_scope(before,approval,retry))
            setattr(op,attr,saved)
        for field in ("binding","receiptRule","outboxClock","concurrency"):
            altered=copy.deepcopy(before);altered[field]["changed"]=True
            refusal(lambda:op.reset_scope(altered,approval,retry))
        op.rule["State"]="DISABLED"
        refusal(lambda:op.reset_scope(before,approval,retry))
        op.rule["State"]="ENABLED"
        assert not op.mutations and not retry.exists()

        # A failed pre-deletion recheck restores traffic. A post-marker failure
        # leaves all writers off and can only resume against the exact seal.
        with patch.object(op,"recheck_binding",side_effect=RuntimeError("changed scope")):
            refusal(lambda:op.reset_scope(before,approval,retry))
        assert not op.state and op.receipt_config["Enabled"] and op.rule["State"]=="ENABLED"
        assert op.limits==before["concurrency"] and not retry.exists()
        op.items["rawMailVersions"].append(["incoming/msg","new","Versions"])
        op.fail_delete=True
        refusal(lambda:op.reset_scope(before,approval,retry))
        actual=json.loads(retry.read_text())
        assert op.state["planDigest"]=={"S":digest(actual)} and not op.receipt_config["Enabled"]
        assert op.rule["State"]=="DISABLED" and op.limits=={"web":0,"sender":0}
        op.fail_delete=False
        refusal(lambda:op.reset_scope(before,approval,path.with_name("new.json")))
        refusal(lambda:op.apply(actual,approval))
        refusal(lambda:op.apply(before,digest(before)))
        op.items["rawMailVersions"].append(["incoming/msg","unsealed","Versions"])
        refusal(lambda:op.apply(actual,digest(actual)))
        op.items["rawMailVersions"].pop()
        assert op.apply(actual,digest(actual))["verified"]
        assert op.receipt_config["Enabled"] and op.rule["State"]=="ENABLED"

def integration():
    ddb,s3=os.environ["PEROTTINO_DDB_TEST_ENDPOINT"],os.environ["S3_TEST_ENDPOINT"]
    import urllib.parse
    assert all(urllib.parse.urlparse(url).hostname in ("localhost","127.0.0.1","::1") for url in (ddb,s3))
    aws=os.environ["PEROTTINO_RESET_AWS_CLI"]
    env={k:v for k,v in os.environ.items() if not k.startswith(("AWS_","FACTORY_","GITHUB_","GH_","VERCEL_"))}
    env.update(AWS_ACCESS_KEY_ID="local",AWS_SECRET_ACCESS_KEY="local",AWS_REGION="us-east-1",AWS_EC2_METADATA_DISABLED="true",AWS_PAGER="")
    class Local(Fake):
        def __init__(self):
            super().__init__();self.table="Reset"+uuid.uuid4().hex
            self.bucket="qa-reset-"+uuid.uuid4().hex;self.account="123456789012"
        def aws(self,*args):
            if args[0] in ("lambda","events","ses","cloudformation"):return super().aws(*args)
            port={"dynamodb":ddb,"s3api":s3}[args[0]]
            out=subprocess.run([aws,"--output","json","--no-cli-pager","--endpoint-url",port,*args],capture_output=True,text=True,env=env,timeout=30)
            if out.returncode:raise RuntimeError(out.stderr)
            return json.loads(out.stdout) if out.stdout.strip() else {}
        inventory=Assessment.inventory
        enumerate_table=Assessment.enumerate_table
        delete_objects=Assessment.delete_objects
        item=mod["Retirement"].item
        checked=mod["Retirement"].checked
    op=Local()
    op.enable_raw_mail(op.bucket+"-mail")
    op.aws("dynamodb","create-table","--table-name",op.table,"--attribute-definitions","AttributeName=pk,AttributeType=S","AttributeName=sk,AttributeType=S","--key-schema","AttributeName=pk,KeyType=HASH","AttributeName=sk,KeyType=RANGE","--billing-mode","PAY_PER_REQUEST")
    for bucket in [op.bucket,op.raw_bucket]: op.aws("s3api","create-bucket","--bucket",bucket)
    try:
        for bucket in [op.bucket,op.raw_bucket]:
            op.aws("s3api","put-bucket-versioning","--bucket",bucket,"--versioning-configuration","Status=Enabled")
        def write(pk,sk,**fields):op.aws("dynamodb","put-item","--table-name",op.table,"--item",json.dumps({**key(pk,sk),**fields}))
        write("FACTORY#CONTROL","COMPANY",stackId={"S":op.stack},version=op.version,suspended={"BOOL":True})
        write("COMPANY#GATE","STATE",running={"BOOL":False},version=op.version)
        write("V2#settings","company",data={"S":"protected"})
        write("DIRECTORY","AGENT#ceo",data={"S":"test only"})
        write("V2#mail-messages","one",data={"S":"sample"})
        for _ in range(2):op.aws("s3api","put-object","--bucket",op.bucket,"--key","company/plan.md")
        op.aws("s3api","delete-object","--bucket",op.bucket,"--key","company/plan.md")
        op.aws("s3api","create-multipart-upload","--bucket",op.bucket,"--key","company/pending")
        op.aws("s3api","put-object","--bucket",op.raw_bucket,"--key","incoming/receipt")
        op.aws("s3api","delete-object","--bucket",op.raw_bucket,"--key","incoming/receipt")
        before=op.plan()
        assert len(before["inventory"]["rawMailVersions"])==2
        assert len(before["inventory"]["versions"])==3 and len(before["inventory"]["uploads"])==1
        assert len(before["inventory"]["tableRows"])==2
        op.aws("s3api","put-object","--bucket",op.raw_bucket,"--key","incoming/receipt")
        with patch("time.sleep"), tempfile.TemporaryDirectory() as private:
            path=pathlib.Path(private)/"sealed.json"
            assert op.reset_scope(before,scope_digest(before),path)["verified"]
            sealed=json.loads(path.read_text())
            assert len(sealed["inventory"]["rawMailVersions"])==3
        assert not any(op.inventory().values())
        assert op.item("V2#settings","company","pk") and op.item("COMPANY#GATE","STATE","pk")
        assert op.item("FACTORY#CONTROL","WORKFORCE_RETIRED","planDigest")["planDigest"]["S"]==digest(sealed)
    finally:
        op.aws("dynamodb","delete-table","--table-name",op.table)
        for bucket in [op.bucket,op.raw_bucket]:
            versions,uploads=op.bucket_inventory(bucket)
            op.delete_bucket_objects(bucket,versions,uploads)
            op.aws("s3api","delete-bucket","--bucket",bucket)

if __name__=="__main__":
    {"guards":guards,"clocks":clocks,"raw_mail":raw_mail,"scope":scope,"integration":integration}[sys.argv[1]]()
