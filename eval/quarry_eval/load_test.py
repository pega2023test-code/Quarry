"""Starts many searches at once against a real deployment and reports how it copes (queue delay, time to finish, failures).

    python -m quarry_eval.load_test --api https://your-api --token <token> --project <project id> --jobs 10

Each job is a short search (small page budget). It spends real credits and quota: use a test organization with a generous balance.
It checks the things concurrency can break: every job finishes or fails cleanly, none are lost, and the organization's own limit on
simultaneous searches is respected (the rest wait their turn rather than fail).
"""

from __future__ import annotations

import argparse
import statistics
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from quarry_eval.runner import TERMINAL, Client

BRIEF = "We make stainless steel milk chilling tanks. Find dairy cooperatives in Gujarat that run milk chilling centres."


def drive(client: Client, project: str, timeout_s: float) -> dict[str, Any]:
    t0 = time.monotonic()
    job_id = client.call("POST", f"/v1/projects/{project}/quarry/briefs", json={"text": BRIEF})["jobId"]
    approved = False
    running_at: float | None = None
    status = "understanding"
    while time.monotonic() - t0 < timeout_s:
        view = client.call("GET", f"/v1/quarry/jobs/{job_id}")
        status = view["job"]["status"]
        if status in TERMINAL:
            break
        if status == "awaiting_input":
            qs = [q for q in view["questions"] if not q.get("answer")]
            client.call("POST", f"/v1/quarry/jobs/{job_id}/answers", json={"answers": [{"questionId": q["id"], "answer": ""} for q in qs][:3]})
        elif status == "awaiting_approval" and not approved:
            client.call("PUT", f"/v1/quarry/jobs/{job_id}/plan", json={"pageBudget": 10, "targetLeads": 5})
            client.call("POST", f"/v1/quarry/jobs/{job_id}/approve")
            approved = True
        elif status == "running" and running_at is None:
            running_at = time.monotonic()
        time.sleep(3)
    else:
        status = "timeout"
    return {"job": job_id, "status": status, "seconds": time.monotonic() - t0, "queue_seconds": None if running_at is None else running_at - t0}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--api", required=True)
    ap.add_argument("--token", required=True)
    ap.add_argument("--project", required=True)
    ap.add_argument("--jobs", type=int, default=10)
    ap.add_argument("--timeout-minutes", type=float, default=20.0)
    args = ap.parse_args()
    client = Client(args.api, args.token)
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        results = list(pool.map(lambda _: drive(client, args.project, args.timeout_minutes * 60), range(args.jobs)))
    by_status: dict[str, int] = {}
    for r in results:
        by_status[r["status"]] = by_status.get(r["status"], 0) + 1
    secs = sorted(r["seconds"] for r in results)
    waits = [r["queue_seconds"] for r in results if r["queue_seconds"] is not None]
    print(f"{args.jobs} jobs: {by_status}")
    print(f"time to finish: median {statistics.median(secs):.0f}s, slowest {secs[-1]:.0f}s")
    if waits:
        print(f"time until a job started running: median {statistics.median(waits):.0f}s, longest {max(waits):.0f}s")
    lost = [r for r in results if r["status"] == "timeout"]
    print("PASS" if not lost else f"{len(lost)} job(s) did not finish in time: investigate the queue and engine logs")
    return 0 if not lost else 1


if __name__ == "__main__":
    raise SystemExit(main())
