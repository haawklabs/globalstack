"""Helpers for reference solutions: scripted actions in the agent's container, without a model."""

from __future__ import annotations

from inspect_ai.solver import Generate, Solver, TaskState, solver
from inspect_ai.util import sandbox

from .environment import ARM_PRELUDE, ENVIRONMENT  # noqa: F401 - the tasks import ENVIRONMENT from here


@solver
def run_in_agent_container(script: str, with_prelude: bool = True) -> Solver:
    """Runs a Python script in the default sandbox and records its output as the completion."""

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        source = (ARM_PRELUDE if with_prelude else "") + script
        result = await sandbox().exec(["python3", "-"], input=source, timeout=120)
        state.output.completion = (result.stdout + result.stderr).strip()
        return state

    return solve
