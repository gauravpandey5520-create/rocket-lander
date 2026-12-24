from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Optional

from .schema import F, Model


@dataclass(kw_only=True)
class EngineSpec(Model):
    thrust_vac: float = F(gt=0, description="Vacuum thrust (N)")
    isp_vac: float = F(gt=0, description="Vacuum specific impulse (s)")
    exit_area: float = F(gt=0, description="Nozzle exit area (m^2); thrust drops by ambient pressure x area")
    min_throttle: float = F(0.0, ge=0, le=1)
    gimbal: float = F(0.0, ge=0, le=15, description="Max gimbal angle (deg)")
    gimbal_rate: float = F(30.0, gt=0, description="Gimbal slew rate (deg/s)")
    throttle_rate: float = F(2.5, gt=0, description="Throttle change rate (fraction per second)")


@dataclass(kw_only=True)
class RcsSpec(Model):
    thrust: float = F(gt=0, description="Thrust per nozzle (N)")
    isp: float = F(gt=0, description="Specific impulse (s)")


@dataclass(kw_only=True)
class ChuteSpec(Model):
    canopy_diameter: float = F(gt=0, description="Fully open canopy diameter (m)")
    cd: float = F(0.8, gt=0)
    max_q: float = F(gt=0, description="Canopy rips if dynamic pressure exceeds this (Pa)")
    max_mach: float = F(1.0, gt=0, description="Armed chutes only deploy below this Mach number")
    deploy_time: float = F(2.5, gt=0, description="Time to fully inflate (s)")
    deploy_altitude: float = F(0.0, ge=0, description="Armed chutes wait until below this height above ground (m); 0 = any")


@dataclass(kw_only=True)
class LegSpec(Model):
    length: float = F(gt=0, description="Strut length (m)")
    spread: float = F(30.0, ge=0, le=70, description="Deployed angle from the vertical (deg)")
    stroke: float = F(0.3, gt=0, description="Shock absorber travel (m)")
    deploy_time: float = F(1.5, gt=0)


@dataclass(kw_only=True)
class FinSpec(Model):
    area: float = F(gt=0, description="Planform area (m^2)")
    max_deflection: float = F(0.0, ge=0, le=45, description="0 = fixed fin, >0 = steerable (deg)")
    deflection_rate: float = F(60.0, gt=0, description="deg/s")
    deployable: bool = False
    deploy_time: float = F(1.0, gt=0)


@dataclass(kw_only=True)
class AirbrakeSpec(Model):
    area: float = F(gt=0)
    cd: float = F(1.2, gt=0)
    deploy_time: float = F(1.0, gt=0)


@dataclass(kw_only=True)
class DecouplerSpec(Model):
    impulse: float = F(gt=0, description="Separation impulse (N s)")


@dataclass(kw_only=True)
class PartDef(Model):
    id: str
    name: str
    category: Literal[
        "command", "nose", "tank", "adapter", "engine", "heatshield", "decoupler",
        "parachute", "fin", "gridfin", "airbrake", "leg", "rcs",
    ]
    description: str = ""
    attach: Literal["stack", "radial"] = "stack"
    mass: float = F(gt=0, description="Dry mass (kg), including ablator")
    length: float = F(gt=0, description="Size along the ship axis (m)")
    diameter_top: float = F(0.0, ge=0, description="Stack parts: top diameter (m)")
    diameter_bottom: float = F(0.0, ge=0, description="Stack parts: bottom diameter (m)")
    span: float = F(0.0, ge=0, description="Radial parts: how far the part sticks out (m)")
    color: str = "#cccccc"
    max_temp: float = F(1200.0, gt=0, description="Part is destroyed above this temperature (K)")
    max_q: float = F(150_000.0, gt=0, description="Dynamic pressure limit (Pa)")
    max_g: float = F(40.0, gt=0, description="Acceleration limit (g)")
    max_impact: float = F(6.0, gt=0, description="Max survivable impact speed (m/s)")
    cd_top: float = F(0.8, ge=0, description="Drag coefficient when the flow hits the top face")
    cd_bottom: float = F(0.8, ge=0, description="Drag coefficient when the flow hits the bottom face")
    cd_side: float = F(1.0, ge=0, description="Cross-flow drag coefficient")
    nose_radius_top: float = F(0.0, ge=0, description="Effective nose radius for heating, top (m); 0 = auto")
    nose_radius_bottom: float = F(0.0, ge=0, description="Effective nose radius for heating, bottom (m); 0 = auto")
    fuel: float = F(0.0, ge=0, description="Liquid propellant capacity (kg)")
    mono: float = F(0.0, ge=0, description="RCS monopropellant capacity (kg)")
    ablator: float = F(0.0, ge=0, description="Heat-shield ablator mass (kg), part of 'mass'")
    command: bool = False
    crew: int = 0
    reaction_wheel: float = F(0.0, ge=0, description="Reaction wheel torque per axis (N m)")
    engine: Optional[EngineSpec] = None
    rcs: Optional[RcsSpec] = None
    chute: Optional[ChuteSpec] = None
    leg: Optional[LegSpec] = None
    fin: Optional[FinSpec] = None
    airbrake: Optional[AirbrakeSpec] = None
    decoupler: Optional[DecouplerSpec] = None
