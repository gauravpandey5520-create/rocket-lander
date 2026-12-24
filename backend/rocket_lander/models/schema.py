"""A tiny dataclass-based schema layer: validation, defaults and dict conversion.

The backend deliberately depends only on the Python standard library and numpy, so this
module replaces what pydantic would normally provide.
"""

from __future__ import annotations

import dataclasses
import math
import types
import typing
from dataclasses import MISSING, field, fields


class ValidationError(ValueError):
    pass


def F(default=MISSING, *, default_factory=MISSING, ge=None, le=None, gt=None, description: str = ""):
    """Declare a field with optional numeric bounds and a description."""
    meta = {"ge": ge, "le": le, "gt": gt, "description": description}
    if default_factory is not MISSING:
        return field(default_factory=default_factory, metadata=meta)
    if default is MISSING:
        return field(metadata=meta)
    return field(default=default, metadata=meta)


_HINTS: dict[type, dict] = {}


def _hints(cls: type) -> dict:
    h = _HINTS.get(cls)
    if h is None:
        h = typing.get_type_hints(cls)
        _HINTS[cls] = h
    return h


def _check_range(v, meta, path: str) -> None:
    ge, le, gt = meta.get("ge"), meta.get("le"), meta.get("gt")
    if ge is not None and v < ge:
        raise ValidationError(f"{path}: must be >= {ge} (got {v})")
    if le is not None and v > le:
        raise ValidationError(f"{path}: must be <= {le} (got {v})")
    if gt is not None and v <= gt:
        raise ValidationError(f"{path}: must be > {gt} (got {v})")


def _convert(tp, value, meta, path: str):
    origin = typing.get_origin(tp)
    args = typing.get_args(tp)
    if origin is typing.Union or origin is types.UnionType:
        if value is None and type(None) in args:
            return None
        inner = [a for a in args if a is not type(None)]
        return _convert(inner[0], value, meta, path)
    if origin is typing.Literal:
        if value not in args:
            raise ValidationError(f"{path}: must be one of {list(args)} (got {value!r})")
        return value
    if origin is list:
        if not isinstance(value, list):
            raise ValidationError(f"{path}: expected a list")
        return [_convert(args[0], v, {}, f"{path}[{i}]") for i, v in enumerate(value)]
    if tp is bool:
        if not isinstance(value, bool):
            raise ValidationError(f"{path}: expected true/false")
        return value
    if tp is int:
        if isinstance(value, bool) or not isinstance(value, (int, float)) or int(value) != value:
            raise ValidationError(f"{path}: expected an integer")
        v = int(value)
        _check_range(v, meta, path)
        return v
    if tp is float:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValidationError(f"{path}: expected a number")
        v = float(value)
        if not math.isfinite(v):
            raise ValidationError(f"{path}: must be finite")
        _check_range(v, meta, path)
        return v
    if tp is str:
        if not isinstance(value, str):
            raise ValidationError(f"{path}: expected text")
        if len(value) > 2000:
            raise ValidationError(f"{path}: text too long")
        return value
    if isinstance(tp, type) and issubclass(tp, Model):
        if isinstance(value, tp):
            return value
        return tp.from_dict(value, path + ".")
    raise ValidationError(f"{path}: unsupported field type {tp!r}")


def _dump(v):
    if isinstance(v, Model):
        return v.to_dict()
    if isinstance(v, list):
        return [_dump(x) for x in v]
    return v


class Model:
    """Base class for schema dataclasses (decorate subclasses with ``@dataclass(kw_only=True)``)."""

    @classmethod
    def from_dict(cls, data, path: str = ""):
        if not isinstance(data, dict):
            raise ValidationError(f"{path or cls.__name__}: expected an object")
        hints = _hints(cls)
        kwargs = {}
        for f in fields(cls):
            p = f"{path}{f.name}"
            if f.name in data:
                kwargs[f.name] = _convert(hints[f.name], data[f.name], f.metadata, p)
            elif f.default is MISSING and f.default_factory is MISSING:
                raise ValidationError(f"{p}: field required")
        obj = cls(**kwargs)
        obj.validate(path)
        return obj

    def validate(self, path: str = "") -> None:
        """Hook for cross-field checks."""

    def to_dict(self) -> dict:
        return {f.name: _dump(getattr(self, f.name)) for f in fields(self)}

    def copy(self, **changes):
        return dataclasses.replace(self, **changes)

    @classmethod
    def describe(cls) -> dict:
        """Field bounds and descriptions, used by the UI for slider ranges."""
        out = {}
        for f in fields(cls):
            meta = {k: v for k, v in f.metadata.items() if v not in (None, "")}
            if meta:
                out[f.name] = meta
        return out
