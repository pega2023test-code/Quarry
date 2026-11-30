"""The engine bypasses row-level security, so these tests are the proof it never reaches across organizations."""

import pytest

from quarry_engine.db import DbError, JobDb, NotYourJob

from .fakes import JOB_A, JOB_B, ORG_A, ORG_B, PROJ_A, PROJ_B, FakeDb, job_row


def make() -> FakeDb:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A), job_row(JOB_B, ORG_B, PROJ_B))
    fake.add(
        "quarry_leads",
        {"job_id": JOB_A, "org_id": ORG_A, "project_id": PROJ_A, "fingerprint": "a1"},
        {"job_id": JOB_B, "org_id": ORG_B, "project_id": PROJ_B, "fingerprint": "b1"},
    )
    fake.add(
        "quarry_seen_leads",
        {"org_id": ORG_A, "project_id": PROJ_A, "fingerprint": "sa"},
        {"org_id": ORG_B, "project_id": PROJ_B, "fingerprint": "sb"},
    )
    return fake


async def test_scope_comes_from_the_job_row_not_the_caller() -> None:
    fake = make()
    db, row = await JobDb.load(fake.rest(), JOB_A)
    assert (db.scope.org_id, db.scope.project_id) == (ORG_A, PROJ_A)
    assert row["id"] == JOB_A


async def test_a_job_can_only_see_its_own_rows() -> None:
    fake = make()
    db_a, _ = await JobDb.load(fake.rest(), JOB_A)
    db_b, _ = await JobDb.load(fake.rest(), JOB_B)
    assert [r["fingerprint"] for r in await db_a.select("quarry_leads")] == ["a1"]
    assert [r["fingerprint"] for r in await db_b.select("quarry_leads")] == ["b1"]
    assert [r["fingerprint"] for r in await db_a.select("quarry_seen_leads")] == ["sa"]
    # Even a caller who tries to ask for the other organization's rows gets nothing.
    assert await db_a.select("quarry_leads", params=[("org_id", f"eq.{ORG_B}"), ("job_id", f"eq.{JOB_B}")]) == []
    assert await db_a.select("quarry_seen_leads", params=[("project_id", f"eq.{PROJ_B}")]) == []


async def test_every_query_carries_the_org_and_project_filters() -> None:
    fake = make()
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    fake.calls.clear()
    await db.select("quarry_leads")
    await db.select("quarry_seen_leads")
    await db.update("quarry_leads", {"qualified": True}, params=[("fingerprint", "eq.a1")])
    await db.select("quarry_jobs")
    for _method, _path, params, _body in fake.calls:
        as_dict = dict(params)
        assert as_dict["org_id"] == f"eq.{ORG_A}"
        assert as_dict["project_id"] == f"eq.{PROJ_A}"


async def test_inserts_have_the_scope_forced_on_whatever_the_caller_sent() -> None:
    fake = make()
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    await db.insert("quarry_leads", {"org_id": ORG_B, "project_id": PROJ_B, "job_id": JOB_B, "fingerprint": "forged"})
    forged = [r for r in fake.tables["quarry_leads"] if r["fingerprint"] == "forged"][0]
    assert (forged["org_id"], forged["project_id"], forged["job_id"]) == (ORG_A, PROJ_A, JOB_A)
    await db.insert("quarry_job_events", [{"stage": "x", "message": "m", "org_id": ORG_B}])
    assert fake.tables["quarry_job_events"][0]["org_id"] == ORG_A


async def test_updates_cannot_move_a_row_to_another_scope_or_touch_another_jobs_rows() -> None:
    fake = make()
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    await db.update("quarry_leads", {"qualified": True, "org_id": ORG_B, "job_id": JOB_B})
    a, b = fake.tables["quarry_leads"]
    assert a["qualified"] is True and a["org_id"] == ORG_A and a["job_id"] == JOB_A
    assert "qualified" not in b


async def test_tables_the_engine_has_no_business_with_are_unreachable() -> None:
    fake = make()
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    for table in ("org_billing", "provider_connections", "memberships", "platform_credentials", "quarry_credit_charges", "quarry_settings"):
        with pytest.raises(DbError):
            await db.select(table)
        with pytest.raises(DbError):
            await db.insert(table, {"x": 1})
    with pytest.raises(DbError):
        await db.insert("quarry_jobs", {"x": 1})


async def test_credits_are_settled_for_this_job_only() -> None:
    fake = make()
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    fake.rpc_result = 7
    assert await db.settle_credits(3) == 7
    assert fake.rpcs == [("settle_quarry_credits", {"p_job": JOB_A, "p_used": 3})]


async def test_an_unknown_or_malformed_job_id_is_refused() -> None:
    fake = make()
    for bad in ("", "nope", "x" * 36, None, 5):
        with pytest.raises(NotYourJob):
            await JobDb.load(fake.rest(), bad)  # type: ignore[arg-type]


async def test_database_errors_never_leak_their_detail() -> None:
    fake = make()
    fake.fail_inserts_into.add("quarry_job_events")
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    with pytest.raises(DbError) as err:
        await db.insert("quarry_job_events", {"stage": "x", "message": "m"})
    assert "secret_col" not in str(err.value) and "boom" not in str(err.value)


async def test_settings_levels_use_the_orgs_own_ids() -> None:
    fake = make()
    fake.add("org_billing", {"org_id": ORG_A, "plan_id": "plan-1"}, {"org_id": ORG_B, "plan_id": "plan-2"})
    fake.add(
        "quarry_settings",
        {"scope": "platform", "scope_id": None, "settings": {"maxPagesPerJob": 500}},
        {"scope": "org", "scope_id": ORG_A, "settings": {"maxPagesPerJob": 50}},
        {"scope": "org", "scope_id": ORG_B, "settings": {"maxPagesPerJob": 7}},
    )
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    levels = await db.settings_levels()
    assert [(lv["scope"], lv["settings"]) for lv in levels] == [
        ("platform", {"maxPagesPerJob": 500}),
        ("plan", None),
        ("org", {"maxPagesPerJob": 50}),
        ("project", None),
    ]
