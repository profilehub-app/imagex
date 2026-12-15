"""Canonical deterministic 1-Euro adaptive low-pass filter (Casiez et al., CHI 2012).

Provides 1D, 2D, and 4-point planar (quad/homography) trajectory smoothing for
IMAGEX Studio Motion/Camera Tracking:
- Eliminates high-frequency jitter during slow or stationary motion (`min_cutoff`).
- Eliminates lag during rapid motion by adaptively raising cutoff frequency (`beta`).
- Pure standard-library math, zero external dependencies, 100% deterministic.
"""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
import math
from typing import TypeAlias

Point2D: TypeAlias = tuple[float, float]
Quad4Point: TypeAlias = tuple[Point2D, Point2D, Point2D, Point2D]


def smoothing_factor(dt: float, cutoff: float) -> float:
    """Compute the exponential smoothing factor ``alpha`` in ``(0, 1]`` for ``dt`` and ``cutoff`` Hz."""
    if not math.isfinite(dt) or dt <= 0.0:
        raise ValueError(f"dt must be finite and > 0, got {dt!r}")
    if not math.isfinite(cutoff) or cutoff <= 0.0:
        raise ValueError(f"cutoff must be finite and > 0, got {cutoff!r}")
    r = 2.0 * math.pi * cutoff * dt
    return r / (r + 1.0)


def exponential_smoothing(alpha: float, x: float, x_prev: float) -> float:
    """Single-step exponential moving average."""
    return alpha * x + (1.0 - alpha) * x_prev


@dataclass(frozen=True, slots=True)
class OneEuroConfig:
    """Validated parameter bundle for the 1-Euro filter."""

    min_cutoff: float = 1.0
    beta: float = 0.007
    d_cutoff: float = 1.0
    default_dt: float = 1.0 / 30.0

    def __post_init__(self) -> None:
        if not math.isfinite(self.min_cutoff) or self.min_cutoff <= 0.0:
            raise ValueError(f"min_cutoff must be finite and > 0, got {self.min_cutoff!r}")
        if not math.isfinite(self.beta) or self.beta < 0.0:
            raise ValueError(f"beta must be finite and >= 0, got {self.beta!r}")
        if not math.isfinite(self.d_cutoff) or self.d_cutoff <= 0.0:
            raise ValueError(f"d_cutoff must be finite and > 0, got {self.d_cutoff!r}")
        if not math.isfinite(self.default_dt) or self.default_dt <= 0.0:
            raise ValueError(f"default_dt must be finite and > 0, got {self.default_dt!r}")

    def to_dict(self) -> dict[str, float]:
        return {
            "minCutoff": self.min_cutoff,
            "beta": self.beta,
            "dCutoff": self.d_cutoff,
            "defaultDt": self.default_dt,
        }


class OneEuroFilter1D:
    """Canonical 1D 1-Euro filter with timestamp or fixed-``dt`` stepping."""

    def __init__(
        self,
        min_cutoff: float = 1.0,
        beta: float = 0.007,
        d_cutoff: float = 1.0,
        *,
        default_dt: float = 1.0 / 30.0,
    ) -> None:
        self._config = OneEuroConfig(
            min_cutoff=float(min_cutoff),
            beta=float(beta),
            d_cutoff=float(d_cutoff),
            default_dt=float(default_dt),
        )
        self._x_prev: float | None = None
        self._dx_prev: float = 0.0
        self._t_prev: float | None = None

    @property
    def config(self) -> OneEuroConfig:
        return self._config

    @property
    def min_cutoff(self) -> float:
        return self._config.min_cutoff

    @property
    def beta(self) -> float:
        return self._config.beta

    @property
    def d_cutoff(self) -> float:
        return self._config.d_cutoff

    @property
    def default_dt(self) -> float:
        return self._config.default_dt

    def reset(self) -> None:
        """Clear internal state so the next sample initializes the filter fresh."""
        self._x_prev = None
        self._dx_prev = 0.0
        self._t_prev = None

    def filter(
        self,
        value: float,
        timestamp: float | None = None,
        *,
        dt: float | None = None,
    ) -> float:
        """Filter a single scalar observation and return the smoothed value."""
        x = float(value)
        if not math.isfinite(x):
            raise ValueError(f"value must be finite, got {value!r}")

        if self._x_prev is None:
            self._x_prev = x
            self._dx_prev = 0.0
            self._t_prev = float(timestamp) if timestamp is not None else 0.0
            return x

        if dt is not None:
            step_dt = float(dt)
            if timestamp is not None:
                self._t_prev = float(timestamp)
            elif self._t_prev is not None:
                self._t_prev += step_dt
        elif timestamp is not None:
            t_now = float(timestamp)
            if not math.isfinite(t_now):
                raise ValueError(f"timestamp must be finite, got {timestamp!r}")
            prev_t = self._t_prev if self._t_prev is not None else 0.0
            delta = t_now - prev_t
            step_dt = delta if delta > 1e-9 else self._config.default_dt
            self._t_prev = t_now
        else:
            step_dt = self._config.default_dt
            if self._t_prev is not None:
                self._t_prev += step_dt

        if not math.isfinite(step_dt) or step_dt <= 0.0:
            raise ValueError(f"Effective dt must be finite and > 0, got {step_dt!r}")

        # 1. Estimate filtered derivative
        a_d = smoothing_factor(step_dt, self._config.d_cutoff)
        dx = (x - self._x_prev) / step_dt
        dx_hat = exponential_smoothing(a_d, dx, self._dx_prev)

        # 2. Adapt signal cutoff based on speed
        cutoff = self._config.min_cutoff + self._config.beta * abs(dx_hat)
        a = smoothing_factor(step_dt, cutoff)
        x_hat = exponential_smoothing(a, x, self._x_prev)

        self._x_prev = x_hat
        self._dx_prev = dx_hat
        return x_hat

    def __call__(
        self,
        value: float,
        timestamp: float | None = None,
        *,
        dt: float | None = None,
    ) -> float:
        return self.filter(value, timestamp, dt=dt)

    def filter_series(
        self,
        values: Sequence[float],
        timestamps: Sequence[float] | None = None,
        *,
        default_dt: float | None = None,
        reset_before: bool = True,
    ) -> list[float]:
        """Filter an entire 1D sequence deterministically."""
        if timestamps is not None and len(timestamps) != len(values):
            raise ValueError(
                f"timestamps length ({len(timestamps)}) must match values length ({len(values)})"
            )
        if reset_before:
            self.reset()
        step_dt = float(default_dt) if default_dt is not None else self._config.default_dt
        out: list[float] = []
        for idx, val in enumerate(values):
            if timestamps is not None:
                out.append(self.filter(val, timestamp=float(timestamps[idx])))
            else:
                out.append(self.filter(val, dt=step_dt if idx > 0 else None))
        return out


class OneEuroFilter2D:
    """2D trajectory 1-Euro filter with independent X and Y channels."""

    def __init__(
        self,
        min_cutoff: float = 1.0,
        beta: float = 0.007,
        d_cutoff: float = 1.0,
        *,
        default_dt: float = 1.0 / 30.0,
    ) -> None:
        self._fx = OneEuroFilter1D(min_cutoff, beta, d_cutoff, default_dt=default_dt)
        self._fy = OneEuroFilter1D(min_cutoff, beta, d_cutoff, default_dt=default_dt)

    @property
    def config(self) -> OneEuroConfig:
        return self._fx.config

    def reset(self) -> None:
        self._fx.reset()
        self._fy.reset()

    def filter(
        self,
        x: float,
        y: float,
        timestamp: float | None = None,
        *,
        dt: float | None = None,
    ) -> Point2D:
        return (
            self._fx.filter(x, timestamp=timestamp, dt=dt),
            self._fy.filter(y, timestamp=timestamp, dt=dt),
        )

    def __call__(
        self,
        point: Point2D,
        timestamp: float | None = None,
        *,
        dt: float | None = None,
    ) -> Point2D:
        return self.filter(point[0], point[1], timestamp=timestamp, dt=dt)

    def filter_series(
        self,
        points: Sequence[Point2D],
        timestamps: Sequence[float] | None = None,
        *,
        default_dt: float | None = None,
        reset_before: bool = True,
    ) -> list[Point2D]:
        if timestamps is not None and len(timestamps) != len(points):
            raise ValueError(
                f"timestamps length ({len(timestamps)}) must match points length ({len(points)})"
            )
        if reset_before:
            self.reset()
        step_dt = float(default_dt) if default_dt is not None else self._fx.default_dt
        out: list[Point2D] = []
        for idx, (x, y) in enumerate(points):
            if timestamps is not None:
                out.append(self.filter(x, y, timestamp=float(timestamps[idx])))
            else:
                out.append(self.filter(x, y, dt=step_dt if idx > 0 else None))
        return out


class OneEuroFilterPlanar4Point:
    """4-point planar quad (TL, TR, BR, BL) 1-Euro filter for perspective/planar tracking."""

    def __init__(
        self,
        min_cutoff: float = 1.0,
        beta: float = 0.007,
        d_cutoff: float = 1.0,
        *,
        default_dt: float = 1.0 / 30.0,
    ) -> None:
        self._corners: tuple[OneEuroFilter2D, OneEuroFilter2D, OneEuroFilter2D, OneEuroFilter2D] = (
            OneEuroFilter2D(min_cutoff, beta, d_cutoff, default_dt=default_dt),
            OneEuroFilter2D(min_cutoff, beta, d_cutoff, default_dt=default_dt),
            OneEuroFilter2D(min_cutoff, beta, d_cutoff, default_dt=default_dt),
            OneEuroFilter2D(min_cutoff, beta, d_cutoff, default_dt=default_dt),
        )

    @property
    def config(self) -> OneEuroConfig:
        return self._corners[0].config

    def reset(self) -> None:
        for ch in self._corners:
            ch.reset()

    def filter(
        self,
        corners: Sequence[Point2D],
        timestamp: float | None = None,
        *,
        dt: float | None = None,
    ) -> Quad4Point:
        if len(corners) != 4:
            raise ValueError(f"Expected exactly 4 planar corners, got {len(corners)}")
        c0 = self._corners[0].filter(corners[0][0], corners[0][1], timestamp=timestamp, dt=dt)
        c1 = self._corners[1].filter(corners[1][0], corners[1][1], timestamp=timestamp, dt=dt)
        c2 = self._corners[2].filter(corners[2][0], corners[2][1], timestamp=timestamp, dt=dt)
        c3 = self._corners[3].filter(corners[3][0], corners[3][1], timestamp=timestamp, dt=dt)
        return (c0, c1, c2, c3)

    def __call__(
        self,
        corners: Sequence[Point2D],
        timestamp: float | None = None,
        *,
        dt: float | None = None,
    ) -> Quad4Point:
        return self.filter(corners, timestamp=timestamp, dt=dt)

    def filter_series(
        self,
        quads: Sequence[Sequence[Point2D]],
        timestamps: Sequence[float] | None = None,
        *,
        default_dt: float | None = None,
        reset_before: bool = True,
    ) -> list[Quad4Point]:
        if timestamps is not None and len(timestamps) != len(quads):
            raise ValueError(
                f"timestamps length ({len(timestamps)}) must match quads length ({len(quads)})"
            )
        if reset_before:
            self.reset()
        step_dt = float(default_dt) if default_dt is not None else self._corners[0].config.default_dt
        out: list[Quad4Point] = []
        for idx, quad in enumerate(quads):
            if timestamps is not None:
                out.append(self.filter(quad, timestamp=float(timestamps[idx])))
            else:
                out.append(self.filter(quad, dt=step_dt if idx > 0 else None))
        return out


OneEuroFilter = OneEuroFilter1D

__all__ = [
    "OneEuroConfig",
    "OneEuroFilter",
    "OneEuroFilter1D",
    "OneEuroFilter2D",
    "OneEuroFilterPlanar4Point",
    "Point2D",
    "Quad4Point",
    "exponential_smoothing",
    "smoothing_factor",
]
