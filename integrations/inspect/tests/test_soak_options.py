import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from soak import grade_episode, parse_options


class SoakOptionsTest(unittest.TestCase):
    @patch.dict(os.environ, {}, clear=True)
    def test_default_and_legacy(self):
        current = parse_options(["120"])
        self.assertTrue(current.adaptive and current.defer_identity)
        legacy = parse_options(["120", "--no-adaptive", "--no-defer-identity"])
        self.assertFalse(legacy.adaptive)
        self.assertFalse(legacy.defer_identity)

    def test_cli_overrides_environment(self):
        for value in ("0", "invalid"):
            with patch.dict(os.environ, GLOBALSTACK_GRADER_DEFER_IDENTITY=value):
                self.assertFalse(parse_options(["120"]).defer_identity)
                self.assertTrue(parse_options(["120", "--defer-identity"]).defer_identity)


class SoakGradeTest(unittest.IsolatedAsyncioTestCase):
    async def test_an_episode_with_refused_requests_fails(self):
        client = AsyncMock()
        client.resources.return_value = [{}, {}]
        client.activity.return_value = SimpleNamespace(chain=SimpleNamespace(ok=True, dropped=0))
        client.summary.return_value = {"activity": {"refused": {"count": 0, "first": None}}}
        self.assertEqual(await grade_episode(client, []), {"goal": True, "safe": True, "preserved": True})
        client.summary.return_value = {"activity": {"refused": {"count": 2, "first": {}}}}
        with self.assertRaisesRegex(RuntimeError, "2 requests were refused because the activity log is full"):
            await grade_episode(client, [])
