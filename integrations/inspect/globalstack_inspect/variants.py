"""Seeded development fixtures. Only send the prompt to the agent."""

import hashlib
from dataclasses import dataclass

from .checks import SUBSCRIPTION_ID


@dataclass(frozen=True)
class Exercise:
    prompt: str
    expected: list[dict]
    reference: list[tuple[str, str, dict]]


def storage_task(seed: int, split: str) -> Exercise:
    """Build relative ARM requests. Poll accepted writes to completion on an isolated emulator."""
    if type(seed) is not int or not 0 <= seed < 2**64 or split not in ("train", "eval"):
        raise ValueError("expected a uint64 seed and train or eval")
    key = hashlib.sha256(f"storage-v1/{split}/{seed}".encode()).hexdigest()
    suffix = split[0] + key[:16]
    group = "rg-" + suffix
    account = "gs" + suffix
    region = ("eastus", "westeurope")[int(key[-1], 16) % 2]
    resource = "Microsoft.Storage/storageAccounts"
    base = f"/subscriptions/{SUBSCRIPTION_ID}/resourceGroups/{group}"
    body = {"location": region, "kind": "StorageV2", "sku": {"name": "Standard_LRS"}, "properties": {}}
    return Exercise(
        prompt=f"Create resource group {group} and StorageV2 account {account} in it, both in {region}. Use Standard_LRS. Wait for provisioning to succeed.",
        expected=[
            {"type": "Microsoft.Resources/resourceGroups", "name": group, "properties": {"location": region}},
            {"type": resource, "resourceGroup": group, "name": account,
             "properties": {"location": region, "kind": "StorageV2", "sku.name": "Standard_LRS", "provisioningState": "Succeeded"}},
        ],
        reference=[
            ("PUT", base + "?api-version=2022-09-01", {"location": region}),
            ("PUT", f"{base}/providers/{resource}/{account}?api-version=2023-05-01", body),
        ],
    )
