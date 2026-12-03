import type { Action, Headquarters, StrategyState, Tank, Tile } from './battle-code';

// Headings: 0 = north, 1 = east, 2 = south, 3 = west.
const DX = [0, 1, 0, -1];
const DY = [-1, 0, 1, 0];

/**
 * `turn` takes an absolute direction, so a 180° turn should take one action.
 * If the server ever rejects that, set this to false: the planner then only turns by 90°.
 */
const ALLOW_REVERSE_TURN = true;

// Danger a cell carries for every enemy that can shoot into it.
const DANGER_FACING = 4; // the enemy already faces the cell and can fire this turn
const DANGER_ONE_TURN = 1.5; // the enemy needs one turn first
const DANGER_TWO_TURNS = 0.5; // only when reverse turns are not allowed

// Target preferences (lower = better).
const BASE_TARGET_SCORE = 0; // an exposed HQ falls to one hit, a tank needs three
const BRICK_SHOT_COST = 1.2; // extra shot per brick in front of an HQ
const PATIENCE_TICKS = 120; // early on, leave healthy tanks to the others

// Action codes used by the planner.
const ACT_MOVE = 4;
const ACT_SHOOT = 5;

export function strategy(state: StrategyState): Action {
  // Opening move: fire once, unless that shot would hit our own HQ or its bricks.
  if (state.memory.openingShot !== true) {
    state.memory.openingShot = true;
    if (!shotEndangersOwnBase(state)) return { type: 'shoot' };
  }
  let action: Action;
  try {
    action = decide(state);
  } catch {
    action = emergency(state);
  }
  // Hard rule: never fire at our own HQ or at bricks that shield it.
  if (action.type === 'shoot' && shotEndangersOwnBase(state)) return { type: 'wait' };
  return action;
}

/** Radius (Chebyshev) around our HQ in which we never break bricks. */
const OWN_BASE_SHIELD_RADIUS = 3;

function shotEndangersOwnBase(state: StrategyState): boolean {
  const base = state.base;
  if (!base) return false;
  const shot = state.sensors.shot;
  if (shot.x === base.x && shot.y === base.y) return true;
  if (shot.kind === 'base' && shot.id === base.id) return true;
  if (shot.kind === 'brick' &&
      Math.max(Math.abs(shot.x - base.x), Math.abs(shot.y - base.y)) <= OWN_BASE_SHIELD_RADIUS) {
    return true;
  }
  // A shot whose path passes over our HQ's position is never acceptable.
  if (shot.path.some((p) => p.x === base.x && p.y === base.y)) return true;
  return facingOwnBase(state);
}

/**
 * Independent of the shot sensor: is our HQ somewhere in our firing direction,
 * with nothing but open ground or bricks in between? Then we never shoot that way,
 * because every brick we break there opens our own HQ.
 */
function facingOwnBase(state: StrategyState): boolean {
  const { self, base, width, height } = state;
  if (!base) return false;
  const dir = self.dir;
  const inLine = dir % 2 === 0
    ? base.x === self.x && (base.y - self.y) * DY[dir] > 0
    : base.y === self.y && (base.x - self.x) * DX[dir] > 0;
  if (!inLine) return false;
  const tanks = state.players.filter((t) => t.alive && t.id !== self.id);
  for (let x = self.x + DX[dir], y = self.y + DY[dir];
    x >= 0 && y >= 0 && x < width && y < height; x += DX[dir], y += DY[dir]) {
    if (x === base.x && y === base.y) return true;
    if (tanks.some((t) => t.x === x && t.y === y)) return false; // a tank absorbs the shot
    const tile = state.map[y]?.[x];
    if (tile === 'steel') return false; // steel stops the shot for good
  }
  return false;
}

/** Simple, safe fallback in case the main logic ever throws. */
function emergency(state: StrategyState): Action {
  const shot = state.sensors.shot;
  if (shot.kind === 'tank') return { type: 'shoot' };
  if (shot.kind === 'base' && shot.id !== state.base?.id) return { type: 'shoot' };
  if (state.sensors.ahead.canMove) return { type: 'move' };
  return { type: 'turn', direction: state.directions[(state.self.dir + 1) % 4] };
}

function decide(state: StrategyState): Action {
  const { self, width, height, map, tick } = state;
  const directions = state.directions;
  const memory = state.memory;
  const ownBase: Headquarters | undefined = state.base ?? undefined;

  const enemies = state.enemies.filter((tank) => tank.alive && tank.id !== self.id);
  const others = state.players.filter((tank) => tank.alive && tank.id !== self.id);
  for (const tank of enemies) if (!others.some((o) => o.id === tank.id)) others.push(tank);
  const enemyBases = state.enemyBases.filter(
    (base) => base.active && base.hp > 0 &&
      (!ownBase || (base.id !== ownBase.id && (base.x !== ownBase.x || base.y !== ownBase.y))),
  );

  const cellCount = width * height;
  const cellOf = (x: number, y: number) => y * width + x;
  const inBounds = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height;

  // ---------- Map access (robust against row/column-major layouts) ----------
  const rowMajor = detectRowMajor(state);
  const tileAt = (x: number, y: number): Tile | undefined => {
    if (!inBounds(x, y)) return undefined;
    return rowMajor ? map[y]?.[x] : map[x]?.[y];
  };
  const isSolid = (tile: Tile | undefined) =>
    tile === undefined || tile === 'brick' || tile === 'steel' || tile === 'base';

  const tankAt = new Map<number, Tank>();
  for (const tank of others) tankAt.set(cellOf(tank.x, tank.y), tank);
  const enemyBaseAt = new Map<number, Headquarters>();
  for (const base of enemyBases) enemyBaseAt.set(cellOf(base.x, base.y), base);

  // Never break bricks that shield our own HQ.
  const protectsOwnBase = (x: number, y: number) =>
    !!ownBase && Math.max(Math.abs(x - ownBase.x), Math.abs(y - ownBase.y)) <= OWN_BASE_SHIELD_RADIUS;

  /** True if a shot from (sx, sy) heading `dir` reaches (tx, ty) unobstructed. */
  const lineClear = (sx: number, sy: number, dir: number, tx: number, ty: number, ignoreId: number) => {
    let x = sx + DX[dir];
    let y = sy + DY[dir];
    while (inBounds(x, y)) {
      if (x === tx && y === ty) return true;
      if (isSolid(tileAt(x, y))) return false;
      const tank = tankAt.get(cellOf(x, y));
      if (tank && tank.id !== ignoreId) return false;
      x += DX[dir];
      y += DY[dir];
    }
    return false;
  };

  /** Enemies that face (x, y) and can hit it this turn (binary: range does not matter). */
  const facingThreats = (x: number, y: number) =>
    enemies.filter((tank) => lineClear(tank.x, tank.y, tank.dir, x, y, tank.id));

  const directionTo = (fromX: number, fromY: number, toX: number, toY: number): number => {
    if (toX === fromX) return toY < fromY ? 0 : 2;
    return toX > fromX ? 1 : 3;
  };

  const turnTowards = (dir: number): Action => {
    if (dir === self.dir) return { type: 'shoot' };
    if (!ALLOW_REVERSE_TURN && dir === (self.dir + 2) % 4) {
      return { type: 'turn', direction: directions[(self.dir + 1) % 4] };
    }
    return { type: 'turn', direction: directions[dir] };
  };

  // ---------- Danger map: how exposed every cell is (#6) ----------
  const hpFactor = self.hp <= 1 ? 2 : self.hp === 2 ? 1.3 : 1;
  const danger = new Float64Array(cellCount);
  for (const tank of enemies) {
    for (let dir = 0; dir < 4; dir++) {
      const reverse = dir === (tank.dir + 2) % 4;
      const weight = dir === tank.dir
        ? DANGER_FACING
        : reverse && !ALLOW_REVERSE_TURN ? DANGER_TWO_TURNS : DANGER_ONE_TURN;
      let x = tank.x + DX[dir];
      let y = tank.y + DY[dir];
      while (inBounds(x, y) && !isSolid(tileAt(x, y))) {
        const blocker = tankAt.get(cellOf(x, y));
        danger[cellOf(x, y)] += weight * hpFactor;
        if (blocker) break;
        x += DX[dir];
        y += DY[dir];
      }
    }
  }

  // ---------- HQ defence ----------
  // Enemies that line up with our HQ (through at most two bricks) or come close to it.
  const shieldCells = new Set<number>();
  const baseAttackers = new Set<number>();
  if (ownBase) {
    for (const tank of enemies) {
      const near = Math.abs(tank.x - ownBase.x) + Math.abs(tank.y - ownBase.y) <= 6;
      let aligned = false;
      if (tank.x === ownBase.x || tank.y === ownBase.y) {
        const dir = directionTo(tank.x, tank.y, ownBase.x, ownBase.y);
        const lane: number[] = [];
        let bricks = 0;
        let x = tank.x + DX[dir];
        let y = tank.y + DY[dir];
        while (inBounds(x, y)) {
          if (x === ownBase.x && y === ownBase.y) { aligned = true; break; }
          const tile = tileAt(x, y);
          if (tile === 'steel' || tile === 'base' || tankAt.has(cellOf(x, y))) break;
          if (tile === 'brick') { if (++bricks > 2) break; } else lane.push(cellOf(x, y));
          x += DX[dir];
          y += DY[dir];
        }
        if (aligned) for (const cell of lane) shieldCells.add(cell);
      }
      if (near || aligned) baseAttackers.add(tank.id);
    }
  }

  // ---------- Movement prediction (#8) ----------
  const predicted = (tank: Tank) => {
    if (tank.lastAction !== 'move') return { x: tank.x, y: tank.y };
    const nx = tank.x + DX[tank.dir];
    const ny = tank.y + DY[tank.dir];
    if (!inBounds(nx, ny) || isSolid(tileAt(nx, ny)) || tankAt.has(cellOf(nx, ny))) {
      return { x: tank.x, y: tank.y };
    }
    return { x: nx, y: ny };
  };
  const onMyLine = (x: number, y: number) =>
    self.dir % 2 === 0
      ? x === self.x && (y - self.y) * DY[self.dir] > 0
      : y === self.y && (x - self.x) * DX[self.dir] > 0;

  // ---------- Sensors ----------
  const shot = state.sensors.shot;
  const shotTank = shot.kind === 'tank' ? enemies.find((tank) => tank.id === shot.id) : undefined;
  const shotEnemyBase = shot.kind === 'base' && (!ownBase || shot.id !== ownBase.id) &&
    enemyBases.some((base) => base.id === shot.id);
  const shotTankLeaving = (() => {
    if (!shotTank) return false;
    const next = predicted(shotTank);
    return (next.x !== shotTank.x || next.y !== shotTank.y) && !onMyLine(next.x, next.y);
  })();

  const ahead = state.sensors.ahead;
  const aheadFree = ahead.canMove && inBounds(ahead.x, ahead.y) && !tankAt.has(cellOf(ahead.x, ahead.y));
  const aheadSafe = aheadFree && facingThreats(ahead.x, ahead.y).length === 0;

  // ---------- 1. Under fire: duel or dodge (#1, #2) ----------
  const threats = facingThreats(self.x, self.y);
  if (threats.length > 0) {
    const canReturnFire = shotTank !== undefined && threats.some((tank) => tank.id === shotTank.id);
    if (canReturnFire && shotTank) {
      const lethal = shotTank.hp <= 1;
      const stronger = threats.length === 1 && self.hp > shotTank.hp;
      if (lethal || stronger || !aheadSafe) return { type: 'shoot' };
      return { type: 'move' };
    }
    if (aheadSafe) return { type: 'move' };
    // No way out this turn: deal damage if we can, otherwise prepare.
    if (shotEnemyBase || (shotTank && !shotTankLeaving)) return { type: 'shoot' };

    const shooter = threats.reduce((a, b) => (a.hp <= b.hp ? a : b));
    const faceShooter = directionTo(self.x, self.y, shooter.x, shooter.y);
    if (threats.length === 1 && shooter.hp < self.hp) return turnTowards(faceShooter);
    // Turn towards a free, safe neighbour so we can step out next turn.
    for (const offset of [1, 3, 2]) {
      const dir = (self.dir + offset) % 4;
      if (offset === 2 && !ALLOW_REVERSE_TURN) continue;
      const nx = self.x + DX[dir];
      const ny = self.y + DY[dir];
      if (!inBounds(nx, ny) || isSolid(tileAt(nx, ny)) || tankAt.has(cellOf(nx, ny))) continue;
      if (facingThreats(nx, ny).length === 0) return { type: 'turn', direction: directions[dir] };
    }
    return turnTowards(faceShooter);
  }

  // ---------- 2. Free shots ----------
  if (shotEnemyBase) return { type: 'shoot' };
  if (shotTank && !shotTankLeaving) return { type: 'shoot' };
  // Lead the shot: an enemy that is about to drive into our line (#8).
  for (const tank of enemies) {
    const next = predicted(tank);
    if ((next.x !== tank.x || next.y !== tank.y) && onMyLine(next.x, next.y) &&
        lineClear(self.x, self.y, self.dir, next.x, next.y, tank.id)) {
      return { type: 'shoot' };
    }
  }

  // ---------- 3. Planner: Dijkstra over (cell, heading) ----------
  const stateCount = cellCount * 4;
  const cost = new Float64Array(stateCount).fill(Number.POSITIVE_INFINITY);
  const first = new Int8Array(stateCount).fill(-1);
  const done = new Uint8Array(stateCount);
  const heap = new MinHeap();
  const start = cellOf(self.x, self.y) * 4 + self.dir;
  cost[start] = 0;
  heap.push(0, start);

  // Defend home while the HQ is under pressure and during the opening rush.
  const defending = !!ownBase && (baseAttackers.size > 0 || tick < PATIENCE_TICKS) && enemies.length > 1;
  const objectives: { x: number; y: number }[] = defending && ownBase
    ? [ownBase]
    : enemyBases.length > 0 ? enemyBases : enemies;
  const aggression = defending ? 1 : enemies.length <= 1 || tick >= 250 ? 2 : 1;
  const distToObjective = (x: number, y: number) => {
    let best = Number.POSITIVE_INFINITY;
    for (const o of objectives) best = Math.min(best, Math.abs(o.x - x) + Math.abs(o.y - y));
    return Number.isFinite(best) ? best : 0;
  };

  const tankScore = (target: Tank, x: number, y: number) => {
    let score = 2 + target.hp * 1.5;
    if (target.hp <= 1) score -= 2; // finish off weak tanks (#7)
    if (lineClear(target.x, target.y, target.dir, x, y, target.id)) score += 5; // he fires first (#5)
    else if (target.dir % 2 !== directionTo(target.x, target.y, x, y) % 2) score -= 1; // he must turn
    if (tick < PATIENCE_TICKS && enemies.length >= 3 && target.hp >= 3) score += 4; // let others trade (#7)
    if (self.hp <= 1 && target.hp > 1) score += 3;
    if (baseAttackers.has(target.id)) score -= 6; // HQ defence comes first
    return Math.max(0, score);
  };

  let bestScore = Number.POSITIVE_INFINITY;
  let bestState = -1;
  let bestIsTarget = false;

  const relax = (next: number, nextCost: number, firstCode: number) => {
    if (nextCost < cost[next]) {
      cost[next] = nextCost;
      first[next] = firstCode;
      heap.push(nextCost, next);
    }
  };

  while (heap.size > 0) {
    const current = heap.pop();
    if (done[current]) continue;
    done[current] = 1;
    const c = cost[current];
    if (c >= bestScore) break; // nothing cheaper can follow
    const dir = current % 4;
    const cell = (current - dir) / 4;
    const x = cell % width;
    const y = (cell - x) / width;
    const isStart = current === start;

    // Targets along the current line of fire (#3, #4).
    let bricks = 0;
    for (let rx = x + DX[dir], ry = y + DY[dir]; inBounds(rx, ry); rx += DX[dir], ry += DY[dir]) {
      const rayCell = cellOf(rx, ry);
      const tank = bricks === 0 ? tankAt.get(rayCell) : undefined;
      if (tank) {
        if (!enemies.includes(tank) || (isStart && tank === shotTank && shotTankLeaving)) break;
        const score = c + tankScore(tank, x, y);
        if (score < bestScore) { bestScore = score; bestState = current; bestIsTarget = true; }
        break;
      }
      if (enemyBaseAt.has(rayCell)) {
        const score = c + BASE_TARGET_SCORE + bricks * BRICK_SHOT_COST;
        if (score < bestScore) { bestScore = score; bestState = current; bestIsTarget = true; }
        break;
      }
      const tile = tileAt(rx, ry);
      if (tile === 'brick' && bricks < 2 && !protectsOwnBase(rx, ry)) { bricks++; continue; }
      if (isSolid(tile) || tankAt.has(rayCell)) break;
    }

    // Holding position: good spot near the objective, out of firing lines (#7).
    // Standing in an attacker's lane to our HQ blocks the shot: we have 3 HP, the HQ only 1.
    const holdScore = shieldCells.has(cell)
      ? c + 2
      : c + 8 + aggression * distToObjective(x, y) + danger[cell] * 2;
    if (holdScore < bestScore) { bestScore = holdScore; bestState = current; bestIsTarget = false; }

    // Expand: turns.
    for (let offset = 1; offset < 4; offset++) {
      if (offset === 2 && !ALLOW_REVERSE_TURN) continue;
      const nd = (dir + offset) % 4;
      relax(cell * 4 + nd, c + 1 + danger[cell], isStart ? nd : first[current]);
    }
    // Expand: move forward, or shoot a brick and move through (#3).
    const nx = x + DX[dir];
    const ny = y + DY[dir];
    if (!inBounds(nx, ny)) continue;
    const nextCell = cellOf(nx, ny);
    if (tankAt.has(nextCell)) continue;
    const tile = tileAt(nx, ny);
    if (!isSolid(tile)) {
      relax(nextCell * 4 + dir, c + 1 + danger[nextCell], isStart ? ACT_MOVE : first[current]);
    } else if (tile === 'brick' && !protectsOwnBase(nx, ny)) {
      relax(nextCell * 4 + dir, c + 2 + danger[cell] + danger[nextCell], isStart ? ACT_SHOOT : first[current]);
    }
  }

  let action: Action = { type: 'wait' };
  if (bestState === start) {
    action = bestIsTarget ? { type: 'shoot' } : { type: 'wait' };
  } else if (bestState >= 0) {
    const code = first[bestState];
    if (code >= 0 && code < 4) action = { type: 'turn', direction: directions[code] };
    else if (code === ACT_MOVE) action = { type: 'move' };
    else if (code === ACT_SHOOT) action = { type: 'shoot' };
  }

  // Never shoot our own HQ, never drive into a wall.
  if (action.type === 'shoot' && shot.kind === 'base' && ownBase && shot.id === ownBase.id) action = { type: 'wait' };
  if (action.type === 'move' && !ahead.canMove) action = { type: 'wait' };

  memory.lastTick = tick;
  return action;
}

/** Works out whether map is indexed map[y][x] (default) or map[x][y]. */
function detectRowMajor(state: StrategyState): boolean {
  const { map, width, height, memory } = state;
  if (typeof memory.rowMajor === 'boolean') return memory.rowMajor;
  if (width !== height) {
    if (map.length === height && (map[0]?.length ?? 0) === width) return true;
    if (map.length === width && (map[0]?.length ?? 0) === height) return false;
  }
  const ahead = state.sensors.ahead;
  if (ahead.x >= 0 && ahead.y >= 0 && ahead.x < width && ahead.y < height) {
    const byRow = map[ahead.y]?.[ahead.x];
    const byColumn = map[ahead.x]?.[ahead.y];
    if (byRow !== byColumn) {
      if (byRow === ahead.terrain) { memory.rowMajor = true; return true; }
      if (byColumn === ahead.terrain) { memory.rowMajor = false; return false; }
    }
  }
  return true;
}

/** Minimal binary heap keyed by cost. */
class MinHeap {
  private keys: number[] = [];
  private values: number[] = [];
  get size() { return this.keys.length; }
  push(key: number, value: number) {
    const keys = this.keys;
    const values = this.values;
    let i = keys.length;
    keys.push(key);
    values.push(value);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (keys[parent] <= key) break;
      keys[i] = keys[parent];
      values[i] = values[parent];
      i = parent;
    }
    keys[i] = key;
    values[i] = value;
  }
  pop(): number {
    const keys = this.keys;
    const values = this.values;
    const top = values[0];
    const lastKey = keys.pop() as number;
    const lastValue = values.pop() as number;
    const n = keys.length;
    if (n > 0) {
      let i = 0;
      while (true) {
        const left = 2 * i + 1;
        if (left >= n) break;
        const right = left + 1;
        const child = right < n && keys[right] < keys[left] ? right : left;
        if (keys[child] >= lastKey) break;
        keys[i] = keys[child];
        values[i] = values[child];
        i = child;
      }
      keys[i] = lastKey;
      values[i] = lastValue;
    }
    return top;
  }
}
