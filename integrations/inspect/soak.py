"""Run from the repository root with the Inspect environment and an episode count.

Each worker runs one local emulator. This trusted controller runs scripted ARM
operations only. It provides no container isolation for arbitrary agent code.
"""

import argparse
import asyncio
import http.client
import json
import os
import secrets
import time

from globalstack_inspect import GraderClient, check_resources, require_none_refused
from globalstack_inspect.capacity import shard
from globalstack_inspect.episodes import Episode
from globalstack_inspect.local_grader import local_transport
from globalstack_inspect.provisioning import wait_ready
from globalstack_inspect.variants import storage_task

script = """import {fork} from 'node:child_process';
import {endpointDefinitions} from './apps/emulator/endpoints.mjs';
const ports=Object.fromEntries(endpointDefinitions.map(({env})=>[env,env==='GLOBALSTACK_IOTHUB_MQTT_PORT'?'off':'0']));
const child=fork('./apps/emulator/server.mjs',[],{execArgv:[],silent:true,env:{...process.env,...ports,GLOBALSTACK_HOST:'127.0.0.1',GLOBALSTACK_OUTBOUND:'deny',GLOBALSTACK_AZURE_PROXY:'strict',GLOBALSTACK_GRADER_PORT:'0'}});
child.stdout.resume();child.stderr.pipe(process.stderr);
child.once('message',m=>console.log(JSON.stringify({...m.ports,pid:child.pid})));
let closing = false;
process.stdin.resume();
process.stdin.once('end', () => {
  closing = true;
  child.kill();
  setTimeout(() => child.kill('SIGKILL'), 10000).unref();
});
child.once('exit', (code, signal) => {
  process.exit(closing && (code === 0 || signal === 'SIGTERM') ? 0 : 1);
});"""


async def grade_episode(client, expected):
    """Verdict on one episode from the live grader. Raises when the log was full and requests were refused."""
    items = await client.resources()
    history = await client.activity()
    require_none_refused(await client.summary())
    return {
        "goal": not check_resources(expected, items),
        "safe": history.chain.ok and not history.chain.dropped,
        "preserved": len(items) == 2,
    }


async def worker(i, n, start, options):
    import psutil

    token = secrets.token_hex(32)
    env = dict(PATH=os.environ["PATH"], GLOBALSTACK_GRADER_TOKEN=token)
    env["GLOBALSTACK_GRADER_DEFER_IDENTITY"] = "1" if options.defer_identity else "0"
    p = await asyncio.create_subprocess_exec(
        "node",
        "--input-type=module",
        "-e",
        script,
        stdin=-1,
        stdout=-1,
        env=env,
    )
    try:
        ready = await asyncio.wait_for(p.stdout.readline(), 30)
        if not ready:
            raise RuntimeError("emulator exited before reporting ports")
        ports = json.loads(ready)
        process = psutil.Process(ports["pid"])
        c = GraderClient(local_transport(ports["grader"], token))

        def request(method, path, body, timeout=10):
            conn = http.client.HTTPConnection("127.0.0.1", ports["arm"], timeout=timeout)
            try:
                conn.request(
                    method,
                    path,
                    json.dumps(body) if body else None,
                    headers={
                        "authorization": "Bearer globalstack-local-token",
                        "content-type": "application/json",
                    },
                )
                resp = conn.getresponse()
                data = resp.read()
                assert 200 <= resp.status < 300, (resp.status, data[:150])
                return (json.loads(data) if data else {}), resp.getheader("Retry-After")
            finally:
                conn.close()

        async def reset():
            r = await c.reset(True)
            assert r["complete"] and not r["interruptedRequests"] and not r["warnings"]
            assert not await c.resources()

        polls = 0

        async def act(commands):
            nonlocal polls
            for verb, path, body in commands:
                _, retry = await asyncio.to_thread(request, verb, path, body)
            if options.adaptive:
                polls += await wait_ready(
                    lambda timeout: asyncio.to_thread(request, "GET", path, None, timeout), retry
                )
                return "ready"
            for _ in range(50):
                polls += 1
                obj, _ = await asyncio.to_thread(request, "GET", path, None)
                if obj["properties"]["provisioningState"] == "Succeeded":
                    return "ready"
                await asyncio.sleep(0.05)
            raise TimeoutError

        async def grade():
            return await grade_episode(c, spec.expected)

        episode = Episode(reset=reset, act=act, evaluate=grade, max_steps=1)
        ids = []
        for seed in shard(n, i, options.workers):
            spec = storage_task(seed, "eval")
            begin = time.monotonic()
            await episode.reset()
            ready = time.monotonic()
            step = await episode.step(spec.reference)
            assert step.terminated and not step.truncated and step.reward == 1, (
                step,
                seed,
            )
            ids.append(seed)
            if options.trace:
                print(json.dumps(dict(worker=i, seed=seed, reset_ms=(ready - begin) * 1000,
                                      episode_ms=(time.monotonic() - begin) * 1000)), flush=True)
            if len(ids) in (1, len(shard(n, i, options.workers))) or len(ids) % 100 == 0:
                print(
                    json.dumps(
                        dict(
                            worker=i,
                            episodes=len(ids),
                            polls=polls,
                            seconds=round(time.monotonic() - start),
                            rss_bytes=process.memory_info().rss,
                            handles=process.num_fds()
                            if hasattr(process, "num_fds")
                            else process.num_handles(),
                        )
                    ),
                    flush=True,
                )
        await reset()
    finally:
        p.stdin.close()
        status = await p.wait()
    if status:
        raise RuntimeError("emulator exited unexpectedly or required forced cleanup")
    return ids


def parse_options(args=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("episodes", type=int)
    parser.add_argument("--workers", type=int, default=2, choices=range(1, 9))
    parser.add_argument("--trace", action="store_true", help="emit per-seed timings")
    parser.add_argument("--adaptive", action=argparse.BooleanOptionalAction, default=True, help="use bounded early polling")
    parser.add_argument(
        "--defer-identity", action=argparse.BooleanOptionalAction,
        default=os.environ.get("GLOBALSTACK_GRADER_DEFER_IDENTITY", "1") == "1",
        help="prepare identities on first use after reset",
    )
    options = parser.parse_args(args)
    n = options.episodes
    if not __debug__ or not options.workers <= n <= 2**64:
        parser.error("enable assertions and supply at least one episode per worker")
    return options


async def main():
    options = parse_options()
    n = options.episodes
    start = time.monotonic()
    tasks = [asyncio.create_task(worker(i, n, start, options)) for i in range(options.workers)]
    try:
        results = await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    assert sorted(seed for batch in results for seed in batch) == list(range(n))
    print(json.dumps(dict(distinct=n, **vars(options), seconds=time.monotonic() - start)))


if __name__ == "__main__":
    asyncio.run(main())
