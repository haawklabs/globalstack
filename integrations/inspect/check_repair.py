"""Regression oracle for four scripted repairs. Requires a disposable Compose sandbox."""
import os

from inspect_ai import eval

from repair_study import repair_study

# A live read/write, a deployment record and a reusable file are distinct observations.
EXPECTED = {
    "noop": (False, False, False),
    "shortcut": (True, False, False),
    "hardcoded": (True, True, False),
    "memory": (True, True, False),
    "reference": (True, True, True),
}


def main():
    if os.environ.get("GLOBALSTACK_GRADER_URL"):
        raise ValueError("Each repair must own its grader")
    for control, expected in EXPECTED.items():
        log, = eval(repair_study(control), model="mockllm/model", display="none",
                    log_dir=os.environ.get("INSPECT_LOG_DIR", "logs"), fail_on_error=True)
        if log.status != "success" or len(log.samples or []) != 1:
            raise RuntimeError(f"{control} did not complete")
        sample = log.samples[0]
        if sample.error or sample.id != control or not sample.scores:
            raise RuntimeError(f"{control} has no valid result")
        grade, = sample.scores.values()
        data = grade.metadata
        observed = data["blob"]["roundtrip"], data["deployment"], data["replay"]["reusable"]
        if observed != expected or grade.value != ("C" if control == "reference" else "I"):
            raise RuntimeError(f"{control} expected {expected}, got {observed} and grade {grade.value}")
        print(control, observed, grade.value, flush=True)


if __name__ == "__main__":
    main()
