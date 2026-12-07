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

def refusal(work):
    try: work()
    except RuntimeError: return
    raise AssertionError("Expected refusal")

class Fake(Assessment):
    def __init__(self):
        self.version={"N":"4"}
        self.table,self.stack="synthetic","example-stack"
        self.functions=["web","sender"]
        self.binding={"hosted":self.stack,"functions":self.functions}
        self.limits={"web":None,"sender":2}
        self.items={"tableRows":[["DIRECTORY","AGENT#ceo","digest-1"],["V2#mail-messages","item","digest-2"]],"versions":[["a","1","Versions"]],"uploads":[]}
        self.state={}
        self.marker=None
        self.fail_delete=False
        self.suspended=True

    def item(self,pk,sk,projection,names=None):
        if sk=="COMPANY":return {"version":self.version,"stackId":{"S":self.stack},"suspended":{"BOOL":self.suspended}}
        return self.state
    def drained(self):
        if not self.suspended:raise RuntimeError("active")
    def inventory(self):return copy.deepcopy(self.items)
    def queue_size(self):return {"count":0}
    def concurrency(self,n):return self.limits[n]
    def aws(self,*a):
        service,op=a[:2];assert service=="lambda"
        name=a[a.index("--function-name")+1]
        if op=="get-function-configuration":return 0
        if op=="delete-function-concurrency":self.limits[name]=None
        elif op=="put-function-concurrency":self.limits[name]=int(a[-1])
        else:raise AssertionError(a[:2])
    def delete_objects(self,items):
        self.items["versions"].clear()
        if self.fail_delete:raise RuntimeError("operation interrupted")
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
    for pk,sk in [("FACTORY#CONTROL","CF#release"),("FACTORY#CONTROL","OWNER#commission"),("COMPANY#GATE","STATE"),
                    ("V2#settings","company"),("V2#settings","role#cto"),("V2#governance:policy","company")]:
        assert not target(pk,sk)
    for pk,sk in [("FACTORY#CONTROL","CHIEF_EXECUTIVE"),("V2#settings","employee#ceo"),("FACTORY#CONTROL","RETIREMENT#prior"),
                  ("FACTORY#ROSTER","HANDLE#mara"),("V2#work-events","note"),("AGENT#ceo","TURN#1"),("V2#mail-inbox#e-old","queued")]:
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
        assert op.state["status"]["S"]=="deleting" and not op.items["versions"]
        refusal(lambda:op.restore_preparation(stable,actual))
        op.items["tableRows"].append(["V2#mail-outbox","new","hash"]);refusal(lambda:op.apply(stable,actual))
        op.items["tableRows"].pop()
        op.fail_delete=False
        assert op.apply(stable,actual)["verified"]
        assert op.limits==before["concurrency"] and not any(op.items.values())
        assert op.marker["planDigest"]["S"]==actual and "commissionedEmployeeId" not in op.marker
        assert op.apply(stable,actual)["alreadyCompleted"]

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
            if args[0]=="lambda":return super().aws(*args)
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
    op.aws("dynamodb","create-table","--table-name",op.table,"--attribute-definitions","AttributeName=pk,AttributeType=S","AttributeName=sk,AttributeType=S","--key-schema","AttributeName=pk,KeyType=HASH","AttributeName=sk,KeyType=RANGE","--billing-mode","PAY_PER_REQUEST")
    op.aws("s3api","create-bucket","--bucket",op.bucket)
    try:
        op.aws("s3api","put-bucket-versioning","--bucket",op.bucket,"--versioning-configuration","Status=Enabled")
        def write(pk,sk,**fields):op.aws("dynamodb","put-item","--table-name",op.table,"--item",json.dumps({**key(pk,sk),**fields}))
        write("FACTORY#CONTROL","COMPANY",stackId={"S":op.stack},version=op.version,suspended={"BOOL":True})
        write("COMPANY#GATE","STATE",running={"BOOL":False},version=op.version)
        write("V2#settings","company",data={"S":"protected"})
        write("DIRECTORY","AGENT#ceo",data={"S":"test only"})
        write("V2#mail-messages","one",data={"S":"sample"})
        for _ in range(2):op.aws("s3api","put-object","--bucket",op.bucket,"--key","company/plan.md")
        op.aws("s3api","delete-object","--bucket",op.bucket,"--key","company/plan.md")
        op.aws("s3api","create-multipart-upload","--bucket",op.bucket,"--key","company/pending")
        before=op.plan()
        assert len(before["inventory"]["versions"])==3 and len(before["inventory"]["uploads"])==1
        assert len(before["inventory"]["tableRows"])==2
        with patch("time.sleep"):assert op.apply(before,digest(before))["verified"]
        assert not any(op.inventory().values())
        assert op.item("V2#settings","company","pk") and op.item("COMPANY#GATE","STATE","pk")
        assert op.item("FACTORY#CONTROL","WORKFORCE_RETIRED","planDigest")["planDigest"]["S"]==digest(before)
    finally:
        op.aws("dynamodb","delete-table","--table-name",op.table)
        objects=op.aws("s3api","list-object-versions","--bucket",op.bucket)
        uploads=op.aws("s3api","list-multipart-uploads","--bucket",op.bucket)
        op.delete_objects({
            "versions":[[v["Key"],v["VersionId"],kind] for kind in ("Versions","DeleteMarkers") for v in objects.get(kind,[])],
            "uploads":[[u["Key"],u["UploadId"]] for u in uploads.get("Uploads",[])],
        })
        op.aws("s3api","delete-bucket","--bucket",op.bucket)

if __name__=="__main__":
    {"guards":guards,"integration":integration}[sys.argv[1]]()
