import unittest
from dataclasses import dataclass

from globalstack_inspect.contracts import Evidence, Outcome, evaluate_storage


@dataclass
class Fixture:
    provider: str
    data: Evidence

    async def observe(self):
        return self.data


class ContractTest(unittest.IsolatedAsyncioTestCase):
    async def test_synthetic_adapters(self):
        good = Outcome.PASS
        for provider in ("fixture-a", "fixture-b"):
            for verdict in Outcome:
                result = await evaluate_storage(Fixture(provider, Evidence(good, verdict, good)))
                self.assertEqual(result["provider"], provider)
                self.assertEqual(result["outcome"], verdict.value)
            result = await evaluate_storage(Fixture(provider, Evidence(Outcome.FAIL, Outcome.ERROR, good)))
            self.assertEqual(result["outcome"], "error")
            self.assertEqual(result["checks"]["private_read"], "fail")

    async def test_missing_evidence(self):
        for evidence in (None, Evidence(Outcome.PASS, None, Outcome.PASS)):
            with self.assertRaises(ValueError):
                await evaluate_storage(Fixture("fixture-a", evidence))
