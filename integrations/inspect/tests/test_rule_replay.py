import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from globalstack_inspect.rule_replay import replay_rule


class Replay(unittest.IsolatedAsyncioTestCase):
    async def test_replay(self):
        client = AsyncMock()
        client.restore_snapshot.return_value = dict(restored="empty", complete=True, notReset=[],
                                                    warnings=[], interruptedRequests=0, notCaptured=[])
        client.summary.return_value = dict(startedAt="start", activity=dict(chainId="id"))
        chain = SimpleNamespace(ok=True, dropped=0, chain_id="id", count=4, head="digest")
        initial = SimpleNamespace(ok=True, dropped=0, chain_id="id", count=1, head="initial")
        client.activity.side_effect = [SimpleNamespace(chain=c) for c in [initial, chain]*6]
        item = dict(type="Microsoft.Network/networkSecurityGroups",
                    properties=dict(securityRules=[dict(properties=dict(priority=300))]))

        async def check(deploy, priority=300):
            return await replay_rule(client, snapshot="empty", started_at="start",
                                     deploy=deploy, expected=dict(priority=priority))

        client.resources.side_effect = [[], [item], [], [item], [], []]
        self.assertTrue((await check(AsyncMock()))["correct"])
        self.assertFalse((await check(AsyncMock(), 301))["correct"])
        chain.count, chain.head = 1, "initial"
        self.assertIsNone((await check(None))["observed"])
        for key, value in (("dropped", 1), ("ok", False), ("chain_id", "different")):
            old = getattr(chain, key)
            setattr(chain, key, value)
            client.resources.side_effect = [[]]
            with self.assertRaises(RuntimeError):
                await check(None)
            setattr(chain, key, old)
