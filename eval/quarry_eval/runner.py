"""Runs the golden briefs through a real Quarry deployment, end to end, and scores the results.

    python -m quarry_eval.runner --api https://your-api --token <access token> --project <project id> [--cases dairy-equipment,culvert-tenders]

The token is a signed-in owner's or admin's access token (it is used exactly like the web app uses it: create the brief, answer the
questions, approve the plan, wait, read the leads). To include the cost per qualified lead, the token must belong to a platform
administrator (the cost ledger is the operator's). It spends real credits and real search/AI quota: start with a few cases.
Nothing here is sent anywhere except to the API you name.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

import httpx

from quarry_eval.scoring import CaseResult, Expect, report_markdown, score_case, summarize

TERMINAL = {"completed", "partial", "failed", "cancelled"}


class Client:
    def __init__(self, api: str, token: str) -> None:
        self._http = httpx.Client(base_url=api.rstrip("/"), headers={"Authorization": f"Bearer {token}"}, timeout=60.0)

    def call(self, method: str, path: str, **kw: Any) -> Any:
        r = self._http.request(method, path, **kw)
        if r.status_code >= 400:
            try:
                msg = r.json().get("message", r.text)
            except ValueError:
                msg = r.text
            raise RuntimeError(f"{method} {path} -> {r.status_code}: {msg}")
        return r.json() if r.content else None


def pick_answer(question: str, answers: dict[str, str]) -> str:
    """The golden file's answer whose keyword appears in the question, else empty (the question is skipped)."""
    q = question.lower()
    return next((a for k, a in answers.items() if k.lower() in q), "")


def run_case(client: Client, project: str, case: dict[str, Any], *, timeout_s: float, poll_s: float = 4.0) -> CaseResult:
    started = time.monotonic()
    job_id = client.call("POST", f"/v1/projects/{project}/quarry/briefs", json={"text": case["brief"]})["jobId"]
    approved = False
    answered_rounds: set[int] = set()
    status = "understanding"
    view: dict[str, Any] = {}
    while time.monotonic() - started < timeout_s:
        view = client.call("GET", f"/v1/quarry/jobs/{job_id}")
        status = view["job"]["status"]
        if status in TERMINAL:
            break
        if status == "awaiting_input":
            open_q = [q for q in view["questions"] if not q.get("answer")]
            rnd = max((q["round"] for q in open_q), default=0)
            if rnd not in answered_rounds:
                answered_rounds.add(rnd)
                client.call("POST", f"/v1/quarry/jobs/{job_id}/answers", json={"answers": [{"questionId": q["id"], "answer": pick_answer(q["question"], case.get("answers", {}))} for q in open_q][:3]})
        elif status == "awaiting_approval" and not approved:
            budget = case.get("budget")
            if budget:
                client.call("PUT", f"/v1/quarry/jobs/{job_id}/plan", json={"pageBudget": budget.get("pageBudget"), "targetLeads": budget.get("targetLeads")})
            client.call("POST", f"/v1/quarry/jobs/{job_id}/approve")
            approved = True
        time.sleep(poll_s)
    else:
        client.call("POST", f"/v1/quarry/jobs/{job_id}/cancel")
        status = "timeout"
    seconds = time.monotonic() - started

    leads: list[dict[str, Any]] = []
    if status in TERMINAL:
        offset = 0
        while offset < 200:
            page = client.call("GET", f"/v1/quarry/jobs/{job_id}/leads", params={"limit": 100, "offset": offset, "sort": "fit"})
            leads += page["leads"]
            offset += 100
            if offset >= page["total"]:
                break
    cost: float | None = None
    try:
        cost = float(client.call("GET", f"/v1/platform/quarry/jobs/{job_id}/cost")["total"])
    except RuntimeError:
        cost = None  # not a platform administrator: the cost is not visible
    job = view.get("job", {})
    return score_case(case["id"], Expect.from_json(case.get("expect")), status=status, seconds=seconds, leads=leads, cost=cost, credits_used=int(job.get("credits_used", 0)))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--api", required=True)
    ap.add_argument("--token", required=True)
    ap.add_argument("--project", required=True)
    ap.add_argument("--golden", default=str(Path(__file__).resolve().parents[1] / "golden" / "briefs.json"))
    ap.add_argument("--cases", default="", help="comma-separated case ids (default: all)")
    ap.add_argument("--timeout-minutes", type=float, default=30.0)
    ap.add_argument("--out", default=str(Path(__file__).resolve().parents[1] / "results"))
    args = ap.parse_args(argv)

    golden = json.loads(Path(args.golden).read_text("utf-8"))
    wanted = {c.strip() for c in args.cases.split(",") if c.strip()}
    cases = [c for c in golden["cases"] if not wanted or c["id"] in wanted]
    if not cases:
        print("No matching cases.", file=sys.stderr)
        return 2
    client = Client(args.api, args.token)
    results: list[CaseResult] = []
    for case in cases:
        print(f"Running {case['id']} ...", flush=True)
        try:
            results.append(run_case(client, args.project, case, timeout_s=args.timeout_minutes * 60))
        except RuntimeError as exc:
            print(f"  could not run: {exc}", file=sys.stderr)
            results.append(CaseResult(case["id"], "failed", 0.0, 0, 0, None, None, 0, False))
    summary = summarize(results)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    (out / f"{stamp}.json").write_text(json.dumps({"summary": summary, "cases": [r.as_dict() for r in results]}, indent=2), "utf-8")
    md = report_markdown(results, summary)
    (out / f"{stamp}.md").write_text(md, "utf-8")
    print("\n" + md)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
