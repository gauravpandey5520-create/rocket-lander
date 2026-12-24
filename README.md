# Rocket Lander

Land a rocket on a planet that you design. The physics simulation runs in Python and the
flight is shown live in 3D in your browser (Three.js). It plays like a game: fly the ship by
hand, or let the autopilot land it. You can then watch the replay from any camera.

You can change:

- **The planet**: gravity, radius, air pressure, temperature, gas, terrain type and roughness,
  wind and gusts. There are presets for Earth, the Moon, Mars, Venus and Titan.
- **The ship**: build it from parts. These include capsules, tanks, engines, heat shields,
  decouplers, parachutes, fins, grid fins, airbrakes, landing legs and RCS thrusters. You can
  set the fuel load and add radial (side-mounted) parts in symmetric groups.
- **The mission**: start altitude, speed, flight-path angle, distance to the pad, starting
  attitude and a time limit. Missions can be powered descents or full atmospheric re-entries.

## Quick start (Windows)

Requirements: **Python 3.11+** and **Node.js 18+**. Node is only needed the first time, to
build the browser front end.

Double-click `run.cmd`, or run it from a terminal:

```powershell
.\run.cmd
.\run.cmd --port 8080 --rebuild --no-browser
```

`run.cmd` is a plain batch file, so it works even when PowerShell scripts are blocked. Where
scripts are allowed, `.\run.ps1 [-Port 8080] [-Rebuild] [-NoBrowser]` does the same thing.

The launcher does three things:

1. Creates `backend\.venv` and makes sure numpy is available. It re-uses a system-wide numpy
   if there is one.
2. Builds `frontend\dist` if it is missing.
3. Starts the server and opens <http://127.0.0.1:8000>.

Press `Ctrl+C` in the terminal to stop the server.

### Manual setup

```powershell
# Backend (numpy is the only dependency)
cd backend
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e .

# Front end
cd ..\frontend
npm.cmd install
npm.cmd run build

# Run: serves the API, the WebSocket simulation and frontend\dist
cd ..\backend
.\.venv\Scripts\python.exe -m rocket_lander --port 8000 --open
```

Front-end development with hot reload: keep the backend running on port 8000, then run
`npm.cmd run dev` in `frontend` and open <http://localhost:5173>. Vite forwards `/api` and
`/ws` to the backend.

## How to play

1. Pick a mission on the main menu:
   - **Fly**: fly it yourself.
   - **Autopilot**: watch the computer land it.
   - **Customize**: open it in the planet and scenario editor.
2. Optionally change the ship in the **Ship builder**. The builder shows mass, delta-v,
   thrust-to-weight ratio (TWR) per stage, stability and landing-leg warnings for the selected
   planet.
3. Land gently on the yellow pad. Touch down below about 2 m/s, upright, with the legs out.
4. The score card rates your touchdown speed, sideways speed, tilt, distance from the pad,
   fuel left, peak g-load and heating. It also deducts points for lost parts.
   - Grades: S ≥ 900, A ≥ 800, B ≥ 650, C ≥ 500, D ≥ 300 (out of 1000).
   - From the score card you can **watch the replay**, save it, or fly again.

### Flight controls

| Key | Action |
| --- | --- |
| `Shift` / `Ctrl`, or `↑` / `↓` | Throttle up / down |
| `Z` / `X` | Full throttle / cut engines |
| `W A S D` | Tilt the ship, relative to the camera (`W` leans away from you) |
| `Q` / `E` | Roll |
| `I J K L`, `H` / `N` | RCS translation: forward, left, back, right, up, down |
| `Space` | Stage: fire the next decoupler, for example to drop a heat shield or spent stage |
| `G` | Landing legs |
| `B` | Brakes (airbrakes and grid fins) |
| `C` | Arm parachutes (press again to cut them) |
| `T` / `R` | SAS attitude hold / RCS on-off |
| `V` | Hold retrograde |
| `P` | Auto-land autopilot (take over or hand back control at any time) |
| `,` / `.` | Slower / faster time warp (0.1× to 100×) |
| `1` `2` `3` `4` | Chase, pad tower, onboard and free camera |
| Mouse drag / wheel | Orbit / zoom the camera |
| `Tab` | Show or hide the telemetry graphs |
| `Esc` | Pause menu |
| `F1` or `?` | Controls help |

### Replay controls

| Key | Action |
| --- | --- |
| `Space` | Play / pause |
| `←` / `→` | Jump back / forward 5 s |
| `Home` | Restart from the beginning |
| `,` / `.` | Slower / faster playback (0.25× to 16×) |
| `1` to `4` | Cameras |
| `Tab` | Graphs |

You can also drag the timeline to scrub through the flight.

## What the simulation models

The physics steps at 60 to 240 Hz; the steps get finer near the ground and at high dynamic
pressure. The server streams the state to the browser 60 times a second.

- **Gravity**: inverse-square, g(h) = g₀·(R/(R+h))². The planet's curvature is included, so
  re-entry at orbital speed feels lighter and the horizon drops away in the 3D view.
- **Atmosphere**: an exponential pressure and density profile. It comes from the surface
  pressure, temperature, molar mass and γ, which also set the speed of sound and the Mach
  number. Wind blows with random gusts.
- **Aerodynamics**:
  - Per-part drag for the nose, tail and side, scaled with Mach number. Tilted bodies also get
    lift.
  - Fins and grid fins steer the ship, and airbrakes add drag.
  - Parachutes have opening times, deploy altitudes, and maximum dynamic-pressure and Mach
    limits. A chute opened too fast is torn off.
- **Propulsion**:
  - Thrust and specific impulse (Isp) depend on the outside pressure. Engines have throttle
    limits and throttle response times, and their nozzles can tilt (gimbal) to steer.
  - The ship gets lighter as it burns fuel, which changes its centre of mass.
  - RCS thrusters use their own monopropellant.
- **Rigid-body motion**: the ship can rotate in all directions. Aerodynamic forces, engine
  gimbal, RCS and reaction wheels all apply turning forces. Landing legs and other parts touch
  the ground through spring-damper contacts, so ships can slide, bounce or tip over on slopes.
- **Structural loads and heating**:
  - Parts break off if they exceed their limits for dynamic pressure, g-load or impact speed.
  - Re-entry heats the ship (convective heat flux), and parts cool by radiation.
  - Heat shields burn away ablator to protect the parts above them.
  - A part that gets too hot is destroyed.
- **Staging and debris**: decouplers split the ship. Dropped stages and broken-off parts keep
  flying as separate debris bodies.
- **Terrain**: procedural flat, hills, mountains, craters, dunes and canyon terrain. A flat
  landing pad sits at the origin. The physics and the renderer use the same height grid, so
  the legs touch exactly where the collision happens.

The **autopilot** predicts the ship's path and manages everything:
- the entry attitude and aerodynamic steering
- staging, parachutes, legs and brakes
- a suicide burn (hoverslam) with steering towards the pad

It cannot land every possible design. If a ship is unable to land, the builder's warnings
explain why.

### Preset missions

| Mission | Planet | Ship | Start |
| --- | --- | --- | --- |
| Hover Test (training) | Earth | Grasshopper Hopper | 100 m, hovering |
| Lunar Landing | Moon | Lunar Lander | 3 km, 160 m/s |
| Booster Return | Earth | Reusable Booster | 45 km, 1.3 km/s |
| Mars Entry, Descent & Landing | Mars | Mars EDL Lander | 125 km, 5.8 km/s |
| Capsule Return to Earth | Earth | Capsule Return | 120 km, 7.6 km/s |
| Titan Descent | Titan | Titan Hopper | 5 km, 50 m/s |
| Venus Descent | Venus | Venus Drag Probe | 6 km, 15 m/s |

Saved ships, planets, scenarios and replays are stored as JSON files in `saves\`.

## Project layout

```text
backend\rocket_lander\
  physics\    environment, terrain, vessel, forces, contact, thermal, debris, predict, world
  ship\       part catalog, ship assembly, design statistics
  control\    pilot input, attitude control, RCS/engine allocation, autopilot
  server\     asyncio HTTP + WebSocket server, simulation sessions, REST routes
  data\       parts, planets, scenarios and preset ships (JSON)
  scoring.py, recording.py, storage.py, headless.py
backend\tests\        unittest suite
frontend\src\
  api\        REST and WebSocket clients, shared types
  render\     Three.js scene: terrain, sky, ship model, effects, cameras
  screens\    menu, ship builder, planet/scenario editor, flight, replay, results
  ui\         HUD, graphs, DOM helpers
```

The backend deliberately uses only the Python standard library plus numpy. The web server,
WebSocket protocol and data validation are built in, so no web framework needs to be
installed.

## Tests and headless runs

```powershell
cd backend
# Full suite (includes autopilot landings on every preset, which takes a few minutes)
.\.venv\Scripts\python.exe -m unittest discover -s tests
# Quick suite (skips the slow autopilot landings)
$env:ROCKET_LANDER_QUICK = '1'; .\.venv\Scripts\python.exe -m unittest discover -s tests
# Fly presets on autopilot without a browser
.\.venv\Scripts\python.exe -m rocket_lander.headless hover_test mars_edl -v

cd ..\frontend
npm.cmd run typecheck
```

## Troubleshooting

- **"running scripts is disabled on this system"**: start the game with `run.cmd` instead of
  `run.ps1`, and use `npm.cmd` instead of `npm`. Neither needs PowerShell scripts.
- **`python` opens the Microsoft Store**: install Python from python.org and tick "Add to
  PATH", or turn off the app execution alias in Windows settings.
- **The page says it cannot connect to the simulation server**: make sure the Python server
  is still running in its terminal.
