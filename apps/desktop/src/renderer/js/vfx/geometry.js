(() => {
  const V = window.GSM_APP.vfx;
  // Alternate the cuts at each shoulder. Flat normals and barycentrics keep
  // the edges sharp when the crown separates into individual facets.
  function crystalMesh(simple) {
    const sides = simple ? 4 : 8;
    const cuts = simple
      ? [[0, -1.4], [0.54, -0.12], [0, 1]]
      : [[0, -1.32], [0.54, -0.47], [0.79, -0.04], [0.58, 0.40], [0, 1.32]];
    const rings = cuts.map(([r, y], i) => Array.from({ length: sides }, (_, j) => {
      const a = (j + (i % 2) * 0.5) * Math.PI * 2 / sides;
      return [r * Math.sin(a), y, r * Math.cos(a)];
    }));
    const mesh = [];
    function triangle(a, b, c) {
      const [x, y, z] = b.map((v, i) => v - a[i]);
      const [u, v, w] = c.map((n, i) => n - a[i]);
      const normal = [y*w - z*v, z*u - x*w, x*v - y*u];
      const len = Math.hypot(...normal);
      if (!len) return;
      for (const p of [a, b, c]) mesh.push(...p, ...normal.map(n => n / len));
    }
    for (let i = 1; i < rings.length; i++) {
      const top = rings[i - 1], bottom = rings[i];
      for (let j = 0; j < sides; j++) {
        const k = (j + 1) % sides;
        if (i % 2) {
          triangle(top[j], top[k], bottom[j]);
          triangle(bottom[j], top[k], bottom[k]);
        } else {
          triangle(top[j], top[k], bottom[k]);
          triangle(top[j], bottom[k], bottom[j]);
        }
      }
    }
    return new Float32Array(mesh);
  }

  // Also used by the shader compiler so the CSS clip follows the same front.
  const waves = [[14, 7.5, 0.022], [29, -11.2, 0.011], [63, 16, 0.0055], [133, -21, 0.0028]];
  function sweepClip(s) {
    const points = ['0 0', '100% 0'];
    for (let i = 192; i >= 0; i--) {
      const x = i / 192;
      const offset = waves.reduce((n, [f, v, a]) => n + Math.sin(x * f + s * v) * a, 0);
      const y = s * 2 - x + offset * Math.sin(s * Math.PI);
      points.push(`${x * 100}% ${Math.max(0, Math.min(1, y)) * 100}%`);
    }
    return `polygon(${points.join(',')})`;
  }
  Object.assign(V, { crystalMesh, sweepClip, waves });
})();
