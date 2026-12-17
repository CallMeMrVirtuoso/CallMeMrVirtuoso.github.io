/* GPU Star Cluster host code.
   Loads sim.wgsl, builds the compute and draw pipelines, and submits one
   frame at a time. Binding numbers match the @binding attributes in sim.wgsl. */
(function () {
  'use strict';

  const GRID = 192;
  const MAX = 262144;
  const WORKGROUP = 256;
  const BLUR_PASSES = 5;
  const PARAM_BYTES = 96;
  const CELLS = GRID * GRID;

  const $ = (id) => document.getElementById(id);
  const canvas = $('view');
  const fallback = $('fallback');
  const gpuError = $('gpu-error');
  const stage = $('stage');
  const form = $('controls');
  const playBtn = $('play');

  const ui = {
    preset: $('preset'),
    count: $('count'),
    gravity: $('gravity'),
    central: $('central'),
    swirl: $('swirl'),
    drag: $('drag'),
    trail: $('trail'),
    size: $('size'),
    pointer: $('pointer'),
    countVal: $('count-val'),
    gravityVal: $('gravity-val'),
    centralVal: $('central-val'),
    swirlVal: $('swirl-val'),
    dragVal: $('drag-val'),
    trailVal: $('trail-val'),
    sizeVal: $('size-val'),
    pointerVal: $('pointer-val'),
    seed: $('seed'),
    fps: $('hud-fps'),
    gpu: $('hud-gpu'),
    stars: $('hud-count'),
    speed: $('hud-speed'),
    device: $('device-line'),
    motion: $('motion-note'),
  };

  let mode = 0;
  let seed = 884422;
  let paused = false;
  let stepOnce = false;
  let needsInit = true;
  let needsClear = true;
  let pointing = false;
  let repel = false;
  let mouseX = 0;
  let mouseY = 0;
  let alive = true;
  let raf = 0;

  function num(el) { return Number(el.value); }

  function syncLabels() {
    ui.countVal.textContent = num(ui.count).toLocaleString();
    ui.gravityVal.textContent = num(ui.gravity).toFixed(2);
    ui.centralVal.textContent = num(ui.central).toFixed(2);
    ui.swirlVal.textContent = num(ui.swirl).toFixed(2);
    ui.dragVal.textContent = num(ui.drag).toFixed(2);
    ui.trailVal.textContent = num(ui.trail).toFixed(2);
    ui.sizeVal.textContent = `${num(ui.size).toFixed(1)} px`;
    ui.pointerVal.textContent = num(ui.pointer).toFixed(3);
    ui.seed.textContent = String(seed);
    ui.stars.textContent = `${num(ui.count).toLocaleString()} stars`;
  }

  function setPlayLabel() {
    playBtn.textContent = paused ? 'Play' : 'Pause';
    playBtn.setAttribute('aria-pressed', String(!paused));
  }

  function showFallback(html) {
    fallback.hidden = false;
    fallback.innerHTML = html;
    stage.hidden = true;
    form.setAttribute('disabled', '');
    form.inert = true;
  }

  function showGpuError(message) {
    gpuError.hidden = false;
    gpuError.textContent = message;
  }

  for (const el of form.querySelectorAll('input')) {
    el.addEventListener('input', syncLabels);
  }
  ui.preset.addEventListener('change', () => {
    mode = Number(ui.preset.value);
    requestReset();
  });
  playBtn.addEventListener('click', () => {
    paused = !paused;
    setPlayLabel();
  });
  $('step').addEventListener('click', () => {
    paused = true;
    stepOnce = true;
    setPlayLabel();
  });
  $('reset').addEventListener('click', requestReset);
  $('random').addEventListener('click', () => {
    seed = Math.floor(Math.random() * 1e9) >>> 0;
    requestReset();
    syncLabels();
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('pointerdown', (e) => {
    pointing = true;
    repel = e.button === 2 || e.shiftKey;
    canvas.setPointerCapture(e.pointerId);
    placePointer(e);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pointing) return;
    repel = (e.buttons & 2) !== 0 || e.shiftKey;
    placePointer(e);
  });
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  function endPointer() { pointing = false; }

  function requestReset() {
    needsInit = true;
    needsClear = true;
  }

  function placePointer(e) {
    const rect = canvas.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = 1 - ((e.clientY - rect.top) / rect.height) * 2;
    const aspect = canvas.width / Math.max(1, canvas.height);
    mouseX = nx * aspect;
    mouseY = ny;
  }

  window.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
    if (e.code === 'Space') {
      e.preventDefault();
      paused = !paused;
      setPlayLabel();
    } else if (e.code === 'KeyR') {
      requestReset();
    }
  });

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    paused = true;
    ui.motion.hidden = false;
    setPlayLabel();
  }
  syncLabels();
  setPlayLabel();

  function gpuLabel(adapter) {
    const info = adapter.info || {};
    const parts = [info.description, info.vendor, info.architecture, info.device].filter(Boolean);
    return parts[0] || parts.slice(1).join(' · ') || 'WebGPU adapter';
  }

  async function main() {
    if (!navigator.gpu) {
      showFallback(
        '<b>This browser does not have WebGPU.</b> The star cluster is a compute shader, so it cannot start here. ' +
        'Current Chrome and Edge run it, and so does Safari 18 or newer. Firefox still hides WebGPU behind a preference. ' +
        'There is no second, CPU-drawn version of this view.'
      );
      return;
    }

    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
      showFallback(
        '<b>No WebGPU adapter was found.</b> This browser knows about WebGPU, but it did not hand back a GPU, ' +
        'so the simulation cannot start. That is common on a remote machine with no usable graphics device. ' +
        'There is no second, CPU-drawn version of this view.'
      );
      return;
    }

    const features = [];
    if (adapter.features.has('timestamp-query')) features.push('timestamp-query');
    const device = await adapter.requestDevice({ requiredFeatures: features });
    const supportsTs = device.features.has('timestamp-query');

    device.lost.then((info) => {
      alive = false;
      showFallback(`<b>The WebGPU device was lost.</b> ${info.message || 'Reload the page to try again.'}`);
    });
    device.addEventListener('uncapturederror', (event) => {
      const message = (event.error && event.error.message) || 'WebGPU validation error';
      console.error(message);
      if (!alive) return;
      alive = false;
      showGpuError(message);
    });

    ui.device.textContent = supportsTs
      ? `${gpuLabel(adapter)} · timestamp queries on`
      : `${gpuLabel(adapter)} · frame rate only (this GPU did not enable timestamp queries)`;

    const shaderURL = new URL('sim.wgsl', window.location.href);
    const shaderRes = await fetch(shaderURL);
    if (!shaderRes.ok) throw new Error(`Could not load sim.wgsl (HTTP ${shaderRes.status}).`);
    const code = await shaderRes.text();
    const module = device.createShaderModule({ label: 'sim.wgsl', code });
    const compiled = await module.getCompilationInfo();
    const errors = compiled.messages.filter((m) => m.type === 'error');
    if (errors.length) {
      throw new Error(errors.map((m) => `sim.wgsl:${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
    }
    for (const msg of compiled.messages) {
      if (msg.type !== 'error') console.warn(`sim.wgsl:${msg.lineNum} ${msg.message}`);
    }

    const format = navigator.gpu.getPreferredCanvasFormat();
    const context = canvas.getContext('webgpu');
    context.configure({ device, format, alphaMode: 'opaque' });

    const paramData = new ArrayBuffer(PARAM_BYTES);
    const paramU = new Uint32Array(paramData);
    const paramF = new Float32Array(paramData);
    const paramBuf = device.createBuffer({
      label: 'params',
      size: PARAM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const particleBuf = device.createBuffer({
      label: 'particles',
      size: MAX * 16,
      usage: GPUBufferUsage.STORAGE,
    });
    const densityBuf = device.createBuffer({
      label: 'density',
      size: CELLS * 4,
      usage: GPUBufferUsage.STORAGE,
    });
    const fieldA = device.createBuffer({ label: 'fieldA', size: CELLS * 4, usage: GPUBufferUsage.STORAGE });
    const fieldB = device.createBuffer({ label: 'fieldB', size: CELLS * 4, usage: GPUBufferUsage.STORAGE });
    const partials = device.createBuffer({
      label: 'partials',
      size: Math.ceil(MAX / WORKGROUP) * 4,
      usage: GPUBufferUsage.STORAGE,
    });
    const energyBuf = device.createBuffer({
      label: 'energy',
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });

    const uniform = (visibility) => ({ binding: 0, visibility, buffer: { type: 'uniform' } });
    const storage = (binding, visibility, readOnly) => ({
      binding,
      visibility,
      buffer: { type: readOnly ? 'read-only-storage' : 'storage' },
    });
    const tex = (binding) => ({
      binding,
      visibility: GPUShaderStage.FRAGMENT,
      texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
    });

    function layout(entries) {
      return device.createBindGroupLayout({ entries });
    }
    function bind(bgl, entries) {
      return device.createBindGroup({ layout: bgl, entries });
    }

    const C = GPUShaderStage.COMPUTE;
    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;

    const layouts = {
      clear: layout([uniform(C), storage(2, C, false)]),
      bin: layout([uniform(C), storage(1, C, false), storage(2, C, false)]),
      convert: layout([uniform(C), storage(2, C, false), storage(3, C, false)]),
      blur: layout([uniform(C), storage(3, C, false), storage(4, C, false)]),
      integrate: layout([uniform(C), storage(1, C, false), storage(3, C, false)]),
      init: layout([uniform(C), storage(1, C, false)]),
      reduce1: layout([uniform(C), storage(1, C, false), storage(5, C, false)]),
      reduce2: layout([uniform(C), storage(5, C, false), storage(6, C, false)]),
      draw: layout([uniform(VF), storage(9, GPUShaderStage.VERTEX, true)]),
      fade: layout([uniform(GPUShaderStage.FRAGMENT), tex(7)]),
      present: layout([tex(8)]),
    };

    const buf = (binding, buffer) => ({ binding, resource: { buffer } });
    const groups = {
      clear: bind(layouts.clear, [buf(0, paramBuf), buf(2, densityBuf)]),
      bin: bind(layouts.bin, [buf(0, paramBuf), buf(1, particleBuf), buf(2, densityBuf)]),
      convert: bind(layouts.convert, [buf(0, paramBuf), buf(2, densityBuf), buf(3, fieldA)]),
      blur: bind(layouts.blur, [buf(0, paramBuf), buf(3, fieldA), buf(4, fieldB)]),
      integrate: bind(layouts.integrate, [buf(0, paramBuf), buf(1, particleBuf), buf(3, fieldA)]),
      init: bind(layouts.init, [buf(0, paramBuf), buf(1, particleBuf)]),
      reduce1: bind(layouts.reduce1, [buf(0, paramBuf), buf(1, particleBuf), buf(5, partials)]),
      reduce2: bind(layouts.reduce2, [buf(0, paramBuf), buf(5, partials), buf(6, energyBuf)]),
      draw: bind(layouts.draw, [buf(0, paramBuf), buf(9, particleBuf)]),
    };

    async function computePipe(name, bgl) {
      return device.createComputePipelineAsync({
        label: name,
        layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        compute: { module, entryPoint: name },
      });
    }

    const additive = {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    };
    const [pipeClear, pipeBin, pipeConvert, pipeBlurH, pipeBlurV, pipeIntegrate, pipeInit, pipeReduce1, pipeReduce2, pipeDraw, pipeFade, pipePresent] = await Promise.all([
      computePipe('clear_density', layouts.clear),
      computePipe('bin_particles', layouts.bin),
      computePipe('density_to_field', layouts.convert),
      computePipe('blur_h', layouts.blur),
      computePipe('blur_v', layouts.blur),
      computePipe('integrate', layouts.integrate),
      computePipe('init_particles', layouts.init),
      computePipe('reduce_ke', layouts.reduce1),
      computePipe('reduce_sum', layouts.reduce2),
      device.createRenderPipelineAsync({
        label: 'particles',
        layout: device.createPipelineLayout({ bindGroupLayouts: [layouts.draw] }),
        vertex: { module, entryPoint: 'vs_particle' },
        fragment: { module, entryPoint: 'fs_particle', targets: [{ format: 'rgba16float', blend: additive }] },
        primitive: { topology: 'triangle-list' },
      }),
      device.createRenderPipelineAsync({
        label: 'fade',
        layout: device.createPipelineLayout({ bindGroupLayouts: [layouts.fade] }),
        vertex: { module, entryPoint: 'vs_full' },
        fragment: { module, entryPoint: 'fs_fade', targets: [{ format: 'rgba16float' }] },
        primitive: { topology: 'triangle-list' },
      }),
      device.createRenderPipelineAsync({
        label: 'present',
        layout: device.createPipelineLayout({ bindGroupLayouts: [layouts.present] }),
        vertex: { module, entryPoint: 'vs_full' },
        fragment: { module, entryPoint: 'fs_present', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      }),
    ]);

    let targets = null;
    let fadeBG = null;
    let presentBG = null;
    let ping = 0;
    let targetW = 0;
    let targetH = 0;

    function makeTarget(w, h) {
      return device.createTexture({
        size: [w, h],
        format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
    }

    function rebuildTargets(w, h) {
      const next = [makeTarget(w, h), makeTarget(w, h)];
      const views = next.map((t) => t.createView());
      const nextFade = views.map((view) => bind(layouts.fade, [
        buf(0, paramBuf),
        { binding: 7, resource: view },
      ]));
      const nextPresent = views.map((view) => bind(layouts.present, [
        { binding: 8, resource: view },
      ]));
      const old = targets;
      targets = next;
      fadeBG = nextFade;
      presentBG = nextPresent;
      targetW = w;
      targetH = h;
      ping = 0;
      const encoder = device.createCommandEncoder();
      for (const texture of next) {
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: texture.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          }],
        });
        pass.end();
      }
      device.queue.submit([encoder.finish()]);
      if (old) {
        device.queue.onSubmittedWorkDone().then(() => old.forEach((t) => t.destroy()));
      }
    }

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      let w = Math.max(2, Math.floor(canvas.clientWidth * dpr));
      let h = Math.max(2, Math.floor(canvas.clientHeight * dpr));
      const cap = 1600;
      const scale = Math.min(1, cap / Math.max(w, h));
      w = Math.max(2, Math.floor(w * scale));
      h = Math.max(2, Math.floor(h * scale));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      if (!targets || w !== targetW || h !== targetH) rebuildTargets(w, h);
      return w / h;
    }

    let querySet = null;
    let resolveBuf = null;
    let tsStaging = null;
    const tsFree = [true, true];
    let tsSlot = 0;
    if (supportsTs) {
      querySet = device.createQuerySet({ type: 'timestamp', count: 2 });
      resolveBuf = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      tsStaging = [0, 1].map(() => device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }));
    }

    const energyStaging = [0, 1].map(() => device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    }));
    const energyFree = [true, true];
    let energySlot = 0;
    function writeParams(dt, aspect) {
      const count = num(ui.count);
      paramU[0] = count;
      paramU[1] = GRID;
      paramU[2] = mode;
      paramU[3] = seed >>> 0;
      paramF[4] = dt;
      paramF[5] = num(ui.gravity);
      paramF[6] = num(ui.drag);
      paramF[7] = num(ui.central);
      paramF[8] = num(ui.swirl);
      const mag = pointing ? num(ui.pointer) : 0;
      paramF[9] = repel ? -mag : mag;
      paramF[10] = aspect;
      paramF[11] = num(ui.size);
      paramF[12] = mouseX;
      paramF[13] = mouseY;
      paramF[14] = canvas.width;
      paramF[15] = canvas.height;
      paramF[16] = 0.85;
      paramF[17] = 2.4;
      // Slider is the keep-factor at 60 fps. Scale it so trail length stays
      // about the same when the frame time changes.
      paramF[18] = Math.pow(num(ui.trail), Math.min(3, dt * 60));
      paramU[19] = MAX;
      paramU[20] = Math.ceil(count / WORKGROUP);
      device.queue.writeBuffer(paramBuf, 0, paramData);
    }

    function dispatch(pass, pipeline, group, n) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(n / WORKGROUP));
    }

    let fps = 0;
    let last = performance.now();

    function frame(now) {
      if (!alive) return;
      raf = requestAnimationFrame(frame);
      const dtMs = Math.min(100, now - last);
      last = now;
      if (dtMs > 0) {
        const inst = 1000 / dtMs;
        fps = fps ? fps * 0.85 + inst * 0.15 : inst;
      }
      const run = !paused || stepOnce || needsInit;
      if (!run) return;

      const aspect = resize();
      const dt = stepOnce || needsInit ? 1 / 60 : Math.min(0.033, Math.max(0.001, dtMs / 1000));
      stepOnce = false;
      writeParams(dt, aspect);
      syncLabels();

      const history = ping;
      const current = 1 - ping;
      const useTs = supportsTs && tsFree[tsSlot];
      const useEnergy = energyFree[energySlot];
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass(useTs ? {
        timestampWrites: {
          querySet,
          beginningOfPassWriteIndex: 0,
          endOfPassWriteIndex: 1,
        },
      } : {});

      if (needsInit) {
        dispatch(pass, pipeInit, groups.init, MAX);
        needsInit = false;
      }
      dispatch(pass, pipeClear, groups.clear, CELLS);
      dispatch(pass, pipeBin, groups.bin, num(ui.count));
      dispatch(pass, pipeConvert, groups.convert, CELLS);
      for (let i = 0; i < BLUR_PASSES; i++) {
        dispatch(pass, pipeBlurH, groups.blur, CELLS);
        dispatch(pass, pipeBlurV, groups.blur, CELLS);
      }
      dispatch(pass, pipeIntegrate, groups.integrate, num(ui.count));
      dispatch(pass, pipeReduce1, groups.reduce1, num(ui.count));
      pass.setPipeline(pipeReduce2);
      pass.setBindGroup(0, groups.reduce2);
      pass.dispatchWorkgroups(1);
      pass.end();

      const fadePass = encoder.beginRenderPass({
        colorAttachments: [{
          view: targets[current].createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        }],
      });
      if (!needsClear) {
        fadePass.setPipeline(pipeFade);
        fadePass.setBindGroup(0, fadeBG[history]);
        fadePass.draw(3);
      }
      needsClear = false;
      fadePass.end();

      const drawPass = encoder.beginRenderPass({
        colorAttachments: [{
          view: targets[current].createView(),
          loadOp: 'load',
          storeOp: 'store',
        }],
      });
      drawPass.setPipeline(pipeDraw);
      drawPass.setBindGroup(0, groups.draw);
      drawPass.draw(6, num(ui.count));
      drawPass.end();

      const presentPass = encoder.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0.055, g: 0.047, b: 0.122, a: 1 },
        }],
      });
      presentPass.setPipeline(pipePresent);
      presentPass.setBindGroup(0, presentBG[current]);
      presentPass.draw(3);
      presentPass.end();

      if (useTs) {
        const slot = tsSlot;
        encoder.resolveQuerySet(querySet, 0, 2, resolveBuf, 0);
        encoder.copyBufferToBuffer(resolveBuf, 0, tsStaging[slot], 0, 16);
        tsFree[slot] = false;
        tsSlot = 1 - tsSlot;
        device.queue.submit([encoder.finish()]);
        tsStaging[slot].mapAsync(GPUMapMode.READ).then(() => {
          const stamps = new BigUint64Array(tsStaging[slot].getMappedRange());
          const ms = Number(stamps[1] - stamps[0]) / 1e6;
          tsStaging[slot].unmap();
          tsFree[slot] = true;
          if (Number.isFinite(ms) && ms >= 0) ui.gpu.textContent = `GPU ${ms.toFixed(2)} ms`;
        }).catch(() => { tsFree[slot] = true; });
      } else {
        device.queue.submit([encoder.finish()]);
      }

      if (useEnergy) {
        const slot = energySlot;
        const copy = device.createCommandEncoder();
        copy.copyBufferToBuffer(energyBuf, 0, energyStaging[slot], 0, 4);
        energyFree[slot] = false;
        energySlot = 1 - energySlot;
        device.queue.submit([copy.finish()]);
        energyStaging[slot].mapAsync(GPUMapMode.READ).then(() => {
          const ke = new Float32Array(energyStaging[slot].getMappedRange())[0];
          energyStaging[slot].unmap();
          energyFree[slot] = true;
          const mean = Math.sqrt(Math.max(0, ke) / Math.max(1, num(ui.count)));
          if (Number.isFinite(mean)) ui.speed.textContent = `${mean.toFixed(3)} mean speed`;
        }).catch(() => { energyFree[slot] = true; });
      }

      ping = current;
      ui.fps.textContent = `${Math.round(fps)} fps`;
      if (!supportsTs) ui.gpu.textContent = 'GPU n/a';
    }

    requestAnimationFrame(frame);
  }

  main().catch((err) => {
    console.error(err);
    fallback.hidden = false;
    const title = document.createElement('b');
    title.textContent = 'The simulation could not start. ';
    fallback.replaceChildren(title, document.createTextNode(String(err && err.message ? err.message : err)));
    stage.hidden = true;
  });
})();
