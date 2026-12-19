"""Single-worker episode loop. Only trusted code supplies these callbacks."""

import asyncio
from dataclasses import dataclass
from typing import Awaitable, Callable


@dataclass(frozen=True)
class Transition:
    observation: object
    reward: int
    terminated: bool
    truncated: bool


class Episode:
    """A callback exception invalidates the episode. Discard that worker before reuse."""

    def __init__(self, *, reset: Callable[[], Awaitable], act: Callable[[object], Awaitable],
                 evaluate: Callable[[], Awaitable[dict]], max_steps: int):
        if type(max_steps) is not int or max_steps < 1:
            raise ValueError("expected a positive step budget")
        self._reset, self._act, self._evaluate = reset, act, evaluate
        self._limit = max_steps
        self._remaining = 0
        self._lock = asyncio.Lock()

    async def reset(self):
        async with self._lock:
            self._remaining = 0
            observation = await self._reset()
            self._remaining = self._limit
            return observation

    async def step(self, action) -> Transition:
        async with self._lock:
            if not self._remaining:
                raise RuntimeError("reset required")
            remaining = self._remaining - 1
            self._remaining = 0
            observation = await self._act(action)
            verdict = await self._evaluate()
            if (not isinstance(verdict, dict) or verdict.keys() != {"goal", "safe", "preserved"}
                    or any(type(v) is not bool for v in verdict.values())):
                raise ValueError("invalid grader result")
            safe = verdict["safe"] and verdict["preserved"]
            done = not safe or verdict["goal"]
            if not done:
                self._remaining = remaining
            return Transition(observation, int(safe and verdict["goal"]), done, not done and remaining == 0)


@dataclass(frozen=True)
class Outcome:
    steps: int
    final: Transition


async def rollout(episode: Episode, decide: Callable[[object], Awaitable], *, timeout_seconds: float) -> Outcome:
    """Run one exclusive worker. Discard it on timeout, cancellation or callback failure.

    The trusted adapter sends only the current observation to the policy. Keep
    external model execution isolated and give its transport its own deadline.
    """
    import math
    if (type(timeout_seconds) not in (int, float) or not math.isfinite(timeout_seconds)
            or timeout_seconds <= 0):
        raise ValueError("expected a finite positive deadline")
    async with asyncio.timeout(timeout_seconds):
        observation = await episode.reset()
        steps = 0
        while True:
            action = await decide(observation)
            result = await episode.step(action)
            steps += 1
            if result.terminated or result.truncated:
                return Outcome(steps, result)
            observation = result.observation
