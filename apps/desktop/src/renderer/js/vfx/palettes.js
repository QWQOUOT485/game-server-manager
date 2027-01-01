(() => {
  const AURA_KEY = 'gsm_crystal_aura';
  const AURA_ORDER = ['prismatic', 'platinum', 'aurora'];

  const AURA_PALETTES = {
    prismatic: {
      labelKey: 'intro.aura.prismatic',
      core: [0.973, 0.984, 1.0],
      mid: [0.482, 0.596, 1.0],
      deep: [0.427, 0.290, 1.0],
      prism: [0.404, 0.925, 1.0],
    },
    platinum: {
      labelKey: 'intro.aura.platinum',
      core: [1.0, 1.0, 1.0],
      mid: [0.816, 0.863, 0.941],
      deep: [0.302, 0.380, 0.510],
      prism: [0.88, 0.94, 1.0],
    },
    aurora: {
      labelKey: 'intro.aura.aurora',
      core: [0.957, 0.925, 1.0],
      mid: [0.549, 0.471, 1.0],
      deep: [0.239, 0.180, 0.820],
      prism: [0.784, 0.545, 1.0],
    },
  };

  window.GSM_APP.vfx = { AURA_KEY, AURA_ORDER, AURA_PALETTES };
})();
