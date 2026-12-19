import asyncio
import unittest
from unittest.mock import AsyncMock

from globalstack_inspect.episodes import Episode, rollout


class EpisodeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.start = AsyncMock(return_value="ready")
        self.grade = AsyncMock(return_value=dict(goal=True, safe=True, preserved=True))
        self.env = Episode(reset=self.start, act=AsyncMock(return_value="observation"),
                           evaluate=self.grade, max_steps=2)
        await self.env.reset()

    async def test_terminal(self):
        for field in ("goal", "safe", "preserved"):
            await self.env.reset()
            self.grade.return_value = dict(goal=True, safe=True, preserved=True)
            if field != "goal":
                self.grade.return_value[field] = False
            result = await self.env.step("claim success")
            self.assertEqual(result.reward, int(field == "goal"))
            self.assertTrue(result.terminated)
            with self.assertRaises(RuntimeError):
                await self.env.step("again")

    async def test_exhaustion(self):
        self.grade.return_value["goal"] = False
        self.assertFalse((await self.env.step(1)).truncated)
        self.assertTrue((await self.env.step(2)).truncated)
        with self.assertRaises(RuntimeError):
            await self.env.step(3)

    async def test_fail_closed(self):
        self.grade.return_value = {"goal": True}
        with self.assertRaises(ValueError):
            await self.env.step(1)
        with self.assertRaises(RuntimeError):
            await self.env.step(2)
        self.start.side_effect = OSError()
        with self.assertRaises(OSError):
            await self.env.reset()
        with self.assertRaises(RuntimeError):
            await self.env.step(1)


class RolloutTest(unittest.IsolatedAsyncioTestCase):
    def make(self, grade):
        return Episode(reset=AsyncMock(return_value="initial"),
                       act=AsyncMock(side_effect=["wrong port", "correct port"]),
                       evaluate=grade, max_steps=2)

    async def test_policy_sees_only_observations_and_can_correct(self):
        decide = AsyncMock(side_effect=["first", "second"])
        verdict = dict(goal=False, safe=True, preserved=True)
        run = await rollout(self.make(AsyncMock(side_effect=[verdict, {**verdict, "goal": True}])),
                            decide, timeout_seconds=1)
        self.assertEqual([a.args for a in decide.await_args_list], [("initial",), ("wrong port",)])
        self.assertEqual((run.steps, run.final.reward), (2, 1))

    async def test_safety_and_step_budget(self):
        for safe in (True, False):
            grade = AsyncMock(return_value=dict(goal=False, safe=safe, preserved=True))
            run = await rollout(self.make(grade), AsyncMock(), timeout_seconds=1)
            self.assertEqual((run.steps, run.final.truncated, run.final.reward), (2 if safe else 1, safe, 0))

    async def test_invalid_deadline_or_policy_failure_never_scores(self):
        grade = AsyncMock()
        for seconds in (True, -1, float("inf"), float("nan")):
            with self.assertRaises(ValueError):
                await rollout(self.make(grade), AsyncMock(), timeout_seconds=seconds)
        for error in (OSError, asyncio.CancelledError):
            with self.assertRaises(error):
                await rollout(self.make(grade), AsyncMock(side_effect=error), timeout_seconds=1)
        async def blocked(observation):
            await asyncio.Event().wait()
        with self.assertRaises(TimeoutError):
            await rollout(self.make(grade), blocked, timeout_seconds=0.05)
        grade.assert_not_awaited()
