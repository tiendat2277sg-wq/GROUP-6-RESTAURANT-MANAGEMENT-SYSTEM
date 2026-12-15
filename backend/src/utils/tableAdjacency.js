// Floor-plan coordinates (mirror of frontend floorPlanConfig.js) used to verify that merged tables are neighbours.
const POS = {
  "WIN-A": [140, 120],
  "WIN-B": [400, 120],
  "WIN-C": [880, 115],
  "WIN-D": [1165, 115],
  "VIP-1": [140, 290],
  "VIP-2": [140, 455],
  "VIP-3": [140, 630],
  "S-01": [350, 300],
  "S-02": [490, 300],
  "S-03": [630, 300],
  "S-04": [770, 300],
  "S-05": [350, 450],
  "S-06": [490, 450],
  "S-07": [630, 450],
  "S-08": [770, 450],
  "S-09": [350, 600],
  "S-10": [490, 600],
  "S-11": [630, 600],
  "S-12": [770, 600],
  "PRE-01": [930, 290],
  "PRE-02": [930, 405],
  "PRE-03": [930, 520],
  "PRE-04": [930, 640],
  "PR-01": [1165, 290],
  "PR-02": [1165, 460],
  "PR-03": [1165, 630],
  "PR-04": [1165, 820],
  "K-01": [330, 825],
  "K-02": [440, 825],
  "K-03": [545, 825],
  "K-04": [650, 825],
  "OMK-01": [815, 772],
  "OMK-02": [860, 772],
  "OMK-03": [905, 772],
  "OMK-04": [952, 820],
  "OMK-05": [905, 868],
  "OMK-06": [860, 868],
  "OMK-07": [815, 868],
  "OMK-08": [768, 820]
};
const TOLERANCE = 1.15;
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Returns true/false, or null when a position is unknown (caller decides).
export function areTablesAdjacent(areaTables, idA, idB) {
  const items = (areaTables || [])
    .map((t) => ({ id: Number(t.table_id), pos: POS[String(t.table_number)] }))
    .filter((t) => t.pos);
  const a = items.find((t) => t.id === Number(idA));
  const b = items.find((t) => t.id === Number(idB));
  if (!a || !b) return null;
  const nearest = (self) => Math.min(...items.filter((o) => o.id !== self.id).map((o) => dist(self.pos, o.pos)));
  const limit = Math.max(nearest(a), nearest(b)) * TOLERANCE;
  return dist(a.pos, b.pos) <= limit;
}
