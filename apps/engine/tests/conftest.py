import sys
from pathlib import Path

# The evaluation kit lives at the repository root (eval/); make it importable for its tests.
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "eval"))
