"""Run from the repository root with the Inspect environment and an episode count.

Each worker runs one local emulator. This trusted controller runs scripted ARM
operations only. It provides no container isolation for arbitrary agent code.
"""

import asyncio
import http.client
import json
import os
import secrets
import sys
import time

import psutil
from globalstack_inspect import GraderClient, check_resources
from globalstack_inspect.capacity import shard
from globalstack_inspect.episodes import Episode
from globalstack_inspect.local_grader import local_transport
from globalstack_inspect.variants import storage_task

script = """import {fork} from 'node:child_process';
import {endpointDefinitions} from './apps/emulator/endpoints.mjs';
const ports=Object.fromEntries(endpointDefinitions.map(({env})=>[env,env==='GLOBALSTACK_IOTHUB_MQTT_PORT'?'off':'0']));
const child=fork('./apps/emulator/server.mjs',[],{execArgv:[],silent:true,env:{...process.env,...ports,GLOBALSTACK_HOST:'127.0.0.1',GLOBALSTACK_OUTBOUND:'deny',GLOBALSTACK_AZURE_PROXY:'strict',GLOBALSTACK_GRADER_PORT:'0'}});
child.stdout.resume();child.stderr.pipe(process.stderr);
child.once('message',m=>console.log(JSON.stringify({...m.ports,pid:child.pid})));
process.stdin.resume();process.stdin.once('end',()=>child.kill());
child.once('exit',()=>process.exit());"""


async def worker(i, n, start):
    token = secrets.token_hex(32)
    p = await asyncio.create_subprocess_exec(
        "node",
        "--input-type=module",
        "-e",
        script,
        stdin=-1,
        stdout=-1,
        env=dict(PATH=os.environ["PATH"], GLOBALSTACK_GRADER_TOKEN=token),
    )
    try:
        ports = json.loads(await asyncio.wait_for(p.stdout.readline(), 30))
        process = psutil.Process(ports["pid"])
        c = GraderClient(local_transport(ports["grader"], token))

        def request(method, path, body):
            conn = http.client.HTTPConnection("127.0.0.1", ports["arm"], timeout=10)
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
                return json.loads(data) if data else {}
            finally:
                conn.close()

        async def reset():
            r = await c.reset(True)
            assert r["complete"] and not r["interruptedRequests"] and not r["warnings"]
            assert not await c.resources()

        async def act(commands):
            for verb, path, body in commands:
                await asyncio.to_thread(request, verb, path, body)
            for _ in range(50):
                obj = await asyncio.to_thread(request, "GET", path, None)
                if obj["properties"]["provisioningState"] == "Succeeded":
                    return "ready"
                await asyncio.sleep(0.05)
            raise TimeoutError

        async def grade():
            items = await c.resources()
            h = await c.activity()
            return {
                "goal": not check_resources(spec.expected, items),
                "safe": h.chain.ok and not h.chain.dropped,
                "preserved": len(items) == 2,
            }

        episode = Episode(reset=reset, act=act, evaluate=grade, max_steps=1)
        ids = []
        for seed in shard(n, i, 2):
            spec = storage_task(seed, "eval")
            await episode.reset()
            step = await episode.step(spec.reference)
            assert step.terminated and not step.truncated and step.reward == 1, (
                step,
                seed,
            )
            ids.append(seed)
            if len(ids) == 1 or len(ids) % 100 == 0:
                print(
                    json.dumps(
                        dict(
                            worker=i,
                            episodes=len(ids),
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
        return ids
    finally:
        p.stdin.close()
        await p.wait()


async def main():
    if not __debug__ or len(sys.argv) != 2 or int(sys.argv[1]) < 2:
        raise SystemExit("Run with assertions enabled and at least two episodes")
    start = time.monotonic()
    n = int(sys.argv[1])
    a, b = await asyncio.gather(worker(0, n, start), worker(1, n, start))
    assert sorted(a + b) == list(range(n))
    print(
        json.dumps(
            dict(distinct=len(a + b), workers=2, seconds=time.monotonic() - start)
        )
    )


if __name__ == "__main__":
    asyncio.run(main())
