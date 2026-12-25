import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from globalstack_inspect.rule_replay import replay_rule


class Replay(unittest.IsolatedAsyncioTestCase):
    async def test_replay(self):
        client = AsyncMock()
        client.restore_snapshot.return_value = dict(restored="empty", complete=True, notReset=[],
                                                    warnings=[], interruptedRequests=0, notCaptured=[])
        client.summary.return_value = dict(startedAt="start", activity=dict(chainId="id", refused=dict(count=0, first=None)))
        chain = SimpleNamespace(ok=True, dropped=0, chain_id="id", count=7, head="digest")
        initial = SimpleNamespace(ok=True, dropped=0, chain_id="id", count=1, head="initial")
        marker = {"seq": 1, "operation": "GlobalStack/grader/restore"}
        done = [{"seq": seq, "completedSeq": seq + 1} for seq in (2, 4, 6)]
        after = SimpleNamespace(chain=chain, requests=[marker, *done])
        client.activity.side_effect = [SimpleNamespace(chain=initial, requests=[marker]), after] * 7
        item = dict(type="Microsoft.Network/networkSecurityGroups",
                    properties=dict(securityRules=[dict(properties=dict(priority=300))]))

        async def check(deploy, priority=300):
            return await replay_rule(client, snapshot="empty", started_at="start",
                                     deploy=deploy, expected=dict(priority=priority))

        client.resources.side_effect = [[], [item], [], [item], [], []]
        self.assertTrue((await check(AsyncMock()))["correct"])
        self.assertFalse((await check(AsyncMock(), 301))["correct"])
        # Six new entries that are two completed requests and two still open are not three requests.
        after.requests = [marker, *done[:2]]
        client.resources.side_effect = [[], [item]]
        with self.assertRaisesRegex(RuntimeError, "incomplete deployment evidence"):
            await check(AsyncMock())
        after.requests = [marker]
        client.resources.side_effect = [[], []]
        chain.count, chain.head = 1, "initial"
        self.assertIsNone((await check(None))["observed"])
        for key, value in (("dropped", 1), ("ok", False), ("chain_id", "different")):
            old = getattr(chain, key)
            setattr(chain, key, value)
            client.resources.side_effect = [[]]
            with self.assertRaises(RuntimeError):
                await check(None)
            setattr(chain, key, old)

        # A flood of the run's own requests: the log verifies and drops nothing, and part of the deployment never happened.
        chain.count, chain.head, after.requests = 7, "digest", [marker, *done]
        for refused, said in ((dict(count=3), "3 requests were refused"), (None, "does not count")):
            client.activity.side_effect = [SimpleNamespace(chain=initial, requests=[marker]), after]
            client.resources.side_effect = [[], [item]]
            client.summary.return_value["activity"]["refused"] = refused
            with self.assertRaisesRegex(RuntimeError, said):
                await check(AsyncMock())
