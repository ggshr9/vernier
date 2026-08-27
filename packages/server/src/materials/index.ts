import raw from './materials.json' with { type: 'json' };
import { CaliperError } from '../errors.js';

export interface Material {
  name: string;
  category: 'metal' | 'plastic';
  E: number;
  nu: number;
  density: number;
  yield: number;
  aliases?: string[];
}

const materials = raw as Material[];

export function loadMaterials(): Material[] {
  return materials;
}

export function getMaterial(name: string): Material {
  const key = name.trim().toLowerCase();
  const hit = materials.find(
    (m) => m.name.toLowerCase() === key || m.aliases?.some((a) => a.toLowerCase() === key),
  );
  if (hit) return hit;
  const candidates = materials
    .filter((m) => m.name.toLowerCase().includes(key.slice(0, 3)))
    .map((m) => m.name)
    .slice(0, 3);
  throw new CaliperError(
    'E_INVALID_STUDY',
    `材料 "${name}" 不在内置材料库中`,
    candidates.length
      ? `是否想用:${candidates.join(' / ')}?可用 list_materials 查看全部`
      : '请用 list_materials 查看全部内置材料,或改用最接近的材料并注明差异',
  );
}
