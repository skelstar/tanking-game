# Tanking game: rules for Claude

A browser 3D third-person tank game. Authoritative server later; single-player for now.
Stack: TypeScript, Vite, Three.js (render), Rapier `@dimforge/rapier3d-compat` (physics), Node (server, later).

## Layout
- `src/sim/`: the simulation. It is shared by the client now and the server later.
  - `terrain.ts` generates the seeded heightmap (257×257 samples over 400 m) and provides `heightAt` and `gradientAt`.
  - `materials.ts` holds the surface types (grass, road, mud, sand, shallow water) with speed and traction multipliers, and the painter that lays out roads and patches.
  - `map.ts` holds the terrain, materials, roads and obstacles, all generated from one seed.
  - `ballistics.ts` holds the shell integration step (shared by live shells and `predictImpact`) and the low-arc aim solve (used by the reticle's fixed holdover marks, and later by AI).
  - `world.ts` (`Sim`) holds tanks, shells, explosions and damage. Each tick's events (`fire`, `explode`, `damage`, `destroyed`, `respawn`) go in the snapshot. `raycast` and `predictImpact` are read-only queries for the client.
- `src/client/`: browser only. It holds rendering (Three.js), input, HUD and the game loop.
- `scripts/`: headless Node scripts, such as `sim-smoke.ts`.

## Hard rules
1. **`src/sim/` never touches the DOM, `window`, Three.js, timers or the network.** It may import only Rapier and other `src/sim` files. `npm run sim:smoke` runs it in Node and must keep passing.
2. **The sim is deterministic.** It uses a fixed timestep (`DT` in `src/sim/constants.ts`) and no `Math.random()` (use `createRng(seed)` from `src/sim/rng.ts`). It never reads the wall clock. The same seed and the same inputs must give the same states.
3. **Inputs are the only way into the sim.** Clients produce a `TankInput` per tick. The sim calls `sanitizeInput()` on every input, because the server will receive untrusted input.
4. The client renders by interpolating between the previous and current sim snapshots (`TankState`, `ShellState`). It never mutates sim state. It may call the read-only queries (`raycast`, `predictImpact`).
5. Tanks are kinematic, upright bodies. They do not use a vehicle simulation. The Rapier character controller handles **horizontal** obstacle collisions only. Height, pitch and roll come from the heightmap (`heightAt()` in `src/sim/terrain.ts`). The hull collider rides above the ground and must never touch it: a box sliding on the ground snags and stalls the tank. Tank movement queries use `TANK_QUERY_GROUPS`, which skips the terrain collider.
6. Graphics stay low-poly: boxes, cylinders, flat colours.
7. **Terrain and material generation use no transcendental functions** (`Math.sin`, `exp`, `pow` and so on). It uses only integer hashing and basic arithmetic, so browser and Node produce bit-identical heights from the same seed. The Rapier heightfield collider exists for shells and raycasts, and the smoke test checks it lines up with `heightAt()`.
8. **Shells are swept, not teleported.** Each tick a shell raycasts along its movement for that tick, so it can't pass through thin walls. The server alone spawns shells and decides hits. Clients only draw them.

## Conventions
- World units are metres and Y is up. Yaw 0 faces +Z, and positive yaw turns left (counter-clockwise seen from above).
- Work one milestone at a time. Keep the scope small.

## Commands
- `npm run dev`: start the Vite dev server (http://localhost:5173)
- `npm run typecheck`
- `npm run sim:smoke`: run the sim headless for N ticks and assert sanity
