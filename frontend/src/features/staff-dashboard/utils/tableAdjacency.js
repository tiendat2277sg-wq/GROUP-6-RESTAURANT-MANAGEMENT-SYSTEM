import { TABLES } from "@/features/reservations/config/floorPlanConfig.js";

// Adjacency is read from the same floor plan the guests see on the reservation page.
// Two tables of the SAME area are "next to each other" when the distance between their centres is at most
// ~15% more than the usual gap between neighbours in that area (so S-01 touches S-02 and S-05, never S-06).
const POS = new Map(TABLES.map((t) => [String(t.id), { x: t.x, y: t.y }]));
const TOLERANCE = 1.15;

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * @param {Array<{table_id:number, table_number:string}>} areaTables every table of ONE area (any status)
 * @returns {Map<number, Set<number>>} table_id -> ids of the tables next to it
 */
export function buildAdjacency(areaTables) {
  const items = (areaTables || [])
    .map((t) => ({ id: t.table_id, pos: POS.get(String(t.table_number)) }))
    .filter((t) => t.pos);

  const nearest = new Map();
  items.forEach((a) => {
    let best = Infinity;
    items.forEach((b) => {
      if (a.id !== b.id) best = Math.min(best, dist(a.pos, b.pos));
    });
    nearest.set(a.id, best);
  });

  const result = new Map(items.map((t) => [t.id, new Set()]));
  items.forEach((a) => {
    items.forEach((b) => {
      if (a.id === b.id) return;
      const limit = Math.max(nearest.get(a.id), nearest.get(b.id)) * TOLERANCE;
      if (dist(a.pos, b.pos) <= limit) result.get(a.id).add(b.id);
    });
  });
  return result;
}

export function areTablesAdjacent(areaTables, idA, idB) {
  return Boolean(buildAdjacency(areaTables).get(idA)?.has(idB));
}
