import unittest

from globalstack_inspect.grader import GraderClient
from globalstack_inspect.preparation import prepare_instance


class PreparationTest(unittest.IsolatedAsyncioTestCase):
    async def prepare(self, *resets):
        """Prepares an instance whose resets give the answers in `resets`. Returns the result and the calls made."""
        answers, calls = iter(resets), []

        async def send(method, path, body=None):
            calls.append((method, path))
            if method == "POST":
                return 200, {"complete": True, "interruptedRequests": 0, "warnings": [], **next(answers)}
            return 200, {"startedAt": "t", "activity": {"chainId": "c"}}

        try:
            return await prepare_instance(GraderClient(send), {}, None), calls
        except RuntimeError as error:
            return str(error), calls

    async def test_a_reset_that_cut_off_requests_is_sent_once_more(self):
        reset, summary = ("POST", "/grader/v1/reset?faults=clear"), ("GET", "/grader/v1/summary")
        failed = "emulator reset was incomplete or interrupted existing work"
        cut = {"interruptedRequests": 2}
        self.assertEqual(await self.prepare({}), (("t", "c"), [reset, summary]))
        self.assertEqual(await self.prepare(cut, {}), (("t", "c"), [reset, reset, summary]))
        self.assertEqual(await self.prepare(cut, cut, {}), (failed, [reset, reset]))
        self.assertEqual(await self.prepare({"complete": False}, {}), (failed, [reset]))
        self.assertEqual(await self.prepare({"warnings": ["w"]}, {}), (failed, [reset]))


if __name__ == "__main__":
    unittest.main()
