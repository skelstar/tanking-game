# Tanking game: rules for Claude

A browser 3D third-person tank game. Authoritative server later; single-player for now.
Stack: TypeScript, Vite, Three.js (render), Rapier `@dimforge/rapier3d-compat` (physics), Node (server, later).

## Layout
- `src/sim/`: the simulation. It is shared by the client now and the server later.
- `src/client/`: browser only. It holds rendering (Three.js), input, HUD and the game loop.
- `scripts/`: headless Node scripts, such as `sim-smoke.ts`.

## Hard rules
1. **`src/sim/` never touches the DOM, `window`, Three.js, timers or the network.** It may import only Rapier and other `src/sim` files. `npm run sim:smoke` runs it in Node and must keep passing.
2. **The sim is deterministic.** It uses a fixed timestep (`DT` in `src/sim/constants.ts`) and no `Math.random()` (use `createRng(seed)` from `src/sim/rng.ts`). It never reads the wall clock. The same seed and the same inputs must give the same states.
3. **Inputs are the only way into the sim.** Clients produce a `TankInput` per tick. The sim calls `sanitizeInput()` on every input, because the server will receive untrusted input.
4. The client renders by interpolating between the previous and current sim snapshots (`TankState`). It never mutates sim state.
5. Tanks are kinematic, upright bodies. They do not use a vehicle simulation. The Rapier character controller handles **horizontal** obstacle collisions only. Height comes from `groundHeightAt()` in `src/sim/map.ts`. The hull collider rides above the ground and must never touch it: a box sliding on the ground snags and stalls the tank.
6. Graphics stay low-poly: boxes, cylinders, flat colours.

## Conventions
- World units are metres and Y is up. Yaw 0 faces +Z, and positive yaw turns left (counter-clockwise seen from above).
- Work one milestone at a time. Keep the scope small.

## Commands
- `npm run dev`: start the Vite dev server (http://localhost:5173)
- `npm run typecheck`
- `npm run sim:smoke`: run the sim headless for N ticks and assert sanity
