(() => {
  const V = window.GSM_APP.vfx;

  // One context per window. The DOM controller owns the clock; this module
  // never requests frames, even when a preview is paused.
  V.createRenderer = (canvas) => {
    const gl = canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false, depth: false,
    });
    if (!gl || gl.isContextLost()) throw Error('WebGL2 unavailable');

    function compile(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      return shader;
    }
    const programs = {};
    for (const [name, [vs, fs]] of Object.entries(V.shaders())) {
      const program = gl.createProgram();
      for (const shader of [compile(gl.VERTEX_SHADER, vs), compile(gl.FRAGMENT_SHADER, fs)]) {
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
      const locations = {};
      for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
        const { name } = gl.getActiveUniform(program, i);
        locations[name.replace('[0]', '')] = gl.getUniformLocation(program, name);
      }
      programs[name] = { program, locations };
    }

    function mesh(simple) {
      const data = V.crystalMesh(simple);
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      for (const i of [0, 1]) {
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 24, 12 * i);
      }
      gl.bindVertexArray(null);
      return { vao, vertices: data.length / 6 };
    }
    const crystal = mesh(false), shard = mesh(true);
    let hdr = Boolean(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
    let levels = [];
    function bind(target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target?.fbo ?? null);
      gl.viewport(0, 0, target?.width ?? canvas.width, target?.height ?? canvas.height);
    }
    function release() {
      for (const level of levels) {
        gl.deleteTexture(level.texture);
        gl.deleteFramebuffer(level.fbo);
        if (level.depth) gl.deleteRenderbuffer(level.depth);
      }
      levels = [];
    }
    function allocate() {
      for (let i = 0; i <= 4; i++) {
        const width = Math.max(1, canvas.width >> i), height = Math.max(1, canvas.height >> i);
        const level = { width, height, fbo: gl.createFramebuffer(), texture: gl.createTexture() };
        levels.push(level);
        bind(level);
        gl.bindTexture(gl.TEXTURE_2D, level.texture);
        gl.texStorage2D(gl.TEXTURE_2D, 1, hdr ? gl.RGBA16F : gl.RGBA8, width, height);
        for (const param of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
          gl.texParameteri(gl.TEXTURE_2D, param, gl.LINEAR);
        for (const param of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
          gl.texParameteri(gl.TEXTURE_2D, param, gl.CLAMP_TO_EDGE);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, level.texture, 0);
        if (!i) {
          level.depth = gl.createRenderbuffer();
          gl.bindRenderbuffer(gl.RENDERBUFFER, level.depth);
          gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, width, height);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, level.depth);
        }
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          release();
          if (!hdr) throw Error('Incomplete VFX framebuffer');
          hdr = false;
          return allocate();
        }
      }
    }
    function resize() {
      if (innerWidth < 2 || innerHeight < 2) return;
      const scale = Math.min(devicePixelRatio, 2, Math.sqrt(3400000 / Math.max(1, innerWidth * innerHeight)));
      const w = Math.max(1, Math.round(innerWidth * scale)), h = Math.max(1, Math.round(innerHeight * scale));
      if (!levels.length || w !== canvas.width || h !== canvas.height) {
        release();
        canvas.width = w;
        canvas.height = h;
        allocate();
      }
    }

    function idle() {
      release();
      canvas.width = 0;
      canvas.height = 0;
    }

    function draw({ time, sweep, flow, layout, palette, fade }) {
      if (innerWidth < 2 || innerHeight < 2 || !levels.length) return;
      const { frame, sidebar, titlebar, gem, radius, targets } = layout;
      const count = targets.length / 4;
      function use(name) {
        const { program, locations: u } = programs[name];
        gl.useProgram(program);
        if (u.size) gl.uniform2f(u.size, innerWidth, innerHeight);
        if (u.gem) gl.uniform2fv(u.gem, gem);
        if (u.frame) gl.uniform4fv(u.frame, frame);
        if (u.time) gl.uniform1f(u.time, time);
        if (u.flow) gl.uniform1f(u.flow, flow);
        if (u.sweep) gl.uniform1f(u.sweep, sweep);
        if (u.pixelRatio) gl.uniform1f(u.pixelRatio, canvas.width / Math.max(1, innerWidth));
        for (const key of ['mid', 'core', 'deep', 'prism']) {
          if (u[key]) gl.uniform3fv(u[key], palette[key]);
        }
        if (u.targets && count) gl.uniform4fv(u.targets, targets);
        if (u.count) gl.uniform1i(u.count, Math.max(1, count));
        return u;
      }
      function quad() { gl.drawArrays(gl.TRIANGLES, 0, 3); }
      function ribbons(mode, instances) {
        gl.uniform1i(use('ribbon').mode, mode);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 258, instances);
      }
      function streaks(instances) {
        use('streak');
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instances);
      }
      bind(levels[0]);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      const field = use('field');
      gl.uniform1f(field.sidebar, sidebar);
      gl.uniform1f(field.titlebar, titlebar);
      gl.uniform1f(field.radius, radius);
      quad();
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      if (time >= 0 && time < 2.1) {
        use('dust');
        gl.drawArrays(gl.POINTS, 0, 72000);
        streaks(32000);
        if (time > .72 && time < 1.21) ribbons(0, 18);
        if (time < 1.51) {
          gl.enable(gl.DEPTH_TEST);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          const u = use('crystal');
          function facets(model, kind, instances) {
            gl.bindVertexArray(model.vao);
            gl.uniform1i(u.kind, kind);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, model.vertices, instances);
          }
          if (time < .78) {
            facets(crystal, 1, 2);
            facets(crystal, 0, 1);
          }
          facets(shard, 2, time < .717 ? 18 : 208);
          gl.bindVertexArray(null);
          gl.disable(gl.DEPTH_TEST);
          gl.blendFunc(gl.ONE, gl.ONE);
        }
      }
      if (time > 1.16 && time < 2.34) ribbons(1, 16);
      if (flow >= 0 && count) {
        ribbons(2, count * 2);
        ribbons(3, count);
        streaks(time < 0 ? 8400 : 12000);
      }

      // Dual Kawase. Accumulate the ascending levels over the matching
      // downsample to retain both the hot narrow edges and the broad halo.
      gl.disable(gl.BLEND);
      const down = use('down');
      function pass(src, dst) {
        bind(dst);
        gl.bindTexture(gl.TEXTURE_2D, src.texture);
        quad();
      }
      for (let i = 1; i < levels.length; i++) {
        gl.uniform1i(down.extractBright, i === 1 ? 1 : 0);
        pass(levels[i - 1], levels[i]);
      }
      gl.enable(gl.BLEND);
      use('up');
      for (let i = levels.length - 1; i > 1; i--) pass(levels[i], levels[i - 1]);
      gl.disable(gl.BLEND);
      const final = use('final');
      gl.uniform1f(final.fade, fade);
      gl.uniform1f(final.edge, time < 0 || time > 1.01 ? 16 : 90);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, levels[1].texture);
      gl.uniform1i(final.bloom, 1);
      gl.activeTexture(gl.TEXTURE0);
      pass(levels[0], null);
    }
    return { draw, resize, idle };
  };
})();
