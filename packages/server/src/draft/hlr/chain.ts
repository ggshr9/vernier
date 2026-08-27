// 把无序、可能反向的边折线(扁平 [x0,y0,...])按端点容差链接成闭合环。
// 纯函数,供 hlr-op 组装剖面轮廓;链不上的计入 openChains 由调用方告警。
export function chainLoops(
  segments: number[][], tol: number,
): { loops: number[][]; openChains: number } {
  const pool = segments.filter((s) => s.length >= 4).map((s) => [...s]);
  const loops: number[][] = [];
  let openChains = 0;
  const t2 = tol * tol;
  const d2 = (x0: number, y0: number, x1: number, y1: number) =>
    (x0 - x1) ** 2 + (y0 - y1) ** 2;
  const rev = (s: number[]) => {
    const r: number[] = [];
    for (let i = s.length - 2; i >= 0; i -= 2) r.push(s[i], s[i + 1]);
    return r;
  };
  while (pool.length) {
    let chain = pool.pop()!;
    let extended = true;
    while (extended) {
      extended = false;
      const hx = chain[chain.length - 2], hy = chain[chain.length - 1];
      for (let i = 0; i < pool.length; i++) {
        const s = pool[i];
        if (d2(hx, hy, s[0], s[1]) <= t2) {
          chain = chain.concat(s.slice(2)); pool.splice(i, 1); extended = true; break;
        }
        const r = rev(s);
        if (d2(hx, hy, r[0], r[1]) <= t2) {
          chain = chain.concat(r.slice(2)); pool.splice(i, 1); extended = true; break;
        }
      }
    }
    if (d2(chain[0], chain[1], chain[chain.length - 2], chain[chain.length - 1]) <= t2) {
      chain[chain.length - 2] = chain[0];  // 数值上精确闭合,方便下游 even-odd
      chain[chain.length - 1] = chain[1];
      loops.push(chain);
    } else openChains++;
  }
  return { loops, openChains };
}
