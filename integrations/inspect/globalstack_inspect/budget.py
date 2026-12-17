"""Per-episode simulation. All prices and budgets use the same integer unit."""

from dataclasses import dataclass


def _natural(value):
    if type(value) is not int or value < 0:
        raise ValueError("nonnegative integer required")
    return value


@dataclass(frozen=True)
class Meter:
    unit_price: int
    quota: int

    def __post_init__(self):
        _natural(self.unit_price)
        _natural(self.quota)


class Budget:
    """Trusted controller ledger. Logical time is independent of cloud service time."""

    def __init__(self, meters: dict[str, Meter], *, max_cost: int, max_ms: int):
        if not meters or not all(isinstance(k, str) and k and isinstance(v, Meter) for k, v in meters.items()):
            raise ValueError("a priced meter catalog is required")
        self._meters = dict(meters)
        self._max_cost = _natural(max_cost)
        self._max_ms = _natural(max_ms)
        self._usage = dict.fromkeys(meters, 0)
        self._ms = self._cost = 0

    def record(self, name: str, quantity: int, *, elapsed_ms: int):
        """Commit the whole observation or raise without consuming any budget."""
        if name not in self._meters:
            raise ValueError("unpriced meter")
        meter = self._meters[name]
        amount = self._usage[name] + _natural(quantity)
        cost = self._cost + quantity * meter.unit_price
        ms = self._ms + _natural(elapsed_ms)
        if amount > meter.quota:
            raise OverflowError("quota exceeded")
        if cost > self._max_cost:
            raise OverflowError("cost exceeded")
        if ms > self._max_ms:
            raise OverflowError("time exceeded")
        self._usage[name], self._cost, self._ms = amount, cost, ms

    def summary(self):
        return {"usage": dict(self._usage), "cost": self._cost, "elapsed_ms": self._ms}
