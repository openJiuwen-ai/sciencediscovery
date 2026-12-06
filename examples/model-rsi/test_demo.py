import unittest

from demo import accuracy, final_answer, gold_answer


class ScoringTest(unittest.TestCase):
    def test_numeric_answers(self):
        self.assertEqual(final_answer("work\nFINAL: 1,200.0"), "1200.0")
        self.assertEqual(gold_answer("reasoning #### 1200"), "1200")
        self.assertEqual(accuracy([{"predicted": "1200.0", "gold": "1200"},
                                   {"predicted": None, "gold": "2"}]), 0.5)

    def test_missing_gold_is_rejected(self):
        with self.assertRaises(ValueError):
            gold_answer("no answer")


if __name__ == "__main__":
    unittest.main()
