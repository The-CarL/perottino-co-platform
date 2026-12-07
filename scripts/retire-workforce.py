#!/usr/bin/env python3
"""Permanently retire a suspended hosted workforce. Retain its shared assets and history."""

import argparse
import collections
import datetime
import hashlib
import json
import re
import subprocess
import time


CONTROL = "FACTORY#CONTROL"
MARKER = "WORKFORCE_RETIRED"
EMPLOYEE = re.compile(r"(?:ceo|e-[0-9a-f]{24})\Z")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def key(pk, sk):
    return {"pk": {"S": pk}, "sk": {"S": sk}}


def category(pk, sk):
    """Only live access, registration and worker placement records are removable."""
    if pk == "DIRECTORY" and sk.startswith("AGENT#") and EMPLOYEE.fullmatch(sk[6:]):
        return "profiles"
    if pk == "FACTORY#ROSTER":
        if sk == "COUNT":
            return "headcount"
        if sk.startswith(("NAME#", "HANDLE#")):
            return "aliases"
    if pk == CONTROL and re.fullmatch(r"(RUN|WAIT)#(?:ceo|e-[0-9a-f]{24})", sk):
        return "worker-bindings"
    if pk.startswith("AGENT#") and EMPLOYEE.fullmatch(pk[6:]) and sk in ("META", "PULSE"):
        return "runtime-metadata"
    if pk == "V2#governance:grants" and EMPLOYEE.fullmatch(sk):
        return "hiring-grants"
    if pk == "V2#billing:readers" and EMPLOYEE.fullmatch(sk):
        return "billing-grants"
    if pk.startswith("V2#browser-grants#") and EMPLOYEE.fullmatch(pk[18:]):
        return "browser-grants"
    if pk == "V2#browser-grants-catalog" and EMPLOYEE.fullmatch(sk.partition("#")[0]):
        return "browser-grants"
    if pk == "V2#settings" and sk.startswith("employee#") and EMPLOYEE.fullmatch(sk[9:]):
        return "employee-settings"
    if pk == "V2#browser-locks" and (sk.startswith("profile#") or
            sk.startswith("employee#") and EMPLOYEE.fullmatch(sk[9:])):
        return "browser-locks"
    return None


class Retirement:
    def __init__(self, args):
        self.region = args.region
        account = self.aws("sts", "get-caller-identity")["Account"]
        require(account == args.account, "Unexpected AWS account.")
        s = self.aws("cloudformation", "describe-stacks", "--stack-name", args.stack)["Stacks"][0]
        self.stack = s["StackId"]
        require(self.stack.split(":")[3:5] == [self.region, account], "Unexpected target stack.")
        require(s["StackStatus"] in ("CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"),
                "Wait for a stable hosted stack.")
        o = {v["OutputKey"]: v["OutputValue"] for v in s["Outputs"]}
        self.table = o["StateTableName"]
        self.cluster = o["ClusterName"]
        for name, logical, kind in [(self.table, "State", "AWS::DynamoDB::Table"),
                                    (self.cluster, "Cluster", "AWS::ECS::Cluster")]:
            r = self.aws("cloudformation", "describe-stack-resource", "--stack-name",
                         self.stack, "--logical-resource-id", logical)["StackResourceDetail"]
            require(r["ResourceType"] == kind and r["PhysicalResourceId"] == name,
                    "Resource ownership mismatch.")

    def aws(self, *args):
        cmd = ["aws", "--region", self.region, "--no-cli-pager", "--output", "json", *args]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
        if r.returncode:
            # Do not print AWS argv, DynamoDB record contents or resource capabilities.
            code = re.search(r"An error occurred \(([^)]+)\)", r.stderr)
            raise RuntimeError("AWS " + " ".join(args[:2]) + " failed: " +
                               (code[1] if code else str(r.returncode)))
        return json.loads(r.stdout) if r.stdout.strip() else {}

    def item(self, pk, sk, projection, names=None):
        args = ["dynamodb", "get-item", "--table-name", self.table, "--consistent-read",
                "--key", json.dumps(key(pk, sk)), "--projection-expression", projection]
        if names:
            args.extend(["--expression-attribute-names", json.dumps(names)])
        return self.aws(*args).get("Item", {})

    def drained(self):
        c = self.item(CONTROL, "COMPANY", "stackId,suspended,#v", {"#v": "version"})
        gate = self.item("COMPANY#GATE", "STATE", "running,#v", {"#v": "version"})
        require(c.get("stackId", {}).get("S") == self.stack and c.get("suspended") == {"BOOL": True}
                and gate.get("running") == {"BOOL": False} and c["version"] == gate.get("version"),
                "Pause this company through OwnerFactoryArn before retiring it.")
        self.version = c["version"]
        workers = self.aws("dynamodb", "query", "--consistent-read", "--table-name", self.table,
                           "--key-condition-expression", "pk=:p AND begins_with(sk,:run)",
                           "--expression-attribute-values", json.dumps({":p": {"S": CONTROL}, ":run": {"S": "RUN#"}}),
                           "--projection-expression", "sk").get("Items", [])
        require(not workers, "Wait for the factory to clear employee task bindings after the company pauses.")
        for desired in ("RUNNING", "PENDING", "STOPPED"):
            arns = self.aws("ecs", "list-tasks", "--cluster", self.cluster,
                            "--desired-status", desired).get("taskArns", [])
            for i in range(0, len(arns), 100):
                result = self.aws("ecs", "describe-tasks", "--cluster", self.cluster,
                                  "--tasks", *arns[i:i+100], "--query",
                                  "{failures:failures,states:tasks[].lastStatus}")
                require(not result["failures"] and len(result["states"]) == len(arns[i:i+100])
                        and all(state == "STOPPED" for state in result["states"]),
                        "Wait for every Fargate task in the company's cluster to stop.")
        rows = self.aws("dynamodb", "query", "--consistent-read", "--table-name", self.table,
                        "--key-condition-expression", "pk=:pk", "--expression-attribute-values",
                        json.dumps({":pk": {"S": "V2#browser-sessions"}}),
                        "--projection-expression", "#d", "--expression-attribute-names",
                        json.dumps({"#d": "data"})).get("Items", [])
        now = time.time() * 1000
        for row in rows:
            session = json.loads(row["data"]["S"]) if "data" in row else None
            if session and session.get("status") in ("active", "starting", "stopping"):
                require(0 < session.get("expiresAt", 0) <= now,
                        "Stop live browser sessions through the owner API, then retry.")

    def targets(self):
        rows = self.aws("dynamodb", "scan", "--table-name", self.table,
                        "--consistent-read", "--projection-expression", "pk,sk")["Items"]
        targets = []
        history = collections.Counter()
        for row in rows:
            pk, sk = row["pk"]["S"], row["sk"]["S"]
            kind = category(pk, sk)
            if pk == "DIRECTORY":
                require(kind == "profiles", "Unrecognized directory row; review its schema.")
            if kind:
                targets.append((kind, pk, sk))
            elif pk in ("V2#work-events", "V2#governance:budgets", "V2#governance:reservations",
                        "V2#mail-messages"):
                history[pk] += 1
        return sorted(targets), history

    def checked(self, actions):
        proof = {"ConditionCheck": {"TableName": self.table, "Key": key(CONTROL, "COMPANY"),
                 "ConditionExpression": "stackId=:stack AND suspended=:yes AND #v=:v",
                 "ExpressionAttributeNames": {"#v": "version"},
                 "ExpressionAttributeValues": {":stack": {"S": self.stack},
                                              ":yes": {"BOOL": True}, ":v": self.version}}}
        self.aws("dynamodb", "transact-write-items", "--transact-items",
                 json.dumps([proof, *actions]))

    def record_retirement(self, marker, digest, targets, count):
        previous_chief = marker.get("commissionedEmployeeId")
        if marker and not previous_chief:
            return  # This retirement was already recorded, possibly before an interrupted batch.
        entry = {**key(CONTROL, MARKER), "stackId": {"S": self.stack},
                 "retiredAt": {"S": datetime.datetime.now(datetime.timezone.utc).isoformat()},
                 "planDigest": {"S": digest}, "originalProfiles": {"N": str(count)}}
        put = {"TableName": self.table, "Item": entry, "ConditionExpression": "attribute_not_exists(pk)"}
        actions = []
        if previous_chief:
            require(("profiles", "DIRECTORY", "AGENT#" + previous_chief["S"]) in targets,
                    "The commissioned CEO is missing from the retirement plan.")
            require(marker["stackId"] == entry["stackId"], "Retirement belongs to another stack.")
            prior_digest = marker["planDigest"]
            archive = {**marker, **key(CONTROL, "RETIREMENT#" + prior_digest["S"])}
            actions.append({"Put": {"TableName": self.table, "Item": archive,
                                    "ConditionExpression": "attribute_not_exists(pk)"}})
            put.update(ConditionExpression="planDigest=:old AND commissionedEmployeeId=:chief",
                       ExpressionAttributeValues={":old": prior_digest, ":chief": previous_chief})
        actions.append({"Put": put})
        self.checked(actions)

    def run(self, args):
        self.drained()
        targets, history = self.targets()
        counts = collections.Counter(k for k, _, _ in targets)
        digest = hashlib.sha256(json.dumps([self.stack, self.version, targets],
                                          separators=(",", ":")).encode()).hexdigest()
        marker = self.item(CONTROL, MARKER,
                           "pk,stackId,retiredAt,planDigest,originalProfiles,commissionedEmployeeId,commissionedRequestId")
        result = {"stackId": self.stack, "targetCounts": counts, "planDigest": digest,
                  "suspended": True, "residentTasks": 0, "retirementRecorded": bool(marker),
                  "historicalRowCounts": history}
        if not args.apply:
            return result
        require(args.apply == digest, "State changed; review a fresh plan digest.")
        self.record_retirement(marker, digest, targets, counts["profiles"])
        # Re-read and plan again after any interrupted run; preserved history never enters this list.
        # Keep profiles until all grant and runtime key removals are done.
        ordered = sorted(targets, key=lambda row: row[0] == "profiles")
        for i in range(0, len(ordered), 90):
            self.checked([{"Delete": {"TableName": self.table, "Key": key(pk, sk)}}
                          for _, pk, sk in ordered[i:i+90]])
        self.drained()
        remaining, retained = self.targets()
        require(not remaining, "Enrollment or live access records remain; rerun the plan.")
        require(all(retained[p] >= n for p, n in history.items()), "History count unexpectedly decreased.")
        return {**result, "retirementRecorded": True, "remainingIdentityKeys": 0,
                "directoryCount": 0, "historicalRowCounts": retained}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--region", required=True)
    p.add_argument("--account", required=True)
    p.add_argument("--stack", required=True)
    p.add_argument("--apply", metavar="PLAN_DIGEST", help="Apply a plan for this exact stack and state.")
    args = p.parse_args()
    print(json.dumps(Retirement(args).run(args), sort_keys=True))


if __name__ == "__main__":
    main()
