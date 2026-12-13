/* A real immersive player: the XR compositor receives explicit per-eye layout
   and projection. No browser-specific fullscreen menu is required. */
'use strict';
(function (root) {
  const layouts = {mono: 'mono', sbs: 'stereo-left-right', tb: 'stereo-top-bottom'};
  const videoRates = [24, 25, 30, 48, 50, 60, 72, 90, 100, 120];
  const limit = (value, min, max) => Math.min(max, Math.max(min, value));

  function stick(value) {
    return Number.isFinite(value) ? Math.sign(value) * limit((Math.abs(value) - 0.2) / 0.8, 0, 1) : 0;
  }

  function matchingRefreshRate(fps, current, supported) {
    if (!Number.isFinite(fps) || fps <= 0 || !Number.isFinite(current)) return null;
    const matches = rate => {
      const repeats = Math.round(rate / fps);
      return repeats >= 1 && Math.abs(rate / repeats - fps) <= fps * 0.005;
    };
    if (matches(current)) return null;
    return Array.from(supported).filter(rate => Number.isFinite(rate) && rate > 0 && matches(rate))
      .sort((a, b) => Math.abs(a - current) - Math.abs(b - current) || a - b)[0] ?? null;
  }

  function layerDescription(media, width, height) {
    const projection = ['flat', 'vr180', 'vr360'].includes(media.projection) ? media.projection : 'flat';
    const stereo = Object.hasOwn(layouts, media.stereo) ? media.stereo : 'mono';
    if (!(width > 0 && height > 0)) throw new Error('Видео ещё не готово. Дождитесь загрузки кадра.');
    const layout = layouts[stereo];
    if (projection !== 'flat') {
      return {type: 'equirect', options: {layout, radius: 0,
        centralHorizontalAngle: projection === 'vr180' ? Math.PI : 2 * Math.PI,
        upperVerticalAngle: Math.PI / 2, lowerVerticalAngle: -Math.PI / 2}};
    }
    const half = !media.mkv?.fullStereoPacking
      && /(?:^|[^a-z0-9])(?:hsbs|hou|htb|half[ ._-]+(?:sbs|ou|tb))(?:[^a-z0-9]|$)/i.test(media.name ?? '');
    const eyeWidth = width / (!half && stereo === 'sbs' ? 2 : 1);
    const eyeHeight = height / (!half && stereo === 'tb' ? 2 : 1);
    const codedEyeAspect = media.mkv?.eyeAspectRatio;
    const screenWidth = 3.2;
    const screenHeight = stereo !== 'mono' && Number.isFinite(codedEyeAspect) && codedEyeAspect > 0
      ? screenWidth * (1 / codedEyeAspect) : screenWidth * eyeHeight / eyeWidth;
    return {type: 'quad', options: {layout, width: screenWidth, height: screenHeight}};
  }

  function destroyLayer(layer) {
    try { layer?.destroy?.(); }
    catch { /* The browser can release the layer during session shutdown. */ }
  }

  const overlayWidth = 800;
  const menuSize = {width: 640, height: 408};
  const menuResolution = {width: 1280, height: 816};
  const menuWidthRatio = 0.6;
  const transportArea = {x: 8, y: 8, width: 624, height: 152};
  const detailsTop = transportArea.y + transportArea.height + 8;
  const paper = '#181e27', edge = '#3b4958', raised = '#222b37', hover = '#303d4c';
  const ink = '#f2f6fa', mutedInk = '#adbaca', accent = '#bceee9', accentInk = '#101f24', rail = '#4b5767';
  const menuIconPaths = {
    back: 'M3 4v5h5 M3.6 9a8.8 8.8 0 1 1 .5 8',
    forward: 'M21 4v5h-5 M20.4 9a8.8 8.8 0 1 0 -.5 8',
    play: 'M7 4.5Q6 4 6 5.5v13Q6 20 7.5 19.3L19 13q1.5-1 0-2z',
    pause: 'M6 4h4v16H6z M14 4h4v16h-4z',
    sound: 'M3 9h4l5-4v14l-5-4H3z M15 9a4 4 0 0 1 0 6 M18 6a8 8 0 0 1 0 12',
    muted: 'M3 9h4l5-4v14l-5-4H3z M16 9l5 6 M21 9l-5 6',
    captions: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z M6.5 11h4 M14 11h3.5 M6.5 15h2 M12 15h5.5',
    screen: 'M3 4h18v13H3z M12 17v4 M8 21h8',
    center: 'M8 3H4a1 1 0 0 0-1 1v4 M16 3h4a1 1 0 0 1 1 1v4 M3 16v4a1 1 0 0 0 1 1h4 M21 16v4a1 1 0 0 1-1 1h-4',
    exit: 'M10 4H4v16h6 M10 12h11 M17 8l4 4-4 4'
  };
  const menuIcons = {};
  const gripOffset = 32;
  const gripHalfSize = 21;
  const gripMargin = 64;
  const captionSizes = [24, 30, 38];
  const screenLimits = {distance: [1.5, 9], scale: [0.5, 2.5], offsetX: [-1, 1], offsetY: [-0.6, 0.6],
    yaw: [-Math.PI / 2, Math.PI / 2], roll: [-Math.PI / 4, Math.PI / 4]};

  function metres(value) {
    return `${value.toFixed(1).replace('.', ',')} м`;
  }

  function offsetLabel(value, distance, negative, positive) {
    const offset = value * distance;
    if (Math.abs(offset) < 0.05) return 'По центру';
    return `${offset < 0 ? negative : positive} ${metres(Math.abs(offset))}`;
  }

  function clockTime(value) {
    if (!Number.isFinite(value) || value < 0) return '—';
    const seconds = Math.floor(value);
    const minutes = Math.floor(seconds / 60);
    const suffix = String(seconds % 60).padStart(2, '0');
    if (minutes < 60) return `${minutes}:${suffix}`;
    return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${suffix}`;
  }

  function contains(control, point) {
    return control && point && point.x >= control.x && point.x <= control.x + control.width
      && point.y >= control.y && point.y <= control.y + control.height;
  }

  function fractionAt(control, point) {
    return limit((point.x - control.x) / control.width, 0, 1);
  }

  function inputRay(frame, input, space) {
    if (!input?.targetRaySpace || !frame?.getPose) return null;
    try { return frame.getPose(input.targetRaySpace, space)?.transform ?? null; }
    catch { return null; }
  }

  function alongRay(ray, length) {
    return {x: ray.position.x - ray.matrix[8] * length, y: ray.position.y - ray.matrix[9] * length,
      z: ray.position.z - ray.matrix[10] * length};
  }

  function intersectPlane(ray, depth) {
    if (!ray || ray.matrix[10] <= 0.001) return null;
    const length = (ray.position.z - depth) / ray.matrix[10];
    return length > 0 ? alongRay(ray, length) : null;
  }

  function quadPoint(point, {width, height, centerY, logicalHeight, logicalWidth = overlayWidth}) {
    return {x: (0.5 + point.x / width) * logicalWidth,
      y: (0.5 - (point.y - centerY) / height) * logicalHeight};
  }

  function pointInQuad(ray, rect) {
    if (!ray) return null;
    const {logicalHeight, logicalWidth = overlayWidth} = rect;
    const {x, y} = quadPoint(ray, rect);
    if (x < 0 || x > logicalWidth || y < 0 || y > logicalHeight) return null;
    return {x, y};
  }

  class OverlayQuad {
    constructor(binding, gl, space, resolution, cacheImage = false) {
      const canvas = root.document.createElement('canvas');
      canvas.width = resolution.width; canvas.height = resolution.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas is unavailable');
      const layer = binding.createQuadLayer({space, layout: 'mono',
        viewPixelWidth: canvas.width, viewPixelHeight: canvas.height});
      layer.blendTextureSourceAlpha = true;
      Object.assign(this, {binding, gl, canvas, ctx, layer});
      // Copy the cached menu image on the GPU when a frame has no UI changes.
      if (cacheImage) this.createCache();
    }

    createCache() {
      const {gl, canvas} = this;
      const texture = gl.createTexture();
      const framebuffer = gl.createFramebuffer();
      if (texture && framebuffer) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, canvas.width, canvas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, null);
        if (complete) { this.cache = {texture, framebuffer}; return; }
      }
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
    }

    place(transform, width, height, centerY, depth, logicalHeight, logicalWidth = overlayWidth) {
      // Submit the composed pose in the layer's base space. Chromium can pass
      // only the reference-space type and the quad transform to the compositor.
      const position = transformPoint(transform.matrix, {x: 0, y: centerY, z: depth});
      this.layer.transform = new root.XRRigidTransform(position, transform.orientation);
      this.layer.width = width;
      this.layer.height = height;
      if (this.logicalWidth !== logicalWidth || Math.abs((this.logicalHeight ?? 0) - logicalHeight) > 0.001) this.paintKey = null;
      this.logicalHeight = logicalHeight;
      this.logicalWidth = logicalWidth;
    }

    paint(key, render) {
      if (key === this.paintKey) return false;
      const {canvas, ctx} = this;
      this.paintKey = key;
      ctx.setTransform(canvas.width / this.logicalWidth, 0, 0, canvas.height / this.logicalHeight, 0, 0);
      ctx.clearRect(0, 0, this.logicalWidth, this.logicalHeight);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      render(ctx);
      return true;
    }

    uploadCache(repainted) {
      const {gl, cache, canvas} = this;
      if (repainted || !cache.ready) {
        gl.bindTexture(gl.TEXTURE_2D, cache.texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
        cache.ready = true;
      }
    }

    sceneTexture(key, paint) {
      if (!this.cache) this.createCache();
      if (!this.cache) throw new Error('Control texture is unavailable');
      this.uploadCache(this.paint(key, paint));
      return {surface: this, texture: this.cache.texture};
    }

    draw(frame, key, hasContent, paint) {
      const {binding, gl, layer, canvas, cache} = this;
      // updateRenderState takes effect on the following XR animation frame.
      const activeLayers = frame.session.renderState?.layers;
      if (activeLayers && !activeLayers.includes(layer)) return;
      if ('opacity' in layer) {
        if (this.visible !== hasContent) { layer.opacity = hasContent ? 1 : 0; this.visible = hasContent; }
        if (!hasContent) return;
      }
      const repainted = this.paint(key, paint);
      const {colorTexture, viewport} = binding.getSubImage(layer, frame);
      this.viewport = viewport;
      if (cache) {
        this.uploadCache(repainted);
        gl.bindFramebuffer(gl.FRAMEBUFFER, cache.framebuffer);
        gl.bindTexture(gl.TEXTURE_2D, colorTexture);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, viewport.x, viewport.y, 0, 0, canvas.width, canvas.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!this.copyChecked) {
          this.copyChecked = true;
          if (gl.getError() !== gl.NO_ERROR) this.releaseCache();
        }
      }
      if (!this.cache) {
        gl.bindTexture(gl.TEXTURE_2D, colorTexture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, viewport.x, viewport.y, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    releaseCache() {
      if (this.cache) {
        this.gl.deleteTexture(this.cache.texture);
        this.gl.deleteFramebuffer(this.cache.framebuffer);
        this.cache = null;
      }
    }

    destroy() {
      this.releaseCache();
      destroyLayer(this.layer);
    }
  }

  function transformPoint(matrix, {x, y, z}) {
    return {x: matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
      y: matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
      z: matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]};
  }

  function localPoint(matrix, point) {
    const x = point.x - matrix[12], y = point.y - matrix[13], z = point.z - matrix[14];
    return {x: x * matrix[0] + y * matrix[1] + z * matrix[2],
      y: x * matrix[4] + y * matrix[5] + z * matrix[6],
      z: x * matrix[8] + y * matrix[9] + z * matrix[10]};
  }

  function traceXY(point) {
    return point && [point.x, point.y].map(value => Math.round(limit(value, -9999, 9999) * 10) / 10);
  }

  class ControlScene {
    static create(binding, gl) {
      if (!binding.createProjectionLayer || !binding.getViewSubImage) return null;
      const program = gl.createProgram(), buffer = gl.createBuffer(), framebuffer = gl.createFramebuffer();
      let layer;
      try {
        if (!program || !buffer || !framebuffer) throw new Error('Control scene is unavailable');
        const sources = [
          [gl.VERTEX_SHADER, `attribute vec3 point; attribute vec4 data;
            uniform mat4 projection; varying mediump vec4 paint;
            void main() { gl_Position = projection * vec4(point, 1.0); paint = data; }`],
          [gl.FRAGMENT_SHADER, `precision mediump float; varying mediump vec4 paint;
            uniform bool textured; uniform sampler2D canvas;
            void main() { gl_FragColor = textured ? texture2D(canvas, paint.xy) : paint; }`]
        ];
        for (const [type, source] of sources) {
          const shader = gl.createShader(type);
          if (!shader) throw new Error('Control scene shader is unavailable');
          gl.shaderSource(shader, source);
          gl.compileShader(shader);
          if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) gl.attachShader(program, shader);
          gl.deleteShader(shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Control scene shader did not link');
        layer = binding.createProjectionLayer({textureType: 'texture', depthFormat: 0, scaleFactor: 1});
        layer.blendTextureSourceAlpha = true;
        if ('fixedFoveation' in layer) layer.fixedFoveation = 0;
        return new ControlScene(binding, gl, layer, program, buffer, framebuffer);
      } catch {
        destroyLayer(layer);
        gl.deleteProgram(program); gl.deleteBuffer(buffer); gl.deleteFramebuffer(framebuffer);
        return null;
      }
    }

    constructor(binding, gl, layer, program, buffer, framebuffer) {
      Object.assign(this, {binding, gl, layer, program, buffer, framebuffer, checkedTextures: new WeakSet(),
        point: gl.getAttribLocation(program, 'point'), data: gl.getAttribLocation(program, 'data'),
        projection: gl.getUniformLocation(program, 'projection'), textured: gl.getUniformLocation(program, 'textured')});
    }

    movieSurface(player, rect, transform) {
      if (player.layerType !== 'quad') return null;
      const {video, layer, videoFrameNumber} = player;
      const {gl} = this;
      if (this.movieLayer !== layer) {
        this.releaseMovie();
        this.movieLayer = layer;
      }
      if (this.movieUploadFailed || !video.videoWidth || !video.videoHeight) return null;
      if (player.videoFrameRequest !== null && videoFrameNumber == null) return null;
      const frame = videoFrameNumber ?? video.getVideoPlaybackQuality?.().totalVideoFrames ?? video.currentTime;
      const canUpload = video.readyState >= 2 && Number.isFinite(frame);
      if (canUpload && (!this.movieTexture || frame !== this.movieFrame)) {
        try {
          if (!this.movieTexture) {
            this.movieTexture = gl.createTexture();
            if (!this.movieTexture) throw new Error('Movie texture is unavailable');
            gl.bindTexture(gl.TEXTURE_2D, this.movieTexture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
            if (gl.getError() !== gl.NO_ERROR) throw new Error('Movie texture upload failed');
          } else {
            gl.bindTexture(gl.TEXTURE_2D, this.movieTexture);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
          }
          this.movieFrame = frame;
        } catch {
          this.releaseMovie();
          this.movieLayer = layer;
          this.movieUploadFailed = true;
        }
      }
      if (!this.movieTexture) return null;
      return {surface: {layer: {width: rect.width, height: rect.height, transform}}, texture: this.movieTexture,
        layout: layouts[player.media.stereo]};
    }

    releaseMovie() {
      if (this.movieTexture) this.gl.deleteTexture(this.movieTexture);
      this.movieTexture = null;
      this.movieLayer = null;
      this.movieFrame = null;
      this.movieUploadFailed = false;
    }

    draw(frame, space, surfaces, rays, matrix, probe) {
      const {gl, binding, layer, program, buffer, framebuffer, point, data, projection, textured} = this;
      if (!frame.session.renderState?.layers?.includes(layer)) return;
      const views = frame.getViewerPose(space)?.views;
      if (!views?.length) return;
      const worldRays = rays.map(ray => ({origin: transformPoint(matrix, ray.origin), target: transformPoint(matrix, ray.target)}));
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.enable(gl.SCISSOR_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(point); gl.enableVertexAttribArray(data);
      gl.vertexAttribPointer(point, 3, gl.FLOAT, false, 28, 0);
      gl.vertexAttribPointer(data, 4, gl.FLOAT, false, 28, 12);
      try {
        for (const view of views) {
          const {colorTexture, viewport} = binding.getViewSubImage(layer, view);
          const {x, y, width, height} = viewport;
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTexture, 0);
          if (!this.checkedTextures.has(colorTexture)) {
            if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Control scene framebuffer is unavailable');
            this.checkedTextures.add(colorTexture);
          }
          gl.viewport(x, y, width, height);
          gl.scissor(x, y, width, height);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.uniformMatrix4fv(projection, false, view.projectionMatrix);
          gl.uniform1i(textured, 1);
          const eye = view.transform.inverse.matrix;
          for (const {surface, texture, layout} of surfaces) {
            const {width, height, transform} = surface.layer;
            const vertices = [];
            const right = view.eye === 'right' ? 1 : 0;
            for (const [u, v] of [[0, 0], [1, 0], [0, 1], [0, 1], [1, 0], [1, 1]]) {
              const world = transformPoint(transform.matrix, {x: (u - 0.5) * width, y: (v - 0.5) * height, z: 0});
              const p = transformPoint(eye, world);
              const s = layout === layouts.sbs ? (u + right) / 2 : u;
              const t = layout === layouts.tb ? (v + 1 - right) / 2 : v;
              vertices.push(p.x, p.y, p.z, s, t, 0, 1);
            }
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STREAM_DRAW);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
          }
          gl.uniform1i(textured, 0);
          const segments = worldRays.map(({origin, target}) => ({start: transformPoint(eye, origin), end: transformPoint(eye, target)}));
          const points = this.rayVertices(segments);
          if (points.length) {
            gl.bufferData(gl.ARRAY_BUFFER, points, gl.STREAM_DRAW);
            gl.drawArrays(gl.TRIANGLES, 0, points.length / 7);
          }
          if (probe && probe.length < 2 && segments.length) {
            const samples = segments.slice(0, 2).map(({end}) => this.probeTip(view.projectionMatrix, viewport, end));
            probe.push([view.eye === 'left' ? 'L' : view.eye === 'right' ? 'R' : '-', [x, y, width, height],
              samples.map(sample => sample[0]), samples.map(sample => sample[1])]);
          }
        }
      } finally {
        gl.disable(gl.SCISSOR_TEST); gl.disable(gl.BLEND);
        gl.disableVertexAttribArray(point); gl.disableVertexAttribArray(data);
        gl.bindBuffer(gl.ARRAY_BUFFER, null); gl.bindTexture(gl.TEXTURE_2D, null); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      return true;
    }

    rayVertices(segments) {
      const data = [];
      const border = [0.08, 0.13, 0.10, 1], core = [0.88, 1, 0.75, 1], tip = [0.96, 1, 0.81, 1];
      const triangle = (a, b, c, color) => {
        for (const {x, y, z} of [a, b, c]) data.push(x, y, z, ...color);
      };
      for (const {start, end} of segments) {
        const near = Math.max(0.02, -start.z), far = Math.max(0.02, -end.z);
        const dx = end.x * near - start.x * far, dy = end.y * near - start.y * far;
        const length = Math.hypot(dx, dy);
        if (length > 0.00001) {
          const edge = (p, width) => ({x: p.x - dy / length * width, y: p.y + dx / length * width, z: p.z});
          for (const [width, color] of [[0.0022, border], [0.0013, core]]) {
            const a = edge(start, near * width), b = edge(start, -near * width);
            const c = edge(end, far * width), d = edge(end, -far * width);
            triangle(a, b, c, color); triangle(c, b, d, color);
          }
        }
        for (const [radius, color] of [[0.0054, border], [0.0038, tip]]) {
          const rim = angle => ({x: end.x + Math.cos(angle) * radius * far, y: end.y + Math.sin(angle) * radius * far, z: end.z});
          for (let i = 0; i < 12; ++i) triangle(end, rim(i * Math.PI / 6), rim((i + 1) * Math.PI / 6), color);
        }
      }
      return new Float32Array(data);
    }

    probeTip(matrix, viewport, end) {
      const {gl} = this;
      const {x: left, y: bottom, width, height} = viewport;
      const w = matrix[3] * end.x + matrix[7] * end.y + matrix[11] * end.z + matrix[15];
      if (!(w > 0)) return [null, null];
      const clip = transformPoint(matrix, end);
      const x = (clip.x / w + 1) * width / 2, y = (clip.y / w + 1) * height / 2;
      if (x < 0 || y < 0 || x >= width || y >= height) return [null, null];
      const size = 15;
      const firstX = limit(Math.floor(x) - 7, 0, Math.max(0, width - size));
      const firstY = limit(Math.floor(y) - 7, 0, Math.max(0, height - size));
      const pixels = new Uint8Array(size * size * 4);
      gl.readPixels(left + firstX, bottom + firstY, size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let sumX = 0, sumY = 0, hits = 0;
      for (let i = 0; i < size * size; ++i) {
        const [r, g, b, a] = pixels.subarray(i * 4, i * 4 + 4);
        if (r < 238 || g < 249 || b < 196 || b > 217 || a < 248) continue;
        sumX += firstX + i % size + 0.5;
        sumY += firstY + Math.floor(i / size) + 0.5;
        ++hits;
      }
      return [traceXY({x, y: height - y}), hits ? traceXY({x: sumX / hits, y: height - sumY / hits}) : null];
    }

    destroy() {
      this.releaseMovie();
      destroyLayer(this.layer);
      this.gl.deleteProgram(this.program);
      this.gl.deleteBuffer(this.buffer);
      this.gl.deleteFramebuffer(this.framebuffer);
    }
  }

  function beamPose(origin, target, viewer) {
    const dx = target.x - origin.x, dy = target.y - origin.y, dz = target.z - origin.z;
    const length = Math.hypot(dx, dy, dz);
    if (length < 0.0001) return null;
    const center = {x: (origin.x + target.x) / 2, y: (origin.y + target.y) / 2, z: (origin.z + target.z) / 2};
    // Orient the quad's X axis along the controller ray and roll it around
    // that axis to face the viewer without moving either endpoint.
    const yaw = Math.atan2(-dz, dx), pitch = Math.atan2(dy, Math.hypot(dx, dz));
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const vx = viewer.x - center.x, vy = viewer.y - center.y, vz = viewer.z - center.z;
    const roll = Math.atan2(vx * cy * sp - vy * cp - vz * sy * sp, vx * sy + vz * cy);
    const ySin = Math.sin(yaw / 2), yCos = Math.cos(yaw / 2);
    const zSin = Math.sin(pitch / 2), zCos = Math.cos(pitch / 2);
    const x = ySin * zSin, y = ySin * zCos, z = yCos * zSin, w = yCos * zCos;
    const rSin = Math.sin(roll / 2), rCos = Math.cos(roll / 2);
    const orientation = {x: w * rSin + x * rCos, y: y * rCos + z * rSin,
      z: z * rCos - y * rSin, w: w * rCos - x * rSin};
    return {center, orientation, length};
  }

  class PointerQuad extends OverlayQuad {
    static resolution = {width: 1024, height: 32};

    constructor(binding, gl, space) {
      super(binding, gl, space, PointerQuad.resolution);
      this.logicalWidth = this.canvas.width;
      this.logicalHeight = this.canvas.height;
      if ('opacity' in this.layer) this.layer.opacity = 0;
    }

    drawRay(frame, matrix, viewer, ray) {
      const {width, height} = this.canvas;
      const origin = ray && transformPoint(matrix, ray.origin);
      const target = ray && transformPoint(matrix, ray.target);
      const pose = origin && viewer && beamPose(origin, target, viewer);
      if (!pose) { this.draw(frame, 'hidden', false, () => {}); return; }
      const {center, orientation, length} = pose;
      const diameter = limit(Math.hypot(target.x - viewer.x, target.y - viewer.y, target.z - viewer.z) * 0.009, 0.012, 0.045);
      const cap = limit(Math.round(width * diameter / (length + diameter) * 2) / 4, 1, width / 2 - 1);
      this.layer.transform = new root.XRRigidTransform(center, orientation);
      this.layer.width = length / (1 - 2 * cap / width);
      this.layer.height = diameter;
      this.draw(frame, cap, true, ctx => {
        const y = height / 2;
        ctx.beginPath(); ctx.moveTo(cap, y); ctx.lineTo(width - cap, y);
        ctx.strokeStyle = '#14211a'; ctx.lineWidth = 8; ctx.stroke();
        ctx.strokeStyle = '#e0ffbf'; ctx.lineWidth = 4; ctx.stroke();
        ctx.fillStyle = '#14211a';
        ctx.beginPath(); ctx.ellipse(width - cap, y, cap, y, 0, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#edffd4';
        ctx.beginPath(); ctx.ellipse(width - cap, y, cap * 0.65, y * 0.65, 0, 0, Math.PI * 2); ctx.fill();
      });
      if (frame.session.renderState?.layers?.includes(this.layer)) {
        return localPoint(matrix, transformPoint(this.layer.transform.matrix, {
          x: this.layer.width * (0.5 - cap / width), y: 0, z: 0}));
      }
    }
  }

  class PlayerOverlay {
    static async create(session, space) {
      const gl = root.document.createElement('canvas').getContext('webgl', {xrCompatible: true, alpha: true});
      if (!gl) return null;
      await gl.makeXRCompatible?.();
      const binding = new root.XRWebGLBinding(session, gl);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      const layerLimit = session.maxRenderLayers ?? 3;
      const pointerQuads = [];
      for (let i = 0; i < Math.min(2, layerLimit - 2); ++i) {
        try { pointerQuads.push(new PointerQuad(binding, gl, space)); }
        catch { break; }
      }
      const separateMenu = pointerQuads.length === 0 && layerLimit >= 3;
      const screenResolution = separateMenu ? {width: overlayWidth, height: 512} : {width: 1856, height: 1280};
      let screen;
      try {
        screen = new OverlayQuad(binding, gl, space, screenResolution, !separateMenu);
        const menu = separateMenu ? new OverlayQuad(binding, gl, space, menuResolution, true) : null;
        return new PlayerOverlay(screen, menu, pointerQuads, ControlScene.create(binding, gl));
      } catch (error) {
        screen?.destroy();
        for (const pointer of pointerQuads) pointer.destroy();
        throw error;
      }
    }

    constructor(screen, menu, pointerQuads, scene) {
      Object.assign(this, {screen, menu, pointerQuads, scene});
      this.consumed = new WeakSet();
      this.aims = new Map();
      this.pressed = new WeakMap();
      this.menuRevision = 0;
      this.menuAttached = false;
      this.sceneAttached = false;
      this.probePixels = /(?:^|[?&])xrtrace=1(?:&|$)/.test(root.location?.search ?? '');
      this.pointerTrace = null;
      this.setOpen(false);
    }

    get layers() {
      if (this.sceneAttached) return [this.scene.layer];
      const layers = [this.screen.layer];
      if (this.menuAttached) layers.push(this.menu.layer);
      for (const pointer of this.pointerQuads) layers.push(pointer.layer);
      return layers;
    }

    releasePointers() {
      for (const pointer of this.pointerQuads) pointer.destroy();
      this.pointerQuads = [];
    }

    destroy() {
      this.menu?.destroy();
      this.screen.destroy();
      this.releasePointers();
      this.scene?.destroy();
    }

    setOpen(open) {
      this.open = open;
      if (!open) this.pointerTrace = null;
      this.panel = null;
      this.subtitlePage = 0;
      this.clearInput();
    }

    clearInput() {
      ++this.menuRevision;
      this.aims.clear();
      this.drag = null;
      this.scrub = null;
    }

    attach(space, transform, {width, height, z, distance, flat = false}) {
      this.space = space.getOffsetReferenceSpace(transform);
      this.transform = transform;
      this.aims.clear();
      this.depth = z;
      this.padding = flat ? gripMargin : 0;
      const menuWidth = distance * menuWidthRatio;
      const unit = menuWidth / menuSize.width;
      const menuHeight = unit * menuSize.height;
      const transportTop = flat ? -height / 2 - Math.max(0.02, distance * 0.008) : -distance * 0.33;
      const top = transportTop + unit * transportArea.y;
      this.movieRect = {width, height, centerY: 0, logicalHeight: height * overlayWidth / width};
      this.menuRect = {width: menuWidth, height: menuHeight, centerY: top - menuHeight / 2,
        logicalWidth: menuSize.width, logicalHeight: menuSize.height};
      this.placeSurfaces();
    }

    placeSurfaces() {
      const {width, height} = this.movieRect;
      const menu = this.menuRect;
      const pixelsPerMetre = overlayWidth / width;
      const margin = this.padding / pixelsPerMetre;
      const halfWidth = Math.max(width / 2 + margin, this.menu ? 0 : menu.width / 2);
      const top = Math.max(height / 2 + margin, this.menu ? -Infinity : menu.centerY + menu.height / 2);
      const bottom = Math.min(-height / 2 - margin, this.menu ? Infinity : menu.centerY - menu.height / 2);
      this.screenOrigin = {x: (halfWidth - width / 2) * pixelsPerMetre, y: (top - height / 2) * pixelsPerMetre};
      this.screen.place(this.transform, halfWidth * 2, top - bottom, (top + bottom) / 2, this.depth,
        (top - bottom) * pixelsPerMetre, halfWidth * 2 * pixelsPerMetre);
      this.menu?.place(this.transform, menu.width, menu.height, menu.centerY, this.depth, menu.logicalHeight, menu.logicalWidth);
    }

    grips(flat) {
      if (!this.open || !flat) return [];
      const height = this.movieRect.logicalHeight;
      const left = -gripOffset, right = overlayWidth + gripOffset;
      const top = -gripOffset, bottom = height + gripOffset;
      return [
        {x: left, y: top, dx: -1, dy: -1}, {x: right, y: top, dx: 1, dy: -1},
        {x: left, y: bottom, dx: -1, dy: 1}, {x: right, y: bottom, dx: 1, dy: 1},
        {x: left, y: height / 2, dx: -1, dy: 0}, {x: right, y: height / 2, dx: 1, dy: 0}
      ];
    }

    screenPoint(ray) {
      if (!ray) return null;
      const {width, height, logicalHeight} = this.movieRect;
      return {x: (0.5 + ray.x / width) * overlayWidth, y: (0.5 - ray.y / height) * logicalHeight};
    }

    gripAt(grips, point) {
      return point && grips.find(grip => Math.abs(grip.x - point.x) <= gripHalfSize && Math.abs(grip.y - point.y) <= gripHalfSize);
    }

    startSelect(frame, input, player) {
      if (!input || this.drag?.input === input) return;
      this.consumed.delete(input);
      const press = {revision: this.menuRevision};
      this.pressed.set(input, press);
      if (this.drag) return;
      const aim = this.eventAim(frame, input);
      if (this.open) {
        const controls = this.controls(player);
        const point = aim?.menu;
        if (this.inMenu(controls, point)) {
          const control = controls.hit.find(item => contains(item, point));
          if (control?.enabled) {
            Object.assign(press, {id: control.id, point});
            if (control === controls.timeline && !this.scrub) {
              this.scrub = {input, fraction: fractionAt(control, point)};
            }
          }
          return;
        }
        const grip = !this.scrub && this.gripAt(this.grips(player.layerType === 'quad'), aim?.screen);
        if (grip) {
          const ray = aim.screenHit.target;
          this.drag = {input, space: this.space, depth: this.depth, x: ray.x, y: grip.dy ? ray.y : 0,
            scale: player.screen.scale, dx: grip.dx, dy: grip.dy};
          this.consumed.add(input);
          return;
        }
      }
      press.toggle = this.canToggle(aim?.movie, input, player);
    }

    updateResize(frame, player) {
      const {input, space, depth, scale, x, y} = this.drag;
      const ray = intersectPlane(inputRay(frame, input, space), depth);
      if (!ray) return;
      // Measure against the original plane and grip vector for the entire drag.
      const next = scale * (ray.x * x + ray.y * y) / (x * x + y * y);
      player.setScreen({scale: limit(next, ...screenLimits.scale)});
    }

    endSelect(input) {
      if (this.drag?.input === input) this.drag = null;
      if (this.scrub?.input === input) this.scrub = null;
      this.consumed.delete(input);
      this.pressed.delete(input);
    }

    updateScrub(aim, timeline) {
      if (aim?.menu) this.scrub.fraction = fractionAt(timeline, aim.menu);
    }

    inMenu(controls, point) {
      return !!(controls && (contains(transportArea, point) || contains(controls.details, point)));
    }

    canToggle(ray, input, player) {
      return !!(pointInQuad(ray, this.movieRect) || (player.layerType === 'equirect' && input?.targetRaySpace));
    }

    eventAim(frame, input) {
      const ray = inputRay(frame, input, this.space);
      return ray ? this.measureAim(ray) : this.aims.get(input);
    }

    surfacePosition(surface, point) {
      return localPoint(surface.layer.transform.matrix, transformPoint(this.transform.matrix, point));
    }

    surfacePixels(surface, point) {
      return quadPoint(point, {width: surface.layer.width, height: surface.layer.height, centerY: 0,
        logicalWidth: surface.logicalWidth, logicalHeight: surface.logicalHeight});
    }

    surfaceHit(surface, ray) {
      const origin = this.surfacePosition(surface, ray.position);
      const next = this.surfacePosition(surface, alongRay(ray, 1));
      const dz = origin.z - next.z;
      const length = origin.z / dz;
      if (!(dz > 0.001 && length > 0)) return null;
      const target = alongRay(ray, length);
      return {target, pixel: this.surfacePixels(surface, this.surfacePosition(surface, target))};
    }

    measureAim(ray) {
      const movie = intersectPlane(ray, this.depth);
      if (!this.open) return {movie};
      const screenHit = this.surfaceHit(this.screen, ray);
      const menuHit = this.menu ? this.surfaceHit(this.menu, ray) : screenHit;
      const {x, y} = this.screenOrigin;
      const screen = screenHit && {x: screenHit.pixel.x - x, y: screenHit.pixel.y - y};
      const menu = menuHit && (this.menu ? menuHit.pixel : this.menuCoordinates(menuHit.pixel));
      return {movie, screenHit, menuHit, screen, menu};
    }

    menuCoordinates(point, placement = this.menuPlacement()) {
      return {x: (point.x - this.screenOrigin.x - placement.x) / placement.scale,
        y: (point.y - this.screenOrigin.y - placement.y) / placement.scale};
    }

    pointers(frame, inputs, controls, grips) {
      const rays = [];
      const aims = new Map();
      for (const input of inputs) {
        if (input.targetRayMode !== 'tracked-pointer' && input.targetRayMode !== 'transient-pointer') continue;
        const ray = inputRay(frame, input, this.space);
        if (!ray) continue;
        const aim = this.measureAim(ray);
        aims.set(input, aim);
        if (!controls) continue;
        const onMenu = this.inMenu(controls, aim.menu);
        const grip = !onMenu && this.gripAt(grips, aim.screen);
        const hit = onMenu ? aim.menuHit.target : grip ? aim.screenHit.target : aim.movie;
        const withinReach = hit && Math.hypot(hit.x - ray.position.x, hit.y - ray.position.y, hit.z - ray.position.z) < 12;
        const target = withinReach || onMenu || grip || pointInQuad(hit, this.movieRect) ? hit : alongRay(ray, 3);
        rays.push({origin: ray.position, target, aim, input, menu: onMenu ? aim.menu : null, grip});
      }
      this.aims = aims;
      return rays;
    }

    controls(player) {
      const video = player.video;
      const duration = video.duration;
      const canSeek = Number.isFinite(duration) && duration > 0;
      const hit = [];
      const button = (id, x, y, width, label, run, options = {}) => {
        hit.push({id, x, y, width, height: 54, label, run, enabled: true, ...options});
      };
      const bar = (id, x, y, width, fraction, run, options = {}) => {
        hit.push({id, x, y, width, height: 56, fraction: limit(fraction, 0, 1), run, enabled: true, ...options});
      };
      const togglePanel = name => {
        this.panel = this.panel === name ? null : name;
        this.subtitlePage = 0;
        this.clearInput();
      };

      const flat = player.layerType === 'quad';
      const level = video.muted ? 0 : video.volume;
      const muted = level === 0;
      const paused = video.paused;
      const center = () => player.recenter({resetPosition: true});
      const title = player.media?.name || 'Видео';
      bar('timeline', 28, transportArea.y + 34, 584, canSeek ? video.currentTime / duration : 0,
        fraction => player.seek(duration * fraction), {enabled: canSeek, height: 48});
      const timeline = hit[0];
      const tool = (id, x, width, label, icon, run, options = {}) => {
        button(id, x, transportArea.y + 84, width, label, run, {height: 60, icon, ...options});
      };
      tool('back', 210, 62, '10', 'back', () => player.seek(video.currentTime - 10), {enabled: canSeek});
      tool('play', 280, 80, '', paused ? 'play' : 'pause', () => player.togglePlayback(), {primary: true});
      tool('forward', 368, 62, '10', 'forward', () => player.seek(video.currentTime + 10), {enabled: canSeek});
      tool('sound', 26, 66, 'Звук', muted ? 'muted' : 'sound', () => togglePanel('sound'), {selected: this.panel === 'sound'});
      tool('subtitles', 100, 102, 'Субтитры', 'captions', () => togglePanel('subtitles'),
        {selected: this.panel === 'subtitles', activeIcon: !!player.subtitleTrack});
      if (flat) {
        tool('screen', 446, 74, 'Экран', 'screen', () => {
          togglePanel(this.panel === 'position' ? 'position' : 'screen');
        }, {selected: this.panel === 'screen' || this.panel === 'position'});
      } else tool('center', 438, 102, 'По центру', 'center', center);
      tool('exit', flat ? 538 : 548, flat ? 76 : 68, 'Выход', 'exit', () => { void player.end(); });

      let details = null;
      const panel = (height, heading) => {
        details = {x: transportArea.x, y: detailsTop, width: transportArea.width, height, heading};
      };
      if (this.panel === 'sound') {
        panel(178, 'Звук');
        bar('volume', 28, detailsTop + 50, 584, level, fraction => {
          if (fraction > 0) video.volume = fraction;
          video.muted = fraction === 0;
        }, {label: 'Громкость', value: `${Math.round(level * 100)}%`});
        button('mute', 28, detailsTop + 114, 584, 'Без звука', () => {
          if (muted && video.volume === 0) video.volume = 1;
          video.muted = !muted;
        }, {switchOn: muted});
      }
      if (this.panel === 'subtitles') {
        const tracks = [null, ...player.subtitles];
        const page = limit(this.subtitlePage, 0, Math.ceil(tracks.length / 6) - 1);
        const choices = tracks.slice(page * 6, page * 6 + 6);
        const compact = tracks.length <= 3;
        const sizeRow = detailsTop + (compact ? 108 : 166);
        panel(compact ? 170 : 228, 'Субтитры');
        details.text = 'Размер текста';
        details.textY = sizeRow + 27;
        choices.forEach((track, index) => {
          const label = track ? track.label || track.language || `Дорожка ${page * 6 + index}` : 'Выкл.';
          button(track ?? 'captions-off', 28 + (index % 3) * 198, detailsTop + 50 + Math.floor(index / 3) * 56, 188, label,
            () => player.selectSubtitle(track), {height: 52, selected: player.subtitleTrack === track});
        });
        captionSizes.forEach((size, index) => {
          button(`caption-size-${index}`, 408 + index * 70, sizeRow, 64, 'А',
            () => { player.captionSize = index; }, {font: size * 0.8, selected: player.captionSize === index});
        });
        if (tracks.length > 6) {
          const changePage = next => { this.subtitlePage = next; this.clearInput(); };
          button('prev-page', 470, detailsTop + 2, 64, '‹', () => changePage(page - 1), {height: 46, enabled: page > 0});
          button('next-page', 546, detailsTop + 2, 64, '›', () => changePage(page + 1),
            {height: 46, enabled: (page + 1) * 6 < tracks.length});
        }
      }
      if (flat && (this.panel === 'screen' || this.panel === 'position')) {
        const advanced = this.panel === 'position';
        panel(advanced ? 228 : 172, advanced ? 'Положение экрана' : 'Экран');
        const setting = (name, x, y, label, format, centered = false) => {
          const [min, max] = screenLimits[name];
          const value = player.screen[name];
          bar(name, x, detailsTop + y, 274, (value - min) / (max - min), fraction => {
            const position = centered && Math.abs(fraction - 0.5) < 0.02 ? 0.5 : fraction;
            player.setScreen({[name]: min + (max - min) * position});
          }, {label, value: format(value), centered});
        };
        button('center', 444, detailsTop + 2, 168, 'По центру', center, {height: 46});
        if (advanced) {
          const {distance} = player.screen;
          const degrees = value => `${Math.round(value * 180 / Math.PI)}°`;
          setting('offsetX', 28, 52, 'Горизонталь', value => offsetLabel(value, distance, 'Влево', 'Вправо'), true);
          setting('offsetY', 338, 52, 'Высота', value => offsetLabel(value, distance, 'Вниз', 'Вверх'), true);
          setting('yaw', 28, 108, 'Поворот', degrees, true);
          setting('roll', 338, 108, 'Наклон', degrees, true);
        } else {
          setting('scale', 28, 52, 'Размер', value => metres(value * player.quadSize.width));
          setting('distance', 338, 52, 'Расстояние', metres);
        }
        button('placement', 28, detailsTop + (advanced ? 166 : 110), 584, advanced ? 'К настройкам экрана' : 'Положение экрана', () => {
          this.panel = advanced ? 'screen' : 'position';
          this.clearInput();
        }, {navigation: advanced ? '‹' : '›'});
      }
      return {hit, details, timeline, duration, title, time: clockTime(video.currentTime), total: clockTime(duration)};
    }

    select(frame, input, player) {
      if (input && this.consumed.has(input)) {
        if (this.drag?.input === input) this.updateResize(frame, player);
        this.consumed.delete(input);
        return;
      }
      if (this.drag) return;
      const pressed = this.pressed.get(input);
      this.pressed.delete(input);
      if (pressed && pressed.revision !== this.menuRevision) return;
      const aim = this.eventAim(frame, input);
      if (this.open) {
        const controls = this.controls(player);
        if (this.scrub?.input === input) {
          this.updateScrub(aim, controls.timeline);
          const {fraction} = this.scrub;
          this.scrub = null;
          if (controls.timeline.enabled) controls.timeline.run(fraction);
          return;
        }
        const point = aim?.menu;
        const control = pressed ? controls.hit.find(item => item.id === pressed.id)
          : this.inMenu(controls, point) && controls.hit.find(item => contains(item, point));
        if (control?.enabled && (control !== controls.timeline || !this.scrub))
          control.run(control.fraction === undefined ? undefined : fractionAt(control, pressed?.point ?? point));
        if (control || this.inMenu(controls, point)) return;
      }
      if (pressed ? pressed.toggle : this.canToggle(aim?.movie, input, player)) {
        this.setOpen(!this.open);
        player.anchorPanoramicMenu(this.open);
        this.syncLayers(player, this.open);
      }
    }

    syncLayers(player, showMenu) {
      if (this.scene && this.sceneAttached !== showMenu) {
        this.sceneAttached = showMenu;
        this.sceneMovieLayer = null;
        if (!showMenu) this.scene.releaseMovie();
        try { player.session.updateRenderState({layers: [player.layer, ...this.layers]}); }
        catch (error) {
          if (!showMenu || error.name !== 'NotSupportedError') throw error;
          this.releaseScene(player);
        }
      }
      if (this.sceneAttached) return;
      if (this.menu && this.menuAttached !== showMenu) {
        this.menuAttached = showMenu;
        try { player.session.updateRenderState({layers: [player.layer, ...this.layers]}); }
        catch (error) {
          if (!showMenu || error.name !== 'NotSupportedError') throw error;
          this.menu.destroy(); this.menu = null; this.menuAttached = false;
          this.placeSurfaces();
        }
      }
    }

    releaseScene(player) {
      this.sceneAttached = false;
      this.sceneMovieLayer = null;
      this.scene.destroy();
      this.scene = null;
      player.session.updateRenderState({layers: [player.layer, ...this.layers]});
    }

    draw(frame, player, inputs, visible, time) {
      const showMenu = visible && this.open;
      this.syncLayers(player, showMenu);
      const controls = showMenu ? this.controls(player) : null;
      const grips = showMenu ? this.grips(player.layerType === 'quad') : [];
      const rays = this.pointers(frame, inputs, controls, grips);
      if (this.scrub && controls) this.updateScrub(this.aims.get(this.scrub.input), controls.timeline);
      const focusedGrip = this.drag ? grips.find(grip => grip.dx === this.drag.dx && grip.dy === this.drag.dy)
        : rays.find(ray => ray.grip)?.grip;
      const viewer = rays.length && !this.sceneAttached && this.pointerQuads.length
        ? frame.getViewerPose(player.space)?.transform.position : null;
      if (!this.sceneAttached && this.pointerQuads.length) {
        try {
          this.pointerQuads.forEach((pointer, index) => {
            const ray = rays[index];
            const tip = pointer.drawRay(frame, this.transform.matrix, viewer, ray);
            if (ray) ray.drawnTip = tip;
          });
        } catch {
          this.releasePointers();
          player.session.updateRenderState({layers: [player.layer, ...this.layers]});
        }
      }
      const text = Array.from(player.subtitleTrack?.activeCues ?? [], cue => cue.getCueAsHTML().textContent).join('\n');
      const screenPointers = [], menuPointers = [];
      const {x: screenX, y: screenY} = this.screenOrigin;
      for (const ray of rays) {
        if (this.sceneAttached || ray.drawnTip) continue;
        const useMenu = this.menu && ray.menu;
        const hit = useMenu ? ray.aim.menuHit : ray.aim.screenHit;
        if (!hit) continue;
        (useMenu ? menuPointers : screenPointers).push(hit.pixel);
        ray.drawnTip = hit.target;
      }
      const hovered = controls?.hit.find(item => rays.some(ray => contains(item, ray.menu)));
      const pressed = controls?.hit.find(item => rays.some(({input}) => {
        const press = this.pressed.get(input);
        return press?.revision === this.menuRevision && press.id === item.id;
      }));
      const previewPoint = controls?.timeline.enabled && rays.find(ray => contains(controls.timeline, ray.menu))?.menu;
      const previewFraction = this.scrub?.fraction ?? (previewPoint ? fractionAt(controls.timeline, previewPoint) : null);
      const preview = controls && previewFraction !== null
        ? {x: Math.round(controls.timeline.x + previewFraction * controls.timeline.width),
          time: clockTime(controls.duration * previewFraction), dragging: !!this.scrub} : null;
      const sample = controls && (!this.pointerTrace || time - this.pointerTraceAt >= (this.probePixels ? 1000 : 200));
      const menuKey = controls && JSON.stringify([controls.title, controls.time, controls.total, controls.details?.heading,
        controls.details?.y, controls.hit.indexOf(hovered), controls.hit.indexOf(pressed), preview,
        controls.hit.map(item => [item.label, item.icon, item.value, Math.round(item.fraction * item.width),
          item.selected, item.activeIcon, item.switchOn, item.enabled]), menuPointers]);
      const paintMenu = ctx => {
        this.drawControls(ctx, controls, hovered, pressed, preview);
        this.drawPointers(ctx, menuPointers);
      };
      const placement = controls && (!this.menu || sample) ? this.menuPlacement() : null;
      const combined = !this.menu && !!controls;
      const captionsRaised = !!controls?.details;
      const screenKey = JSON.stringify([text, player.captionSize, captionsRaised, screenX, screenY, grips.length,
        grips.indexOf(focusedGrip), screenPointers, combined && [placement, menuKey]]);
      const paintScreen = ctx => {
        ctx.save();
        ctx.translate(screenX, screenY);
        if (text) this.drawCaptions(ctx, text, player.captionSize, captionsRaised);
        this.drawGrips(ctx, grips, focusedGrip);
        if (combined) {
          ctx.save();
          ctx.translate(placement.x, placement.y);
          ctx.scale(placement.scale, placement.scale);
          paintMenu(ctx);
          ctx.restore();
        }
        ctx.restore();
        this.drawPointers(ctx, screenPointers);
      };
      const measurements = [];
      if (this.sceneAttached) {
        try {
          const textures = [this.screen.sceneTexture(screenKey, paintScreen)];
          if (this.menu) textures.push(this.menu.sceneTexture(menuKey, paintMenu));
          const movie = this.scene.movieSurface(player, this.movieRect, this.transform);
          if (movie) textures.unshift(movie);
          const rendered = this.scene.draw(frame, player.space, textures, rays, this.transform.matrix,
            sample && this.probePixels ? measurements : null);
          if (rendered) {
            for (const ray of rays) ray.drawnTip = ray.target;
            const movieLayer = movie ? player.layer : null;
            if (movieLayer !== (this.sceneMovieLayer ?? null)) {
              player.session.updateRenderState({layers: movieLayer ? this.layers : [player.layer, ...this.layers]});
              this.sceneMovieLayer = movieLayer;
            }
          }
        } catch {
          this.releaseScene(player);
        }
      } else {
        this.screen.draw(frame, screenKey, !!(text || grips.length || screenPointers.length || combined), paintScreen);
        if (this.menuAttached && controls) this.menu.draw(frame, menuKey, true, paintMenu);
      }
      if (sample) this.recordPointerTrace(time, controls, hovered, grips, focusedGrip, rays, placement, measurements);
      else if (!controls) this.pointerTrace = null;
    }

    menuPlacement() {
      const {width, height, centerY, logicalWidth} = this.menuRect;
      return {...this.screenPoint({x: -width / 2, y: centerY + height / 2}),
        scale: width * overlayWidth / (logicalWidth * this.movieRect.width)};
    }

    recordPointerTrace(time, controls, hovered, grips, focusedGrip, rays, placement, measurements) {
      const menu = this.menu ?? this.screen;
      const screenMatrix = this.transform.matrix;
      const topX = menu.logicalWidth / 2;
      const {x: screenX, y: screenY} = this.screenOrigin;
      const visibleTop = transportArea.y;
      const topY = this.menu ? visibleTop : screenY + placement.y + visibleTop * placement.scale;
      const menuTop = transformPoint(menu.layer.transform.matrix, {
        x: (topX / menu.logicalWidth - 0.5) * menu.layer.width,
        y: (0.5 - topY / menu.logicalHeight) * menu.layer.height, z: 0});
      const gapMm = Math.round((-this.movieRect.height / 2 - localPoint(screenMatrix, menuTop).y) * 1000);
      const reportedRays = rays.slice(0, 2).map(({aim, target, input, grip, drawnTip}) => {
        const point = grip ? aim.screen : aim.menu;
        let displayed;
        if (drawnTip) {
          const surface = grip ? this.screen : menu;
          const drawn = this.surfacePixels(surface, this.surfacePosition(surface, drawnTip));
          displayed = grip ? {x: drawn.x - screenX, y: drawn.y - screenY}
            : this.menu ? drawn : this.menuCoordinates(drawn, placement);
        }
        let button = null, distance = Infinity;
        if (!grip && point) for (const item of controls.hit) {
          const dx = point.x - limit(point.x, item.x, item.x + item.width);
          const dy = point.y - limit(point.y, item.y, item.y + item.height);
          const next = dx * dx + dy * dy;
          if (next < distance) { button = item; distance = next; }
        }
        const size = gripHalfSize * 2;
        const bounds = grip ? [grip.x - gripHalfSize, grip.y - gripHalfSize, size, size]
          : button && [button.x, button.y, button.width, button.height];
        const side = input.handedness === 'left' ? 'L' : input.handedness === 'right' ? 'R' : '-';
        const type = input.hand ? 'hand' : input.targetRayMode === 'transient-pointer' ? 'transient' : 'controller';
        return [side, type, grip ? 'grip' : 'menu', traceXY(this.screenPoint(target)), traceXY(point), traceXY(displayed),
          grip ? grips.indexOf(grip) : controls.hit.indexOf(button), bounds, grip ? true : distance === 0];
      });
      const {viewport} = menu;
      const menuPixels = viewport && [viewport.x, viewport.y, viewport.width, viewport.height, menu.canvas.width, menu.canvas.height];
      this.pointerTraceAt = time;
      const mode = this.sceneMovieLayer ? 'scene-video' : this.sceneAttached ? 'scene' : this.menu ? 'quad' : 'shared';
      this.pointerTrace = JSON.stringify([Math.round(time), mode, this.panel ?? 'main',
        controls.hit.indexOf(hovered), grips.indexOf(focusedGrip), gapMm, reportedRays, measurements, menuPixels ?? null]);
    }

    box(ctx, x, y, width, height, color, radius = 8) {
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.roundRect(x, y, width, height, radius); ctx.fill();
    }

    drawPointers(ctx, pointers) {
      for (const {x, y} of pointers) {
        this.box(ctx, x - 6, y - 6, 12, 12, '#14211a', 6);
        this.box(ctx, x - 3.6, y - 3.6, 7.2, 7.2, '#edffd4', 3.6);
      }
    }

    drawGrips(ctx, grips, focused) {
      for (const grip of grips) {
        const {x, y, dx, dy} = grip;
        const active = grip === focused;
        this.box(ctx, x - gripHalfSize, y - gripHalfSize, gripHalfSize * 2, gripHalfSize * 2,
          active ? '#d7f2b3' : '#15201fe8', 10);
        ctx.fillStyle = active ? '#19251c' : '#e7f3e8';
        if (dy) {
          ctx.fillRect(x - 10, y + (dy < 0 ? -10 : 5), 20, 5);
          ctx.fillRect(x + (dx < 0 ? -10 : 5), y - 10, 5, 20);
        } else {
          ctx.font = '700 27px sans-serif';
          ctx.fillText('↔', x, y);
        }
      }
    }

    drawCaptions(ctx, text, size, raised) {
      const lines = text.split('\n').slice(0, 4);
      const font = captionSizes[size];
      const bottom = this.movieRect.logicalHeight * (raised ? 0.62 : 1);
      const lineHeight = font + 8;
      ctx.font = `${font}px sans-serif`;
      lines.forEach((line, index) => {
        const y = Math.max(bottom, lines.length * lineHeight + 12) - 12 - (lines.length - index - 0.5) * lineHeight;
        const width = Math.min(overlayWidth - 30, ctx.measureText(line).width + 24);
        this.box(ctx, (overlayWidth - width) / 2, y - lineHeight / 2, width, lineHeight, '#101416df', 4);
        ctx.fillStyle = '#fff';
        ctx.fillText(line, overlayWidth / 2, y, overlayWidth - 54);
      });
    }

    drawControls(ctx, controls, hovered, pressed, preview) {
      const {x, y, width} = transportArea;
      this.panelBox(ctx, transportArea);
      if (controls.details) {
        const {heading, text, textY, y: top} = controls.details;
        this.panelBox(ctx, controls.details);
        this.write(ctx, heading, 28, top + 27, 370, '600 25px sans-serif', ink, 'left');
        if (text) this.write(ctx, text, 28, textY, 330, '20px sans-serif', ink, 'left');
      }
      const elapsed = preview?.dragging ? preview.time : controls.time;
      this.write(ctx, controls.title, x + 20, y + 24, 385, '600 23px sans-serif', ink, 'left');
      this.write(ctx, `${elapsed} / ${controls.total}`, x + width - 20, y + 24, 206, '20px sans-serif', mutedInk, 'right');
      for (const item of controls.hit) {
        const focused = item === hovered && item.enabled;
        const held = item === pressed && item.enabled;
        if (item.fraction !== undefined) {
          const target = item === controls.timeline ? preview : null;
          this.drawSlider(ctx, item, focused, target);
        } else {
          this.drawButton(ctx, item, focused, held);
        }
      }
    }

    panelBox(ctx, {x, y, width, height}) {
      this.box(ctx, x, y, width, height, edge, 22);
      this.box(ctx, x + 1.4, y + 1.4, width - 2.8, height - 2.8, paper, 21);
    }

    write(ctx, text, x, y, width, font, color, align = 'center') {
      ctx.font = font;
      ctx.fillStyle = color;
      ctx.textAlign = align;
      if (ctx.measureText(text).width > width) {
        const letters = Array.from(text.slice(0, 320));
        let low = 0, high = letters.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (ctx.measureText(letters.slice(0, mid).join('') + '…').width <= width) low = mid;
          else high = mid - 1;
        }
        text = letters.slice(0, low).join('') + '…';
      }
      ctx.fillText(text, x, y, width);
      ctx.textAlign = 'center';
    }

    drawSlider(ctx, item, focused, preview) {
      const {x, y, width, height, label, value, fraction, centered, enabled} = item;
      const trackY = y + (label ? 39 : height / 2);
      const position = preview?.dragging ? preview.x - x : fraction * width;
      const base = centered ? width / 2 : 0;
      this.box(ctx, x, trackY - 3, width, 6, rail, 3);
      if (enabled && position !== base)
        this.box(ctx, x + Math.min(position, base), trackY - 3, Math.abs(position - base), 6, accent, 3);
      if (centered) this.box(ctx, x + base - 1, trackY - 6, 2, 12, mutedInk, 1);
      if (enabled) {
        const radius = focused || preview?.dragging ? 9 : 7;
        this.box(ctx, x + position - radius, trackY - radius, radius * 2, radius * 2, accent, radius);
      }
      if (label) {
        this.write(ctx, label, x, y + 13, width * 0.53, '20px sans-serif', ink, 'left');
        this.write(ctx, value, x + width, y + 13, width * 0.47, '19px sans-serif', mutedInk, 'right');
      }
      if (preview) {
        if (!preview.dragging) this.box(ctx, preview.x - 4, trackY - 7, 8, 14, ink, 4);
        const tip = limit(preview.x, x + 43, x + width - 43);
        this.box(ctx, tip - 43, trackY - 43, 86, 31, edge, 8);
        this.box(ctx, tip - 42, trackY - 42, 84, 29, raised, 7);
        this.write(ctx, preview.time, tip, trackY - 27, 78, '18px sans-serif', ink);
      }
    }

    drawButton(ctx, item, focused, held) {
      const {x, y, width, height, label, icon, selected, activeIcon, primary, enabled, font, switchOn, navigation} = item;
      const centerX = x + width / 2, centerY = y + height / 2;
      const color = !enabled || (icon && !primary && !focused && !selected && !held)
        ? mutedInk : primary || (!icon && selected) ? accentInk : ink;
      if (primary) {
        this.box(ctx, x, y, width, height, held ? '#9ad7d0' : focused ? '#dafaf5' : accent, 15);
      } else if (icon) {
        if (focused || held || selected) {
          this.box(ctx, x, y, width, height, selected || held ? '#344957' : hover, 12);
        }
      } else {
        this.box(ctx, x, y, width, height, selected ? accent : focused || held ? hover : edge, 12);
        if (!selected) this.box(ctx, x + 1, y + 1, width - 2, height - 2, focused || held ? hover : raised, 11);
      }
      if (icon) {
        const skip = icon === 'back' || icon === 'forward';
        this.drawIcon(ctx, icon, centerX, primary || skip ? centerY : y + 19, skip ? 30 : 27, activeIcon ? accent : color);
        if (skip) this.write(ctx, label, centerX, centerY + 4, 22, '700 12px sans-serif', color);
        else if (!primary) this.write(ctx, label, centerX, y + 44, width - 6, '18px sans-serif', color);
      } else if (switchOn !== undefined || navigation) {
        this.write(ctx, label, x + 14, centerY, width - 90, '21px sans-serif', color, 'left');
        if (navigation) this.write(ctx, navigation, x + width - 22, centerY, 24, '27px sans-serif', color);
        if (switchOn !== undefined) {
          const left = x + width - 66;
          this.box(ctx, left, centerY - 12, 52, 24, switchOn ? accent : rail, 12);
          this.box(ctx, left + (switchOn ? 30 : 4), centerY - 9, 18, 18, switchOn ? accentInk : ink, 9);
        }
      } else {
        this.write(ctx, label, centerX, centerY, width - 16, `600 ${font ?? 21}px sans-serif`, color);
      }
    }

    drawIcon(ctx, icon, x, y, size, color) {
      const path = menuIcons[icon] ??= new root.Path2D(menuIconPaths[icon]);
      ctx.save();
      ctx.translate(x - size / 2, y - size / 2);
      ctx.scale(size / 24, size / 24);
      ctx.fillStyle = ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.lineJoin = ctx.lineCap = 'round';
      if (icon === 'play' || icon === 'pause') ctx.fill(path);
      else ctx.stroke(path);
      ctx.restore();
    }
  }

  class VRPlayer {
    constructor(video, onState) {
      this.video = video;
      this.onState = onState;
      this.media = null;
      this.session = null;
      this.binding = null;
      this.space = null;
      this.layer = null;
      this.layerSize = null;
      this.layerType = null;
      this.subtitleTrack = null;
      this.captionSize = 1;
      this.overlay = null;
      this.overlaySession = null;
      this.overlayFailed = false;
      this.panoramaMenuPose = null;
      this.needsMenuPose = false;
      this.pose = null;
      this.needsCenter = true;
      this.screen = {distance: 3, scale: 1, yaw: 0, roll: 0, offsetX: 0, offsetY: 0};
      this.screenTime = null;
      this.screenRevision = 0;
      this.quadSize = null;
      this.subtitleStickPressed = false;
      this.pending = false;
      this.active = false;
      this.ending = false;
      this.endMessage = null;
      this.firstFrameTimer = null;
      this.frameRequest = null;
      this.frameWindow = null;
      this.frameTiming = null;
      this.videoFrameRequest = null;
      this.videoFrameNumber = null;
      this.presentationWindow = null;
      this.presentationTiming = null;
      this.videoFrameRate = null;
      this.videoRateSample = null;
      this.videoRateCandidate = null;
      this.requestedRefreshRate = null;
      this.generation = 0;
      this.lastFrame = this.frame.bind(this);
      this.videoPresented = this.measurePresentation.bind(this);
      this.video.addEventListener('loadedmetadata', () => this.rebuild());
      this.video.addEventListener('resize', () => this.rebuild());
      for (const event of ['seeking', 'waiting', 'pause', 'ratechange']) {
        this.video.addEventListener(event, () => {
          this.videoRateSample = null;
          this.videoRateCandidate = null;
          this.presentationWindow = null;
          this.presentationTiming = null;
          if (event === 'ratechange') this.adjustRefreshRate();
        });
      }
    }

    async availability() {
      if (!root.isSecureContext) return {supported: false, reason: 'https'};
      if (!root.navigator.xr || !root.XRMediaBinding) return {supported: false, reason: 'device'};
      try { return {supported: await root.navigator.xr.isSessionSupported('immersive-vr'), reason: 'device'}; }
      catch { return {supported: false, reason: 'device'}; }
    }

    setMedia(media) {
      if (!media || !this.media || media.id !== this.media.id) {
        this.videoFrameNumber = null;
        this.videoFrameRate = null;
        this.videoRateSample = null;
        this.videoRateCandidate = null;
        this.requestedRefreshRate = null;
        this.presentationWindow = null;
        this.presentationTiming = null;
      }
      this.media = media;
      this.overlay?.setOpen(false);
      this.pose = null;
      this.recenter();
      if (!media) { void this.end(); return; }
      // Keep the current render state until the new video has dimensions.
      // An empty layer list would also stop the XR frame callbacks.
      this.layerSize = null;
    }

    setSubtitleTrack(track) {
      this.subtitleTrack = track;
    }

    get subtitles() {
      return Array.from(this.video.textTracks ?? []).filter(track => track.kind === 'subtitles' || track.kind === 'captions');
    }

    nextSubtitle() {
      const tracks = this.subtitles;
      const next = tracks[tracks.indexOf(this.subtitleTrack) + 1] ?? null;
      this.selectSubtitle(next);
    }

    selectSubtitle(selected) {
      for (const track of this.subtitles) track.mode = track === selected ? 'showing' : 'disabled';
      this.setSubtitleTrack(selected);
    }

    updateSubtitleShortcut(gamepad) {
      const pressed = gamepad?.buttons?.[3]?.pressed === true;
      if (pressed && !this.subtitleStickPressed && this.subtitles.length) this.nextSubtitle();
      this.subtitleStickPressed = pressed;
    }

    async addOverlay() {
      const session = this.session;
      if (!session || !this.layer || this.overlaySession === session || !root.XRWebGLBinding) return;
      this.overlaySession = session;
      let overlay;
      try {
        overlay = await PlayerOverlay.create(session, this.space);
        if (this.session !== session || this.ending) { overlay?.destroy(); return; }
        if (!overlay) throw new Error('WebGL is unavailable');
        this.placeOverlay(overlay);
        try { session.updateRenderState({layers: [this.layer, ...overlay.layers]}); }
        catch (error) {
          if (!overlay.pointerQuads.length || error.name !== 'NotSupportedError') throw error;
          overlay.releasePointers();
          session.updateRenderState({layers: [this.layer, ...overlay.layers]});
        }
        this.overlay = overlay;
      } catch {
        overlay?.destroy();
        if (this.session === session && !this.ending) {
          this.overlayFailed = true;
          this.onState('overlay-error');
        }
      }
    }

    placeOverlay(overlay) {
      const reference = this.quadSize;
      const geometry = reference ? {width: this.layer.width ?? reference.width * this.screen.scale,
        height: this.layer.height ?? reference.height * this.screen.scale, z: 0.01, distance: this.screen.distance, flat: true}
        : {width: 2.6, height: 1.46, z: -3, distance: 3};
      const pose = this.panoramaMenuPose;
      const transform = pose && !reference ? this.orientedTransform(pose.position, pose.yaw, pose.pitch, 0, 0) : this.layer.transform;
      overlay.attach(this.space, transform, geometry);
      overlay.screenRevision = this.screenRevision;
    }

    anchorPanoramicMenu(open) {
      if (this.layerType !== 'equirect') return;
      this.needsMenuPose = open;
      this.panoramaMenuPose = null;
      if (!open) ++this.screenRevision;
    }

    seek(position) {
      const duration = this.video.duration;
      if (Number.isFinite(position) && Number.isFinite(duration) && duration > 0)
        this.video.currentTime = limit(position, 0, duration);
    }

    togglePlayback() {
      const {session, media} = this;
      if (!this.video.paused) { this.video.pause(); return; }
      void this.video.play().catch(error => {
        if (error.name !== 'AbortError' && this.session === session && this.media === media && !this.ending)
          this.onState('error', error.message);
      });
    }

    async enter() {
      if (this.session || this.pending || !this.media) return;
      if (!root.isSecureContext || !root.navigator.xr || !root.XRMediaBinding)
        throw new Error('Для VR откройте HTTPS-адрес в браузере самого Quest.');
      if (!this.video.videoWidth) throw new Error('Дождитесь загрузки видео и нажмите «Смотреть в VR» ещё раз.');
      this.pending = true;
      const generation = ++this.generation;
      const media = this.media;
      let session;
      try {
        // Both calls happen before the first await, inside the button gesture.
        const requested = root.navigator.xr.requestSession('immersive-vr', {
          requiredFeatures: ['local', 'layers'], optionalFeatures: ['hand-tracking']});
        const playback = this.video.play().then(() => null, error => error);
        session = await requested;
        if (generation !== this.generation || !this.media) { await session.end(); return; }
        this.session = session;
        session.addEventListener('end', () => this.cleanup(session));
        session.addEventListener('frameratechange', () => {
          if (this.session !== session) return;
          this.frameWindow = null;
          this.frameTiming = null;
        });
        session.addEventListener('visibilitychange', () => {
          if (this.session !== session || this.ending) return;
          this.screenTime = null;
          this.subtitleStickPressed = true;
          this.overlay?.clearInput();
          if (session.visibilityState === 'visible') this.recenter();
        });
        this.firstFrameTimer = root.setTimeout(() => {
          if (this.session === session) void this.end('Quest не показал кадры VR. Можно продолжить в обычном плеере или снова войти в VR.');
        }, 10_000);
        const space = await session.requestReferenceSpace('local');
        if (this.session !== session || this.ending) return;
        this.space = space;
        space.addEventListener?.('reset', () => {
          if (this.session === session && !this.ending) this.recenter();
        });
        this.binding = new root.XRMediaBinding(session);
        this.recenter();
        // Register the media layer before requesting a frame. Head tracking
        // becomes available in the frame callback and can recenter the layer.
        this.rebuild();
        if (this.session !== session || this.ending) return;
        const interactive = () => this.session === session && !this.ending && this.layerSize
          && (!session.visibilityState || session.visibilityState === 'visible');
        session.addEventListener('selectstart', event => {
          if (interactive()) this.overlay?.startSelect(event.frame, event.inputSource, this);
        });
        session.addEventListener('select', event => {
          if (!interactive()) return;
          if (this.overlay) this.overlay.select(event.frame, event.inputSource, this);
          else if (!root.XRWebGLBinding || this.overlayFailed) this.togglePlayback();
        });
        session.addEventListener('selectend', event => {
          if (this.session === session) this.overlay?.endSelect(event.inputSource);
        });
        session.addEventListener('inputsourceschange', event => {
          if (this.session === session) {
            for (const input of event.removed) this.overlay?.endSelect(input);
          }
        });
        session.addEventListener('squeeze', event => {
          if (this.session === session && !this.ending && !event.inputSource?.hand) this.recenter({resetPosition: true});
        });
        this.frameRequest = session.requestAnimationFrame(this.lastFrame);
        void playback.then(error => {
          if (error && error.name !== 'AbortError' && this.session === session && !this.ending && this.media === media)
            this.onState('error', 'Нажмите на видео и запустите воспроизведение.');
        });
      } catch (error) {
        if (generation !== this.generation) return;
        let message = error.message;
        if (error.name === 'NotSupportedError') message = 'Этот браузер не поддерживает WebXR Media Layers.';
        if (error.name === 'NotAllowedError' || error.name === 'SecurityError') message = 'Браузер не разрешил вход в VR. Разрешите VR-сеанс на HTTPS-странице в Quest.';
        if (session && this.session === session) { void this.end(message); return; }
        throw new Error(message);
      } finally { if (generation === this.generation) this.pending = false; }
    }

    frame(time, frame) {
      const session = this.session;
      if (!session || this.ending || frame.session !== session) return;
      const visible = !session.visibilityState || session.visibilityState === 'visible';
      if (this.layerSize && visible) {
        try { this.updateScreen(time, frame); }
        catch (error) { void this.end(`Не удалось расположить видео в VR: ${error.message}`); return; }
      }
      if (!this.active && this.layerSize) {
        root.clearTimeout(this.firstFrameTimer);
        this.firstFrameTimer = null;
        this.active = true;
        this.onState('active');
        this.adjustRefreshRate();
        if (this.video.requestVideoFrameCallback && this.video.cancelVideoFrameCallback)
          this.videoFrameRequest = this.video.requestVideoFrameCallback(this.videoPresented);
      }
      if (this.active) this.measureFrame(time);
      if (this.overlay) {
        try {
          if (visible && this.layerSize && this.overlay.drag) this.overlay.updateResize(frame, this);
          if (visible && this.needsMenuPose) {
            const pose = this.viewerPose(frame);
            if (pose) {
              this.panoramaMenuPose = pose;
              this.needsMenuPose = false;
              ++this.screenRevision;
            }
          }
          if (this.overlay.screenRevision !== this.screenRevision) this.placeOverlay(this.overlay);
          this.overlay.draw(frame, this, visible ? session.inputSources ?? [] : [], visible, time);
        }
        catch {
          try { session.updateRenderState({layers: [this.layer]}); } catch { /* The session may be closing. */ }
          this.overlay.destroy();
          this.overlay = null;
          this.overlayFailed = true;
          this.onState('overlay-error');
        }
      }
      this.frameRequest = session.requestAnimationFrame(this.lastFrame);
    }

    recenter({resetPosition = false} = {}) {
      this.needsCenter = true;
      this.overlay?.clearInput();
      this.screen.yaw = 0; this.screen.roll = 0;
      if (resetPosition) { this.screen.offsetX = 0; this.screen.offsetY = 0; }
      this.screenTime = null;
      this.panoramaMenuPose = null;
      this.needsMenuPose = false;
    }

    viewerPose(frame) {
      const viewer = frame.getViewerPose(this.space);
      if (!viewer) return null;
      const {matrix, position} = viewer.transform;
      const horizontal = Math.hypot(matrix[8], matrix[10]);
      return {position, yaw: horizontal > 0.001 ? Math.atan2(matrix[8], matrix[10]) : this.pose?.yaw ?? 0,
        pitch: Math.atan2(-matrix[9], horizontal)};
    }

    setScreen(values, recentered = false) {
      const {distance, yaw, roll, scale, offsetX, offsetY} = this.screen;
      Object.assign(this.screen, values);
      const moved = recentered || distance !== this.screen.distance || yaw !== this.screen.yaw || roll !== this.screen.roll
        || offsetX !== this.screen.offsetX || offsetY !== this.screen.offsetY;
      const resized = scale !== this.screen.scale;
      if (resized && this.quadSize) {
        this.layer.width = this.quadSize.width * this.screen.scale;
        this.layer.height = this.quadSize.height * this.screen.scale;
      }
      if (moved) this.layer.transform = this.layerTransform(this.layerType);
      if (moved || resized) ++this.screenRevision;
    }

    updateScreen(time, frame) {
      const pose = this.needsCenter ? this.viewerPose(frame) : null;
      if (pose) {
        this.pose = pose;
        this.needsCenter = false;
      }

      const elapsed = this.screenTime === null ? 0 : limit((time - this.screenTime) / 1000, 0, 0.05);
      this.screenTime = time;
      let left, right;
      for (const input of this.session.inputSources ?? []) {
        if (input.gamepad?.mapping !== 'xr-standard') continue;
        if (input.handedness === 'left') left = input.gamepad;
        if (input.handedness === 'right') right = input.gamepad;
      }
      this.updateSubtitleShortcut(right);
      const {distance, scale, yaw, roll} = this.screen;
      if (this.layerType === 'quad' && this.pose && elapsed > 0 && !this.overlay?.drag) {
        this.setScreen({
          distance: limit(distance + stick(left?.axes?.[3]) * elapsed * 2, ...screenLimits.distance),
          yaw: limit(yaw - stick(left?.axes?.[2]) * elapsed * 0.85, ...screenLimits.yaw),
          scale: limit(scale - stick(right?.axes?.[3]) * elapsed * 0.75, ...screenLimits.scale),
          roll: limit(roll - stick(right?.axes?.[2]) * elapsed * 0.85, ...screenLimits.roll)
        }, !!pose);
      } else if (pose) this.setScreen({}, true);
    }

    measureFrame(time) {
      if (!Number.isFinite(time)) return;
      const window = this.frameWindow ??= {start: time, previous: time, count: 0, maxGap: 0};
      if (time <= window.previous) return;
      window.count++;
      window.maxGap = Math.max(window.maxGap, time - window.previous);
      window.previous = time;
      const elapsed = time - window.start;
      if (elapsed < 1000) return;
      this.frameTiming = {fps: window.count * 1000 / elapsed, maxGap: window.maxGap, target: this.session.frameRate};
      window.start = time; window.count = 0; window.maxGap = 0;
    }

    measurePresentation(_time, metadata) {
      if (!this.active || this.ending) return;
      this.videoFrameRequest = this.video.requestVideoFrameCallback(this.videoPresented);
      const {presentationTime: time, mediaTime, presentedFrames: frames} = metadata;
      if (Number.isFinite(frames)) this.videoFrameNumber = frames;
      if (this.video.paused || this.video.seeking || !Number.isFinite(time)
          || !Number.isFinite(mediaTime) || !Number.isFinite(frames)) return;
      const window = this.presentationWindow;
      if (!window || time <= window.time || mediaTime <= window.mediaTime || frames <= window.frames || time - window.time > 2000) {
        this.presentationWindow = {time, mediaTime, frames, start: time, firstFrame: frames, maxGap: 0, maxMediaGap: 0};
        this.presentationTiming = null;
        return;
      }
      window.maxGap = Math.max(window.maxGap, time - window.time);
      window.maxMediaGap = Math.max(window.maxMediaGap, (mediaTime - window.mediaTime) * 1000);
      window.time = time; window.mediaTime = mediaTime; window.frames = frames;
      const elapsed = time - window.start;
      if (elapsed < 1000) return;
      this.presentationTiming = {fps: (frames - window.firstFrame) * 1000 / elapsed,
        maxGap: window.maxGap, maxMediaGap: window.maxMediaGap};
      window.start = time; window.firstFrame = frames; window.maxGap = 0; window.maxMediaGap = 0;
    }

    sampleVideoFrames(total, time) {
      if (this.videoFrameRate !== null) return;
      const {currentTime: position, playbackRate, paused, seeking, readyState} = this.video;
      if (!this.media || paused || seeking || readyState < 3 || !Number.isFinite(total)
          || !Number.isFinite(position) || !(playbackRate > 0)) {
        this.videoRateSample = null;
        this.videoRateCandidate = null;
        return;
      }
      const previous = this.videoRateSample;
      if (!previous) { this.videoRateSample = {total, position, time}; return; }
      const seconds = (time - previous.time) / 1000;
      const played = position - previous.position;
      const frames = total - previous.total;
      // Do not estimate across seeks, stalls, speed changes or hidden-tab delays.
      if (seconds <= 0 || seconds > Math.max(5, 4 / playbackRate)
          || Math.abs(played - seconds * playbackRate) > Math.max(0.15, seconds * playbackRate * 0.15)
          || frames < 0) {
        this.videoRateSample = {total, position, time};
        this.videoRateCandidate = null;
        return;
      }
      if (played < 2.5) return;
      this.videoRateSample = {total, position, time};
      const measured = frames / played;
      const candidate = videoRates.find(rate => Math.abs(measured - rate) <= rate * 0.025);
      if (candidate !== undefined && candidate === this.videoRateCandidate) {
        this.videoFrameRate = candidate;
        this.adjustRefreshRate();
      }
      this.videoRateCandidate = candidate;
    }

    adjustRefreshRate() {
      const session = this.session;
      if (!this.active || this.ending || this.videoFrameRate === null || !session?.supportedFrameRates
          || !session.updateTargetFrameRate) return;
      const target = matchingRefreshRate(this.videoFrameRate * this.video.playbackRate, session.frameRate, session.supportedFrameRates);
      if (target === null || target === this.requestedRefreshRate) return;
      this.requestedRefreshRate = target;
      // The browser can reject a supported rate if the session is changing.
      void session.updateTargetFrameRate(target).catch(() => {});
    }

    layerTransform(type) {
      const flat = type === 'quad';
      const yaw = (this.pose?.yaw ?? 0) + (flat ? this.screen.yaw : 0);
      const pitch = flat ? this.pose?.pitch ?? 0 : 0;
      const roll = flat ? this.screen.roll : 0;
      const p = this.pose?.position ?? {x: 0, y: 0, z: 0};
      const distance = flat ? this.screen.distance : 0;
      return this.orientedTransform(p, yaw, pitch, roll, distance,
        distance * this.screen.offsetX, distance * this.screen.offsetY);
    }

    orientedTransform(p, yaw, pitch, roll, distance, right = 0, up = 0) {
      const sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
      const sp = Math.sin(pitch / 2), cp = Math.cos(pitch / 2);
      const sr = Math.sin(roll / 2), cr = Math.cos(roll / 2);
      // Translate along the viewing plane, then give the screen its local roll.
      const sinYaw = Math.sin(yaw), cosYaw = Math.cos(yaw);
      const sinPitch = Math.sin(pitch), cosPitch = Math.cos(pitch);
      const depth = distance * cosPitch - up * sinPitch;
      return new root.XRRigidTransform(
        {x: p.x - sinYaw * depth + cosYaw * right, y: p.y + sinPitch * distance + cosPitch * up,
          z: p.z - cosYaw * depth - sinYaw * right},
        {x: cy * sp * cr + sy * cp * sr, y: sy * cp * cr - cy * sp * sr,
          z: cy * cp * sr - sy * sp * cr, w: cy * cp * cr + sy * sp * sr});
    }

    rebuild() {
      if (!this.session || this.ending || !this.binding || !this.space || !this.media) return;
      const {videoWidth: width, videoHeight: height, readyState} = this.video;
      if (readyState < 1 || !width || !height) return;
      const size = `${width}x${height}`;
      if (this.layer && this.layerSize === size) return;
      let layer;
      try {
        const description = layerDescription(this.media, width, height);
        const options = {...description.options, space: this.space, transform: this.layerTransform(description.type)};
        if (description.type === 'quad') {
          options.width *= this.screen.scale;
          options.height *= this.screen.scale;
        }
        layer = description.type === 'quad'
          ? this.binding.createQuadLayer(this.video, options)
          : this.binding.createEquirectLayer(this.video, options);
        this.session.updateRenderState({layers: [layer, ...(this.overlay?.layers ?? [])]});
        destroyLayer(this.layer);
        this.layer = layer;
        this.layerSize = size;
        this.layerType = description.type;
        this.quadSize = description.type === 'quad' ? description.options : null;
        ++this.screenRevision;
        void this.addOverlay();
      } catch (error) {
        destroyLayer(layer);
        void this.end(`Не удалось создать слой видео для VR: ${error.message}`);
      }
    }

    async end(message) {
      ++this.generation;
      this.pending = false;
      const session = this.session;
      if (!session || this.ending) return;
      this.ending = true;
      this.endMessage = message;
      // Stop feeding the immersive video surface before asking the browser to
      // close it. Pause leaves the inline player's source and position intact.
      if (this.media) this.video.pause();
      if (this.frameRequest !== null) session.cancelAnimationFrame(this.frameRequest);
      this.stopPresentationMeasurement();
      if (this.layer) {
        try { session.updateRenderState({layers: []}); }
        catch { /* The headset may already be closing the session. */ }
        destroyLayer(this.layer);
        this.layer = null;
      }
      try { await session.end(); }
      catch (error) { if (!message && error.name !== 'InvalidStateError') this.endMessage = error.message; }
      finally { this.cleanup(session); }
    }
    cleanup(session) {
      if (this.session !== session) return;
      root.clearTimeout(this.firstFrameTimer);
      const message = this.endMessage;
      this.stopPresentationMeasurement();
      if (!this.ending && this.media) this.video.pause();
      destroyLayer(this.layer);
      this.overlay?.destroy();
      this.overlay = null; this.overlaySession = null;
      this.overlayFailed = false;
      this.panoramaMenuPose = null; this.needsMenuPose = false;
      this.session = null; this.binding = null; this.space = null; this.layer = null; this.pose = null;
      this.quadSize = null; this.screenTime = null; this.subtitleStickPressed = false;
      this.firstFrameTimer = null; this.frameRequest = null; this.layerSize = null; this.layerType = null; this.endMessage = null;
      this.frameWindow = null; this.frameTiming = null;
      this.requestedRefreshRate = null;
      this.active = false; this.ending = false; this.pending = false;
      this.onState(message ? 'error' : 'ended', message);
    }

    stopPresentationMeasurement() {
      this.videoFrameNumber = null;
      if (this.videoFrameRequest !== null) this.video.cancelVideoFrameCallback(this.videoFrameRequest);
      this.videoFrameRequest = null;
      this.presentationWindow = null;
      this.presentationTiming = null;
    }
  }
  root.QuestDropVR = {VRPlayer, layerDescription};
})(globalThis);
