# Tanking

A browser-based 3D tank game. You drive a tank around hilly terrain, seen from a chase camera, and shoot at other tanks with shells that follow real ballistic arcs. The graphics are deliberately low-poly: boxes, cylinders and flat colours.

It's multiplayer, with an authoritative server. An offline mode runs the same game entirely in the browser.

**Status:** steps 1–3 of the plan are done:
1. Driving on terrain.
2. Shooting.
3. The server.

Next are tank switching (step 4) and AI tanks (step 5).

## Quick start

Requires Node 22 or newer.

```sh
npm install
npm run dev            # the client at http://localhost:5173
```

**Offline:** open http://localhost:5173. The whole game runs in the browser.

**Online:** in a second terminal:

```sh
npm run server         # the game server on port 8080
```

Then open http://localhost:5173/?server. Every tab or device that opens it gets its own tank in the same game.

To get company:

```sh
npm run bot -- 3       # three bots that wander around and shoot
```

To feel how it plays with network lag:

```sh
LAG_MS=40 JITTER_MS=10 npm run server
```

## Controls

| Input | Action |
|---|---|
| W A S D or the arrow keys | Drive (A and D turn the hull) |
| Mouse | Aim. Click the page first to capture the mouse. |
| Left click or Space | Fire. The reload is 2.5 s. |
| C | Snap the camera behind the hull |
| G | Toggle the impact marker (a training aid) |
| Esc | Release the mouse |

**Aiming:** the barrel points straight at whatever is in the centre of the screen.
- **The white ring** shows where the barrel points. It trails behind while the turret turns.
- **Shell drop:** shells fall under gravity, so aim high at long range.
- **The four faint marks under the ring** are holdover lines, like on a rifle scope. On level ground they're right for about 37, 75, 112 and 150 m.

**Surfaces** change your speed, shown in the HUD:

| Surface | Top speed |
|---|---|
| Road | 40 km/h |
| Grass | 35 km/h |
| Sand | 24 km/h |
| Mud | 16 km/h |
| Shallow water | 14 km/h |

**Slopes:** hills slow you down, and slopes over 35° can't be climbed. The grey rock colour shows where those are.

## How it works

```mermaid
flowchart LR
  subgraph Browser
    Input[Keyboard and mouse] --> Main[main.ts game loop]
    Main --> Session{Session}
    Session -->|offline| Local[LocalSession: runs the Sim]
    Session -->|online| Net[NetSession: interpolates snapshots]
    Net --> Mirror[Mirror Sim for aiming raycasts]
    Main --> Render[Three.js renderer]
  end
  subgraph Server[Node server]
    WS[WebSocket /ws] --> Game[gameServer.ts]
    Game --> Sim[Sim: 60 ticks/s]
    Game --> Static[Serves the built client]
  end
  Net -- inputs 60/s --> WS
  Game -- snapshots 30/s --> Net
```

### The simulation (`src/sim/`)

The core of the game is the `Sim`. It's plain TypeScript that never touches the page, the network or the clock, so the same code runs in three places:
- the server;
- the browser in offline mode;
- the online client's local "mirror" copy of the world.

It advances in fixed steps of 1/60 s, and its only input is each tank's `TankInput`: throttle, steering, aim and fire. Given the same seed and the same inputs it always produces the same result. `npm run sim:smoke` checks that.

- **Terrain** is a 257×257 heightmap generated from a seed. It has hills, lakes, beaches, mud and sand patches, and roads. Generation uses only integer hashing and basic arithmetic, so every machine builds exactly the same map from the seed. Only the seed is ever sent over the network.
- **Tanks** are not physics vehicles.
  - Each is an upright box that follows the ground height directly, tilting with the slope.
  - Rapier's character controller handles collisions with buildings, rocks and other tanks.
  - This is far more stable than simulating wheels or tracks.
- **Shells** fly a gravity arc at 100 m/s.
  - Each tick the shell's path is raycast, so fast shells can't pass through thin walls.
  - A hit does direct damage plus splash damage that falls off over 6 m, so three direct hits destroy a tank.
  - Wrecks stay as cover for 10 s, then respawn.

### The server (`src/server/`)

The server owns the only real copy of the game.
- **Inputs:** clients send only their inputs, never positions or hits, so a modified client can't cheat.
- **Ticks and snapshots:** the server runs the sim 60 times a second and broadcasts a snapshot 30 times a second. A snapshot holds every tank and shell, plus events such as "fired", "exploded" and "destroyed".
- **Size:** snapshots are compact JSON with rounded numbers, about 700 bytes each, or roughly 20 KB/s per player.
- **Untrusted input:** every client message is validated, as are its size, its rate and the player count.
- **One process:** the server also serves the built client and a `/healthz` endpoint. Page, game and WebSocket share one port.

### The client (`src/client/`)

`main.ts` runs the frame loop against a `Session`, and doesn't know whether the game is local or remote:

- **`LocalSession` (offline)** runs the `Sim` itself and blends between its last two ticks.
- **`NetSession` (online)** sends input every tick. It renders about 70 ms behind the newest server state, so it always has two snapshots to blend between and movement stays smooth even if a packet arrives late. Events such as explosions are held back until the matching moment is on screen.
- **Mirror world (online only).** The online client keeps its own local copy of the static world, built from the seed, with every tank placed where it's drawn. Aiming raycasts and the barrel ring query that copy, so they work the same way online as offline.

Driving online feels a frame or two later than offline, because of the round trip plus the 70 ms buffer. If that ever feels sluggish, the standard fix is client-side prediction for your own tank. It isn't needed yet.

### Tests

```sh
npm run sim:smoke      # the simulation, headless
npm run net:smoke      # a real server, checked with bot clients and a headless browser session
```

- **`sim:smoke` covers:**
  - movement and terrain following;
  - slopes and surfaces;
  - shells versus walls;
  - damage and destruction;
  - respawn;
  - the reload rate;
  - determinism.
- **`net:smoke` covers:**
  - snapshot rate and contents;
  - driving and firing through the server;
  - malformed, oversized and flooding clients;
  - the player cap;
  - disconnects;
  - lag simulation;
  - smooth interpolation;
  - static file serving, including a path-traversal check.

## Project layout

```
src/sim/       the simulation (terrain, materials, tanks, shells, scenario), shared by everything
src/net/       the wire protocol: message types, snapshot encoding, input validation
src/server/    the game server (gameServer.ts) and its command line (main.ts)
src/client/    the browser: game loop, sessions, renderer, effects, input
scripts/       smoke tests, the bot runner and the bot client library
k8s/           Kubernetes manifests
Dockerfile     the production image: game server plus built client
CLAUDE.md      the rules the code follows (read it before changing the sim)
```

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server for the client (offline by default, `?server` for online) |
| `npm run server` | Game server on port 8080 (WebSocket at `/ws`) |
| `npm run bot -- [count] [seconds] [url]` | Headless bots (default `ws://localhost:8080/ws`) |
| `npm run build` | Typecheck, build the client into `dist/`, and bundle the server into `dist-server/server.mjs` |
| `npm start` | Run the production build: one process serving the game and the client on port 8080 |
| `npm run typecheck`, `npm run sim:smoke`, `npm run net:smoke` | Checks |

**Server environment variables:**
- `PORT` (default 8080) and `HOST`: where the server listens.
- `SEED` (default 1234): selects the map.
- `LAG_MS` and `JITTER_MS`: artificial lag in each direction, for testing.
- `STATIC_DIR`: the built client folder to serve.

**URL options:**
- `?offline`: play offline.
- `?server`: play online via this page's own host.
- `?server=host:port`: play online against a specific server.

The deployed build plays online by default.

## Deploying to Tatooine (Kubernetes)

The whole game is one container. It serves the page, the WebSocket (`/ws`) and `/healthz` on port 8080. It must run as a **single replica**, because the game state lives in memory.

### 1. Get the image to the cluster

Use one of these two options.

**Option A: GitHub Container Registry (recommended).** The workflow in `.github/workflows/docker.yml` builds the image for amd64 and arm64 on every push to `main`. It publishes the image as `ghcr.io/skelstar/tanking-game:latest`, plus a tag for each commit.

The package starts private. Either make it public (on GitHub, open the package's settings and change its visibility), or give the cluster a pull secret:

```sh
kubectl create namespace tanking
kubectl -n tanking create secret docker-registry ghcr \
  --docker-server=ghcr.io --docker-username=skelstar --docker-password=<a token with read:packages>
```

Then add `imagePullSecrets: [{ name: ghcr }]` under the pod's `spec` in `k8s/tanking-game.yaml`.

**Option B: no registry (k3s only).** Build on your Mac for Tatooine's CPU type and import the image straight into k3s:

```sh
docker buildx build --platform linux/amd64 -t tanking-game:latest -o type=docker,dest=- . \
  | ssh tatooine sudo k3s ctr images import -
```

Use `linux/arm64` if Tatooine is an ARM machine. Then, in the manifest, set `image: tanking-game:latest` and `imagePullPolicy: IfNotPresent`.

### 2. Apply the manifests

Edit `k8s/tanking-game.yaml`:
- set the image, if you used option B;
- set the Ingress hostname (`tanks.tatooine.lan`) to a name that resolves to Tatooine.

Then apply it:

```sh
kubectl apply -f k8s/tanking-game.yaml
kubectl -n tanking rollout status deploy/tanking-game
kubectl -n tanking logs deploy/tanking-game     # "listening on http://0.0.0.0:8080 (WebSocket /ws) …"
```

Open `http://<your hostname>/`. For a quick test before DNS is set up:

```sh
kubectl -n tanking port-forward svc/tanking-game 8080:80     # then open http://localhost:8080
npm run bot -- 1 10 ws://localhost:8080/ws                    # or play against it with a bot
```

The Ingress is written for **Traefik**, the default in k3s, which passes WebSockets through with no extra settings. With ingress-nginx, change `ingressClassName`. Nginx also passes WebSockets through, but you may want to raise `proxy-read-timeout` so idle connections aren't dropped.

### 3. Optional: reach it from outside with a Cloudflare Tunnel

Point a tunnel's public hostname at the Service. You don't need the Ingress for this.

```
service: http://tanking-game.tanking.svc.cluster.local:80
```

The page will be served over `https://`, and the client automatically switches to `wss://<same host>/ws`. Cloudflare passes WebSockets through by default.

### Updating

- **Option A:** push to `main`, wait for the workflow to finish, then run `kubectl -n tanking rollout restart deploy/tanking-game`.
- **Option B:** re-run the import command, then restart the same way.

A restart ends the current game and everyone reconnects to a fresh one.
