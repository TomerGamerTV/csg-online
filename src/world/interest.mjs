// Spatial interest: a grid of 500 m cells. Something at (x, y) is of interest to a viewer when it is in the viewer's
// cell or one of the 8 around it (a 3x3 block, so at least 500 m and at most ~1400 m away).
export const CELL = 500;
export const cellOf = (x, y, size = CELL) => `${Math.floor(x / size)},${Math.floor(y / size)}`;
export function neighbours(key) {
  const [cx, cy] = key.split(',').map(Number), out = [];
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) out.push(`${cx + dx},${cy + dy}`);
  return out;
}
export const nearCells = (a, b) => {
  const [ax, ay] = a.split(',').map(Number), [bx, by] = b.split(',').map(Number);
  return Math.abs(ax - bx) <= 1 && Math.abs(ay - by) <= 1;
};

// nearCells(cellOf(a), cellOf(b)) for two points, without making the keys (checked per entity and player).
export const nearPoints = (ax, ay, bx, by, size = CELL) => Math.abs(Math.floor(ax / size) - Math.floor(bx / size)) <= 1
  && Math.abs(Math.floor(ay / size) - Math.floor(by / size)) <= 1;

export class InterestGrid {
  constructor(size = CELL) { this.size = size; this.cells = new Map(); this.where = new Map(); }
  // Returns {from, to} cell keys (from null the first time); moving within a cell changes nothing.
  update(id, x, y) {
    const to = cellOf(x, y, this.size), from = this.where.get(id) ?? null;
    if (from === to) return { from, to, moved: false };
    if (from) { const s = this.cells.get(from); s.delete(id); if (!s.size) this.cells.delete(from); }
    if (!this.cells.has(to)) this.cells.set(to, new Set());
    this.cells.get(to).add(id);
    this.where.set(id, to);
    return { from, to, moved: true };
  }
  remove(id) {
    const c = this.where.get(id);
    if (!c) return;
    const s = this.cells.get(c); s.delete(id); if (!s.size) this.cells.delete(c);
    this.where.delete(id);
  }
  cellOfId(id) { return this.where.get(id) ?? null; }
  // ids in the 3x3 block around (x, y).
  near(x, y) {
    const out = new Set();
    for (const k of neighbours(cellOf(x, y, this.size))) for (const id of this.cells.get(k) || []) out.add(id);
    return out;
  }
  interested(a, b) { const ca = this.where.get(a), cb = this.where.get(b); return !!ca && !!cb && nearCells(ca, cb); }
}
