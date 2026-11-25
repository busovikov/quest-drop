/* A real immersive player: the XR compositor receives explicit per-eye layout
   and projection. No browser-specific fullscreen menu is required. */
'use strict';
(function (root) {
  const layouts = {mono: 'mono', sbs: 'stereo-left-right', tb: 'stereo-top-bottom'};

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
    const eyeWidth = width / (stereo === 'sbs' ? 2 : 1);
    const eyeHeight = height / (stereo === 'tb' ? 2 : 1);
    return {type: 'quad', options: {layout, width: 3.2, height: 3.2 * eyeHeight / eyeWidth}};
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
      this.pose = null;
      this.needsCenter = true;
      this.pending = false;
      this.generation = 0;
      this.lastFrame = this.frame.bind(this);
      this.video.addEventListener('loadedmetadata', () => this.rebuild());
      this.video.addEventListener('resize', () => this.rebuild());
    }

    async availability() {
      if (!root.isSecureContext) return {supported: false, reason: 'https'};
      if (!root.navigator.xr || !root.XRMediaBinding) return {supported: false, reason: 'device'};
      try { return {supported: await root.navigator.xr.isSessionSupported('immersive-vr'), reason: 'device'}; }
      catch { return {supported: false, reason: 'device'}; }
    }

    setMedia(media) {
      this.media = media;
      this.pose = null;
      this.needsCenter = true;
      if (!media) { void this.end(); return; }
      // Remove the previous video layer while a new source is loading. The
      // loadedmetadata event will build a layer with the new dimensions.
      if (this.session) this.session.updateRenderState({layers: []});
      this.layer = null;
    }

    async enter() {
      if (this.session || this.pending || !this.media) return;
      if (!root.isSecureContext || !root.navigator.xr || !root.XRMediaBinding)
        throw new Error('Для VR откройте HTTPS-адрес в браузере самого Quest.');
      if (!this.video.videoWidth) throw new Error('Дождитесь загрузки видео и нажмите «Смотреть в VR» ещё раз.');
      this.pending = true;
      const generation = ++this.generation;
      let session;
      try {
        // Both calls happen before the first await, inside the button gesture.
        const requested = root.navigator.xr.requestSession('immersive-vr', {requiredFeatures: ['local', 'layers']});
        const playback = this.video.play().then(() => null, error => error);
        session = await requested;
        if (generation !== this.generation || !this.media) { await session.end(); return; }
        this.session = session;
        session.addEventListener('end', () => this.cleanup(session));
        this.space = await session.requestReferenceSpace('local');
        if (this.session !== session) return;
        this.binding = new root.XRMediaBinding(session);
        this.needsCenter = true;
        session.addEventListener('select', () => {
          if (this.video.paused) this.video.play().catch(error => this.onState('error', error.message));
          else this.video.pause();
        });
        session.addEventListener('squeeze', () => { this.needsCenter = true; });
        session.requestAnimationFrame(this.lastFrame);
        this.onState('active');
        const error = await playback;
        if (error && error.name !== 'AbortError') this.onState('error', 'VR открыт. Нажмите триггер, чтобы запустить видео.');
      } catch (error) {
        if (session) { try { await session.end(); } catch {} this.cleanup(session); }
        if (error.name === 'NotSupportedError') throw new Error('Этот браузер не поддерживает WebXR Media Layers. Откройте страницу в обновлённом Meta Quest Browser.');
        if (error.name === 'NotAllowedError' || error.name === 'SecurityError') throw new Error('Браузер не разрешил вход в VR. Откройте HTTPS-страницу в Quest и разрешите VR-сеанс.');
        throw error;
      } finally { this.pending = false; }
    }

    frame(time, frame) {
      const session = this.session;
      if (!session || frame.session !== session) return;
      session.requestAnimationFrame(this.lastFrame);
      if (this.needsCenter && this.space) {
        const pose = frame.getViewerPose(this.space);
        if (pose) {
          const matrix = pose.transform.matrix;
          this.pose = {position: pose.transform.position, yaw: Math.atan2(matrix[8], matrix[10])};
          this.needsCenter = false;
          this.rebuild();
        }
      }
    }

    rebuild() {
      if (!this.session || !this.binding || !this.space || !this.media || !this.pose || !this.video.videoWidth) return;
      try {
        const description = layerDescription(this.media, this.video.videoWidth, this.video.videoHeight);
        const yaw = this.pose.yaw;
        const p = this.pose.position;
        const distance = description.type === 'quad' ? 3 : 0;
        const transform = new root.XRRigidTransform(
          {x: p.x - Math.sin(yaw) * distance, y: p.y, z: p.z - Math.cos(yaw) * distance},
          {x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2)});
        const options = {...description.options, space: this.space, transform};
        const layer = description.type === 'quad'
          ? this.binding.createQuadLayer(this.video, options)
          : this.binding.createEquirectLayer(this.video, options);
        this.session.updateRenderState({layers: [layer]});
        this.layer = layer;
      } catch (error) {
        this.onState('error', `Не удалось создать стереослой: ${error.message}`);
        void this.end();
      }
    }

    async end() {
      ++this.generation;
      const session = this.session;
      if (session) {
        try { await session.end(); }
        catch (error) { if (error.name !== 'InvalidStateError') this.onState('error', error.message); }
        finally { this.cleanup(session); }
      }
    }
    cleanup(session) {
      if (this.session !== session) return;
      this.session = null; this.binding = null; this.space = null; this.layer = null; this.pose = null;
      this.onState('ended');
    }
  }
  root.QuestDropVR = {VRPlayer, layerDescription};
})(globalThis);
