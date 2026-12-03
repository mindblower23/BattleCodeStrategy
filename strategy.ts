import type { Action, StrategyState } from './battle-code';

export function strategy(state: StrategyState): Action {
  const { self, enemies, enemyBases, width, height, map } = state;
  const liveEnemies = enemies.filter((tank) => tank.alive && tank.id !== self.id);
  const liveBases = enemyBases.filter((base) => base.active && base.hp > 0);

  const dx = [0, 1, 0, -1];
  const dy = [-1, 0, 1, 0];
  const directions = state.directions;

  // Find opponents whose current facing gives them an unobstructed shot at a cell.
  const incomingThreatsAt = (x: number, y: number): Map<number, number> => {
    const threats = new Map<number, number>();
    for (const tank of liveEnemies) {
      const stepX = dx[tank.dir];
      const stepY = dy[tank.dir];
      const distance = stepX !== 0
        ? (y === tank.y && (x - tank.x) * stepX > 0 ? Math.abs(x - tank.x) : 0)
        : (x === tank.x && (y - tank.y) * stepY > 0 ? Math.abs(y - tank.y) : 0);
      if (distance === 0) continue;

      let blocked = false;
      for (let step = 1; step < distance; step++) {
        const rayX = tank.x + stepX * step;
        const rayY = tank.y + stepY * step;
        const tile = map[rayY]?.[rayX];
        if (tile === 'brick' || tile === 'steel' || tile === 'base') {
          blocked = true;
          break;
        }
        if (liveEnemies.some((other) => other.id !== tank.id && other.x === rayX && other.y === rayY) ||
            state.players.some((other) => other.alive && other.id !== tank.id && other.id !== self.id &&
              other.x === rayX && other.y === rayY)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) threats.set(tank.id, 1 / distance);
    }
    return threats;
  };

  const currentThreats = incomingThreatsAt(self.x, self.y);
  const currentRisk = [...currentThreats.values()].reduce((sum, risk) => sum + risk, 0);
  const shotTank = state.sensors.shot.kind === 'tank'
    ? liveEnemies.find((tank) => tank.id === state.sensors.shot.id)
    : undefined;

  // If a lethal countershot cannot end the threat, step out of incoming fire first.
  const countershotEliminatesThreat = shotTank !== undefined && shotTank.hp <= 1 &&
    currentThreats.has(shotTank.id);
  const aheadCell = state.sensors.ahead;
  const aheadRisk = aheadCell.canMove
    ? [...incomingThreatsAt(aheadCell.x, aheadCell.y).values()].reduce((sum, risk) => sum + risk, 0)
    : currentRisk;
  if (currentRisk > 0 && !countershotEliminatesThreat && aheadRisk < currentRisk) {
    return { type: 'move' };
  }

  // Take a guaranteed shot now; each tank needs three hits, so keep pressure on.
  if (
    state.sensors.shot.kind === 'tank' ||
    (state.sensors.shot.kind === 'base' &&
      liveBases.some((base) => base.id === state.sensors.shot.id))
  ) {
    return { type: 'shoot' };
  }

  const cellCount = width * height;
  const stateCount = cellCount * 4;
  const start = (self.y * width + self.x) * 4 + self.dir;
  const distance = new Int32Array(stateCount).fill(-1);
  const firstAction: (Action | null)[] = new Array(stateCount).fill(null);
  const queue = new Int32Array(stateCount);
  let head = 0;
  let tail = 0;
  queue[tail++] = start;
  distance[start] = 0;

  const occupied = new Set(liveEnemies.map((tank) => tank.y * width + tank.x));
  const enemyAt = new Map(liveEnemies.map((tank) => [tank.y * width + tank.x, tank]));
  const baseAt = new Map(liveBases.map((base) => [base.y * width + base.x, base]));
  let bestShotAction: Action | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestMoveScore = Number.POSITIVE_INFINITY;
  let bestMoveAction: Action | null = null;

  while (head < tail) {
    const current = queue[head++];
    const dir = current % 4;
    const cell = Math.floor(current / 4);
    const x = cell % width;
    const y = Math.floor(cell / width);
    const steps = distance[current];
    const first = firstAction[current];

    // Prefer a short route to a clear firing lane, with a small bias for weak tanks.
    for (let rayX = x + dx[dir], rayY = y + dy[dir];
      rayX >= 0 && rayX < width && rayY >= 0 && rayY < height;
      rayX += dx[dir], rayY += dy[dir]) {
      const rayCell = rayY * width + rayX;
      const targetTank = enemyAt.get(rayCell);
      if (targetTank) {
        const score = steps * 2 + targetTank.hp * 0.6 +
          Math.abs(targetTank.x - self.x) + Math.abs(targetTank.y - self.y) * 0.08;
        if (score < bestScore) {
          bestScore = score;
          bestShotAction = first ?? { type: 'shoot' };
        }
        break;
      }
      const targetBase = baseAt.get(rayCell);
      if (targetBase) {
        const score = steps * 2 + 5 +
          Math.abs(targetBase.x - self.x) + Math.abs(targetBase.y - self.y) * 0.08;
        if (score < bestScore) {
          bestScore = score;
          bestShotAction = first ?? { type: 'shoot' };
        }
        break;
      }
      const tile = map[rayY]?.[rayX];
      if (tile === 'brick' || tile === 'steel' || tile === 'base') break;
    }

    // Remember the best reachable position toward any opponent as a fallback.
    if (liveEnemies.length > 0) {
      for (const tank of liveEnemies) {
        const manhattan = Math.abs(tank.x - x) + Math.abs(tank.y - y);
        const score = manhattan * 3 + steps + (steps === 0 ? 0 : 0.01);
        if (score < bestMoveScore && first) {
          bestMoveScore = score;
          bestMoveAction = first;
        }
      }
    } else if (liveBases.length > 0) {
      for (const base of liveBases) {
        const score = (Math.abs(base.x - x) + Math.abs(base.y - y)) * 3 + steps;
        if (score < bestMoveScore && first) {
          bestMoveScore = score;
          bestMoveAction = first;
        }
      }
    }

    const nextStates = [
      { state: cell * 4 + ((dir + 1) % 4), action: { type: 'turn', direction: directions[(dir + 1) % 4] } as Action },
      { state: cell * 4 + ((dir + 3) % 4), action: { type: 'turn', direction: directions[(dir + 3) % 4] } as Action },
    ];
    const nextX = x + dx[dir];
    const nextY = y + dy[dir];
    const nextTile = map[nextY]?.[nextX];
    const nextCell = nextY * width + nextX;
    if (
      nextX >= 0 && nextX < width && nextY >= 0 && nextY < height &&
      nextTile !== 'brick' && nextTile !== 'steel' && nextTile !== 'base' &&
      !occupied.has(nextCell)
    ) {
      nextStates.push({ state: nextCell * 4 + dir, action: { type: 'move' } });
    }

    for (const next of nextStates) {
      if (distance[next.state] !== -1) continue;
      distance[next.state] = steps + 1;
      firstAction[next.state] = first ?? next.action;
      queue[tail++] = next.state;
    }
  }

  return bestShotAction ?? bestMoveAction ?? { type: 'wait' };
}
