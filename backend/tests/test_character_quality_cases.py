import importlib.util
from pathlib import Path


def test_acceptance_matrix_is_reproducible_and_covers_both_languages():
    path = Path(__file__).resolve().parents[2] / "scripts" / "character_quality_cases.py"
    spec = importlib.util.spec_from_file_location("character_cases", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    cases = module.matrix()
    assert len(cases) == 18 and sum(len(c["turns"]) for c in cases) == 360
    assert sum(c["days"] for c in cases) == 126
    assert {c["persona"]["language"] for c in module.matrix(personas=2)} == {"en", "zh"}
    assert module.matrix() == cases


def test_blind_scoring_never_counts_missing_votes_or_failed_output_as_quality_wins():
    path = Path(__file__).resolve().parents[2] / "scripts" / "score_character_quality.py"
    spec = importlib.util.spec_from_file_location("character_score", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    rows = [{"id": str(i), "preference": "a", "a_status": "accepted", "b_status": "accepted"} for i in range(60)]
    keys = [{"id": str(i), "candidate_side": "a"} for i in range(60)]
    assert module.score(rows, keys)["acceptance"] == "passed"
    rows[0]["candidate_privacy_violation"] = True
    assert module.score(rows, keys)["acceptance"] == "not_met"
    rows[0]["preference"] = ""
    rows[1]["b_status"] = "fallback"
    result = module.score(rows, keys)
    assert result["valid_pairs"] == 58 and result["excluded_or_unreviewed"] == 2
    assert result["acceptance"] == "not_met"
