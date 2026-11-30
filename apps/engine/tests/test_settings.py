import json
from pathlib import Path

import pytest

from quarry_engine.settings import DEFAULTS, resolve_settings

FIXTURES = json.loads((Path(__file__).resolve().parents[3] / "shared" / "quarry-settings-fixtures.json").read_text("utf-8"))


def test_defaults_match_the_shared_fixture() -> None:
    assert DEFAULTS == FIXTURES["defaults"]


@pytest.mark.parametrize("case", FIXTURES["cases"], ids=[c["name"] for c in FIXTURES["cases"]])
def test_cascade_matches_the_shared_fixture(case: dict) -> None:
    result = resolve_settings(case["levels"])
    for key, value in case["expect"].items():
        assert result[key] == value, key
    for key in case.get("absent", []):
        assert key not in result


def test_does_not_change_the_defaults() -> None:
    resolve_settings([{"scope": "org", "settings": {"maxPagesPerJob": 1, "domainDeny": ["a.com"]}}])
    assert DEFAULTS["maxPagesPerJob"] == 100
    assert DEFAULTS["domainDeny"] == []


def test_a_boolean_is_not_a_number() -> None:
    assert resolve_settings([{"scope": "org", "settings": {"maxPagesPerJob": True}}])["maxPagesPerJob"] == 100
