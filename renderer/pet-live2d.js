'use strict';
/*
 * TokenPulse 轻量原生 WebGL Live2D（Cubism 4/5 .model3.json）渲染与驱动引擎。
 *
 * - 零第三方 npm 依赖，直接驱动用户本地导入的 Live2DCubismCore（live2dcubismcore.min.js）；
 * - 支持 ArtMesh 动态变形、离屏单 FBO 裁切遮罩（含反相遮罩）、Normal / Additive / Multiplicative 混合、
 *   双面剔除、Cubism 4.2/5 multiplyColor & screenColor；
 * - 内置标准头眼呼吸追踪、自动眨眼（含双连眨）、BongoCat 与扩展键鼠参数映射、自定义 paramMap、
 *   .physics3.json 钟摆物理、.exp3.json 表情淡入淡出、.motion3.json 曲线动作与 .pose3.json 部件互斥；
 * - 支持 frontParts 双通道拆分（后层 → TokenPulse 内置键鼠 → 前景连续弯曲双臂），单 WebGL 上下文零额外显存。
 */
((root) => {
  const LW = 288;
  const LH = 224;
  const TAP_MS = 145;
  const MOUSE_IDLE_MS = 1100;

  const DEFAULT_PARAM_MAP = {
    angleX: ['ParamAngleX', 'PARAM_ANGLE_X'],
    angleY: ['ParamAngleY', 'PARAM_ANGLE_Y'],
    angleZ: ['ParamAngleZ', 'PARAM_ANGLE_Z'],
    bodyX: ['ParamBodyAngleX', 'PARAM_BODY_ANGLE_X'],
    bodyY: ['ParamBodyAngleY', 'PARAM_BODY_ANGLE_Y'],
    bodyZ: ['ParamBodyAngleZ', 'PARAM_BODY_ANGLE_Z'],
    eyeX: ['ParamEyeBallX', 'PARAM_EYE_BALL_X'],
    eyeY: ['ParamEyeBallY', 'PARAM_EYE_BALL_Y'],
    eyeLOpen: ['ParamEyeLOpen', 'PARAM_EYE_L_OPEN'],
    eyeROpen: ['ParamEyeROpen', 'PARAM_EYE_R_OPEN'],
    breath: ['ParamBreath', 'PARAM_BREATH'],
    leftHandDown: ['CatParamLeftHandDown', 'ParamLeftHandDown', 'ParamHandL'],
    rightHandDown: ['CatParamRightHandDown', 'ParamRightHandDown', 'ParamHandR'],
    leftHandX: ['ParamLeftHandX', 'CatParamLeftHandX'],
    leftHandY: ['ParamLeftHandY', 'CatParamLeftHandY'],
    rightHandX: ['ParamRightHandX', 'CatParamRightHandX'],
    rightHandY: ['ParamRightHandY', 'CatParamRightHandY'],
    mouseX: ['ParamMouseX', 'CatParamMouseX'],
    mouseY: ['ParamMouseY', 'CatParamMouseY'],
    mouseLeft: ['ParamMouseLeftDown', 'CatParamLClick', 'ParamMouseLeftClick'],
    mouseRight: ['ParamMouseRightDown', 'CatParamRClick', 'ParamMouseRightClick'],
    mouseActive: ['ParamMouseActive', 'ParamHandRMode'],
    privacy: ['ParamPrivacy', 'ParamCoverEyes'],
  };

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const damp = (cur, target, dt, tau) => (tau <= 0 ? target : lerp(cur, target, 1 - Math.exp(-dt / tau)));
  const radToDeg = (r) => (r * 180) / Math.PI;
  const degToRad = (d) => (d * Math.PI) / 180;

  /** 将 [-1, 1] 归一化值映射到参数自身的 [min, max] 区间（自动适配 -30..30、-1..1、0..1）。 */
  function mapSignedParam(norm, min, max, def) {
    const n = clamp(norm, -1, 1);
    if (min < 0 && max > 0) {
      const center = clamp(def, min, max);
      return n < 0 ? center + n * (center - min) : center + n * (max - center);
    }
    return min + (n * 0.5 + 0.5) * (max - min);
  }

  /** 将 [0, 1] 归一化值映射到参数自身的 [min, max] 区间。 */
  function mapUnitParam(u, min, max) {
    return min + clamp(u, 0, 1) * (max - min);
  }

  /** 判断当前 Live2D 模型是否应隐藏 TokenPulse 内置键鼠（仍保留键帽飘字与 AI 忙碌微标）。 */
  function shouldHideBuiltInDesk(config, paramIds, petDesk) {
    if (!config) return false;
    if (config.hideDesk === true) return true;
    if (config.hideDesk === false) return false;
    if (Array.isArray(config.frontParts) && config.frontParts.length > 0) return false;
    if (petDesk && (petDesk.offsetY != null || petDesk.scale != null)) return false;
    if (!Array.isArray(paramIds)) return false;
    return paramIds.includes('CatParamLeftHandDown') || paramIds.includes('CatParamRightHandDown');
  }

  /** 按前缀通配（结尾 *）或精确 ID 匹配前景 Part / Drawable，返回布尔掩码。 */
  function buildFrontMask(model, patterns) {
    const drawables = model?.drawables;
    if (!drawables || !drawables.count || !Array.isArray(patterns) || !patterns.length) return null;
    const matchOne = (id) => {
      if (typeof id !== 'string' || !id) return false;
      for (let i = 0; i < patterns.length; i++) {
        const p = patterns[i];
        if (!p) continue;
        if (p.endsWith('*')) {
          if (id.startsWith(p.slice(0, -1))) return true;
        } else if (id === p) {
          return true;
        }
      }
      return false;
    };
    const parts = model.parts;
    const partMatch = new Uint8Array(parts?.count || 0);
    if (parts?.count && parts.ids) {
      for (let p = 0; p < parts.count; p++) {
        if (matchOne(parts.ids[p])) partMatch[p] = 1;
      }
      if (parts.parentIndices) {
        for (let p = 0; p < parts.count; p++) {
          let cur = p;
          let guard = 0;
          while (cur >= 0 && cur < parts.count && guard++ < 64) {
            if (partMatch[cur]) { partMatch[p] = 1; break; }
            cur = parts.parentIndices[cur];
          }
        }
      }
    }
    const mask = new Uint8Array(drawables.count);
    let any = false;
    for (let i = 0; i < drawables.count; i++) {
      const idHit = drawables.ids && matchOne(drawables.ids[i]);
      const pIdx = drawables.parentPartIndices ? drawables.parentPartIndices[i] : -1;
      const partHit = pIdx >= 0 && pIdx < partMatch.length && partMatch[pIdx] === 1;
      if (idHit || partHit) { mask[i] = 1; any = true; }
    }
    return any ? mask : null;
  }

  /* ---------- .motion3.json 曲线求值 ---------- */

  function solveCubicBezierY(time, t0, v0, c1t, c1v, c2t, c2v, t1, v1) {
    const span = t1 - t0;
    if (span <= 1e-6) return v1;
    let u = clamp((time - t0) / span, 0, 1);
    for (let iter = 0; iter < 5; iter++) {
      const m = 1 - u;
      const x = m * m * m * t0 + 3 * m * m * u * c1t + 3 * m * u * u * c2t + u * u * u * t1;
      const dx = 3 * m * m * (c1t - t0) + 6 * m * u * (c2t - c1t) + 3 * u * u * (t1 - c2t);
      const err = x - time;
      if (Math.abs(err) < 1e-5 || Math.abs(dx) < 1e-6) break;
      u = clamp(u - err / dx, 0, 1);
    }
    const m = 1 - u;
    return m * m * m * v0 + 3 * m * m * u * c1v + 3 * m * u * u * c2v + u * u * u * v1;
  }

  function evalMotionCurve(segments, time) {
    if (!Array.isArray(segments) || segments.length < 2) return 0;
    let t0 = segments[0];
    let v0 = segments[1];
    if (time <= t0) return v0;
    let i = 2;
    while (i < segments.length) {
      const type = segments[i];
      if (type === 0 && i + 2 < segments.length) {
        const t1 = segments[i + 1], v1 = segments[i + 2];
        if (time <= t1) return t1 === t0 ? v1 : lerp(v0, v1, (time - t0) / (t1 - t0));
        t0 = t1; v0 = v1; i += 3;
      } else if (type === 1 && i + 6 < segments.length) {
        const c1t = segments[i + 1], c1v = segments[i + 2];
        const c2t = segments[i + 3], c2v = segments[i + 4];
        const t1 = segments[i + 5], v1 = segments[i + 6];
        if (time <= t1) return solveCubicBezierY(time, t0, v0, c1t, c1v, c2t, c2v, t1, v1);
        t0 = t1; v0 = v1; i += 7;
      } else if (type === 2 && i + 2 < segments.length) {
        const t1 = segments[i + 1], v1 = segments[i + 2];
        if (time < t1) return v0;
        t0 = t1; v0 = v1; i += 3;
      } else if (type === 3 && i + 2 < segments.length) {
        const t1 = segments[i + 1], v1 = segments[i + 2];
        if (time <= t1) return time > t0 ? v1 : v0;
        t0 = t1; v0 = v1; i += 3;
      } else {
        break;
      }
    }
    return v0;
  }

  /* ---------- .physics3.json 钟摆物理 ---------- */

  function normalizePhysicsVal(val, min, max, def, nMin, nMax, nDef, reflect) {
    const v = clamp(val, min, max) - def;
    let out = nDef;
    if (v > 0 && max > def) out = nDef + (v / (max - def)) * (nMax - nDef);
    else if (v < 0 && def > min) out = nDef + (v / (def - min)) * (nDef - nMin);
    return reflect ? (nMax + nMin) - out : out;
  }

  function dirToRad(fromX, fromY, toX, toY) {
    let r = Math.atan2(toY, toX) - Math.atan2(fromY, fromX);
    while (r > Math.PI) r -= Math.PI * 2;
    while (r < -Math.PI) r += Math.PI * 2;
    return r;
  }

  class PhysicsRig {
    constructor(json, paramIndex) {
      this.rigs = [];
      const grav = json?.Meta?.EffectiveForces?.Gravity;
      const wind = json?.Meta?.EffectiveForces?.Wind;
      // Cubism .physics3.json 的 Gravity/Wind 使用 Y 朝上坐标系（默认 {0, -1}），
      // 而 Vertices[].Position 向下延伸为 +Y（如 (0,0) -> (0,10) -> (0,100)），必须对 Y 取反。
      const rawGx = Number.isFinite(grav?.X) ? grav.X : 0;
      const rawGy = Number.isFinite(grav?.Y) ? grav.Y : -1;
      const gLen = Math.hypot(rawGx, rawGy) || 1;
      this.gx = rawGx / gLen;
      this.gy = -rawGy / gLen;
      this.wx = Number.isFinite(wind?.X) ? wind.X : 0;
      this.wy = Number.isFinite(wind?.Y) ? -wind.Y : 0;
      const fps = Number(json?.Meta?.Fps);
      this.fixedDt = Number.isFinite(fps) && fps >= 15 && fps <= 120 ? (1 / fps) : (1 / 30);
      this.airResistance = 5.0;
      this.acc = 0;

      const list = Array.isArray(json?.PhysicsSettings) ? json.PhysicsSettings : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const vertsRaw = Array.isArray(item.Vertices) ? item.Vertices : [];
        if (vertsRaw.length < 2) continue;
        const vertices = vertsRaw.map((v, idx) => {
          const px = Number(v?.Position?.X) || 0;
          const py = Number(v?.Position?.Y) || 0;
          const prev = idx > 0 ? vertsRaw[idx - 1] : null;
          const rRaw = Number(v?.Radius);
          const dist = prev ? Math.hypot(px - (Number(prev?.Position?.X) || 0), py - (Number(prev?.Position?.Y) || 0)) : 0;
          return {
            x: px, y: py, vx: 0, vy: 0,
            lgx: this.gx, lgy: this.gy,
            baseX: px, baseY: py,
            mobility: Number.isFinite(Number(v?.Mobility)) ? clamp(Number(v.Mobility), 0, 1) : 1,
            delay: Math.max(0.01, Number(v?.Delay) || 1),
            accel: Math.max(0, Number(v?.Acceleration) || 1),
            radius: Number.isFinite(rRaw) && rRaw > 0 ? rRaw : Math.max(1e-3, dist),
          };
        });
        const inputs = (Array.isArray(item.Input) ? item.Input : [])
          .map((inp) => {
            const id = inp?.Source?.Id;
            const idx = typeof id === 'string' && paramIndex.has(id) ? paramIndex.get(id) : -1;
            if (idx < 0) return null;
            return {
              idx,
              weight: (Number(inp.Weight) || 0) * 0.01,
              type: inp.Type || 'X',
              reflect: Boolean(inp.Reflect),
            };
          })
          .filter(Boolean);
        const outputs = (Array.isArray(item.Output) ? item.Output : [])
          .map((out) => {
            const id = out?.Destination?.Id;
            const idx = typeof id === 'string' && paramIndex.has(id) ? paramIndex.get(id) : -1;
            const vIdx = Math.floor(Number(out?.VertexIndex) || 1);
            if (idx < 0 || vIdx < 1 || vIdx >= vertices.length) return null;
            return {
              idx,
              vIdx,
              weight: clamp((Number(out.Weight) || 0) * 0.01, 0, 1),
              scale: Number.isFinite(Number(out.Scale)) ? Number(out.Scale) : 1,
              type: out.Type || 'Angle',
              reflect: Boolean(out.Reflect),
              prevVal: 0,
              curVal: 0,
            };
          })
          .filter(Boolean);
        if (!outputs.length) continue;
        const normPos = item.Normalization?.Position || { Minimum: -10, Default: 0, Maximum: 10 };
        const normAng = item.Normalization?.Angle || { Minimum: -10, Default: 0, Maximum: 10 };
        this.rigs.push({ vertices, inputs, outputs, normPos, normAng });
      }
    }

    reset() {
      this.acc = 0;
      for (const rig of this.rigs) {
        for (const v of rig.vertices) {
          v.x = v.baseX;
          v.y = v.baseY;
          v.vx = 0; v.vy = 0;
          v.lgx = this.gx; v.lgy = this.gy;
        }
        for (const out of rig.outputs) {
          out.prevVal = 0;
          out.curVal = 0;
        }
      }
    }

    _stepFixed(values, mins, maxs, defs, h) {
      const baseGx = this.gx;
      const baseGy = this.gy;
      const stepScale = h * 30.0;

      for (const rig of this.rigs) {
        let tx = 0, ty = 0, angDeg = 0;
        for (const inp of rig.inputs) {
          const i = inp.idx;
          const n = inp.type === 'Angle' ? rig.normAng : rig.normPos;
          const v = normalizePhysicsVal(
            values[i], mins[i], maxs[i], defs[i],
            Number(n.Minimum ?? -10), Number(n.Maximum ?? 10), Number(n.Default ?? 0),
            inp.reflect,
          );
          if (inp.type === 'X') tx += v * inp.weight;
          else if (inp.type === 'Y') ty += v * inp.weight;
          else if (inp.type === 'Angle') angDeg += v * inp.weight;
        }
        const rad = degToRad(angDeg);
        const ca = Math.cos(rad), sa = Math.sin(rad);
        const rootV = rig.vertices[0];
        rootV.x = rootV.baseX + tx * ca - ty * sa;
        rootV.y = rootV.baseY + tx * sa + ty * ca;

        const cgx = baseGx * ca - baseGy * sa;
        const cgy = baseGx * sa + baseGy * ca;

        for (let k = 1; k < rig.vertices.length; k++) {
          const p = rig.vertices[k - 1];
          const v = rig.vertices[k];
          const lastX = v.x;
          const lastY = v.y;
          const delay = Math.max(1e-4, v.delay * stepScale);
          const fx = cgx * v.accel + this.wx;
          const fy = cgy * v.accel + this.wy;

          // 官方 CubismPhysics::updateParticles：按空气阻力旋转父子方向向量 + Verlet 速度/重力积分 + 半径约束
          const dx = v.x - p.x;
          const dy = v.y - p.y;
          const dAng = dirToRad(v.lgx, v.lgy, cgx, cgy) / this.airResistance;
          const dc = Math.cos(dAng), ds = Math.sin(dAng);
          v.x = p.x + (dx * dc - dy * ds) + v.vx * delay + fx * delay * delay;
          v.y = p.y + (dx * ds + dy * dc) + v.vy * delay + fy * delay * delay;

          let ndx = v.x - p.x;
          let ndy = v.y - p.y;
          const nd = Math.hypot(ndx, ndy);
          if (nd > 1e-5) { ndx /= nd; ndy /= nd; }
          else { ndx = cgx; ndy = cgy; }
          v.x = p.x + ndx * v.radius;
          v.y = p.y + ndy * v.radius;

          v.vx = clamp(((v.x - lastX) / delay) * v.mobility, -600, 600);
          v.vy = clamp(((v.y - lastY) / delay) * v.mobility, -600, 600);
          v.lgx = cgx;
          v.lgy = cgy;
          if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) {
            v.x = p.x + baseGx * v.radius;
            v.y = p.y + baseGy * v.radius;
            v.vx = 0; v.vy = 0;
          }
        }

        for (const out of rig.outputs) {
          out.prevVal = out.curVal;
          const k = out.vIdx;
          const p = rig.vertices[k - 1];
          const v = rig.vertices[k];
          let outVal = 0;
          if (out.type === 'Angle') {
            // 多节发束（k >= 2）相对上一节父线段算转角，避免发尾叠加卷曲
            const pvx = k >= 2 ? (rig.vertices[k - 1].x - rig.vertices[k - 2].x) : baseGx;
            const pvy = k >= 2 ? (rig.vertices[k - 1].y - rig.vertices[k - 2].y) : baseGy;
            outVal = dirToRad(pvx, pvy, v.x - p.x, v.y - p.y) * out.scale;
          } else if (out.type === 'X') {
            outVal = (v.x - p.x - (v.baseX - p.baseX)) * out.scale;
          } else if (out.type === 'Y') {
            outVal = (v.y - p.y - (v.baseY - p.baseY)) * out.scale;
          }
          if (out.reflect) outVal = -outVal;
          out.curVal = Number.isFinite(outVal) ? outVal : 0;
        }
      }
    }

    step(params, dt) {
      if (!this.rigs.length || dt <= 0) return;
      const values = params.values;
      const mins = params.minimumValues;
      const maxs = params.maximumValues;
      const defs = params.defaultValues;

      // 固定时间步长累加（在 15/30/60/120 FPS 下保持完全一致的物理阻尼，不飘不炸），帧间线性插值
      this.acc = Math.min(this.acc + Math.min(0.1, dt), this.fixedDt * 4);
      let steps = 0;
      while (this.acc >= this.fixedDt && steps < 4) {
        this._stepFixed(values, mins, maxs, defs, this.fixedDt);
        this.acc -= this.fixedDt;
        steps++;
      }
      const alpha = clamp(this.acc / this.fixedDt, 0, 1);
      for (const rig of this.rigs) {
        for (const out of rig.outputs) {
          const val = lerp(out.prevVal, out.curVal, alpha);
          const idx = out.idx;
          values[idx] = clamp(lerp(values[idx], defs[idx] + val, out.weight), mins[idx], maxs[idx]);
        }
      }
    }
  }

  /* ---------- Cubism 核心脚本一次性本地加载 ---------- */

  let corePromise = null;
  let coreLoadedFrom = null;

  function coreReadyObj() {
    const c = root.Live2DCubismCore;
    if (!c || !c.Moc || !c.Model) return null;
    // Cubism Core 4/5/6 的 Emscripten WASM 会在 <script onload> 之后异步完成实例化；
    // 未就绪时调用 csmGetVersion() 会抛 TypeError，就绪后立即返回正整数版本号。
    if (typeof c.Version?.csmGetVersion === 'function') {
      try {
        if (!c.Version.csmGetVersion()) return null;
      } catch {
        return null;
      }
    }
    return c;
  }

  async function waitForCoreWasm(timeoutMs = 6000) {
    const c = root.Live2DCubismCore;
    if (c && typeof c.ready?.then === 'function') await c.ready;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ready = coreReadyObj();
      if (ready) return ready;
      await new Promise((r) => setTimeout(r, 10));
    }
    return coreReadyObj();
  }

  async function ensureCore(fetchCore) {
    const existing = coreReadyObj();
    if (existing) return { core: existing, source: coreLoadedFrom || 'existing' };
    if (corePromise) return corePromise;
    corePromise = (async () => {
      let source = coreLoadedFrom || 'local';
      if (!root.Live2DCubismCore) {
        const payload = typeof fetchCore === 'function' ? await fetchCore() : null;
        if (!payload || typeof payload.code !== 'string' || !payload.code.trim()) {
          return { core: null, reason: 'missing-core' };
        }
        if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
          return { core: null, reason: 'no-dom' };
        }
        source = payload.source || 'local';
        const blob = new Blob([payload.code], { type: 'text/javascript' });
        const url = URL.createObjectURL(blob);
        try {
          await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = url;
            script.async = false;
            script.onload = () => { script.remove(); resolve(); };
            script.onerror = () => { script.remove(); reject(new Error('live2dcubismcore.min.js 执行失败')); };
            (document.head || document.documentElement).appendChild(script);
          });
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      const ready = await waitForCoreWasm(6000);
      if (!ready) return { core: null, reason: 'bad-core', error: 'Live2D WASM 核心初始化超时' };
      coreLoadedFrom = source;
      return { core: ready, source: coreLoadedFrom };
    })();
    try {
      const res = await corePromise;
      if (!res.core) corePromise = null;
      return res;
    } catch (err) {
      corePromise = null;
      return { core: null, reason: 'bad-core', error: err?.message || String(err) };
    }
  }

  /* ---------- 参数驱动控制器（纯 JS，可在 Node 单元测试） ---------- */

  class Live2dController {
    constructor(model, bundle) {
      this.model = model;
      this.config = bundle?.config || { model: '', mode: 'full' };
      this.modelJson = bundle?.modelJson || {};
      this.expressions = bundle?.expressions || {};
      this.motions = bundle?.motions || {};
      this.pose = bundle?.pose || null;

      this.paramIndex = new Map();
      const params = model.parameters;
      for (let i = 0; i < params.count; i++) this.paramIndex.set(params.ids[i], i);

      this.partIndex = new Map();
      const parts = model.parts;
      if (parts?.count) {
        for (let i = 0; i < parts.count; i++) this.partIndex.set(parts.ids[i], i);
      }

      // 合并自定义 paramMap 与默认候选表
      this.slots = {};
      const customMap = this.config.paramMap || {};
      for (const [slot, defaults] of Object.entries(DEFAULT_PARAM_MAP)) {
        const custom = customMap[slot];
        const list = custom ? (Array.isArray(custom) ? [...custom, ...defaults] : [custom, ...defaults]) : defaults;
        const indices = [];
        for (const id of list) {
          if (this.paramIndex.has(id)) {
            indices.push(this.paramIndex.get(id));
            if (!Array.isArray(custom)) break;
          }
        }
        if (indices.length) this.slots[slot] = indices;
      }

      // 眨眼组优先读 .model3.json Groups[Name=EyeBlink]
      this.blinkIndices = [];
      const groups = Array.isArray(this.modelJson.Groups) ? this.modelJson.Groups : [];
      for (const g of groups) {
        if (g?.Target === 'Parameter' && g?.Name === 'EyeBlink' && Array.isArray(g.Ids)) {
          for (const id of g.Ids) {
            if (this.paramIndex.has(id)) this.blinkIndices.push(this.paramIndex.get(id));
          }
        }
      }
      if (!this.blinkIndices.length) {
        for (const s of ['eyeLOpen', 'eyeROpen']) {
          if (this.slots[s]) this.blinkIndices.push(...this.slots[s]);
        }
      }

      this.physicsRig = this.config.physics !== false && bundle?.physics
        ? new PhysicsRig(bundle.physics, this.paramIndex)
        : null;

      this.frontMask = buildFrontMask(model, this.config.frontParts);

      // 动画平滑态
      this.lastAt = 0;
      this.elapsed = 0;
      this.lookX = 0; this.lookY = 0;
      this.leftDown = 0; this.rightDown = 0;
      this.leftX = 0; this.leftY = 0;
      this.rightX = 0; this.rightY = 0;
      this.mouseX = 0; this.mouseY = 0;
      this.mouseLeft = 0; this.mouseRight = 0;
      this.mouseActive = 0;
      this.privacy = 0;
      this.eyeOpen = 1;

      // 随机眨眼状态
      this.blinkPhase = 0; // 0=睁眼, 1=闭眼, 2=睁开
      this.blinkT = 0;
      this.blinkDouble = false;
      this.nextBlinkAt = 0;

      // 表情淡入淡出队列与动作播放
      this.activeExprKey = '';
      this.exprStack = [];
      this.activeMotionKey = '';
      this.motion = null;
      this.poseGroups = this._buildPoseGroups();
    }

    _buildPoseGroups() {
      const groups = Array.isArray(this.pose?.Groups) ? this.pose.Groups : [];
      return groups.map((g) => (Array.isArray(g) ? g : [])
        .map((entry) => {
          const id = entry?.Id;
          const idx = typeof id === 'string' && this.partIndex.has(id) ? this.partIndex.get(id) : -1;
          if (idx < 0) return null;
          const links = (Array.isArray(entry.Link) ? entry.Link : [])
            .map((lid) => (this.partIndex.has(lid) ? this.partIndex.get(lid) : -1))
            .filter((x) => x >= 0);
          return { idx, links };
        })
        .filter(Boolean)).filter((g) => g.length > 1);
    }

    hasFrontSplit() {
      return Boolean(this.frontMask);
    }

    hidesDesk(petDesk) {
      return shouldHideBuiltInDesk(this.config, this.model?.parameters?.ids || [], petDesk);
    }

    reset() {
      this.lastAt = 0;
      this.leftDown = this.rightDown = 0;
      this.mouseLeft = this.mouseRight = 0;
      this.mouseActive = this.privacy = 0;
      this.lookX = this.lookY = 0;
      this.eyeOpen = 1;
      this.blinkPhase = 0;
      this.nextBlinkAt = 0;
      this.exprStack = [];
      this.activeExprKey = '';
      this.motion = null;
      this.activeMotionKey = '';
      this.physicsRig?.reset();
    }

    _setSigned(slot, norm) {
      const list = this.slots[slot];
      if (!list) return;
      const p = this.model.parameters;
      for (const i of list) p.values[i] = mapSignedParam(norm, p.minimumValues[i], p.maximumValues[i], p.defaultValues[i]);
    }

    _setUnit(slot, u) {
      const list = this.slots[slot];
      if (!list) return;
      const p = this.model.parameters;
      for (const i of list) p.values[i] = mapUnitParam(u, p.minimumValues[i], p.maximumValues[i]);
    }

    _resolveExpression(stateKey) {
      const map = this.config.expressions;
      const mapped = map && typeof map[stateKey] === 'string' ? map[stateKey] : '';
      if (mapped && this.expressions[mapped]) return mapped;
      if (this.expressions[stateKey]) return stateKey;
      const lower = (mapped || stateKey).toLowerCase();
      for (const k of Object.keys(this.expressions)) {
        if (k.toLowerCase() === lower) return k;
      }
      return '';
    }

    _syncExpression(stateKey, dt, reducedMotion) {
      const targetKey = this._resolveExpression(stateKey);
      if (targetKey !== this.activeExprKey) {
        this.activeExprKey = targetKey;
        for (const item of this.exprStack) item.target = 0;
        if (targetKey) {
          const exist = this.exprStack.find((e) => e.name === targetKey);
          const data = this.expressions[targetKey];
          if (exist) {
            exist.target = 1;
          } else if (data) {
            this.exprStack.push({
              name: targetKey,
              data,
              weight: reducedMotion ? 1 : 0,
              target: 1,
              fadeIn: Math.max(0.05, Number(data.FadeInTime ?? 0.35)),
              fadeOut: Math.max(0.05, Number(data.FadeOutTime ?? 0.35)),
            });
          }
        }
      }
      const p = this.model.parameters;
      for (let i = this.exprStack.length - 1; i >= 0; i--) {
        const e = this.exprStack[i];
        if (reducedMotion) {
          e.weight = e.target;
        } else if (e.weight < e.target) {
          e.weight = Math.min(1, e.weight + dt / e.fadeIn);
        } else if (e.weight > e.target) {
          e.weight = Math.max(0, e.weight - dt / e.fadeOut);
        }
        if (e.weight <= 0.001 && e.target === 0) {
          this.exprStack.splice(i, 1);
          continue;
        }
        const list = Array.isArray(e.data?.Parameters) ? e.data.Parameters : [];
        for (const param of list) {
          const idx = this.paramIndex.get(param?.Id);
          if (idx == null) continue;
          const v = Number(param.Value);
          if (!Number.isFinite(v)) continue;
          const blend = param.Blend || 'Add';
          let cur = p.values[idx];
          if (blend === 'Multiply') cur = cur * (1 + (v - 1) * e.weight);
          else if (blend === 'Overwrite') cur = lerp(cur, v, e.weight);
          else cur = cur + v * e.weight;
          p.values[idx] = clamp(cur, p.minimumValues[idx], p.maximumValues[idx]);
        }
      }
    }

    _startMotionGroup(groupName, loop) {
      const mGroups = this.modelJson?.FileReferences?.Motions;
      if (!mGroups || !groupName) return false;
      const entries = mGroups[groupName];
      if (!Array.isArray(entries) || !entries.length) return false;
      const pick = entries[Math.floor(Math.random() * entries.length)];
      const file = pick?.File;
      const data = file && this.motions[file];
      if (!data || !Array.isArray(data.Curves)) return false;
      const dur = Math.max(0.05, Number(data.Meta?.Duration) || 1);
      this.motion = {
        group: groupName,
        data,
        time: 0,
        duration: dur,
        loop: loop || Boolean(data.Meta?.Loop),
        fadeIn: Math.max(0.05, Number(pick?.FadeInTime ?? data.Meta?.FadeInTime ?? 0.25)),
        fadeOut: Math.max(0.05, Number(pick?.FadeOutTime ?? data.Meta?.FadeOutTime ?? 0.25)),
      };
      return true;
    }

    _stepMotion(actionKey, stateKey, dt, reducedMotion) {
      if (reducedMotion) { this.motion = null; return; }
      const map = this.config.motions || {};
      const desired = actionKey && map[actionKey] ? { key: `act:${actionKey}`, group: map[actionKey], loop: false }
        : map[stateKey] ? { key: `st:${stateKey}`, group: map[stateKey], loop: true }
          : null;
      if (desired && desired.key !== this.activeMotionKey) {
        this.activeMotionKey = desired.key;
        this._startMotionGroup(desired.group, desired.loop);
      } else if (!desired && !this.motion && this.modelJson?.FileReferences?.Motions?.Idle) {
        this.activeMotionKey = 'auto:Idle';
        this._startMotionGroup('Idle', true);
      }
      const m = this.motion;
      if (!m) return;
      m.time += dt;
      if (m.time > m.duration) {
        if (m.loop) m.time = m.time % m.duration;
        else { this.motion = null; return; }
      }
      let w = 1;
      if (m.time < m.fadeIn) w = clamp(m.time / m.fadeIn, 0, 1);
      if (!m.loop && m.duration - m.time < m.fadeOut) w = Math.min(w, clamp((m.duration - m.time) / m.fadeOut, 0, 1));
      const p = this.model.parameters;
      const parts = this.model.parts;
      for (const curve of m.data.Curves) {
        if (!curve || !Array.isArray(curve.Segments)) continue;
        const val = evalMotionCurve(curve.Segments, m.time);
        if (curve.Target === 'Parameter') {
          const idx = this.paramIndex.get(curve.Id);
          if (idx != null) p.values[idx] = clamp(lerp(p.values[idx], val, w), p.minimumValues[idx], p.maximumValues[idx]);
        } else if (curve.Target === 'PartOpacity' && parts?.opacities) {
          const idx = this.partIndex.get(curve.Id);
          if (idx != null) parts.opacities[idx] = clamp(val, 0, 1);
        }
      }
    }

    _stepPose(dt) {
      const parts = this.model.parts;
      if (!this.poseGroups.length || !parts?.opacities) return;
      const fade = Math.max(0.05, Number(this.pose?.FadeInTime ?? 0.5));
      for (const group of this.poseGroups) {
        let winner = group.find((item) => parts.opacities[item.idx] > 0.001) || group[0];
        const nextVis = Math.min(1, parts.opacities[winner.idx] + dt / fade);
        parts.opacities[winner.idx] = nextVis;
        for (const lid of winner.links) parts.opacities[lid] = nextVis;
        for (const item of group) {
          if (item === winner) continue;
          const hidden = Math.max(0, parts.opacities[item.idx] - dt / fade);
          parts.opacities[item.idx] = hidden;
          for (const lid of item.links) parts.opacities[lid] = hidden;
        }
      }
    }

    _stepBlink(now, dt, sleeping, covering, reducedMotion) {
      if (sleeping || covering) {
        this.eyeOpen = reducedMotion ? 0 : damp(this.eyeOpen, 0, dt, 0.06);
        return;
      }
      if (this.config.eyeBlink === false || reducedMotion) {
        this.eyeOpen = 1;
        this.blinkPhase = 0;
        return;
      }
      if (!this.nextBlinkAt) this.nextBlinkAt = now + 2200 + Math.random() * 2600;
      if (this.blinkPhase === 0) {
        this.eyeOpen = damp(this.eyeOpen, 1, dt, 0.045);
        if (now >= this.nextBlinkAt) {
          this.blinkPhase = 1;
          this.blinkT = 0;
          this.blinkDouble = Math.random() < 0.2;
        }
      } else if (this.blinkPhase === 1) {
        this.blinkT += dt;
        this.eyeOpen = clamp(1 - this.blinkT / 0.075, 0, 1);
        if (this.blinkT >= 0.075) { this.blinkPhase = 2; this.blinkT = 0; }
      } else {
        this.blinkT += dt;
        this.eyeOpen = clamp(this.blinkT / 0.11, 0, 1);
        if (this.blinkT >= 0.11) {
          if (this.blinkDouble) {
            this.blinkDouble = false;
            this.blinkPhase = 1;
            this.blinkT = 0;
          } else {
            this.blinkPhase = 0;
            this.nextBlinkAt = now + 2400 + Math.random() * 3400;
          }
        }
      }
    }

    step(now, opts) {
      const {
        desk = null,
        look = null,
        state = 'idle',
        action = '',
        mood = 'ok',
        phase = '',
        reducedMotion = false,
      } = opts || {};

      const dt = this.lastAt ? clamp((now - this.lastAt) / 1000, 0.001, 0.05) : 0.016;
      this.lastAt = now;
      if (!reducedMotion) this.elapsed += dt;

      const p = this.model.parameters;
      for (let i = 0; i < p.count; i++) p.values[i] = p.defaultValues[i];

      const sleeping = state === 'sleep' || state === 'doze' || action === 'flop' || action === 'yawn';
      const covering = Boolean(desk?.covering);
      const typingLeft = Boolean(!covering && desk && (
        (desk.leftTap && now - desk.leftTap.at < TAP_MS) ||
        ([...desk.heldKeys.values()].some((k) => k?.hand === 'left'))
      ));
      const typingRight = Boolean(!covering && desk && (
        (desk.rightTap && now - desk.rightTap.at < TAP_MS) ||
        ([...desk.heldKeys.values()].some((k) => k?.hand === 'right'))
      ));
      const recentRightKey = Boolean(desk?.rightTap && now - desk.rightTap.at < TAP_MS + 180);
      const wantMouseActive = Boolean(!covering && desk && !typingRight && !recentRightKey && (
        desk.mouseLeft || desk.mouseRight || (now - desk.lastMouseActiveAt < MOUSE_IDLE_MS)
      ));

      // 目标凝视：ctl.look 约在 [-2, 2] × [-1.5, 1.5]
      let targetLX = 0, targetLY = 0;
      if (sleeping) {
        targetLX = 0; targetLY = -0.35;
      } else if (covering) {
        targetLX = 0; targetLY = -0.15;
      } else if (look) {
        targetLX = clamp((Number(look.x) || 0) / 2, -1, 1);
        targetLY = clamp(-(Number(look.y) || 0) / 1.5, -1, 1); // Live2D +Y 朝上
        if (typingLeft || typingRight) targetLY = clamp(targetLY - 0.16, -1, 1);
      }

      if (reducedMotion) {
        this.lookX = targetLX * 0.35;
        this.lookY = targetLY * 0.35;
        this.leftDown = typingLeft ? 1 : 0;
        this.rightDown = typingRight ? 1 : 0;
        this.mouseLeft = desk?.mouseLeft ? 1 : 0;
        this.mouseRight = desk?.mouseRight ? 1 : 0;
        this.mouseActive = wantMouseActive ? 1 : 0;
        this.privacy = covering ? 1 : 0;
      } else {
        this.lookX = damp(this.lookX, targetLX, dt, 0.085);
        this.lookY = damp(this.lookY, targetLY, dt, 0.085);
        this.leftDown = damp(this.leftDown, typingLeft ? 1 : 0, dt, typingLeft ? 0.018 : 0.055);
        this.rightDown = damp(this.rightDown, typingRight ? 1 : 0, dt, typingRight ? 0.018 : 0.055);
        this.mouseLeft = damp(this.mouseLeft, desk?.mouseLeft ? 1 : 0, dt, desk?.mouseLeft ? 0.016 : 0.05);
        this.mouseRight = damp(this.mouseRight, desk?.mouseRight ? 1 : 0, dt, desk?.mouseRight ? 0.016 : 0.05);
        this.mouseActive = damp(this.mouseActive, wantMouseActive ? 1 : 0, dt, 0.08);
        const targetPriv = desk ? clamp(Number(desk.coverT) || (covering ? 1 : 0), 0, 1) : 0;
        this.privacy = damp(this.privacy, targetPriv, dt, 0.07);
      }

      // 鼠标归一化坐标（[-1, 1]，Live2D +Y 向上）
      const rawMx = desk ? clamp((Number(desk.smx ?? desk.mx ?? 0.5) - 0.5) * 2, -1, 1) : 0;
      const rawMy = desk ? clamp((0.5 - Number(desk.smy ?? desk.my ?? 0.5)) * 2, -1, 1) : 0;
      this.mouseX = reducedMotion ? rawMx : damp(this.mouseX, rawMx, dt, 0.045);
      this.mouseY = reducedMotion ? rawMy : damp(this.mouseY, rawMy, dt, 0.045);

      // 左右手连续键位归一化坐标（供高级模型做全键盘连续跟手）
      if (desk?.leftPaw) {
        const lx = clamp((desk.leftPaw.x - 84) / 48, -1, 1);
        const ly = clamp((174 - desk.leftPaw.y) / 24, -1, 1);
        this.leftX = reducedMotion ? lx : damp(this.leftX, lx, dt, 0.04);
        this.leftY = reducedMotion ? ly : damp(this.leftY, ly, dt, 0.04);
      }
      if (desk?.rightPaw) {
        const rx = clamp((desk.rightPaw.x - 204) / 48, -1, 1);
        const ry = clamp((174 - desk.rightPaw.y) / 24, -1, 1);
        this.rightX = reducedMotion ? rx : damp(this.rightX, rx, dt, 0.04);
        this.rightY = reducedMotion ? ry : damp(this.rightY, ry, dt, 0.04);
      }

      // 动作曲线先叠加（允许头眼与键鼠输入自然覆盖交互细节）
      const exprState = covering ? 'privacy' : (action || (state === 'work' && phase === 'thinking' ? 'think' : (mood === 'empty' ? 'empty' : (mood === 'tight' ? 'tight' : state))));
      this._stepMotion(action, exprState, dt, reducedMotion);

      // 头/身/眼角与微动态
      const thinkTilt = state === 'work' && phase === 'thinking' ? 0.22 : 0;
      const sleepTilt = sleeping ? -0.26 : 0;
      const keyBounce = (this.leftDown - this.rightDown) * 0.08;
      this._setSigned('eyeX', this.lookX);
      this._setSigned('eyeY', this.lookY);
      this._setSigned('angleX', this.lookX * 0.78 + keyBounce);
      this._setSigned('angleY', this.lookY * 0.65 - (this.leftDown + this.rightDown) * 0.06);
      this._setSigned('angleZ', this.lookX * -0.28 + thinkTilt + sleepTilt + keyBounce);
      this._setSigned('bodyX', this.lookX * 0.36 + keyBounce * 0.7);
      this._setSigned('bodyY', this.lookY * 0.22);
      this._setSigned('bodyZ', this.lookX * -0.14 + keyBounce * 0.5);

      // 呼吸
      if (this.config.breath !== false && !reducedMotion) {
        const period = sleeping ? 4.8 : 3.2;
        const b = 0.5 + 0.5 * Math.sin((this.elapsed * Math.PI * 2) / period);
        this._setUnit('breath', b);
      }

      // 键鼠参数（BongoCat 标准 + 扩展）
      this._setUnit('leftHandDown', this.leftDown);
      this._setUnit('rightHandDown', this.rightDown);
      this._setSigned('leftHandX', this.leftX);
      this._setSigned('leftHandY', this.leftY);
      this._setSigned('rightHandX', this.rightX);
      this._setSigned('rightHandY', this.rightY);
      this._setSigned('mouseX', this.mouseX);
      this._setSigned('mouseY', this.mouseY);
      this._setUnit('mouseLeft', this.mouseLeft);
      this._setUnit('mouseRight', this.mouseRight);
      this._setUnit('mouseActive', this.mouseActive);
      this._setUnit('privacy', this.privacy);

      // 表情覆盖/叠乘/叠加
      this._syncExpression(exprState, dt, reducedMotion);

      // 眨眼（在表情之后相乘，防止表情把闭眼撑开）
      this._stepBlink(now, dt, sleeping, covering, reducedMotion);
      for (const idx of this.blinkIndices) {
        p.values[idx] = clamp(p.values[idx] * this.eyeOpen, p.minimumValues[idx], p.maximumValues[idx]);
      }

      // 物理钟摆
      if (this.physicsRig && !reducedMotion) {
        this.physicsRig.step(p, dt);
      }

      // 部件互斥
      this._stepPose(dt);

      if (typeof this.model.update === 'function') this.model.update();
    }
  }

  /* ---------- WebGL 渲染器 ---------- */

  const VERT_SRC = `
    attribute vec2 a_pos;
    attribute vec2 a_uv;
    uniform vec4 u_mat;
    varying vec2 v_uv;
    void main() {
      gl_Position = vec4(a_pos.x * u_mat.x + u_mat.z, a_pos.y * u_mat.y + u_mat.w, 0.0, 1.0);
      v_uv = vec2(a_uv.x, 1.0 - a_uv.y);
    }
  `;

  const FRAG_MAIN_SRC = `
    precision mediump float;
    varying vec2 v_uv;
    uniform sampler2D u_tex;
    uniform sampler2D u_mask;
    uniform vec2 u_viewport;
    uniform float u_opacity;
    uniform vec4 u_mult;
    uniform vec4 u_screen;
    uniform float u_useMask;
    uniform float u_invMask;
    void main() {
      vec4 tex = texture2D(u_tex, v_uv);
      tex.rgb = tex.rgb * u_mult.rgb;
      tex.rgb = (tex.rgb + u_screen.rgb * tex.a) - (tex.rgb * u_screen.rgb);
      vec4 col = tex * u_opacity;
      if (u_useMask > 0.5) {
        float ma = texture2D(u_mask, gl_FragCoord.xy / u_viewport).a;
        col *= (u_invMask > 0.5) ? (1.0 - ma) : ma;
      }
      gl_FragColor = col;
    }
  `;

  const FRAG_MASK_SRC = `
    precision mediump float;
    varying vec2 v_uv;
    uniform sampler2D u_tex;
    uniform float u_opacity;
    void main() {
      float a = texture2D(u_tex, v_uv).a * u_opacity;
      gl_FragColor = vec4(0.0, 0.0, 0.0, a);
    }
  `;

  function compileProgram(gl, vSrc, fSrc) {
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh) || 'shader compile failed';
        gl.deleteShader(sh);
        throw new Error(log);
      }
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, vSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog) || 'program link failed';
      gl.deleteProgram(prog);
      throw new Error(log);
    }
    return prog;
  }

  function loadImageFromBytes(data, mime) {
    return new Promise((resolve, reject) => {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const blob = new Blob([bytes], { type: mime || 'image/png' });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Live2D 贴图解码失败')); };
      img.src = url;
    });
  }

  function flagChecks(core) {
    const u = core?.Utils;
    return {
      additive: u?.hasBlendAdditiveBit ? (f) => u.hasBlendAdditiveBit(f) : (f) => (f & 1) !== 0,
      multiply: u?.hasBlendMultiplicativeBit ? (f) => u.hasBlendMultiplicativeBit(f) : (f) => (f & 2) !== 0,
      doubleSided: u?.hasIsDoubleSidedBit ? (f) => u.hasIsDoubleSidedBit(f) : (f) => (f & 4) !== 0,
      invertedMask: u?.hasIsInvertedMaskBit ? (f) => u.hasIsInvertedMaskBit(f) : (f) => (f & 8) !== 0,
      visible: u?.hasIsVisibleBit ? (f) => u.hasIsVisibleBit(f) : (f) => (f & 1) !== 0,
    };
  }

  class Live2dView {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = null;
      this.mainProg = null;
      this.maskProg = null;
      this.mainLoc = null;
      this.maskLoc = null;
      this.posBuf = null;
      this.uvBufs = [];
      this.idxBufs = [];
      this.textures = [];
      this.maskFbo = null;
      this.maskTex = null;
      this.maskW = 0;
      this.maskH = 0;

      this.core = null;
      this.flags = null;
      this.moc = null;
      this.model = null;
      this.ctrl = null;
      this.order = [];
      this.packId = '';
      this.config = null;
      this.status = 'idle'; // idle | loading | ready | missing-core | error
      this.error = '';
      this.coreSource = '';
      this.loadSeq = 0;
      this.lastBundle = null;

      if (canvas && canvas.addEventListener) {
        this._onLost = (ev) => { ev.preventDefault(); this.status = 'error'; this.error = 'WebGL context lost'; };
        this._onRestored = () => { if (this.lastBundle && this.core) this._mount(this.lastBundle, this.core).catch(() => undefined); };
        canvas.addEventListener('webglcontextlost', this._onLost);
        canvas.addEventListener('webglcontextrestored', this._onRestored);
      }
    }

    get ready() { return this.status === 'ready' && Boolean(this.model && this.ctrl && this.gl); }

    hasFrontSplit() { return Boolean(this.ctrl?.hasFrontSplit()); }

    hidesDesk(petDesk) { return Boolean(this.ctrl?.hidesDesk(petDesk)); }

    _initGl() {
      if (this.gl && !this.gl.isContextLost?.()) return this.gl;
      const opts = { alpha: true, premultipliedAlpha: true, antialias: true, depth: false, stencil: false, preserveDrawingBuffer: false };
      const gl = this.canvas.getContext('webgl', opts) || this.canvas.getContext('experimental-webgl', opts);
      if (!gl) throw new Error('WebGL 不可用');
      this.gl = gl;
      this.mainProg = compileProgram(gl, VERT_SRC, FRAG_MAIN_SRC);
      this.maskProg = compileProgram(gl, VERT_SRC, FRAG_MASK_SRC);
      this.mainLoc = {
        pos: gl.getAttribLocation(this.mainProg, 'a_pos'),
        uv: gl.getAttribLocation(this.mainProg, 'a_uv'),
        mat: gl.getUniformLocation(this.mainProg, 'u_mat'),
        tex: gl.getUniformLocation(this.mainProg, 'u_tex'),
        mask: gl.getUniformLocation(this.mainProg, 'u_mask'),
        viewport: gl.getUniformLocation(this.mainProg, 'u_viewport'),
        opacity: gl.getUniformLocation(this.mainProg, 'u_opacity'),
        mult: gl.getUniformLocation(this.mainProg, 'u_mult'),
        screen: gl.getUniformLocation(this.mainProg, 'u_screen'),
        useMask: gl.getUniformLocation(this.mainProg, 'u_useMask'),
        invMask: gl.getUniformLocation(this.mainProg, 'u_invMask'),
      };
      this.maskLoc = {
        pos: gl.getAttribLocation(this.maskProg, 'a_pos'),
        uv: gl.getAttribLocation(this.maskProg, 'a_uv'),
        mat: gl.getUniformLocation(this.maskProg, 'u_mat'),
        tex: gl.getUniformLocation(this.maskProg, 'u_tex'),
        opacity: gl.getUniformLocation(this.maskProg, 'u_opacity'),
      };
      this.posBuf = gl.createBuffer();
      return gl;
    }

    _ensureMaskFbo(w, h) {
      const gl = this.gl;
      const mw = Math.max(1, Math.min(1024, w));
      const mh = Math.max(1, Math.min(1024, h));
      if (this.maskFbo && this.maskW === mw && this.maskH === mh) return;
      if (this.maskTex) gl.deleteTexture(this.maskTex);
      if (this.maskFbo) gl.deleteFramebuffer(this.maskFbo);
      this.maskTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, mw, mh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.maskFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.maskTex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.maskW = mw;
      this.maskH = mh;
    }

    _releaseModelResources() {
      const gl = this.gl;
      if (gl && !gl.isContextLost?.()) {
        for (const t of this.textures) if (t) gl.deleteTexture(t);
        for (const b of this.uvBufs) if (b) gl.deleteBuffer(b);
        for (const b of this.idxBufs) if (b) gl.deleteBuffer(b);
      }
      this.textures = [];
      this.uvBufs = [];
      this.idxBufs = [];
      this.order = [];
      if (this.model) {
        try { this.model.release?.(); } catch { /* ignore */ }
        this.model = null;
      }
      if (this.moc) {
        try {
          if (typeof this.moc.release === 'function') this.moc.release();
          else if (typeof this.moc._release === 'function') this.moc._release();
        } catch { /* ignore */ }
        this.moc = null;
      }
      this.ctrl = null;
    }

    unload() {
      this.loadSeq++;
      this._releaseModelResources();
      this.packId = '';
      this.config = null;
      this.lastBundle = null;
      this.status = 'idle';
      this.error = '';
      if (this.canvas && (this.canvas.width !== 0 || this.canvas.height !== 0)) {
        this.canvas.width = 0;
        this.canvas.height = 0;
      }
    }

    dispose() {
      this.unload();
      const gl = this.gl;
      if (gl && !gl.isContextLost?.()) {
        if (this.posBuf) gl.deleteBuffer(this.posBuf);
        if (this.maskTex) gl.deleteTexture(this.maskTex);
        if (this.maskFbo) gl.deleteFramebuffer(this.maskFbo);
        if (this.mainProg) gl.deleteProgram(this.mainProg);
        if (this.maskProg) gl.deleteProgram(this.maskProg);
      }
      this.posBuf = this.maskTex = this.maskFbo = this.mainProg = this.maskProg = null;
      this.gl = null;
      if (this.canvas && this.canvas.removeEventListener) {
        if (this._onLost) this.canvas.removeEventListener('webglcontextlost', this._onLost);
        if (this._onRestored) this.canvas.removeEventListener('webglcontextrestored', this._onRestored);
      }
    }

    async load(packId, config, loaders) {
      const seq = ++this.loadSeq;
      this._releaseModelResources();
      this.packId = packId || '';
      this.config = config || null;
      this.lastBundle = null;
      this.status = 'loading';
      this.error = '';
      if (!packId || !config || !loaders?.fetchBundle) {
        this.status = 'idle';
        return false;
      }
      try {
        const coreRes = await ensureCore(() => loaders.fetchCore?.(packId));
        if (seq !== this.loadSeq) return false;
        if (!coreRes.core) {
          this.status = coreRes.reason === 'missing-core' ? 'missing-core' : 'error';
          this.error = coreRes.error || (coreRes.reason === 'missing-core' ? '未导入 live2dcubismcore.min.js' : 'Live2D 核心初始化失败');
          loaders.onStatus?.(this.status, this.error);
          return false;
        }
        this.core = coreRes.core;
        this.coreSource = coreRes.source || '';
        const bundle = await loaders.fetchBundle(packId);
        if (seq !== this.loadSeq) return false;
        if (!bundle || !bundle.moc3) {
          this.status = 'error';
          this.error = '读取 Live2D 模型数据失败';
          loaders.onStatus?.(this.status, this.error);
          return false;
        }
        await this._mount(bundle, coreRes.core, seq);
        if (seq !== this.loadSeq) return false;
      } catch (err) {
        if (seq !== this.loadSeq) return false;
        this.status = 'error';
        this.error = err?.message || 'Live2D 模型加载失败';
        if (typeof console !== 'undefined' && console.warn) console.warn('[TokenPulse Live2D]', this.error, err);
        loaders.onStatus?.(this.status, this.error);
        return false;
      }
      loaders.onStatus?.(this.status, this.error);
      return this.ready;
    }

    async _mount(bundle, core, seq = this.loadSeq) {
      const imgs = await Promise.all((bundle.textures || []).map((t) => loadImageFromBytes(t.data, t.mime)));
      if (seq !== this.loadSeq) return;

      const mocBytes = bundle.moc3 instanceof Uint8Array ? bundle.moc3 : new Uint8Array(bundle.moc3);
      const ab = mocBytes.buffer.slice(mocBytes.byteOffset, mocBytes.byteOffset + mocBytes.byteLength);
      const moc = core.Moc.fromArrayBuffer(ab);
      if (!moc) throw new Error('无法解析 .moc3（可能版本高于当前 live2dcubismcore.min.js）');
      const model = core.Model.fromMoc(moc);
      if (!model) {
        try { (moc.release || moc._release)?.call(moc); } catch { /* ignore */ }
        throw new Error('无法创建 Live2D 模型实例');
      }

      const gl = this._initGl();
      this.flags = flagChecks(core);
      this.moc = moc;
      this.model = model;
      this.lastBundle = bundle;
      this.config = bundle.config || this.config;
      this.ctrl = new Live2dController(model, bundle);

      // 上传预乘 Alpha 贴图
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
      const isPow2 = (n) => n > 0 && (n & (n - 1)) === 0;
      this.textures = imgs.map((img) => {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if (isPow2(w) && isPow2(h)) {
          gl.generateMipmap(gl.TEXTURE_2D);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        } else {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        }
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return tex;
      });

      // 为每个 Drawable 预上传静态 UV 与三角形索引缓冲
      const d = model.drawables;
      this.uvBufs = new Array(d.count);
      this.idxBufs = new Array(d.count);
      this.order = new Array(d.count);
      for (let i = 0; i < d.count; i++) {
        this.order[i] = i;
        const uv = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, uv);
        gl.bufferData(gl.ARRAY_BUFFER, d.vertexUvs[i], gl.STATIC_DRAW);
        this.uvBufs[i] = uv;

        const ib = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, d.indices[i], gl.STATIC_DRAW);
        this.idxBufs[i] = ib;
      }

      this.status = 'ready';
      this.error = '';
    }

    _projection() {
      const ci = this.model?.canvasinfo || {};
      const ppu = Math.max(1e-3, Number(ci.PixelsPerUnit) || 1);
      const cw = Math.max(1e-3, (Number(ci.CanvasWidth) || 1000) / ppu);
      const ch = Math.max(1e-3, (Number(ci.CanvasHeight) || 1000) / ppu);
      const ox = (Number(ci.CanvasOriginX ?? (Number(ci.CanvasWidth) || 1000) / 2)) / ppu;
      const oy = (Number(ci.CanvasOriginY ?? (Number(ci.CanvasHeight) || 1000) / 2)) / ppu;

      const viewW = Math.max(1, this.canvas.width);
      const viewH = Math.max(1, this.canvas.height);
      const aspect = viewW / viewH;
      const modelAspect = cw / ch;

      // contain 适配：先等比缩放填满画布，再贴底居中
      let sx, sy;
      if (modelAspect > aspect) {
        sx = 2 / cw;
        sy = sx * aspect;
      } else {
        sy = 2 / ch;
        sx = sy / aspect;
      }
      const userScale = Number(this.config?.scale) || 1;
      sx *= userScale;
      sy *= userScale;

      const centerX = cw * 0.5 - ox;
      const bottomY = -(ch - oy);
      const userTx = ((Number(this.config?.offsetX) || 0) / LW) * 2;
      const userTy = -((Number(this.config?.offsetY) || 0) / LH) * 2;
      const tx = -centerX * sx + userTx;
      const ty = -1 - bottomY * sy + userTy;
      return [sx, sy, tx, ty];
    }

    step(now, opts) {
      if (!this.ready) return false;
      this.ctrl.step(now, opts);
      return true;
    }

    /** 渲染指定通道：'all' | 'back' | 'front'。 */
    render(pass = 'all') {
      if (!this.ready || !this.canvas.width || !this.canvas.height) return false;
      const gl = this.gl;
      if (gl.isContextLost?.()) return false;
      const d = this.model.drawables;
      const mat = this._projection();
      const mask = this.ctrl.frontMask;

      // 按 renderOrders 升序排列（兼容 Cubism Core 3/4/5 的 drawables.renderOrders 与 Core 6 的 model.renderOrders）
      const ro = d.renderOrders
        || this.model.renderOrders
        || (typeof this.model.getRenderOrders === 'function' ? this.model.getRenderOrders() : null)
        || d.drawOrders;
      if (ro) this.order.sort((a, b) => (ro[a] ?? 0) - (ro[b] ?? 0));

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);

      let lastMaskKey = '';
      const f = this.flags;
      const multColors = d.multiplyColors;
      const screenColors = d.screenColors;

      for (let oi = 0; oi < this.order.length; oi++) {
        const i = this.order[oi];
        if (pass === 'back' && mask && mask[i]) continue;
        if (pass === 'front' && (!mask || !mask[i])) continue;
        if (!f.visible(d.dynamicFlags[i])) continue;
        const opacity = d.opacities[i];
        if (opacity <= 0.001) continue;
        const idxCount = d.indexCounts[i];
        if (!idxCount) continue;
        const texIdx = d.textureIndices[i];
        const tex = this.textures[texIdx];
        if (!tex) continue;

        const mCount = d.maskCounts ? d.maskCounts[i] : 0;
        const useMask = mCount > 0 && d.masks && d.masks[i];
        if (useMask) {
          const mIds = d.masks[i];
          const key = Array.prototype.slice.call(mIds, 0, mCount).sort((a, b) => a - b).join(',');
          if (key !== lastMaskKey) {
            lastMaskKey = key;
            this._renderMask(mIds, mCount, mat);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, this.canvas.width, this.canvas.height);
          }
        }

        const cFlags = d.constantFlags[i];
        if (f.doubleSided(cFlags)) gl.disable(gl.CULL_FACE);
        else { gl.enable(gl.CULL_FACE); gl.frontFace(gl.CCW); gl.cullFace(gl.BACK); }

        const cb = d.blendModes && d.blendModes.length >= (i + 1) * 2 ? d.blendModes[i * 2] : -1;
        const cCore = this.core;
        const isAdd = f.additive(cFlags) || (cb >= 0 && (
          cb === cCore?.ColorBlendType_Add ||
          cb === cCore?.ColorBlendType_AddGlow ||
          cb === cCore?.ColorBlendType_AddCompatible
        ));
        const isMul = f.multiply(cFlags) || (cb >= 0 && (
          cb === cCore?.ColorBlendType_Multiply ||
          cb === cCore?.ColorBlendType_MultiplyCompatible
        ));
        const isScr = cb >= 0 && cb === cCore?.ColorBlendType_Screen;
        if (isAdd) gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
        else if (isMul) gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
        else if (isScr) gl.blendFuncSeparate(gl.ONE_MINUS_DST_COLOR, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        else gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        gl.useProgram(this.mainProg);
        gl.uniform4f(this.mainLoc.mat, mat[0], mat[1], mat[2], mat[3]);
        gl.uniform2f(this.mainLoc.viewport, this.canvas.width, this.canvas.height);
        gl.uniform1f(this.mainLoc.opacity, opacity);
        if (multColors && multColors.length >= (i + 1) * 4) {
          const off = i * 4;
          gl.uniform4f(this.mainLoc.mult, multColors[off], multColors[off + 1], multColors[off + 2], multColors[off + 3]);
        } else {
          gl.uniform4f(this.mainLoc.mult, 1, 1, 1, 1);
        }
        if (screenColors && screenColors.length >= (i + 1) * 4) {
          const off = i * 4;
          gl.uniform4f(this.mainLoc.screen, screenColors[off], screenColors[off + 1], screenColors[off + 2], screenColors[off + 3]);
        } else {
          gl.uniform4f(this.mainLoc.screen, 0, 0, 0, 1);
        }
        gl.uniform1f(this.mainLoc.useMask, useMask ? 1 : 0);
        gl.uniform1f(this.mainLoc.invMask, useMask && f.invertedMask(cFlags) ? 1 : 0);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(this.mainLoc.tex, 0);
        if (useMask && this.maskTex) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
          gl.uniform1i(this.mainLoc.mask, 1);
        }

        gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, d.vertexPositions[i], gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(this.mainLoc.pos);
        gl.vertexAttribPointer(this.mainLoc.pos, 2, gl.FLOAT, false, 0, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBufs[i]);
        gl.enableVertexAttribArray(this.mainLoc.uv);
        gl.vertexAttribPointer(this.mainLoc.uv, 2, gl.FLOAT, false, 0, 0);

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBufs[i]);
        gl.drawElements(gl.TRIANGLES, idxCount, gl.UNSIGNED_SHORT, 0);
      }

      d.resetDynamicFlags?.();
      return true;
    }

    _renderMask(mIds, mCount, mat) {
      const gl = this.gl;
      const d = this.model.drawables;
      this._ensureMaskFbo(this.canvas.width, this.canvas.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFbo);
      gl.viewport(0, 0, this.maskW, this.maskH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.CULL_FACE);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.maskProg);
      gl.uniform4f(this.maskLoc.mat, mat[0], mat[1], mat[2], mat[3]);

      for (let k = 0; k < mCount; k++) {
        const mi = mIds[k];
        if (mi < 0 || mi >= d.count) continue;
        const cnt = d.indexCounts[mi];
        const tex = this.textures[d.textureIndices[mi]];
        if (!cnt || !tex) continue;
        gl.uniform1f(this.maskLoc.opacity, Math.max(0, d.opacities[mi]));
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(this.maskLoc.tex, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, d.vertexPositions[mi], gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(this.maskLoc.pos);
        gl.vertexAttribPointer(this.maskLoc.pos, 2, gl.FLOAT, false, 0, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBufs[mi]);
        gl.enableVertexAttribArray(this.maskLoc.uv);
        gl.vertexAttribPointer(this.maskLoc.uv, 2, gl.FLOAT, false, 0, 0);

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBufs[mi]);
        gl.drawElements(gl.TRIANGLES, cnt, gl.UNSIGNED_SHORT, 0);
      }
    }
  }

  /** 在无核心或加载异常时，在 2D 叠加层画一枚克制的小提示胶囊，不遮挡拖动。 */
  function paintNotice(ctx, text, theme) {
    if (!ctx || !text) return;
    const dark = theme === 'dark';
    ctx.save();
    ctx.font = '600 10px "Segoe UI Variable Text", "Microsoft YaHei UI", sans-serif';
    const padX = 10;
    const w = Math.min(LW - 16, ctx.measureText(text).width + padX * 2);
    const h = 22;
    const x = (LW - w) / 2;
    const y = LH * 0.44 - h / 2;
    ctx.fillStyle = dark ? 'rgba(28, 32, 39, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    ctx.strokeStyle = dark ? 'rgba(232, 176, 79, 0.7)' : 'rgba(182, 109, 13, 0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, 8);
    else ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = dark ? '#eceef2' : '#14171c';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, LW / 2, y + h / 2 + 0.5, w - 12);
    ctx.restore();
  }

  const exported = {
    DEFAULT_PARAM_MAP,
    mapSignedParam,
    mapUnitParam,
    shouldHideBuiltInDesk,
    buildFrontMask,
    evalMotionCurve,
    PhysicsRig,
    Live2dController,
    Live2dView,
    ensureCore,
    paintNotice,
  };

  root.PulsePetLive2d = exported;
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
})(typeof window !== 'undefined' ? window : globalThis);
