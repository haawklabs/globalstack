"""Construct literal edits without consulting the grading target."""
import re

FIELDS = frozenset(("priority", "sourceAddressPrefix", "destinationAddressPrefix", "sourcePortRange",
                    "destinationPortRange", "direction", "access", "protocol"))


def candidate(initial, answer):
    """Return live and saved properties. Only the provider decides semantic validity."""
    if initial.keys() != FIELDS:
        raise ValueError("unexpected initial rule")
    if not isinstance(answer, dict) or answer.keys() != {"field", "value", "action"}:
        raise ValueError("expected one edit")
    field, value, action = answer["field"], answer["value"], answer["action"]
    if (action not in ("save", "override") or not isinstance(field, str) or field not in FIELDS
            or not isinstance(value, str) or len(value) > 256 or not value.isprintable()
            or value.lstrip().startswith("[")):
        raise ValueError("invalid literal edit")
    if field == "priority":
        if not re.fullmatch("[0-9]{1,9}", value):
            raise ValueError("integer priority required")
        value = int(value)
    edited = {**initial, field: value}
    return edited, dict(edited if action == "save" else initial)
