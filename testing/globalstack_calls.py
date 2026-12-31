"""Assertions on the calls between resources that a running GlobalStack recorded.

Works with pytest, unittest and plain Python, and needs only the standard library.
A filter is a dict with source, target, operation, since and until. Times are datetimes with a time zone, or strings.
"""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

_POLL_SECONDS = 0.05


def _line(call):
    status = "in progress" if call["status"] is None else call["status"]
    return f"  {call['time']} {call['source']} -> {call['target']} {call['operation']} {call['path']} {status}"


def recorded_calls(filter=None, *, endpoint=None, access_token=None):
    """The answer of /_globalstack/calls: a dict with time, value and gaps."""
    endpoint = endpoint or os.environ.get("GLOBALSTACK_ENDPOINT", "http://127.0.0.1:4770")
    access_token = access_token or os.environ.get("GLOBALSTACK_AZURE_ACCESS_TOKEN", "globalstack-local-token")
    query = {}
    for name, value in (filter or {}).items():
        if value is None:
            raise TypeError(f"The filter '{name}' has no value.")
        query[name] = value.isoformat() if hasattr(value, "isoformat") else value
    request = urllib.request.Request(
        f"{endpoint.rstrip('/')}/_globalstack/calls?{urllib.parse.urlencode(query)}",
        headers={"authorization": f"Bearer {access_token}"},
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"GlobalStack answered {error.code}: {error.read().decode()}") from None
    except OSError as error:
        raise RuntimeError(
            f"GlobalStack does not answer at {endpoint} ({getattr(error, 'reason', error)}). "
            "Start it, or name its address in GLOBALSTACK_ENDPOINT or the argument endpoint."
        ) from error


def _wait_for(filters, timeout, options):
    if not filters:
        raise TypeError("Give at least one filter.")
    deadline = time.monotonic() + timeout
    while True:
        found = []
        for wanted in filters:
            answer = recorded_calls(wanted, **options)
            after = found[-1]["seq"] if found else 0
            call = next((item for item in answer["value"] if item["status"] is not None and item["seq"] > after), None)
            if call is None:
                break
            found.append(call)
        if len(found) == len(filters):
            return found, answer
        if time.monotonic() >= deadline:
            lines = [f"No finished call matches {filters[len(found)]}{' after:' if found else '.'}", *map(_line, found)]
            if answer["value"]:
                lines += ["Calls that match the filter alone:", *map(_line, answer["value"])]
            raise AssertionError("\n".join(lines + answer["gaps"]))
        time.sleep(_POLL_SECONDS)


def assert_called(filter, *, timeout=2.0, **options):
    """Waits until a finished call matches the filter. Returns every finished call that matches."""
    _, answer = _wait_for([filter], timeout, options)
    return [call for call in answer["value"] if call["status"] is not None]


def assert_called_in_order(filters, *, timeout=2.0, **options):
    """Waits until each filter has a finished call that began after the call of the filter before it. Returns those calls."""
    return _wait_for(filters, timeout, options)[0]


def assert_not_called(filter, **options):
    """Fails when a call since `since` matches the filter, also one in progress, and when the record can lack such a call."""
    if not filter.get("since"):
        raise TypeError("Give 'since', the time from which no call may have begun.")
    answer = recorded_calls(filter, **options)
    if answer["value"]:
        lines = [f"Expected no call that matches {filter}, found {len(answer['value'])}:", *map(_line, answer["value"])]
        raise AssertionError("\n".join(lines))
    if answer["gaps"]:
        raise AssertionError("\n".join([f"Cannot tell that no call matches {filter}:", *answer["gaps"]]))
