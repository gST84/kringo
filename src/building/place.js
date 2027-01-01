// Position of symbols on the plan, shared by the plan editor (mouse) and the drawing commands (src/ai).
import { r2, snap } from '../util.js';
import { nearestWall, wallGeom } from './model.js';
import { planK } from './render.js';

/**
 * Position and rotation of a wall-mounted symbol near p: against the nearest wall within `reach` cm, on the
 * side of that wall where p lies. Null when there is no wall. {x, y, rot, wall, t (cm along the wall)}
 */
export function wallPlacement(b, floor, p, reach = 60) {
  const nw = nearestWall(floor, p[0], p[1], reach);
  if (!nw) return null;
  const t = Math.max(0, Math.min(nw.len, snap(nw.t, b.grid || 5)));
  const at = wallGeom(nw.wall).at(t);
  const side = nw.d >= 0 ? 1 : -1;
  const nn = [at.n[0] * side, at.n[1] * side]; // wall → symbol
  const off = (nw.wall.t || 20) / 2 + 3 / planK(b); // symbol centre 3 mm (paper) in front of the wall face
  const ang = (Math.atan2(nn[0], -nn[1]) * 180) / Math.PI;
  return { x: r2(at.x + nn[0] * off), y: r2(at.y + nn[1] * off), rot: Math.round(((ang % 360) + 360) % 360), wall: nw.wall, t };
}
