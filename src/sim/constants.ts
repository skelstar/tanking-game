/** Simulation tick rate. The server will run at this rate too. */
export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;

/** Side length of the square play area in metres. It is centred on the origin. */
export const WORLD_SIZE = 400;

export const GRAVITY = 9.81;

/**
 * Rapier collision groups: memberships in the upper 16 bits, filter in the lower 16.
 * Terrain is in its own group so tank movement queries can ignore it (tanks follow
 * heightAt() instead), while shells and raycasts can still hit it.
 */
export const GROUP_TERRAIN_BIT = 0x0002;
export const TERRAIN_GROUPS = (GROUP_TERRAIN_BIT << 16) | 0xffff;
/** Query filter for tank movement: hits everything except terrain. */
export const TANK_QUERY_GROUPS = (0x0001 << 16) | (0xffff & ~GROUP_TERRAIN_BIT);
