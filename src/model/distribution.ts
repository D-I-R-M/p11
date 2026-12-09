/**
 * Delay distribution: a split normal around the median. Railway delays are right-skewed
 * (a train can lose hours but rarely gains more than a few minutes), so the upper tail is wider.
 * The median equals `mu` exactly.
 */
export const UP = 1.3;
export const DOWN = 0.7;

export interface Delay {
  mu: number; // median, minutes
  sd: number; // scale, minutes
}

export function sample(d: Delay, z: number): number {
  return z < 0 ? d.mu + DOWN * d.sd * z : d.mu + UP * d.sd * z;
}

export const Z80 = 0.8416212335729143;
export const Z90 = 1.2815515655446004;

export function quantile(d: Delay, z: number): number {
  return sample(d, z);
}

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(rng: () => number): number {
  let u = 0;
  while (u === 0) u = rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
