"""Save and load user ships, planets, scenarios and replays as JSON files."""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path

from .models import PlanetConfig, Scenario, ShipDesign, ValidationError

KINDS = ("ships", "planets", "scenarios", "replays")
MAX_BYTES = {"ships": 200_000, "planets": 50_000, "scenarios": 50_000, "replays": 60_000_000}
_VALIDATORS = {"ships": ShipDesign, "planets": PlanetConfig, "scenarios": Scenario}


def saves_dir() -> Path:
    env = os.environ.get("ROCKET_LANDER_SAVES")
    base = Path(env) if env else Path(__file__).resolve().parents[2] / "saves"
    return base


def slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9_-]+", "-", name.strip().lower()).strip("-_")
    if not slug:
        raise ValidationError("name: please use letters or numbers")
    return slug[:64]


def _path(kind: str, name: str) -> Path:
    if kind not in KINDS:
        raise ValidationError(f"unknown save kind '{kind}'")
    return saves_dir() / kind / f"{slugify(name)}.json"


def list_saves(kind: str) -> list[dict]:
    if kind not in KINDS:
        raise ValidationError(f"unknown save kind '{kind}'")
    folder = saves_dir() / kind
    if not folder.exists():
        return []
    out = []
    for p in sorted(folder.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        title = p.stem
        if kind != "replays":
            try:
                with p.open("r", encoding="utf-8") as f:
                    title = json.load(f).get("name", p.stem)
            except (OSError, json.JSONDecodeError):
                continue
        out.append({"id": p.stem, "name": title, "modified": p.stat().st_mtime, "size": p.stat().st_size})
    return out


def load_save(kind: str, name: str) -> dict:
    path = _path(kind, name)
    if not path.exists():
        raise FileNotFoundError(name)
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def write_save(kind: str, name: str, data: dict) -> dict:
    path = _path(kind, name)
    if not isinstance(data, dict):
        raise ValidationError("save data must be an object")
    validator = _VALIDATORS.get(kind)
    if validator is not None:
        model = validator.from_dict(data)
        data = model.to_dict()
        data["id"] = path.stem
        if not data.get("name"):
            data["name"] = name
    text = json.dumps(data, separators=(",", ":"))
    if len(text) > MAX_BYTES[kind]:
        raise ValidationError(f"{kind} save is too large")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)
    return {"id": path.stem, "name": data.get("name", name), "modified": time.time()}


def delete_save(kind: str, name: str) -> bool:
    path = _path(kind, name)
    if path.exists():
        path.unlink()
        return True
    return False
