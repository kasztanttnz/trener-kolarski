"""Turn the coach's step list (in % FTP) into a Garmin structured cycling workout."""

from __future__ import annotations

from typing import Any

from garminconnect.workout import (
    CadenceTarget,
    CustomPowerTarget,
    CyclingWorkout,
    ExecutableStep,
    RepeatGroup,
    WorkoutSegment,
    create_repeat_group,
    create_targeted_interval_step,
)

STEP_TYPES = {
    "warmup": {"stepTypeId": 1, "stepTypeKey": "warmup", "displayOrder": 1},
    "cooldown": {"stepTypeId": 2, "stepTypeKey": "cooldown", "displayOrder": 2},
    "interval": {"stepTypeId": 3, "stepTypeKey": "interval", "displayOrder": 3},
    "recovery": {"stepTypeId": 4, "stepTypeKey": "recovery", "displayOrder": 4},
}


class WorkoutSpecError(ValueError):
    pass


def _step(spec: dict[str, Any], order: int, ftp: float) -> ExecutableStep:
    kind = spec.get("kind")
    if kind not in STEP_TYPES:
        raise WorkoutSpecError(f"unknown step kind {kind!r}; use warmup/interval/recovery/cooldown/repeat")
    duration = float(spec.get("duration_s") or 0)
    if duration <= 0:
        raise WorkoutSpecError(f"step {order}: duration_s must be > 0")
    lo, hi = spec.get("low_pct"), spec.get("high_pct")
    target = None
    if lo is not None and hi is not None:
        target = CustomPowerTarget(lower_limit=round(ftp * lo / 100), upper_limit=round(ftp * hi / 100))
    cadence = None
    if spec.get("cadence_low") and spec.get("cadence_high"):
        cadence = CadenceTarget(lower_limit=spec["cadence_low"], upper_limit=spec["cadence_high"])
    if target is None and cadence is not None:
        target, cadence = cadence, None
    step = create_targeted_interval_step(duration, order, target=target, secondary_target=cadence)
    step.stepType = STEP_TYPES[kind]
    if spec.get("note"):
        step.description = str(spec["note"])[:500]
    return step


def _duration(spec: dict[str, Any]) -> float:
    if spec.get("kind") == "repeat":
        return int(spec.get("times", 1)) * sum(_duration(s) for s in spec.get("steps", []))
    return float(spec.get("duration_s") or 0)


def build(name: str, steps: list[dict[str, Any]], ftp: float, description: str = "") -> CyclingWorkout:
    order = 0

    def convert(items: list[dict[str, Any]], nested: bool = False) -> list[ExecutableStep | RepeatGroup]:
        nonlocal order
        out: list[ExecutableStep | RepeatGroup] = []
        for spec in items:
            order += 1
            if spec.get("kind") == "repeat":
                if nested:
                    raise WorkoutSpecError("nested repeat blocks are not supported by Garmin - flatten them")
                my_order = order
                children = convert(spec.get("steps") or [], nested=True)
                if not children:
                    raise WorkoutSpecError("repeat block needs steps")
                out.append(create_repeat_group(int(spec.get("times", 1)), children, my_order))
            else:
                out.append(_step(spec, order, ftp))
        return out

    workout_steps = convert(steps)
    return CyclingWorkout(
        workoutName=name[:80],
        description=description[:1000] or None,
        estimatedDurationInSecs=int(sum(_duration(s) for s in steps)),
        workoutSegments=[
            WorkoutSegment(
                segmentOrder=1,
                sportType={"sportTypeId": 2, "sportTypeKey": "cycling", "displayOrder": 2},
                workoutSteps=workout_steps,
            )
        ],
    )
