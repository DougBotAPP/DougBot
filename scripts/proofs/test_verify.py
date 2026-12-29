from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from verify import check, solve

INTERVAL = """(set-logic QF_LIA)
(declare-const x Int)
(assert (>= x 2))
(echo "base")
(push)
(assert (< x 2))
(check-sat)
(pop)
(echo "bound")
(push)
(assert (<= x {upper}))
(assert (> x {limit}))
(check-sat)
(pop)
"""


class ProofChecks(TestCase):
    def test_integer_intervals(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "intervals.smt2"
            for upper in range(5):
                for limit in range(5):
                    with self.subTest(upper=upper, limit=limit):
                        path.write_text(INTERVAL.format(upper=upper, limit=limit))
                        if upper < 2:
                            with self.assertRaisesRegex(ValueError, "invalid premises for bound"):
                                check(path)
                        elif upper > limit:
                            with self.assertRaisesRegex(ValueError, r"(?s)counterexample for bound.*define-fun x"):
                                check(path)
                        else:
                            self.assertEqual(check(path), {"base": "unsat", "bound": "unsat"})

    def test_model_timeout_is_local(self):
        default = solve("(get-option :timeout)")
        for milliseconds in (1234, 10000, 4321):
            with self.subTest(milliseconds=milliseconds):
                script = f"(set-option :timeout {milliseconds})\n(get-option :timeout)"
                self.assertEqual(solve(script), [str(milliseconds)])
                self.assertEqual(solve("(get-option :timeout)"), default)
