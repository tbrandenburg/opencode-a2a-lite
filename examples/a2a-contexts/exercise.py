"""External A2A-only live acceptance client; no Docker, ACP or OpenCode APIs."""
import argparse
import json
import os
from pathlib import Path
import tempfile
from urllib.request import Request, urlopen
from uuid import uuid4


def require(condition, label):
    if not condition:
        raise RuntimeError(label)


class Client:
    def __init__(self, base):
        self.base = base.rstrip("/") + "/"

    def card(self):
        with urlopen(self.base + ".well-known/agent-card.json", timeout=10) as response:
            card = json.load(response)
        for binding in ("JSONRPC", "HTTP+JSON"):
            require(
                any(
                    entry.get("protocolVersion") == "1.0"
                    and entry.get("protocolBinding") == binding
                    and entry.get("url", "").rstrip("/") == self.base.rstrip("/")
                    for entry in card.get("supportedInterfaces", [])
                ),
                f"A2A 1.0 {binding} endpoint not advertised",
            )

    def rpc(self, method, params):
        request = Request(
            self.base,
            data=json.dumps(
                {"jsonrpc": "2.0", "id": str(uuid4()), "method": method, "params": params}
            ).encode(),
            headers={"Content-Type": "application/json", "A2A-Version": "1.0"},
        )
        with urlopen(request, timeout=150) as response:
            result = json.load(response)
        require("error" not in result, "A2A RPC rejected; inspect the gateway")
        return result["result"]

    def rest(self, route, body=None):
        request = Request(
            self.base + route,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/a2a+json", "A2A-Version": "1.0"},
        )
        with urlopen(request, timeout=150) as response:
            return json.load(response)

    def send(self, prompt, context=None, http=False):
        message = {
            "messageId": str(uuid4()),
            "role": "ROLE_USER",
            "parts": [{"text": prompt}],
        }
        if context is not None:
            message["contextId"] = context
        if http:
            return self.rest("message:send", {"message": message})["task"]
        return self.rpc("SendMessage", {"message": message})["task"]


def text(task):
    return "".join(
        part.get("text", "")
        for artifact in task.get("artifacts", [])
        if artifact.get("name") == "response"
        for part in artifact.get("parts", [])
    ).strip()


def check(task, marker, seen, context=None):
    require(task["status"]["state"] == "TASK_STATE_COMPLETED", "Turn did not complete")
    require(text(task) == marker, "Marker recall mismatch")
    require(bool(task["contextId"]), "Missing contextId")
    require(bool(task["id"]) and task["id"] not in seen, "Task ID was reused")
    if context is not None:
        require(task["contextId"] == context, "Context ID changed")
    seen.add(task["id"])


def save(path, state):
    # Keep only synthetic markers and public A2A handles in the client receipt.
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as handle:
        temp = handle.name
        json.dump(state, handle, indent=2)
        handle.write("\n")
    try:
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["create", "continue"])
    parser.add_argument("--url", default="http://127.0.0.1:41241/")
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--binding", choices=["rpc", "http"], default="rpc")
    args = parser.parse_args()
    client = Client(args.url)
    client.card()
    http = args.binding == "http"
    if args.phase == "create":
        require(not args.receipt.exists(), "Use a fresh receipt path for create")
        contexts, seen = {}, set()
        for label in ("A", "B", "C"):
            marker = f"{label}-{uuid4().hex}"
            task = client.send(f"Remember marker {marker}. Reply only with it. Do not use tools.", http=http)
            check(task, marker, seen)
            stored = (client.rpc("GetTask", {"id": task["id"]}) if http
                      else client.rest("tasks/" + task["id"]))
            require(stored["id"] == task["id"], "GetTask returned a different task")
            require(stored["contextId"] == task["contextId"], "GetTask context mismatch")
            require(text(stored) == marker, "GetTask artifact mismatch")
            contexts[label] = {"contextId": task["contextId"], "marker": marker}
        require(len({item["contextId"] for item in contexts.values()}) == 3, "Contexts collided")
        state = {"contexts": contexts, "taskIds": sorted(seen)}
    else:
        state = json.loads(args.receipt.read_text())
        contexts, seen = state["contexts"], set(state["taskIds"])
        for label in ("B", "A", "C", "B", "A"):
            item = contexts[label]
            task = client.send(
                "What marker did I ask you to remember? Reply only with it. Do not use tools.",
                item["contextId"],
                http=http,
            )
            check(task, item["marker"], seen, item["contextId"])
        unknown = client.send("Reply SHOULD-NOT-RUN. Do not use tools.", str(uuid4()), http=http)
        require(unknown["status"]["state"] == "TASK_STATE_FAILED", "Unknown context accepted")
        state["taskIds"] = sorted(seen)
    save(args.receipt, state)
    print(json.dumps({"phase": args.phase, "passed": True, "contexts": 3, "binding": args.binding}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Keep raw model responses, request data and provider diagnostics out of logs.
        label = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        raise SystemExit(f"A2A context exercise failed: {label}") from None
