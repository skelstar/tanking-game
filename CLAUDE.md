# Tanking game: rules for Claude

A browser 3D third-person tank game with an authoritative Node server. An offline mode runs the same sim in the browser.
Stack: TypeScript, Vite, Three.js (render), Rapier `@dimforge/rapier3d-compat` (physics), Node and `ws` (server).

## Layout
- `src/sim/`: the simulation. It is shared by the server, offline mode and the client's mirror world.
  - `scenario.ts` sets up the standard game (player spawn slots and target tanks) for both server and offline mode.
  - `terrain.ts` generates the seeded heightmap (257×257 samples over 400 m) and provides `heightAt` and `gradientAt`.
  - `materials.ts` holds the surface types (grass, road, mud, sand, shallow water) with speed and traction multipliers, and the painter that lays out roads and patches.
  - `map.ts` holds the terrain, materials, roads and obstacles, all generated from one seed.
  - `ballistics.ts` holds the shell integration step (shared by live shells and `predictImpact`) and the low-arc aim solve (used by the reticle's fixed holdover marks, and later by AI).
  - `world.ts` (`Sim`) holds tanks, shells, explosions and damage. Each tick's events (`fire`, `explode`, `damage`, `destroyed`, `respawn`) go in the snapshot. `raycast` and `predictImpact` are read-only queries for the client.
- `src/net/protocol.ts`: the wire protocol (JSON over WebSocket). It holds the message types, compact rounded snapshots (`encodeSnapshot` and `decodeSnapshot`) and `parseClientMessage` for untrusted input.
- `src/server/`: the authoritative server. `gameServer.ts` runs the sim at 60 Hz, sends snapshots at 30 Hz, validates and rate-limits clients, caps players, and can add artificial lag. One HTTP server holds the WebSocket at `/ws`, `/healthz`, and the built client when `STATIC_DIR` is set. `main.ts` is the CLI.
- `Dockerfile`, `k8s/` and `.github/workflows/docker.yml`: deployment. It's a single container and must run as a **single replica**, because game state is in memory. The README covers deployment.
- `src/client/`: browser only. It holds rendering (Three.js), input, HUD and the game loop.
  - `session.ts`: `LocalSession` (offline: runs the sim) or `NetSession` (online: sends inputs, interpolates snapshots about 70 ms behind, and keeps a mirror `Sim` whose tanks follow the rendered states for aiming raycasts). `main.ts` picks one from the URL (`?server`).
- `scripts/`: headless Node scripts. `sim-smoke.ts`, `net-smoke.ts` (a real server plus bot clients and a headless `NetSession`), and `bot.ts` with `botClient.ts` (headless bots that drive and fire).

## Hard rules
1. **`src/sim/` never touches the DOM, `window`, Three.js, timers or the network.** It may import only Rapier and other `src/sim` files. `npm run sim:smoke` runs it in Node and must keep passing.
2. **The sim is deterministic.** It uses a fixed timestep (`DT` in `src/sim/constants.ts`) and no `Math.random()` (use `createRng(seed)` from `src/sim/rng.ts`). It never reads the wall clock. The same seed and the same inputs must give the same states.
3. **Inputs are the only way into the sim.** Clients produce a `TankInput` per tick. The sim calls `sanitizeInput()` on every input, because the server will receive untrusted input.
4. The client renders by interpolating between the previous and current sim snapshots (`TankState`, `ShellState`). It never mutates sim state. It may call the read-only queries (`raycast`, `predictImpact`).
5. Tanks are kinematic, upright bodies. They do not use a vehicle simulation. The Rapier character controller handles **horizontal** obstacle collisions only. Height, pitch and roll come from the heightmap (`heightAt()` in `src/sim/terrain.ts`). The hull collider rides above the ground and must never touch it: a box sliding on the ground snags and stalls the tank. Tank movement queries use `TANK_QUERY_GROUPS`, which skips the terrain collider.
6. Graphics stay low-poly: boxes, cylinders, flat colours.
7. **Terrain and material generation use no transcendental functions** (`Math.sin`, `exp`, `pow` and so on). It uses only integer hashing and basic arithmetic, so browser and Node produce bit-identical heights from the same seed. The Rapier heightfield collider exists for shells and raycasts, and the smoke test checks it lines up with `heightAt()`.
8. **Shells are swept, not teleported.** Each tick a shell raycasts along its movement for that tick, so it can't pass through thin walls. The server alone spawns shells and decides hits. Clients only draw them.

9. **The server trusts nothing from clients.** Every message goes through `parseClientMessage`, and then the sim's `sanitizeInput`. The server enforces the size limit, rate limit and player cap. Never add a client message that sets state directly: clients send inputs only.
10. **Offline mode must keep working.** Both modes go through the `Session` interface. Anything the client needs from the game comes from snapshots or the session's `world`, never from server-only state.

## Conventions
- World units are metres and Y is up. Yaw 0 faces +Z, and positive yaw turns left (counter-clockwise seen from above).
- Work one milestone at a time. Keep the scope small.

## Commands
- `npm run dev`: start the Vite dev server (http://localhost:5173)
- `npm run typecheck`
- `npm run sim:smoke`: run the sim headless for N ticks and assert sanity
- `npm run net:smoke`: start a server in-process and test it with bots and a headless `NetSession`
- `npm run server`: start the game server (env: `PORT`=8080, `HOST`, `SEED`, `LAG_MS`, `JITTER_MS`, `STATIC_DIR`)
- `npm run build` then `npm start`: the production build (client in `dist/`, bundled server in `dist-server/server.mjs`)
- `npm run bot -- [count] [seconds] [url]`: connect headless bots that drive around and fire
- Play offline at http://localhost:5173, or online at http://localhost:5173/?server. Vite proxies `/ws` to port 8080. The production build is online by default, and `?offline` overrides that.
