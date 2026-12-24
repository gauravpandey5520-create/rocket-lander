from __future__ import annotations

from dataclasses import dataclass

from .schema import F, Model, ValidationError

ALLOWED_SYMMETRY = (1, 2, 3, 4, 6, 8)


@dataclass(kw_only=True)
class RadialGroup(Model):
    """A radially attached part repeated symmetrically around the stack part it belongs to."""

    part: str
    count: int = F(4, description="Symmetry: number of copies evenly spaced around the hull")
    position: float = F(0.5, ge=0.0, le=1.0, description="Attach height along the parent: 0 = top, 1 = bottom")
    angle: float = F(0.0, ge=-360.0, le=360.0, description="Angular offset of the first copy (deg)")

    def validate(self, path: str = "") -> None:
        if self.count not in ALLOWED_SYMMETRY:
            raise ValidationError(f"{path}count: must be one of {list(ALLOWED_SYMMETRY)}")


@dataclass(kw_only=True)
class StackEntry(Model):
    part: str
    fill: float = F(1.0, ge=0.0, le=1.0, description="Initial propellant fill fraction")
    radial: list[RadialGroup] = F(default_factory=list)

    def validate(self, path: str = "") -> None:
        if len(self.radial) > 8:
            raise ValidationError(f"{path}radial: at most 8 radial groups per stack part")


@dataclass(kw_only=True)
class ShipDesign(Model):
    """A ship is a vertical stack of parts (top to bottom) with symmetric radial attachments."""

    id: str = "custom"
    name: str = "Custom Ship"
    description: str = ""
    stack: list[StackEntry]

    def validate(self, path: str = "") -> None:
        if not 1 <= len(self.stack) <= 40:
            raise ValidationError(f"{path}stack: a ship needs between 1 and 40 stack parts")
