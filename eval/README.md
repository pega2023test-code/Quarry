# Quarry evaluation

Measures whether Quarry is actually good, on briefs you care about. Four numbers, per brief and overall:

| Number | Meaning |
|---|---|
| **Precision@20** | Of the first 20 leads shown (best fit first), the share that are good. |
| **Qualified rate** | Of all leads found, the share Quarry itself marked as fitting the profile. |
| **Cost per qualified lead** | What the run cost to operate (from the cost ledger) divided by qualified leads. Needs a platform-admin token. |
| **Time per job** | Seconds from starting the search to it finishing (median and p90). |

## The golden set

`golden/briefs.json` is a list of cases: a brief, an optional budget and canned answers to clarifying questions, and what a good lead looks like:

```json
{
  "id": "dairy-equipment",
  "brief": "I make milk chilling tanks...",
  "budget": { "pageBudget": 60, "targetLeads": 25 },
  "answers": { "region": "Gujarat" },
  "expect": {
    "min_leads": 8,
    "require_fields": ["company_name", "website"],
    "must_match_any": [{ "field": "*", "pattern": "dairy|milk" }],
    "must_not_match": [{ "field": "*", "pattern": "recipe|blog" }],
    "labels": { "acmedairy.example": true, "somerandomblog.example": false }
  }
}
```

A lead is **good** if it has every `require_fields` value, matches at least one `must_match_any` pattern and none of `must_not_match`. Rules are a proxy.
For real numbers, run once, open the results, and put your own judgement in `labels` (a lead's key is its website domain, else its name, lower-cased):
a labelled lead always uses your label, not the rules.

**The ten briefs shipped here are examples.** Replace them with real briefs from your target customers (and save the briefs you tried by hand in M4) before drawing conclusions.

## Running it

```bash
cd eval
python -m quarry_eval.runner --api https://YOUR-API --token ACCESS_TOKEN --project PROJECT_ID --cases dairy-equipment,culvert-tenders
python -m quarry_eval.load_test --api https://YOUR-API --token ACCESS_TOKEN --project PROJECT_ID --jobs 10
```

`ACCESS_TOKEN` is a signed-in owner's or admin's session token (browser dev tools, Application, the Supabase session). It spends real credits, search and AI quota.
Results are written to `eval/results/` as JSON and Markdown (git-ignored).

The scoring maths (`quarry_eval/scoring.py`) is pure and unit-tested in `apps/engine/tests/test_eval_scoring.py`.
