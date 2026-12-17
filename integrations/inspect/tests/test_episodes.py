import unittest
from unittest.mock import AsyncMock

from globalstack_inspect.episodes import Episode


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
