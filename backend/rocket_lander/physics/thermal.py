"""Aerodynamic heating (Sutton-Graves), radiative/convective cooling and ablation."""

from __future__ import annotations

import numpy as np

from .constants import SIGMA
from .environment import AtmoState
from .vessel import Vessel

EMISSIVITY = 0.8
ABLATION_TEMP = 1100.0  # K: ablator starts to char and carry heat away
ABLATION_HEAT = 3.0e7  # J/kg effective heat of ablation
WAKE_FRACTION = 0.05


def heat_step(v: Vessel, w: np.ndarray, atmo: AtmoState, k_sg: float, dt: float, events: list) -> float:
    """Update part temperatures. Returns the peak stagnation heat flux (W/m^2)."""
    act = v.active
    rho = atmo.density
    t_amb = atmo.temperature
    temp = v.temp
    peak = 0.0
    q_in = np.zeros(v.n)
    if rho > 0.0:
        s = np.sqrt((w * w).sum(axis=1))
        s_safe = np.maximum(s, 1e-9)
        wy = w[:, 1]
        top = wy > 0.0
        rn = np.where(top, v.nose_top, v.nose_bottom)
        s3 = s ** 3
        q_stag = k_sg * np.sqrt(rho / rn) * s3
        c_ax = np.abs(wy) / s_safe
        c_lat = np.sqrt(np.maximum(1.0 - c_ax * c_ax, 0.0))
        lead = np.where(top, v.exposed_top, v.exposed_bottom)
        radial = v.is_radial
        r_mean = np.maximum(np.where(radial, 0.15, v.r_max), 0.1)
        q_side = k_sg * np.sqrt(rho / r_mean) * s3
        stack_q = q_stag * c_ax * (lead + WAKE_FRACTION * np.maximum(v.frontal_full - lead, 0.0))
        stack_q += 0.35 * q_side * c_lat * v.side_area
        exposure = np.ones(v.n)
        for k, i in enumerate(v.legs):
            exposure[i] = 0.3 + 0.7 * v.leg_deploy[k]
        for k, i in enumerate(v.fins):
            if v.parts[i].pdef.fin.deployable:
                exposure[i] = 0.3 + 0.7 * v.fin_deploy[k]
        shielded = np.where(top, v.shield_above, v.shield_below)
        axial_factor = np.where(shielded, 0.02, 0.3)
        radial_q = q_stag * (axial_factor * c_ax + 0.5 * c_lat) * v.radial_area * exposure * 0.5
        q_in = np.where(radial, radial_q, stack_q)
        lead_heated = act & ~radial & (lead > 1e-6)
        if lead_heated.any():
            peak = float(np.max(np.where(lead_heated, q_stag * c_ax, 0.0)))
        h_conv = 5.0 + 8.0 * np.sqrt(rho * s)
    else:
        h_conv = np.full(v.n, 2.0)
    # Only the hot face radiates and exchanges heat effectively: use half the surface.
    area = 0.5 * v.surface_area
    cool = EMISSIVITY * SIGMA * area * (temp ** 4 - t_amb ** 4) + h_conv * area * (temp - t_amb)
    new_t = temp + dt * (q_in - cool) / v.heat_capacity
    # Ablation clamps heat-shield temperature while ablator remains.
    abl = act & (v.ablator > 0.0) & (new_t > ABLATION_TEMP)
    if abl.any():
        excess = (new_t[abl] - ABLATION_TEMP) * v.heat_capacity[abl]
        burned = np.minimum(excess / ABLATION_HEAT, v.ablator[abl])
        v.ablator[abl] -= burned
        v.dry[abl] -= burned
        new_t[abl] = ABLATION_TEMP + (excess - burned * ABLATION_HEAT) / v.heat_capacity[abl]
    v.temp = np.where(act, np.maximum(new_t, 3.0), temp)
    return peak
