'use strict';
/*
 * 桌宠轻量 2D 骨骼与物理人偶引擎（零外部依赖，纯 Canvas 2D，对齐 288×224 逻辑画布，支持 2×/4× 高清等比图）：
 * - 单段肘轴 IK（pivot 锚定旋转 + 沿臂轴柔和透视伸缩，横截面粗细恒定，零断臂）；
 * - 双段 2-Bone IK（提供 shoulder + leftUpper/rightUpper 时解析求解肩→肘→手，大臂与小臂协同外展弯肘）；
 * - 与 #dp-img 的 bodyTransform（transform-origin: 50% 86%）数学完全同步，消除身体弹跳/侧移/微倾造成的肘部撕裂；
 * - rightIdle ↔ rightMouse 平滑位置插值 + 交叉淡入淡出，消除手在键盘和鼠标间瞬移；
 * - 头部跟随光标、蓝瞳眼球追踪、自然随机眨眼（含偶发双连眨）、柔和呼吸与 2 阶弹簧物理（耳/前发/挂件）。
 */
(function (root) {
  const LW = 288, LH = 224;
  const BODY_OX = LW * 0.5;
  const BODY_OY = LH * 0.86;
  const TAP_MS = 145;
  const MOUSE_BUSY_MS = 820;
  const KB_CY = 194;
  const MOUSE_BASE_X = 236, MOUSE_BASE_Y = 195;
  const MOUSE_RANGE_X = 26, MOUSE_RANGE_Y = 13;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const wrapAngle = a => {
    let r = (a + Math.PI) % (Math.PI * 2);
    if (r < 0) r += Math.PI * 2;
    return r - Math.PI;
  };

  const PUPPET_BODY_SLOTS = ['torso', 'leftUpper', 'rightUpper', 'backHair', 'earLeft', 'earRight', 'head', 'eyes', 'eyelids', 'frontHair', 'acc'];

  /** 只要提供了任意分层部件图，即由 Canvas 在同一帧内统一绘制身体 + 键鼠 + 前景臂（零 DOM/Canvas 帧错位）。 */
  function hasPuppetBody(petDesk) {
    const imgs = petDesk?.images;
    if (!imgs || typeof imgs !== 'object') return false;
    return PUPPET_BODY_SLOTS.some(slot => Boolean(imgs[slot]));
  }

  /** 是否启用关节锚定 IK 手臂（单段肘轴 IK 或双段 2-Bone IK）。 */
  function hasRiggedArms(petDesk) {
    const rig = petDesk?.rig;
    return Boolean(rig && (rig.leftArm || rig.rightArm));
  }

  /** 二阶阻尼弹簧积分（半隐式欧拉，dt 限幅保证休眠唤醒绝不发散）。 */
  function stepSpring(s, target, stiffness, damping, dt) {
    const force = (target - s.x) * stiffness - s.v * damping;
    s.v += force * dt;
    s.x += s.v * dt;
    if (Math.abs(s.x - target) < 0.0005 && Math.abs(s.v) < 0.002) {
      s.x = target;
      s.v = 0;
    }
    return s.x;
  }

  /**
   * 解析 2-Bone IK（余弦定理，O(1) 无迭代抖动）：
   * - bend = -1 表示肘向向量左侧弯（默认画面左臂向外展），bend = 1 表示向右弯（默认画面右臂向外展）；
   * - 目标略超 L1+L2 时平滑软拉伸至 maxStretch，避免肘关节瞬间弹直卡顿。
   */
  function solveTwoBoneIK(shoulder, target, L1, L2, bend = 1, maxStretch = 1.14) {
    const dx = target.x - shoulder.x;
    const dy = target.y - shoulder.y;
    const rawD = Math.hypot(dx, dy);
    const baseA = rawD > 1e-4 ? Math.atan2(dy, dx) : Math.PI * 0.5;
    const sum = Math.max(2, L1 + L2);
    const minD = Math.max(2, Math.abs(L1 - L2) + 0.6);
    const maxD = sum * maxStretch;
    const d = clamp(rawD, minD, maxD);
    let s1 = L1, s2 = L2;
    if (d > sum) {
      const k = d / sum;
      s1 = L1 * k;
      s2 = L2 * k;
    }
    const cosA = clamp((s1 * s1 + d * d - s2 * s2) / Math.max(1e-4, 2 * s1 * d), -1, 1);
    const angA = Math.acos(cosA);
    const sgn = bend < 0 ? -1 : 1;
    // Canvas 为 Y 轴向下坐标系：baseA - sgn * angA 使 bend=-1 向左(-x)外展、bend=1 向右(+x)外展
    const eAng = baseA - sgn * angA;
    const elbow = {
      x: shoulder.x + Math.cos(eAng) * s1,
      y: shoulder.y + Math.sin(eAng) * s1,
    };
    const end = {
      x: shoulder.x + Math.cos(baseA) * d,
      y: shoulder.y + Math.sin(baseA) * d,
    };
    return { elbow, end, scale1: s1 / Math.max(1e-4, L1), scale2: s2 / Math.max(1e-4, L2) };
  }

  /** 计算与 CSS #dp-img（transform-origin: 50% 86%）完全一致的 288×224 身体变换参数。 */
  function bodyMatrix(state, now, reducedMotion, breathWave = 0, breathAmp = 0) {
    if (reducedMotion || !state) {
      return { dx: 0, dy: 0, rad: 0, sx: 1, sy: 1, breathY: 0, breathSy: 1 };
    }
    const shy = state.coverT > 0.2 ? Math.sin(now * 0.0046) * 2.2 * state.coverT : 0;
    const dx = state.bodyShiftX * 2.0;
    const dy = state.bodyBob * 2.8;
    const deg = state.bodyTilt + shy;
    const sx = 1 + state.bodyBob * 0.018;
    const sy = 1 - state.bodyBob * 0.015;
    const breathSy = 1 + breathWave * 0.0085 * breathAmp;
    const breathY = -breathWave * 0.85 * breathAmp;
    return { dx, dy, rad: deg * Math.PI / 180, sx, sy, breathY, breathSy };
  }

  /** 将 288×224 本地坐标点映射到经过 bodyMatrix + 呼吸后的世界坐标。 */
  function mapBodyPoint(pt, bm) {
    let x = pt.x - BODY_OX;
    let y = pt.y - BODY_OY;
    y = y * bm.breathSy + bm.breathY;
    x *= bm.sx;
    y *= bm.sy;
    const c = Math.cos(bm.rad), s = Math.sin(bm.rad);
    const rx = x * c - y * s;
    const ry = x * s + y * c;
    return { x: BODY_OX + bm.dx + rx, y: BODY_OY + bm.dy + ry };
  }

  function applyBodyCanvasTransform(ctx, bm) {
    ctx.translate(BODY_OX + bm.dx, BODY_OY + bm.dy);
    ctx.rotate(bm.rad);
    ctx.scale(bm.sx, bm.sy * bm.breathSy);
    ctx.translate(-BODY_OX, -BODY_OY + bm.breathY / Math.max(0.5, bm.breathSy));
  }

  function drawContainBottom(ctx, img) {
    const nw = img.naturalWidth || img.width || LW;
    const nh = img.naturalHeight || img.height || LH;
    if (nw <= 0 || nh <= 0) return;
    const k = Math.min(LW / nw, LH / nh);
    const dw = nw * k, dh = nh * k;
    ctx.drawImage(img, (LW - dw) * 0.5, LH - dh, dw, dh);
  }

  /**
   * 锚定绘制肢体/袖段：
   * - 本地关节 p0 严格落到世界坐标 p1（误差 0 px）；
   * - 沿 p0→t0 轴旋转对齐 p1→t1（可选 maxDeg 限幅），仅沿臂轴做柔和透视伸缩，横截面宽度恒定（球形关节不变形）。
   */
  function drawSegmentPinned(ctx, img, p0, t0, p1, t1, opts) {
    if (!img) return;
    const maxDeg = opts?.maxDeg ?? 0;
    const minScale = opts?.minScale ?? 0.86;
    const maxScale = opts?.maxScale ?? 1.18;
    const alpha = opts?.alpha ?? 1;
    if (alpha <= 0.005) return;
    const vx0 = t0.x - p0.x, vy0 = t0.y - p0.y;
    const vx1 = t1.x - p1.x, vy1 = t1.y - p1.y;
    const l0 = Math.hypot(vx0, vy0), l1 = Math.hypot(vx1, vy1);
    const a0 = Math.atan2(vy0, vx0);
    let da = l0 > 0.5 && l1 > 0.5 ? wrapAngle(Math.atan2(vy1, vx1) - a0) : 0;
    if (maxDeg > 0) {
      const lim = maxDeg * Math.PI / 180;
      da = clamp(da, -lim, lim);
    }
    const sAlong = l0 > 0.5 && l1 > 0.5 ? clamp(l1 / l0, minScale, maxScale) : 1;
    ctx.save();
    if (alpha < 0.995) ctx.globalAlpha *= alpha;
    ctx.translate(p1.x, p1.y);
    ctx.rotate(a0 + da);
    ctx.scale(sAlong, 1);
    ctx.rotate(-a0);
    ctx.translate(-p0.x, -p0.y);
    drawContainBottom(ctx, img);
    ctx.restore();
  }

  function mapKbPt(x, y, kbOffsetY, kbScale, kbOffsetX = 0) {
    if (kbOffsetX === 0 && kbOffsetY === 0 && kbScale === 1) return { x, y };
    return {
      x: LW * 0.5 + kbOffsetX + (x - LW * 0.5) * kbScale,
      y: KB_CY + kbOffsetY + (y - KB_CY) * kbScale,
    };
  }

  class PuppetState {
    constructor() {
      this.reset();
    }

    reset() {
      this.lastAt = 0;
      this.prevHeadX = 0;
      this.prevHeadY = 0;
      this.prevBodyBob = 0;
      this.prevKeyAt = -10000;
      this.lookX = 0;
      this.lookY = 0;
      this.headRot = { x: 0, v: 0 };
      this.headX = { x: 0, v: 0 };
      this.headY = { x: 0, v: 0 };
      this.earL = { x: 0, v: 0 };
      this.earR = { x: 0, v: 0 };
      this.hairRot = { x: 0, v: 0 };
      this.hairX = { x: 0, v: 0 };
      this.accRot = { x: 0, v: 0 };
      this.mouseBlend = 0;
      this.leftTip = null;
      this.rightKbTip = null;
      this.rightMouseTip = null;
      this.breathPhase = 0;
      this.blinkAt = 0;
      this.blinkDouble = false;
      this.blinkT = 0;
      this.blinkSeed = 17;
      this._cachedPose = null;
    }

    _nextRand() {
      this.blinkSeed = (this.blinkSeed * 1664525 + 1013904223) >>> 0;
      return this.blinkSeed / 4294967296;
    }

    /** 步进一次物理、眨眼、呼吸、视线与左右手目标插值。 */
    step(now, deskState, petDesk, opts) {
      const reducedMotion = Boolean(opts?.reducedMotion);
      const look = opts?.look || null;
      const mood = opts?.mood || 'ok';
      const kbOffsetX = opts?.kbOffsetX || 0;
      const kbOffsetY = opts?.kbOffsetY || 0;
      const kbScale = opts?.kbScale || 1;
      const rig = petDesk?.rig || {};

      const dt = this.lastAt ? clamp((now - this.lastAt) / 1000, 0.001, 0.05) : 0.016;
      this.lastAt = now;

      if (reducedMotion) {
        this.lookX = 0; this.lookY = 0;
        this.headRot.x = this.headRot.v = 0;
        this.headX.x = this.headX.v = 0;
        this.headY.x = this.headY.v = 0;
        this.earL.x = this.earL.v = 0;
        this.earR.x = this.earR.v = 0;
        this.hairRot.x = this.hairRot.v = 0;
        this.hairX.x = this.hairX.v = 0;
        this.accRot.x = this.accRot.v = 0;
        this.blinkT = 0;
        this.breathPhase = 0;
      } else {
        const phys = typeof rig.physics === 'number' && Number.isFinite(rig.physics) ? clamp(rig.physics, 0, 2) : 1;
        const breathAmp = typeof rig.breath === 'number' && Number.isFinite(rig.breath) ? clamp(rig.breath, 0, 2) : 1;
        this.breathPhase = (this.breathPhase + dt * 1.95) % (Math.PI * 2);

        // 视线：ctl.look 通常落在约 [-2, 2] × [-1.5, 1.5]；打字时微微低头瞟向键盘方向
        const covering = Boolean(deskState?.covering);
        const typingNow = Boolean(deskState && !covering && (now - deskState.lastKeyAt < 450 || deskState.heldKeys?.size > 0));
        let tx = 0, ty = 0;
        if (!covering) {
          if (look && Number.isFinite(look.x) && Number.isFinite(look.y)) {
            tx = clamp(look.x / 2.0, -1, 1);
            ty = clamp(look.y / 1.5, -1, 1);
          }
          if (typingNow) {
            tx = lerp(tx, clamp((deskState.bodyShiftX || 0) / 4.2, -0.7, 0.7), 0.35);
            ty = lerp(ty, 0.45, 0.38);
          }
        }
        const lk = 1 - Math.exp(-dt * 14);
        this.lookX = lerp(this.lookX, tx, lk);
        this.lookY = lerp(this.lookY, ty, lk);

        // 敲键脉冲：让耳朵、白毛刘海与挂件有轻微清脆弹性回弹
        let keyKick = 0;
        if (deskState && deskState.lastKeyAt > this.prevKeyAt && now - deskState.lastKeyAt < 120) {
          this.prevKeyAt = deskState.lastKeyAt;
          keyKick = 1.0;
        }
        const bobVel = deskState ? (deskState.bodyBob - this.prevBodyBob) / dt : 0;
        this.prevBodyBob = deskState ? deskState.bodyBob : 0;

        const maxHeadDeg = typeof rig.headDeg === 'number' && Number.isFinite(rig.headDeg) ? clamp(rig.headDeg, 0, 25) : 6;
        const maxHeadShift = typeof rig.headShift === 'number' && Number.isFinite(rig.headShift) ? clamp(rig.headShift, 0, 12) : 2.5;
        const headTargetRot = this.lookX * maxHeadDeg * 0.85 + (deskState?.bodyTilt || 0) * 0.55;
        const headTargetX = this.lookX * maxHeadShift;
        const headTargetY = this.lookY * maxHeadShift * 0.55 + (deskState?.bodyBob || 0) * 1.4 - Math.sin(this.breathPhase) * 0.45 * breathAmp;

        stepSpring(this.headRot, headTargetRot, 120, 14, dt);
        stepSpring(this.headX, headTargetX, 130, 15, dt);
        stepSpring(this.headY, headTargetY, 130, 15, dt);

        const hvx = (this.headX.x - this.prevHeadX) / dt;
        const hvy = (this.headY.x - this.prevHeadY) / dt;
        this.prevHeadX = this.headX.x;
        this.prevHeadY = this.headY.x;

        if (phys > 0) {
          if (keyKick > 0) {
            this.earL.v -= 28 * phys;
            this.earR.v += 26 * phys;
            this.hairRot.v += ((deskState?.bodyShiftX || 0) >= 0 ? -18 : 18) * phys;
            this.accRot.v += 22 * phys;
          }
          const droop = covering ? 6.5 : (mood === 'empty' ? 5.5 : (mood === 'tight' ? 2.5 : 0));
          const earBreath = Math.sin(this.breathPhase - 0.5) * 1.3 * breathAmp * phys;
          const bobPush = clamp(bobVel * 0.32 + hvy * 0.22, -8, 8) * phys;
          stepSpring(this.earL, -droop - earBreath - bobPush, 165, 10.5, dt);
          stepSpring(this.earR, droop + earBreath + bobPush, 152, 10.0, dt);

          const hairTargetRot = clamp(-hvx * 0.14 - this.headRot.x * 0.22, -7, 7) * phys;
          const hairTargetX = clamp(-hvx * 0.045, -2.2, 2.2) * phys;
          stepSpring(this.hairRot, hairTargetRot, 115, 8.8, dt);
          stepSpring(this.hairX, hairTargetX, 140, 10.5, dt);

          const accTarget = clamp(-(deskState?.bodyShiftX || 0) * 0.75 - hvx * 0.12, -10, 10) * phys;
          stepSpring(this.accRot, accTarget, 90, 7.2, dt);
        } else {
          this.earL.x = this.earR.x = this.hairRot.x = this.hairX.x = this.accRot.x = 0;
        }

        // 自然随机眨眼（含 20% 双连眨）
        if (rig.blink !== false && petDesk?.images?.eyelids) {
          if (!this.blinkAt || now > this.blinkAt + 5000) {
            this.blinkAt = now + 1800 + this._nextRand() * 3400;
            this.blinkDouble = this._nextRand() < 0.22;
          }
          const e = now - this.blinkAt;
          const dur = 165;
          const evalBlink = t => (t < 0 || t > dur) ? 0 : (t < 68 ? t / 68 : 1 - (t - 68) / (dur - 68));
          let bt = evalBlink(e);
          if (this.blinkDouble) {
            const e2 = e - 230;
            bt = Math.max(bt, evalBlink(e2));
            if (e2 > dur) {
              this.blinkAt = now + 2800 + this._nextRand() * 3400;
              this.blinkDouble = this._nextRand() < 0.22;
            }
          } else if (e > dur) {
            this.blinkAt = now + 2600 + this._nextRand() * 3400;
            this.blinkDouble = this._nextRand() < 0.22;
          }
          this.blinkT = clamp(bt, 0, 1);
        } else {
          this.blinkT = 0;
        }
      }

      // 手部状态与平滑交叉混合（rightIdle ↔ rightMouse 无瞬移）
      let hasHeldLeft = false, hasHeldRight = false;
      if (deskState?.heldKeys?.size) {
        for (const item of deskState.heldKeys.values()) {
          if (item.hand === 'left') hasHeldLeft = true;
          else if (item.hand === 'right') hasHeldRight = true;
        }
      }
      const covering = Boolean(deskState?.covering);
      const leftDown = !covering && Boolean((deskState?.leftTap && now - deskState.leftTap.at < TAP_MS) || hasHeldLeft);
      const rightDown = !covering && Boolean((deskState?.rightTap && now - deskState.rightTap.at < TAP_MS) || hasHeldRight);
      const rightTyping = !covering && Boolean((deskState?.rightTap && now - deskState.rightTap.at < TAP_MS + 180) || hasHeldRight);
      const mouseBusy = !covering && Boolean(deskState && (deskState.mouseLeft || deskState.mouseRight || now - deskState.lastMouseActiveAt < MOUSE_BUSY_MS));
      const rightOnMouse = !rightTyping && mouseBusy;
      const mouseClicking = rightOnMouse && Boolean(deskState?.mouseLeft || deskState?.mouseRight);

      const wantMouseBlend = rightOnMouse && Boolean(petDesk?.images?.rightMouse || petDesk?.images?.rightClick) ? 1 : 0;
      const mbK = reducedMotion ? 1 : (1 - Math.exp(-dt * 26));
      this.mouseBlend = lerp(this.mouseBlend, wantMouseBlend, mbK);
      if (Math.abs(this.mouseBlend - wantMouseBlend) < 0.01) this.mouseBlend = wantMouseBlend;

      // 预解本帧身体矩阵与双臂世界坐标（back 与 front 共享同一份解，零误差）
      const rawTrack = typeof petDesk?.track === 'number' && Number.isFinite(petDesk.track) ? clamp(petDesk.track, 0, 1) : 0.35;
      const track = reducedMotion ? 0 : rawTrack;
      const breathWave = reducedMotion ? 0 : Math.sin(this.breathPhase);
      const breathAmp = hasPuppetBody(petDesk) ? (typeof rig.breath === 'number' && Number.isFinite(rig.breath) ? clamp(rig.breath, 0, 2) : 1) : 0;
      const bm = bodyMatrix(deskState, now, reducedMotion, breathWave, breathAmp);

      const tk = reducedMotion ? 1 : (1 - Math.exp(-dt * 34));
      const solveArm = (side, armRig, imgs) => {
        if (!armRig) return null;
        const isLeft = side === 'left';
        const shoulderW = armRig.shoulder ? mapBodyPoint(armRig.shoulder, bm) : null;
        const elbowW = mapBodyPoint(armRig.elbow, bm);
        const kbTipBase = armRig.tip;
        const paw = isLeft ? deskState?.leftPaw : deskState?.rightPaw;
        const isDown = isLeft ? leftDown : rightDown;
        const held = isLeft ? hasHeldLeft : hasHeldRight;
        const restX = isLeft ? 86 : 186;
        const restY = 170;

        // 键盘目标点：静止时严格等于 mapBodyPoint(tip)（或原位 tip，与原画 0px 偏差！）
        let wantKbX = kbTipBase.x;
        let wantKbY = kbTipBase.y;
        if (paw && track > 0) {
          const pawMapped = mapKbPt(paw.x, paw.y, kbOffsetY, kbScale, kbOffsetX);
          const restMapped = mapKbPt(restX, restY, kbOffsetY, kbScale, kbOffsetX);
          const dx = (pawMapped.x - restMapped.x) * clamp(0.45 + track * 0.55, 0, 1);
          const dy = (pawMapped.y - restMapped.y) * clamp(0.45 + track * 0.55, 0, 1);
          wantKbX += dx;
          wantKbY += dy;
        }
        const tapSlot = isLeft ? 'leftTap' : 'rightTap';
        const idleSlot = isLeft ? 'leftIdle' : 'rightIdle';
        const hasTapImg = Boolean(imgs?.[tapSlot]);
        const amt = Math.max(paw?.squash || 0, held ? 0.65 : 0);
        if (!reducedMotion && amt > 0.01) {
          wantKbY += (hasTapImg ? 1.8 : 4.2) * amt;
        }
        const prevKb = isLeft ? this.leftTip : this.rightKbTip;
        const curKb = prevKb
          ? { x: lerp(prevKb.x, wantKbX, tk), y: lerp(prevKb.y, wantKbY, tk) }
          : { x: wantKbX, y: wantKbY };
        if (isLeft) this.leftTip = curKb;
        else this.rightKbTip = curKb;

        // 鼠标目标点（仅右臂）
        let curMouse = null;
        const mouseElbowLocal = armRig.mouseElbow || armRig.elbow;
        const mouseTipLocal = armRig.mouseTip || { x: MOUSE_BASE_X - 2 + kbOffsetX, y: MOUSE_BASE_Y - 5 + kbOffsetY };
        if (!isLeft && (imgs?.rightMouse || imgs?.rightClick)) {
          const mTrack = track > 0 ? clamp(0.65 + track * 0.35, 0, 1) : 0;
          const mdx = deskState ? (deskState.smx - 0.5) * MOUSE_RANGE_X * kbScale * mTrack : 0;
          const mdy = deskState ? (deskState.smy - 0.5) * MOUSE_RANGE_Y * kbScale * mTrack : 0;
          const clickAmt = deskState ? Math.max(deskState.mouseLeftPress || 0, deskState.mouseRightPress || 0) : 0;
          const clickDy = reducedMotion ? 0 : (imgs?.rightClick ? 1.2 : 2.6) * clickAmt;
          const wantMX = mouseTipLocal.x + mdx;
          const wantMY = mouseTipLocal.y + mdy + clickDy;
          curMouse = this.rightMouseTip
            ? { x: lerp(this.rightMouseTip.x, wantMX, tk), y: lerp(this.rightMouseTip.y, wantMY, tk) }
            : { x: wantMX, y: wantMY };
          this.rightMouseTip = curMouse;
        }

        const mb = isLeft ? 0 : this.mouseBlend;
        const upperSlot = isLeft ? 'leftUpper' : 'rightUpper';
        const useTwoBone = Boolean(shoulderW && imgs?.[upperSlot]);
        const bend = armRig.bend ?? (isLeft ? -1 : 1);
        const maxDeg = armRig.maxDeg ?? 28;
        const minScale = armRig.minScale ?? 0.86;
        const maxScale = armRig.maxScale ?? 1.18;

        let upper = null;
        let kbElbowW = elbowW;
        let mouseElbowW = mapBodyPoint(mouseElbowLocal, bm);
        let kbEndW = curKb;
        let mouseEndW = curMouse;

        if (useTwoBone) {
          const blendTip = curMouse ? { x: lerp(curKb.x, curMouse.x, mb), y: lerp(curKb.y, curMouse.y, mb) } : curKb;
          const refElbow = curMouse ? { x: lerp(armRig.elbow.x, mouseElbowLocal.x, mb), y: lerp(armRig.elbow.y, mouseElbowLocal.y, mb) } : armRig.elbow;
          const refTip = curMouse ? { x: lerp(kbTipBase.x, mouseTipLocal.x, mb), y: lerp(kbTipBase.y, mouseTipLocal.y, mb) } : kbTipBase;
          const L1 = Math.hypot(refElbow.x - armRig.shoulder.x, refElbow.y - armRig.shoulder.y);
          const L2 = Math.hypot(refTip.x - refElbow.x, refTip.y - refElbow.y);
          const ik = solveTwoBoneIK(shoulderW, blendTip, L1, L2, bend, Math.max(1.06, maxScale));
          upper = {
            slot: upperSlot,
            src: imgs[upperSlot],
            p0: armRig.shoulder,
            t0: armRig.elbow,
            p1: shoulderW,
            t1: ik.elbow,
            minScale: 0.85,
            maxScale: Math.max(1.14, maxScale),
          };
          kbElbowW = ik.elbow;
          mouseElbowW = ik.elbow;
          kbEndW = ik.end;
          mouseEndW = ik.end;
        }

        const kbSlot = isDown ? (imgs?.[tapSlot] ? tapSlot : idleSlot) : (imgs?.[idleSlot] ? idleSlot : tapSlot);
        const mouseSlot = mouseClicking ? (imgs?.rightClick ? 'rightClick' : 'rightMouse') : (imgs?.rightMouse ? 'rightMouse' : 'rightClick');
        return {
          side,
          useTwoBone,
          upper,
          kb: imgs?.[kbSlot] ? { slot: kbSlot, src: imgs[kbSlot], p0: armRig.elbow, t0: kbTipBase, p1: kbElbowW, t1: kbEndW, alpha: 1 - mb, maxDeg: useTwoBone ? 0 : maxDeg, minScale, maxScale } : null,
          mouse: !isLeft && curMouse && imgs?.[mouseSlot] && mb > 0.01 ? { slot: mouseSlot, src: imgs[mouseSlot], p0: mouseElbowLocal, t0: mouseTipLocal, p1: mouseElbowW, t1: mouseEndW, alpha: mb, maxDeg: useTwoBone ? 0 : maxDeg, minScale, maxScale } : null,
        };
      };

      this._cachedPose = {
        now,
        bm,
        reducedMotion,
        left: solveArm('left', rig.leftArm, petDesk?.images),
        right: solveArm('right', rig.rightArm, petDesk?.images),
      };
      return this._cachedPose;
    }

    /** 是否仍需继续推进下一帧（人偶呼吸/眨眼/物理未静止，或左右手交叉过渡尚未落稳）。 */
    isBusy(petDesk, reducedMotion = false) {
      if (reducedMotion) return false;
      if (hasPuppetBody(petDesk)) return true;
      if (this.mouseBlend > 0.01 && this.mouseBlend < 0.99) return true;
      const springs = [this.headRot, this.headX, this.headY, this.earL, this.earR, this.hairRot, this.hairX, this.accRot];
      return springs.some(s => Math.abs(s.v) > 0.05);
    }

    /** 绘制键盘后方的人偶层级（躯干、挂件、双骨上臂、后发、左右耳、头、眼球、眨眼、前发）。 */
    paintBack(ctx, petDesk, getImage, onLoad) {
      const imgs = petDesk?.images;
      const pose = this._cachedPose;
      if (!imgs || !pose) return;
      const rig = petDesk.rig || {};
      const { bm } = pose;
      const imgOf = slot => (imgs[slot] ? getImage(imgs[slot], onLoad) : null);

      // 1. 躯干（优先 torso，回退 body）
      const torsoImg = imgOf('torso') || imgOf('body');
      ctx.save();
      applyBodyCanvasTransform(ctx, bm);
      if (torsoImg) drawContainBottom(ctx, torsoImg);
      // 抽绳/拉链挂件物理摆动
      const accImg = imgOf('acc');
      if (accImg) {
        const ap = rig.acc || { x: LW * 0.5, y: 100 };
        ctx.save();
        ctx.translate(ap.x, ap.y);
        ctx.rotate(this.accRot.x * Math.PI / 180);
        ctx.translate(-ap.x, -ap.y);
        drawContainBottom(ctx, accImg);
        ctx.restore();
      }
      ctx.restore();

      // 2. 双骨 2-Bone IK 上臂（画在躯干之后或之前均可；肩部圆头压在躯干肩位上、位于键盘后方）
      for (const arm of [pose.left, pose.right]) {
        if (arm?.upper) {
          const ui = getImage(arm.upper.src, onLoad);
          if (ui) drawSegmentPinned(ctx, ui, arm.upper.p0, arm.upper.t0, arm.upper.p1, arm.upper.t1, arm.upper);
        }
      }

      // 3. 头部层级（绕 neck 锚点偏转 + 微视差 + 耳/前发 2 阶弹簧物理 + 蓝瞳追踪 + 自动眨眼）
      const hasHeadParts = imgs.backHair || imgs.earLeft || imgs.earRight || imgs.head || imgs.eyes || imgs.eyelids || imgs.frontHair;
      if (!hasHeadParts) return;
      const neck = rig.neck || { x: LW * 0.5, y: 82 };
      const eyeRx = rig.eyeRange?.x ?? 2.8;
      const eyeRy = rig.eyeRange?.y ?? 1.6;
      const ex = this.lookX * eyeRx;
      const ey = this.lookY * eyeRy;

      ctx.save();
      applyBodyCanvasTransform(ctx, bm);
      ctx.translate(neck.x + this.headX.x, neck.y + this.headY.x);
      ctx.rotate(this.headRot.x * Math.PI / 180);
      ctx.translate(-neck.x, -neck.y);

      // 后发（轻微反向视差营造 2.5D 立体深度）
      const backHairImg = imgOf('backHair');
      if (backHairImg) {
        ctx.save();
        ctx.translate(-this.headX.x * 0.35 + this.hairX.x * 0.5, -this.headY.x * 0.25);
        drawContainBottom(ctx, backHairImg);
        ctx.restore();
      }

      // 左/右熊耳（独立 2 阶弹簧摆动）
      const drawEar = (slot, pivot, rotDeg) => {
        const ei = imgOf(slot);
        if (!ei) return;
        ctx.save();
        ctx.translate(pivot.x, pivot.y);
        ctx.rotate(rotDeg * Math.PI / 180);
        ctx.translate(-pivot.x, -pivot.y);
        drawContainBottom(ctx, ei);
        ctx.restore();
      };
      drawEar('earLeft', rig.earLeft || { x: neck.x - 24, y: neck.y - 42 }, this.earL.x);
      drawEar('earRight', rig.earRight || { x: neck.x + 24, y: neck.y - 42 }, this.earR.x);

      // 头底 + 口罩 + 眼白
      const headImg = imgOf('head');
      if (headImg) drawContainBottom(ctx, headImg);

      // 眼球瞳孔（随光标丝滑移动）
      const eyesImg = imgOf('eyes');
      if (eyesImg && this.blinkT < 0.92) {
        ctx.save();
        ctx.translate(ex, ey);
        drawContainBottom(ctx, eyesImg);
        ctx.restore();
      }

      // 眨眼眼皮
      const lidsImg = imgOf('eyelids');
      if (lidsImg && this.blinkT > 0.05) {
        ctx.save();
        ctx.globalAlpha *= clamp(this.blinkT * 1.15, 0, 1);
        drawContainBottom(ctx, lidsImg);
        ctx.restore();
      }

      // 白毛前发（正向微视差 + 弹簧延迟晃动）
      const frontHairImg = imgOf('frontHair');
      if (frontHairImg) {
        const fp = rig.frontHair || { x: neck.x, y: neck.y - 46 };
        ctx.save();
        ctx.translate(fp.x + this.headX.x * 0.28 + this.hairX.x, fp.y + this.headY.x * 0.18);
        ctx.rotate(this.hairRot.x * Math.PI / 180);
        ctx.translate(-fp.x, -fp.y);
        drawContainBottom(ctx, frontHairImg);
        ctx.restore();
      }

      ctx.restore();
    }

    /** 绘制键盘上方的前景手臂/手套层（单段肘轴 IK 或 2-Bone IK，带 rightIdle ↔ rightMouse 平滑过渡）。 */
    paintArmsFront(ctx, petDesk, getImage, onLoad) {
      const pose = this._cachedPose;
      if (!pose || !petDesk?.images) return;
      for (const arm of [pose.left, pose.right]) {
        if (!arm) continue;
        if (arm.kb && arm.kb.alpha > 0.01) {
          const ki = getImage(arm.kb.src, onLoad);
          if (ki) drawSegmentPinned(ctx, ki, arm.kb.p0, arm.kb.t0, arm.kb.p1, arm.kb.t1, arm.kb);
        }
        if (arm.mouse && arm.mouse.alpha > 0.01) {
          const mi = getImage(arm.mouse.src, onLoad);
          if (mi) drawSegmentPinned(ctx, mi, arm.mouse.p0, arm.mouse.t0, arm.mouse.p1, arm.mouse.t1, arm.mouse);
        }
      }
    }
  }

  root.PulsePetPuppet = {
    LW,
    LH,
    BODY_OX,
    BODY_OY,
    PUPPET_BODY_SLOTS,
    hasPuppetBody,
    hasRiggedArms,
    stepSpring,
    solveTwoBoneIK,
    bodyMatrix,
    mapBodyPoint,
    drawSegmentPinned,
    PuppetState,
  };
})(typeof window !== 'undefined' ? window : globalThis);
