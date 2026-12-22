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
  /** 桌前近景 ↔ 全身机位过渡时长（毫秒）：R3 保持兼容时长；R4 启用两段式入桌（先轻倾身落位，再 >=300ms 缓动拉近）。 */
  const DESK_IN_MS = 220;
  const DESK_OUT_MS = 280;
  const DESK_IN_R4_MS = 380;
  const DESK_IN_LEAD_MS = 60;
  const DESK_OUT_R4_MS = 320;
  /** R5 桌前近景 ↔ 全身缓平台缩放时长（入桌 1240ms，退桌 1140ms；两端 12% 柔启，换身处 ~0.22×，确保 16ms/32ms 均 <= 7.0%）。 */
  const DESK_IN_R5_MS = 1240;
  const DESK_OUT_R5_MS = 1140;
  /** R5 整身角速度/位移动态上限（严格 <= 2.05°/16ms 与 <= 1.6 st/16ms，彻底根治 drag_shake 与落地跳帧）。 */
  const R5_SLEW_RAD_PER_S = (2.05 * Math.PI) / 180 / 0.016;
  const R5_SLEW_ST_PER_S = 1.6 / 0.016;
  /** 捂眼偷看循环：R3 保留 2300/4200ms；R4 提前至 650ms 首次指缝偷看并每 2200ms 重复，确保短密码窗也鲜活。 */
  const PEEK_PERIOD_MS = 4200;
  const PEEK_AT_MS = 2300;
  const PEEK_HOLD_MS = 1150;
  const PEEK_R4_FIRST_MS = 650;
  const PEEK_R4_PERIOD_MS = 2200;
  const PEEK_R4_HOLD_MS = 750;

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
    deskMode: ['ParamDeskMode', 'ParamSeatedMode'],
    deskBlend: ['ParamDeskBlend'],
    privacyPeek: ['ParamPrivacyPeek'],
    armLForm: ['ParamArmLForm'],
    armRForm: ['ParamArmRForm'],
    fingerL: ['ParamFingerL'],
    fingerR: ['ParamFingerR'],
    sleepMode: ['ParamSleepMode'],
    sleepCycle: ['ParamSleepCycle'],
    workMode: ['ParamWorkMode'],
    workBeat: ['ParamWorkBeat'],
    workAlt: ['ParamWorkAlt'],
    workGaze: ['ParamWorkGaze'],
    radarSweep: ['ParamRadarSweep'],
    armLShoulder: ['ParamArmLShoulder'],
    armLElbow: ['ParamArmLElbow'],
    armLWrist: ['ParamArmLWrist'],
    armRShoulder: ['ParamArmRShoulder'],
    armRElbow: ['ParamArmRElbow'],
    armRWrist: ['ParamArmRWrist'],
    handLX: ['ParamHandLX'],
    handLY: ['ParamHandLY'],
    handRX: ['ParamHandRX'],
    handRY: ['ParamHandRY'],
    handLTilt: ['ParamHandLTilt'],
    handRTilt: ['ParamHandRTilt'],
    actPose: ['ParamActPose'],
    actCycle: ['ParamActCycle'],
    actPhase: ['ParamActPhase'],
    // v4.5 Fix7 独立医疗包治愈特效门控（0..1）
    restockVfx: ['ParamRestockVfx'],
    // v4.5 Fix9 真 60 FPS 骨骼关节链庆祝/单手补能动画进度（0..2.1 / 0..2.0）
    celAnim: ['ParamCelAnim'],
    rstAnim: ['ParamRstAnim'],
    // 拎起悬空（live2d.hang 的模型）：两条腿与双臂各自摆动 / 蹬腿，被捏起的后背布料往上扯，可选横趴头位切换
    legL: ['ParamLegL'],
    legR: ['ParamLegR'],
    kickL: ['ParamKickL'],
    kickR: ['ParamKickR'],
    dragPull: ['ParamDragPull'],
    dragMode: ['ParamDragMode'],
    dragArmL: ['ParamDragArmL'],
    dragArmR: ['ParamDragArmR'],
    // v4.5 R4：单轴主可见性门控、站姿骨骼微动、连续状态阶段、待机微动作、多阶段捂眼与全量 physics3 物理输入
    standBodyVis: ['ParamStandBodyVis'],
    idleArmsVis: ['ParamIdleArmsVis'],
    idleArmL: ['ParamIdleArmL'],
    idleArmR: ['ParamIdleArmR'],
    breathChest: ['ParamBreathChest'],
    crouch: ['ParamCrouch'],
    actBlend: ['ParamActBlend'],
    actStage: ['ParamActStage'],
    vfxPhase: ['ParamVfxPhase'],
    idleMicro: ['ParamIdleMicro'],
    idleMicroBlend: ['ParamIdleMicroBlend'],
    sleepStage: ['ParamSleepStage'],
    sleepBreath: ['ParamSleepBreath'],
    sleepShift: ['ParamSleepShift'],
    dragStage: ['ParamDragStage'],
    dragHeadDroop: ['ParamDragHeadDroop'],
    workBlend: ['ParamWorkBlend'],
    workSub: ['ParamWorkSub'],
    privacyStage: ['ParamPrivacyStage'],
    accelX: ['ParamAccelX'],
    accelY: ['ParamAccelY'],
    gravityTilt: ['ParamGravityTilt'],
    // v4.5 R5 Stage 2：共享 3-DOF 关节站姿臂、躯干/深蹲/腿姿变形器、手持道具、护眼刘海与闭眼款式、Match-Pose 连续旋转桥
    armRHand: ['ParamArmRHand'],
    armLHand: ['ParamArmLHand'],
    armRFrontZ: ['ParamArmRFrontZ'],
    armLFrontZ: ['ParamArmLFrontZ'],
    torsoBend: ['ParamTorsoBend'],
    torsoCrouch: ['ParamTorsoCrouch'],
    legStance: ['ParamLegStance'],
    propKeypad: ['ParamPropKeypad'],
    eyeCloseStyle: ['ParamEyeCloseStyle'],
    bangLift: ['ParamBangLift'],
    dragBridgeRot: ['ParamDragBridgeRot'],
    sleepRise: ['ParamSleepRise'],
    sleepBridgeRot: ['ParamSleepBridgeRot'],
    // v4.5 R5 Arm-Fix：粗壮手绘定格姿态库（ParamArmPose 0..38）+ 8×8 过渡变形 + 领口头位同步
    armPose: ['ParamArmPose'],
    armMorph: ['ParamArmMorph'],
    idleEntryId: ['ParamIdleEntryId'],
    idleEntryT: ['ParamIdleEntryT'],
    baseTorsoVis: ['ParamBaseTorsoVis'],
    legsOnlyVis: ['ParamLegsOnlyVis'],
    idleArmLVis: ['ParamIdleArmLVis'],
    idleArmRVis: ['ParamIdleArmRVis'],
    waveHand: ['ParamWaveHand'],
    actHeadX: ['ParamActHeadX'],
    actHeadY: ['ParamActHeadY'],
  };

  /** 拎起悬空时捏住处默认在舞台里的高度（288×224 舞台 Y）：主进程把窗口挪到让它对准鼠标。 */
  const HANG_TOP = 7;
  /** 松手后保持悬空的样子往下掉多久（秒），然后才是落地挤压与回弹。 */
  const HANG_DROP_S = 0.095;
  /** 落地挤压与阻尼回弹时长（秒）。 */
  const LAND_DUR_S = 0.34;
  /** 拎起后多久从初抓表情（drag）切到悬停认命表情（dragHold，模型配置时生效）。 */
  const DRAG_HOLD_EXPR_S = 0.6;

  /** 全身原生动作编码（ParamActPose）：0 = 常态站姿，1..10 = 挥手/思考/紧张/见底/被戳/惊吓/眩晕/庆祝/拎起/打盹，11/12 = 左右不镜像贴边探头，13..16 = 补能/哈欠/苏醒/张望。 */
  const ACT_POSE = {
    idle: 0,
    wave: 1,
    think: 2,
    tight: 3,
    empty: 4,
    poke: 5,
    startle: 6,
    dizzy: 7,
    celebrate: 8,
    drag: 9,
    doze: 10,
    peek: 11,
    // 贴右边探头：独立不镜像姿势（模型 ParamActPose 上限不到 12 时退回 11）
    peekR: 12,
    // v4.5 R4 独立动作编码（模型上限不到时自动回退至旧编码或站姿）
    restock: 13,
    yawn: 14,
    wake: 15,
    lookaround: 16,
    // v4.5 Fix7 独立动作编码（冷静举牌/医疗包伸手拿取、左右贴边偶发挥手变体）
    celebrateReach: 17,
    restockReach: 18,
    peekB: 19,
    peekRB: 20,
    // v4.5 Fix8 过渡衔接帧编码（举牌/医疗包腰侧->胸前平滑抬举与收回，模型上限不到 24 时自动回退 Fix7 3 拍）
    celebrateMid1: 21,
    celebrateMid2: 22,
    restockMid1: 23,
    restockMid2: 24,
  };

  /** v4.5 Fix7 专属贴边活头探头布局（1152×896 = 288×224 舞台：左抓边 X=340/1152=85/288，右抓边 X=812/1152=203/288，0° 垂直贴齐）。 */
  const FIX7_PEEK_LAYOUT = Object.freeze({
    bespoke: true,
    leftContactFrac: 85 / LW,
    rightContactFrac: 203 / LW,
    tuckFrac: 26 / LW,
    bodySpanFrac: 110 / LW,
    tiltDeg: 0,
  });

  /** v4.5 Fix9 门框活头探头布局（左屏边 X=480/1152=120/288，右屏边 X=652/1152=163/288；腿脚自然藏屏外，仅上半身与活头探入；左半藏按双眼位置独立校准为 11/288 避免遮眼）。 */
  const FIX9_PEEK_LAYOUT = Object.freeze({
    bespoke: true,
    leftContactFrac: 120 / LW,
    rightContactFrac: 163 / LW,
    tuckFrac: 19.5 / LW,
    tuckFracLeft: 11 / LW,
    tuckFracRight: 19.5 / LW,
    bodySpanFrac: 102 / LW,
    tiltDeg: 0,
  });

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const damp = (cur, target, dt, tau) => (tau <= 0 ? target : lerp(cur, target, 1 - Math.exp(-dt / tau)));
  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  /** 温和梯形缓动（最大斜率 ~1.225 <= 1.25），杜绝 easeInOutCubic 首尾死停、中段堆峰的突跳。 */
  const trapGentle = (u) => {
    const x = clamp(u, 0, 1);
    return 0.55 * x + 0.45 * (x * x * (3 - 2 * x));
  };
  /** 分段三次 Hermite 样条求值（keys 每项为 [t, val, slope]，保证段界 C1 连续无速度断点）。 */
  function evalHermite(keys, x) {
    if (!keys || keys.length === 0) return 0;
    if (!Number.isFinite(x)) return x > 0 ? keys[keys.length - 1][1] : keys[0][1];
    if (x <= keys[0][0]) return keys[0][1];
    const last = keys[keys.length - 1];
    if (x >= last[0]) return last[1];
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i], b = keys[i + 1];
      if (x <= b[0]) {
        const dt = Math.max(1e-6, b[0] - a[0]);
        const u = (x - a[0]) / dt;
        const u2 = u * u, u3 = u2 * u;
        return (2 * u3 - 3 * u2 + 1) * a[1]
          + (u3 - 2 * u2 + u) * (a[2] * dt)
          + (-2 * u3 + 3 * u2) * b[1]
          + (u3 - u2) * (b[2] * dt);
      }
    }
    return last[1];
  }
  /** v4.5 Fix10 celebrate ParamCelAnim 真 C1 Hermite 关键帧表 [t, val, slope]。 */
  const FIX10_CEL_KEYS = Object.freeze([
    Object.freeze([0.00, 0.00, 0.00]),
    Object.freeze([0.34, 0.50, 0.25]),
    Object.freeze([0.42, 0.54, 1.25]),
    Object.freeze([0.68, 1.48, 3.60]),
    Object.freeze([0.90, 2.065, 0.00]),
    Object.freeze([1.06, 2.00, 0.00]),
    Object.freeze([2.62, 2.00, 0.00]),
    Object.freeze([2.94, 1.20, -2.75]),
    Object.freeze([3.22, 0.50, -1.45]),
    Object.freeze([3.60, 0.00, 0.00]),
  ]);
  /** v4.5 Fix10 restock ParamRstAnim 真 C1 Hermite 关键帧表 [t, val, slope]。 */
  const FIX10_RST_KEYS = Object.freeze([
    Object.freeze([0.00, 0.00, 0.00]),
    Object.freeze([0.34, 0.44, 0.30]),
    Object.freeze([0.44, 0.50, 1.05]),
    Object.freeze([0.80, 0.90, 1.30]),
    Object.freeze([1.12, 1.30, 1.35]),
    Object.freeze([1.34, 1.64, 1.75]),
    Object.freeze([1.54, 2.00, 0.00]),
    Object.freeze([2.86, 2.00, 0.00]),
    Object.freeze([3.16, 1.30, -2.00]),
    Object.freeze([3.44, 0.88, -1.45]),
    Object.freeze([3.68, 0.44, -1.30]),
    Object.freeze([4.00, 0.00, 0.00]),
  ]);
  /** 限速梯形追踪器：保证单帧增量严格有界，进入 softZone 后平滑减速停稳。 */
  function slewTo(cur, target, maxRate, dt, softZone = 0) {
    const diff = target - cur;
    const dist = Math.abs(diff);
    if (dist <= 1e-6) return target;
    let rate = maxRate;
    if (softZone > 1e-6 && dist < softZone) {
      rate = maxRate * (0.35 + 0.65 * (dist / softZone));
    }
    const step = rate * Math.max(0, dt);
    return dist <= step ? target : cur + Math.sign(diff) * step;
  }
  /** R5 桌前 520ms 缓平台缩放 LUT（C^1 单调：最大斜率 <= 1.22，u=0.58 换身点降速至 ~0.38×）。 */
  const DESK_ZOOM_R5_N = 64;
  const DESK_ZOOM_R5_LUT = (() => {
    const lut = new Float64Array(DESK_ZOOM_R5_N + 1);
    let acc = 0;
    for (let i = 1; i <= DESK_ZOOM_R5_N; i++) {
      const mid = (i - 0.5) / DESK_ZOOM_R5_N;
      const edge = smoothstep(0, 0.12, mid) * smoothstep(1, 0.88, mid);
      const base = (0.22 + 0.78 * edge) * (0.82 + 0.16 * Math.sin(mid * Math.PI));
      const d = (mid - 0.58) / 0.10;
      const dip = 1 - 0.82 * Math.exp(-d * d);
      acc += base * dip;
      lut[i] = acc;
    }
    for (let i = 1; i <= DESK_ZOOM_R5_N; i++) lut[i] /= acc;
    lut[DESK_ZOOM_R5_N] = 1;
    return lut;
  })();
  function evalDeskZoomR5(u) {
    const x = clamp(u, 0, 1) * DESK_ZOOM_R5_N;
    const i = Math.min(DESK_ZOOM_R5_N - 1, Math.floor(x));
    return lerp(DESK_ZOOM_R5_LUT[i], DESK_ZOOM_R5_LUT[i + 1], x - i);
  }
  const DESK_SWAP_R5_BLEND = evalDeskZoomR5(0.58);
  function newR5RigState() {
    return {
      rSh: 0, rEl: 0, rWr: 0, rHand: 0, rFront: 0,
      lSh: 0, lEl: 0, lWr: 0, lHand: 0, lFront: 0,
      torsoBend: 0, torsoCrouch: 0, legStance: 0, propKeypad: 0,
    };
  }
  /** v4.5 R5 Arm-Fix 44 个粗壮手绘姿态元数据：[base(0=none,1=torso,2=legs), idleL, idleR, headX, headY] */
  const AF_POSES = [
    [1, 1, 1, 0.0, 0.0],     //  0 idle
    [1, 1, 0, 0.0, 0.0],     //  1 wave_prep
    [1, 1, 0, 0.0, 0.0],     //  2 wave_torso
    [0, 0, 0, -10.0, 10.0],  //  3 poke_flinch
    [1, 0, 0, -4.0, 2.0],    //  4 poke_rub_a
    [0, 0, 0, 2.6, 114.4],   //  5 startle_crouch
    [0, 0, 0, 0.0, -2.0],    //  6 startle_spring_a
    [0, 0, 0, -1.0, -4.0],   //  7 startle_spring_b
    [1, 0, 1, 0.0, 0.0],     //  8 dizzy_mid
    [1, 0, 1, 0.0, 0.0],     //  9 dizzy
    [0, 0, 0, -0.1, 88.8],   // 10 celebrate_dip
    [1, 0, 0, 0.0, 0.0],     // 11 celebrate_pump_low
    [0, 0, 0, -0.1, 4.3],    // 12 celebrate_pump_high
    [1, 0, 0, 0.0, 0.0],     // 13 restock_prep
    [1, 0, 0, 0.0, 0.0],     // 14 restock_hold_a
    [1, 0, 0, 0.0, 0.0],     // 15 look_raise
    [2, 0, 0, -6.0, 0.0],    // 16 look_scan_left
    [2, 0, 0, 6.0, 0.0],     // 17 look_scan_right
    [1, 0, 1, 0.0, 0.0],     // 18 yawn_lift
    [1, 0, 0, 0.0, -4.0],    // 19 yawn_cover
    [1, 1, 0, 0.0, 0.0],     // 20 yawn_rub
    [1, 0, 0, 0.0, 0.0],     // 21 wake_rub
    [1, 0, 0, 0.0, -4.0],    // 22 wake_stretch
    [1, 0, 0, 0.0, 16.0],    // 23 doze_nod2
    [1, 0, 0, 0.0, -4.0],    // 24 doze_snap
    [1, 0, 0, 0.0, 0.0],     // 25 think_tap_in
    [1, 0, 0, 0.0, 0.0],     // 26 think_aha
    [1, 0, 0, 0.0, 6.0],     // 27 tight_a
    [1, 0, 0, 0.0, 10.0],    // 28 empty_exhale
    [1, 0, 0, 0.0, 0.0],     // 29 work1_tap_l
    [1, 0, 0, 0.0, 0.0],     // 30 work1_tap_r
    [1, 0, 0, 0.0, 0.0],     // 31 work1_read
    [1, 0, 0, 0.0, 0.0],     // 32 work3_flurry
    [1, 0, 0, 0.0, 0.0],     // 33 mini_left_tuck
    [1, 0, 0, 0.0, 0.0],     // 34 mini_left_peek_mid
    [1, 0, 0, 0.0, 0.0],     // 35 mini_left_peek
    [1, 0, 0, 0.0, 0.0],     // 36 mini_right_tuck
    [1, 0, 0, 0.0, 0.0],     // 37 mini_right_peek_mid
    [1, 0, 0, 0.0, 0.0],     // 38 mini_right_peek
    [0, 0, 0, 0.0, 4.0],     // 39 startle_settle
    [1, 1, 0, 0.0, 0.0],     // 40 poke_recover
    [1, 0, 0, 0.0, 0.0],     // 41 work3_reach_l（左手指左屏 + 右手扶键盘）
    [1, 0, 0, 0.0, 0.0],     // 42 celebrate_return
    [1, 0, 0, 0.0, 0.0],     // 43 work3_reach_r（右手指右屏 + 左手扶键盘）
  ];
  /** 22 条站姿待机(0) ↔ 入口/退场姿态过渡边：[idleEntryId, poseB, slotB, angL, angR]（已移除旧 eid=7/23，复用 pose 41 给 work3_reach_l） */
  const AF_IDLE_EDGES = [
    [1, 1, -1, 0, 18],      // wave_prep
    [2, 3, -1, -22, 28],    // poke_flinch
    [3, 4, 1, -14, -36],    // poke_rub_a (旧直退边，退场优先经 40)
    [4, 5, -1, -26, -26],   // startle_crouch
    [5, 8, -1, -10, 0],     // dizzy_mid
    [6, 10, -1, -16, -16],  // celebrate_dip
    [8, 13, -1, -18, -28],  // restock_prep
    [9, 15, -1, 14, -22],   // look_raise
    [10, 18, -1, -22, 0],   // yawn_lift
    [11, 21, -2, -34, -34], // wake_rub (退场优先经 22->11->42->0)
    [12, 23, -1, -30, -30], // doze_nod2
    [13, 24, 1, 20, 20],    // doze_snap
    [14, 25, -1, -34, -34], // think_tap_in
    [15, 27, -1, -20, -20], // tight_a
    [16, 28, -1, -16, -16], // empty_exhale
    [17, 29, -1, -32, -32], // work1_tap_l
    [18, 32, -1, -14, -14], // work3_flurry
    [19, 33, -1, -16, -24], // mini_left_tuck
    [20, 36, -1, -24, -16], // mini_right_tuck
    [21, 39, 1, 14, 14],    // startle_settle
    [22, 40, 1, 0, -24],    // poke_recover
    [24, 42, 1, 14, 14],    // celebrate_return
  ];
  /** 33 条姿态链过渡边：[poseA, slotA, poseB, slotB]（含 work3 敲键盘 32 ↔ 指左屏 41 / 指右屏 43，wake 退场 22->11->42->0） */
  const AF_CHAIN_EDGES = [
    [1, 1, 2, -1], [3, 1, 4, -1], [4, 2, 40, -1],
    [5, 1, 6, -1], [6, 1, 7, -1], [7, 1, 39, -1],
    [8, 1, 9, -1], [10, 1, 11, -1], [11, 1, 12, -1], [11, 2, 42, -1],
    [13, 1, 14, -1],
    [15, 1, 16, -1], [16, 1, 17, -1], [17, 1, 15, 2],
    [18, 1, 19, -1], [19, 1, 20, -1], [20, 1, 23, 2],
    [23, 1, 21, -1], [21, 1, 22, -1], [22, 1, 11, -2], [23, -2, 24, -1],
    [25, 1, 26, -1], [25, 2, 29, 2],
    [29, 1, 30, -1], [30, 1, 31, -1], [31, 1, 29, -2], [32, 1, 30, 2],
    [32, -2, 41, -1], [32, 2, 43, -1],
    [33, 1, 34, -1], [34, 1, 35, -1],
    [36, 1, 37, -1], [37, 1, 38, -1],
  ];
  const AF_ADJ = (() => {
    const adj = Array.from({ length: AF_POSES.length }, () => []);
    for (const [eid, b, sb, angL, angR] of AF_IDLE_EDGES) {
      // 旧 1 跳直退边（4->0 / 21->0）保留可达但加高权重，退场优先走专用过渡姿态 40 / 11->42
      const exitCost = b === 4 ? 5 : (b === 21 ? 3 : 1);
      adj[0].push({ from: 0, to: b, idleEntryId: eid, fromSlot: 0, toSlot: sb, angL, angR, crouchFrom: 0, crouchTo: 0, cost: 1 });
      adj[b].push({ from: b, to: 0, idleEntryId: eid, fromSlot: sb, toSlot: 0, angL, angR, crouchFrom: 0, crouchTo: 0, cost: exitCost });
    }
    for (const [a, sa, b, sb] of AF_CHAIN_EDGES) {
      const crAB = (a === 10 && b === 11) ? 0.74 : 0;
      const fwdCost = b >= 39 ? 0.5 : 1;
      adj[a].push({ from: a, to: b, idleEntryId: 0, fromSlot: sa, toSlot: sb, angL: 0, angR: 0, crouchFrom: 0, crouchTo: crAB, cost: fwdCost });
      adj[b].push({ from: b, to: a, idleEntryId: 0, fromSlot: sb, toSlot: sa, angL: 0, angR: 0, crouchFrom: crAB, crouchTo: 0, cost: 1 });
    }
    return adj;
  })();
  function afEdgeHalfDur(e, isSecondHalf) {
    // poke 首次后仰 (0 -> 3)：10 帧 P1 + 1 帧 Seam-Kiss + 9 帧 P2（共 320ms，峰值斜率降 2.5×，@784ms 定格 3，@1056ms 定格 4）
    if (e.from === 0 && e.to === 3) return (isSecondHalf ? 9 : 10) * 0.016;
    const a = AF_POSES[e.from];
    const b = AF_POSES[e.to];
    const headDist = Math.hypot(b[3] - a[3], b[4] - a[4]);
    const slot = isSecondHalf ? e.toSlot : e.fromSlot;
    const isIdleEdge = e.from === 0 || e.to === 0;
    const maxAng = isIdleEdge ? Math.max(Math.abs(e.angL || 0), Math.abs(e.angR || 0)) : 0;
    // 待机入/退边双侧对称 6 帧（maxAng>=14°），确保退场与入场节奏一致；±2 槽 8 帧防跳级；celebrate 10<->11 压至 <=5.2px/帧
    let frames = Math.abs(slot) >= 2 ? 8 : (maxAng >= 14 ? 6 : 5);
    if (headDist > 16) {
      const maxPx = (e.from === 10 || e.to === 10) ? 5.2 : 6.8;
      frames = Math.max(frames, Math.ceil((headDist * 0.5) / maxPx));
    }
    return frames * 0.016;
  }
  function afNextEdge(start, goal) {
    const n = AF_POSES.length;
    if (start === goal || start < 0 || goal < 0 || start >= n || goal >= n) return null;
    const dist = new Float64Array(n).fill(Infinity);
    const used = new Uint8Array(n);
    const prev = new Int16Array(n).fill(-1);
    const prevEdge = new Array(n).fill(null);
    dist[start] = 0;
    for (let iter = 0; iter < n; iter++) {
      let u = -1, best = Infinity;
      for (let i = 0; i < n; i++) {
        if (!used[i] && dist[i] < best) { best = dist[i]; u = i; }
      }
      if (u < 0 || u === goal) break;
      used[u] = 1;
      const list = AF_ADJ[u];
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        const nd = best + (e.cost || 1);
        if (nd < dist[e.to]) {
          dist[e.to] = nd;
          prev[e.to] = u;
          prevEdge[e.to] = e;
        }
      }
    }
    if (prev[goal] === -1) return null;
    let cur = goal;
    while (prev[cur] !== start) cur = prev[cur];
    return prevEdge[cur];
  }
  /** 避开刚性不透明切层缝（±0.015 区间），确保单帧永不落入双层叠加或半透明紫边带。 */
  function clearSeam(v, seams, eps = 0.025) {
    for (let i = 0; i < seams.length; i++) {
      const s = seams[i];
      if (Math.abs(v - s) < eps) return v < s ? s - eps : s + eps;
    }
    return v;
  }
  const SEAMS_HALF = [0.50];
  const SEAMS_BLEND = [0.50, 0.68, 0.74, 0.86];
  const SEAMS_DRAG = [0.50, 1.25, 1.50, 2.50, 3.50, 4.12, 4.50];
  const SEAMS_DRAG_R5 = [0.50, 1.50, 2.50, 3.50, 4.50, 5.50];
  const SEAMS_SLEEP = [0.50, 1.50, 2.50];
  const SEAMS_SLEEP_R5 = [0.50, 1.50, 2.50, 3.50];
  /** R5 Stage 2 Tier 3 分段步进表：每道 .50 缝严格单帧微步 x.485↔x.515（Δ=0.030），杜绝缝跃叠加速度超 8%。 */
  const R5_DRAG_LIFT_SEGS = [
    [0.064, 0.000, 0.485, false],
    [0.016, 0.485, 0.515, true],
    [0.144, 0.515, 1.485, false],
    [0.016, 1.485, 1.515, true],
    [0.144, 1.515, 2.485, false],
    [0.016, 2.485, 2.515, true],
    [0.064, 2.515, 3.000, false],
  ];
  const R5_DRAG_LAND_SEGS = [
    [0.128, 3.000, 3.485, false],
    [0.016, 3.485, 3.515, true],
    [0.256, 3.515, 4.485, false],
    [0.016, 4.485, 4.515, true],
    [0.256, 4.515, 5.485, false],
    [0.016, 5.485, 5.515, true],
    [0.128, 5.515, 6.000, false],
  ];
  const R5_SLEEP_SEGS = [
    [0.096, 0.000, 0.485, false],
    [0.016, 0.485, 0.515, true],
    [0.192, 0.515, 1.485, false],
    [0.016, 1.485, 1.515, true],
    [0.192, 1.515, 2.485, false],
    [0.016, 2.485, 2.515, true],
    [0.192, 2.515, 3.485, false],
    [0.016, 3.485, 3.515, true],
    [0.096, 3.515, 4.000, false],
  ];
  function evalPacedStage(tSec, segs, seams) {
    let acc = 0;
    for (let i = 0; i < segs.length; i++) {
      const [dur, v0, v1, isSeam] = segs[i];
      if (tSec <= acc + dur + 1e-6) {
        const u = clamp((tSec - acc) / dur, 0, 1);
        const raw = lerp(v0, v1, u);
        return {
          stage: raw <= 0.0005 ? v0 : clearSeam(raw, seams, 0.0145),
          seamCross: Boolean(isSeam && u > 0.01),
        };
      }
      acc += dur;
    }
    const last = segs[segs.length - 1];
    return { stage: last[2], seamCross: false };
  }
  const SEAMS_PRIV = [0.50, 1.50, 2.50];
  const SEAMS_PRIV_R5 = [0.50, 1.05];
  const SEAMS_WORK_SUB = [0.50, 1.50];
  const SEAMS_STAGE_LOOP = [0.50, 1.25, 1.75];
  const SEAMS_STAGE_STARTLE = [0.50, 0.75, 0.85, 1.25, 1.75];
  const SEAMS_STAGE_WAVE = [0.50, 1.15, 1.35, 1.75];
  const SEAMS_STAGE_POKE = [0.50, 1.75];
  const SEAMS_STAGE_DOZE = [0.40, 0.85];
  const SEAMS_STAGE_3 = [0.50, 1.50, 2.50];

  /** 捂眼偷看曲线（0..1）：covering 持续 coverMs 毫秒后按固定节奏悄悄挪开一只手，缓入缓出。 */
  function privacyPeekAt(coverMs) {
    if (!(coverMs > 0)) return 0;
    const t = coverMs % PEEK_PERIOD_MS;
    if (t < PEEK_AT_MS || t > PEEK_AT_MS + PEEK_HOLD_MS) return 0;
    const u = t - PEEK_AT_MS;
    const rise = smoothstep(0, 220, u);
    const fall = 1 - smoothstep(PEEK_HOLD_MS - 260, PEEK_HOLD_MS, u);
    return clamp(Math.min(rise, fall), 0, 1);
  }

  /** R4 指缝偷看曲线（0..1）：捂眼后 650ms 首次轻轻分指偷看，之后每 2200ms 重复一次，缓入缓出。 */
  function privacyPeekAtR4(coverMs) {
    if (!(coverMs > PEEK_R4_FIRST_MS)) return 0;
    const u = (coverMs - PEEK_R4_FIRST_MS) % PEEK_R4_PERIOD_MS;
    if (u > PEEK_R4_HOLD_MS) return 0;
    const rise = smoothstep(0, 170, u);
    const fall = 1 - smoothstep(PEEK_R4_HOLD_MS - 190, PEEK_R4_HOLD_MS, u);
    return clamp(Math.min(rise, fall), 0, 1);
  }

  /**
   * 捂眼参数抗重影映射（避开 [0.35..0.65] 半透明四手重叠带）：
   * 低于 0.5 严格落在 [0, 0.35]（仅显示打字手），到达 0.5 以上跨入 [0.65, 1]（仅显示捂眼手）。
   */
  function privacyParamOf(u) {
    const t = clamp(Number(u) || 0, 0, 1);
    return t < 0.5 ? (t / 0.5) * 0.35 : 0.65 + ((t - 0.5) / 0.5) * 0.35;
  }
  /**
   * 捂眼抬手（桌上的手臂和捂眼的手臂是两组图层）。u 是 0..1 的进度，松开时倒着走。
   * 桌上的手先淡出，捂眼手臂以手肘为轴从桌沿抬到眼前；原来的手臂垫在后面，等它抬到位再撤，中间不露空。
   */
  const COVER_MS = 320;
  const UNCOVER_MS = 240;
  function coverLift(u) {
    const t = clamp(Number(u) || 0, 0, 1);
    const rise = smoothstep(0.1, 1, t);
    return {
      hands: 1 - smoothstep(0.12, 0.44, t),
      under: 1 - smoothstep(0.7, 0.95, t),
      cover: smoothstep(0.08, 0.36, t),
      scaleY: lerp(0.28, 1, rise),
    };
  }
  /** 打字倾身：伸出距离死区 / 满幅距离（舞台像素），按键后保持与淡出时间，越界补偿最多放大到 shiftX 的倍数。 */
  const LEAN_DEAD_PX = 6;
  const LEAN_FULL_PX = 46;
  const LEAN_HOLD_MS = 220;
  const LEAN_FADE_MS = 900;
  const LEAN_OVERFLOW_CAP = 1.6;
  /** 敲键时手在键与键之间横向移动的时间常数（秒）：平滑跟键，突出“掌稳指动”。 */
  const HAND_TRAVEL_TAU = 0.042;
  /** 桌面鼠标左右键的按压点（相对鼠标中心，与 pet-desk.js 的鼠标绘制一致）。 */
  const MOUSE_BTN_DX = 6.8;
  const MOUSE_BTN_DY = 4.5;

  /** 把舞台（世界）坐标点逆变换回倾身前的模型局部坐标：先减平移，再绕腰部支点反向旋转。 */
  function invLeanWith(pt, pivotX, pivotY, leanX, leanY, leanRad) {
    const c = Math.cos(leanRad), s = Math.sin(leanRad);
    const ux = pt.x - (pivotX + leanX);
    const uy = pt.y - (pivotY + leanY);
    return { x: pivotX + ux * c + uy * s, y: pivotY - ux * s + uy * c };
  }

  /** ParamFingerL/R 取值：1 = 悬停，2..6 = 单指按下，7..9 = 小指修饰组合，10..13 = 快打双指滚奏，14 = 快打蓄势张开，15 = 三指波浪滚奏，16 = 弹起回撤。 */
  const FINGER_CODE = {
    hover: 1,
    index: 2, middle: 3, ring: 4, pinky: 5, thumb: 6,
    pinkyIndex: 7, pinkyMiddle: 8, pinkyRing: 9,
    indexMiddle: 10, middleRing: 11, indexRing: 12, thumbIndex: 13,
    activeArch: 14, chordWave: 15, recoilLift: 16,
  };
  const COMBO_OF = { index: 'pinkyIndex', middle: 'pinkyMiddle', ring: 'pinkyRing' };
  const ROLLOVER_PAIR = {
    'index+middle': 'indexMiddle', 'middle+index': 'indexMiddle',
    'middle+ring': 'middleRing',   'ring+middle': 'middleRing',
    'index+ring': 'indexRing',     'ring+index': 'indexRing',
    'thumb+index': 'thumbIndex',   'index+thumb': 'thumbIndex',
    'thumb+middle': 'thumbIndex',  'middle+thumb': 'thumbIndex',
    'thumb+ring': 'thumbIndex',    'ring+thumb': 'thumbIndex',
    'thumb+pinky': 'pinkyIndex',   'pinky+thumb': 'pinkyIndex',
    'pinky+index': 'pinkyIndex',   'index+pinky': 'pinkyIndex',
    'pinky+middle': 'pinkyMiddle', 'middle+pinky': 'pinkyMiddle',
    'pinky+ring': 'pinkyRing',     'ring+pinky': 'pinkyRing',
  };
  /** 各指法姿势在画面右手（宠物左手）视角下的自然手腕旋前/旋后角（度，正值顺时针；画面左手取反），收敛至克制自然范围。 */
  const FINGER_TILT_DEG = {
    pinky: 4.2, ring: 2.0, middle: 0, index: -2.4, thumb: -5.0,
    pinkyRing: 3.4, pinkyMiddle: 2.2, pinkyIndex: 0.8,
    middleRing: 1.0, indexMiddle: -1.4, indexRing: -0.6, thumbIndex: -3.8,
    chordWave: -0.8, activeArch: -0.6, recoilLift: 1.0, hover: 0,
  };
  const ROLLOVER_PAIR_MS = 220;
  const ROLLOVER_WAVE_MS = 320;
  const FINGER_DWELL_MS = 55;
  const GAME_MODE_HOLD_MS = 4500;
  const GAME_MOUSE_IDLE_MS = 3500;
  /** 游戏左手常用键（WASD + 冲刺/蹲/跳/交互/数字技能）与方向移动键。 */
  const GAME_WASD_KEYS = new Set(['W', 'A', 'S', 'D', '⇧', 'Ctrl', '␣', 'Q', 'E', 'R', 'F', 'C', 'X', 'Z', '1', '2', '3', '4', '⇥']);
  const GAME_MOVE_KEYS = new Set(['W', 'A', 'S', 'D']);
  /** 由小指按住的修饰键（同一只手再按其它键时用组合手势）。 */
  const isPinkyModifier = (item) => item?.key === '⇧' || item?.key === 'Ctrl';
  /** 游戏手位指法（用户左手 = 画面右手）：无名指 A、中指 W/S、食指 D/E/R/F、小指 Shift/Ctrl、拇指 Space。 */
  function gameFingerOf(item) {
    const key = typeof item?.key === 'string' ? item.key : '';
    if (key === '␣') return 'thumb';
    if (key === '⇧' || key === 'Ctrl' || key === 'Alt' || key === '⇪' || key === '⇥' || key === '1') return 'pinky';
    if (key === 'A' || key === 'Q' || key === 'Z' || key === '2') return 'ring';
    if (key === 'W' || key === 'S' || key === 'X' || key === '3') return 'middle';
    if (key === 'D' || key === 'E' || key === 'R' || key === 'F' || key === 'C' || key === 'V' || key === 'G' || key === 'T' || key === '4' || key === '5') return 'index';
    return touchTypeFinger(item, 'right');
  }

  /** 真 10 指独立关节手套模型：五指顺序、键帽逻辑坐标兜底映射与状态构造。 */
  const ART_FINGER_ORDER = ['thumb', 'index', 'middle', 'ring', 'pinky'];
  // 30 Hz 下留出两帧供手腕到达远键，第三帧抬指。高帧率下缩短短击驻留。
  const ART_TAP_MS = 58;
  /** 十指手握鼠标时，手和鼠标向外侧斜多少。pet-desk.js 画鼠标用同一个值。 */
  const MOUSE_GRIP_RAD = 0.28;
  /** 单指按下时最多比待命长多少；敲完一键后手掌停留多久再回待命区。 */
  const ART_PRESS_REACH = 1.15;
  const ART_LINGER_MS = 720;
  // 跨区换键时手腕也要赶上短击。只加速远距离的水平移动，近键沿用原有阻尼。
  function wristTravelTau(delta, projected) {
    if (!projected) return HAND_TRAVEL_TAU;
    return lerp(HAND_TRAVEL_TAU, 0.027, smoothstep(8, 24, Math.abs(delta)));
  }
  const ART_KB_ROWS = [
    [[0.00, 0.11], [0.11, 0.21], [0.21, 0.31], [0.31, 0.41], [0.41, 0.51], [0.51, 0.61], [0.61, 0.71], [0.71, 0.82], [0.82, 1.00]],
    [[0.00, 0.12], [0.12, 0.22], [0.22, 0.32], [0.32, 0.42], [0.42, 0.52], [0.52, 0.62], [0.62, 0.72], [0.72, 0.83], [0.83, 1.00]],
    [[0.00, 0.14], [0.14, 0.24], [0.24, 0.34], [0.34, 0.44], [0.44, 0.54], [0.54, 0.64], [0.64, 0.74], [0.74, 0.85], [0.85, 1.00]],
    [[0.00, 0.18], [0.18, 0.74], [0.74, 0.87], [0.87, 1.00]],
  ];
  function artKeySlotOf(row, col) {
    const r = clamp(Math.round(row || 0), 0, 3);
    const c = clamp(Math.round(col || 0), 0, 8);
    const s = r === 3 ? (c <= 1 ? 0 : c <= 6 ? 1 : c === 7 ? 2 : 3) : clamp(c, 0, ART_KB_ROWS[r].length - 1);
    return { r, s, slotKey: `${r}:${s}` };
  }
  function artKeyWorldBox(r, s, mapKb) {
    const rr = clamp(Math.round(r || 0), 0, 3);
    const rowArr = ART_KB_ROWS[rr];
    const ss = clamp(Math.round(s || 0), 0, rowArr.length - 1);
    const [u0, u1] = rowArr[ss];
    const visRow = 3 - rr;
    const vMid = (visRow + 0.5) / 4;
    const halfW = lerp(83 - 7.5, 90 - 7.5, vMid);
    const rowLeft = 120 - halfW;
    const rowW = halfW * 2;
    const lx0 = rowLeft + (1 - u1) * rowW;
    const lx1 = rowLeft + (1 - u0) * rowW;
    const ly0 = 178 + visRow * 8;
    const ly1 = ly0 + 8;
    const p0 = mapKb(lx0, ly0);
    const p1 = mapKb(lx1, ly1);
    return {
      x0: Math.min(p0.x, p1.x),
      x1: Math.max(p0.x, p1.x),
      y0: Math.min(p0.y, p1.y),
      y1: Math.max(p0.y, p1.y),
      cx: (p0.x + p1.x) * 0.5,
      cy: (p0.y + p1.y) * 0.5,
    };
  }
  function artKeyTargetPoint(row, col, side, mapKb) {
    const { r, s } = artKeySlotOf(row, col);
    const box = artKeyWorldBox(r, s, mapKb);
    if (r === 3 && s === 1) {
      // 宽空格条：左右手各自用拇指按靠近自己那一侧的空格区域（仍在键帽内部），避免拇指硬跨整条空格
      const inset = Math.min(18, (box.x1 - box.x0) * 0.26);
      const tx = side === 'right' ? (box.x1 - inset) : (box.x0 + inset);
      return { x: tx, y: box.cy, r, s, slotKey: `${r}:${s}` };
    }
    return { x: box.cx, y: box.cy, r, s, slotKey: `${r}:${s}` };
  }
  function artKeyLocalCenter(row, col) {
    const Desk = root.PulsePetDesk;
    if (Desk && typeof Desk.keyRect === 'function') {
      const kr = Desk.keyRect(row, col);
      return { x: kr.cx, y: kr.cy };
    }
    const { r, s: sIdx } = artKeySlotOf(row, col);
    const [u0, u1] = ART_KB_ROWS[r][sIdx];
    const uPet = 1 - (u0 + u1) * 0.5;
    const v = ((3 - r) + 0.5) / 4;
    const halfW = lerp(75.5, 82.5, v);
    return { x: 120 + (uPet * 2 - 1) * halfW, y: 194 + (v * 2 - 1) * 16 };
  }
  function createArtHandState() {
    const fingers = {};
    for (const f of ART_FINGER_ORDER) {
      fingers[f] = {
        press: 0,
        sympathy: 0,
        tipX: 0,
        tipY: 0,
        hasTip: false,
        tapX: 0,
        tapY: 0,
        tapUntil: 0,
        tapR: -1,
        tapS: -1,
        targetR: -1,
        targetS: -1,
        slotKey: '',
        reboundUntil: 0,
        key: '',
      };
    }
    return { mode: 'kb', active: false, gameMode: false, mousePt: null, grip: 0, gripPt: null, fingers };
  }

  /* ---------- 桌前“小生活”：按键小表情、视线跟手、待机小动作、打字节奏 ---------- */
  /** 视线停留在刚按的键上的时长与淡出（毫秒）。 */
  const LIFE_GAZE_HOLD_MS = 520;
  const LIFE_GAZE_FADE_MS = 1100;
  /** 停手多久后开始出现待机小动作（毫秒）。 */
  const FIDGET_FIRST_MS = 1800;
  /** 连续多少次退格算“删删改改”（1.6 秒内）。 */
  const FROWN_BACKSPACES = 3;
  /** 每秒多少键以上算“专注快打”。 */
  const FOCUS_KEYS_PER_SEC = 4.5;
  /** 停手多久后开始犯困（毫秒；只在键盘一直摆着时才会走到）。 */
  const DROWSY_FROM_MS = 25000;
  const DROWSY_FULL_MS = 40000;
  /** 反应表情的默认候选表情名（pet.json 的 expressions 里可用同名键改映射）。 */
  const REACTION_FALLBACK = { deskFrown: ['Angry', 'Gloomy'], deskEnter: ['Smile', 'Happy'], deskDrowsy: ['Sleepy'] };

  function newDeskLife() {
    return {
      live: false, seenSeq: -1, lastKeyAt: 0, intervalEma: 220, liftScale: 1,
      keyTimes: [], bsTimes: [], burst: 0,
      frown: 0, frownUntil: 0, nodAt: -1e9, nod: 0, enterSmile: 0, focus: 0, drowsy: 0,
      gazeX: 144, gazeXs: null, gazeAt: -1e9, gazeW: 0, glance: 0, eyeDart: 0,
      fidget: null, nextFidgetAt: 0, lastStretchAt: -1e9, shiftL: { x: 0, y: 0 }, shiftR: { x: 0, y: 0 },
      offL: { x: 0, y: 0 }, offR: { x: 0, y: 0 }, fingerL: 0, fingerR: 0, headY: 0, lookAddX: 0, eyeMul: 1,
    };
  }

  /**
   * 标准盲打指法。键位 col 0..4 属于用户左手半区（Q/A/Z 列 → 小指 … T/G/B 列 → 食指），col 5..8 属于右手半区；
   * 画面左手（宠物自己的右手）负责右半区，画面右手负责左半区。空格/Alt 用拇指；
   * 握鼠时由画面左手单手代敲另一半区，用食指“一指禅”。
   */
  function touchTypeFinger(item, screenSide) {
    const key = typeof item?.key === 'string' ? item.key : '';
    if (key === '␣') return 'thumb';
    const col = Number.isFinite(Number(item?.col)) ? Math.round(Number(item.col)) : -1;
    if (col < 0) return 'index';
    const own = screenSide === 'left' ? col >= 5 : col <= 4;
    if (!own) return 'index';
    if (Number(item.row) === 3) return key === 'Alt' ? (col <= 1 ? 'pinky' : 'ring') : key === 'Ctrl' ? 'pinky' : 'middle';
    if (col <= 4) return ['pinky', 'ring', 'middle', 'index', 'index'][col];
    if (col <= 6) return 'index';
    if (col === 7) return key === '9' || key === '.' || key === '*' ? 'ring' : 'middle';
    return /^[OL]$/i.test(key) ? 'ring' : 'pinky';
  }

  const radToDeg = (r) => (r * 180) / Math.PI;
  const degToRad = (d) => (d * Math.PI) / 180;
  const wrapRad = (a) => {
    let r = (a + Math.PI) % (Math.PI * 2);
    if (r < 0) r += Math.PI * 2;
    return r - Math.PI;
  };

  /**
   * 解析双骨骼刚性逆运动学（2-Bone Analytical IK，288×224 舞台坐标）：
   * 给定静止态肩/肘/指尖坐标与目标键帽/鼠标/捂眼坐标，反解肩关节与肘关节精确转角增量（零拉伸、零史莱姆果冻变形）。
   */
  function solveLive2dArmIK(arm, target, extraWristDeg = 0) {
    // 配置了 wrist（腕关节转轴）时：腕部旋转会把指尖从刚性链末端带偏，迭代修正目标点使最终指尖精确落在目标上
    const hasWrist = Array.isArray(arm?.wrist) && Number.isFinite(Number(arm.wrist[0])) && Number.isFinite(Number(arm.wrist[1]));
    if (!hasWrist) return solveArmChain(arm, target, extraWristDeg);
    let aim = { x: target.x, y: target.y };
    let sol = solveArmChain(arm, aim, extraWristDeg);
    for (let k = 0; k < 4; k++) {
      const tip = armTipAfterWrist(arm, sol);
      const ex = target.x - tip.x, ey = target.y - tip.y;
      if (Math.hypot(ex, ey) < 0.02) break;
      aim = { x: aim.x + ex, y: aim.y + ey };
      sol = solveArmChain(arm, aim, extraWristDeg);
    }
    const end = armTipAfterWrist(arm, sol);
    return { ...sol, end, chainEnd: sol.end };
  }

  /** 由刚性链解算结果推出腕部旋转后的真实指尖位置（舞台坐标，y 向下，正角度为顺时针）。 */
  function armTipAfterWrist(arm, sol) {
    const ex = Number(arm.elbow[0]), ey = Number(arm.elbow[1]);
    const wx = Number(arm.wrist[0]), wy = Number(arm.wrist[1]);
    const tx = Number(arm.tip[0]), ty = Number(arm.tip[1]);
    const restFore = Math.atan2(ty - ey, tx - ex);
    const fore = Math.atan2(sol.end.y - sol.elbow.y, sol.end.x - sol.elbow.x);
    const dF = fore - restFore;
    const c = Math.cos(dF), s = Math.sin(dF);
    const rwx = wx - ex, rwy = wy - ey;
    const wX = sol.elbow.x + rwx * c - rwy * s, wY = sol.elbow.y + rwx * s + rwy * c;
    const rotSign = arm.sign === -1 ? -1 : 1;
    const wr = degToRad(sol.wristDeg * rotSign);
    const cw = Math.cos(wr), sw = Math.sin(wr);
    const vx = sol.end.x - wX, vy = sol.end.y - wY;
    return { x: wX + vx * cw - vy * sw, y: wY + vx * sw + vy * cw };
  }

  function solveArmChain(arm, target, extraWristDeg = 0) {
    const sx = Number(arm.shoulder[0]) || 0, sy = Number(arm.shoulder[1]) || 0;
    const ex = Number(arm.elbow[0]) || 0, ey = Number(arm.elbow[1]) || 0;
    const tx = Number(arm.tip[0]) || 0, ty = Number(arm.tip[1]) || 0;
    const L1 = Math.max(1, Math.hypot(ex - sx, ey - sy));
    const L2 = Math.max(1, Math.hypot(tx - ex, ty - ey));
    const a1Rest = Math.atan2(ey - sy, ex - sx);
    const rel2Rest = wrapRad(Math.atan2(ty - ey, tx - ex) - a1Rest);
    const dx = target.x - sx, dy = target.y - sy;
    const rawD = Math.hypot(dx, dy);
    const minD = Math.max(2, Math.abs(L1 - L2) + 1.5);
    const maxD = Math.max(minD + 0.5, (L1 + L2) * 0.998);
    const d = clamp(rawD, minD, maxD);
    const baseA = rawD > 1e-4 ? Math.atan2(dy, dx) : a1Rest;
    const cosA = clamp((L1 * L1 + d * d - L2 * L2) / Math.max(1e-4, 2 * L1 * d), -1, 1);
    const angA = Math.acos(cosA);
    const sgn = arm.bend < 0 ? -1 : 1;
    const a1 = baseA - sgn * angA;
    const ikEx = sx + Math.cos(a1) * L1, ikEy = sy + Math.sin(a1) * L1;
    const ikTx = sx + Math.cos(baseA) * d, ikTy = sy + Math.sin(baseA) * d;
    const a2 = Math.atan2(ikTy - ikEy, ikTx - ikEx);
    const rel2 = wrapRad(a2 - a1);
    const rotSign = arm.sign === -1 ? -1 : 1;
    const shoulderDeg = radToDeg(wrapRad(a1 - a1Rest)) * rotSign;
    const elbowDeg = radToDeg(wrapRad(rel2 - rel2Rest)) * rotSign;
    const follow = Number.isFinite(Number(arm.wristFollow)) ? Number(arm.wristFollow) : 0.65;
    const wristDeg = -(shoulderDeg + elbowDeg) * follow + extraWristDeg * rotSign;
    return {
      shoulderDeg,
      elbowDeg,
      wristDeg,
      elbow: { x: ikEx, y: ikEy },
      end: { x: ikTx, y: ikTy },
    };
  }

  /**
   * 可选透视缩短前臂（armIk.left/right.short = { tip: [x, y], reach }）：同一肩、肘，换一段更短的前臂与手。
   * 目标离肩比 reach 更近时（靠近身体的键位排），前臂朝向观众、投影变短，用短链解算可避免手肘大幅外翻。
   */
  function shortArmChain(arm) {
    const sh = arm?.short;
    if (!sh || !Array.isArray(sh.tip)) return arm;
    return { ...arm, tip: sh.tip, wrist: Array.isArray(sh.wrist) ? sh.wrist : arm.wrist };
  }

  /** 按目标点离肩距离选择前臂形态（0 = 伸展，1 = 透视缩短），带 ±2.5 逻辑单位滞回防止边界键来回闪切。 */
  function pickArmForm(arm, target, prev = 0) {
    const sh = arm?.short;
    const reach = Number(sh?.reach);
    if (!sh || !Array.isArray(sh.tip) || !Number.isFinite(reach) || reach <= 0 || !target) return 0;
    const d = Math.hypot(target.x - Number(arm.shoulder[0]), target.y - Number(arm.shoulder[1]));
    const hys = 2.5;
    return prev === 1 ? (d <= reach + hys ? 1 : 0) : (d <= reach - hys ? 1 : 0);
  }

  /**
   * Cubism Core 6 的 drawables.blendModes：长度为 2 × count 的平面数组（前 count 项为颜色混合，后 count 项为 Alpha 混合），
   * 不是 [颜色, Alpha] 交错存放；按 i * 2 读取会串到别的图层（例如普通身体误用发光层的叠加模式而整片发白）。
   */
  function colorBlendOf(drawables, i) {
    const bm = drawables?.blendModes;
    const n = Number(drawables?.count) || 0;
    if (!bm || i < 0 || i >= n || bm.length < n) return -1;
    return bm[i] & 0xff;
  }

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

  /** 判断当前 Live2D 模型是否应隐藏 TokenPulse 内置键鼠（仍保留 AI 忙碌微标）。 */
  function shouldHideBuiltInDesk(config, paramIds, petDesk, hasBackground = false) {
    if (!config) return false;
    if (config.hideDesk === true) return true;
    if (config.hideDesk === false) return false;
    if (Array.isArray(config.frontParts) && config.frontParts.length > 0) return false;
    if (petDesk && (petDesk.offsetY != null || petDesk.scale != null)) return false;
    if (hasBackground) return true;
    if (!Array.isArray(paramIds)) return false;
    return paramIds.includes('CatParamLeftHandDown') || paramIds.includes('CatParamRightHandDown');
  }

  const BONGO_KEY_ALIASES = {
    '␣': ['Space'],
    '↵': ['Enter', 'Return', 'KpEnter'],
    '⌫': ['Backspace', 'BackSpace'],
    '⇥': ['Tab'],
    '⇪': ['CapsLock'],
    Esc: ['Escape', 'Esc'],
    Del: ['Delete', 'Del'],
    '`': ['BackQuote', 'Grave'],
    '/': ['Slash', 'KpDivide'],
    '\\': ['BackSlash', 'Backslash'],
    '-': ['Minus', 'KpMinus'],
    '=': ['Equal'],
    '[': ['LeftBracket'],
    ']': ['RightBracket'],
    ';': ['SemiColon', 'Semicolon'],
    "'": ['Quote'],
    ',': ['Comma'],
    '.': ['Dot', 'Period'],
    '*': ['KpMultiply'],
    '+': ['KpPlus'],
    '↑': ['UpArrow', 'ArrowUp', 'Up'],
    '↓': ['DownArrow', 'ArrowDown', 'Down'],
    '←': ['LeftArrow', 'ArrowLeft', 'Left'],
    '→': ['RightArrow', 'ArrowRight', 'Right'],
    Ins: ['Insert'],
    Home: ['Home'],
    End: ['End'],
    PgUp: ['PageUp'],
    PgDn: ['PageDown'],
  };

  /** 将 TokenPulse 键帽短标签映射为 BongoCat resources/{left,right}-keys 候选文件名（不含扩展名）。 */
  function bongoKeyCandidates(label, rawHand = 'left') {
    if (typeof label !== 'string' || !label) return [];
    const k = label.trim();
    if (!k) return [];
    const right = rawHand === 'right';
    if (k === '⇧') return [right ? 'ShiftRight' : 'ShiftLeft', 'Shift'];
    if (k === 'Ctrl') return [right ? 'ControlRight' : 'ControlLeft', 'Control', 'Ctrl'];
    if (k === 'Alt') return right ? ['AltRight', 'AltGr', 'Alt'] : ['AltLeft', 'Alt'];
    if (/^[A-Za-z]$/.test(k)) {
      const up = k.toUpperCase();
      return [`Key${up}`, up];
    }
    if (/^[0-9]$/.test(k)) return [`Num${k}`, `Digit${k}`, k];
    if (/^F([1-9]|1[0-2])$/i.test(k)) return [k.toUpperCase(), 'Fn', 'Function'];
    const mapped = BONGO_KEY_ALIASES[k];
    return mapped ? [...mapped, k] : [k];
  }

  /** 按 BongoCat 规则从当前按住/刚按下的键中解析左右手最新 1 张按键叠图（避免同侧双爪重影）。 */
  function resolveBongoOverlays(desk, now, leftKeyMap, rightKeyMap) {
    if (!desk || (!leftKeyMap?.size && !rightKeyMap?.size)) return { left: null, right: null };
    const active = [];
    if (desk.heldKeys && desk.heldKeys.size) {
      for (const item of desk.heldKeys.values()) {
        if (item?.key) active.push({ key: item.key, rawHand: item.rawHand || item.hand || 'left', at: Number(item.at) || 0 });
      }
    }
    if (Array.isArray(desk.pressed)) {
      for (let i = 0; i < desk.pressed.length; i++) {
        const item = desk.pressed[i];
        if (item?.key && now - item.at < TAP_MS) {
          active.push({ key: item.key, rawHand: item.rawHand || 'left', at: Number(item.at) || 0 });
        }
      }
    }
    if (!active.length) return { left: null, right: null };
    active.sort((a, b) => a.at - b.at);
    const findIn = (map, cands) => {
      if (!map || !map.size) return null;
      for (let i = 0; i < cands.length; i++) {
        const hit = map.get(cands[i].toLowerCase());
        if (hit) return hit;
      }
      return null;
    };
    let left = null;
    let right = null;
    for (let i = 0; i < active.length; i++) {
      const ev = active[i];
      const cands = bongoKeyCandidates(ev.key, ev.rawHand);
      if (!cands.length) continue;
      if (ev.rawHand === 'right') {
        const rHit = findIn(rightKeyMap, cands);
        if (rHit) { right = rHit; continue; }
        const lHit = findIn(leftKeyMap, cands);
        if (lHit) left = lHit;
      } else {
        const lHit = findIn(leftKeyMap, cands);
        if (lHit) { left = lHit; continue; }
        const rHit = findIn(rightKeyMap, cands);
        if (rHit) right = rHit;
      }
    }
    return { left, right };
  }

  /** 兼容 BongoCat-Mver 竖版按键叠图的水平边距偏移（宽 >= 高时与模型画布完全重合）。 */
  function legacyKeyOverlayBounds(bounds, imgW, imgH) {
    if (!imgW || imgW >= imgH) return bounds;
    const margin = Math.floor((imgH - imgW) / 2);
    const shift = margin * (bounds.maxX - bounds.minX) / imgW;
    return { minX: bounds.minX - shift, maxX: bounds.maxX - shift, minY: bounds.minY, maxY: bounds.maxY };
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
      this.gravitySign = 1;
      this.gravityRad = 0;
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

    setGravityRad(rad) {
      const next = Number.isFinite(rad) ? wrapRad(rad) : 0;
      const prev = this.gravityRad;
      this.gravityRad = next;
      this.gravitySign = Math.cos(next) < 0 ? -1 : 1;
      // 180° 翻转（如顶边倒挂）时沿新重力直接落位，避免发束甩圈；连续微倾则保留速度自然跟随真实重力
      if (Math.abs(wrapRad(next - prev)) > Math.PI * 0.75) {
        const c = Math.cos(next);
        const s = Math.sin(next);
        const effGx = this.gx * c - this.gy * s;
        const effGy = this.gx * s + this.gy * c;
        for (const rig of this.rigs) {
          const root = rig.vertices[0];
          if (!root) continue;
          root.lgx = effGx;
          root.lgy = effGy;
          for (let k = 1; k < rig.vertices.length; k++) {
            const prevV = rig.vertices[k - 1];
            const v = rig.vertices[k];
            v.x = prevV.x + effGx * v.radius;
            v.y = prevV.y + effGy * v.radius;
            v.vx = 0;
            v.vy = 0;
            v.lgx = effGx;
            v.lgy = effGy;
          }
          for (const out of rig.outputs) {
            out.prevVal = 0;
            out.curVal = 0;
          }
        }
      }
    }

    setGravitySign(sign) {
      this.setGravityRad(sign < 0 ? Math.PI : 0);
    }

    reset() {
      this.acc = 0;
      this.gravitySign = 1;
      this.gravityRad = 0;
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
      const cg0 = Math.cos(this.gravityRad);
      const sg0 = Math.sin(this.gravityRad);
      const baseGx = this.gx * cg0 - this.gy * sg0;
      const baseGy = this.gx * sg0 + this.gy * cg0;
      const effWx = this.wx * cg0 - this.wy * sg0;
      const effWy = this.wx * sg0 + this.wy * cg0;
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
          const fx = cgx * v.accel + effWx;
          const fy = cgy * v.accel + effWy;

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

    step(params, dt, opts) {
      if (!this.rigs.length || dt <= 0) return;
      if (opts && Number.isFinite(opts.gravityRad)) this.setGravityRad(opts.gravityRad);
      else if (opts && opts.gravitySign != null) this.setGravitySign(opts.gravitySign);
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

    /** 切层冻结帧仅重放上一帧钟摆输出（不推进步长、不归零头发/耳朵，彻底消除单帧回弹闪跳）。 */
    applyOutputs(params) {
      if (!this.rigs.length) return;
      const values = params.values;
      const mins = params.minimumValues;
      const maxs = params.maximumValues;
      const defs = params.defaultValues;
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
      this._defaultPartOpacities = parts?.opacities ? Float32Array.from(parts.opacities) : null;
      this._appliedPartOverrides = new Set();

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
      this.groundMask = buildFrontMask(model, this.config.groundParts);

      // BongoCat 伴生资源索引（大小写无关匹配）
      const bongoRes = bundle?.resources || null;
      this.hasBackground = Boolean(bongoRes?.background);
      this.leftKeyMap = new Map();
      this.rightKeyMap = new Map();
      if (bongoRes?.leftKeys) {
        for (const stem of Object.keys(bongoRes.leftKeys)) this.leftKeyMap.set(stem.toLowerCase(), stem);
      }
      if (bongoRes?.rightKeys) {
        for (const stem of Object.keys(bongoRes.rightKeys)) this.rightKeyMap.set(stem.toLowerCase(), stem);
      }
      this.hasLeftKeys = this.leftKeyMap.size > 0;
      this.hasRightKeys = this.rightKeyMap.size > 0;
      this.activeLeftKey = null;
      this.activeRightKey = null;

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
      this.privActive = false;
      this.privPulse = 0;
      this.deskSwapPulse = 0;
      this.eyeOpen = 1;
      this.ikLeftPos = null;
      this.ikRightPos = null;
      this.ikLeftWrist = 0;
      this.ikRightWrist = 0;
      this.handLTilt = 0;
      this.handRTilt = 0;
      this.rollL = { lastSeq: -1, hist: [] };
      this.rollR = { lastSeq: -1, hist: [] };
      this.gameModeUntil = 0;
      this.homeRowRoll = false;
      this.heldMetaL = null;
      this.heldMetaR = null;
      this.fingerLAt = 0;
      this.fingerRAt = 0;
      this.artHands = { left: createArtHandState(), right: createArtHandState() };
      this._artLastPressedAt = 0;
      this.workModeVal = 0;
      this.onDesk = false;
      this.deskBlend = 0;
      this.deskPose = 0;
      this.deskTarget = 0;
      this.deskTween = null;
      this.deskLeanX = 0;
      this.deskLeanY = 0;
      this.deskLeanRad = 0;
      this.deskLeanNorm = 0;
      this.deskLeanPivotY = 236;
      this.typeEnergy = 0;
      this.keyBounceS = 0;
      this.life = newDeskLife();
      this.coverSince = 0;
      this.peek = 0;
      this.armLForm = 0;
      this.armRForm = 0;
      this.hasStepped = false;
      this.actKey = '';
      this.actSince = 0;
      this.actPose = 0;
      this.actCycle = 0;
      this.actPhase = 0;
      this.actTx = 0;
      this.actTy = 0;
      this.actRad = 0;
      this.actSx = 1;
      this.actSy = 1;
      this.actPivotX = LW * 0.5;
      this.actPivotY = 218.5;
      this.miniEdge = '';
      this.hideGround = false;
      this.peekWaveUntil = 0;
      this.peekWaveCooldownUntil = 0;
      this.peekWaveNextAt = 0;
      this.peekPrevPeeking = false;
      this.peekPrevEdge = '';
      this.peekVariantActive = 'A';

      // v4.5 R4 连续过渡状态机与待机微动作 / 物理输入状态
      this.r4ActPose = 0;
      this.r4ActProg = 0;
      this.r4ActBlend = 0;
      this.r4ActStage = 0;
      this.r4VfxPhase = 0;
      this.r4SleepStage = 0;
      this.r4SleepBreath = 0.5;
      this.r4SleepShift = 0;
      this.r4SleepSince = 0;
      this.r4DragStage = 0;
      this.r4DragLandActive = false;
      this.r4DragLandStart = 0;
      this.r4DragLandFrom = null;
      this.r4DragHeadDroop = 0;
      this.r4WorkMode = 0;
      this.r4WorkProg = 0;
      this.r4WorkBlend = 0;
      this.r4WorkSub = 0;
      this.r4WorkSince = 0;
      this.r4PrivProg = 0;
      this.r4PrivStage = 0;
      this.r4StandBodyVis = 1;
      this.r4IdleArmsVis = 1;
      this.r4IdleArmL = 0;
      this.r4IdleArmR = 0;
      this.r4BreathChest = 0.5;
      this.r4Crouch = 0;
      this.actHeadAx = 0; this.actHeadAy = 0; this.actHeadAz = 0;
      this.actHeadEx = 0; this.actHeadEy = 0;
      this.actHeadBx = 0; this.actHeadBy = 0; this.actHeadBz = 0;
      this.actBreath = 0.5;
      this.breathPhaseOffset = 0;
      this.actEyeMul = 1;
      this.idleWarmSince = 0;
      this.idleSince = 0;
      this.idleMicroId = 0;
      this.idleMicroBlend = 0;
      this.idleMicroStart = 0;
      this.idleMicroDur = 0;
      this.idleMicroNextAt = 0;
      this.idleMicroLastId = 0;
      this.idleMicroCount = 0;
      this.physPrevX = 0;
      this.physPrevY = 0;
      this.physPrevVx = 0;
      this.physPrevVy = 0;
      this.physAccelX = 0;
      this.physAccelY = 0;
      this.physGravTilt = 0;
      this.physHasPrev = false;

      // v4.5 R5 Stage 2 关节站姿臂 + Tier 3 Match-Pose 连续旋转桥 + Group F 护眼状态
      this.r5Rig = newR5RigState();
      this.r5PoseTag = '';
      this.r5TransAge = 1;
      this.r5LeadSide = 'L';
      this.r5DragLiftT = 0;
      this.r5DragBridgeRot = 0;
      this.r5DragLandT = 0;
      this.r5DragHoldFrame = false;
      this.r5DragSnap = null;
      this.r5SleepT = 0;
      this.r5SleepRise = 0;
      this.r5SleepBridgeRot = 0;
      this.r5SleepCrouch = 0;
      this.r5BangLift = 0;
      this.r5EyeCloseStyle = 0;
      this.r5AfCurPose = 0;
      this.r5AfEdge = null;
      this.r5AfWaveHand = 1;
      this.r5AfHeadX = 0;
      this.r5AfHeadY = 0;
      this.r5AfSeamFreeze = false;
      this.r5AfTorsoBend = 0;
      this.r5AfTorsoCrouch = 0;
      this.r5AfLegStance = 0;
      this.r5AfEdgeArmL = null;
      this.r5AfEdgeArmR = null;
      this.r5PrevBreath = 0.5;
      this.r5PrevLBaseX = 0;
      this.r5PrevLBaseY = 0;
      this.r5PrevWorkEyeMul = 1;
      this.r5PrevActCycle = 0;
      this.r5PrevActPhase = 0;
      this.r5PrevWorkBeat = 0;
      this.r5PrevWorkAlt = 0;
      this.r5PrevWorkGaze = 0;
      this.r5PrevRadarSweep = 0;
      this.r5PrevVfxPhase = 0;
      this.r5PrevSnapAwakeAmt = 0;
      this.r5AfPropKeypad = 0;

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

    hasBackgroundAsset() {
      return this.hasBackground;
    }

    hasKeyOverlays() {
      return this.hasLeftKeys || this.hasRightKeys;
    }

    hasNativeActions() {
      return Boolean(this.slots.actPose);
    }

    supportsNativePeek() {
      return Boolean(this.slots.actPose && this._slotMax('actPose') >= ACT_POSE.peekR);
    }

    _isFix7Rig() {
      return Boolean(this.slots.restockVfx && this.slots.actPose && this._slotMax('actPose') >= ACT_POSE.peekRB);
    }

    _hasFix8MidPoses() {
      return Boolean(this._isFix7Rig() && this._slotMax('actPose') >= ACT_POSE.restockMid2);
    }

    _isFix9Rig() {
      return Boolean(this._isFix7Rig() && this.slots.celAnim && this.slots.rstAnim);
    }

    supportsBespokeEdgePeek() {
      return Boolean(this._isFix7Rig() || this.config?.bespokeEdgePeek === true);
    }

    edgePeekLayout() {
      if (!this.supportsBespokeEdgePeek()) return null;
      return this._isFix9Rig() ? FIX9_PEEK_LAYOUT : FIX7_PEEK_LAYOUT;
    }

    shouldHideGroundParts() {
      return Boolean(this.miniEdge);
    }

    _isR4Rig() {
      return Boolean(
        this.slots.actBlend || this.slots.dragStage || this.slots.sleepStage
        || this.slots.privacyStage || this.slots.standBodyVis || this.slots.workBlend,
      );
    }

    _isR5ArticRig() {
      return Boolean(
        this.slots.armRHand || this.slots.armLHand
        || this.slots.torsoBend || this.slots.torsoCrouch || this.slots.legStance,
      );
    }

    _isR5ArmFixRig() {
      return Boolean(
        this.slots.armPose && this.slots.armMorph
        && this.slots.idleEntryId && this.slots.idleEntryT,
      );
    }

    _isR5DragRig() {
      return Boolean(this.slots.dragStage && this._slotMax('dragStage') >= 5.5);
    }

    _isR5SleepRig() {
      return Boolean(this.slots.sleepStage && this._slotMax('sleepStage') >= 3.5);
    }

    _poseCodeFor(eff, miniEdge) {
      const maxP = this._slotMax('actPose');
      if (eff === 'peek') {
        if (miniEdge === 'right' && ACT_POSE.peekR <= maxP) return ACT_POSE.peekR;
        return ACT_POSE.peek <= maxP ? ACT_POSE.peek : 0;
      }
      if (eff === 'restock') {
        return ACT_POSE.restock <= maxP ? ACT_POSE.restock : (ACT_POSE.celebrate <= maxP ? ACT_POSE.celebrate : 0);
      }
      if (eff === 'yawn') {
        return ACT_POSE.yawn <= maxP ? ACT_POSE.yawn : (ACT_POSE.doze <= maxP ? ACT_POSE.doze : 0);
      }
      const code = ACT_POSE[eff] ?? 0;
      return code <= maxP ? code : 0;
    }

    _exitStageFor(pose) {
      if (pose === ACT_POSE.wave || pose === ACT_POSE.think || pose === ACT_POSE.poke
        || pose === ACT_POSE.startle || pose === ACT_POSE.celebrate || pose === ACT_POSE.restock) return 2;
      if (pose === ACT_POSE.yawn || pose === ACT_POSE.wake || pose === ACT_POSE.lookaround) return 3;
      return 0;
    }

    _stageSeamsFor(pose) {
      if (pose === ACT_POSE.startle || pose === ACT_POSE.celebrate) return SEAMS_STAGE_STARTLE;
      if (pose === ACT_POSE.wave) return SEAMS_STAGE_WAVE;
      if (pose === ACT_POSE.poke) return SEAMS_STAGE_POKE;
      if (pose === ACT_POSE.doze) return SEAMS_STAGE_DOZE;
      if (pose === ACT_POSE.peek || pose === ACT_POSE.peekR
        || pose === ACT_POSE.yawn || pose === ACT_POSE.wake || pose === ACT_POSE.lookaround) return SEAMS_STAGE_3;
      return SEAMS_STAGE_LOOP;
    }

    _anticipArmFor(pose) {
      // R4 分档预收臂：仅真正窄轮廓（think/doze，以及 step 中的 work1）用 -34° 深度收臂；
      // 中/宽轮廓保持自然轻收（-6°..-12°），既匹配面积（<=6%）又彻底消除退场手交错在身前的违和感。
      if (pose === ACT_POSE.think || pose === ACT_POSE.doze) return [-34, -34];
      if (pose === ACT_POSE.poke) return [-12, -12];
      if (pose === ACT_POSE.drag || pose === ACT_POSE.tight || pose === ACT_POSE.peek || pose === ACT_POSE.peekR) return [-10, -10];
      if (pose === ACT_POSE.wave) return [-8, -6];
      if (pose === ACT_POSE.dizzy) return [-6, -6];
      if (pose > 0) return [-8, -8];
      return [0, 0];
    }

    _resolveFullActionEff(o) {
      if (o.onDesk || o.deepSleep || o.fullWorkActive) return 'idle';
      const action = o.action || '';
      const state = o.state || 'idle';
      const mood = o.mood || 'ok';
      const phase = o.phase || '';
      const nervous = o.nervous;
      const miniEdge = o.miniEdge || '';
      if (action === 'drag') return 'drag';
      if (action === 'startle') return 'startle';
      if (action === 'poke') return 'poke';
      if (action === 'dizzy') return 'dizzy';
      if (action === 'celebrate') return 'celebrate';
      if (action === 'restock') return 'restock';
      if (action === 'wave') return 'wave';
      if (action === 'lookaround') return 'lookaround';
      if (action === 'land') return 'land';
      if (action === 'yawn') return 'yawn';
      if (action === 'wake') return 'wake';
      if (state === 'doze') return 'doze';
      if (miniEdge === 'left' || miniEdge === 'right') return 'peek';
      if (mood === 'empty') return 'empty';
      if (state === 'work' && phase === 'thinking') return 'think';
      if (mood === 'tight' && nervous !== false) return 'tight';
      return 'idle';
    }

    /**
     * 全身原生动作驱动（仅在模型声明了 ParamActPose 时生效，老模型零影响）。
     * - R3 模型：复用同一个活头与站姿躯干，输出手臂/特效选择码、60fps 循环相位、头眼微动作与舞台变换；
     * - R4 模型（检测到 ParamActBlend / ParamDragStage）：支持 5 阶段入场/持续循环/自然退场、无硬切状态切换、
     *   待机 5 微动作调度、安全顶/侧边距夹紧（minTop >= 4）与零果冻缩放（|sx-1|,|sy-1| <= 0.04）。
     */
    _stepFullAction(now, dt, o) {
      const idle = {
        active: false, eff: 'idle', t: 0, pose: 0, cycle: 0, phase: 0, stage: 0, blend: 0, vfx: 0,
        crouch: 0, breathChest: 0.5, breathOverride: null, restockVfx: 0, celAnim: 0, rstAnim: 0, idleArmL: 0, idleArmR: 0,
        ax: 0, ay: 0, az: 0, ex: 0, ey: 0, bx: 0, by: 0, bz: 0,
        eyeMul: 1, overrideLook: false, snapAwake: false, snapAwakeAmt: 0,
        tx: 0, ty: 0, rad: 0, sx: 1, sy: 1, pivotX: LW * 0.5, pivotY: 218.5,
        legL: 0, legR: 0, kickL: 0, kickR: 0, pull: 0,
        dragMode: 0, dragArmL: 0, dragArmR: 0, dragStage: 0, dragHeadDroop: 0, expr: '', clearExpr: false,
      };
      if (!this.slots.actPose) return idle;
      const rm = Boolean(o.reducedMotion);
      const hasR4Act = Boolean(this.slots.actBlend);
      const hasDragStage = Boolean(this.slots.dragStage);
      const isR4 = this._isR4Rig();
      const isFix7 = !isR4 && this._isFix7Rig();
      const isFix9 = isFix7 && this._isFix9Rig();
      const isFix8Mid = isFix7 && !isFix9 && this._hasFix8MidPoses();
      const bespokeEdgePeek = !isR4 && this.supportsBespokeEdgePeek();
      const isR5Artic = this._isR5ArticRig();
      const isR5ArmFix = this._isR5ArmFixRig();
      const isR5Drag = this._isR5DragRig();

      // 桌前、深睡或全身工作激活时：R3 立即回中；R4/R5 若此前正在展示站姿动作（如 think -> work1），平滑收尾旧 VFX
      if (o.onDesk || o.deepSleep || o.fullWorkActive) {
        this.hang = null;
        this.hangExit = null;
        this.peekPrevEdge = '';
        this.peekPrevPeeking = false;
        this.peekWaveUntil = 0;
        this.peekVariantActive = 'A';
        // 离开站姿时立即清空 idleMicro 冷却，防止退出 work/sleep 时首帧误触挠头微动作
        this._stepIdleMicro(now, dt, idle, false, rm);
        if (hasDragStage) {
          this.r4DragStage = 0;
          this.r4DragLandActive = false;
          this.r4DragLandFrom = null;
          this.r4DragHeadDroop = 0;
          this.r5DragLiftT = 0;
          this.r5DragBridgeRot = 0;
          this.r5DragLandT = 0;
        }
        if (hasR4Act && !rm && !o.onDesk && !o.deepSleep && this.r4ActProg > 0.001 && this.r4ActPose > 0) {
          // Arm-Fix think->work1 时拉长退场窗（0.56s）并柔衰头眼角，使 0.74 气泡退场错开 +32/+96ms 峰值
          const outDur = isR5ArmFix ? 0.56 : (isR5Artic ? 0.16 : 0.22);
          this.r4ActProg = Math.max(0, this.r4ActProg - dt / outDur);
          const rawB = isR5Artic ? this.r4ActProg : easeInOutCubic(this.r4ActProg);
          this.r4ActBlend = this.r4ActProg <= 0.001 ? 0 : clearSeam(rawB, SEAMS_BLEND, isR5Artic ? 0.015 : 0.025);
          const [aL, aR] = this._anticipArmFor(this.r4ActPose);
          const armK = this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1;
          const headHold = isR5ArmFix ? smoothstep(0.28, 0.90, this.r4ActProg) : 0;
          if (this.r4ActProg <= 0.001) {
            this.r4ActProg = 0;
            this.r4ActBlend = 0;
            this.r4ActPose = 0;
            this.r4ActStage = 0;
          }
          this.actPose = this.r4ActPose;
          this.actTx = damp(this.actTx, 0, dt, 0.13);
          this.actTy = damp(this.actTy, 0, dt, 0.13);
          this.actRad = damp(this.actRad, 0, dt, 0.13);
          this.actSx = isR4 ? 1 : damp(this.actSx, 1, dt, 0.11);
          this.actSy = isR4 ? 1 : damp(this.actSy, 1, dt, 0.11);
          return {
            ...idle,
            pose: this.r4ActPose,
            blend: this.r4ActBlend,
            stage: this.r4ActStage,
            cycle: this.actCycle,
            phase: this.actPhase,
            vfx: this.r4VfxPhase,
            ax: this.actHeadAx * headHold,
            ay: this.actHeadAy * headHold,
            az: this.actHeadAz * headHold,
            ex: this.actHeadEx * headHold,
            ey: this.actHeadEy * headHold,
            bx: this.actHeadBx * headHold,
            by: this.actHeadBy * headHold,
            bz: this.actHeadBz * headHold,
            crouch: this.r4Crouch * smoothstep(0.40, 1.0, this.r4ActBlend),
            eyeMul: lerp(1, this.actEyeMul, smoothstep(0.35, 0.92, this.r4ActBlend)),
            idleArmL: aL * armK,
            idleArmR: aR * armK,
          };
        }
        this.actKey = '';
        this.actPose = 0;
        this.actCycle = 0;
        this.actPhase = 0;
        this.r4ActPose = 0;
        this.r4ActProg = 0;
        this.r4ActBlend = 0;
        this.r4ActStage = 0;
        this.r4VfxPhase = 0;
        this.idleWarmSince = 0;
        this.actTx = rm ? 0 : damp(this.actTx, 0, dt, 0.06);
        this.actTy = rm ? 0 : damp(this.actTy, 0, dt, 0.06);
        this.actRad = rm ? 0 : damp(this.actRad, 0, dt, 0.06);
        this.actSx = rm || isR4 ? 1 : damp(this.actSx, 1, dt, 0.06);
        this.actSy = rm || isR4 ? 1 : damp(this.actSy, 1, dt, 0.06);
        this.actPivotX = LW * 0.5;
        return idle;
      }

      const action = o.action || '';
      const miniEdge = o.miniEdge || '';
      const eff = this._resolveFullActionEff(o);
      const isDrag = eff === 'drag';
      const isLand = eff === 'land';
      if (eff !== 'peek') {
        this.peekPrevEdge = '';
        this.peekPrevPeeking = false;
        this.peekWaveUntil = 0;
        this.peekVariantActive = 'A';
      }
      const dragStillLanding = hasDragStage && !isDrag && (this.r4DragLandActive || this.r4DragStage > 0.001 || this.r5DragLiftT > 0.001);
      if (eff !== 'idle' || isDrag || dragStillLanding) this.idleWarmSince = 0;

      // R4/R5 站姿动作 VFX 门控状态机：
      // - R5 关节骨架连续驱动双臂与躯干，ParamActBlend 仅平滑错拍切 VFX（0.44s 线性拉入，使 0.74 VFX 缝避开双臂峰值加速度）
      // - R4 保留原 easeInOutCubic 收臂切姿路径
      const desiredStandingPose = (!isDrag && !isLand && !dragStillLanding && eff !== 'idle')
        ? this._poseCodeFor(eff, miniEdge) : 0;
      let exitingStanding = false;
      const mapBlend = (p) => (p <= 0.001 ? 0 : (p >= 0.999 ? 1 : clearSeam(isR5Artic ? p : easeInOutCubic(p), SEAMS_BLEND, isR5Artic ? 0.015 : 0.025)));
      if (hasR4Act) {
        const blendInDur = isR5Artic ? 0.44 : 0.22;
        if (rm) {
          this.r4ActPose = desiredStandingPose;
          this.r4ActProg = desiredStandingPose > 0 ? 1 : 0;
          this.r4ActBlend = desiredStandingPose > 0 ? 1 : 0;
        } else if (isDrag || dragStillLanding) {
          this.r4ActProg = Math.max(0, this.r4ActProg - dt / 0.06);
          this.r4ActBlend = mapBlend(this.r4ActProg);
          if (this.r4ActProg <= 0.001) { this.r4ActProg = 0; this.r4ActBlend = 0; this.r4ActPose = 0; this.r4ActStage = 0; }
        } else if (desiredStandingPose === this.r4ActPose) {
          if (desiredStandingPose > 0) {
            this.r4ActProg = Math.min(1, this.r4ActProg + dt / blendInDur);
            this.r4ActBlend = mapBlend(this.r4ActProg);
          } else {
            this.r4ActProg = 0;
            this.r4ActBlend = 0;
          }
        } else if (this.r4ActPose === 0) {
          this.r4ActPose = desiredStandingPose;
          this.r4ActProg = Math.min(1, dt / blendInDur);
          this.r4ActBlend = mapBlend(this.r4ActProg);
          this.r4ActStage = 0;
          this.actSince = now;
        } else if (this.r4ActProg > 0.001) {
          // Arm-Fix 退回待机时 0.56s 线性淡出 VFX，使 0.74 退场缝落在 +146ms，彻底避开 +96ms 臂部切层帧
          const outDur = desiredStandingPose > 0 ? (isR5Artic ? 0.22 : 0.18) : (isR5ArmFix ? 0.56 : (isR5Artic ? 0.36 : 0.22));
          this.r4ActProg = Math.max(0, this.r4ActProg - dt / outDur);
          this.r4ActBlend = mapBlend(this.r4ActProg);
          exitingStanding = true;
          if (desiredStandingPose > 0 && this.r4ActBlend < 0.47) {
            this.r4ActPose = desiredStandingPose;
            this.r4ActProg = isR5Artic ? 0.38 : 0.44;
            this.r4ActBlend = mapBlend(this.r4ActProg);
            this.r4ActStage = 0;
            if (!isR5Artic) this.actSince = now;
            exitingStanding = false;
          } else if (this.r4ActProg <= 0.001) {
            this.r4ActProg = 0;
            this.r4ActBlend = 0;
            this.r4ActPose = desiredStandingPose;
            this.r4ActStage = 0;
            if (!isR5Artic) this.actSince = now;
            exitingStanding = false;
          }
        } else {
          this.r4ActPose = desiredStandingPose;
          this.r4ActStage = 0;
          this.actSince = now;
          this.r4ActProg = desiredStandingPose > 0 ? Math.min(1, dt / blendInDur) : 0;
          this.r4ActBlend = desiredStandingPose > 0 ? mapBlend(this.r4ActProg) : 0;
        }
      }

      const key = action ? `${eff}#${o.actionSerial || 0}` : (eff === 'peek' ? `peek:${miniEdge}:${o.peeking ? 1 : 0}` : eff);
      if (key !== this.actKey) {
        this.actKey = key;
        if (!hasR4Act || isR5Artic || !exitingStanding) this.actSince = now;
      }
      const t = Math.max(0, (now - this.actSince) / 1000);
      const pose = hasR4Act
        ? (isDrag || dragStillLanding ? (this.r4DragStage > 0.001 || isDrag ? ACT_POSE.drag : 0) : this.r4ActPose)
        : this._poseCodeFor(eff, miniEdge);
      const r = {
        ...idle,
        active: eff !== 'idle' || exitingStanding || dragStillLanding,
        eff,
        t,
        pose,
        blend: hasR4Act ? this.r4ActBlend : (pose > 0 ? 1 : 0),
        stage: this.r4ActStage,
      };

      // R4（非 R5 关节骨架）站姿动作平滑退场帧：锁定当前 stage，平滑释放 crouch/eyeMul
      if (hasR4Act && !isR5Artic && exitingStanding) {
        this._stepIdleMicro(now, dt, r, false, rm);
        r.stage = this.r4ActStage;
        r.cycle = this.actCycle;
        r.phase = this.actPhase;
        r.vfx = this.r4VfxPhase;
        r.crouch = this.r4Crouch * smoothstep(0.40, 1.0, this.r4ActBlend);
        r.eyeMul = lerp(1, this.actEyeMul, smoothstep(0.35, 0.92, this.r4ActBlend));
        const [aL, aR] = this._anticipArmFor(this.r4ActPose);
        const armK = this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1;
        r.idleArmL = aL * armK;
        r.idleArmR = aR * armK;
        this.actPose = r.pose;
        this.actTx = damp(this.actTx, 0, dt, 0.13);
        this.actTy = damp(this.actTy, 0, dt, 0.13);
        this.actRad = damp(this.actRad, 0, dt, 0.13);
        this.actSx = 1;
        this.actSy = 1;
        this.actPivotX = LW * 0.5;
        this.actPivotY = r.pivotY;
        return r;
      }

      // 连续拎起 / 悬空 / 落地处理（R5 优先走 0..6 Match-Pose 旋转桥；R4 走 0..5；R3 走 _stepHang）
      if (isDrag && this._hangs()) {
        if (isR5Drag) {
          this._stepHangR5(r, t, dt, o.dragAt, rm);
        } else if (hasDragStage) {
          this._stepHangR4(r, t, dt, o.dragAt, rm);
        } else {
          this._stepHang(r, t, dt, o.dragAt, rm);
        }
        // reducedMotion 冻结初抓表情，防止 600ms 时从 drag 切到 dragHold 导致 0.355% 漂移
        if (!rm && t >= DRAG_HOLD_EXPR_S && this._resolveExpression('dragHold')) r.expr = 'dragHold';
      } else if (hasDragStage && (isLand || dragStillLanding)) {
        if (isR5Drag) {
          this._stepLandR5(r, now, dt, rm);
        } else {
          this._stepLandR4(r, now, dt, rm);
        }
      } else if (eff === 'wave') {
        r.cycle = rm ? 0.25 : (t / 0.58) % 1;
        r.phase = rm ? 0.4 : clamp(t / 2.6, 0, 1);
        r.vfx = rm ? 0.5 : (t / 0.80) % 1;
        const w = Math.sin(r.cycle * Math.PI * 2);
        const lead = rm ? 1 : smoothstep(isR5Artic ? 0.06 : 0.04, isR5Artic ? 0.34 : 0.24, t);
        r.stage = rm ? 1.0 : (t < 0.18 ? smoothstep(0, 0.18, t) * 0.45 : (1.0 + 0.5 * (0.5 - 0.5 * Math.cos(r.cycle * Math.PI * 2))));
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
        r.idleArmL = -8 * tuckK;
        r.idleArmR = -6 * tuckK;
        r.breathChest = 0.5 + (rm ? 0 : 0.16 * Math.sin(t * Math.PI * 2 / 1.16));
        r.ax = -0.14 * lead;
        r.ay = (0.12 + (!isR4 && !rm ? 0.05 * Math.abs(w) : 0)) * lead;
        r.az = ((isR4 ? 0.24 : 0.18) + (rm ? 0 : (isR4 ? 0.08 : 0.07) * w)) * lead;
        r.bx = (!isR4 && !rm ? 0.12 * w : 0) * lead;
        r.by = (!isR4 && !rm ? 0.22 * Math.abs(w) : 0) * lead;
        r.bz = ((isR4 ? 0.10 : 0.12) + (rm ? 0 : (isR4 ? 0.05 : 0.16) * w)) * lead;
        if (!isR4) r.breathOverride = rm ? 0.5 : (0.48 + 0.22 * Math.abs(w) * lead);
        r.eyeMul = isR4 && !rm ? lerp(1, 0, isR5Artic ? smoothstep(0.16, 0.42, t) : lead) : 0; // 配合 Smile 表情展示纯黑弯弧笑眼（R5 错开抬臂峰值）
        if (!rm && isR4) {
          r.ty = 0;
          r.tx = 0.9 * w * lead;
          r.rad = 0.020 * w * lead;
        }
      } else if (eff === 'think') {
        r.cycle = rm ? 0.35 : (t / (isR5Artic ? 2.00 : 1.25)) % 1;
        r.vfx = rm ? 0.5 : (t / 1.55) % 1;
        const w = isR5Artic ? Math.cos(r.cycle * Math.PI * 2) : Math.sin(r.cycle * Math.PI * 2);
        const lead = rm ? 1 : smoothstep(isR5Artic ? 0.06 : 0.04, isR5Artic ? 0.32 : 0.24, t);
        const macro = t % (isR5Artic ? 4.0 : 3.4);
        const eureka = !rm && (isR5Artic ? (macro > 2.85 && macro < 3.60 ? Math.sin(((macro - 2.85) / 0.75) * Math.PI) : 0) : (macro > 2.55 && macro < 3.30 ? Math.sin(((macro - 2.55) / 0.75) * Math.PI) : 0));
        r.stage = rm ? 1.0 : (t < 0.20 ? smoothstep(0, 0.20, t) * 0.45 : (eureka > 0.25 ? 2.0 : (1.0 + 0.5 * (0.5 - 0.5 * Math.cos(r.cycle * Math.PI * 2)))));
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
        r.idleArmL = -34 * tuckK;
        r.idleArmR = -34 * tuckK;
        r.breathChest = 0.5 + (rm ? 0 : 0.14 * Math.sin(t * Math.PI * 2 / 2.2));
        const thSway = isR5Artic ? Math.cos(t * Math.PI * 2 / 2.0) : Math.sin(t * Math.PI * 2 / (isR4 ? 2.4 : 2.6));
        r.ax = (0.16 + (rm ? 0 : 0.06 * thSway)) * lead;
        r.ay = ((isR4 ? 0.22 : 0.18) + (rm ? 0 : (isR4 ? 0.06 : 0.05) * w + (isR4 ? 0.12 : 0.10) * eureka)) * lead;
        r.az = (-0.20 + (rm ? 0 : 0.05 * w + 0.10 * eureka)) * lead;
        r.ex = 0.46 * lead;
        r.ey = (0.44 + 0.14 * eureka) * lead;
        r.bx = (0.08 + (rm ? 0 : (isR4 ? 0.05 : 0.09) * thSway)) * lead;
        if (!isR4) {
          r.bz = (rm ? 0 : 0.16 * thSway) * lead;
          r.by = (rm ? 0 : (0.28 * eureka - 0.10 * thSway)) * lead;
          r.breathOverride = rm ? 0.5 : clamp(0.42 + 0.22 * (0.5 + 0.5 * thSway) + 0.26 * eureka, 0, 1);
        }
        r.overrideLook = true;
        if (!rm && isR4) {
          const thBody = isR5Artic ? Math.cos(t * Math.PI * 2 / 2.0) : Math.sin(t * Math.PI * 2 / 2.1);
          r.tx = (isR5Artic ? 0.9 : 1.2) * thBody * lead;
          r.ty = Math.max(0, 0.5 * (isR5Artic ? (0.5 - 0.5 * Math.cos(t * Math.PI * 2 / 2.0)) : Math.sin(t * Math.PI * 2 / 2.2))) * lead;
          r.rad = (isR5Artic ? 0.014 : 0.018) * thBody * lead;
        }
      } else if (eff === 'tight') {
        r.cycle = rm ? 0.35 : (t / 0.56) % 1;
        r.vfx = rm ? 0.5 : (t / 1.25) % 1;
        const lead = rm ? 1 : smoothstep(isR5Artic ? 0.06 : 0.04, isR5Artic ? 0.32 : 0.24, t);
        const tightCalm = isR5Artic && !rm ? (1 - smoothstep(3.40, 3.76, t % 4.00)) : 1;
        r.stage = rm ? 1.0 : (t < 0.18 ? smoothstep(0, 0.18, t) * 0.45 : (1.0 + 0.5 * (0.5 - 0.5 * Math.cos(r.cycle * Math.PI * 2))));
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
        r.idleArmL = -10 * tuckK;
        r.idleArmR = -10 * tuckK;
        r.breathChest = rm ? 0.5 : (0.5 + 0.32 * Math.sin(t * Math.PI * 2 * 1.6) * tightCalm);
        r.ay = -0.16 * lead;
        if (isR5ArmFix && !rm) {
          // Arm-Fix 退场前仅阻尼抖动、保留稳态紧绷倾角，避免提前回正压缩退场 tot
          r.az = lerp(-0.08, 0.08 * Math.sin(t * 6.5), tightCalm) * lead;
          r.ex = lerp(-0.34, 0.52 * Math.sin(t * 5.0), tightCalm) * lead;
          r.tx = lerp(-0.85, 0.65 * Math.sin(t * 14), tightCalm) * lead;
          r.ty = (0.35 * (1 - tightCalm) + 0.45 * Math.sin(t * 8.5) * tightCalm) * lead;
          r.rad = lerp(-0.012, 0.012 * Math.sin(t * 10), tightCalm) * lead;
        } else {
          r.az = (rm ? -0.08 : 0.08 * Math.sin(t * 6.5) * tightCalm) * lead;
          r.ex = (rm ? -0.3 : 0.52 * Math.sin(t * 5.0) * tightCalm) * lead;
          if (!isR4) {
            r.by = -0.22 * lead;
            r.bz = (rm ? 0 : 0.12 * Math.sin(t * 14)) * lead;
            r.breathOverride = rm ? 0.5 : (0.45 + 0.25 * Math.sin(t * Math.PI * 2 * 1.6));
          }
          if (!rm) {
            r.tx = (isR4 ? 0.65 * Math.sin(t * 14) * tightCalm : 0.50 * Math.sin(t * 28)) * lead;
            r.ty = (isR4 ? 0.45 * Math.sin(t * 8.5) * tightCalm : 0) * lead;
            r.rad = (isR4 ? 0.012 * Math.sin(t * 10) * tightCalm : 0) * lead;
          }
        }
        r.overrideLook = true;
      } else if (eff === 'empty') {
        r.cycle = rm ? 0.4 : (t / 2.0) % 1;
        r.vfx = rm ? 0.5 : (t / 2.2) % 1;
        const s = isR5Artic ? Math.cos(r.cycle * Math.PI * 2) : Math.sin(r.cycle * Math.PI * 2);
        const sigh = 0.5 - 0.5 * Math.cos(r.cycle * Math.PI * 2);
        const lead = rm ? 1 : smoothstep(isR5Artic ? 0.06 : 0.04, isR5Artic ? 0.32 : 0.24, t);
        r.stage = rm ? 1.0 : (t < 0.18 ? smoothstep(0, 0.18, t) * 0.45 : (1.0 + 0.5 * sigh));
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
        r.idleArmL = -8 * tuckK;
        r.idleArmR = -8 * tuckK;
        r.breathChest = rm ? 0.25 : lerp(0.15, 0.95, sigh);
        if (isR5Artic) {
          const eu = rm ? 1.5 : (t % 4.0);
          const sp = !rm && eu >= 2.55 && eu < 3.60 ? Math.sin(((eu - 2.55) / 1.05) * Math.PI) : 0;
          r.ay = (lerp(-0.10 - 0.06 * sigh, 0.24, sp)) * lead;
          r.az = (-0.10 + (rm ? 0 : 0.06 * s)) * lead;
          r.ey = lerp(-0.30, 0.62, sp) * lead;
          r.by = (-0.18 * sigh) * lead;
          r.eyeMul = rm ? 0 : lerp(0, 0.78, sp);
        } else {
          r.ay = (isR4 ? (-0.10 - (rm ? 0.04 : 0.06 * sigh)) : (-0.22 - (rm ? 0.06 : 0.08 * sigh))) * lead;
          r.az = (-0.10 + (rm ? 0 : 0.05 * s)) * lead;
          r.ey = -0.40 * lead;
          r.eyeMul = 0.72;
          if (!isR4) {
            // 非 R4 额度见底：双脚稳钉地面（0px 下沉），由胸腔叹气与上半身轻沉表达低落
            r.by = (-0.32 - (rm ? 0.08 : 0.22 * sigh)) * lead;
            r.bz = (rm ? 0 : 0.10 * s) * lead;
            r.bx = (rm ? 0 : 0.06 * s) * lead;
            r.breathOverride = rm ? 0.25 : lerp(0.18, 0.78, sigh);
          }
        }
        r.overrideLook = true;
        if (!rm && isR4) {
          r.ty = (0.5 + 0.6 * sigh) * lead;
          r.tx = (isR5Artic ? 0.75 * Math.cos(t * Math.PI * 2 / 4.0) : 0.9 * Math.sin(t * Math.PI * 2 / 3.6)) * lead;
          r.rad = (isR5Artic ? 0.014 : 0.018) * s * lead;
          r.sy = 1;
        }
      } else if (eff === 'poke') {
        r.phase = rm ? 0.3 : clamp(t / 1.2, 0, 1);
        const rawCyc = rm ? 0.25 : (t * 2.8) % 1;
        r.cycle = hasR4Act && !rm ? clearSeam(rawCyc, SEAMS_HALF) : rawCyc;
        r.vfx = rm ? 0.4 : clamp(t / 0.45, 0, 1);
        const lead = rm ? 1 : smoothstep(isR5Artic ? 0.06 : 0.04, isR5Artic ? 0.28 : 0.20, t);
        const env = rm ? 1 : Math.exp(-t * 2.8);
        const settleCalm = rm ? 1 : (1 - (isR5Artic ? 0.95 : 0.78) * smoothstep(isR5Artic ? 0.84 : 0.90, isR5Artic ? 1.08 : 1.14, t));
        r.stage = rm ? 1.0 : (t < 0.20 ? 0.2 : (t < 0.98 ? 1.0 : 2.0));
        // 入场前轻外扬（+6° 衔接宽轮廓 poke_flinch），切入后预载 -12° 衔接 poke_rub/settle 柔和退场
        const pokeArm = hasR4Act ? (this.r4ActBlend < 0.50 ? 6 * smoothstep(0, 0.48, this.r4ActProg) : -12) : (-8 * (1 - lead));
        r.idleArmL = pokeArm;
        r.idleArmR = pokeArm;
        r.overrideLook = true;
        if (isR5ArmFix && !rm) {
          // Arm-Fix：入场柔启避开 0->3 变形峰、640ms 切层后再加大后仰偏移拉高 tot，退场前保留稳态委屈揉头姿态
          const pLead = smoothstep(0.08, 0.32, t);
          const flinch = smoothstep(0.06, 0.28, t) * (1 - 0.30 * smoothstep(0.36, 0.68, t));
          const postSwap = smoothstep(0.18, 0.44, t);
          const rubW = smoothstep(0.34, 0.52, t);
          const oscCalm = 1 - smoothstep(0.84, 1.06, t);
          const rubOsc = Math.sin(t * 8.5) * rubW * oscCalm;
          r.ay = (lerp(0.30, 0.22, rubW) + 0.05 * rubOsc) * pLead;
          r.ax = (lerp(-0.22, -0.32, rubW) - 0.14 * rubOsc) * pLead;
          r.az = (0.14 + 0.10 * postSwap + 0.08 * rubOsc) * pLead;
          r.bx = (-0.16 * postSwap) * pLead;
          r.ty = 0.20 * flinch;
          r.tx = (-1.10 - 1.30 * postSwap + 0.80 * rubOsc) * pLead;
          r.rad = (-0.022 * flinch - 0.018 * postSwap + 0.014 * rubOsc) * pLead;
        } else {
          r.ay = (0.36 * env + (rm ? 0 : 0.05 * Math.sin(t * 8.5) * (1 - env) * settleCalm)) * lead;
          r.ax = (rm ? -0.18 : (-0.24 * Math.sin(t * 12) * env - 0.20 * Math.sin(t * 8.5) * (1 - env) * settleCalm)) * lead;
          r.az = (rm ? 0.12 : (0.14 * Math.sin(t * 12) * env + 0.10 * Math.sin(t * 8.5) * (1 - env) * settleCalm)) * lead;
          if (!rm) {
            const flinch = t < 0.14 ? smoothstep(0, 0.06, t) : (1 - smoothstep(0.14, 0.44, t));
            if (isR4) {
              r.ty = 1.0 * flinch;
              r.tx = (1.8 * Math.sin(t * 20) * Math.exp(-t * 3.5) + 1.0 * Math.sin(t * 8.5) * smoothstep(0.14, 0.34, t) * settleCalm) * lead;
              r.rad = (-0.028 * flinch + 0.016 * Math.sin(t * 8.5) * smoothstep(0.14, 0.34, t) * settleCalm) * lead;
            } else {
              // 仅上半身受惊缩肩与同相轻晃回弹（收敛 bx/bz 错切），靴子与下盘稳贴地面零浮动
              const pokeOsc = Math.sin(t * 8.0) * (1 - env) * settleCalm;
              r.by = (-0.52 * flinch + 0.12 * Math.sin(t * 9) * env) * lead;
              r.bx = (-0.22 * flinch + 0.12 * pokeOsc) * lead;
              r.bz = (-0.18 * flinch + 0.22 * Math.sin(t * 14) * env + 0.14 * pokeOsc) * lead;
              r.breathOverride = clamp(0.55 - 0.36 * flinch + 0.26 * Math.sin(clamp((t - 0.12) / 0.45, 0, 1) * Math.PI), 0, 1);
            }
          } else if (!isR4) {
            r.by = -0.22 * lead;
            r.bx = -0.14 * lead;
            r.bz = -0.12 * lead;
          }
        }
      } else if (eff === 'startle') {
        r.phase = rm ? 0.25 : clamp(t / 1.4, 0, 1);
        r.cycle = rm ? 0.25 : (t * 3.2) % 1;
        r.vfx = rm ? 0.5 : (t / 0.55) % 1;
        const lead = rm ? 1 : smoothstep(0.04, 0.20, t);
        const env = rm ? 1 : (1 - smoothstep(0.95, 1.40, t));
        r.ay = 0.48 * env * lead;
        r.az = (rm ? 0.1 : 0.14 * Math.sin(t * 16) * Math.exp(-t * 2.2)) * lead;
        r.overrideLook = true;
        if (isR5Artic) {
          // R5 Stage 2 / Arm-Fix startle：严格对称 4 边安全（ty ∈ [-1.5, +0.5], y1 <= 862, 0 触底, 0 B-8 撕裂）
          r.breathChest = rm ? 0.8 : (0.55 + 0.30 * Math.sin(t * 10));
          if (rm) {
            r.stage = 1.0;
          } else if (isR5ArmFix && t < 0.34) {
            r.stage = 0.25 + 0.20 * smoothstep(0, 0.32, t);
            r.ty = 0;
            r.tx = 0.6 * Math.sin(t * 12) * lead;
            r.rad = 0.010 * Math.sin(t * 12) * lead;
          } else if (t < 0.72) {
            const hop = Math.sin(clamp(t / 0.72, 0, 1) * Math.PI);
            r.stage = 1.0 + 0.5 * (0.5 - 0.5 * Math.cos(t * Math.PI * 2 / 0.36));
            r.ty = (isR5ArmFix ? -0.95 : -1.25) * hop * lead;
            r.tx = 1.2 * Math.sin(t * 14) * Math.exp(-t * 1.8) * lead;
            r.rad = 0.022 * Math.sin(t * 13) * lead;
          } else if (t < 1.08) {
            const u = (t - 0.72) / 0.36;
            r.stage = 1.0 + 0.3 * (1 - u);
            r.ty = 0.40 * Math.sin(u * Math.PI);
            r.tx = -1.1 * Math.sin(u * Math.PI);
            r.rad = -0.020 * Math.sin(u * Math.PI);
          } else {
            const u = clamp((t - 1.08) / 0.32, 0, 1);
            r.stage = 2.0;
            r.ty = 0.25 * (1 - u);
            r.tx = 0.4 * Math.sin(t * 6) * (1 - u);
            r.rad = 0.010 * Math.sin(t * 6) * (1 - u);
            r.eyeMul = lerp(1, 0.15, Math.sin(u * Math.PI));
          }
        } else if (isR4) {
          const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
          r.idleArmL = -8 * tuckK;
          r.idleArmR = -8 * tuckK;
          r.breathChest = rm ? 0.8 : (0.55 + 0.32 * Math.sin(t * 12));
          if (rm) {
            r.stage = 1.0;
          } else if (hasR4Act && this.r4ActBlend < 0.50) {
            const pre = smoothstep(0, 0.46, this.r4ActProg);
            r.stage = 0.05;
            r.crouch = 0.55 * pre;
            r.ty = 0.45 * pre;
          } else if (t < 0.22) {
            const u = smoothstep(0.10, 0.22, t);
            r.stage = lerp(0.05, 0.46, u);
            r.crouch = 0.55 * (1 - 0.35 * u);
            r.ty = 0.45 * (1 - 0.45 * u);
          } else if (t < 0.305) {
            const u = clamp((t - 0.22) / 0.085, 0, 1);
            r.stage = lerp(0.56, 1.04, u);
            r.crouch = 0.36 * (1 - u);
            r.ty = lerp(0.25, -0.8, u);
          } else if (t < 0.48) {
            const u = (t - 0.305) / 0.175;
            r.stage = 1.0 + 0.5 * (0.5 - 0.5 * Math.cos(t * Math.PI * 2 / 0.38));
            r.crouch = 0.55 * (1 - smoothstep(0, 0.35, u));
            r.ty = -1.2 * Math.sin(u * Math.PI);
            r.tx = 1.4 * Math.sin((t - 0.18) * 24) * Math.exp(-(t - 0.18) * 2.5);
            r.rad = 0.026 * Math.sin((t - 0.18) * 20);
          } else if (t < 1.18) {
            const u = (t - 0.46) / 0.72;
            r.stage = 1.0 + 0.5 * (0.5 - 0.5 * Math.cos(t * Math.PI * 2 / 0.42));
            r.crouch = 0.18 * Math.abs(Math.sin(t * 6.5)) * (1 - u * 0.5);
            r.ty = -0.5 * Math.abs(Math.sin(t * 6.5));
            r.tx = 1.2 * Math.sin(t * 9.5);
            r.rad = 0.022 * Math.sin(t * 8.0);
          } else {
            const u = clamp((t - 1.18) / 0.22, 0, 1);
            r.stage = 2.0;
            r.tx = 0.8 * Math.sin(t * 8) * (1 - u);
            r.rad = 0.014 * Math.sin(t * 7) * (1 - u);
          }
        } else if (!rm) {
          // 非 R4 站姿惊吓：仅上半身急促抽气耸肩与同相微颤（消除 bx/bz 反相错切），靴子稳贴地面不离地飘起
          const gasp = t < 0.08 ? smoothstep(0, 0.08, t) : (1 - smoothstep(0.08, 0.55, t));
          const recoilDip = smoothstep(0.28, 0.55, t) * (1 - smoothstep(0.55, 0.95, t));
          const shudder = t >= 0.04 && t < 0.72 ? Math.sin((t - 0.04) * 24) * Math.exp(-(t - 0.04) * 4.5) : 0;
          r.by = (0.68 * gasp - 0.20 * recoilDip) * lead;
          r.bz = 0.24 * shudder * lead;
          r.bx = 0.14 * shudder * lead;
          r.ay = (0.44 * env + 0.12 * gasp) * lead;
          r.az = 0.18 * Math.sin(t * 14) * Math.exp(-t * 2.2) * lead;
          r.breathOverride = clamp(0.45 + 0.55 * gasp + 0.15 * Math.sin(t * 10) * env, 0, 1);
        }
      } else if (eff === 'dizzy') {
        r.cycle = rm ? 0.25 : (t / (isR4 ? 1.45 : 1.25)) % 1;
        r.phase = rm ? 0.5 : clamp(t / 6.0, 0, 1);
        r.vfx = r.cycle;
        const w = r.cycle * Math.PI * 2;
        const lead = rm ? 1 : smoothstep(0.04, 0.26, t);
        r.stage = rm ? 1.0 : (t < 0.18 ? smoothstep(0, 0.18, t) * 0.45 : 1.0);
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
        r.idleArmL = -6 * tuckK;
        r.idleArmR = -6 * tuckK;
        r.ax = (rm ? 0.04 : (isR4 ? 0.05 : 0.06) * Math.sin(w)) * lead;
        r.ay = (rm ? 0.02 : (isR4 ? 0.04 : 0.05) * Math.cos(w)) * lead;
        r.az = (rm ? 0.03 : (isR4 ? 0.04 : 0.06) * Math.sin(w + 0.5)) * lead;
        if (isR4) {
          r.bx = (rm ? 0 : 0.04 * Math.sin(w)) * lead;
          r.bz = (rm ? 0 : 0.03 * Math.sin(w + 0.4)) * lead;
        } else {
          // 非 R4 立体眩晕：双脚稳钉地面，腰部以上同相圆弧摇晃（收敛 shear，配合 3D 躯干变形器自然呈现 8 字微晕）
          r.bz = (rm ? 0 : 0.50 * Math.sin(w)) * lead;
          r.bx = (rm ? 0 : 0.18 * Math.sin(w + 0.35)) * lead;
          r.by = (rm ? -0.18 : (-0.22 + 0.24 * Math.cos(w * 2))) * lead;
          r.breathOverride = rm ? 0.4 : (0.44 + 0.22 * Math.sin(w * 2));
        }
        if (isR5Artic && !rm && t >= 3.10 && t < 4.40) {
          // 拍 3 紧闭纯黑眼高频甩头清醒
          const sh = Math.sin((t - 3.10) * Math.PI * 2 / 0.42);
          r.ax = 0.42 * sh;
          r.az = 0.12 * sh;
          r.eyeMul = t < 4.10 ? 0 : 1;
        }
        r.overrideLook = true;
        if (!rm && isR4) {
          r.rad = 0.042 * Math.sin(w) * lead;
          r.tx = 1.4 * Math.sin(w) * lead;
          r.ty = (0.7 + 0.4 * Math.cos(w * 2)) * lead;
        }
      } else if (eff === 'celebrate') {
        r.phase = rm ? 0.5 : clamp(t / 3.6, 0, 1);
        if (isFix7) {
          // v4.5 Fix7 冷静 3 拍举牌庆祝（0px 靴漂、无滑稽跳跃）：
          // Beat 1 (0..0.48s) 冷静背手拿取 -> Beat 2 (0.48..3.05s) 平稳举起白圆绿圈对勾牌（活头亮眼渐暖为纯黑 Smile 笑眼）-> Beat 3 (3.05..3.6s) 冷静收回
          r.overrideLook = true;
          if (rm) {
            r.pose = ACT_POSE.celebrate;
            r.celAnim = isFix9 ? 2.0 : 0;
            r.cycle = 0.45;
            r.ay = 0.12;
            r.az = 0.08;
            r.by = 0.18;
            r.breathOverride = 0.56;
            r.eyeMul = 0;
            r.expr = 'celebrate';
          } else if (isFix9) {
            // v4.5 Fix9/Fix10 日系精绑真 60 FPS 连续曲线袖管单臂取牌举牌（全程 pose=8、原躯干与左臂零替换 = 0px 体型跳跃 & 0px 靴漂，
            // 真 C1 分段三次 Hermite 曲线零速度断点 + 躯干配重转身 + 视线微追随 + 原生 PhysicsCelSign 手腕惯性微弹）
            r.pose = ACT_POSE.celebrate;
            if (t < 0.42) {
              const e = smoothstep(0, 0.34, t);
              r.celAnim = evalHermite(FIX10_CEL_KEYS, t);
              r.cycle = 0;
              r.bx = 0.20 * e;
              r.bz = 0.08 * e;
              r.by = -0.10 * e;
              r.ax = 0.14 * e;
              r.ay = -0.05 * e;
              r.az = 0.04 * e;
              r.ex = 0.28 * e;
              r.ey = -0.18 * e;
              r.breathOverride = lerp(0.50, 0.44, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 1.06) {
              const e = smoothstep(0.42, 1.06, t);
              r.celAnim = evalHermite(FIX10_CEL_KEYS, t);
              r.cycle = 0;
              r.bx = lerp(0.20, 0.02, e);
              r.bz = lerp(0.08, 0.04, e);
              r.by = lerp(-0.10, 0.22, e);
              r.ax = lerp(0.14, 0.02, e);
              r.ay = lerp(-0.05, 0.13, e);
              r.az = lerp(0.04, 0.10, e);
              r.ex = lerp(0.28, 0.0, e);
              r.ey = lerp(-0.18, 0.06, e);
              r.breathOverride = lerp(0.44, 0.64, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 2.62) {
              const holdT = t - 1.06;
              const env = smoothstep(1.06, 1.26, t) * (1 - smoothstep(2.42, 2.62, t));
              const sway = Math.sin(holdT * Math.PI * 2 / 2.2);
              const br = Math.sin(holdT * Math.PI * 2 / 1.8);
              r.celAnim = 2.00 + 0.036 * br * env;
              r.cycle = (holdT / 1.2) % 1;
              r.by = lerp(0.22, 0.25 + 0.05 * br, env);
              r.bz = lerp(0.04, 0.07 * sway, env);
              r.bx = lerp(0.02, 0.05 * sway, env);
              r.ay = lerp(0.13, 0.15 + 0.04 * br, env);
              r.az = lerp(0.10, 0.10 + 0.04 * sway, env);
              r.ax = lerp(0.02, 0.04 * sway, env);
              r.ex = 0.04 * sway * env;
              r.ey = lerp(0.06, 0.04, env);
              r.breathOverride = clamp(lerp(0.64, 0.58 + 0.16 * br, env), 0, 1);
              if (t < 1.20) {
                r.eyeMul = 1;
                r.clearExpr = true;
              } else if (t < 1.38) {
                r.eyeMul = 1 - smoothstep(1.20, 1.38, t);
                r.expr = 'celebrate';
              } else if (t < 2.44) {
                r.eyeMul = 0;
                r.expr = 'celebrate';
              } else if (t < 2.60) {
                r.eyeMul = smoothstep(2.44, 2.60, t);
                r.expr = 'celebrate';
              } else {
                r.eyeMul = 1;
                r.clearExpr = true;
              }
            } else if (t < 3.22) {
              const e = smoothstep(2.62, 3.22, t);
              r.celAnim = evalHermite(FIX10_CEL_KEYS, t);
              r.cycle = 0;
              r.bx = lerp(0.02, 0.14, e);
              r.bz = lerp(0.04, 0.07, e);
              r.by = lerp(0.22, -0.07, e);
              r.ax = lerp(0.02, 0.11, e);
              r.ay = lerp(0.13, -0.03, e);
              r.az = lerp(0.10, 0.03, e);
              r.ex = lerp(0.0, 0.22, e);
              r.ey = lerp(0.06, -0.14, e);
              r.breathOverride = lerp(0.64, 0.46, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else {
              const e = smoothstep(3.22, 3.60, t);
              r.celAnim = evalHermite(FIX10_CEL_KEYS, t);
              r.cycle = 0;
              r.bx = lerp(0.14, 0, e);
              r.bz = lerp(0.07, 0, e);
              r.by = lerp(-0.07, 0, e);
              r.ax = lerp(0.11, 0, e);
              r.ay = lerp(-0.03, 0, e);
              r.az = lerp(0.03, 0, e);
              r.ex = lerp(0.22, 0, e);
              r.ey = lerp(-0.14, 0, e);
              r.breathOverride = lerp(0.46, 0.50, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            }
          } else if (isFix8Mid) {
            // v4.5 Fix8 流畅 7 拍举牌往返（0px 靴漂）：
            // reach(17) -> mid1(21 腰侧抽出) -> mid2(22 胸前上举) -> hold(8 稳稳举牌 + 纯黑 Smile 笑眼) -> mid2(22) -> mid1(21) -> reach(17)
            if (t < 0.22) {
              const e = smoothstep(0, 0.22, t);
              r.pose = ACT_POSE.celebrateReach;
              r.cycle = 0;
              r.bx = 0.14 * e;
              r.bz = 0.08 * e;
              r.by = -0.10 * e;
              r.ax = 0.08 * e;
              r.ay = -0.02 * e;
              r.az = 0.03 * e;
              r.breathOverride = lerp(0.50, 0.46, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 0.40) {
              const e = smoothstep(0.22, 0.40, t);
              r.pose = ACT_POSE.celebrateMid1;
              r.cycle = 0;
              r.bx = lerp(0.14, 0.08, e);
              r.bz = lerp(0.08, 0.05, e);
              r.by = lerp(-0.10, 0.04, e);
              r.ax = lerp(0.08, 0.05, e);
              r.ay = lerp(-0.02, 0.05, e);
              r.az = lerp(0.03, 0.06, e);
              r.breathOverride = lerp(0.46, 0.56, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 0.58) {
              const e = smoothstep(0.40, 0.58, t);
              r.pose = ACT_POSE.celebrateMid2;
              r.cycle = 0;
              r.bx = lerp(0.08, 0.03, e);
              r.bz = lerp(0.05, 0.04, e);
              r.by = lerp(0.04, 0.18, e);
              r.ax = lerp(0.05, 0.02, e);
              r.ay = lerp(0.05, 0.12, e);
              r.az = lerp(0.06, 0.09, e);
              r.breathOverride = lerp(0.56, 0.64, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 2.76) {
              const holdT = t - 0.58;
              const settle = smoothstep(0.58, 0.78, t);
              const outBlend = 1 - smoothstep(2.58, 2.76, t);
              const sway = Math.sin(holdT * Math.PI * 2 / 2.2);
              const br = Math.sin(holdT * Math.PI * 2 / 1.8);
              const env = settle * outBlend;
              r.pose = ACT_POSE.celebrate;
              r.cycle = (holdT / 1.2) % 1;
              r.by = lerp(0.18, 0.24 + 0.05 * br, env);
              r.bz = lerp(0.04, 0.07 * sway, env);
              r.bx = lerp(0.03, 0.05 * sway, env);
              r.ay = lerp(0.12, 0.14 + 0.04 * br, env);
              r.az = lerp(0.09, 0.10 + 0.04 * sway, env);
              r.ax = lerp(0.02, 0.04 * sway, env);
              r.breathOverride = clamp(lerp(0.60, 0.58 + 0.16 * br, env), 0, 1);
              if (t < 0.98) {
                r.eyeMul = 1;
                r.clearExpr = t < 0.78;
              } else if (t < 1.18) {
                r.eyeMul = 1 - smoothstep(0.98, 1.18, t);
                r.expr = 'celebrate';
              } else if (t < 2.52) {
                r.eyeMul = 0;
                r.expr = 'celebrate';
              } else if (t < 2.72) {
                r.eyeMul = smoothstep(2.52, 2.72, t);
                r.expr = 'celebrate';
              } else {
                r.eyeMul = 1;
                r.clearExpr = true;
              }
            } else if (t < 2.94) {
              const e = smoothstep(2.76, 2.94, t);
              r.pose = ACT_POSE.celebrateMid2;
              r.cycle = 0;
              r.bx = lerp(0.03, 0.07, e);
              r.bz = lerp(0.04, 0.05, e);
              r.by = lerp(0.18, 0.05, e);
              r.ax = lerp(0.02, 0.05, e);
              r.ay = lerp(0.12, 0.05, e);
              r.az = lerp(0.09, 0.05, e);
              r.breathOverride = lerp(0.60, 0.54, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 3.12) {
              const e = smoothstep(2.94, 3.12, t);
              r.pose = ACT_POSE.celebrateMid1;
              r.cycle = 0;
              r.bx = lerp(0.07, 0.12, e);
              r.bz = lerp(0.05, 0.07, e);
              r.by = lerp(0.05, -0.06, e);
              r.ax = lerp(0.05, 0.07, e);
              r.ay = lerp(0.05, 0.0, e);
              r.az = lerp(0.05, 0.03, e);
              r.breathOverride = lerp(0.54, 0.48, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else {
              const e = smoothstep(3.12, 3.60, t);
              r.pose = ACT_POSE.celebrateReach;
              r.cycle = 0;
              r.bx = lerp(0.12, 0, e);
              r.bz = lerp(0.07, 0, e);
              r.by = lerp(-0.06, 0, e);
              r.ax = lerp(0.07, 0, e);
              r.ay = 0;
              r.az = lerp(0.03, 0, e);
              r.breathOverride = lerp(0.48, 0.50, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            }
          } else if (t < 0.48) {
            const u = clamp(t / 0.48, 0, 1);
            const s = Math.sin(u * Math.PI);
            const e = smoothstep(0, 1, u);
            r.pose = ACT_POSE.celebrateReach;
            r.cycle = 0;
            r.bx = 0.14 * s;
            r.bz = 0.08 * s;
            r.by = -0.10 * s;
            r.ax = 0.10 * s;
            r.ay = 0.04 * e;
            r.az = 0.04 * e;
            r.breathOverride = 0.48 + 0.12 * e;
            r.eyeMul = 1;
            r.clearExpr = true;
          } else if (t < 3.05) {
            const holdT = t - 0.48;
            const raise = smoothstep(0.48, 0.78, t);
            const sway = Math.sin(holdT * Math.PI * 2 / 2.2);
            const br = Math.sin(holdT * Math.PI * 2 / 1.8);
            r.pose = ACT_POSE.celebrate;
            r.cycle = (holdT / 1.2) % 1;
            r.by = (0.24 + 0.06 * br) * raise;
            r.bz = 0.08 * sway * raise;
            r.bx = 0.06 * sway * raise;
            r.ay = (0.14 + 0.04 * br) * raise;
            r.az = (0.10 + 0.05 * sway) * raise;
            r.ax = 0.04 * sway * raise;
            r.breathOverride = clamp(0.56 + 0.18 * br * raise, 0, 1);
            if (t < 0.98) {
              r.eyeMul = 1;
              r.clearExpr = t < 0.78;
            } else if (t < 1.18) {
              r.eyeMul = 1 - smoothstep(0.98, 1.18, t);
              r.expr = 'celebrate';
            } else if (t < 2.75) {
              r.eyeMul = 0;
              r.expr = 'celebrate';
            } else if (t < 2.98) {
              r.eyeMul = smoothstep(2.75, 2.98, t);
              r.expr = 'celebrate';
            } else {
              r.eyeMul = 1;
              r.clearExpr = true;
            }
          } else {
            const u = clamp((t - 3.05) / 0.55, 0, 1);
            const s = Math.sin(u * Math.PI);
            r.pose = ACT_POSE.celebrateReach;
            r.cycle = 0;
            r.bx = 0.12 * s;
            r.bz = 0.06 * s;
            r.by = lerp(0.14, 0, u);
            r.ay = lerp(0.10, 0, u);
            r.az = lerp(0.06, 0, u);
            r.breathOverride = lerp(0.56, 0.50, u);
            r.eyeMul = 1;
            r.clearExpr = true;
          }
        } else {
          r.cycle = rm ? 0.45 : (t / (isR4 ? 0.86 : 0.72)) % 1;
          r.vfx = rm ? 0.5 : (t / 0.92) % 1;
          const lead = rm ? 1 : smoothstep(isR5Artic ? 0.06 : 0.04, isR5Artic ? 0.34 : 0.24, t);
          r.ay = 0.30 * lead;
          r.az = (rm ? 0.14 : 0.18 * Math.sin(t * Math.PI * 2 / 1.72)) * lead;
          r.eyeMul = isR4 && !rm ? lerp(1, 0, isR5Artic ? smoothstep(0.16, 0.42, t) : lead) : 0; // 配合 Smile 展示纯黑开心闭眼弧线（R5 错开抬臂峰值）
          r.overrideLook = true;
          r.breathChest = rm ? 0.75 : (0.55 + 0.30 * Math.sin(t * Math.PI * 2 / 0.86));
          const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
          r.idleArmL = -8 * tuckK;
          r.idleArmR = -8 * tuckK;
          if (rm) {
            r.stage = 1.0;
          } else if (isR5Artic) {
            // Arm-Fix 蹲起（0->10->11）完成前压住彩带 stage=0.25，杜绝 784->800ms 低蹲时顶边彩带突现 20.2px 跳切
            const celVfxStart = isR5ArmFix ? 0.64 : 0.14;
            r.stage = t < celVfxStart ? 0.25 : (1.0 + 0.5 * (0.5 - 0.5 * Math.cos(r.cycle * Math.PI * 2)));
            const hop = t >= 1.30 && t < 1.86 ? Math.sin(((t - 1.30) / 0.56) * Math.PI) : 0;
            const standGain = isR5ArmFix ? smoothstep(0.56, 0.74, t) : 1;
            r.ty = (-1.35 * hop + 0.45 * (1 - hop) * (0.5 + 0.5 * Math.cos(r.cycle * Math.PI * 2))) * standGain;
            r.tx = 1.1 * Math.sin(t * Math.PI * 2 / 1.50) * lead;
            r.rad = 0.022 * Math.sin(t * Math.PI * 2 / 1.50) * lead;
          } else if (isR4 && hasR4Act && this.r4ActBlend < 0.50) {
            // 0.50 切入 celebrate_dip 前配合 rig WarpActHeadShift 柔和预蹲，消除 dtop=+18.8 瞬坠
            const pre = smoothstep(0, 0.46, this.r4ActProg);
            r.stage = 0.08;
            r.crouch = 0.50 * pre;
            r.ty = 1.4 * pre;
          } else if (t < 0.22 && isR4) {
            const u = smoothstep(0.10, 0.22, t);
            r.stage = lerp(0.08, 0.46, u);
            r.crouch = 0.50 * (1 - 0.30 * u);
            r.ty = 1.4 * (1 - 0.25 * u);
          } else if (t < 0.256 && isR4) {
            // 先跨 0.50 切出 pump_low 躯干（0.62 < 0.75），2 帧后再跨 0.75 出彩带特效，杜绝同帧叠加
            r.stage = 0.62;
            r.crouch = 0.30;
            r.ty = 1.0;
          } else {
            const c = r.cycle;
            r.stage = 1.0 + 0.5 * (0.5 - 0.5 * Math.cos(c * Math.PI * 2));
            if (isR4) {
              // R4 顶边安全硬约束：actTy 严格留在 [0..1.8]，克制节律使 exit instant <= 25% 且 minTop >= 5.0
              const dip = 0.5 + 0.5 * Math.cos(c * Math.PI * 2);
              r.crouch = 0.52 * dip;
              r.ty = 1.6 * dip;
              r.tx = 0.9 * Math.sin(t * Math.PI * 2 / 1.72) * lead;
              r.rad = 0.022 * Math.sin(t * Math.PI * 2 / 1.72) * lead;
            } else if (c < 0.20) {
              const sq = Math.sin((c / 0.20) * Math.PI * 0.5);
              r.ty = 2.4 * sq;
              r.sy = 1 - 0.03 * sq; r.sx = 1 + 0.025 * sq;
            } else if (c < 0.78) {
              const u = (c - 0.20) / 0.58;
              const j = Math.sin(u * Math.PI);
              r.ty = -7.8 * j;
              r.rad = 0.045 * Math.sin(t * Math.PI * 2 / 1.44) * j;
              r.sy = 1 + 0.018 * j; r.sx = 1 - 0.014 * j;
            } else {
              const u = (c - 0.78) / 0.22;
              const sq = Math.sin(u * Math.PI);
              r.ty = 1.8 * sq;
              r.sy = 1 - 0.028 * sq; r.sx = 1 + 0.022 * sq;
            }
          }
        }
      } else if (eff === 'restock') {
        r.phase = rm ? 0.5 : clamp(t / 4.0, 0, 1);
        if (isFix7) {
          // v4.5 Fix7 冷静 3 拍医疗包补能（0px 靴漂）：
          // Beat 1 (0..0.52s) 冷静背手拿医疗包 -> Beat 2 (0.52..3.38s) 紧贴胸口治愈 + 连续上升绿十字 VFX/光晕（睁眼渐暖为纯黑 Smile 笑眼）-> Beat 3 (3.38..4.0s) 收回
          r.overrideLook = true;
          if (rm) {
            r.pose = ACT_POSE.restock;
            r.rstAnim = isFix9 ? 2.0 : 0;
            r.restockVfx = 1.0;
            r.cycle = 0.42;
            r.by = 0.14;
            r.ay = 0.08;
            r.breathOverride = 0.62;
            r.eyeMul = 0;
            r.expr = 'restock';
          } else if (isFix9) {
            // v4.5 Fix9/Fix10 日系精绑真 60 FPS 单手先拎提手取出 -> 绕腰前移 -> 左手接住 -> 右手换握 -> 双手贴胸治愈
            // （全程 pose=13、原躯干零替换 = 0px 体型跳跃 & 0px 靴漂，真 C1 三次 Hermite 零卡顿连贯曲线 + 视线追随 + 原生 PhysicsRstMedkit）
            r.pose = ACT_POSE.restock;
            if (t < 0.44) {
              const e = smoothstep(0, 0.34, t);
              r.rstAnim = evalHermite(FIX10_RST_KEYS, t);
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = 0.18 * e;
              r.bz = 0.07 * e;
              r.by = -0.08 * e;
              r.ax = 0.16 * e;
              r.ay = -0.08 * e;
              r.ex = 0.34 * e;
              r.ey = -0.26 * e;
              r.breathOverride = lerp(0.50, 0.45, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 0.80) {
              const e = smoothstep(0.44, 0.80, t);
              r.rstAnim = evalHermite(FIX10_RST_KEYS, t);
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(0.18, 0.09, e);
              r.bz = lerp(0.07, 0.04, e);
              r.by = lerp(-0.08, -0.04, e);
              r.ax = lerp(0.16, 0.20, e);
              r.ay = lerp(-0.08, -0.14, e);
              r.ex = lerp(0.34, 0.42, e);
              r.ey = lerp(-0.26, -0.34, e);
              r.breathOverride = lerp(0.45, 0.47, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 1.12) {
              const e = smoothstep(0.80, 1.12, t);
              r.rstAnim = evalHermite(FIX10_RST_KEYS, t);
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(0.09, 0.0, e);
              r.bz = lerp(0.04, 0.0, e);
              r.by = lerp(-0.04, 0.02, e);
              r.ax = lerp(0.20, 0.0, e);
              r.ay = lerp(-0.14, -0.08, e);
              r.ex = lerp(0.42, 0.0, e);
              r.ey = lerp(-0.34, -0.20, e);
              r.breathOverride = lerp(0.47, 0.52, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 1.54) {
              const e = smoothstep(1.12, 1.54, t);
              r.rstAnim = evalHermite(FIX10_RST_KEYS, t);
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = 0.0;
              r.bz = 0.0;
              r.by = lerp(0.02, 0.16, e);
              r.ax = 0.0;
              r.ay = lerp(-0.08, 0.10, e);
              r.az = 0.04 * e;
              r.ex = 0.0;
              r.ey = lerp(-0.20, 0.04, e);
              r.breathOverride = lerp(0.52, 0.62, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 2.86) {
              const healT = t - 1.54;
              const fadeIn = smoothstep(1.54, 1.74, t);
              const fadeOut = 1 - smoothstep(2.62, 2.86, t);
              const vfxEnv = fadeIn * fadeOut;
              const breathe = Math.sin(healT * Math.PI * 2 / 1.4);
              const sway = Math.sin(healT * Math.PI * 2 / 2.4);
              r.rstAnim = 2.00 - 0.014 * (0.5 - 0.5 * breathe) * vfxEnv;
              r.restockVfx = vfxEnv;
              r.cycle = (healT / 1.15) % 1;
              r.by = lerp(0.16, 0.18 + 0.13 * breathe, vfxEnv);
              r.bz = 0.07 * sway * vfxEnv;
              r.bx = 0.05 * sway * vfxEnv;
              r.ay = lerp(0.10, 0.11 + 0.05 * breathe, vfxEnv);
              r.az = lerp(0.04, 0.08 * sway, vfxEnv);
              r.ex = 0.03 * sway * vfxEnv;
              r.ey = lerp(0.04, 0.03, vfxEnv);
              r.breathOverride = clamp(lerp(0.62, 0.48 + 0.32 * (0.5 + 0.5 * breathe), vfxEnv), 0, 1);
              if (t < 1.58) {
                r.eyeMul = 1;
                r.clearExpr = true;
              } else if (t < 1.74) {
                r.eyeMul = 1 - smoothstep(1.58, 1.74, t);
                r.expr = 'restock';
              } else if (t < 2.62) {
                r.eyeMul = 0;
                r.expr = 'restock';
              } else if (t < 2.84) {
                r.eyeMul = smoothstep(2.62, 2.84, t);
                r.expr = 'restock';
              } else {
                r.eyeMul = 1;
                r.clearExpr = true;
              }
            } else if (t < 3.68) {
              const e = smoothstep(2.86, 3.68, t);
              r.rstAnim = evalHermite(FIX10_RST_KEYS, t);
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(0.0, 0.14, e);
              r.bz = lerp(0.0, 0.06, e);
              r.by = lerp(0.16, -0.06, e);
              r.ax = lerp(0.0, 0.13, e);
              r.ay = lerp(0.10, -0.07, e);
              r.az = lerp(0.04, 0.0, e);
              r.ex = lerp(0.0, 0.26, e);
              r.ey = lerp(0.04, -0.22, e);
              r.breathOverride = lerp(0.62, 0.46, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else {
              const e = smoothstep(3.68, 4.00, t);
              r.rstAnim = evalHermite(FIX10_RST_KEYS, t);
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(0.14, 0, e);
              r.bz = lerp(0.06, 0, e);
              r.by = lerp(-0.06, 0, e);
              r.ax = lerp(0.13, 0, e);
              r.ay = lerp(-0.07, 0, e);
              r.ex = lerp(0.26, 0, e);
              r.ey = lerp(-0.22, 0, e);
              r.breathOverride = lerp(0.46, 0.50, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            }
          } else if (isFix8Mid) {
            // v4.5 Fix8 流畅 7 拍医疗包补能往返（0px 靴漂）：
            // reach(18) -> mid1(23 腰前捧出) -> mid2(24 抬向胸口) -> heal(13 贴胸治愈 + 0->1->0 绿十字 VFX) -> mid2(24) -> mid1(23) -> reach(18)
            if (t < 0.24) {
              const e = smoothstep(0, 0.24, t);
              r.pose = ACT_POSE.restockReach;
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = -0.14 * e;
              r.bz = -0.08 * e;
              r.by = -0.10 * e;
              r.ax = -0.08 * e;
              r.ay = -0.04 * e;
              r.breathOverride = lerp(0.50, 0.45, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 0.44) {
              const e = smoothstep(0.24, 0.44, t);
              r.pose = ACT_POSE.restockMid1;
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(-0.14, -0.06, e);
              r.bz = lerp(-0.08, -0.04, e);
              r.by = lerp(-0.10, 0.0, e);
              r.ax = lerp(-0.08, -0.03, e);
              r.ay = lerp(-0.04, 0.0, e);
              r.breathOverride = lerp(0.45, 0.52, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 0.64) {
              const e = smoothstep(0.44, 0.64, t);
              r.pose = ACT_POSE.restockMid2;
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(-0.06, 0.0, e);
              r.bz = lerp(-0.04, 0.0, e);
              r.by = lerp(0.0, 0.12, e);
              r.ax = lerp(-0.03, 0.0, e);
              r.ay = lerp(0.0, 0.07, e);
              r.az = 0.03 * e;
              r.breathOverride = lerp(0.52, 0.60, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 3.14) {
              const healT = t - 0.64;
              const fadeIn = smoothstep(0.64, 0.94, t);
              const fadeOut = 1 - smoothstep(2.84, 3.14, t);
              const vfxEnv = fadeIn * fadeOut;
              const breathe = Math.sin(healT * Math.PI * 2 / 1.4);
              const sway = Math.sin(healT * Math.PI * 2 / 2.4);
              r.pose = ACT_POSE.restock;
              r.restockVfx = vfxEnv;
              r.cycle = (healT / 1.15) % 1;
              r.by = lerp(0.12, 0.16 + 0.14 * breathe, vfxEnv);
              r.bz = 0.07 * sway * vfxEnv;
              r.bx = 0.05 * sway * vfxEnv;
              r.ay = lerp(0.07, 0.10 + 0.05 * breathe, vfxEnv);
              r.az = lerp(0.03, 0.08 * sway, vfxEnv);
              r.breathOverride = clamp(lerp(0.60, 0.46 + 0.34 * (0.5 + 0.5 * breathe), vfxEnv), 0, 1);
              if (t < 1.18) {
                r.eyeMul = 1;
                r.clearExpr = t < 0.92;
              } else if (t < 1.42) {
                r.eyeMul = 1 - smoothstep(1.18, 1.42, t);
                r.expr = 'restock';
              } else if (t < 2.82) {
                r.eyeMul = 0;
                r.expr = 'restock';
              } else if (t < 3.06) {
                r.eyeMul = smoothstep(2.82, 3.06, t);
                r.expr = 'restock';
              } else {
                r.eyeMul = 1;
                r.clearExpr = true;
              }
            } else if (t < 3.34) {
              const e = smoothstep(3.14, 3.34, t);
              r.pose = ACT_POSE.restockMid2;
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(0.0, -0.06, e);
              r.bz = lerp(0.0, -0.04, e);
              r.by = lerp(0.12, 0.0, e);
              r.ax = lerp(0.0, -0.03, e);
              r.ay = lerp(0.07, 0.0, e);
              r.az = lerp(0.03, 0.0, e);
              r.breathOverride = lerp(0.60, 0.54, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else if (t < 3.54) {
              const e = smoothstep(3.34, 3.54, t);
              r.pose = ACT_POSE.restockMid1;
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(-0.06, -0.12, e);
              r.bz = lerp(-0.04, -0.07, e);
              r.by = lerp(0.0, -0.08, e);
              r.ax = lerp(-0.03, -0.06, e);
              r.ay = lerp(0.0, -0.03, e);
              r.breathOverride = lerp(0.54, 0.48, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            } else {
              const e = smoothstep(3.54, 4.00, t);
              r.pose = ACT_POSE.restockReach;
              r.restockVfx = 0;
              r.cycle = 0;
              r.bx = lerp(-0.12, 0, e);
              r.bz = lerp(-0.07, 0, e);
              r.by = lerp(-0.08, 0, e);
              r.ax = lerp(-0.06, 0, e);
              r.ay = lerp(-0.03, 0, e);
              r.breathOverride = lerp(0.48, 0.50, e);
              r.eyeMul = 1;
              r.clearExpr = true;
            }
          } else if (t < 0.52) {
            const u = clamp(t / 0.52, 0, 1);
            const s = Math.sin(u * Math.PI);
            const e = smoothstep(0, 1, u);
            r.pose = ACT_POSE.restockReach;
            r.restockVfx = 0;
            r.cycle = 0;
            r.bx = -0.14 * s;
            r.bz = -0.08 * s;
            r.by = -0.10 * s;
            r.ax = -0.08 * s;
            r.ay = -0.04 * e;
            r.breathOverride = 0.45 + 0.10 * e;
            r.eyeMul = 1;
            r.clearExpr = true;
          } else if (t < 3.38) {
            const healT = t - 0.52;
            const fadeIn = smoothstep(0.52, 0.86, t);
            const fadeOut = 1 - smoothstep(3.02, 3.36, t);
            const vfxEnv = fadeIn * fadeOut;
            const breathe = Math.sin(healT * Math.PI * 2 / 1.4);
            const sway = Math.sin(healT * Math.PI * 2 / 2.4);
            r.pose = ACT_POSE.restock;
            r.restockVfx = vfxEnv;
            r.cycle = (healT / 1.15) % 1;
            r.by = (0.16 + 0.14 * breathe) * vfxEnv;
            r.bz = 0.07 * sway * vfxEnv;
            r.bx = 0.05 * sway * vfxEnv;
            r.ay = (0.10 + 0.05 * breathe) * vfxEnv;
            r.az = 0.08 * sway * vfxEnv;
            r.breathOverride = clamp(0.46 + 0.34 * (0.5 + 0.5 * breathe) * vfxEnv, 0, 1);
            if (t < 1.25) {
              r.eyeMul = 1;
              r.clearExpr = t < 0.95;
            } else if (t < 1.50) {
              r.eyeMul = 1 - smoothstep(1.25, 1.50, t);
              r.expr = 'restock';
            } else if (t < 3.00) {
              r.eyeMul = 0;
              r.expr = 'restock';
            } else if (t < 3.28) {
              r.eyeMul = smoothstep(3.00, 3.28, t);
              r.expr = 'restock';
            } else {
              r.eyeMul = 1;
              r.clearExpr = true;
            }
          } else {
            const u = clamp((t - 3.38) / 0.62, 0, 1);
            const s = Math.sin(u * Math.PI);
            r.pose = ACT_POSE.restockReach;
            r.restockVfx = 0;
            r.cycle = 0;
            r.bx = -0.12 * s;
            r.bz = -0.06 * s;
            r.by = lerp(0.10, 0, u);
            r.ay = lerp(0.08, 0, u);
            r.az = lerp(0.04, 0, u);
            r.breathOverride = lerp(0.56, 0.50, u);
            r.eyeMul = 1;
            r.clearExpr = true;
          }
        } else {
          // 全新补能姿态（与 celebrate 彻底区分：睁眼自信拍胸/竖拇指充能节律 + 补给箱/电池特效；actTy >= 0 保顶边 >= 5.0）
          r.cycle = rm ? 0.4 : (t / 0.92) % 1;
          r.vfx = rm ? 0.5 : (t / 1.15) % 1;
          const w = r.cycle * Math.PI * 2;
          const lead = rm ? 1 : smoothstep(isR5Artic ? 0.06 : 0.04, isR5Artic ? 0.32 : 0.24, t);
          const endCalm = isR5Artic && !rm ? (1 - smoothstep(3.45, 3.82, t)) : 1;
          r.stage = rm ? 1.0 : (t < 0.18 ? smoothstep(0, 0.18, t) * 0.45 : (1.0 + 0.5 * (0.5 - 0.5 * Math.cos(w))));
          const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
          r.idleArmL = -8 * tuckK;
          r.idleArmR = -8 * tuckK;
          r.breathChest = rm ? 0.72 : (0.58 + 0.26 * Math.sin(w) * endCalm);
          r.crouch = rm ? 0 : 0.30 * Math.max(0, -Math.sin(w)) * lead * endCalm;
          r.ax = (rm ? 0.12 : 0.18 * Math.sin(w) * endCalm + 0.08 * (1 - endCalm)) * lead;
          r.ay = (isR5Artic && !isR5ArmFix && !rm && t >= 1.24 && t < 2.64 ? 0.28 : (0.16 + (rm ? 0 : 0.08 * Math.cos(w * 2) * endCalm))) * lead;
          r.az = (rm ? 0.10 : 0.12 * Math.sin(w) * endCalm + 0.06 * (1 - endCalm)) * lead;
          r.bx = (rm ? 0.08 : 0.10 * Math.sin(w) * endCalm) * lead;
          r.eyeMul = isR5Artic && !isR5ArmFix && !rm && t >= 1.32 && t < 2.52 ? 0 : 1; // R5-Artic 拍 2 畅饮闭眼；Arm-Fix 全程自信睁眼竖大拇指与 celebrate 区分
          r.overrideLook = true;
          if (!rm) {
            r.tx = 1.2 * Math.sin(w) * lead * endCalm;
            r.ty = (0.5 + 0.5 * Math.cos(w * 2) * endCalm) * lead;
            r.rad = 0.022 * Math.sin(w) * lead * endCalm;
          }
        }
      } else if (eff === 'yawn') {
        // 独立打哈欠（抬手遮口罩耸肩 + 泪花微光 → 揉眼 → 放下），与 doze 区分
        r.phase = rm ? 0.45 : clamp(t / 1.8, 0, 1);
        r.cycle = rm ? 0.35 : (t / 0.58) % 1;
        r.vfx = rm ? 0.5 : smoothstep(0.25, 0.95, t) * (1 - smoothstep(1.15, 1.65, t));
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : 0;
        r.idleArmL = -8 * tuckK;
        r.idleArmR = -8 * tuckK;
        if (rm) {
          r.stage = 1.0;
          r.breathChest = 0.9;
          r.ay = 0.12;
          r.eyeMul = 0.25;
          if (!isR4) { r.by = 0.35; r.breathOverride = 0.85; }
        } else if (t < 0.20) {
          const u = t / 0.20;
          r.stage = u * 0.44;
          r.breathChest = lerp(0.5, 0.85, u);
          r.ay = (isR4 ? 0.10 : 0.12) * u;
          r.eyeMul = lerp(1, isR4 ? 0.5 : 0.45, u);
          if (!isR4) { r.by = 0.28 * u; r.breathOverride = lerp(0.45, 0.72, u); }
        } else if (t < 1.05) {
          const u = (t - 0.20) / 0.85;
          const inhale = Math.sin(u * Math.PI);
          r.stage = 1.0;
          r.breathChest = 0.55 + 0.45 * inhale;
          if (isR4) {
            r.ay = 0.18 * inhale - 0.10 * (1 - inhale);
            r.az = 0.12 * Math.sin(u * Math.PI * 2);
            r.eyeMul = 0.22;
            r.ty = 1.0 * (1 - inhale);
            r.rad = 0.022 * Math.sin(u * Math.PI * 2);
          } else {
            // 非 R4 打哈欠：双脚钉地，上半身深吸气挺胸仰头 + 同相柔和舒展
            const yawSway = Math.sin(u * Math.PI * 2);
            r.by = 0.64 * inhale - 0.16 * (1 - inhale);
            r.bz = 0.14 * yawSway;
            r.bx = 0.08 * yawSway;
            r.ay = 0.28 * inhale - 0.10 * (1 - inhale);
            r.az = 0.14 * yawSway;
            r.breathOverride = 0.45 + 0.55 * inhale;
            r.eyeMul = 0.08;
          }
        } else if (t < 1.65) {
          const u = (t - 1.05) / 0.60;
          r.stage = 2.0;
          r.breathChest = lerp(0.65, 0.40, u);
          if (isR4) {
            r.ay = -0.16;
            r.ax = 0.14 * Math.sin(t * 9);
            r.az = 0.10 * Math.sin(t * 7);
            r.eyeMul = 0.15;
            r.tx = 1.0 * Math.sin(t * 6.5);
            r.ty = 1.0;
            r.rad = 0.018 * Math.sin(t * 6.5);
          } else {
            // 呼气回沉：上半身轻叹下沉并同相微晃，靴子纹丝不动
            const exhSway = Math.sin(u * Math.PI * 2);
            r.by = lerp(-0.16, -0.36, Math.sin(u * Math.PI * 0.5));
            r.bz = 0.10 * exhSway;
            r.bx = 0.06 * exhSway;
            r.ax = 0.14 * exhSway;
            r.ay = -0.20;
            r.az = 0.10 * exhSway;
            r.breathOverride = lerp(0.50, 0.20, u);
            r.eyeMul = 0.05;
          }
        } else {
          r.stage = 3.0;
          r.breathChest = 0.42;
          r.ay = -0.10;
          r.eyeMul = isR4 ? 0.25 : 0.20;
          if (!isR4) {
            r.by = lerp(-0.45, 0, clamp((t - 1.65) / 0.15, 0, 1));
            r.breathOverride = 0.35;
          }
        }
        r.overrideLook = true;
      } else if (eff === 'doze') {
        r.cycle = rm ? 0.45 : (t / 2.5) % 1;
        r.vfx = rm ? 0.5 : (t / 2.6) % 1;
        const lead = rm ? 1 : smoothstep(0.04, 0.26, t);
        const w = r.cycle * Math.PI * 2;
        const nod = rm ? 0.72 : (0.5 - 0.5 * Math.cos(w));
        // Group F 防黑团：控制 ParamAngleY >= -5.4°（由躯干前驼 by 承担栽头重量），并在惊醒拍解锁 sleeping 睁出亮蓝眼！
        const jerk = !rm && r.cycle > 0.76 && r.cycle < 0.92 ? Math.sin(((r.cycle - 0.76) / 0.16) * Math.PI) : 0;
        r.stage = rm ? 0.55 : (jerk > 0.25 ? 0.96 : (0.76 * nod));
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : (1 - lead);
        r.idleArmL = -34 * tuckK;
        r.idleArmR = -34 * tuckK;
        r.breathChest = rm ? 0.4 : (0.35 + 0.32 * (0.5 + 0.5 * Math.sin(w)));
        r.ay = (isR4 ? (-0.06 - 0.10 * nod + 0.22 * jerk) : (-0.10 - 0.26 * nod + 0.30 * jerk)) * lead;
        r.az = ((isR4 ? 0.14 : 0.16) * Math.sin(w)) * lead;
        r.by = (isR4 ? (-0.28 * nod + 0.16 * jerk) : (-0.42 * nod + 0.34 * jerk)) * lead;
        if (!isR4) {
          r.bz = (rm ? 0 : 0.14 * Math.sin(w)) * lead;
          r.bx = (rm ? 0 : 0.06 * Math.sin(w)) * lead;
          r.breathOverride = rm ? 0.35 : clamp(0.22 + 0.66 * (0.5 + 0.5 * Math.sin(w - 0.6)) + 0.22 * jerk, 0, 1);
        }
        r.ex = jerk > 0.25 ? 0.65 * Math.sin(((r.cycle - 0.76) / 0.16) * Math.PI * 2) * lead : 0;
        r.ey = (-0.20 * nod + 0.22 * jerk) * lead;
        r.snapAwake = Boolean(!rm && jerk > 0.25);
        r.snapAwakeAmt = rm ? 0 : jerk;
        r.eyeMul = rm ? 0 : (jerk > 0.25 ? 1.0 : (isR4 ? lerp(1, 0, lead) : 0));
        r.overrideLook = true;
        if (!rm && isR4) {
          r.ty = Math.max(0, 0.9 * nod - 0.5 * jerk) * lead;
          r.tx = 0.75 * Math.sin(w) * lead;
          r.rad = 0.018 * Math.sin(w) * lead;
        }
      } else if (eff === 'lookaround') {
        // 3.2 秒内：抬手搭凉棚 → 躯干先行转向、头眼随后左看 → 右看 → 放下；微抬下巴确保蓝眼完全不被刘海遮挡
        r.phase = rm ? 0.3 : clamp(t / 3.2, 0, 1);
        r.cycle = rm ? 0.25 : (t / 0.95) % 1;
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : 0;
        r.idleArmL = -8 * tuckK;
        r.idleArmR = -8 * tuckK;
        if (rm) {
          r.stage = 1.0;
          r.ax = -0.45;
          r.ay = 0.16;
          r.ex = -0.72;
          r.bx = -0.26;
          r.az = 0.10;
        } else if (t < 0.22) {
          const u = t / 0.22;
          r.stage = u * 0.44;
          r.ay = 0.10 * u;
          r.bx = -0.08 * u;
        } else if (t < 1.55) {
          const envBody = smoothstep(0.20, 0.56, t) * (1 - smoothstep(1.22, 1.55, t));
          const envHead = smoothstep(0.30, 0.66, t) * (1 - smoothstep(1.25, 1.55, t));
          const scanL = isR5ArmFix ? Math.sin((t - 0.30) * 5.2) : 0;
          r.stage = 1.0;
          r.bx = (isR4 ? -0.40 : -0.32) * envBody;
          if (!isR4) {
            r.bz = -0.14 * envBody;
            r.breathOverride = 0.50 + 0.16 * envBody;
          }
          r.ax = (-0.56 + 0.14 * scanL) * envHead;
          r.ex = (-0.80 + 0.18 * scanL) * envBody;
          r.ay = (0.16 + (isR5ArmFix ? 0.12 * Math.cos((t - 0.30) * 5.2) : 0)) * envHead;
          r.az = (0.10 + 0.08 * scanL) * envHead;
          if (isR4) {
            r.tx = (-2.0 + 0.75 * scanL) * envBody;
            r.rad = (-0.025 + 0.012 * scanL) * envBody;
          }
        } else if (isR5ArmFix) {
          // Arm-Fix：右望持续带好奇微探扫视（保证 loopMotion >= 3.2%），仅末 0.28s 阻尼微晃同时保持右望满幅直至退场触发
          const envBody = smoothstep(1.54, 1.90, t);
          const envHead = smoothstep(1.64, 2.00, t);
          const oscCalm = 1 - smoothstep(2.90, 3.14, t);
          const scanR = Math.sin((t - 1.65) * 5.6) * oscCalm;
          r.stage = 2.0;
          r.bx = (0.38 + 0.10 * scanR) * envBody;
          r.ax = (0.54 + 0.18 * scanR) * envHead;
          r.ex = (0.78 + 0.20 * scanR) * envBody;
          r.ay = (0.16 + 0.14 * Math.cos((t - 1.65) * 5.6) * oscCalm) * envHead;
          r.az = (-0.10 + 0.10 * scanR) * envHead;
          r.tx = (1.9 + 1.15 * scanR) * envBody;
          r.ty = 0.55 * (0.5 - 0.5 * Math.cos((t - 1.65) * 5.6)) * oscCalm * envBody;
          r.rad = (0.024 + 0.015 * scanR) * envBody;
        } else if (t < 2.90) {
          const envBody = smoothstep(1.54, 1.90, t) * (1 - smoothstep(2.58, 2.90, t));
          const envHead = smoothstep(1.64, 2.00, t) * (1 - smoothstep(2.60, 2.90, t));
          r.stage = 2.0;
          r.bx = (isR4 ? 0.40 : 0.32) * envBody;
          if (!isR4) {
            r.bz = 0.14 * envBody;
            r.breathOverride = 0.50 + 0.16 * envBody;
          }
          r.ax = 0.56 * envHead;
          r.ex = 0.80 * envBody;
          r.ay = 0.16 * envHead;
          r.az = -0.10 * envHead;
          if (isR4) {
            r.tx = 2.0 * envBody;
            r.rad = 0.025 * envBody;
          }
        } else {
          r.stage = 3.0;
          r.ay = 0.08 * (1 - clamp((t - 2.90) / 0.30, 0, 1));
        }
        r.overrideLook = true;
      } else if (eff === 'land' && !rm && this.hangExit && t < HANG_DROP_S) {
        // R3 兼容路径：松手下坠（95ms）+ 触地前轻微纵向拉伸
        const u = clamp(t / HANG_DROP_S, 0, 1);
        const e = u * u;
        const pre = smoothstep(0.25, 1.0, u);
        const h = this.hangExit;
        const baseS = lerp(h.s, 1, e);
        r.pose = ACT_POSE.drag;
        r.dragMode = h.dragMode ? 1 : 0;
        r.pivotX = h.pivotX ?? LW * 0.5;
        r.pivotY = h.pivotY;
        const fullDropScale = h.s >= 0.98;
        r.sx = baseS * (1 - (fullDropScale ? 0.035 : 0.065) * pre);
        r.sy = baseS * (1 + (fullDropScale ? 0.045 : 0.09) * pre);
        r.ty = lerp(h.ty, 8.0, e);
        r.rad = lerp(h.rad, 0, e);
        r.legL = lerp(h.legL, 0.24, e);
        r.legR = lerp(h.legR, 0.24, e);
        r.dragArmL = lerp(h.dragArmL || 0, 0.28, e);
        r.dragArmR = lerp(h.dragArmR || 0, 0.28, e);
        r.ax = lerp(h.ax || 0, 0, e);
        r.ay = lerp(h.ay || 0, -0.10, e);
        r.az = lerp(h.az || 0, 0, e);
        r.ex = lerp(h.ex || 0, 0, e);
        r.ey = lerp(h.ey || 0, -0.10, e);
        r.overrideLook = true;
        r.pull = h.pull * (1 - smoothstep(0, 0.72, u));
      } else if (eff === 'land') {
        // R3 兼容路径：落地压缩与阻尼回弹
        const fromHang = Boolean(this.hangExit && !rm);
        const tl = fromHang ? t - HANG_DROP_S : t;
        r.phase = rm ? 1 : clamp(tl / LAND_DUR_S, 0, 1);
        if (!rm && tl >= 0 && tl < LAND_DUR_S) {
          const u = r.phase;
          const amp = fromHang ? 1.0 : 0.65;
          const phi = fromHang ? 0.65 : 0.0;
          const rawWave = Math.sin(u * Math.PI * 2.5 + phi) * Math.pow(1 - u, 1.7);
          const norm = fromHang ? 0.804 : 0.72;
          const w = clamp(rawWave / norm, -0.5, 1.0) * amp;
          const wSquash = Math.max(0, w);
          const wRebound = Math.max(0, -w);
          r.sy = 1 - 0.12 * wSquash + 0.072 * wRebound;
          r.sx = 1 + 0.10 * wSquash - 0.060 * wRebound;
          r.ty = 1.6 * wSquash - 2.5 * wRebound;
          const headWave = Math.sin(clamp(u - 0.08, 0, 1) * Math.PI * 2.4) * Math.pow(1 - u, 1.5);
          r.ay = clamp(-0.30 * amp * headWave, -0.34, 0.16);
          r.by = clamp(-0.20 * amp * headWave, -0.24, 0.12);
          r.az = 0.07 * amp * Math.sin(u * Math.PI * 2.0) * (1 - u);
          r.overrideLook = true;
        }
      } else if (eff === 'drag') {
        // 无 hang 配置的旧模型 fallback
        r.cycle = rm ? 0.25 : (t / 0.92) % 1;
        const w = r.cycle * Math.PI * 2;
        r.ax = rm ? 0.2 : 0.50 * Math.sin(w * 0.85);
        r.ay = -0.22;
        r.az = rm ? 0 : -0.18 * Math.sin(w);
        r.ex = rm ? 0.2 : 0.65 * Math.sin(w * 0.85);
        r.overrideLook = true;
        r.pivotY = 22;
        if (!rm) {
          r.rad = 0.125 * Math.sin(w);
          r.ty = -3.0 + 1.8 * Math.sin(w * 2);
        }
        if (t >= DRAG_HOLD_EXPR_S && !rm && this._resolveExpression('dragHold')) r.expr = 'dragHold';
      } else if (eff === 'wake') {
        // 独立苏醒：起手即散掉 Z 字 → 揉眼 → 伸懒腰（顶边安全 actTy >= 0）→ 甩头清醒 → 回稳
        r.phase = rm ? 0.5 : clamp(t / 1.4, 0, 1);
        r.cycle = rm ? 0.5 : (t / 0.55) % 1;
        r.vfx = rm ? 1 : clamp(t / 0.34, 0, 1);
        const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : 0;
        r.idleArmL = -8 * tuckK;
        r.idleArmR = -8 * tuckK;
        if (rm) {
          r.stage = 1.0;
          r.breathChest = 0.85;
          r.ay = 0.24;
          r.eyeMul = 1;
          if (!isR4) { r.by = 0.45; r.breathOverride = 0.85; }
        } else if (t < 0.34) {
          const u = t / 0.34;
          r.stage = 0.2;
          if (isR4) {
            r.ay = lerp(-0.14, 0.06, u);
            r.ax = 0.14 * Math.sin(t * 12);
            r.eyeMul = lerp(0.1, 0.55, u);
            r.tx = 1.0 * Math.sin(t * 12);
            r.breathChest = lerp(0.4, 0.65, u);
          } else {
            const wGroggy = Math.sin(t * 7);
            r.by = lerp(-0.24, 0.04, u);
            r.bz = 0.08 * wGroggy;
            r.bx = 0.05 * wGroggy;
            r.ay = lerp(-0.18, 0.06, u);
            r.ax = 0.18 * Math.sin(t * 8);
            r.eyeMul = lerp(0.1, 0.55, u);
            r.breathOverride = lerp(0.28, 0.55, u);
            r.breathChest = lerp(0.4, 0.65, u);
          }
        } else if (t < 0.86) {
          const u = (t - 0.34) / 0.52;
          const st = Math.sin(u * Math.PI);
          r.stage = 1.0;
          r.breathChest = 0.55 + 0.45 * st;
          if (isR4) {
            r.ay = 0.26 * st;
            r.az = 0.10 * Math.sin(u * Math.PI * 2);
            r.ty = 0;
            r.rad = 0.022 * Math.sin(u * Math.PI * 2);
            r.eyeMul = lerp(0.55, 0.90, u);
          } else {
            // 非 R4 苏醒伸懒腰：双脚钉地，上半身挺胸伸展吸气，bx/bz 同相协调杜绝揉纸片感
            const strSway = Math.sin(u * Math.PI * 2);
            r.by = 0.72 * st;
            r.bz = 0.14 * strSway;
            r.bx = 0.10 * strSway;
            r.ay = 0.34 * st;
            r.az = 0.14 * strSway;
            r.breathOverride = 0.45 + 0.55 * st;
            r.eyeMul = lerp(0.55, 0.95, u);
          }
        } else if (t < 1.24) {
          const u = (t - 0.86) / 0.38;
          r.stage = 2.0;
          if (isR4) {
            const sh = Math.sin(u * Math.PI * 3) * (1 - u * 0.35);
            r.ax = 0.48 * sh;
            r.az = 0.18 * sh;
            r.tx = 1.8 * sh;
            r.rad = 0.024 * sh;
          } else {
            // 甩头清醒：平滑窗控单周期左右甩头 + 躯干同相微随（bx/bz 同号 <=0.12，零反相揉捏，激发双耳/发丝/抽绳物理）
            const sh = Math.sin(u * Math.PI * 2) * Math.sqrt(Math.max(0, Math.sin(u * Math.PI)));
            r.ax = 0.58 * sh;
            r.az = 0.22 * sh;
            r.bx = 0.12 * sh;
            r.bz = 0.10 * sh;
            r.by = 0.12 * (1 - u);
            r.breathOverride = 0.55;
          }
          r.eyeMul = 1;
          r.breathChest = 0.55;
        } else {
          r.stage = 3.0;
          r.eyeMul = 1;
          r.breathChest = 0.5;
          if (!isR4) r.breathOverride = 0.5;
        }
        r.overrideLook = true;
      } else if (eff === 'peek') {
        const dir = miniEdge === 'right' ? -1 : 1;
        const pk = Boolean(o.peeking);
        const lead = rm ? 1 : smoothstep(0.04, 0.24, t);
        if (bespokeEdgePeek) {
          // v4.5 Fix7 专属贴边活头探头：
          // - 零 31px shader 滑动（r.tx=r.ty=r.rad=0，双手稳扣屏幕竖边）；
          // - 默认选项 A 抓边（11/12），悬停问候（带冷却）或定期温馨间隔偶发切换选项 B 挥手（19/20），亦支持 peekVariant='A'/'B' 显式指定；
          // - 保留活头鼠标视线追踪（overrideLook=false）、自动眨眼（eyeMul=1）与发丝/双耳物理！
          const reqVar = (o.peekVariant === 'B' || o.peekVariant === 'wave')
            ? 'B'
            : ((o.peekVariant === 'A' || o.peekVariant === 'cling') ? 'A' : 'auto');
          if (miniEdge !== this.peekPrevEdge) {
            this.peekPrevEdge = miniEdge;
            this.peekPrevPeeking = pk;
            this.peekWaveUntil = 0;
            this.peekWaveCooldownUntil = 0;
            this.peekWaveNextAt = now + 16000;
          }
          let useWaveB = false;
          if (reqVar === 'B') {
            useWaveB = true;
          } else if (reqVar === 'A' || rm) {
            useWaveB = false;
          } else if (!pk) {
            this.peekWaveUntil = 0;
            useWaveB = false;
          } else {
            if (!this.peekPrevPeeking && now >= this.peekWaveCooldownUntil) {
              this.peekWaveUntil = now + 2200;
              this.peekWaveCooldownUntil = now + 15000;
              this.peekWaveNextAt = now + 18000;
            } else if (now >= this.peekWaveNextAt && now >= this.peekWaveUntil) {
              this.peekWaveUntil = now + 2200;
              this.peekWaveNextAt = now + 18000;
            }
            useWaveB = now < this.peekWaveUntil;
          }
          this.peekPrevPeeking = pk;
          this.peekVariantActive = useWaveB ? 'B' : 'A';
          if (isFix7) {
            r.pose = useWaveB
              ? (miniEdge === 'right' ? ACT_POSE.peekRB : ACT_POSE.peekB)
              : (miniEdge === 'right' ? ACT_POSE.peekR : ACT_POSE.peek);
          }
          const bob = rm ? 0 : Math.sin(t * Math.PI * 2 / 1.8);
          r.bx = 0; r.by = 0; r.bz = 0;
          r.tx = 0; r.ty = 0; r.rad = 0; r.sx = 1; r.sy = 1;
          r.eyeMul = 1;
          if (useWaveB) {
            const waveW = rm ? 0 : Math.sin(t * Math.PI * 2 / 0.62);
            r.cycle = rm ? 0.25 : (t / 0.62) % 1;
            r.ax = dir * 0.14 * lead;
            r.ay = (0.06 + (rm ? 0 : 0.04 * Math.abs(waveW))) * lead;
            r.az = dir * (0.10 + (rm ? 0 : 0.08 * waveW)) * lead;
            r.ex = dir * 0.12 * lead;
            r.ey = 0.04 * lead;
            r.expr = this._resolveExpression('peek') ? 'peek'
              : (this._resolveExpression('wave') ? 'wave'
                : (this._resolveExpression('Smile') ? 'Smile' : 'peek'));
          } else {
            r.cycle = rm ? 0.25 : (t / 1.8) % 1;
            r.ax = dir * 0.14 * lead;
            r.ay = (pk ? 0.04 + (rm ? 0 : 0.04 * bob) : (rm ? 0 : 0.03 * Math.sin(t * Math.PI * 2 / 2.2))) * lead;
            r.az = dir * (pk ? 0.05 + (rm ? 0 : 0.03 * bob) : 0.04) * lead;
            r.ex = dir * 0.12 * lead;
            r.ey = 0.02 * lead;
            r.clearExpr = true;
          }
        } else {
          r.cycle = rm ? 0.25 : (t / 1.55) % 1;
          const tuckK = hasR4Act ? (this.r4ActBlend < 0.50 ? smoothstep(0, 0.48, this.r4ActProg) : 1) : 0;
          r.idleArmL = -10 * tuckK;
          r.idleArmR = -10 * tuckK;
          if (pk) {
            const pkLead = isR5ArmFix && !rm ? smoothstep(0.06, 0.36, t) : 1;
            const greet = rm ? 0 : (isR5ArmFix
              ? (t < 0.08 ? 0 : Math.sin(clamp((t - 0.08) / 0.48, 0, 1) * Math.PI))
              : Math.sin(clamp(t / 0.48, 0, 1) * Math.PI));
            const bob = rm ? 0 : Math.sin(t * Math.PI * 2 / 1.55);
            const easeOut = rm ? 1 : smoothstep(isR5Artic ? 0.06 : 0.04, isR5Artic ? 0.44 : 0.26, t);
            r.stage = rm ? 2.0 : (t < (isR5Artic ? 0.36 : 0.28) ? lerp(this.r4ActStage, 2.75, smoothstep(0, isR5Artic ? 0.36 : 0.28, t)) : (2.78 + 0.18 * bob));
            r.ax = dir * lerp(0.48, 0.54 + 0.08 * bob, pkLead);
            r.ay = lerp(0.06, 0.12 - 0.12 * greet + 0.05 * bob, pkLead);
            r.az = dir * lerp(0.12, 0.16 + 0.08 * greet + 0.05 * bob, pkLead);
            r.ex = dir * lerp(0.46, 0.50 + 0.12 * bob, pkLead);
            r.ey = 0.06 * pkLead;
            r.bx = dir * lerp(0.14, 0.18, pkLead);
            r.bz = dir * (0.08 + 0.04 * bob) * pkLead;
            r.breathChest = rm ? 0.55 : (0.52 + 0.20 * bob * pkLead);
            if (!rm) {
              r.tx = isR5ArmFix ? (dir * (1.2 + 2.4 * easeOut + 0.9 * bob * pkLead)) : (dir * (3.6 * easeOut + 1.0 * bob));
              r.ty = isR4 ? 0 : -1.4 * greet;
              r.rad = isR5ArmFix ? (dir * (0.015 + 0.012 * easeOut + 0.010 * bob * pkLead)) : (dir * (0.026 * easeOut + 0.012 * bob));
            }
            r.expr = this._resolveExpression('peek') ? 'peek'
              : (this._resolveExpression('wave') ? 'wave'
                : (this._resolveExpression('Smile') ? 'Smile' : 'peek'));
          } else {
            // 贴边半藏态（tuck）：保留好奇张望与 WarpPeekLeanL/R 循环（stage 留在 [0..0.44] 避免反复跨 0.50 切层）
            const w = r.cycle * Math.PI * 2;
            const curious = rm ? 0 : (0.5 - 0.5 * Math.cos(w));
            r.stage = rm ? 0 : (isR4 ? 0.36 * curious * lead : 0);
            r.breathChest = rm ? 0.5 : (0.45 + 0.25 * curious);
            r.ax = dir * (0.48 + (rm ? 0 : 0.14 * Math.sin(w))) * lead;
            r.ay = (rm ? 0 : 0.06 + 0.08 * Math.sin(t * Math.PI * 2 / 1.9)) * lead;
            r.ex = dir * (0.46 + (rm ? 0 : 0.18 * Math.sin(t * Math.PI * 2 / 1.1))) * lead;
            r.az = dir * (0.12 + (rm ? 0 : 0.06 * Math.sin(w))) * lead;
            r.bx = dir * (0.14 + (rm ? 0 : 0.06 * Math.sin(w))) * lead;
            if (!rm && isR4) {
              r.tx = dir * (0.6 + 1.5 * Math.sin(w)) * lead;
              r.rad = dir * (0.012 + 0.018 * Math.sin(w)) * lead;
            }
          }
        }
      } else if (eff === 'idle' && isR4 && !rm && this.r4SleepStage < 0.01 && !o.workStillExiting) {
        // R4/R5 站姿待机：R5 前 0.55s 极静（彻底消除 384..480ms 虚抬其它状态 @+0ms pop_strict），之后渐入柔和重心晃动 + 6 种不重复微动作
        if (!this.idleWarmSince) this.idleWarmSince = now;
        const idleEl = Math.max(0, (now - this.idleWarmSince) / 1000);
        const warm = isR5Artic ? smoothstep(0.55, 1.25, idleEl) : smoothstep(0.35, 1.05, idleEl);
        const el = this.elapsed;
        const br = Math.sin((el * Math.PI * 2) / 3.0);
        const sway = Math.sin((el * Math.PI * 2) / 2.8);
        r.breathChest = 0.5 + 0.34 * br * lerp(isR5Artic ? 0.06 : 0.35, 1, warm);
        r.idleArmL = (isR5ArmFix ? (2.4 + 8.6 * br) : (1.5 + 4.5 * br)) * warm;
        r.idleArmR = (isR5ArmFix ? (2.4 + 8.6 * Math.sin((el * Math.PI * 2) / 3.0 + 0.45)) : (1.5 + 4.5 * Math.sin((el * Math.PI * 2) / 3.0 + 0.35))) * warm;
        r.tx = (isR5ArmFix ? 1.15 : 0.75) * sway * warm;
        r.ty = (isR5ArmFix ? 0.50 : 0.35) * Math.sin((el * Math.PI * 4) / 3.0) * warm;
        r.rad = (isR5ArmFix ? 0.013 : 0.008) * sway * warm;
        r.ax = (isR5ArmFix ? 0.11 : 0.06) * Math.sin((el * Math.PI * 2) / 3.6) * warm;
        r.ay = (isR5ArmFix ? 0.06 : 0.04) * br * warm;
        r.az = (isR5ArmFix ? 0.08 : 0.05) * sway * warm;
        r.bx = (isR5ArmFix ? 0.08 : 0.05) * sway * warm;
        r.bz = (isR5ArmFix ? 0.05 : 0.03) * sway * warm;
        this._stepIdleMicro(now, dt, r, true, rm);
      }
      if (eff !== 'idle' || !isR4 || rm || this.r4SleepStage >= 0.01 || o.workStillExiting) {
        this._stepIdleMicro(now, dt, r, false, rm);
      }

      // R4/R5 更新 ParamActStage（退场期间锁定旧 stage，杜绝 VFX 退场跳切）
      if (hasR4Act) {
        if (isR5Artic && exitingStanding) {
          r.stage = this.r4ActStage;
          r.vfx = this.r4VfxPhase;
        } else {
          const seams = this._stageSeamsFor(r.pose);
          if (rm) this.r4ActStage = clearSeam(r.stage, seams);
          else this.r4ActStage = clearSeam(damp(this.r4ActStage, r.stage, dt, eff === 'peek' ? 0.065 : 0.024), seams);
          r.stage = this.r4ActStage;
          this.r4VfxPhase = r.vfx;
        }
      }

      this.actPose = r.pose;
      this.actCycle = r.cycle;
      this.actPhase = r.phase;
      // Group D 对称四边安全硬钳制：非拖拽站姿动作 actTy ∈ [-2.5, +2.0]（startle ∈ [-1.5, +0.5]），零果冻缩放 (sx=sy=1)
      if (isR4 && !isDrag && !dragStillLanding) {
        const minTy = eff === 'startle' ? -1.5 : -2.5;
        const maxTy = eff === 'startle' ? 0.5 : 2.0;
        r.ty = clamp(r.ty, minTy, maxTy);
        r.tx = clamp(r.tx, -12, 12);
        r.sx = 1;
        r.sy = 1;
      }
      const baseTau = eff === 'idle' ? 0.08 : (eff === 'peek' ? 0.065 : 0.035);
      const tau = isR5ArmFix && !isDrag && !isLand && !dragStillLanding && t < 0.096
        ? lerp(0.22, baseTau, smoothstep(0, 0.096, t))
        : baseTau;
      if (rm) {
        this.actTx = r.tx;
        this.actTy = r.ty;
        this.actRad = r.rad;
        this.actSx = r.sx;
        this.actSy = r.sy;
      } else if (isR5Artic || isR5Drag) {
        const dragDirect = isDrag || isLand || dragStillLanding;
        r.dragSeamFreeze = Boolean(dragDirect && this.r5DragHoldFrame);
        if (r.dragSeamFreeze) {
          this.actSx = r.sx;
          this.actSy = r.sy;
        } else {
          const tgtTx = dragDirect ? r.tx : damp(this.actTx, r.tx, dt, tau);
          const tgtTy = dragDirect ? r.ty : damp(this.actTy, r.ty, dt, tau);
          const tgtRad = dragDirect ? r.rad : damp(this.actRad, r.rad, dt, tau);
          this.actTx = slewTo(this.actTx, tgtTx, R5_SLEW_ST_PER_S, dt, dragDirect ? 0 : 1.2);
          this.actTy = slewTo(this.actTy, tgtTy, R5_SLEW_ST_PER_S, dt, dragDirect ? 0 : 1.2);
          this.actRad = slewTo(this.actRad, tgtRad, R5_SLEW_RAD_PER_S, dt, dragDirect ? 0 : 0.03);
          this.actSx = r.sx;
          this.actSy = r.sy;
        }
        this.r5DragHoldFrame = false;
      } else if ((!isR4 && (eff === 'startle' || eff === 'celebrate' || eff === 'poke')) || eff === 'drag' || eff === 'land' || dragStillLanding) {
        this.actTx = r.tx;
        this.actTy = r.ty;
        this.actRad = r.rad;
        this.actSx = r.sx;
        this.actSy = r.sy;
      } else {
        this.actTx = damp(this.actTx, r.tx, dt, tau);
        this.actTy = damp(this.actTy, r.ty, dt, tau);
        this.actRad = damp(this.actRad, r.rad, dt, tau);
        this.actSx = damp(this.actSx, r.sx, dt, tau);
        this.actSy = damp(this.actSy, r.sy, dt, tau);
      }
      this.actPivotX = r.pivotX;
      this.actPivotY = r.pivotY;
      if (isDrag && this._hangs()) this.hangExit = {
        pivotX: r.pivotX, pivotY: r.pivotY, s: (r.sx + r.sy) * 0.5, ty: r.ty, rad: r.rad,
        legL: r.legL, legR: r.legR, dragArmL: r.dragArmL, dragArmR: r.dragArmR,
        ax: r.ax, ay: r.ay, az: r.az, ex: r.ex, ey: r.ey,
        dragMode: r.dragMode, pull: r.pull,
      };
      else if (eff !== 'land' && !dragStillLanding) this.hangExit = null;
      if (!isDrag) this.hang = null;
      return r;
    }

    /**
     * v4.5 R4 站姿待机 5 微动作调度器（ParamIdleMicro 1..5 + ParamIdleMicroBlend）：
     * 1 = 挠耳/摸头, 2 = 拨拉卫衣抽绳, 3 = 端详手套, 4 = 叉腰换重心, 5 = 小幅伸展。
     * 永不连续重复同一种微动作；首次约 1.3..1.5s 触发（在 3.2s 前自然收完，避开 4416..4480ms 边界），之后每 4..9s 触发一次。
     */
    _stepIdleMicro(now, dt, r, eligible, rm) {
      const isR5ArmFix = this._isR5ArmFixRig();
      const isR5Artic = this._isR5ArticRig();
      if (isR5ArmFix || (!this.slots.idleMicro && !isR5Artic)) {
        this.idleMicroId = 0;
        this.idleMicroBlend = 0;
        return;
      }
      if (rm || !eligible) {
        this.idleSince = 0;
        this.idleMicroNextAt = 0;
        if (rm || this.r4DragStage > 0.05 || this.r4SleepStage > 0.05 || this.onDesk) {
          this.idleMicroId = 0;
          this.idleMicroBlend = 0;
        } else if (this.idleMicroBlend > 0.001) {
          this.idleMicroBlend = Math.max(0, this.idleMicroBlend - dt / 0.18);
          if (this.idleMicroBlend <= 0.001) {
            this.idleMicroBlend = 0;
            this.idleMicroId = 0;
          } else if (!isR5Artic) {
            this.idleMicroBlend = clearSeam(this.idleMicroBlend, SEAMS_BLEND);
          }
        } else {
          this.idleMicroId = 0;
        }
        return;
      }
      if (!this.idleSince) {
        this.idleSince = now;
        this.idleMicroNextAt = now + 1300 + Math.random() * 200;
      }
      if (!this.idleMicroId && now >= this.idleMicroNextAt) {
        const allIds = isR5Artic ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5];
        const pool = allIds.filter((id) => id !== this.idleMicroLastId);
        const pick = pool[Math.floor(Math.random() * pool.length)] || 1;
        this.idleMicroId = pick;
        this.idleMicroLastId = pick;
        this.idleMicroStart = now;
        this.idleMicroDur = (isR5Artic ? 2100 : 1700) + Math.random() * 250;
        this.idleMicroCount++;
      }
      if (!this.idleMicroId) {
        this.idleMicroBlend = 0;
        return;
      }
      const mt = Math.max(0, (now - this.idleMicroStart) / 1000);
      const durS = Math.max(0.4, this.idleMicroDur / 1000);
      const u = clamp(mt / durS, 0, 1);
      const fadeU = clamp(0.24 / durS, 0.06, 0.35);
      const bIn = smoothstep(0, fadeU, u);
      const bOut = 1 - smoothstep(1 - fadeU, 1, u);
      const rawB = clamp(Math.min(bIn, bOut), 0, 1);
      const b = isR5Artic ? rawB : (rawB <= 0.001 ? 0 : (rawB >= 0.999 ? 1 : clearSeam(rawB, SEAMS_BLEND)));
      this.idleMicroBlend = b;
      // 进出微动作前先收拢站姿双臂，过 0.50 后零硬切切入 entry/hold
      if (b < 0.50) {
        const tk = smoothstep(0, 0.48, rawB);
        r.idleArmL = lerp(r.idleArmL, -34, tk);
        r.idleArmR = lerp(r.idleArmR, -34, tk);
      } else {
        r.idleArmL = -34;
        r.idleArmR = -34;
      }
      const id = this.idleMicroId;
      if (id === 1) {
        r.cycle = (mt / 0.44) % 1;
        const w = Math.sin(r.cycle * Math.PI * 2);
        r.az += (0.18 + 0.08 * w) * b;
        r.ax += -0.14 * b;
        r.ey += 0.24 * b;
        r.tx += 1.2 * w * b;
        r.rad += 0.016 * w * b;
      } else if (id === 2) {
        r.cycle = (mt / 0.48) % 1;
        const w = Math.sin(r.cycle * Math.PI * 2);
        r.ay += -0.22 * b;
        r.ey += -0.34 * b;
        r.az += (-0.12 + 0.06 * w) * b;
        r.tx += 1.0 * w * b;
      } else if (id === 3) {
        r.cycle = (mt / 0.64) % 1;
        const w = Math.sin(r.cycle * Math.PI * 2);
        r.ax += (-0.28 + 0.08 * w) * b;
        r.ay += -0.18 * b;
        r.ex += -0.40 * b;
        r.ey += -0.28 * b;
        r.bx += -0.14 * b;
        r.rad += -0.018 * b;
      } else if (id === 4) {
        r.cycle = (mt / 0.90) % 1;
        const w = Math.sin(r.cycle * Math.PI * 2);
        r.tx += 2.0 * w * b;
        r.rad += 0.022 * w * b;
        r.bx += 0.16 * w * b;
        r.ay += 0.12 * b;
      } else if (id === 5) {
        r.cycle = (mt / 1.05) % 1;
        const arch = Math.sin(u * Math.PI);
        r.breathChest = lerp(r.breathChest, 0.96, arch * b);
        r.ay += 0.20 * arch * b;
        r.ty += -0.8 * arch * b;
        r.rad += 0.018 * Math.sin(u * Math.PI * 2) * b;
      } else if (id === 6) {
        // R5 微动作 6：好奇歪头 + 轻点脚尖
        r.cycle = (mt / 0.72) % 1;
        const tap = Math.sin(r.cycle * Math.PI * 2);
        r.az += 0.24 * b;
        r.ex += 0.36 * b;
        r.ey += 0.16 * b;
        r.ay += 0.06 * tap * b;
      }
      if (u >= 1) {
        this.idleMicroId = 0;
        this.idleMicroBlend = 0;
        this.idleMicroNextAt = now + 4000 + Math.random() * 5000;
      }
    }

    /** 拎起悬空捏住处的 X 坐标（288×224 舞台坐标，未配置时默认居中 144）。 */
    _hangGripX() {
      const gx = this.config?.hang?.gripX;
      return Number.isFinite(Number(gx)) ? clamp(Number(gx), 72, 216) : LW * 0.5;
    }

    /**
     * v4.5 R4 连续拎起与悬空物理（ParamDragStage 0 → 1 → 2 → 3）：
     * - 6 停点连续过渡彻底消除 1 帧硬切与全局果冻挤压（|sx-1|,|sy-1| <= 0.001）；
     * - 单驱动头位（ParamDragMode = 0，完全由 ParamDragStage 驱动 WarpDragHeadShift）；
     * - 精确旋转支点 (gripX, gripY) 零漂移锁死鼠标；
     * - ParamDragHeadDroop + 非对称反向阻尼保证左拖与快甩时耳尖严格低于揪起布尖。
     */
    _stepHangR4(r, t, dt, dragAt, rm) {
      const cfg = this.config.hang;
      const topY = this._hangTop();
      const gripX = this._hangGripX();
      this.r4DragLandActive = false;
      this.r4DragLandFrom = null;
      r.pose = ACT_POSE.drag;
      r.dragMode = 0; // R4 硬规则：WarpDragHeadShift 唯一由 ParamDragStage 驱动，严禁双偏移
      r.pivotX = gripX;
      r.pivotY = cfg.gripY;
      r.overrideLook = true;
      r.legL = r.legR = -0.12;
      r.dragArmL = r.dragArmR = 0;
      if (rm) {
        this.r4DragStage = 3;
        this.r4DragHeadDroop = 0;
        r.dragStage = 3;
        r.dragHeadDroop = 0;
        r.pull = 1;
        r.ty = topY - cfg.gripY;
        r.tx = 0;
        r.rad = 0;
        r.sx = cfg.scale;
        r.sy = cfg.scale;
        r.ay = -0.18;
        return;
      }

      if (this.r4DragStage > 3.2) {
        this.r4DragStage = clamp(5.0 - this.r4DragStage, 0.5, 2.0);
      }
      this.r4DragStage = Math.min(3, this.r4DragStage + dt * (3 / 0.32));
      const k = smoothstep(0, 3, this.r4DragStage);
      const pullK = smoothstep(0.2, 2.85, this.r4DragStage);
      const swingGain = smoothstep(1.1, 2.85, this.r4DragStage);
      const s = lerp(1, cfg.scale, k);
      const calm = smoothstep(0.45, 0.80, t);

      // 0..0.48 站姿阶段预收双臂(-28°)并轻蹲，平滑收敛面积以零硬切跨过 0.50 切入 drag_trans_1
      if (this.r4DragStage < 0.50) {
        const preU = smoothstep(0, 0.48, this.r4DragStage);
        r.idleArmL = -28 * preU;
        r.idleArmR = -28 * preU;
        r.crouch = 0.52 * preU;
      } else {
        r.idleArmL = -28;
        r.idleArmR = -28;
      }

      r.sx = s;
      r.sy = s;
      r.ty = (topY - cfg.gripY) * k;
      r.pull = pullK;
      r.dragStage = this.r4DragStage;

      // 正向软限幅降至 0.35 rad，保证剧烈甩动 drag_shake 左侧余量 minLeft >= 5.0 st
      const L = 112 * s, OMEGA = 6.2, G = OMEGA * OMEGA * L, DRAG = 1.65, MAX = 0.72, FEEL = 0.58;
      const SHOW_POS = 0.35, SHOW_NEG = 0.33;
      const p = dragAt && Number.isFinite(dragAt.x) && Number.isFinite(dragAt.y) ? { x: dragAt.x * FEEL, y: dragAt.y * FEEL } : { x: 0, y: 0 };
      let h = this.hang;
      if (!h) {
        h = this.hang = { px: p.x, py: p.y, bx: p.x, by: p.y + L, vx: 0, vy: 0, rel: 0, next: 0.55 + Math.random() * 0.45, burst: null };
      }
      if (Math.hypot(p.x - h.px, p.y - h.py) > 160) { h.bx += p.x - h.px; h.by += p.y - h.py; h.px = p.x; h.py = p.y; }
      const pvx = dt > 0 ? (p.x - h.px) / dt : 0, pvy = dt > 0 ? (p.y - h.py) / dt : 0;
      const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
      const hs = dt / steps;
      for (let i = 1; i <= steps; i++) {
        const qx = h.px + (p.x - h.px) * (i / steps), qy = h.py + (p.y - h.py) * (i / steps);
        const ox = h.bx, oy = h.by;
        h.vx += -DRAG * h.vx * hs;
        h.vy += (G - DRAG * h.vy) * hs;
        h.bx += h.vx * hs;
        h.by += h.vy * hs;
        let dx = h.bx - qx, dy = h.by - qy;
        let th = Math.atan2(dx, dy);
        if (th > MAX || th < -MAX) th = clamp(th, -MAX, MAX);
        h.bx = qx + L * Math.sin(th);
        h.by = qy + L * Math.cos(th);
        h.vx = (h.bx - ox) / hs;
        h.vy = (h.by - oy) / hs;
      }
      h.px = p.x; h.py = p.y;
      const th = Math.atan2(h.bx - h.px, h.by - h.py);
      const om = ((h.vx - pvx) * Math.cos(th) - (h.vy - pvy) * Math.sin(th)) / L;

      let kickL = 0, kickR = 0, wig = 0;
      if (!h.burst && t >= h.next) h.burst = { at: t, n: 2 + (Math.random() < 0.45 ? 1 : 0), first: Math.random() < 0.5 ? 'L' : 'R' };
      if (h.burst) {
        const KICK = 0.25;
        const u = (t - h.burst.at) / KICK;
        const idx = Math.floor(u);
        if (idx >= h.burst.n) {
          h.burst = null;
          h.next = t + 1.5 + Math.random() * 1.6;
        } else {
          const f = u - idx;
          const leg = (idx % 2 === 0) === (h.burst.first === 'L') ? 'L' : 'R';
          const v = Math.sin(Math.PI * f);
          if (leg === 'L') kickL = v; else kickR = v;
          wig = (leg === 'L' ? 1 : -1) * v;
          if (f < 0.5 && !h.burst[`p${idx}`]) { h.burst[`p${idx}`] = true; h.vx += (leg === 'L' ? -1 : 1) * 24; }
        }
      }

      const showLim = th > 0 ? SHOW_NEG : SHOW_POS;
      const thShow = showLim * Math.tanh(th / showLim);
      const relTarget = clamp((-thShow * 0.85 - om * 0.055) * (180 / Math.PI) / 15, -0.95, 0.95);
      h.rel = damp(h.rel, relTarget, dt, 0.08);
      r.legL = clamp((-0.12 - h.rel + 0.42 * kickL - 0.14 * kickR) * swingGain, -1, 1);
      r.legR = clamp((-0.12 + h.rel + 0.42 * kickR - 0.14 * kickL) * swingGain, -1, 1);
      r.kickL = kickL * swingGain;
      r.kickR = kickR * swingGain;
      r.dragArmL = clamp((h.rel * 0.85 + 0.48 * kickL - 0.16 * kickR) * swingGain, -1, 1);
      r.dragArmR = clamp((h.rel * 0.85 + 0.48 * kickR - 0.16 * kickL) * swingGain, -1, 1);
      r.rad = clamp((-thShow - 0.03 * wig) * swingGain, -0.34, 0.36);
      r.cycle = (t / 0.88) % 1;

      // 重力垂头保护：左拖/反向快甩（rad < 0）时快速拉起 ParamDragHeadDroop（快攻慢放），确保耳尖严格低于揪起处
      const droopTarget = clamp(0.10 * calm + clamp(-r.rad / 0.30, 0, 1) * 0.90, 0, 1) * swingGain;
      this.r4DragHeadDroop = damp(this.r4DragHeadDroop, droopTarget, dt, droopTarget > this.r4DragHeadDroop ? 0.022 : 0.08);
      r.dragHeadDroop = this.r4DragHeadDroop;

      const startleJit = t < DRAG_HOLD_EXPR_S ? 0.18 * Math.sin(t * 20) * (1 - calm) : 0;
      const compZ = r.rad < 0 ? clamp(-r.rad * 1.95, 0, 0.85) : clamp(-r.rad * 0.85, -0.34, 0);
      const swingDroop = r.rad < 0 ? r.rad * 0.85 : -r.rad * 0.24;
      r.az = clamp(compZ + 0.08 * wig, -0.42, 0.88) * swingGain;
      r.ay = clamp(lerp(0.04, -0.22, calm) + swingDroop, -0.52, 0.14) * swingGain;
      r.ax = (h.burst ? 0.24 * wig : (startleJit + 0.22 * calm * Math.sin(t * 0.8))) * swingGain;
      r.ex = (h.burst ? 0 : lerp(startleJit * 1.2, -0.22 + 0.38 * Math.sin(t * 0.8 + 0.4), calm)) * swingGain;
      r.ey = lerp(0.06, -0.18, calm) * swingGain;
    }

    /**
     * v4.5 R4 连续落地与站起（ParamDragStage 3 → 4 land_trans_crouch → 5 stand → 0 无感归零）：
     * 全程零果冻缩放（sx=sy=1），不回卷经过 3（prone_hang），0 硬切。
     */
    _stepLandR4(r, now, dt, rm) {
      r.dragMode = 0;
      r.sx = 1;
      r.sy = 1;
      r.overrideLook = true;
      if (rm || this.r4DragStage <= 0.001) {
        this.r4DragStage = 0;
        this.r4DragLandActive = false;
        this.r4DragLandFrom = null;
        this.r4DragHeadDroop = 0;
        r.pose = 0;
        r.dragStage = 0;
        r.dragHeadDroop = 0;
        return;
      }
      if (!this.r4DragLandActive) {
        if (this.r4DragStage < 1.8) {
          this.r4DragStage = Math.max(0, this.r4DragStage - dt * (3 / 0.20));
          this.r4DragHeadDroop = damp(this.r4DragHeadDroop, 0, dt, 0.04);
          r.pose = this.r4DragStage > 0.001 ? ACT_POSE.drag : 0;
          r.dragStage = this.r4DragStage;
          r.dragHeadDroop = this.r4DragHeadDroop;
          r.pull = smoothstep(0.2, 2.85, this.r4DragStage);
          r.pivotX = this._hangGripX();
          r.pivotY = this.config?.hang?.gripY ?? 44;
          r.rad = damp(this.actRad, 0, dt, 0.04);
          r.ty = damp(this.actTy, 0, dt, 0.04);
          return;
        }
        this.r4DragLandActive = true;
        this.r4DragLandStart = now;
        this.r4DragLandFrom = {
          stage: this.r4DragStage,
          ty: this.actTy,
          rad: this.actRad,
          pull: this.hangExit?.pull ?? 1,
          legL: this.hangExit?.legL ?? -0.12,
          legR: this.hangExit?.legR ?? -0.12,
          dragArmL: this.hangExit?.dragArmL ?? 0,
          dragArmR: this.hangExit?.dragArmR ?? 0,
          pivotX: this._hangGripX(),
          pivotY: this.config?.hang?.gripY ?? 44,
        };
      }
      const lf = this.r4DragLandFrom;
      const tl = Math.max(0, (now - this.r4DragLandStart) / 1000);
      r.pivotX = lf.pivotX;
      r.pivotY = lf.pivotY;
      if (tl < 0.115) {
        const u = smoothstep(0, 0.115, tl);
        this.r4DragStage = lerp(lf.stage, 4.0, u);
        r.pull = lf.pull * (1 - smoothstep(0, 0.085, tl));
        r.rad = lerp(lf.rad, 0, u);
        r.ty = lerp(lf.ty, 0, u);
        r.legL = lerp(lf.legL, 0.18, u);
        r.legR = lerp(lf.legR, 0.18, u);
        r.dragArmL = lerp(lf.dragArmL, 0.20, u);
        r.dragArmR = lerp(lf.dragArmR, 0.20, u);
        r.ay = lerp(-0.14, -0.26, u);
        this.r4DragHeadDroop = damp(this.r4DragHeadDroop, 0, dt, 0.035);
      } else if (tl < 0.185) {
        const u = (tl - 0.115) / 0.070;
        this.r4DragStage = lerp(4.0, 4.15, u);
        r.pull = 0;
        r.rad = 0;
        r.ty = 0.8 * Math.sin(u * Math.PI);
        r.ay = -0.26 + 0.06 * u;
        r.by = -0.14 * (1 - u);
        this.r4DragHeadDroop = damp(this.r4DragHeadDroop, 0, dt, 0.025);
      } else if (tl < 0.400) {
        const u = smoothstep(0.185, 0.400, tl);
        this.r4DragStage = lerp(4.15, 5.0, u);
        r.pull = 0;
        r.rad = 0;
        r.ty = 0;
        r.ay = lerp(-0.20, 0, u);
        r.az = 0.04 * Math.sin(u * Math.PI);
        if (this.r4DragStage > 4.50) {
          const unfold = 1 - smoothstep(4.52, 5.0, this.r4DragStage);
          r.idleArmL = 0;
          r.idleArmR = 0;
          r.crouch = 0.03 * unfold;
        } else {
          r.idleArmL = 0;
          r.idleArmR = 0;
          r.crouch = 0.03;
        }
        this.r4DragHeadDroop = 0;
      } else {
        // 抵达 5.0（与 0.0 像素完全一致）：无感归零
        this.r4DragStage = 0;
        this.r4DragLandActive = false;
        this.r4DragLandFrom = null;
        this.r4DragHeadDroop = 0;
        this.hangExit = null;
        r.pose = 0;
        r.dragStage = 0;
        r.dragHeadDroop = 0;
        r.pull = 0;
        r.rad = 0;
        r.ty = 0;
        return;
      }
      r.pose = this.r4DragStage > 0.001 && this.r4DragStage < 4.999 ? ACT_POSE.drag : 0;
      r.dragStage = this.r4DragStage;
      r.dragHeadDroop = this.r4DragHeadDroop;
    }

    /**
     * v4.5 R5 Stage 2 Tier 3 Drag 拎起 4×4 贝塞尔轮廓形态桥（ParamDragStage 0 -> 1 -> 2 -> 3，ParamDragBridgeRot = 0）：
     * - 0.464s（29 帧，在 960ms 前稳态落定 3.00）走过 0..3，每道 .50 缝严格单帧微步 x.485->x.515（Δ=0.030）并冻结 ty/rad/pull；
     * - 单摆角速度由上层严格限幅 <= 2.05°/16ms，消除 drag_shake 全部 >8% 跳帧与 pinch 漂移，守住耳尖 < 揪起布尖与 |sx-1|=0。
     */
    _stepHangR5(r, t, dt, dragAt, rm) {
      const cfg = this.config.hang;
      const topY = this._hangTop();
      const gripX = this._hangGripX();
      const LIFT_DUR = 0.464;
      this.r4DragLandActive = false;
      this.r4DragLandFrom = null;
      this.r5DragLandT = 0;
      this.r5DragHoldFrame = false;
      r.pose = ACT_POSE.drag;
      r.dragMode = 0;
      r.pivotX = gripX;
      r.pivotY = cfg.gripY;
      r.overrideLook = true;
      r.legL = r.legR = -0.12;
      r.dragArmL = r.dragArmR = 0;
      this.r5DragBridgeRot = 0;
      if (rm) {
        this.r5DragLiftT = LIFT_DUR;
        this.r4DragStage = 3;
        this.r4DragHeadDroop = 0;
        r.dragStage = 3;
        r.dragHeadDroop = 0;
        r.pull = 1;
        r.ty = topY - cfg.gripY;
        r.tx = 0;
        r.rad = 0;
        r.sx = cfg.scale;
        r.sy = cfg.scale;
        r.ay = -0.16;
        return;
      }

      // 若在落地途中再次抓起，映射回对应抬起进度
      if (this.r4DragStage > 3.2) {
        const backU = clamp((5.5 - this.r4DragStage) / 2.5, 0.25, 0.85);
        this.r5DragLiftT = backU * LIFT_DUR;
      }
      this.r5DragLiftT = Math.min(LIFT_DUR, this.r5DragLiftT + dt);
      const lt = this.r5DragLiftT;
      let seamCross = false;
      if (lt >= LIFT_DUR - 1e-4) {
        this.r4DragStage = 3.00;
      } else {
        const ev = evalPacedStage(lt, R5_DRAG_LIFT_SEGS, SEAMS_DRAG_R5);
        this.r4DragStage = ev.stage;
        seamCross = ev.seamCross;
      }

      const k = smoothstep(0, LIFT_DUR, lt);
      const pullK = smoothstep(0.032, LIFT_DUR, lt);
      const swingGain = smoothstep(0.24, 0.448, lt);
      const s = lerp(1, cfg.scale, k);
      const calm = smoothstep(0.45, 0.80, t);

      r.sx = s;
      r.sy = s;
      r.ty = (topY - cfg.gripY) * k;
      r.pull = pullK;
      r.dragStage = this.r4DragStage;

      const L = 112 * s, OMEGA = 6.2, G = OMEGA * OMEGA * L, DRAG = 1.65, MAX = 0.72, FEEL = 0.58;
      const SHOW_POS = 0.35, SHOW_NEG = 0.33;
      const p = dragAt && Number.isFinite(dragAt.x) && Number.isFinite(dragAt.y) ? { x: dragAt.x * FEEL, y: dragAt.y * FEEL } : { x: 0, y: 0 };
      let h = this.hang;
      if (!h) {
        h = this.hang = { px: p.x, py: p.y, bx: p.x, by: p.y + L, vx: 0, vy: 0, rel: 0, next: 0.55 + Math.random() * 0.45, burst: null };
      }
      if (Math.hypot(p.x - h.px, p.y - h.py) > 160) { h.bx += p.x - h.px; h.by += p.y - h.py; h.px = p.x; h.py = p.y; }
      const pvx = dt > 0 ? (p.x - h.px) / dt : 0, pvy = dt > 0 ? (p.y - h.py) / dt : 0;
      const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
      const hs = dt / steps;
      for (let i = 1; i <= steps; i++) {
        const qx = h.px + (p.x - h.px) * (i / steps), qy = h.py + (p.y - h.py) * (i / steps);
        const ox = h.bx, oy = h.by;
        h.vx += -DRAG * h.vx * hs;
        h.vy += (G - DRAG * h.vy) * hs;
        h.bx += h.vx * hs;
        h.by += h.vy * hs;
        let dx = h.bx - qx, dy = h.by - qy;
        let th = Math.atan2(dx, dy);
        if (th > MAX || th < -MAX) th = clamp(th, -MAX, MAX);
        h.bx = qx + L * Math.sin(th);
        h.by = qy + L * Math.cos(th);
        h.vx = (h.bx - ox) / hs;
        h.vy = (h.by - oy) / hs;
      }
      h.px = p.x; h.py = p.y;
      const th = Math.atan2(h.bx - h.px, h.by - h.py);
      const om = ((h.vx - pvx) * Math.cos(th) - (h.vy - pvy) * Math.sin(th)) / L;

      let kickL = 0, kickR = 0, wig = 0;
      if (!h.burst && t >= h.next) h.burst = { at: t, n: 2 + (Math.random() < 0.45 ? 1 : 0), first: Math.random() < 0.5 ? 'L' : 'R' };
      if (h.burst) {
        const KICK = 0.25;
        const u = (t - h.burst.at) / KICK;
        const idx = Math.floor(u);
        if (idx >= h.burst.n) {
          h.burst = null;
          h.next = t + 1.5 + Math.random() * 1.6;
        } else {
          const f = u - idx;
          const leg = (idx % 2 === 0) === (h.burst.first === 'L') ? 'L' : 'R';
          const v = Math.sin(Math.PI * f);
          if (leg === 'L') kickL = v; else kickR = v;
          wig = (leg === 'L' ? 1 : -1) * v;
          if (f < 0.5 && !h.burst[`p${idx}`]) { h.burst[`p${idx}`] = true; h.vx += (leg === 'L' ? -1 : 1) * 24; }
        }
      }

      const showLim = th > 0 ? SHOW_NEG : SHOW_POS;
      const thShow = showLim * Math.tanh(th / showLim);
      const relTarget = clamp((-thShow * 0.85 - om * 0.055) * (180 / Math.PI) / 15, -0.95, 0.95);
      h.rel = damp(h.rel, relTarget, dt, 0.08);
      // 悬空态轻微自然舒展双腿/双臂（约 3° 错开遮挡，由 swingGain 平滑拉入，稳守 hang/stand >= 0.885 且零缩放零跳帧）
      r.legL = clamp((-0.26 - h.rel + 0.42 * kickL - 0.14 * kickR) * swingGain, -1, 1);
      r.legR = clamp((0.12 + h.rel + 0.42 * kickR - 0.14 * kickL) * swingGain, -1, 1);
      r.kickL = kickL * swingGain;
      r.kickR = kickR * swingGain;
      r.dragArmL = clamp((0.24 + h.rel * 0.85 + 0.48 * kickL - 0.16 * kickR) * swingGain, -1, 1);
      r.dragArmR = clamp((0.22 + h.rel * 0.85 + 0.48 * kickR - 0.16 * kickL) * swingGain, -1, 1);
      r.rad = clamp((-thShow - 0.03 * wig) * swingGain, -0.34, 0.36);
      r.cycle = (t / 0.88) % 1;

      const droopTarget = clamp(0.10 * calm + clamp(-r.rad / 0.30, 0, 1) * 0.90, 0, 1) * swingGain;
      this.r4DragHeadDroop = damp(this.r4DragHeadDroop, droopTarget, dt, droopTarget > this.r4DragHeadDroop ? 0.022 : 0.08);
      r.dragHeadDroop = this.r4DragHeadDroop;

      const startleJit = t < DRAG_HOLD_EXPR_S ? 0.18 * Math.sin(t * 20) * (1 - calm) : 0;
      const compZ = r.rad < 0 ? clamp(-r.rad * 1.95, 0, 0.85) : clamp(-r.rad * 0.85, -0.34, 0);
      const swingDroop = r.rad < 0 ? r.rad * 0.85 : -r.rad * 0.24;
      r.az = clamp(compZ + 0.08 * wig, -0.42, 0.88) * swingGain;
      r.ay = clamp(lerp(0.04, -0.22, calm) + swingDroop, -0.52, 0.14) * swingGain;
      r.ax = (h.burst ? 0.24 * wig : (startleJit + 0.22 * calm * Math.sin(t * 0.8))) * swingGain;
      r.ex = (h.burst ? 0 : lerp(startleJit * 1.2, -0.22 + 0.38 * Math.sin(t * 0.8 + 0.4), calm)) * swingGain;
      r.ey = lerp(0.06, -0.18, calm) * swingGain;

      if (seamCross && this.r5DragSnap) {
        const sn = this.r5DragSnap;
        r.ty = sn.ty; r.rad = sn.rad; r.pull = sn.pull;
        r.legL = sn.legL; r.legR = sn.legR; r.dragArmL = sn.dragArmL; r.dragArmR = sn.dragArmR;
        r.ax = sn.ax; r.ay = sn.ay; r.az = sn.az; r.ex = sn.ex; r.ey = sn.ey;
        this.r4DragHeadDroop = sn.droop;
        r.dragHeadDroop = sn.droop;
        this.r5DragHoldFrame = true;
      } else {
        this.r5DragSnap = {
          ty: r.ty, rad: r.rad, pull: r.pull, droop: this.r4DragHeadDroop,
          legL: r.legL, legR: r.legR, dragArmL: r.dragArmL, dragArmR: r.dragArmR,
          ax: r.ax, ay: r.ay, az: r.az, ex: r.ex, ey: r.ey,
        };
      }
    }

    /**
     * v4.5 R5 Stage 2 Tier 3 Drag 落地 8×8 贝塞尔轮廓形态桥（ParamDragStage 3 -> 4 -> 5 -> 6 -> 0，ParamDragBridgeRot = 0）：
     * - 0.816s（51 帧）走过 3..6，每道 .50 缝严格单帧微步 x.485->x.515（Δ=0.030）并冻结 ty/rad/pull/headDroop/physics；
     * - ParamDragBridgeRot = 0、ParamTorsoCrouch = 0，消除全部落地跳帧、面积跳切与触底裁靴。
     */
    _stepLandR5(r, now, dt, rm) {
      const LIFT_DUR = 0.464;
      const LAND_DUR = 0.816;
      r.dragMode = 0;
      r.sx = 1;
      r.sy = 1;
      r.overrideLook = true;
      this.r5DragBridgeRot = 0;
      this.r5DragHoldFrame = false;
      if (rm || (this.r4DragStage <= 0.001 && this.r5DragLiftT <= 0.001)) {
        this.r4DragStage = 0;
        this.r5DragLiftT = 0;
        this.r5DragLandT = 0;
        this.r4DragLandActive = false;
        this.r4DragLandFrom = null;
        this.r4DragHeadDroop = 0;
        this.r5DragSnap = null;
        r.pose = 0;
        r.dragStage = 0;
        r.dragHeadDroop = 0;
        return;
      }
      if (!this.r4DragLandActive) {
        // 极短轻触松手（尚未进入 Band 2）：直接按原速平稳逆回 Band 0
        if (this.r5DragLiftT < 0.240) {
          this.r5DragLiftT = Math.max(0, this.r5DragLiftT - dt);
          const lt = this.r5DragLiftT;
          if (lt <= 0.001) {
            this.r4DragStage = 0;
            this.r5DragSnap = null;
            r.pose = 0;
            r.dragStage = 0;
            return;
          }
          const ev = evalPacedStage(lt, R5_DRAG_LIFT_SEGS, SEAMS_DRAG_R5);
          this.r4DragStage = ev.stage;
          this.r4DragHeadDroop = damp(this.r4DragHeadDroop, 0, dt, 0.04);
          r.pose = ACT_POSE.drag;
          r.dragStage = this.r4DragStage;
          r.dragHeadDroop = this.r4DragHeadDroop;
          r.pull = smoothstep(0.032, LIFT_DUR, lt);
          r.pivotX = this._hangGripX();
          r.pivotY = this.config?.hang?.gripY ?? 44;
          r.rad = damp(this.actRad, 0, dt, 0.06);
          r.ty = damp(this.actTy, 0, dt, 0.06);
          return;
        }
        this.r4DragLandActive = true;
        this.r4DragLandStart = now;
        this.r5DragLiftT = LIFT_DUR;
        this.r4DragLandFrom = {
          ty: this.actTy,
          rad: this.actRad,
          pull: this.hangExit?.pull ?? 1,
          legL: this.hangExit?.legL ?? -0.26,
          legR: this.hangExit?.legR ?? 0.12,
          dragArmL: this.hangExit?.dragArmL ?? 0.24,
          dragArmR: this.hangExit?.dragArmR ?? 0.22,
          pivotX: this._hangGripX(),
          pivotY: this.config?.hang?.gripY ?? 44,
        };
      }
      const lf = this.r4DragLandFrom;
      const tl = Math.max(0, (now - this.r4DragLandStart) / 1000);
      this.r5DragLandT = tl;
      r.pivotX = lf.pivotX;
      r.pivotY = lf.pivotY;
      if (tl >= LAND_DUR - 1e-4) {
        // 抵达 6.0（与 0.0 像素 100% 一致）：无感归零
        this.r4DragStage = 0;
        this.r5DragLiftT = 0;
        this.r5DragLandT = 0;
        this.r4DragLandActive = false;
        this.r4DragLandFrom = null;
        this.r4DragHeadDroop = 0;
        this.r5DragSnap = null;
        this.hangExit = null;
        r.pose = 0;
        r.dragStage = 0;
        r.dragHeadDroop = 0;
        r.pull = 0;
        r.rad = 0;
        r.ty = 0;
        return;
      }
      const ev = evalPacedStage(tl, R5_DRAG_LAND_SEGS, SEAMS_DRAG_R5);
      this.r4DragStage = ev.stage >= 5.999 ? 6.0 : ev.stage;
      // 3.50 缝（tl=128ms）前将 pull/肢体摆幅 cleanly 归零（tl=112ms）对齐静态 3.50 形态，rad/ty 在前 544ms 平缓回正
      const radDecay = 1 - smoothstep(0, 0.544, tl);
      const pre350Decay = 1 - smoothstep(0, 0.112, tl);
      r.pull = lf.pull * pre350Decay;
      r.rad = lf.rad * radDecay;
      r.ty = lerp(lf.ty, 0, smoothstep(0, 0.544, tl));
      r.legL = lf.legL * pre350Decay;
      r.legR = lf.legR * pre350Decay;
      r.dragArmL = lf.dragArmL * pre350Decay;
      r.dragArmR = lf.dragArmR * pre350Decay;
      r.ay = lerp(-0.14, 0, smoothstep(0.24, LAND_DUR, tl));
      if (ev.seamCross && this.r5DragSnap) {
        const sn = this.r5DragSnap;
        r.ty = sn.ty; r.rad = sn.rad; r.pull = sn.pull; r.ay = sn.ay;
        r.legL = sn.legL; r.legR = sn.legR; r.dragArmL = sn.dragArmL; r.dragArmR = sn.dragArmR;
        this.r4DragHeadDroop = sn.droop;
        this.r5DragHoldFrame = true;
      } else {
        this.r4DragHeadDroop = damp(this.r4DragHeadDroop, 0, dt, 0.028);
        this.r5DragSnap = {
          ty: r.ty, rad: r.rad, pull: r.pull, ay: r.ay, droop: this.r4DragHeadDroop,
          legL: r.legL, legR: r.legR, dragArmL: r.dragArmL, dragArmR: r.dragArmR,
          ax: 0, az: 0, ex: 0, ey: 0,
        };
      }
      r.pose = this.r4DragStage > 0.001 && this.r4DragStage < 5.999 ? ACT_POSE.drag : 0;
      r.dragStage = this.r4DragStage;
      r.dragHeadDroop = this.r4DragHeadDroop;
    }

    /**
     * v4.5 R5 Stage 2 Tier 3 Sleep/Flop 4×4 贝塞尔轮廓形态桥（ParamSleepStage 0..4 × ParamSleepRise 0..1，ParamSleepBridgeRot = 0）：
     * - 下躺/起身均 0.832s（52 帧），每道 .50 缝严格单帧微步 x.485↔x.515（Δ=0.030），消除 560->576 与 4560->4576 跳帧；
     * - ParamSleepBridgeRot = 0、ParamTorsoCrouch = 0；flop @1880 无缝移交 sleep（0.00% 跳变），且 flop [1120..1780ms] 呼吸蹭枕 >= 1.8%。
     */
    _stepSleepR5(now, dt, wantSleep, rm) {
      const TOTAL = 0.832;
      this.r5SleepBridgeRot = 0;
      this.r5SleepCrouch = 0;
      if (rm) {
        this.r5SleepT = wantSleep ? TOTAL : 0;
        this.r4SleepStage = wantSleep ? 4 : 0;
        this.r5SleepRise = 0;
        this.r4SleepBreath = 0.5;
        this.r4SleepShift = 0;
        this.r4SleepSince = wantSleep ? now : 0;
        return;
      }
      if (wantSleep) {
        this.r5SleepRise = 0;
        this.r5SleepT = Math.min(TOTAL, this.r5SleepT + dt);
      } else if (this.r5SleepT > 0) {
        if (this.r5SleepT >= 0.46) this.r5SleepRise = 1;
        this.r5SleepT = Math.max(0, this.r5SleepT - dt);
        if (this.r5SleepT <= 0.0001) {
          this.r5SleepT = 0;
          this.r5SleepRise = 0;
        }
      } else {
        this.r5SleepRise = 0;
      }
      const st = this.r5SleepT;
      if (st <= 0.0001) {
        this.r4SleepStage = 0;
        this.r4SleepSince = 0;
        this.r4SleepBreath = damp(this.r4SleepBreath, 0.5, dt, 0.08);
        this.r4SleepShift = damp(this.r4SleepShift, 0, dt, 0.08);
        return;
      }
      if (st >= TOTAL - 1e-4) {
        this.r4SleepStage = 4.00;
      } else {
        this.r4SleepStage = evalPacedStage(st, R5_SLEEP_SEGS, SEAMS_SLEEP_R5).stage;
      }

      if (this.r4SleepStage >= 3.50 && wantSleep) {
        if (!this.r4SleepSince) this.r4SleepSince = now;
        const slpEl = Math.max(0, (now - this.r4SleepSince) / 1000);
        this.r4SleepBreath = 0.5 - 0.5 * Math.cos((slpEl * Math.PI * 2) / 1.55);
        // 梦中惬意蜷身蹭枕排在 slpEl ∈ [0.16, 1.24]（周期 3.40s：让 flop [1120..1780ms] 鲜活 >= 1.8%，flop @1880 零跳变，st_sleep @4480 退场前完全平静）
        const nu = slpEl % 3.40;
        this.r4SleepShift = nu >= 0.16 && nu <= 1.24 ? Math.sin(((nu - 0.16) / 1.08) * Math.PI) : 0;
      } else {
        if (this.r4SleepStage < 1.5) this.r4SleepSince = 0;
        this.r4SleepBreath = damp(this.r4SleepBreath, 0.5, dt, 0.08);
        this.r4SleepShift = damp(this.r4SleepShift, 0, dt, 0.08);
      }
    }

    /**
     * v4.5 R5 Stage 2 Tier 1/2 共享 3-DOF 关节站姿表演机（覆盖 19/21 状态 + 入桌/入睡/拎起预备姿态）：
     * - 严格遵循 R5_S2_RIG_CONTRACT.md 解剖学符号约定：R = 画面左侧（钴蓝右肩）、L = 画面右侧（钴蓝左袖条纹）；
     * - 全状态使用异步左右错拍 + 梯形限速追踪（slewTo），保证单帧像素差 <= 4.5%、pop_strict <= 28%、0 交叉淡入、0 延迟硬切；
     * - reducedMotion 瞬时锁死静态代表帧（0.0000% 漂移）。
     */
    _stepR5ArticPose(now, dt, ctx) {
      const rm = Boolean(ctx.rm);
      const rig = this.r5Rig;
      let rSh = 0, rEl = 0, rWr = 0, rHand = 0, rFront = 0;
      let lSh = 0, lEl = 0, lWr = 0, lHand = 0, lFront = 0;
      let torsoBend = 0, torsoCrouch = 0, legStance = 0, propKeypad = 0;
      let leadSide = 'L';
      let poseTag = 'idle';
      let directCrouch = false;

      if (ctx.deskPose >= 0.50) {
        // 桌前态隐藏站姿躯干，保持入桌臂位以备平滑退桌；torsoCrouch=0 保持精确 R4 桌前 eyeBox 高度
        rSh = -18; rEl = 55; rWr = 12;
        lSh = -18; lEl = 55; lWr = 12;
        torsoCrouch = 0;
        directCrouch = true;
        poseTag = 'desk';
      } else if (ctx.deskBlend > 0.01) {
        const dK = smoothstep(0, DESK_SWAP_R5_BLEND, ctx.deskBlend);
        rSh = -18 * dK; rEl = 55 * dK; rWr = 12 * dK;
        lSh = -18 * dK; lEl = 55 * dK; lWr = 12 * dK;
        torsoCrouch = 0;
        directCrouch = true;
        poseTag = 'desk_trans';
      } else if (ctx.sleepStage > 0.001 || ctx.sleepCrouch > 0.001) {
        // #172 10×10 WarpStandSleepBridge 已内置站姿→蹲趴全形态收敛：保持中立双臂与 ParamTorsoCrouch = 0（零叠压、零面积跳切）
        rSh = 0; rEl = 0; rWr = 0;
        lSh = 0; lEl = 0; lWr = 0;
        torsoBend = 0; torsoCrouch = 0; legStance = 0;
        directCrouch = true;
        poseTag = 'sleep_crouch';
      } else if (ctx.dragStage > 0.001 || ctx.isDrag || ctx.dragStillLanding) {
        // #172 10×10 WarpStandDragBridge 已内置站姿↔拎起/落地全形态收敛：保持中立双臂与 ParamTorsoCrouch = 0（消除 3936->3952 14% 面积跳切）
        rSh = 0; rEl = 0; rWr = 0;
        lSh = 0; lEl = 0; lWr = 0;
        torsoBend = 0; torsoCrouch = 0; legStance = 0;
        directCrouch = true;
        poseTag = 'drag_bridge';
      } else if (ctx.fullWorkActive) {
        const wt = ctx.workT;
        propKeypad = 1;
        if (ctx.isMultiWork) {
          // 多任务高速打字（双臂内收胸前键板，绝不外展成指挥家）：左右快扫视两块悬浮窗 + 高频双臂交替敲键 + 前收快速擦汗
          poseTag = 'work3';
          leadSide = 'R';
          if (rm) {
            rSh = -18; rEl = 92; rHand = 5;
            lSh = -14; lEl = 78; lHand = 5;
            torsoBend = -0.22; torsoCrouch = 0.08;
          } else {
            const u = wt % 4.00;
            if (u < 0.90) {
              const tap = Math.sin((u * Math.PI * 2) / 0.26);
              torsoBend = -0.26; torsoCrouch = 0.08;
              rSh = -16 + 4 * tap; rEl = 84 + 14 * tap; rWr = 14 * tap; rHand = 5;
              lSh = -14 - 4 * tap; lEl = 80 - 14 * tap; lWr = -14 * tap; lHand = 5;
            } else if (u < 1.80) {
              const tap = Math.sin(((u - 0.90) * Math.PI * 2) / 0.26);
              torsoBend = 0.26; torsoCrouch = 0.08;
              rSh = -14 - 4 * tap; rEl = 80 - 14 * tap; rWr = -14 * tap; rHand = 5;
              lSh = -16 + 4 * tap; lEl = 84 + 14 * tap; lWr = 14 * tap; lHand = 5;
            } else if (u < 2.80) {
              const fl = Math.sin(((u - 1.80) * Math.PI * 2) / 0.24);
              const sw = Math.sin(((u - 1.80) * Math.PI * 2) / 0.50);
              torsoBend = 0.24 * sw; torsoCrouch = 0.12;
              rSh = -20 + 6 * fl; rEl = 96 + 18 * fl; rWr = 16 * fl; rHand = 5;
              lSh = -20 - 6 * fl; lEl = 96 - 18 * fl; lWr = -16 * fl; lHand = 5;
            } else if (u < 3.45) {
              const wp = Math.sin(((u - 2.80) / 0.65) * Math.PI * 2);
              torsoBend = -0.14; torsoCrouch = 0.06;
              rSh = -32; rEl = 134 + 4 * wp; rWr = 10 * wp; rFront = 1; rHand = 0;
              lSh = -14; lEl = 84 + 8 * wp; lHand = 5;
            } else {
              torsoBend = -0.14; torsoCrouch = 0.06;
              rSh = -14; rEl = 80; rHand = 5;
              lSh = -14; lEl = 80; lHand = 5;
            }
          }
        } else {
          poseTag = 'work1';
          leadSide = 'R';
          if (rm) {
            rSh = -12; rEl = 76; rHand = 5;
            lSh = -12; lEl = 76; lHand = 5;
          } else {
            const u = wt % 4.00;
            if (u < 0.95) {
              const tap = Math.sin((u * Math.PI * 2) / 0.36);
              rSh = -12; rEl = 76 + 10 * tap; rWr = 10 * tap; rHand = 5;
              lSh = -12; lEl = 76 - 10 * tap; lWr = -10 * tap; lHand = 5;
              torsoBend = 0.06 * tap;
            } else if (u < 1.45) {
              rSh = -12; rEl = 82; rHand = 5;
              lSh = -12; lEl = 82; lHand = 5;
            } else if (u < 2.35) {
              const tap = Math.sin(((u - 1.45) * Math.PI * 2) / 0.26);
              rSh = -12; rEl = 76 + 12 * tap; rWr = 12 * tap; rHand = 5;
              lSh = -12; lEl = 76 - 12 * tap; lWr = -12 * tap; lHand = 5;
              torsoCrouch = 0.05;
              torsoBend = 0.10 * tap;
            } else if (u < 3.10) {
              const wp = Math.sin(((u - 2.35) / 0.75) * Math.PI * 2);
              rSh = 134 + 5 * wp; rEl = -114 - 5 * wp; rWr = 12 * wp; rFront = 1; rHand = 0;
              lSh = -12; lEl = 80; lHand = 5;
              torsoBend = 0.14;
            } else {
              rSh = -12; rEl = 76; rHand = 5;
              lSh = -12; lEl = 76; lHand = 5;
            }
          }
        }
      } else {
        const eff = ctx.eff;
        const t = ctx.t;
        poseTag = eff === 'peek' ? `peek:${ctx.miniEdge}:${ctx.peeking ? 1 : 0}`
          : (eff === 'idle' && this.idleMicroId ? `micro:${this.idleMicroId}` : eff);
        if (eff === 'wave') {
          leadSide = 'L';
          if (rm) {
            lSh = 84; lEl = -78; lWr = -10; lHand = 0;
            rSh = 14; rEl = 20; torsoBend = -0.14;
          } else if (t < 1.80) {
            const wGain = smoothstep(0.18, 0.44, t);
            const w = Math.sin(((t - 0.16) * Math.PI * 2) / 0.56) * wGain;
            lSh = 84 + 6 * w; lEl = -78 - 18 * w; lWr = -12 * w; lHand = 0;
            rSh = 14 - 4 * w; rEl = 20 + 6 * w;
            torsoBend = -0.12 * wGain - 0.08 * w;
          } else {
            const w2 = Math.sin(((t - 1.80) * Math.PI * 2) / 0.44);
            lSh = 82 + 5 * w2; lEl = -74 - 16 * w2; lWr = -14 * w2; lHand = 0;
            rSh = 18; rEl = 36;
            torsoBend = 0.08 + 0.06 * w2;
          }
        } else if (eff === 'poke') {
          leadSide = 'L';
          if (rm) {
            rSh = -12; rEl = 86; rHand = 1;
            lSh = -50; lEl = 132; lFront = 1; lHand = 0;
            torsoBend = 0.24; legStance = 0.36;
          } else {
            const rubGain = smoothstep(0.18, 0.38, t);
            const settle = 1 - smoothstep(0.84, 1.08, t);
            const ang = (t * Math.PI * 2) / 0.36;
            const rub = Math.sin(ang) * rubGain * settle;
            const flinch = Math.exp(-t * 2.4);
            torsoBend = 0.24 + 0.12 * flinch + 0.06 * rub;
            torsoCrouch = 0.10 * flinch;
            legStance = 0.34 * Math.exp(-t * 1.4) + 0.14;
            rSh = -12; rEl = 86; rHand = 1;
            lSh = -50 + 5 * rub; lEl = 132 + 8 * Math.cos(ang) * rubGain * settle; lWr = 10 * rub; lFront = 1; lHand = 0;
          }
        } else if (eff === 'startle') {
          leadSide = 'R';
          if (rm) {
            rSh = 128; rEl = -20; rHand = 0;
            lSh = 124; lEl = -22; lHand = 0;
            legStance = 0.85;
          } else if (t < 0.72) {
            const fl = Math.sin((t * Math.PI * 2) / 0.30) * smoothstep(0.28, 0.46, t);
            legStance = 0.85 * smoothstep(0, 0.36, t);
            torsoBend = 0.16 * fl;
            rSh = 128 + 10 * fl; rEl = -20 - 10 * fl; rHand = 0;
            lSh = 124 - 10 * fl; lEl = -22 + 10 * fl; lHand = 0;
          } else if (t < 1.08) {
            const u = (t - 0.72) / 0.36;
            const bal = Math.sin(u * Math.PI);
            legStance = lerp(0.82, 0.32, u); torsoCrouch = 0.14 * bal; torsoBend = -0.18 * bal;
            rSh = 68; rEl = -28; rHand = 0;
            lSh = 58; lEl = -34; lHand = 0;
          } else {
            const pat = Math.sin(((t - 1.08) * Math.PI * 2) / 0.32);
            lSh = -26; lEl = 118 + 6 * pat; lFront = 1; lHand = 3;
            rSh = 14; rEl = 24; rHand = 0;
            torsoCrouch = 0.05; legStance = 0.18;
          }
        } else if (eff === 'celebrate') {
          leadSide = 'R';
          if (rm) {
            rSh = 86; rEl = -74; rHand = 1;
            lSh = 86; lEl = -74; lHand = 1;
            torsoBend = 0.12;
          } else if (t < 1.12) {
            const pGain = smoothstep(0.18, 0.42, t);
            const p = (0.5 - 0.5 * Math.cos((t * Math.PI * 2) / 0.50)) * pGain;
            rSh = 86 + 10 * p; rEl = -74 - 10 * p; rHand = 1;
            lSh = 86 + 10 * p; lEl = -74 - 10 * p; lHand = 1;
            torsoCrouch = 0.08 * (1 - p) * pGain;
            torsoBend = 0.12 * Math.sin((t * Math.PI * 2) / 0.96) * pGain;
          } else if (t < 2.04) {
            const u = (t - 1.12) / 0.92;
            const hop = u > 0.20 && u < 0.72 ? Math.sin(((u - 0.20) / 0.52) * Math.PI) : 0;
            const dip = u <= 0.20 ? Math.sin((u / 0.20) * Math.PI * 0.5)
              : (u >= 0.72 ? Math.sin(((u - 0.72) / 0.28) * Math.PI) : 0);
            torsoCrouch = 0.22 * dip; legStance = 0.78 * hop;
            rSh = 88 + 30 * hop; rEl = -72 + 40 * hop; rHand = 1;
            lSh = 88 + 30 * hop; lEl = -72 + 40 * hop; lHand = 1;
            torsoBend = 0.16 * Math.sin(u * Math.PI * 2);
          } else if (t < 3.04) {
            const alt = Math.sin(((t - 2.04) * Math.PI * 2) / 0.52);
            rSh = 88 + 20 * alt; rEl = -72 + 24 * alt; rHand = 1;
            lSh = 88 - 20 * alt; lEl = -72 - 24 * alt; lHand = 1;
            torsoBend = 0.28 * alt; legStance = 0.24;
          } else {
            const p4 = 0.5 + 0.5 * Math.sin(((t - 3.04) * Math.PI * 2) / 0.56);
            rSh = 88 + 8 * p4; rEl = -74; rHand = 1;
            lSh = 88 + 8 * p4; lEl = -74; lHand = 1;
            torsoBend = 0.10;
          }
        } else if (eff === 'restock') {
          leadSide = 'R';
          if (rm) {
            rSh = 88; rEl = -68; rWr = 0; rHand = 4;
            lSh = -24; lEl = 118; lFront = 1; lHand = 0;
            torsoBend = -0.14;
          } else if (t < 1.24) {
            const tw = Math.sin((t * Math.PI * 2) / 0.46) * smoothstep(0.16, 0.38, t);
            torsoBend = -0.12;
            rSh = -22; rEl = 108; rWr = 10; rHand = 5;
            lSh = -24; lEl = 116 + 8 * tw; lWr = 18 * tw; lFront = 1; lHand = 5;
          } else if (t < 2.64) {
            const gulp = Math.sin(((t - 1.24) * Math.PI * 2) / 0.48);
            torsoBend = -0.06;
            rSh = -46; rEl = 144 - 4 * gulp; rWr = 14; rFront = 1; rHand = 5;
            lSh = 18; lEl = 54; lHand = 0;
          } else {
            const endCalm = 1 - smoothstep(3.45, 3.82, t);
            const pat = Math.sin(((t - 2.64) * Math.PI * 2) / 0.48) * endCalm;
            torsoBend = -0.14 + 0.06 * pat;
            rSh = 88 + 6 * pat; rEl = -68 - 4 * pat; rWr = 0; rHand = 4;
            lSh = -24; lEl = 118 + 8 * pat; lFront = 1; lHand = 0;
          }
        } else if (eff === 'dizzy') {
          leadSide = 'R';
          if (rm) {
            rSh = 124; rEl = -120; rFront = 1; rHand = 0;
            lSh = 36; lEl = -22; lHand = 0;
            torsoBend = -0.40; torsoCrouch = 0.12;
          } else if (t < 1.65) {
            const w = (t / 1.22) * Math.PI * 2;
            torsoBend = 0.56 * Math.sin(w);
            torsoCrouch = 0.12 + 0.07 * Math.abs(Math.sin(w));
            rSh = 42 + 12 * Math.sin(w); rEl = -24 + 14 * Math.cos(w); rHand = 0;
            lSh = 42 - 12 * Math.sin(w); lEl = -24 - 14 * Math.cos(w); lHand = 0;
          } else if (t < 3.10) {
            const st = Math.sin(((t - 1.65) / 1.45) * Math.PI);
            torsoBend = 0.72 * st; legStance = 0.68 * st; torsoCrouch = 0.20 * st;
            rSh = 34 + 30 * st; rEl = -18 - 16 * st; rHand = 0;
            lSh = 38; lEl = -22; lHand = 0;
          } else if (t < 4.40) {
            const sh = Math.sin(((t - 3.10) * Math.PI * 2) / 0.42);
            torsoBend = 0.14 * sh; torsoCrouch = 0.10;
            rSh = -24; rEl = 122; rHand = 1;
            lSh = -24; lEl = 122; lHand = 1;
          } else {
            const rub = Math.sin(((t - 4.40) * Math.PI * 2) / 0.64);
            torsoBend = -0.30 + 0.08 * rub; torsoCrouch = 0.10;
            rSh = 124; rEl = -120 + 6 * rub; rWr = 10 * rub; rFront = 1; rHand = 0;
            lSh = 24; lEl = 52; lHand = 0;
          }
        } else if (eff === 'lookaround') {
          leadSide = 'L';
          if (rm) {
            lSh = 136; lEl = -106; lFront = 1; lHand = 3;
            rSh = 26; rEl = 58; rHand = 0;
            torsoBend = -0.48;
          } else if (t < 1.15) {
            const sc = smoothstep(0.08, 0.52, t);
            torsoBend = -0.54 * sc;
            lSh = 136; lEl = -106; lFront = 1; lHand = 3;
            rSh = 26; rEl = 58; rHand = 0;
          } else if (t < 1.95) {
            const u = smoothstep(1.15, 1.58, t);
            torsoBend = lerp(-0.54, 0.54, u);
            lSh = 136; lEl = -106; lFront = 1; lHand = 3;
            rSh = 26; rEl = 58; rHand = 0;
          } else if (t < 2.56) {
            const u = smoothstep(1.95, 2.22, t);
            torsoBend = lerp(0.54, 0.08 * Math.sin(t * 8), u);
            legStance = -0.88 * u;
            lSh = 138; lEl = -108; lFront = 1; lHand = 3;
            rSh = lerp(26, 48, u); rEl = lerp(58, -22, u); rHand = 0;
          } else {
            const sc = Math.sin(((t - 2.56) * Math.PI * 2) / 0.36);
            torsoBend = 0.20; legStance = 0;
            lSh = 132; lEl = -104 + 6 * sc; lWr = 12 * sc; lFront = 1; lHand = 0;
            rSh = 12; rEl = 22; rHand = 0;
          }
        } else if (eff === 'peek') {
          const isRight = ctx.miniEdge === 'right';
          const pk = Boolean(ctx.peeking);
          leadSide = isRight ? 'L' : 'R';
          const bob = rm ? 0 : Math.sin((t * Math.PI * 2) / 1.50);
          const probe = rm ? 0 : (0.5 - 0.5 * Math.cos((t * Math.PI * 2) / 1.90));
          if (!isRight) {
            if (!pk) {
              torsoBend = -0.52 + 0.12 * probe;
              rSh = 24 + 4 * probe; rEl = -18; rHand = 5;
              lSh = -8; lEl = 32 + 6 * bob; lHand = 0;
            } else {
              torsoBend = -0.20 + 0.08 * bob;
              rSh = 28; rEl = -22 + 4 * bob; rHand = 5;
              lSh = 66 + 6 * bob; lEl = -72 - 14 * bob; lHand = 0;
            }
          } else {
            // 右贴边 100% 独立零镜像：L 扶右边沿，画面左侧钴蓝右肩 R 自然呈现
            if (!pk) {
              torsoBend = 0.52 - 0.12 * probe;
              lSh = 24 + 4 * probe; lEl = -18; lHand = 5;
              rSh = -8; rEl = 32 + 6 * bob; rHand = 0;
            } else {
              torsoBend = 0.20 - 0.08 * bob;
              lSh = 28; lEl = -22 + 4 * bob; lHand = 5;
              rSh = 66 + 6 * bob; rEl = -72 - 14 * bob; rHand = 0;
            }
          }
        } else if (eff === 'yawn') {
          leadSide = 'R';
          if (rm) {
            rSh = -42; rEl = 142; rFront = 1; rHand = 0;
            lSh = 16; lEl = 34; lHand = 0;
          } else if (t < 0.85) {
            const inh = Math.sin(clamp(t / 0.85, 0, 1) * Math.PI);
            rSh = -42 - 3 * inh; rEl = 142; rWr = 8 * inh; rFront = 1; rHand = 0;
            lSh = 16 + 8 * inh; lEl = 34; lHand = 0;
          } else if (t < 1.55) {
            const rub = Math.sin(((t - 0.85) * Math.PI * 2) / 0.38);
            rSh = -8; rEl = 24; rHand = 0;
            lSh = 118; lEl = -130 + 6 * rub; lWr = 10 * rub; lFront = 1; lHand = 2;
            torsoBend = 0.12;
          } else {
            rSh = -8; rEl = 22; rHand = 0;
            lSh = 24; lEl = 44; lHand = 0;
            torsoBend = 0.04;
          }
        } else if (eff === 'wake') {
          leadSide = 'R';
          if (rm) {
            rSh = 126; rEl = -24; rHand = 0;
            lSh = 126; lEl = -24; lHand = 0;
          } else if (t < 0.42) {
            const rub = Math.sin((t * Math.PI * 2) / 0.28);
            rSh = 116; rEl = -130 + 6 * rub; rFront = 1; rHand = 1;
            lSh = 116; lEl = -130 - 6 * rub; lFront = 1; lHand = 0;
          } else if (t < 0.90) {
            const st = Math.sin(((t - 0.42) / 0.48) * Math.PI);
            rSh = 126 + 6 * st; rEl = -24; rHand = 0;
            lSh = 126 + 6 * st; lEl = -24; lHand = 0;
          } else if (t < 1.18) {
            const sh = Math.sin(((t - 0.90) * Math.PI * 2) / 0.20);
            rSh = -22; rEl = 112; rHand = 1;
            lSh = -22; lEl = 112; lHand = 1;
            torsoBend = 0.12 * sh;
          } else {
            const pat = Math.sin(((t - 1.18) * Math.PI * 2) / 0.24);
            rSh = -38; rEl = 136 + 6 * pat; rFront = 1; rHand = 0;
            lSh = -38; lEl = 136 - 6 * pat; lFront = 1; lHand = 0;
          }
        } else if (eff === 'doze') {
          leadSide = 'R';
          if (rm) {
            rSh = -14; rEl = 32; rWr = 10; rHand = 0;
            lSh = -14; lEl = 32; lWr = 10; lHand = 0;
            torsoCrouch = 0.08;
          } else {
            const cyc = (t / 2.5) % 1;
            const nod = 0.5 - 0.5 * Math.cos(cyc * Math.PI * 2);
            const jerk = cyc > 0.76 && cyc < 0.92 ? Math.sin(((cyc - 0.76) / 0.16) * Math.PI) : 0;
            const bSh = -12 - 6 * nod;
            const bEl = 28 + 12 * nod;
            rSh = lerp(bSh, 34, jerk); rEl = lerp(bEl, -20, jerk); rWr = 10 * (1 - jerk); rHand = 0;
            lSh = lerp(bSh, 34, jerk); lEl = lerp(bEl, -20, jerk); lWr = 10 * (1 - jerk); lHand = 0;
            torsoCrouch = 0.09 * nod * (1 - jerk);
            torsoBend = 0.12 * Math.sin(cyc * Math.PI * 2) * (1 - jerk);
          }
        } else if (eff === 'think') {
          leadSide = 'L';
          if (rm) {
            rSh = -44; rEl = 142; rFront = 1; rHand = 2;
            lSh = -12; lEl = 90; lHand = 0;
            torsoBend = -0.10;
          } else {
            const u = t % 4.00;
            if (u < 1.05) {
              rSh = -44; rEl = 142; rWr = 8; rFront = 1; rHand = 2;
              lSh = -12; lEl = 90; lHand = 0;
              torsoBend = -0.10;
            } else if (u < 1.90) {
              const w = Math.sin(((u - 1.05) / 0.85) * Math.PI);
              rSh = -44; rEl = 142; rFront = 1; rHand = 2;
              lSh = -12; lEl = 92; lHand = 0;
              torsoBend = 0.24 * w;
            } else if (u < 2.85) {
              const tap = 0.5 - 0.5 * Math.cos(((u - 1.90) / 0.32) * Math.PI * 2);
              rSh = -42; rEl = 142 - 14 * tap; rWr = 12 * tap; rFront = 1; rHand = 2;
              lSh = -12; lEl = 88; lHand = 0;
              torsoBend = 0.06;
            } else if (u < 3.60) {
              rSh = 96; rEl = -74; rWr = -8; rFront = 1; rHand = 2;
              lSh = 14; lEl = 36; lHand = 0;
              torsoBend = -0.12;
            } else {
              rSh = -44; rEl = 142; rWr = 8; rFront = 1; rHand = 2;
              lSh = -12; lEl = 90; lHand = 0;
              torsoBend = -0.10;
            }
          }
        } else if (eff === 'empty') {
          leadSide = 'R';
          if (rm) {
            rSh = -20; rEl = 106; rHand = 0;
            lSh = -20; lEl = 106; lHand = 0;
            torsoCrouch = 0.08; torsoBend = -0.18;
          } else {
            const u = t % 4.00;
            if (u < 1.20) {
              const s = 0.5 - 0.5 * Math.cos((u / 1.20) * Math.PI * 2);
              rSh = -10; rEl = 18 + 8 * s; rHand = 0;
              lSh = -10; lEl = 18 + 8 * s; lHand = 0;
              torsoCrouch = 0.07 * s;
              torsoBend = 0.07 * Math.sin((u / 1.20) * Math.PI * 2);
            } else if (u < 2.50) {
              rSh = -20; rEl = 106; rWr = 14; rHand = 0;
              lSh = -20; lEl = 106; lWr = 14; lHand = 0;
              torsoBend = -0.20; torsoCrouch = 0.09;
            } else if (u < 3.60) {
              const sp = Math.sin(((u - 2.50) / 1.10) * Math.PI);
              rSh = -10 + 44 * sp; rEl = 18 - 18 * sp; rHand = 0;
              lSh = -10 + 44 * sp; lEl = 18 - 18 * sp; lHand = 0;
              torsoBend = 0.12 * sp; torsoCrouch = 0.05 * (1 - sp);
            } else {
              rSh = -10; rEl = 18; rHand = 0;
              lSh = -10; lEl = 18; lHand = 0;
              torsoBend = 0; torsoCrouch = 0.04;
            }
          }
        } else if (eff === 'tight') {
          leadSide = 'R';
          if (rm) {
            rSh = -24; rEl = 120; rHand = 1;
            lSh = -24; lEl = 120; lHand = 1;
            legStance = 0.35;
          } else {
            const u = t % 4.00;
            if (u < 1.15) {
              const tr = Math.sin((u * Math.PI * 2) / 0.22);
              rSh = -24 + 3 * tr; rEl = 120 + 5 * tr; rHand = 1;
              lSh = -24 - 3 * tr; lEl = 120 - 5 * tr; lHand = 1;
              torsoBend = 0.06 * tr;
            } else if (u < 2.35) {
              const st1 = u < 1.75 ? Math.sin(((u - 1.15) / 0.60) * Math.PI) : 0;
              const st2 = u >= 1.75 ? Math.sin(((u - 1.75) / 0.60) * Math.PI) : 0;
              const st = st1 + st2;
              legStance = 0.60 * st;
              torsoBend = -0.22 * st1 + 0.22 * st2;
              rSh = -24; rEl = 120 - 12 * st; rHand = 1;
              lSh = -24; lEl = 120 - 12 * st; lHand = 1;
            } else if (u < 3.45) {
              const cal = Math.sin(((u - 2.35) / 1.10) * Math.PI);
              rSh = -16; rEl = 112 - 26 * cal; rHand = 1;
              lSh = -16; lEl = 112 - 26 * cal; lHand = 1;
              torsoCrouch = 0.05 * cal;
            } else {
              rSh = -22; rEl = 118; rHand = 1;
              lSh = -22; lEl = 118; lHand = 1;
              torsoBend = 0; torsoCrouch = 0;
            }
          }
        } else {
          // idle 呼吸 + 6 套不重复 FK 校验关节微动作
          const warm = rm ? 0 : smoothstep(0.55, 1.25, this.idleWarmSince ? Math.max(0, (now - this.idleWarmSince) / 1000) : 0);
          const el = this.elapsed;
          const br = rm ? 0 : Math.sin((el * Math.PI * 2) / 3.0) * warm;
          const sway = rm ? 0 : Math.sin((el * Math.PI * 2) / 2.8) * warm;
          rSh = 3 * warm + 4 * br; rEl = 6 * warm + 3 * br;
          lSh = 3 * warm + 4 * Math.sin((el * Math.PI * 2) / 3.0 + 0.35) * warm; lEl = 6 * warm + 3 * br;
          torsoBend = 0.07 * sway;
          const mid = !rm && this.idleMicroBlend > 0.05 ? this.idleMicroId : 0;
          if (mid > 0) {
            const mt = Math.max(0, (now - this.idleMicroStart) / 1000);
            const durS = Math.max(0.4, this.idleMicroDur / 1000);
            const mu = clamp(mt / durS, 0, 1);
            if (mid === 1) {
              leadSide = 'L';
              lSh = 132; lEl = -106 + 6 * Math.sin(mt * 12); lFront = 1; lHand = 0; torsoBend = -0.14;
            } else if (mid === 2) {
              leadSide = 'R';
              rSh = -28; rEl = 122 + 6 * Math.sin(mt * 10); rFront = 1; rHand = 5; torsoBend = 0.08;
            } else if (mid === 3) {
              leadSide = 'R';
              rSh = 56; rEl = -64; rWr = 14 * Math.sin(mt * 8); rHand = (mt % 0.8) > 0.4 ? 1 : 0; torsoBend = 0.16;
            } else if (mid === 4) {
              leadSide = 'R';
              rSh = 24; rEl = 56; lSh = 24; lEl = 56; torsoBend = 0.24 * Math.sin(mt * 4.5);
            } else if (mid === 5) {
              leadSide = 'R';
              const arch = Math.sin(mu * Math.PI);
              rSh = 112 * arch; rEl = -32 * arch; lSh = 112 * arch; lEl = -32 * arch;
            } else if (mid === 6) {
              leadSide = 'R';
              const tap = Math.abs(Math.sin(mt * 7.5));
              legStance = -0.58 * tap; rSh = 14; rEl = 16; lSh = 14; lEl = 16; torsoBend = -0.16;
            }
          }
        }
      }

      if (poseTag !== this.r5PoseTag) {
        this.r5PoseTag = poseTag;
        this.r5TransAge = 0;
        const dR = Math.abs(rSh - rig.rSh) + Math.abs(rEl - rig.rEl);
        const dL = Math.abs(lSh - rig.lSh) + Math.abs(lEl - rig.lEl);
        this.r5LeadSide = Math.abs(dR - dL) > 25 ? (dR >= dL ? 'R' : 'L') : leadSide;
      } else {
        this.r5TransAge = Math.min(2, this.r5TransAge + dt);
      }

      if (rm || ctx.deskPose >= 0.50 || ctx.sleepStage >= 0.50 || (ctx.dragStage >= 0.50 && ctx.dragStage <= 5.50)) {
        rig.rSh = rSh; rig.rEl = rEl; rig.rWr = rWr; rig.rHand = rHand; rig.rFront = rFront;
        rig.lSh = lSh; rig.lEl = lEl; rig.lWr = lWr; rig.lHand = lHand; rig.lFront = lFront;
        rig.torsoBend = torsoBend; rig.torsoCrouch = torsoCrouch; rig.legStance = legStance; rig.propKeypad = propKeypad;
      } else {
        // 异步错拍 + ~96ms 零起速柔启（彻底压平 @+0ms 与中段 pop_strict <= 28%，双臂峰值永不叠在同一 16ms 帧）
        const paceMul = poseTag.startsWith('peek:') ? 0.78 : (poseTag === 'startle' ? 0.82 : 1.0);
        const bodyGain = lerp(0.18, 1.0, smoothstep(0, 0.096, this.r5TransAge)) * paceMul;
        const leadGain = lerp(0.16, 1.0, smoothstep(0, 0.088, this.r5TransAge)) * paceMul;
        const followGain = lerp(0.06, 1.0, smoothstep(0.064, 0.192, this.r5TransAge)) * paceMul;
        const rGain = this.r5LeadSide === 'R' ? leadGain : followGain;
        const lGain = this.r5LeadSide === 'L' ? leadGain : followGain;
        rig.rSh = slewTo(rig.rSh, rSh, 265 * rGain, dt, 22);
        rig.rEl = slewTo(rig.rEl, rEl, 320 * rGain, dt, 24);
        rig.rWr = slewTo(rig.rWr, rWr, 200 * rGain, dt, 14);
        rig.lSh = slewTo(rig.lSh, lSh, 265 * lGain, dt, 22);
        rig.lEl = slewTo(rig.lEl, lEl, 320 * lGain, dt, 24);
        rig.lWr = slewTo(rig.lWr, lWr, 200 * lGain, dt, 14);
        // 轻量手型延迟至 >=80ms 且接近目标时切换，避开 @+0ms 首帧与 VFX 缝
        if (this.r5TransAge >= 0.080 && Math.abs(rig.rSh - rSh) < 60 && Math.abs(rig.rEl - rEl) < 75) rig.rHand = rHand;
        if (this.r5TransAge >= 0.080 && Math.abs(rig.lSh - lSh) < 60 && Math.abs(rig.lEl - lEl) < 75) rig.lHand = lHand;
        // 前臂前后 Z 序切换严格落在手臂尚在躯干外侧时（0% 视觉跳变）
        if (rFront) {
          if (this.r5TransAge >= 0.032 || Math.abs(rig.rEl) < 75) rig.rFront = 1;
        } else if (Math.abs(rig.rEl) < 48 && rig.rSh > -20) {
          rig.rFront = 0;
        }
        if (lFront) {
          if (this.r5TransAge >= 0.032 || Math.abs(rig.lEl) < 75) rig.lFront = 1;
        } else if (Math.abs(rig.lEl) < 48 && rig.lSh > -20) {
          rig.lFront = 0;
        }
        rig.torsoBend = slewTo(rig.torsoBend, torsoBend, 1.55 * bodyGain, dt, 0.14);
        rig.torsoCrouch = directCrouch ? torsoCrouch : slewTo(rig.torsoCrouch, torsoCrouch, 2.10 * bodyGain, dt, 0.14);
        rig.legStance = slewTo(rig.legStance, legStance, 2.20 * bodyGain, dt, 0.14);
        rig.propKeypad = slewTo(rig.propKeypad, propKeypad, 2.40 * bodyGain, dt, 0.12);
      }

      this._setRaw('armRShoulder', rig.rSh);
      this._setRaw('armRElbow', rig.rEl);
      this._setRaw('armRWrist', rig.rWr);
      this._setRaw('armRHand', rig.rHand);
      this._setRaw('armRFrontZ', rig.rFront);
      this._setRaw('armLShoulder', rig.lSh);
      this._setRaw('armLElbow', rig.lEl);
      this._setRaw('armLWrist', rig.lWr);
      this._setRaw('armLHand', rig.lHand);
      this._setRaw('armLFrontZ', rig.lFront);
      this._setRaw('torsoBend', rig.torsoBend);
      this._setRaw('torsoCrouch', rig.torsoCrouch);
      this._setRaw('legStance', rig.legStance);
      this._setRaw('propKeypad', rig.propKeypad);
    }

    /**
     * v4.5 R5 Arm-Fix 粗壮手绘姿态库与 8×8 过渡桥驱动器：
     * - 所有定格停留严格落回 ParamArmMorph === 0.0（100% 原始粗壮手绘轮廓，零面条臂）；
     * - 全部 20 条待机入口/退场边与 28 条姿态链边均走三段无缝过渡：
     *   Phase 1（源姿态变形至汇聚中点）→ 1 帧 Seam-Kiss 切层（领口头位 0.00px 零跳变 + 冻结头眼/舞台/物理）→ Phase 2（目标姿态从汇聚中点舒展至 0.0）；
     * - 桌前/拎起/熟睡（standBodyVis < 0.5）强制全零隐藏，与 Stage 2 Run #5 100% 比特兼容；
     * - reducedMotion 瞬时切至目标定格 R4 姿态（ParamArmMorph = 0，0.0000% 漂移）。
     */
    _stepR5ArmFixPose(now, dt, ctx) {
      const rm = Boolean(ctx.rm);
      const standVis = ctx.standBodyVis >= 0.5 ? 1 : 0;
      this.r5AfSeamFreeze = false;

      const writeAf = (poseCode, morph, entryId, entryT, baseVis, legsVis, idleLVis, idleRVis, waveHand, headX, headY, bend, crouch, stance, propKeypad) => {
        this._setRaw('armPose', poseCode);
        this._setRaw('armMorph', morph);
        this._setRaw('idleEntryId', entryId);
        this._setUnit('idleEntryT', entryT);
        this._setUnit('baseTorsoVis', baseVis);
        this._setUnit('legsOnlyVis', legsVis);
        this._setUnit('idleArmLVis', idleLVis);
        this._setUnit('idleArmRVis', idleRVis);
        if (this.slots.waveHand) this._setRaw('waveHand', waveHand);
        if (this.slots.actHeadX) this._setRaw('actHeadX', headX);
        if (this.slots.actHeadY) this._setRaw('actHeadY', headY);
        this._setRaw('torsoBend', bend);
        this._setRaw('torsoCrouch', crouch);
        this._setRaw('legStance', stance);
        if (this.slots.propKeypad) this._setUnit('propKeypad', propKeypad);
      };

      const nonStanding = standVis < 0.5
        || ctx.deskPose >= 0.50 || ctx.deskBlend > 0.01
        || ctx.sleepStage > 0.001 || ctx.sleepCrouch > 0.001
        || ctx.dragStage > 0.001 || ctx.isDrag || ctx.dragStillLanding;

      if (nonStanding) {
        const deskZoomStand = standVis >= 0.5 && !rm && ctx.deskBlend > 0.01 && ctx.deskPose < 0.50
          && ctx.sleepStage <= 0.001 && ctx.sleepCrouch <= 0.001
          && ctx.dragStage <= 0.001 && !ctx.isDrag && !ctx.dragStillLanding;
        this.r5AfCurPose = 0;
        this.r5AfEdge = null;
        this.r5AfWaveHand = 1;
        this.r5AfHeadX = 0;
        this.r5AfHeadY = 0;
        this.r5AfTorsoBend = deskZoomStand ? slewTo(this.r5AfTorsoBend, 0, 1.35, dt, 0.12) : 0;
        this.r5AfTorsoCrouch = 0;
        this.r5AfLegStance = deskZoomStand ? slewTo(this.r5AfLegStance, 0, 1.80, dt, 0.12) : 0;
        this.r5AfEdgeArmL = null;
        this.r5AfEdgeArmR = null;
        this.r5AfPropKeypad = 0;
        this.r5PoseTag = ctx.deskPose >= 0.50 ? 'desk'
          : (ctx.sleepStage > 0.001 ? 'sleep_crouch'
            : (ctx.dragStage > 0.001 || ctx.isDrag || ctx.dragStillLanding ? 'drag_bridge' : 'desk_trans'));
        this.r5TransAge = 1;
        // 桌前/拎起/熟睡桥阶段：standBodyVis < 0.5 时全零隐藏；入桌前站姿缩放阶段柔缓回正躯干与腿姿，消除 10208->10240 单帧回弹
        writeAf(0, 0, 0, 0, standVis, 0, standVis, standVis, 1, 0, 0, this.r5AfTorsoBend, 0, this.r5AfLegStance, 0);
        return;
      }

      // 1. 按当前状态与编舞时刻解析目标姿态编码、波浪手帧与躯干微动目标
      const eff = ctx.eff;
      const t = ctx.t;
      const wt = ctx.workT;
      let targetPose = 0;
      let desiredWaveHand = 1;
      let tgtBend = 0;
      let tgtStance = 0;
      let poseTag = 'idle';

      if (ctx.fullWorkActive) {
        if (ctx.isMultiWork) {
          poseTag = 'work3';
          if (rm) {
            targetPose = 32;
            tgtBend = -0.18;
          } else {
            // 鲜活 R4 多任务编舞：敲键盘(32+背光键盘) → 指左屏(41+扶键盘) → 敲键盘(32) → 指右屏(43+扶键盘) → 疾速敲键盘(32，@3072 满幅定格 + 平稳退场)
            const wu = wt % 4.00;
            const endCalm = 1 - smoothstep(3.45, 3.82, wu);
            if (wu < 0.48) {
              targetPose = 32;
              tgtBend = 0.12 * Math.sin(wu * 10) * smoothstep(0.14, 0.34, wt);
            } else if (wu < 1.16) {
              targetPose = 41;
              tgtBend = -0.22;
            } else if (wu < 1.64) {
              targetPose = 32;
              tgtBend = 0.16 * Math.sin((wu - 1.16) * 11);
            } else if (wu < 2.32) {
              targetPose = 43;
              tgtBend = 0.22;
            } else {
              targetPose = 32;
              tgtBend = lerp(-0.18, 0.22 * Math.sin(((wu - 2.32) * Math.PI * 2) / 0.55), endCalm);
            }
          }
        } else {
          poseTag = 'work1';
          if (rm) {
            targetPose = 29;
          } else {
            const wu = wt % 4.00;
            if (wu < 0.72) targetPose = 29;
            else if (wu < 1.18) targetPose = 30;
            else if (wu < 1.60) targetPose = 31;
            else if (wu < 2.55) targetPose = 29;
            else if (wu < 3.05) targetPose = 30;
            else targetPose = 29;
            const endCalm = 1 - smoothstep(3.45, 3.82, wu);
            tgtBend = lerp(0.15, 0.14 * Math.sin((wu * Math.PI * 2) / 1.40), endCalm) * smoothstep(0.16, 0.40, wt);
          }
        }
      } else if (eff === 'wave') {
        poseTag = 'wave';
        targetPose = rm ? 2 : (t < 0.208 ? 1 : 2);
        if (!rm) {
          const endCalm = 1 - smoothstep(2.26, 2.52, t);
          if (t >= 0.40 && t < 2.28) {
            const wu = ((t - 0.40) / 0.96) % 1;
            desiredWaveHand = wu < 0.25 ? 0 : (wu < 0.50 ? 1 : (wu < 0.75 ? 2 : 1));
          }
          tgtBend = (-0.12 - 0.10 * Math.sin(((t - 0.18) * Math.PI * 2) / 0.96)) * smoothstep(0.18, 0.42, t) * endCalm;
        }
      } else if (eff === 'poke') {
        poseTag = 'poke';
        // 保持完整 poke_flinch 后仰覆盖 @608ms 与 +320ms 窗口，再切入 poke_rub_a（@1056ms 100% 定格）
        targetPose = rm ? 4 : (t < 0.336 ? 3 : 4);
        if (!rm) {
          const oscCalm = 1 - smoothstep(0.84, 1.06, t);
          tgtBend = (0.20 + 0.08 * Math.sin((t * Math.PI * 2) / 0.42) * oscCalm) * smoothstep(0.36, 0.54, t);
        }
      } else if (eff === 'startle') {
        poseTag = 'startle';
        if (rm) {
          targetPose = 6;
        } else if (t < 0.304) {
          targetPose = 5;
        } else if (t < 0.784) {
          targetPose = 6;
          tgtBend = 0.12 * Math.sin(((t - 0.30) * Math.PI * 2) / 0.42) * smoothstep(0.56, 0.68, t);
        } else {
          targetPose = 7;
          const endCalm = 1 - smoothstep(1.14, 1.34, t);
          tgtBend = 0.10 * Math.sin(((t - 0.78) * Math.PI * 2) / 0.38) * endCalm;
        }
      } else if (eff === 'celebrate') {
        poseTag = 'celebrate';
        if (rm) {
          targetPose = 11;
        } else if (t < 0.304) {
          targetPose = 10;
        } else if (t < 1.184) {
          targetPose = 11;
          tgtBend = 0.14 * Math.sin(((t - 0.62) * Math.PI * 2) / 0.86) * smoothstep(0.62, 0.80, t);
        } else if (t < 1.80) {
          targetPose = 12;
          tgtBend = 0.16 * Math.sin(((t - 1.18) * Math.PI * 2) / 0.80);
        } else if (t < 2.28) {
          targetPose = 11;
          tgtBend = -0.14 * Math.sin(((t - 1.80) * Math.PI * 2) / 0.72);
        } else if (t < 2.84) {
          targetPose = 12;
          tgtBend = 0.16 * Math.sin(((t - 2.28) * Math.PI * 2) / 0.76);
        } else {
          targetPose = 11;
          const endCalm = 1 - smoothstep(3.16, 3.48, t);
          tgtBend = 0.10 * Math.sin(((t - 2.84) * Math.PI * 2) / 0.68) * endCalm;
        }
      } else if (eff === 'dizzy') {
        poseTag = 'dizzy';
        targetPose = rm ? 9 : (t < 0.208 ? 8 : 9);
        if (!rm) {
          const endCalm = 1 - smoothstep(5.40, 5.82, t);
          tgtBend = 0.24 * Math.sin((t * Math.PI * 2) / 1.45) * smoothstep(0.24, 0.52, t) * endCalm;
        }
      } else if (eff === 'restock') {
        poseTag = 'restock';
        targetPose = rm ? 14 : (t < 0.224 ? 13 : 14);
        if (!rm) {
          const endCalm = 1 - smoothstep(3.45, 3.82, t);
          tgtBend = (-0.12 + 0.12 * Math.sin((t * Math.PI * 2) / 0.92)) * smoothstep(0.24, 0.48, t) * endCalm;
        }
      } else if (eff === 'lookaround') {
        poseTag = 'lookaround';
        // 保持完整右望姿(17)直至退场触发，避免提前收臂压缩 tot 导致退场 pop_strict 虚高
        if (rm) {
          targetPose = 16;
        } else if (t < 0.208) {
          targetPose = 15;
        } else if (t < 1.44) {
          targetPose = 16;
          tgtBend = (-0.16 + 0.10 * Math.sin((t - 0.40) * 5.2)) * smoothstep(0.42, 0.66, t) * (1 - smoothstep(1.26, 1.44, t));
        } else {
          targetPose = 17;
          const oscCalm = 1 - smoothstep(2.90, 3.14, t);
          tgtBend = (0.16 + 0.14 * Math.sin((t - 1.65) * 5.6) * oscCalm) * smoothstep(1.62, 1.88, t);
        }
      } else if (eff === 'yawn') {
        poseTag = 'yawn';
        if (rm) {
          targetPose = 19;
        } else if (t < 0.208) {
          targetPose = 18;
        } else if (t < 0.96) {
          targetPose = 19;
          tgtBend = 0.10 * Math.sin(((t - 0.38) * Math.PI * 2) / 0.95) * smoothstep(0.38, 0.54, t);
        } else {
          targetPose = 20;
          tgtBend = -0.08 * Math.sin(((t - 0.96) * Math.PI * 2) / 0.72);
        }
      } else if (eff === 'wake') {
        poseTag = 'wake';
        // 保持完整伸懒腰(22)直至 1880ms 退场再走 22->41(wake_shake)->0，兼顾满幅 tot 与正宗 R4 甩手清醒
        if (rm) {
          targetPose = 22;
        } else if (t < 0.320) {
          targetPose = 21;
          tgtBend = 0.08 * Math.sin(t * 11) * smoothstep(0.16, 0.26, t);
        } else {
          targetPose = 22;
          const endCalm = 1 - smoothstep(1.12, 1.34, t);
          tgtBend = 0.12 * Math.sin(((t - 0.32) * Math.PI * 2) / 0.68) * endCalm;
        }
      } else if (eff === 'doze') {
        poseTag = 'doze';
        if (rm) {
          targetPose = 23;
        } else {
          const cyc = (t / 2.5) % 1;
          const endCalm = 1 - smoothstep(3.55, 3.88, t);
          if (cyc >= 0.68 && cyc < 0.90 && t < 3.45) {
            targetPose = 24;
            tgtBend = 0.06 * Math.sin(((cyc - 0.68) / 0.22) * Math.PI);
          } else {
            targetPose = 23;
            tgtBend = 0.14 * Math.sin(cyc * Math.PI * 2) * smoothstep(0.18, 0.42, t) * endCalm;
          }
        }
      } else if (eff === 'think') {
        poseTag = 'think';
        if (rm) {
          targetPose = 25;
        } else {
          const macro = t % 4.0;
          const endCalm = 1 - smoothstep(3.55, 3.88, macro);
          if (macro >= 2.80 && macro < 3.45) {
            targetPose = 26;
            tgtBend = -0.14 * Math.sin(((macro - 2.80) / 0.65) * Math.PI);
          } else {
            targetPose = 25;
            tgtBend = 0.14 * Math.cos((t * Math.PI * 2) / 2.0) * smoothstep(0.18, 0.42, t) * endCalm;
          }
        }
      } else if (eff === 'tight') {
        poseTag = 'tight';
        targetPose = 27;
        if (!rm) {
          const endCalm = 1 - smoothstep(3.40, 3.76, t % 4.00);
          tgtBend = lerp(-0.14, 0.16 * Math.sin(t * 7.5), endCalm) * smoothstep(0.18, 0.40, t);
          tgtStance = lerp(0.24, 0.26 * (0.5 + 0.5 * Math.sin(t * 6.0)), endCalm) * smoothstep(0.18, 0.40, t);
        }
      } else if (eff === 'empty') {
        poseTag = 'empty';
        targetPose = 28;
        if (!rm) {
          const endCalm = 1 - smoothstep(3.50, 3.85, t % 4.00);
          tgtBend = 0.14 * Math.cos((t * Math.PI * 2) / 2.0) * smoothstep(0.18, 0.42, t) * endCalm;
        }
      } else if (eff === 'peek') {
        poseTag = `peek:${ctx.miniEdge}:${ctx.peeking ? 1 : 0}`;
        const isR = ctx.miniEdge === 'right';
        const dir = isR ? -1 : 1;
        if (rm) {
          targetPose = ctx.peeking ? (isR ? 38 : 35) : (isR ? 36 : 33);
        } else if (ctx.peeking) {
          targetPose = t < 0.208 ? (isR ? 37 : 34) : (isR ? 38 : 35);
          tgtBend = dir * (0.20 + 0.08 * Math.sin((t * Math.PI * 2) / 1.55)) * smoothstep(0.24, 0.52, t);
        } else {
          targetPose = isR ? 36 : 33;
          tgtBend = dir * (0.10 + 0.10 * Math.sin((t * Math.PI * 2) / 1.55)) * smoothstep(0.18, 0.44, t);
        }
      } else {
        poseTag = 'idle';
        targetPose = 0;
        if (!rm && this.idleWarmSince) {
          const idleEl = Math.max(0, (now - this.idleWarmSince) / 1000);
          const warm = smoothstep(0.55, 1.25, idleEl);
          tgtBend = 0.16 * Math.sin((this.elapsed * Math.PI * 2) / 3.2) * warm;
          tgtStance = 0.18 * (0.5 - 0.5 * Math.cos((this.elapsed * Math.PI * 2) / 3.6)) * warm;
        }
      }

      if (poseTag !== this.r5PoseTag) {
        this.r5PoseTag = poseTag;
        this.r5TransAge = 0;
      } else {
        this.r5TransAge = Math.min(2, this.r5TransAge + dt);
      }

      // 2. reducedMotion：零过渡瞬时锁死目标定格 R4 姿态（0.0000% 漂移）
      if (rm) {
        this.r5AfCurPose = targetPose;
        this.r5AfEdge = null;
        this.r5AfWaveHand = 1;
        const sp = AF_POSES[targetPose];
        this.r5AfHeadX = sp[3];
        this.r5AfHeadY = sp[4];
        this.r5AfTorsoBend = tgtBend;
        this.r5AfTorsoCrouch = 0;
        this.r5AfLegStance = 0;
        this.r5AfPropKeypad = targetPose === 32 ? 1 : 0;
        writeAf(
          targetPose, 0, 0, 0,
          sp[0] === 1 ? 1 : 0, sp[0] === 2 ? 1 : 0, sp[1], sp[2],
          1, sp[3], sp[4], tgtBend, 0, 0, this.r5AfPropKeypad,
        );
        return;
      }

      // 3. 图状态机推进（单边三段：Phase 1 → 1 帧 Seam-Kiss 切层 → Phase 2，同步 ParamIdleArmL/R 预旋角 1:1 贴合求解器）
      if (!this.r5AfEdge && this.r5AfCurPose !== targetPose) {
        const nextE = afNextEdge(this.r5AfCurPose, targetPose);
        if (nextE) {
          this.r5AfEdge = {
            e: nextE,
            phase: 1,
            u: 0,
            reversing: false,
            startArmL: nextE.from === 0 ? (this.r4IdleArmL || 0) : 0,
            startArmR: nextE.from === 0 ? (this.r4IdleArmR || 0) : 0,
            d1: afEdgeHalfDur(nextE, false),
            d2: afEdgeHalfDur(nextE, true),
          };
        }
      } else if (this.r5AfEdge && this.r5AfEdge.phase === 1) {
        const nextE = afNextEdge(this.r5AfEdge.e.from, targetPose);
        this.r5AfEdge.reversing = !nextE || nextE.to !== this.r5AfEdge.e.to;
      }

      let outPose = this.r5AfCurPose;
      let outMorph = 0;
      let outEntryId = 0;
      let outEntryT = 0;
      let outHeadX = AF_POSES[outPose][3];
      let outHeadY = AF_POSES[outPose][4];
      let outCrouch = 0;
      let edgeArmL = null;
      let edgeArmR = null;

      const edge = this.r5AfEdge;
      if (edge) {
        const e = edge.e;
        const spA = AF_POSES[e.from];
        const spB = AF_POSES[e.to];
        const midHX = 0.5 * (spA[3] + spB[3]);
        const midHY = 0.5 * (spA[4] + spB[4]);

        if (edge.phase === 1) {
          if (edge.reversing) {
            edge.u = Math.max(0, edge.u - dt / Math.max(0.016, edge.d1));
            const k = trapGentle(edge.u);
            outPose = e.from;
            if (e.from === 0) {
              outEntryId = e.idleEntryId;
              outEntryT = k;
              edgeArmL = lerp(0, e.angL, k);
              edgeArmR = lerp(0, e.angR, k);
            } else {
              outMorph = e.fromSlot * k;
              edgeArmL = 0;
              edgeArmR = 0;
            }
            outHeadX = lerp(spA[3], midHX, k);
            outHeadY = e.crouchFrom > 0 ? 0 : lerp(spA[4], midHY, k);
            outCrouch = e.crouchFrom * k;
            if (edge.u <= 1e-6) {
              this.r5AfEdge = null;
              outMorph = 0; outEntryId = 0; outEntryT = 0;
              outHeadX = spA[3]; outHeadY = spA[4]; outCrouch = 0;
              edgeArmL = 0; edgeArmR = 0;
            }
          } else {
            edge.u = Math.min(1, edge.u + dt / Math.max(0.016, edge.d1));
            const k = trapGentle(edge.u);
            outPose = e.from;
            if (e.from === 0) {
              outEntryId = e.idleEntryId;
              outEntryT = k;
              edgeArmL = lerp(edge.startArmL, e.angL, k);
              edgeArmR = lerp(edge.startArmR, e.angR, k);
            } else {
              outMorph = e.fromSlot * k;
              edgeArmL = 0;
              edgeArmR = 0;
            }
            outHeadX = lerp(spA[3], midHX, k);
            outHeadY = e.crouchFrom > 0 ? 0 : lerp(spA[4], midHY, k);
            outCrouch = e.crouchFrom * k;
            if (edge.u >= 1 - 1e-6) edge.phase = 'swap';
          }
        } else if (edge.phase === 'swap') {
          // 1 帧 Seam-Kiss 精确切层：源/目标两帧在完全相同的汇聚中点交接（领口头位 0.00px 零跳变 + 预旋角精准锁步）
          this.r5AfCurPose = e.to;
          this.r5AfSeamFreeze = true;
          outPose = e.to;
          if (e.to === 0) {
            outEntryId = e.idleEntryId;
            outEntryT = 1;
            edgeArmL = e.angL;
            edgeArmR = e.angR;
          } else {
            outMorph = e.toSlot;
            edgeArmL = 0;
            edgeArmR = 0;
          }
          outHeadX = midHX;
          outHeadY = e.crouchTo > 0 ? 0 : midHY;
          outCrouch = e.crouchTo;
          edge.phase = 2;
          edge.u = 0;
        } else {
          edge.u = Math.min(1, edge.u + dt / Math.max(0.016, edge.d2));
          const k = trapGentle(edge.u);
          outPose = e.to;
          if (e.to === 0) {
            outEntryId = e.idleEntryId;
            outEntryT = 1 - k;
            edgeArmL = lerp(e.angL, 0, k);
            edgeArmR = lerp(e.angR, 0, k);
          } else {
            outMorph = e.toSlot * (1 - k);
            edgeArmL = 0;
            edgeArmR = 0;
          }
          outHeadX = lerp(midHX, spB[3], k);
          outHeadY = e.crouchTo > 0 ? 0 : lerp(midHY, spB[4], k);
          outCrouch = e.crouchTo * (1 - k);
          if (edge.u >= 1 - 1e-6) {
            this.r5AfCurPose = e.to;
            this.r5AfEdge = null;
            outMorph = 0; outEntryId = 0; outEntryT = 0;
            outHeadX = spB[3]; outHeadY = spB[4]; outCrouch = 0;
            edgeArmL = 0; edgeArmR = 0;
          }
        }
      } else {
        outPose = this.r5AfCurPose;
        const sp = AF_POSES[outPose];
        outHeadX = sp[3];
        outHeadY = sp[4];
      }
      this.r5AfEdgeArmL = edgeArmL;
      this.r5AfEdgeArmR = edgeArmR;

      // wave_torso 挥手手型切换（仅定格且非跨边时更新，单步 0↔1↔2，切手帧同步冻结减少像素叠加）
      if (outPose === 2 && !this.r5AfEdge) {
        if (desiredWaveHand !== this.r5AfWaveHand) {
          this.r5AfWaveHand += Math.sign(desiredWaveHand - this.r5AfWaveHand);
          this.r5AfSeamFreeze = true;
        }
      } else if (outPose !== 2) {
        this.r5AfWaveHand = 1;
      }

      const spOut = AF_POSES[outPose];
      const baseVis = spOut[0] === 1 ? 1 : 0;
      const legsVis = spOut[0] === 2 ? 1 : 0;
      const idleLVis = spOut[1];
      const idleRVis = spOut[2];
      // 仅在非冻结帧推进躯干微倾与腿姿（切层冻结帧锁死上一帧值，防止额外位移叠加在切缝上）
      if (!this.r5AfSeamFreeze) {
        const bendTarget = this.r5AfEdge ? 0 : (spOut[0] === 0 ? tgtBend * 0.45 : tgtBend);
        const stanceTarget = this.r5AfEdge || spOut[0] !== 1 ? 0 : tgtStance;
        this.r5AfTorsoBend = slewTo(this.r5AfTorsoBend, bendTarget, 1.35, dt, 0.12);
        this.r5AfLegStance = slewTo(this.r5AfLegStance, stanceTarget, 1.80, dt, 0.12);
      }
      this.r5AfTorsoCrouch = outCrouch;
      this.r5AfHeadX = outHeadX;
      this.r5AfHeadY = outHeadY;

      // ParamPropKeypad：pose 32（work3_flurry）激活期间常亮 1.0（过渡边严守 1.0 零闪烁，定格敲击时 0.90..1.00 轻压手感，冻结帧锁稳）
      if (outPose === 32) {
        if (this.r5AfEdge) {
          this.r5AfPropKeypad = 1;
        } else if (!this.r5AfSeamFreeze) {
          this.r5AfPropKeypad = 0.90 + 0.10 * (0.5 + 0.5 * Math.cos(wt * Math.PI * 2 * 3.2));
        }
      } else {
        this.r5AfPropKeypad = 0;
      }

      writeAf(
        outPose, outMorph, outEntryId, outEntryT,
        baseVis, legsVis, idleLVis, idleRVis,
        this.r5AfWaveHand, outHeadX, outHeadY,
        this.r5AfTorsoBend, outCrouch, this.r5AfLegStance, this.r5AfPropKeypad,
      );
    }

    /** 这个模型能不能被拎着后领悬空晃（pet.json 写了 live2d.hang，模型带 ParamDragPull 和腿的参数）。 */
    _hangs() {
      return Boolean(this.config.hang && this.slots.dragPull && this.slots.legL && this.slots.legR);
    }

    /** 拎起时捏住处要对准的舞台高度 Y（支持模型在 live2d.hang.topY 预留上方摆动余量）。 */
    _hangTop() {
      const ty = this.config?.hang?.topY;
      return Number.isFinite(Number(ty)) ? clamp(Number(ty), 0, 80) : HANG_TOP;
    }

    /**
     * 拎着后领/后背悬空：身体是挂在捏住处下面的单摆，跟着窗口（鼠标）的移动甩、慢慢停；隔一会儿小幅扑腾并蹬两三下腿。
     * dragAt：窗口在屏幕上的位置（换算成舞台单位），没有（预览页）就当拎着不动。
     */
    _stepHang(r, t, dt, dragAt, rm) {
      const cfg = this.config.hang;
      const topY = this._hangTop();
      // 拎起弹性入场（0..0.22s）：首帧纵向轻拉伸 + 上提惯性缓冲，消除站姿到横趴的 1 帧硬切瞬移，
      // 0.22s 后严格落回稳态 (topY - gripY, cfg.scale, pull = 1)
      const k = rm ? 1 : smoothstep(0, 0.14, t);
      const s = 1 + (cfg.scale - 1) * k;
      const liftIn = rm ? 0 : (1 - smoothstep(0, 0.13, t));
      const scoop = rm ? 0 : Math.sin(clamp(t / 0.12, 0, 1) * Math.PI) * (1 - smoothstep(0.08, 0.22, t));
      const rebound = rm ? 0 : (t > 0.10 && t < 0.22 ? Math.sin(((t - 0.10) / 0.12) * Math.PI) : 0);
      const calm = smoothstep(0.45, 0.78, t);
      const fullScale = cfg.scale >= 0.98;
      r.pivotX = this._hangGripX();
      r.pivotY = cfg.gripY;
      r.ty = (topY - cfg.gripY) * k - (fullScale ? 3.5 : 12.0) * liftIn - (fullScale ? 1.5 : 5.0) * scoop + (fullScale ? 1.0 : 2.0) * rebound;
      r.sx = s * (1 - (fullScale ? 0.035 : 0.10) * liftIn - (fullScale ? 0.012 : 0.03) * scoop + (fullScale ? 0.01 : 0.02) * rebound);
      r.sy = s * (1 + (fullScale ? 0.04 : 0.13) * liftIn + (fullScale ? 0.015 : 0.04) * scoop - (fullScale ? 0.01 : 0.025) * rebound);
      r.pull = k;
      r.dragMode = 1;
      r.overrideLook = true;
      r.ay = rm ? -0.18 : lerp(0.08, -0.20, calm);
      r.legL = r.legR = -0.12; // 两腿放松垂着
      r.dragArmL = r.dragArmR = 0;
      if (rm) return;

      // 单摆：摆锤（身体重心）离捏住处 L，周期约 1 秒；空气阻力让拖着走时身体往后拖、停下后荡几下停住
      // FEEL：窗口位移按这个比例喂给单摆（全量的话随手一拖就甩到三十多度，太夸张）；SHOW：显示出来的摆角软上限
      const L = 112 * s, OMEGA = 6.2, G = OMEGA * OMEGA * L, DRAG = 1.5, MAX = 0.75, FEEL = 0.6, SHOW = 0.42;
      const p = dragAt && Number.isFinite(dragAt.x) && Number.isFinite(dragAt.y) ? { x: dragAt.x * FEEL, y: dragAt.y * FEEL } : { x: 0, y: 0 };
      let h = this.hang;
      if (!h) {
        h = this.hang = { px: p.x, py: p.y, bx: p.x, by: p.y + L, vx: 0, vy: 0, rel: 0, next: 0.55 + Math.random() * 0.5, burst: null };
      }
      // 窗口一下跳太远（比如从极简模式拽出来）：整个跟过去，不甩
      if (Math.hypot(p.x - h.px, p.y - h.py) > 160) { h.bx += p.x - h.px; h.by += p.y - h.py; h.px = p.x; h.py = p.y; }
      const pvx = dt > 0 ? (p.x - h.px) / dt : 0, pvy = dt > 0 ? (p.y - h.py) / dt : 0;
      const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
      const hs = dt / steps;
      for (let i = 1; i <= steps; i++) {
        const qx = h.px + (p.x - h.px) * (i / steps), qy = h.py + (p.y - h.py) * (i / steps);
        const ox = h.bx, oy = h.by;
        h.vx += -DRAG * h.vx * hs;
        h.vy += (G - DRAG * h.vy) * hs;
        h.bx += h.vx * hs;
        h.by += h.vy * hs;
        let dx = h.bx - qx, dy = h.by - qy;
        let th = Math.atan2(dx, dy);
        if (th > MAX || th < -MAX) th = clamp(th, -MAX, MAX);
        h.bx = qx + L * Math.sin(th);
        h.by = qy + L * Math.cos(th);
        h.vx = (h.bx - ox) / hs;
        h.vy = (h.by - oy) / hs;
      }
      h.px = p.x; h.py = p.y;
      const th = Math.atan2(h.bx - h.px, h.by - h.py);
      const om = ((h.vx - pvx) * Math.cos(th) - (h.vy - pvy) * Math.sin(th)) / L;

      // 偶尔蹬两三下腿：左右腿交替往上蹬，身体跟着扭一下
      let kickL = 0, kickR = 0, wig = 0;
      if (!h.burst && t >= h.next) h.burst = { at: t, n: 2 + (Math.random() < 0.45 ? 1 : 0), first: Math.random() < 0.5 ? 'L' : 'R' };
      if (h.burst) {
        const KICK = 0.26;
        const u = (t - h.burst.at) / KICK;
        const idx = Math.floor(u);
        if (idx >= h.burst.n) {
          h.burst = null;
          h.next = t + 1.6 + Math.random() * 1.8;
        } else {
          const f = u - idx;
          const leg = (idx % 2 === 0) === (h.burst.first === 'L') ? 'L' : 'R';
          const v = Math.sin(Math.PI * f);
          if (leg === 'L') kickL = v; else kickR = v;
          wig = (leg === 'L' ? 1 : -1) * v;
          if (f < 0.5 && !h.burst[`p${idx}`]) { h.burst[`p${idx}`] = true; h.vx += (leg === 'L' ? -1 : 1) * 26; }
        }
      }

      // 四肢有惯性：身体往一边荡，手脚慢半拍往另一边甩；刚拎起时四肢略微滞后垂落，挣扎爆发时双臂也跟着小幅扑腾
      const thShow = SHOW * Math.tanh(th / SHOW);
      const relTarget = clamp((-thShow * 0.75 - om * 0.05) * (180 / Math.PI) / 16, -0.9, 0.9);
      h.rel = damp(h.rel, relTarget, dt, 0.09);
      const pickupLag = 0.26 * liftIn;
      r.legL = clamp(-0.12 - h.rel + 0.35 * kickL - 0.12 * kickR - pickupLag, -1, 1);
      r.legR = clamp(-0.12 + h.rel + 0.35 * kickR - 0.12 * kickL - pickupLag, -1, 1);
      r.kickL = kickL;
      r.kickR = kickR;
      r.dragArmL = clamp(h.rel * 0.78 + 0.45 * kickL - 0.16 * kickR - pickupLag * 0.85, -1, 1);
      r.dragArmR = clamp(h.rel * 0.78 + 0.45 * kickR - 0.16 * kickL - pickupLag * 0.85, -1, 1);
      // 舞台里 rad > 0 是往左摆（th > 0 是摆锤在右边），显示时软限幅
      r.rad = -SHOW * Math.tanh(th / SHOW) - 0.035 * wig;
      r.cycle = (t / 0.9) % 1;
      // 初抓 0.6s 略惊慌微颤，之后转为无奈认命地懒洋洋偏眼看人；挣扎蹬腿时轻甩头。
      // 双向摆荡重力护头：往回甩（rad < 0，头侧上抬）时强力顺时针反向补偿并下压低头，
      // 往前甩（rad > 0，头侧下垂）时只做适度回正并保持轻度垂头，确保两方向头部都自然低于后背揪起脊线。
      const startleJit = t < DRAG_HOLD_EXPR_S ? 0.20 * Math.sin(t * 22) * (1 - calm) : 0;
      const compZ = this.slots.dragMode
        ? (r.rad < 0 ? clamp(-r.rad * 1.75, 0, 0.76) : clamp(-r.rad * 0.88, -0.34, 0))
        : 0;
      const swingDroop = this.slots.dragMode
        ? (r.rad < 0 ? r.rad * 0.72 : -r.rad * 0.24)
        : 0;
      r.az = clamp(compZ + (this.slots.dragMode ? 0.08 : 0.18) * wig, -0.42, 0.80);
      r.ay = clamp(lerp(0.08, -0.20, calm) + swingDroop, -0.46, 0.18);
      r.ax = h.burst ? 0.24 * wig : (startleJit + 0.22 * calm * Math.sin(t * 0.75));
      r.ex = h.burst ? 0 : lerp(startleJit * 1.3, -0.25 + 0.40 * Math.sin(t * 0.75 + 0.4), calm);
      r.ey = lerp(0.08, -0.18, calm);
    }

    hidesDesk(petDesk) {
      return shouldHideBuiltInDesk(this.config, this.model?.parameters?.ids || [], petDesk, this.hasBackground);
    }

    reset() {
      this.lastAt = 0;
      this.leftDown = this.rightDown = 0;
      this.activeLeftKey = null;
      this.activeRightKey = null;
      this.mouseLeft = this.mouseRight = 0;
      this.mouseActive = this.privacy = 0;
      this.privActive = false;
      this.privPulse = 0;
      this.deskSwapPulse = 0;
      this.ikLeftPos = null;
      this.ikRightPos = null;
      this.ikLeftWrist = 0;
      this.ikRightWrist = 0;
      this.handLTilt = 0;
      this.handRTilt = 0;
      this.rollL = { lastSeq: -1, hist: [] };
      this.rollR = { lastSeq: -1, hist: [] };
      this.gameModeUntil = 0;
      this.homeRowRoll = false;
      this.heldMetaL = null;
      this.heldMetaR = null;
      this.fingerLAt = 0;
      this.fingerRAt = 0;
      this.artHands = { left: createArtHandState(), right: createArtHandState() };
      this._artLastPressedAt = 0;
      this.workModeVal = 0;
      this.onDesk = false;
      this.deskBlend = 0;
      this.deskPose = 0;
      this.deskTarget = 0;
      this.deskTween = null;
      this.deskLeanX = 0;
      this.deskLeanY = 0;
      this.deskLeanRad = 0;
      this.deskLeanNorm = 0;
      this.deskLeanPivotY = 236;
      this.typeEnergy = 0;
      this.keyBounceS = 0;
      this.life = newDeskLife();
      this.coverSince = 0;
      this.peek = 0;
      this.armLForm = 0;
      this.armRForm = 0;
      this.hasStepped = false;
      this.actKey = '';
      this.actSince = 0;
      this.actPose = 0;
      this.actCycle = 0;
      this.actPhase = 0;
      this.actTx = 0;
      this.actTy = 0;
      this.actRad = 0;
      this.actSx = 1;
      this.actSy = 1;
      this.actPivotX = LW * 0.5;
      this.actPivotY = 218.5;
      this.miniEdge = '';
      this.hideGround = false;
      this.peekWaveUntil = 0;
      this.peekWaveCooldownUntil = 0;
      this.peekWaveNextAt = 0;
      this.peekPrevPeeking = false;
      this.peekPrevEdge = '';
      this.peekVariantActive = 'A';
      this.r4ActPose = 0;
      this.r4ActProg = 0;
      this.r4ActBlend = 0;
      this.r4ActStage = 0;
      this.r4VfxPhase = 0;
      this.r4SleepStage = 0;
      this.r4SleepBreath = 0.5;
      this.r4SleepShift = 0;
      this.r4SleepSince = 0;
      this.r4DragStage = 0;
      this.r4DragLandActive = false;
      this.r4DragLandStart = 0;
      this.r4DragLandFrom = null;
      this.r4DragHeadDroop = 0;
      this.r4WorkMode = 0;
      this.r4WorkProg = 0;
      this.r4WorkBlend = 0;
      this.r4WorkSub = 0;
      this.r4WorkSince = 0;
      this.r4PrivProg = 0;
      this.r4PrivStage = 0;
      this.r4StandBodyVis = 1;
      this.r4IdleArmsVis = 1;
      this.r4IdleArmL = 0;
      this.r4IdleArmR = 0;
      this.r4BreathChest = 0.5;
      this.r4Crouch = 0;
      this.actHeadAx = 0; this.actHeadAy = 0; this.actHeadAz = 0;
      this.actHeadEx = 0; this.actHeadEy = 0;
      this.actHeadBx = 0; this.actHeadBy = 0; this.actHeadBz = 0;
      this.actBreath = 0.5;
      this.breathPhaseOffset = 0;
      this.actEyeMul = 1;
      this.idleWarmSince = 0;
      this.idleSince = 0;
      this.idleMicroId = 0;
      this.idleMicroBlend = 0;
      this.idleMicroStart = 0;
      this.idleMicroDur = 0;
      this.idleMicroNextAt = 0;
      this.idleMicroLastId = 0;
      this.idleMicroCount = 0;
      this.physPrevX = 0;
      this.physPrevY = 0;
      this.physPrevVx = 0;
      this.physPrevVy = 0;
      this.physAccelX = 0;
      this.physAccelY = 0;
      this.physGravTilt = 0;
      this.physHasPrev = false;
      this.r5Rig = newR5RigState();
      this.r5PoseTag = '';
      this.r5TransAge = 1;
      this.r5LeadSide = 'L';
      this.r5DragLiftT = 0;
      this.r5DragBridgeRot = 0;
      this.r5DragLandT = 0;
      this.r5DragHoldFrame = false;
      this.r5DragSnap = null;
      this.r5SleepT = 0;
      this.r5SleepRise = 0;
      this.r5SleepBridgeRot = 0;
      this.r5SleepCrouch = 0;
      this.r5BangLift = 0;
      this.r5EyeCloseStyle = 0;
      this.r5AfCurPose = 0;
      this.r5AfEdge = null;
      this.r5AfWaveHand = 1;
      this.r5AfHeadX = 0;
      this.r5AfHeadY = 0;
      this.r5AfSeamFreeze = false;
      this.r5AfTorsoBend = 0;
      this.r5AfTorsoCrouch = 0;
      this.r5AfLegStance = 0;
      this.r5AfEdgeArmL = null;
      this.r5AfEdgeArmR = null;
      this.r5PrevBreath = 0.5;
      this.r5PrevLBaseX = 0;
      this.r5PrevLBaseY = 0;
      this.r5PrevWorkEyeMul = 1;
      this.r5PrevActCycle = 0;
      this.r5PrevActPhase = 0;
      this.r5PrevWorkBeat = 0;
      this.r5PrevWorkAlt = 0;
      this.r5PrevWorkGaze = 0;
      this.r5PrevRadarSweep = 0;
      this.r5PrevVfxPhase = 0;
      this.r5PrevSnapAwakeAmt = 0;
      this.r5AfPropKeypad = 0;
      this.hang = null;
      this.hangExit = null;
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

    _slotMax(slot) {
      const list = this.slots[slot];
      if (!list || !list.length) return 0;
      return this.model.parameters.maximumValues[list[0]];
    }

    _setRaw(slot, val) {
      const list = this.slots[slot];
      if (!list) return;
      const p = this.model.parameters;
      for (const i of list) p.values[i] = clamp(val, p.minimumValues[i], p.maximumValues[i]);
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
      if (dt > 0 || reducedMotion) {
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
      }
      const p = this.model.parameters;
      for (let i = this.exprStack.length - 1; i >= 0; i--) {
        const e = this.exprStack[i];
        if (reducedMotion) {
          e.weight = e.target;
        } else if (dt > 0) {
          if (e.weight < e.target) e.weight = Math.min(1, e.weight + dt / e.fadeIn);
          else if (e.weight > e.target) e.weight = Math.max(0, e.weight - dt / e.fadeOut);
        }
        if (e.weight <= 0.001 && e.target === 0 && (dt > 0 || reducedMotion)) {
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
      if (reducedMotion) { this.motion = null; this.activeMotionKey = ''; return; }
      const map = this.config.motions || {};
      const resolvedState = map[stateKey] ? stateKey : (stateKey === 'workMulti' && map.work ? 'work' : '');
      const desired = actionKey && map[actionKey] ? { key: `act:${actionKey}`, group: map[actionKey], loop: false }
        : resolvedState ? { key: `st:${resolvedState}`, group: map[resolvedState], loop: true }
          : null;
      if (desired) {
        if (desired.key !== this.activeMotionKey) {
          this.activeMotionKey = desired.key;
          if (!this._startMotionGroup(desired.group, desired.loop)) this.motion = null;
        }
      } else {
        // 离开已映射状态后清除不再匹配的循环动作（如 work/idle），避免旧循环动作无限续播
        const hasAutoIdle = Boolean(this.modelJson?.FileReferences?.Motions?.Idle);
        if (hasAutoIdle && stateKey === 'idle' && !actionKey) {
          if (this.activeMotionKey !== 'auto:Idle' || !this.motion) {
            this.activeMotionKey = 'auto:Idle';
            this._startMotionGroup('Idle', true);
          }
        } else if (this.motion || this.activeMotionKey) {
          this.motion = null;
          this.activeMotionKey = '';
        }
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
            this.nextBlinkAt = now + 2400 + Math.random() * 3400 + (this.life?.focus || 0) * 2500;
          }
        }
      }
    }

    /**
     * 桌前“小生活”状态机（只在桌前、未捂眼、无动作、非减弱动效时生效）：
     * - 按键内容小表情：连续退格皱眉、回车点头带一点笑、持续快打眼神专注、长时间不动慢慢犯困；
     * - 视线跟手：眼睛先扫到刚按的键，头随后跟过去，打完一段后抬眼看一下屏幕；
     * - 待机小动作：停手后偶尔手指轮流轻点、挪一下手、伸个小懒腰、看一眼旁边；
     * - 打字节奏：慢打时手抬得高一点，快打时动作小而密。
     */
    _stepDeskLife(now, dt, o) {
      const L = this.life || (this.life = newDeskLife());
      const desk = o.desk;
      const live = Boolean(desk && o.onDesk && !o.covering && !o.reducedMotion && !o.action && !o.sleeping);
      L.live = live;
      const evs = desk ? [desk.lastLeftKey, desk.lastRightKey].filter((e) => e && Number.isFinite(e.seq)) : [];
      if (L.seenSeq < 0 || !live) {
        // 首帧或不在桌前时只记下已有按键，不补播旧反应
        for (const e of evs) L.seenSeq = Math.max(L.seenSeq, e.seq);
        if (L.seenSeq < 0) L.seenSeq = 0;
      }
      if (!live) {
        L.fidget = null;
        L.nextFidgetAt = 0;
        L.keyTimes.length = 0;
        L.bsTimes.length = 0;
        L.frownUntil = 0;
        L.nodAt = -1e9;
        L.gazeAt = -1e9;
        L.gazeXs = null;
        L.nod = 0;
        L.gazeW = 0;
        L.glance = 0;
        L.fingerL = L.fingerR = 0;
        L.headY = L.lookAddX = 0;
        L.eyeMul = 1;
        L.liftScale = 1;
        const k = o.reducedMotion ? 0 : 1;
        L.frown = damp(L.frown, 0, dt, 0.3) * k;
        L.enterSmile = damp(L.enterSmile, 0, dt, 0.3) * k;
        L.focus = damp(L.focus, 0, dt, 0.4) * k;
        L.drowsy = damp(L.drowsy, 0, dt, 0.2) * k;
        L.eyeDart = 0;
        if (!o.onDesk) {
          L.shiftL = { x: 0, y: 0 };
          L.shiftR = { x: 0, y: 0 };
        }
        L.offL = { x: L.shiftL.x, y: L.shiftL.y };
        L.offR = { x: L.shiftR.x, y: L.shiftR.y };
        return;
      }

      // 1) 新按键：节奏、频率、退格/回车、视线目标；任何按键都打断待机小动作并让挪过的手归位
      const fresh = evs.filter((e) => e.seq > L.seenSeq).sort((a, b) => a.seq - b.seq);
      for (const e of fresh) {
        L.seenSeq = e.seq;
        if (L.lastKeyAt) {
          const iv = e.at - L.lastKeyAt;
          if (iv > 15 && iv < 1500) L.intervalEma = lerp(L.intervalEma, clamp(iv, 60, 900), 0.3);
        }
        L.lastKeyAt = Math.max(L.lastKeyAt, e.at);
        L.keyTimes.push(e.at);
        const gOffX = typeof o.petDesk?.offsetX === 'number' && Number.isFinite(o.petDesk.offsetX) ? clamp(o.petDesk.offsetX, -64, 64) : 0;
        const gScale = typeof o.petDesk?.scale === 'number' && Number.isFinite(o.petDesk.scale) ? clamp(o.petDesk.scale, 0.5, 1.25) : 1;
        const rawGx = Number(e.x);
        L.gazeX = Number.isFinite(rawGx) ? (LW * 0.5 + gOffX + (rawGx - LW * 0.5) * gScale) : LW * 0.5;
        L.gazeAt = e.at;
        if (e.key === '⌫' || e.key === 'Del') L.bsTimes.push(e.at);
        else if (e.key === '↵' && e.at - L.nodAt > 450) L.nodAt = e.at;
        L.fidget = null;
        L.nextFidgetAt = 0;
        L.shiftL = { x: 0, y: 0 };
        L.shiftR = { x: 0, y: 0 };
      }
      while (L.keyTimes.length && now - L.keyTimes[0] > 2000) L.keyTimes.shift();
      while (L.bsTimes.length && now - L.bsTimes[0] > 1600) L.bsTimes.shift();
      if (fresh.length) L.burst = clamp(L.keyTimes.length / 6, 0, 1);
      // 只在新的退格到来时续期：删删改改时皱眉，停手 1.2 秒后舒展
      if (fresh.some((e) => e.key === '⌫' || e.key === 'Del') && L.bsTimes.length >= FROWN_BACKSPACES) L.frownUntil = now + 1200;

      const lastInput = Math.max(L.lastKeyAt || 0, Number(desk.lastMouseActiveAt) || 0);
      const idleMs = lastInput ? now - lastInput : 0;
      const busy = Boolean(o.held || desk.mouseLeft || desk.mouseRight);

      // 2) 打字节奏：快打仍保持清晰起落（≥0.72×），慢打抬手更从容（1.45×）
      L.liftScale = lerp(0.72, 1.45, clamp((L.intervalEma - 110) / 270, 0, 1));

      // 3) 小表情
      const rate = L.keyTimes.length / 2;
      const focusOn = rate >= FOCUS_KEYS_PER_SEC;
      L.focus = damp(L.focus, focusOn ? 1 : 0, dt, focusOn ? 0.8 : 0.5);
      const frownOn = now < L.frownUntil;
      L.frown = damp(L.frown, frownOn ? 1 : 0, dt, frownOn ? 0.12 : 0.45);
      const nt = (now - L.nodAt) / 520;
      L.nod = nt >= 0 && nt < 1 ? Math.sin(Math.PI * nt) * (1 - nt * 0.3) : 0;
      L.enterSmile = damp(L.enterSmile, now - L.nodAt < 900 ? 1 : 0, dt, 0.15);
      const drowsyT = busy ? 0 : smoothstep(DROWSY_FROM_MS, DROWSY_FULL_MS, idleMs) * 0.7;
      L.drowsy = damp(L.drowsy, drowsyT, dt, drowsyT > L.drowsy ? 2.5 : 0.15);

      // 4) 视线：刚按的键 → 打完一段抬眼看屏幕。头跟随慢速平均的键位（双手交替快打时停在中间，不左右甩），
      //    只有眼睛快速扫到每个键
      if (L.gazeAt > 0) L.gazeXs = L.gazeXs == null ? L.gazeX : damp(L.gazeXs, L.gazeX, dt, 0.8);
      L.gazeW = o.mouseBusy ? 0 : 1 - smoothstep(LIFE_GAZE_HOLD_MS, LIFE_GAZE_FADE_MS, now - L.gazeAt);
      L.glance = busy || o.mouseBusy ? 0 : L.burst * smoothstep(450, 800, idleMs) * (1 - smoothstep(1700, 2400, idleMs));

      // 5) 待机小动作
      L.fingerL = L.fingerR = 0;
      L.headY = 0;
      L.lookAddX = 0;
      L.eyeMul = 1;
      let fdL = { x: 0, y: 0 }, fdR = { x: 0, y: 0 };
      const canFidget = !busy && !o.mouseBusy && idleMs >= FIDGET_FIRST_MS && L.drowsy < 0.3;
      if (!canFidget) {
        L.fidget = null;
        if (busy || o.mouseBusy || idleMs < FIDGET_FIRST_MS) L.nextFidgetAt = 0;
      } else {
        if (!L.nextFidgetAt) L.nextFidgetAt = now + 200 + Math.random() * 1600;
        if (!L.fidget && now >= L.nextFidgetAt) {
          const sides = [];
          if (o.fingersL) sides.push('L');
          if (o.fingersR) sides.push('R');
          const pool = [];
          if (sides.length) pool.push(['drum', 0.4]);
          pool.push(['shift', 0.25], ['look', 0.2]);
          if (now - L.lastStretchAt > 20000) pool.push(['stretch', 0.15]);
          let r = Math.random() * pool.reduce((acc, it) => acc + it[1], 0);
          let kind = pool[pool.length - 1][0];
          for (const [k, w] of pool) { if ((r -= w) <= 0) { kind = k; break; } }
          const anySide = Math.random() < 0.5 ? 'L' : 'R';
          const side = kind === 'drum' ? sides[Math.floor(Math.random() * sides.length)] : anySide;
          const dur = { drum: 1100, shift: 600, look: 1400, stretch: 1700 }[kind];
          L.fidget = { kind, side, start: now, dur, dir: Math.random() < 0.5 ? -1 : 1, mag: 2.5 + Math.random() * 3 };
          if (kind === 'shift') {
            const sh = { x: L.fidget.dir * L.fidget.mag, y: (Math.random() - 0.5) * 3 };
            if (side === 'L') L.shiftL = sh; else L.shiftR = sh;
          }
          if (kind === 'stretch') L.lastStretchAt = now;
        }
        const f = L.fidget;
        if (f) {
          const u = clamp((now - f.start) / f.dur, 0, 1);
          const bell = Math.sin(Math.PI * u);
          if (f.kind === 'drum') {
            // 小指 → 无名指 → 中指 → 食指，轮两遍；每拍前 60% 按下
            const beat = Math.min(7, Math.floor(u * 8));
            const inBeat = u * 8 - beat;
            const code = inBeat < 0.6 ? [5, 4, 3, 2][beat % 4] : 1;
            const dip = inBeat < 0.6 ? 0.8 : 0;
            if (f.side === 'L') { L.fingerL = code; fdL = { x: 0, y: dip }; } else { L.fingerR = code; fdR = { x: 0, y: dip }; }
          } else if (f.kind === 'look') {
            L.lookAddX = f.dir * 0.55 * bell;
          } else if (f.kind === 'stretch') {
            fdL = { x: -4 * bell, y: -6 * bell };
            fdR = { x: 4 * bell, y: -6 * bell };
            L.fingerL = o.fingersL ? 1 : 0;
            L.fingerR = o.fingersR ? 1 : 0;
            L.headY = 0.35 * bell;
            L.eyeMul = 1 - 0.8 * smoothstep(0.25, 0.5, u) * (1 - smoothstep(0.62, 0.85, u));
          }
          if (u >= 1) {
            L.fidget = null;
            L.nextFidgetAt = now + 2600 + Math.random() * 3400;
          }
        }
      }
      L.offL = { x: L.shiftL.x + fdL.x, y: L.shiftL.y + fdL.y };
      L.offR = { x: L.shiftR.x + fdR.x, y: L.shiftR.y + fdR.y };
    }

    /** 按名字找反应表情：先看 pet.json expressions 的映射/同名表情，再按常见表情名兜底。 */
    _reactionExpression(name) {
      const direct = this._resolveExpression(name);
      if (direct) return direct;
      for (const alt of REACTION_FALLBACK[name] || []) {
        const k = this._resolveExpression(alt);
        if (k) return k;
      }
      return '';
    }

    /** 以给定权重叠加一份 .exp3.json 的参数（与 _syncExpression 的混合规则一致）。 */
    _applyExprParams(data, weight) {
      const p = this.model.parameters;
      const list = Array.isArray(data?.Parameters) ? data.Parameters : [];
      for (const param of list) {
        const idx = this.paramIndex.get(param?.Id);
        if (idx == null) continue;
        const v = Number(param.Value);
        if (!Number.isFinite(v)) continue;
        const blend = param.Blend || 'Add';
        let cur = p.values[idx];
        if (blend === 'Multiply') cur = cur * (1 + (v - 1) * weight);
        else if (blend === 'Overwrite') cur = lerp(cur, v, weight);
        else cur = cur + v * weight;
        p.values[idx] = clamp(cur, p.minimumValues[idx], p.maximumValues[idx]);
      }
    }

    step(now, opts) {
      const {
        desk = null,
        petDesk = null,
        eyeBox = null,
        look = null,
        state = 'idle',
        action = '',
        mood = 'ok',
        phase = '',
        tasks = 0,
        subagents = 0,
        nervous,
        actionSerial = 0,
        miniEdge = '',
        peeking = false,
        peekVariant = 'auto',
        reducedMotion = false,
        clipAlignBreath = null,
        clipSnapBreath = false,
        clipHoldEyeOpen = false,
      } = opts || {};

      const isPeeking = Boolean(peeking);
      const dt = this.lastAt ? clamp((now - this.lastAt) / 1000, 0.001, 0.05) : 0.016;
      this.lastAt = now;
      if (!reducedMotion) this.elapsed += dt;

      const p = this.model.parameters;
      for (let i = 0; i < p.count; i++) p.values[i] = p.defaultValues[i];

      const onDesk = Boolean(desk);
      this.onDesk = onDesk;
      this.miniEdge = miniEdge || '';
      this.hideGround = Boolean(this.miniEdge);
      const isR4 = this._isR4Rig();
      const isR5Artic = this._isR5ArticRig();
      const isR5ArmFix = this._isR5ArmFixRig();
      const isR5Drag = this._isR5DragRig();
      const isR5Sleep = this._isR5SleepRig();
      const hasSleepStage = Boolean(this.slots.sleepStage);
      const hasWorkBlend = Boolean(this.slots.workBlend);
      const hasDragStage = Boolean(this.slots.dragStage);
      const hasPrivStage = Boolean(this.slots.privacyStage);
      const deskTarget = onDesk ? 1 : 0;
      const sleeping = (!action && (state === 'sleep' || state === 'doze')) || action === 'flop' || action === 'yawn';
      const deepSleep = !onDesk && (action === 'flop' || (!action && state === 'sleep'));
      const isMultiWork = state === 'work' && phase !== 'thinking' && (Number(tasks) > 1 || Number(subagents) > 0);
      const isSingleWork = state === 'work' && phase !== 'thinking' && !isMultiWork;
      const sideMini = miniEdge === 'left' || miniEdge === 'right';
      const fullWorkActive = !onDesk && !action && !sideMini && (isMultiWork || isSingleWork);
      const nextFullEff = this._resolveFullActionEff({
        onDesk, deepSleep, fullWorkActive, action, state, mood, phase, nervous, miniEdge,
      });
      // 离开桌前进入任何全身动作（poke/startle/wave/celebrate/dizzy/drag/land/lookaround/restock 等）、
      // 全身工作（work1/work2）、深睡或极简贴边时，首帧同步退出 1.38× 桌前放大机位，彻底消除滞留裁腿/裁拳/压制起跳
      const snapOutOfDesk = !onDesk && (
        deepSleep
        || fullWorkActive
        || Boolean(miniEdge)
        || Boolean(action)
        || nextFullEff !== 'idle'
      );
      let deskLeadLean = 0;
      if (!this.hasStepped || reducedMotion || snapOutOfDesk) {
        this.deskBlend = deskTarget;
        this.deskTween = null;
        this.hasStepped = true;
      } else {
        // R3 保持原 220/280ms 缓动；R4 入桌采用两段式；R5 采用 520ms 缓平台缩放（斜率 <= 1.22，换身点降速至 ~0.38×）
        if (deskTarget !== this.deskTarget) {
          const span = Math.abs(deskTarget - this.deskBlend);
          const full = isR5Artic
            ? (deskTarget ? DESK_IN_R5_MS : DESK_OUT_R5_MS)
            : (isR4 ? (deskTarget ? DESK_IN_R4_MS : DESK_OUT_R4_MS) : (deskTarget ? DESK_IN_MS : DESK_OUT_MS));
          const leadMs = !isR5Artic && isR4 && deskTarget === 1 && this.deskBlend < 0.25 ? Math.round(DESK_IN_LEAD_MS * span) : 0;
          this.deskTween = span > 0.001
            ? { from: this.deskBlend, to: deskTarget, start: now, dur: Math.max(60, full * span), leadMs }
            : null;
        }
        if (this.deskTween) {
          const elMs = Math.max(0, now - this.deskTween.start);
          const leadMs = this.deskTween.leadMs || 0;
          if (isR5Artic) {
            const u = clamp(elMs / Math.max(1, this.deskTween.dur), 0, 1);
            this.deskBlend = this.deskTween.to >= this.deskTween.from
              ? lerp(this.deskTween.from, this.deskTween.to, evalDeskZoomR5(u))
              : lerp(this.deskTween.to, this.deskTween.from, evalDeskZoomR5(1 - u));
            if (u >= 1) { this.deskBlend = this.deskTween.to; this.deskTween = null; }
          } else if (leadMs > 0 && elMs < leadMs) {
            const lu = clamp(elMs / leadMs, 0, 1);
            deskLeadLean = Math.sin(lu * Math.PI * 0.5);
            this.deskBlend = lerp(this.deskTween.from, this.deskTween.to, 0.04 * easeInOutCubic(lu));
          } else {
            const zoomDur = Math.max(1, this.deskTween.dur - leadMs);
            const u = clamp((elMs - leadMs) / zoomDur, 0, 1);
            const baseFrom = leadMs > 0 ? lerp(this.deskTween.from, this.deskTween.to, 0.04) : this.deskTween.from;
            deskLeadLean = leadMs > 0 ? (1 - smoothstep(0, 0.35, u)) : 0;
            this.deskBlend = lerp(baseFrom, this.deskTween.to, easeInOutCubic(u));
            if (u >= 1) { this.deskBlend = this.deskTween.to; this.deskTween = null; }
          }
        } else {
          this.deskBlend = deskTarget;
        }
      }
      this.deskTarget = deskTarget;
      const covering = Boolean(desk?.covering);
      if (covering) {
        if (!this.coverSince) this.coverSince = now;
      } else {
        this.coverSince = 0;
      }

      const heldLeftItems = [], heldRightItems = [];
      const heldModsL = [], heldModsR = [];
      if (!covering && desk?.heldKeys?.size) {
        for (const item of desk.heldKeys.values()) {
          if (item?.hand === 'left') heldLeftItems.push(item);
          else if (item?.hand === 'right') heldRightItems.push(item);
          if (isPinkyModifier(item)) (item.hand === 'right' ? heldModsR : heldModsL).push(item);
        }
        heldLeftItems.sort((a, b) => (b.at || 0) - (a.at || 0));
        heldRightItems.sort((a, b) => (b.at || 0) - (a.at || 0));
      }
      const heldLeftItem = heldLeftItems[0] || null;
      const heldRightItem = heldRightItems[0] || null;
      const lastLeft = !covering && desk ? (desk.lastLeftKey || desk.leftTap) : null;
      const lastRight = !covering && desk ? (desk.lastRightKey || desk.rightTap) : null;
      const dtTapL = lastLeft ? now - lastLeft.at : 99999;
      const dtTapR = lastRight ? now - lastRight.at : 99999;
      const hasIkL = Boolean(this.config.armIk?.left);
      const hasIkR = Boolean(this.config.armIk?.right);

      // 记录真实物理长按的起止，防止 Windows Raw Input (h:1 + keyup) 松手后跌进 dtTap 重复敲击或乱弹
      const trackHeldRelease = (meta, items) => {
        if (items.length > 0) {
          const newest = items[0];
          return { active: true, downAt: meta?.active ? meta.downAt : (newest.at || now), lastAt: newest.at || now, upAt: 0, heldDur: 0 };
        }
        if (meta?.active) {
          const heldDur = Math.max(0, now - (meta.downAt || now));
          return { active: false, downAt: meta.downAt || now, lastAt: meta.lastAt || now, upAt: now, heldDur };
        }
        return meta || null;
      };
      this.heldMetaL = trackHeldRelease(this.heldMetaL, heldLeftItems);
      this.heldMetaR = trackHeldRelease(this.heldMetaR, heldRightItems);

      // 鼠标在画面左侧（desk.mouseSide = 'left'）时由画面左手握鼠标，其余逻辑左右对调；同步可选 mouseOffsetX 微调
      if (desk && petDesk) {
        desk.mouseOffsetX = typeof petDesk.mouseOffsetX === 'number' && Number.isFinite(petDesk.mouseOffsetX)
          ? clamp(petDesk.mouseOffsetX, -36, 36)
          : 0;
      }
      const mouseOnLeft = Boolean(desk && desk.mouseSide === 'left');
      const rawMouseRecent = Boolean(!covering && desk && (
        desk.mouseLeft || desk.mouseRight || (now - desk.lastMouseActiveAt < MOUSE_IDLE_MS)
      ));
      // F/D、S/D 等打字滚奏也会短暂叠键。无鼠标时以方向组合或持续移动识别游戏手位。
      if (reducedMotion || covering || !onDesk) {
        this.gameModeUntil = 0;
        this.homeRowRoll = false;
      } else {
        const rightHasGameHeld = heldRightItems.some((it) => GAME_WASD_KEYS.has(it.key));
        const rightGameMulti = heldRightItems.some(it => it.key === 'W')
          && heldRightItems.some(it => it.key === 'A' || it.key === 'D' || isPinkyModifier(it));
        // 同一组叠键松到最后一指仍沿用盲打，避免长按的 D 在松开 F 时突然从中指换到食指。
        const homeRowRoll = !rawMouseRecent && heldRightItems.length > 0
          && heldRightItems.every(it => it.row === 1 && it.col <= 3)
          && (heldRightItems.length > 1 || this.homeRowRoll);
        this.homeRowRoll = homeRowRoll;
        const rightMoveLong = heldRightItems.some((it) => GAME_MOVE_KEYS.has(it.key) && now - (it.at || now) >= 200);
        const rightRecentGameTap = Boolean(lastRight && dtTapR < 420 && GAME_WASD_KEYS.has(lastRight.key));
        if (homeRowRoll) {
          this.gameModeUntil = 0;
        } else if ((rawMouseRecent && (rightHasGameHeld || rightRecentGameTap)) || rightGameMulti || rightMoveLong) {
          this.gameModeUntil = Math.max(this.gameModeUntil || 0, now + GAME_MODE_HOLD_MS);
        } else if (
          !rawMouseRecent && heldRightItems.length === 0
          && lastLeft && dtTapL < 220 && Number(lastLeft.col) >= 5
        ) {
          // 用户切回正常双手盲打右半区字母时立即退出游戏指法
          this.gameModeUntil = 0;
        }
      }
      const gameModeR = !reducedMotion && !covering && now < (this.gameModeUntil || 0);
      const effMouseIdleMs = gameModeR ? GAME_MOUSE_IDLE_MS : MOUSE_IDLE_MS;

      const justReleasedLongL = Boolean(this.heldMetaL && !this.heldMetaL.active && lastLeft && this.heldMetaL.upAt >= lastLeft.at && this.heldMetaL.heldDur >= 100);
      const justReleasedLongR = Boolean(this.heldMetaR && !this.heldMetaR.active && lastRight && this.heldMetaR.upAt >= lastRight.at && this.heldMetaR.heldDur >= 100);
      const tapHoldWinL = this.heldMetaL && !this.heldMetaL.active && lastLeft && this.heldMetaL.upAt >= lastLeft.at ? 95 : (TAP_MS + 12);
      const tapHoldWinR = this.heldMetaR && !this.heldMetaR.active && lastRight && this.heldMetaR.upAt >= lastRight.at ? 95 : (TAP_MS + 12);

      const typingLeft = Boolean(!covering && desk && (
        Boolean(heldLeftItem) ||
        (!justReleasedLongL && (hasIkL ? (dtTapL < tapHoldWinL) : (desk.leftTap && now - desk.leftTap.at < TAP_MS)))
      ));
      const typingRight = Boolean(!covering && desk && (
        Boolean(heldRightItem) ||
        (!justReleasedLongR && (hasIkR ? (dtTapR < tapHoldWinR) : (desk.rightTap && now - desk.rightTap.at < TAP_MS)))
      ));
      const recentCut = reducedMotion ? (TAP_MS + 12) : (TAP_MS + 200);
      const recentRightKey = Boolean(!justReleasedLongR && lastRight && dtTapR < recentCut);
      const recentLeftKey = Boolean(!justReleasedLongL && lastLeft && dtTapL < recentCut);
      const mouseHandTyping = mouseOnLeft ? (typingLeft || recentLeftKey) : (typingRight || recentRightKey);
      const wantMouseActive = Boolean(!covering && desk && !mouseHandTyping && (
        desk.mouseLeft || desk.mouseRight || (now - desk.lastMouseActiveAt < effMouseIdleMs)
      ));
      const mouseClicking = Boolean(wantMouseActive && (desk?.mouseLeft || desk?.mouseRight));
      const rightFingerTap = typingRight || Boolean(!mouseOnLeft && hasIkR && mouseClicking);
      const leftFingerTap = typingLeft || Boolean(mouseOnLeft && hasIkL && mouseClicking);
      this._stepDeskLife(now, dt, {
        desk, petDesk, onDesk, covering, action, sleeping, reducedMotion,
        mouseBusy: wantMouseActive,
        held: Boolean(heldLeftItem || heldRightItem),
        fingersL: Boolean(this.config.armIk?.left?.fingers?.index),
        fingersR: Boolean(this.config.armIk?.right?.fingers?.index),
      });
      const life = this.life;

      // 目标凝视：ctl.look 约在 [-2, 2] × [-1.5, 1.5]
      let targetLX = 0, targetLY = 0;
      let workEyeMul = 1;
      if (sleeping) {
        targetLX = 0; targetLY = isR4 ? -0.10 : -0.35;
      } else if (covering) {
        targetLX = 0; targetLY = isR5Artic ? -0.08 : -0.15;
      } else if ((fullWorkActive || (hasWorkBlend && this.r4WorkBlend >= 0.50)) && !reducedMotion) {
        const wMulti = fullWorkActive ? isMultiWork : (this.r4WorkMode === 2);
        const wt = this.r4WorkSince ? Math.max(0, (now - this.r4WorkSince) / 1000) : 0;
        const wgW = isR5ArmFix
          ? (fullWorkActive ? smoothstep(0.08, 0.38, wt) : 0)
          : (isR5Artic ? (fullWorkActive ? 1 : 0) : (hasWorkBlend ? smoothstep(0.48, 0.85, this.r4WorkBlend) : 1));
        if (this.slots.workGaze && !this.slots.actPose) {
          targetLX = 0;
          targetLY = 0;
        } else if (isR5ArmFix && wMulti) {
          // 与 work3 敲键盘(32) ↔ 指左屏(41) ↔ 敲键盘(32) ↔ 指右屏(43) ↔ 敲键盘(32) 严格同步视线
          const wu = wt % 4.00;
          if (wu < 0.48) { targetLX = 0.12 * Math.sin(wu * 10) * wgW; targetLY = -0.14 * wgW; }
          else if (wu < 1.16) { targetLX = -0.52 * wgW; targetLY = 0.08 * wgW; }
          else if (wu < 1.64) { targetLX = 0.22 * Math.sin((wu - 1.16) * 10) * wgW; targetLY = -0.14 * wgW; }
          else if (wu < 2.32) { targetLX = 0.52 * wgW; targetLY = 0.08 * wgW; }
          else if (wu < 3.45) { targetLX = 0.36 * Math.sin(((wu - 2.32) * Math.PI * 2) / 0.55) * wgW; targetLY = -0.10 * wgW; workEyeMul = wu >= 3.12 && wu < 3.32 ? 0.2 : 1; }
          else { targetLX = -0.22 * wgW; targetLY = -0.14 * wgW; }
        } else if (isR5Artic && wMulti) {
          const wu = wt % 4.00;
          if (wu < 0.90) { targetLX = -0.52 * wgW; targetLY = 0.06 * wgW; }
          else if (wu < 1.80) { targetLX = 0.52 * wgW; targetLY = 0.06 * wgW; }
          else if (wu < 2.80) { targetLX = 0.44 * Math.sin(((wu - 1.80) * Math.PI * 2) / 0.50) * wgW; targetLY = -0.08 * wgW; }
          else if (wu < 3.45) { targetLX = -0.12 * wgW; targetLY = -0.06 * wgW; workEyeMul = wu < 3.20 ? 0.15 : 1; }
          else { targetLX = -0.22 * wgW; targetLY = -0.10 * wgW; }
        } else if (isR5Artic) {
          const wu = wt % 4.00;
          if (wu < 0.95) { targetLX = ((isR5ArmFix ? -0.18 : 0) + 0.14 * Math.sin(wu * 5)) * wgW; targetLY = (isR5ArmFix ? -0.22 : -0.16) * wgW; }
          else if (wu < 1.45) { targetLX = 0; targetLY = (0.20 + 0.08 * Math.sin((wu - 0.95) * 12)) * wgW; }
          else if (wu < 2.35) { targetLX = 0.16 * Math.sin(wu * 8) * wgW; targetLY = -0.18 * wgW; }
          else if (wu < 3.10) { targetLX = 0.14 * wgW; targetLY = 0.06 * wgW; workEyeMul = wu < 2.75 ? 0.2 : 1; }
          else if (isR5ArmFix) { targetLX = 0.20 * wgW; targetLY = -0.24 * wgW; }
          else { targetLX = 0; targetLY = -0.14 * wgW; }
        } else if (wMulti) {
          targetLX = Math.sin(this.elapsed * 1.25) * 0.28 * wgW;
          targetLY = (-0.12 + Math.sin(this.elapsed * 2.5) * 0.05) * wgW;
        } else {
          targetLX = Math.sin(this.elapsed * 1.5) * 0.14 * wgW;
          targetLY = (isR4 ? -0.22 : -0.34) * wgW;
        }
      } else if (look) {
        targetLX = clamp((Number(look.x) || 0) / 2, -1, 1);
        targetLY = clamp(-(Number(look.y) || 0) / 1.5, -1, 1); // Live2D +Y 朝上
        if (typingLeft || typingRight) targetLY = clamp(targetLY - 0.16, -1, 1);
      }
      let keyGazeX = 0;
      if (life.live) {
        // 视线跟手：眼睛扫到刚按的键，头跟随平均键位；打完一段后抬眼看一下屏幕；待机时偶尔瞄一眼旁边
        if (life.gazeW > 0.001) {
          keyGazeX = clamp((life.gazeX - LW * 0.5) / 95, -0.62, 0.62);
          const headGazeX = clamp(((life.gazeXs ?? life.gazeX) - LW * 0.5) / 95, -0.62, 0.62);
          targetLX = lerp(targetLX, headGazeX, 0.6 * life.gazeW);
          targetLY = lerp(targetLY, -0.45, 0.55 * life.gazeW);
        }
        if (life.glance > 0.001) {
          targetLX = lerp(targetLX, 0, 0.5 * life.glance);
          targetLY = clamp(targetLY + 0.42 * life.glance, -1, 1);
        }
        targetLX = clamp(targetLX + life.lookAddX, -1, 1);
        targetLY = clamp(targetLY - life.drowsy * 0.3, -1, 1);
      }

      const prevPrivActive = Boolean(this.privActive);
      const prevLookX = this.lookX;
      const prevLookY = this.lookY;
      const targetPriv = covering ? 1 : 0;
      if (reducedMotion) {
        this.lookX = targetLX * 0.35;
        this.lookY = targetLY * 0.35;
        this.leftDown = leftFingerTap ? 1 : 0;
        this.rightDown = rightFingerTap ? 1 : 0;
        this.mouseLeft = desk?.mouseLeft ? 1 : 0;
        this.mouseRight = desk?.mouseRight ? 1 : 0;
        this.mouseActive = wantMouseActive ? 1 : 0;
        this.privacy = targetPriv;
        this.r4PrivProg = covering ? 1 : 0;
        this.r4PrivStage = covering ? 3 : 0;
        this.privPulse = 0;
      } else {
        this.lookX = damp(this.lookX, targetLX, dt, 0.085);
        this.lookY = damp(this.lookY, targetLY, dt, 0.085);
        // 眼睛比头快一步扫到键位
        life.eyeDart = life.live ? damp(life.eyeDart || 0, clamp((keyGazeX - this.lookX) * life.gazeW * 0.8, -0.35, 0.35), dt, 0.035) : 0;
        this.leftDown = damp(this.leftDown, leftFingerTap ? 1 : 0, dt, leftFingerTap ? (hasIkL ? 0.010 : 0.018) : (hasIkL ? 0.028 : 0.055));
        this.rightDown = damp(this.rightDown, rightFingerTap ? 1 : 0, dt, rightFingerTap ? (hasIkR ? 0.010 : 0.018) : (hasIkR ? 0.028 : 0.055));
        this.mouseLeft = damp(this.mouseLeft, desk?.mouseLeft ? 1 : 0, dt, desk?.mouseLeft ? 0.014 : 0.045);
        this.mouseRight = damp(this.mouseRight, desk?.mouseRight ? 1 : 0, dt, desk?.mouseRight ? 0.014 : 0.045);
        const mouseTau = isR5Artic && covering && !wantMouseActive ? 0.14 : 0.065;
        this.mouseActive = damp(this.mouseActive, wantMouseActive ? 1 : 0, dt, mouseTau);
        if (hasPrivStage && isR5Artic) {
          // R5 Stage 2 桌前捂眼错拍连续滑入（#182）：1120ms 温和梯形 0↔3 + 双切点避缝 [0.50, 1.05]，彻底消除 4 臂重叠/无臂断层/32ms 超标
          const privStep = dt / 1.12;
          if (covering) this.r4PrivProg = Math.min(1, this.r4PrivProg + privStep);
          else this.r4PrivProg = Math.max(0, this.r4PrivProg - privStep);
          const rawPriv = 3 * trapGentle(this.r4PrivProg);
          this.r4PrivStage = this.r4PrivProg <= 0.001 ? 0
            : (this.r4PrivProg >= 0.999 ? 3 : clearSeam(rawPriv, SEAMS_PRIV_R5, 0.015));
          this.privacy = this.r4PrivStage / 3;
        } else if (hasPrivStage) {
          // R4 捂眼 260ms 三次缓动 0↔3 + clearSeam，首帧平滑预抬手、0.50/1.50/2.50 干脆零重影切换
          const privStep = dt / 0.26;
          if (covering) this.r4PrivProg = Math.min(1, this.r4PrivProg + privStep);
          else this.r4PrivProg = Math.max(0, this.r4PrivProg - privStep);
          const rawPriv = 3 * easeInOutCubic(this.r4PrivProg);
          this.r4PrivStage = this.r4PrivProg <= 0.001 ? 0
            : (this.r4PrivProg >= 0.999 ? 3 : clearSeam(rawPriv, SEAMS_PRIV));
          this.privacy = this.r4PrivStage / 3;
        } else {
          // R3 兼容：捂眼进入/退出采用约 80ms 干脆进度 + privacyParamOf 跳过 [0.35..0.65] 重影带
          const privStep = dt / (this.coverArms ? (covering ? COVER_MS : UNCOVER_MS) / 1000 : 0.08);
          // 还没坐到桌前就要捂眼：直接以捂眼的样子入座
          if (this.coverArms && covering && (this.deskPose || 0) < 0.5) this.privacy = 1;
          else if (targetPriv > this.privacy) this.privacy = Math.min(targetPriv, this.privacy + privStep);
          else if (targetPriv < this.privacy) this.privacy = Math.max(targetPriv, this.privacy - privStep);
        }
        // 有抬手过程的，身体随手起落平滑下压；直接换图的在切换那一刻压一下
        const pulse = this.coverArms ? (covering ? 0.8 : -0.5) * Math.sin(Math.PI * this.privacy) : 0;
        this.privPulse = isR5Artic ? 0 : damp(this.privPulse || 0, pulse, dt, 0.055);
      }
      const privParam = hasPrivStage ? this.privacy : privacyParamOf(this.privacy);
      const privActiveL = hasPrivStage ? (this.r4PrivStage >= 0.50) : (privParam >= 0.5);
      const privActiveR = hasPrivStage ? (this.r4PrivStage >= (isR5Artic ? 1.05 : 0.50)) : (privParam >= 0.5);
      const privActive = privActiveL;
      if (!this.coverArms && !isR5Artic && !reducedMotion && onDesk && privActive !== prevPrivActive) {
        this.privPulse = privActive ? 1 : -0.7;
      }
      if (!onDesk) this.privPulse = 0;
      this.privActive = privActive;

      if (this.hasLeftKeys || this.hasRightKeys) {
        const ov = !covering && desk
          ? resolveBongoOverlays(desk, now, this.leftKeyMap, this.rightKeyMap)
          : { left: null, right: null };
        this.activeLeftKey = ov.left;
        this.activeRightKey = ov.right;
      } else {
        this.activeLeftKey = null;
        this.activeRightKey = null;
      }
      if (this.hasLeftKeys) this.leftDown = this.activeLeftKey ? 1 : 0;
      if (this.hasRightKeys) this.rightDown = this.activeRightKey ? 1 : 0;

      // 鼠标归一化坐标（[-1, 1]，Live2D +Y 向上；带 ParamMouseActive 的模型在未握鼠时归零防漂移）
      const rawMx = desk ? clamp((Number(desk.smx ?? desk.mx ?? 0.5) - 0.5) * 2, -1, 1) : 0;
      const rawMy = desk ? clamp((0.5 - Number(desk.smy ?? desk.my ?? 0.5)) * 2, -1, 1) : 0;
      const mouseGate = this.slots.mouseActive ? this.mouseActive : 1;
      const gatedMx = rawMx * mouseGate;
      const gatedMy = rawMy * mouseGate;
      this.mouseX = reducedMotion ? gatedMx : damp(this.mouseX, gatedMx, dt, 0.045);
      this.mouseY = reducedMotion ? gatedMy : damp(this.mouseY, gatedMy, dt, 0.045);

      // 左右手连续键位归一化坐标（覆盖完整 60% 键盘 X=42..198, Y=180..208；reducedMotion 跳过回撤滞留保证 0% 漂移）
      const pawHoldL = reducedMotion ? (TAP_MS + 12) : 500;
      const pawHoldR = reducedMotion ? (TAP_MS + 12) : 420;
      if (desk?.leftPaw) {
        const srcLx = heldLeftItem ? (heldLeftItem.kx ?? heldLeftItem.x) : (dtTapL < pawHoldL && lastLeft ? lastLeft.x : desk.leftPaw.x);
        const srcLy = heldLeftItem ? (heldLeftItem.ky ?? heldLeftItem.y) : (dtTapL < pawHoldL && lastLeft ? lastLeft.y : desk.leftPaw.y);
        const lx = clamp((srcLx - 88) / 46, -1, 1);
        const ly = clamp((192 - srcLy) / 14, -1, 1);
        this.leftX = reducedMotion ? lx : damp(this.leftX, lx, dt, 0.032);
        this.leftY = reducedMotion ? ly : damp(this.leftY, ly, dt, 0.032);
      }
      if (desk?.rightPaw) {
        const srcRx = heldRightItem ? (heldRightItem.kx ?? heldRightItem.x) : (dtTapR < pawHoldR && lastRight ? lastRight.x : desk.rightPaw.x);
        const srcRy = heldRightItem ? (heldRightItem.ky ?? heldRightItem.y) : (dtTapR < pawHoldR && lastRight ? lastRight.y : desk.rightPaw.y);
        const rx = clamp((srcRx - 160) / 40, -1, 1);
        const ry = clamp((192 - srcRy) / 14, -1, 1);
        this.rightX = reducedMotion ? rx : damp(this.rightX, rx, dt, 0.032);
        this.rightY = reducedMotion ? ry : damp(this.rightY, ry, dt, 0.032);
      }

      // 动作曲线先叠加（允许头眼与键鼠输入自然覆盖交互细节）
      const pickExpr = (...keys) => keys.find((k) => k && this._resolveExpression(k)) || keys[0] || '';
      const actionExpr = action === 'flop' ? pickExpr('flop', 'sleep')
        : action === 'restock' ? pickExpr('restock', 'celebrate')
          : action;
      const exprState = covering
        ? 'privacy'
        : (actionExpr
          || (Boolean(miniEdge) && isPeeking && !sleeping ? pickExpr('peek', 'wave', 'Smile') : '')
          || (state === 'work' && phase === 'thinking' ? 'think'
            : (isMultiWork ? 'workMulti'
              : (mood === 'empty' ? 'empty'
                : (mood === 'tight' && nervous !== false ? 'tight' : state)))));
      this._stepMotion(action, exprState, dt, reducedMotion);

      // v4.5 R5/R4 连续睡眠/趴下阶段（R5: 0..4 + ParamSleepRise + ParamSleepBridgeRot；R4: 0..3）
      if (isR5Sleep) {
        const wantSleep = deepSleep && action !== 'drag';
        if (onDesk || action === 'drag') {
          this.r5SleepT = 0;
          this.r4SleepStage = 0;
          this.r5SleepRise = 0;
          this.r5SleepBridgeRot = 0;
          this.r5SleepCrouch = 0;
          this.r4SleepBreath = 0.5;
          this.r4SleepShift = 0;
          this.r4SleepSince = 0;
        } else {
          this._stepSleepR5(now, dt, wantSleep, reducedMotion);
        }
      } else if (hasSleepStage) {
        const wantSleep = deepSleep && action !== 'drag';
        if (reducedMotion || onDesk || action === 'drag') {
          this.r4SleepStage = wantSleep ? 3 : 0;
          this.r4SleepBreath = 0.5;
          this.r4SleepShift = 0;
          this.r4SleepSince = wantSleep ? now : 0;
        } else {
          const slpRate = 3 / 0.60; // 0.60s 走完全程 0↔3，每段给足 >=6 帧预蜷缩形变再干脆跨缝切换
          if (wantSleep) this.r4SleepStage = Math.min(3, this.r4SleepStage + dt * slpRate);
          else this.r4SleepStage = Math.max(0, this.r4SleepStage - dt * slpRate);
          if (this.r4SleepStage >= 2.2) {
            if (!this.r4SleepSince) this.r4SleepSince = now;
            const st = Math.max(0, (now - this.r4SleepSince) / 1000);
            this.r4SleepBreath = 0.5 - 0.5 * Math.cos((st * Math.PI * 2) / 1.9);
            // 首次轻蹭翻身落在 st∈[0.16, 1.16]（让 flop 1120..1780ms 稳定达标，并在 4080/4480ms 退场窗保持平静）
            const nu = st % 3.8;
            this.r4SleepShift = nu >= 0.16 && nu <= 1.16 ? Math.sin(((nu - 0.16) / 1.0) * Math.PI) : 0;
          } else {
            if (this.r4SleepStage < 1.0) this.r4SleepSince = 0;
            this.r4SleepBreath = damp(this.r4SleepBreath, 0.5, dt, 0.08);
            this.r4SleepShift = damp(this.r4SleepShift, 0, dt, 0.08);
          }
        }
      } else {
        this.r4SleepStage = deepSleep ? 3 : 0;
      }

      // 全身原生动作状态机（ParamActPose / ParamActCycle / ParamActPhase + R4/R5 Blend/Stage/Vfx/DragStage）
      const prevActTx = this.actTx;
      const prevActTy = this.actTy;
      const prevActRad = this.actRad;
      const prevR4ActPose = this.r4ActPose;
      const prevR4ActProg = this.r4ActProg;
      const prevR4ActBlend = this.r4ActBlend;
      const prevR4ActStage = this.r4ActStage;
      const prevR4WorkMode = this.r4WorkMode;
      const prevR4WorkProg = this.r4WorkProg;
      const prevR4WorkBlend = this.r4WorkBlend;
      const prevR4WorkSub = this.r4WorkSub;
      const prevR4VfxPhase = this.r4VfxPhase;
      const fullAct = this._stepFullAction(now, dt, {
        onDesk, deepSleep: deepSleep || (hasSleepStage && (this.r4SleepStage > 0.001 || this.r5SleepT > 0.001) && action !== 'drag'),
        fullWorkActive, workStillExiting: hasWorkBlend && this.r4WorkBlend > 0.001,
        action, actionSerial, state, mood, phase, nervous, miniEdge, peeking: isPeeking, peekVariant, reducedMotion, dragAt: opts.dragAt,
      });
      const outDragStage = hasDragStage
        ? (isR5Drag ? this.r4DragStage : (this.r4DragStage <= 0.001 || this.r4DragStage >= 4.999 ? this.r4DragStage : clearSeam(this.r4DragStage, SEAMS_DRAG)))
        : 0;
      const outSleepStage = hasSleepStage
        ? (isR5Sleep ? this.r4SleepStage : (this.r4SleepStage <= 0.001 ? 0 : (this.r4SleepStage >= 2.999 ? 3 : clearSeam(this.r4SleepStage, SEAMS_SLEEP))))
        : 0;
      const outSleepShift = hasSleepStage && this.r4SleepShift > 0.001 && this.r4SleepShift < 0.999
        ? clearSeam(this.r4SleepShift, SEAMS_HALF) : this.r4SleepShift;
      this._setRaw('actPose', fullAct.pose);
      this._setUnit('actCycle', fullAct.cycle);
      this._setUnit('actPhase', fullAct.phase);
      if (this.slots.restockVfx) this._setUnit('restockVfx', fullAct.restockVfx || 0);
      if (this.slots.celAnim) this._setRaw('celAnim', fullAct.celAnim || 0);
      if (this.slots.rstAnim) this._setRaw('rstAnim', fullAct.rstAnim || 0);
      if (this.slots.actBlend) this._setUnit('actBlend', fullAct.blend);
      if (this.slots.actStage) this._setRaw('actStage', fullAct.stage);
      if (this.slots.idleMicro) this._setRaw('idleMicro', this.idleMicroId);
      if (this.slots.idleMicroBlend) this._setUnit('idleMicroBlend', this.idleMicroBlend);
      this._setRaw('legL', fullAct.legL);
      this._setRaw('legR', fullAct.legR);
      this._setRaw('kickL', fullAct.kickL);
      this._setRaw('kickR', fullAct.kickR);
      this._setRaw('dragPull', fullAct.pull);
      this._setRaw('dragArmL', fullAct.dragArmL);
      this._setRaw('dragArmR', fullAct.dragArmR);
      if (hasDragStage) this._setRaw('dragStage', outDragStage);
      if (this.slots.dragBridgeRot) this._setRaw('dragBridgeRot', isR5Drag ? this.r5DragBridgeRot : 0);
      if (this.slots.dragHeadDroop) this._setUnit('dragHeadDroop', this.r4DragHeadDroop);

      // 双姿态切换参数（1 = 桌前打字近景，0 = 常态全身站姿；deepSleep = 深度趴睡）
      this._setRaw('deskMode', onDesk ? 1 : 0);
      if (hasSleepStage) {
        this._setRaw('sleepStage', outSleepStage);
        if (this.slots.sleepRise) this._setUnit('sleepRise', isR5Sleep ? this.r5SleepRise : 0);
        if (this.slots.sleepBridgeRot) this._setRaw('sleepBridgeRot', isR5Sleep ? this.r5SleepBridgeRot : 0);
        this._setUnit('sleepBreath', this.r4SleepBreath);
        this._setUnit('sleepShift', outSleepShift);
        const slpFullTh = isR5Sleep ? 3.5 : 2.5;
        const slpMidTh = isR5Sleep ? 2.5 : 1.5;
        const r4SleepModeVal = outSleepStage >= slpFullTh ? 1 : (outSleepStage > slpMidTh ? smoothstep(slpMidTh, slpFullTh, outSleepStage) : 0);
        this._setRaw('sleepMode', r4SleepModeVal);
        this._setUnit('sleepCycle', outSleepStage > slpMidTh ? (reducedMotion ? 0.52 : (this.elapsed * 0.38) % 1) : 0);
      } else {
        this._setRaw('sleepMode', deepSleep ? 1 : 0);
        this._setUnit('sleepCycle', deepSleep ? (reducedMotion ? 0.52 : (this.elapsed * 0.24) % 1) : 0);
      }
      // 姿态切换 ParamDeskBlend：
      // - R3：在中点（deskBlend = 0.52）干脆切换；
      // - R4：clearSeam([0.50, 0.74])；
      // - R5：在 520ms 缓平台缩放的降速谷底（deskBlend = DESK_SWAP_R5_BLEND ≈ 0.618）原子切换，零双露、零高倍缩放叠跳。
      const prevDeskPose = this.deskPose;
      const poseFade = !reducedMotion && !fullWorkActive && !deepSleep && !fullAct.active && this.r4SleepStage < 0.01 && this.r4DragStage < 0.01;
      this.deskPose = poseFade
        ? (isR5Artic
          ? (this.deskBlend >= DESK_SWAP_R5_BLEND ? 1 : 0)
          : (isR4
            ? (this.deskBlend <= 0.001 ? 0 : (this.deskBlend >= 0.999 ? 1 : clearSeam(this.deskBlend, SEAMS_BLEND)))
            : (this.deskBlend >= 0.52 ? 1 : 0)))
        : deskTarget;
      if (!isR5Artic && !reducedMotion && poseFade && ((this.deskPose >= 0.50) !== (prevDeskPose >= 0.50))) {
        this.deskSwapPulse = this.deskPose > prevDeskPose ? 1 : -1;
      } else {
        this.deskSwapPulse = isR5Artic || reducedMotion ? 0 : damp(this.deskSwapPulse || 0, 0, dt, 0.055);
      }
      this._setUnit('deskBlend', this.deskPose);
      // 硬不变式：R4（含 ParamDragStage）强制 ParamDragMode = 0，由 ParamDragStage 唯一驱动 WarpDragHeadShift；
      // R3 模型保持原逻辑：仅在横趴拎起躯干显现且桌前上身退场时开启 ParamDragMode = 1。
      const effDragMode = !hasDragStage && fullAct.dragMode && fullAct.pose === ACT_POSE.drag && this.deskPose < 0.01 && !deepSleep && !fullWorkActive ? 1 : 0;
      this._setRaw('dragMode', effDragMode);

      // 全身工作装备参数（1 = 单任务打击器，2 = 左手雷达屏 + 右手打击器；R4/R5 附带 ParamWorkBlend + ParamWorkSub 平滑循环）
      const targetWorkMode = fullWorkActive ? (isMultiWork ? 2 : 1) : 0;
      let workVfx = 0;
      let curWorkBeat = 0, curWorkAlt = 0, curWorkGaze = 0, curRadarSweep = 0;
      const mapWorkBlend = (prog) => (prog <= 0.001 ? 0 : (prog >= 0.999 ? 1 : clearSeam(isR5Artic ? prog : easeInOutCubic(prog), SEAMS_BLEND, isR5Artic ? 0.015 : 0.025)));
      if (hasWorkBlend) {
        if (reducedMotion || onDesk || action === 'drag' || deepSleep) {
          this.r4WorkMode = targetWorkMode;
          this.r4WorkProg = targetWorkMode > 0 ? 1 : 0;
          this.r4WorkBlend = targetWorkMode > 0 ? 1 : 0;
          this.r4WorkSub = targetWorkMode > 0 ? 1 : 0;
          if (targetWorkMode > 0 && !this.r4WorkSince) this.r4WorkSince = now;
          if (targetWorkMode === 0) this.r4WorkSince = 0;
        } else if (targetWorkMode > 0) {
          if (this.r4WorkMode === 0 || this.r4WorkMode === targetWorkMode) {
            if (this.r4WorkMode === 0) { this.r4WorkMode = targetWorkMode; this.r4WorkSince = now; }
            // think -> work1 切换时等旧思考气泡退至 0.47 以下再升起工作 VFX（R5 关节臂已同步直连下移）
            if (this.r4ActBlend < 0.47) this.r4WorkProg = Math.min(1, this.r4WorkProg + dt / (isR5Artic ? 0.44 : 0.22));
            this.r4WorkBlend = mapWorkBlend(this.r4WorkProg);
          } else {
            this.r4WorkProg = Math.max(0, this.r4WorkProg - dt / (isR5Artic ? 0.22 : 0.16));
            this.r4WorkBlend = mapWorkBlend(this.r4WorkProg);
            if (this.r4WorkBlend < 0.47) {
              this.r4WorkMode = targetWorkMode;
              this.r4WorkProg = isR5Artic ? 0.38 : 0.44;
              this.r4WorkBlend = mapWorkBlend(this.r4WorkProg);
              this.r4WorkSince = now;
            }
          }
        } else if (this.r4WorkProg > 0.001) {
          this.r4WorkProg = Math.max(0, this.r4WorkProg - dt / (isR5ArmFix ? 0.56 : (isR5Artic ? 0.36 : 0.24)));
          this.r4WorkBlend = mapWorkBlend(this.r4WorkProg);
          if (this.r4WorkProg <= 0.001) {
            this.r4WorkProg = 0;
            this.r4WorkBlend = 0;
            this.r4WorkMode = 0;
            this.r4WorkSince = 0;
          }
        } else {
          this.r4WorkMode = 0;
          this.r4WorkProg = 0;
          this.r4WorkBlend = 0;
          this.r4WorkSince = 0;
        }
        this.workModeVal = this.r4WorkMode;
        const workLive = this.r4WorkMode > 0 && this.r4WorkBlend > 0.001;
        if (workLive && !reducedMotion) {
          const wt = Math.max(0, (now - this.r4WorkSince) / 1000);
          const isW3 = this.r4WorkMode === 2;
          const period = isW3 ? 1.44 : 1.90;
          const u = (wt / period) % 1;
          const sub = u < 0.34 ? smoothstep(0.16, 0.34, u)
            : (u < 0.68 ? 1 + smoothstep(0.50, 0.68, u) : 2 * (1 - smoothstep(0.84, 1.0, u)));
          if (targetWorkMode > 0) this.r4WorkSub = clearSeam(sub, SEAMS_WORK_SUB);
          const beatFreq = isW3 ? 2.8 : 2.6;
          const wb = smoothstep(0.45, 1.0, this.r4WorkBlend);
          const beat = Math.pow(0.5 - 0.5 * Math.cos(wt * Math.PI * 2 * beatFreq), 2) * wb;
          const alt = Math.floor(wt * beatFreq) % 2;
          const gaze = isW3 && (wt % 2.4) > 1.25 ? 1 : 0;
          const sweep = (wt * 0.64) % 1;
          workVfx = (wt / (isW3 ? 0.85 : 1.15)) % 1;
          curWorkBeat = beat; curWorkAlt = alt; curWorkGaze = gaze; curRadarSweep = sweep;
          this._setUnit('workBeat', beat);
          this._setUnit('workAlt', alt);
          this._setUnit('workGaze', gaze);
          this._setUnit('radarSweep', sweep);
          const wTx = (isW3 ? 1.35 : 1.0) * Math.sin((wt * Math.PI * 2) / period) * wb;
          const wTy = (isW3 ? 0.60 : 0.65) * Math.sin((wt * Math.PI * 4) / period) * wb;
          const wRad = (isW3 ? 0.020 : 0.016) * Math.sin((wt * Math.PI * 2) / period) * wb;
          if (isR5Artic) {
            this.actTx = slewTo(this.actTx, damp(this.actTx, wTx, dt, 0.095), R5_SLEW_ST_PER_S, dt, 1.2);
            this.actTy = slewTo(this.actTy, damp(this.actTy, wTy, dt, 0.095), R5_SLEW_ST_PER_S, dt, 1.2);
            this.actRad = slewTo(this.actRad, damp(this.actRad, wRad, dt, 0.095), R5_SLEW_RAD_PER_S, dt, 0.03);
          } else {
            this.actTx = damp(this.actTx, wTx, dt, 0.095);
            this.actTy = damp(this.actTy, wTy, dt, 0.095);
            this.actRad = damp(this.actRad, wRad, dt, 0.095);
          }
        } else {
          this.r4WorkSub = workLive ? 1 : 0;
          this._setUnit('workBeat', 0);
          this._setUnit('workAlt', 0);
          this._setUnit('workGaze', 0);
          this._setUnit('radarSweep', 0);
        }
        this._setRaw('workMode', this.workModeVal);
        this._setUnit('workBlend', this.r4WorkBlend);
        this._setRaw('workSub', this.r4WorkSub);
      } else {
        this.workModeVal = targetWorkMode;
        this._setRaw('workMode', this.workModeVal);
        if (fullWorkActive && !reducedMotion) {
          const beatFreq = 2.4;
          const beat = Math.pow(0.5 - 0.5 * Math.cos(this.elapsed * Math.PI * 2 * beatFreq), 2);
          const alt = Math.floor(this.elapsed * beatFreq) % 2;
          const gaze = isMultiWork && (this.elapsed % 3.2) > 1.85 ? 1 : 0;
          const sweep = (this.elapsed * 0.58) % 1;
          curWorkBeat = beat; curWorkAlt = alt; curWorkGaze = gaze; curRadarSweep = sweep;
          this._setUnit('workBeat', beat);
          this._setUnit('workAlt', alt);
          this._setUnit('workGaze', gaze);
          this._setUnit('radarSweep', sweep);
        } else {
          this._setUnit('workBeat', 0);
          this._setUnit('workAlt', 0);
          this._setUnit('workGaze', 0);
          this._setUnit('radarSweep', 0);
        }
      }
      const curVfxPhase = this.r4WorkBlend > 0.01 ? workVfx : fullAct.vfx;
      if (this.slots.vfxPhase) {
        this._setUnit('vfxPhase', curVfxPhase);
      }

      // 刚性双骨骼 2-Bone IK：直接瞄准真实键帽 (kr.cx, kr.cy)、实时鼠标坐标与密码捂眼位置
      // （收起键鼠的淡出过程中继续解算，让双臂平滑回到静止位再淡出，而不是原地僵住）
      const armsVisible = onDesk || this.deskPose > 0.001;
      if (armsVisible && (hasIkL || hasIkR)) {
        const kbOffX = typeof petDesk?.offsetX === 'number' && Number.isFinite(petDesk.offsetX) ? clamp(petDesk.offsetX, -64, 64) : 0;
        const kbOffY = typeof petDesk?.offsetY === 'number' && Number.isFinite(petDesk.offsetY) ? clamp(petDesk.offsetY, -96, 24) : 0;
        const kbScale = typeof petDesk?.scale === 'number' && Number.isFinite(petDesk.scale) ? clamp(petDesk.scale, 0.5, 1.25) : 1;
        const mapKb = (x, y) => (kbOffX !== 0 || kbOffY !== 0 || kbScale !== 1)
          ? { x: LW * 0.5 + kbOffX + (x - LW * 0.5) * kbScale, y: 194 + kbOffY + (y - 194) * kbScale }
          : { x, y };
        const eCx = Number.isFinite(eyeBox?.cx) ? eyeBox.cx : 36;
        const eCy = Number.isFinite(eyeBox?.cy) ? eyeBox.cy : 18;
        const eSpan = Number.isFinite(eyeBox?.halfSpan) ? eyeBox.halfSpan : 6.5;

        const leanCfg = this.config.deskLean && typeof this.config.deskLean === 'object' ? this.config.deskLean : null;
        const maxShiftX = leanCfg ? clamp(Number(leanCfg.shiftX) || 0, 0, 36) : 0;
        const maxTiltDeg = leanCfg ? clamp(Number(leanCfg.tiltDeg) || 0, 0, 18) : 0;
        const maxBounceY = leanCfg ? clamp(Number(leanCfg.bounceY) || 0, 0, 10) : 0;
        const maxMouseShiftX = leanCfg ? clamp(leanCfg.mouseShiftX != null ? Number(leanCfg.mouseShiftX) : maxShiftX * 0.6, 0, 28) : 0;
        const anchorRest = leanCfg ? clamp(leanCfg.anchorRest != null ? Number(leanCfg.anchorRest) : 0.7, 0, 1) : 0;
        const pivotX = LW * 0.5;
        const pivotY = leanCfg && Number.isFinite(Number(leanCfg.pivotY)) ? clamp(Number(leanCfg.pivotY), 140, 360) : 236;
        this.deskLeanPivotY = pivotY;
        const hasLeanCfg = Boolean(leanCfg && (maxShiftX > 0.01 || maxTiltDeg > 0.01 || maxBounceY > 0.01));

        const armL = hasIkL ? this.config.armIk.left : null;
        const armR = hasIkR ? this.config.armIk.right : null;
        // 配置五指盲打静止位时，悬停的手搭在基准键排上（而不是键盘外沿），常用键几乎不用伸手
        const homeOf = (arm, side) => {
          const fingers = arm.fingers;
          if (!Array.isArray(fingers?.home) || !fingers.index) return { x: arm.tip[0], y: arm.tip[1] };
          const [x, y] = fingers.home;
          const projection = this._handMap?.[side];
          if (!projection || reducedMotion || !fingers.indexMiddle) return { x, y };
          // 在标定后的舞台上预靠近 F/J，保留包内 home 的左右间距和小幅待机偏移。
          const right = side === 'right';
          const key = artKeyTargetPoint(1, right ? 3 : 6, side, mapKb);
          const dx = key.x + (right ? 6 : -6) - (x * projection.sx + projection.bx);
          const dy = key.y - 18 - (y * projection.sy + projection.by);
          return {
            x: x + clamp(dx * 0.55, -6, 6) / projection.sx,
            y: y + clamp(dy, -5.5, 5.5) / projection.sy,
          };
        };
        // 待机小动作（挪手/伸懒腰/手指轻点）只改静止位
        const withOff = (pt, off) => (pt && life.live ? { x: pt.x + off.x, y: pt.y + off.y } : pt);
        const restL = armL ? withOff(homeOf(armL, 'left'), life.offL) : null;
        const restR = armR ? withOff(homeOf(armR, 'right'), life.offR) : null;
        // 打字节奏：慢打抬手高、快打抬手低（只影响抬起，不影响按下落点）
        const liftK = life.live ? life.liftScale : 1;

        // 五指盲打（可选 armIk.*.fingers）：按指法选手指，支持快打双指滚奏 / 三指波浪 / 悬空蓄势 / 弹起回撤
        const fingL = armL?.fingers?.index ? armL.fingers : null;
        const fingR = armR?.fingers?.index ? armR.fingers : null;
        const hasRollL = Boolean(fingL && (fingL.indexMiddle || fingL.chordWave || fingL.activeArch || fingL.recoilLift));
        const hasRollR = Boolean(fingR && (fingR.indexMiddle || fingR.chordWave || fingR.activeArch || fingR.recoilLift));
        const bounceL = fingL ? (Number.isFinite(Number(fingL.bounce)) ? Number(fingL.bounce) : 0.3) : 1;
        const bounceR = fingR ? (Number.isFinite(Number(fingR.bounce)) ? Number(fingR.bounce) : 0.3) : 1;
        const fingerFor = (item, side, useGame) => (useGame && side === 'right' ? gameFingerOf(item) : touchTypeFinger(item, side));
        const pushRoll = (roll, item, side, useGame) => {
          if (!item || item.seq == null || item.seq === roll.lastSeq) return;
          roll.lastSeq = item.seq;
          roll.hist.push({ seq: item.seq, finger: fingerFor(item, side, useGame), at: item.at });
          if (roll.hist.length > 4) roll.hist.shift();
        };
        if (lastLeft) pushRoll(this.rollL, lastLeft, 'left', false);
        if (lastRight) pushRoll(this.rollR, lastRight, 'right', gameModeR);

        // 单键指法偏移（含小指 Shift/Ctrl 修饰组合）
        const fingerOff = (fing, item, side, useGame = false) => {
          if (!fing || !item) return null;
          let f = fingerFor(item, side, useGame);
          const mods = side === 'left' ? heldModsL : heldModsR;
          if (COMBO_OF[f] && fing[COMBO_OF[f]] && mods.some((m) => m !== item && fingerFor(m, side, useGame) === 'pinky')) f = COMBO_OF[f];
          return { finger: f, off: fing[f] || fing.index };
        };

        // 真实多键同按（游戏 WASD 多指 / 快打物理叠键）：把同一只手所有按住的键映射为双指/三指手势与稳定锚点
        const resolveHeldChord = (fing, items, side, useGame, roll, hasRoll) => {
          if (!items.length) return null;
          const primary = items[0];
          const primaryPt = mapKb(primary.kx ?? primary.x, primary.ky ?? primary.y);
          if (!fing) return { pose: 'hover', off: null, kp: primaryPt };
          const mapped = items.map((it) => ({
            it,
            finger: fingerFor(it, side, useGame),
            isMod: isPinkyModifier(it),
            pt: mapKb(it.kx ?? it.x, it.ky ?? it.y),
          }));
          const uniq = [];
          for (const m of mapped) {
            if (!uniq.some((u) => u.finger === m.finger)) uniq.push(m);
          }
          // 1) 同时按住 >=3 根不同手指（如 Shift+W+D、W+D+Space）→ 稳态三指同按 chordWave
          if (uniq.length >= 3) {
            let sx = 0, sy = 0, ox = 0, oy = 0;
            for (const u of uniq) {
              sx += u.pt.x; sy += u.pt.y;
              const o = fing[u.finger] || fing.index;
              ox += o[0]; oy += o[1];
            }
            const n = uniq.length;
            const pairFallback = ROLLOVER_PAIR[`${uniq[1].finger}+${uniq[0].finger}`];
            const pose = fing.chordWave ? 'chordWave' : (pairFallback && fing[pairFallback] ? pairFallback : uniq[0].finger);
            return { pose, off: [ox / n, oy / n], kp: { x: sx / n, y: sy / n } };
          }
          // 2) 同时按住 2 根不同手指（如 W+A / W+D / A+D / Shift+W / D+Space）→ 对应双指组合手势
          if (uniq.length === 2) {
            const [u0, u1] = uniq;
            const pairName = ROLLOVER_PAIR[`${u1.finger}+${u0.finger}`];
            if (pairName && fing[pairName]) {
              const nonMod = u0.isMod && !u1.isMod ? u1 : (u1.isMod && !u0.isMod ? u0 : null);
              if (nonMod) {
                return { pose: pairName, off: fing[pairName], kp: nonMod.pt };
              }
              const o0 = fing[u0.finger] || fing.index;
              const o1 = fing[u1.finger] || fing.index;
              const midOff = reducedMotion ? fing[pairName] : [(o0[0] + o1[0]) * 0.5, (o0[1] + o1[1]) * 0.5];
              return { pose: pairName, off: midOff, kp: { x: (u0.pt.x + u1.pt.x) * 0.5, y: (u0.pt.y + u1.pt.y) * 0.5 } };
            }
          }
          // 3) 单指按住：非游戏刚按下 160ms 内若有连续不同指滚奏，平滑承接双指/三指滚奏（手掌仍锚定当前指 off，零 13px 横跳）
          const base = fingerOff(fing, primary, side, useGame);
          if (!reducedMotion && !useGame && hasRoll && (now - (primary.at || now)) < 160) {
            const h = roll.hist;
            const prev = h.length >= 2 ? h[h.length - 2] : null;
            const prev2 = h.length >= 3 ? h[h.length - 3] : null;
            const dtPrev = prev ? (primary.at - prev.at) : 99999;
            const dtPrev2 = prev2 ? (primary.at - prev2.at) : 99999;
            const isWave3 = Boolean(prev && prev2 && prev.finger !== base.finger && prev2.finger !== prev.finger && dtPrev2 <= ROLLOVER_WAVE_MS && fing.chordWave);
            const pairName = prev && prev.finger !== base.finger && dtPrev <= ROLLOVER_PAIR_MS ? ROLLOVER_PAIR[`${prev.finger}+${base.finger}`] : null;
            if (isWave3) return { pose: 'chordWave', off: base.off, kp: primaryPt };
            if (pairName && fing[pairName]) return { pose: pairName, off: base.off, kp: primaryPt };
          }
          return { pose: base ? base.finger : 'hover', off: base ? base.off : null, kp: primaryPt };
        };

        // 快打五指滚奏选姿：保持掌稳指动，整段按键稳定承接双指/三指滚奏（取消 34ms recoilLift 预闪与 42ms 中途跳指）
        const pickFastPose = (fing, hasRoll, roll, item, side, dtTap, phase, useGame) => {
          const base = fingerOff(fing, item, side, useGame);
          if (!base || !hasRoll || reducedMotion) return { pose: phase === 'press' ? base?.finger : 'hover', off: base?.off || null };
          if (phase === 'press') {
            if (!useGame) {
              const h = roll.hist;
              const prev = h.length >= 2 ? h[h.length - 2] : null;
              const prev2 = h.length >= 3 ? h[h.length - 3] : null;
              const pairName = prev && prev.finger !== base.finger && (item.at - prev.at) <= ROLLOVER_PAIR_MS
                ? ROLLOVER_PAIR[`${prev.finger}+${base.finger}`] : null;
              const isWave3 = Boolean(prev && prev2 && prev.finger !== base.finger && prev2.finger !== prev.finger
                && (item.at - prev2.at) <= ROLLOVER_WAVE_MS && fing.chordWave);
              // 始终保留当前按键的 base.off 作为手掌参考偏移，杜绝切换 chordWave 时手掌 13–20px 反向横跳
              if (isWave3) return { pose: 'chordWave', off: base.off };
              if (pairName && fing[pairName]) return { pose: pairName, off: base.off };
            }
            return { pose: base.finger, off: base.off };
          }
          // phase === 'post'：仅在非游戏持续高速盲打间歇保持轻蓄势 activeArch，游戏/慢打干净回 hover
          if (!useGame && fing.activeArch && life.burst >= 0.45 && dtTap < 300) return { pose: 'activeArch', off: base.off };
          return { pose: 'hover', off: base.off };
        };
        // 握鼠标的手：side 是画面左右。五指手掌搭在鼠标上，左键食指、右键中指按下，按键位置与桌面鼠标绘制一致
        // （左右键中心 ±6.8、前半部；鼠标在左侧时整只鼠标镜像，左键在画面右半边）。没有五指时整只手跟着鼠标走。
        const mouseGrip = (side, fing) => {
          const mp = desk.mousePos();
          const bs = side === 'left' ? -1 : 1;
          if (fing) {
            const btnL = mapKb(mp.x - MOUSE_BTN_DX * bs, mp.y + MOUSE_BTN_DY);
            const btnR = mapKb(mp.x + MOUSE_BTN_DX * bs, mp.y + MOUSE_BTN_DY);
            const idxOff = fing.index;
            const midOff = fing.middle || fing.index;
            // 非减弱动效时把鼠标手袖口自然搭在鼠标中后背（mDown = -9.0），既自然包覆鼠标背弧、与右袖齐平，又清晰露出下方白鼠前缘与蓝/粉左右键点击高亮；减弱动效保持原精确坐标兼容单测
            const mDown = reducedMotion ? 0 : -9.0;
            if (desk.mouseLeft) return { tgt: { x: btnL.x, y: btnL.y + 0.4 + mDown }, fing: { finger: 'index', off: idxOff }, press: true, wEx: -3 * bs, tau: 0.036 };
            if (desk.mouseRight) return { tgt: { x: btnR.x, y: btnR.y + 0.4 + mDown }, fing: { finger: 'middle', off: midOff }, press: true, wEx: -3 * bs, tau: 0.036 };
            // 悬停：两指分别在左右键上方的中点，袖口稳贴鼠标背弧
            return {
              tgt: { x: (btnL.x + btnR.x) * 0.5, y: (btnL.y + btnR.y) * 0.5 - 1.2 + mDown },
              fing: { finger: 'hover', off: [(idxOff[0] + midOff[0]) * 0.5, (idxOff[1] + midOff[1]) * 0.5] },
              press: false, wEx: -3 * bs, tau: 0.036,
            };
          }
          const splineMouse = side === 'left'
            ? Boolean(this.slots.handLY && (isR5Artic || !this.slots.armLShoulder))
            : Boolean(this.slots.handRY && (isR5Artic || !this.slots.armRShoulder));
          const mPt = mapKb(mp.x, mp.y + (splineMouse ? 7 : -2));
          const cDrop = Math.max(this.mouseLeft, this.mouseRight) * (splineMouse ? 3.2 : 2.2);
          return { tgt: { x: mPt.x, y: mPt.y + cDrop }, fing: null, press: false, wEx: (-4 - cDrop * 2.2) * bs, tau: 0.036 };
        };

        const preMsL = reducedMotion || hasRollL ? 0 : 22;
        const preMsR = reducedMotion || hasRollR ? 0 : 22;
        const burstPoised = !reducedMotion && !gameModeR && life.live && life.burst >= 0.5 && (typingLeft || typingRight) && !wantMouseActive;
        const tapDropL = reducedMotion ? (1.2 * bounceL) : ((hasRollL ? 0.9 : 1.3) * bounceL);
        const tapDropR = reducedMotion ? (1.2 * bounceR) : ((hasRollR ? 0.9 : 1.3) * bounceR);

        // 十指手打字：敲完先回一半等下一键，停手了才回到待命区，不每敲一下就来回缩
        const lingerL = Boolean(this._handMap?.left && !gameModeR && !wantMouseActive);
        const lingerR = Boolean(this._handMap?.right && !gameModeR && !wantMouseActive);
        const restTau = isR5Artic && !onDesk && this.deskPose >= 0.50 ? 0.22 : 0.068;
        let tgtL = restL, wExL = 0, tauL = restTau, effArmL = armL, activeKeyL = false, activeMouseL = false, fingL_ = null, pressL = false, poseL = 'hover', phaseL = 'rest';
        if (armL) {
          if (isR5Artic && hasPrivStage && (covering || this.r4PrivStage > 0.001)) {
            const tuckU = smoothstep(0.08, 0.48, this.r4PrivStage);
            tgtL = { x: restL.x, y: lerp(restL.y, 244, tuckU) };
            tauL = this.r4PrivStage < 0.08 ? 0.14 : 0.048;
          } else if (covering && !privActive && fingL) {
            const liftW = hasPrivStage ? smoothstep(0, 0.48, this.r4PrivStage) : 1;
            tgtL = { x: restL.x, y: restL.y - 6 * liftW };
            // 有抬手过程时手就地离开键鼠，不先横着滑回中间
            tauL = hasPrivStage ? 0.055 : (this.coverArms ? 0.11 : 0.025);
          } else if (covering) {
            tgtL = { x: (eCx - eSpan * 1.18) * 4, y: eCy * 4 + 9 };
            wExL = -12;
            tauL = 0.05;
            effArmL = { ...armL, bend: 1 };
          } else if (heldLeftItems.length > 0) {
            const chord = resolveHeldChord(fingL, heldLeftItems, 'left', false, this.rollL, hasRollL);
            tgtL = { x: chord.kp.x, y: chord.kp.y + tapDropL };
            fingL_ = chord.off ? { finger: chord.pose, off: chord.off } : null;
            poseL = chord.pose || 'hover';
            pressL = true;
            phaseL = 'press';
            wExL = 5;
            tauL = isR5Artic ? 0.032 : 0.022;
            activeKeyL = true;
          } else if (preMsL > 0 && !justReleasedLongL && dtTapL < preMsL && lastLeft) {
            const kp = mapKb(lastLeft.x, lastLeft.y);
            tgtL = { x: kp.x, y: kp.y - 3.6 * bounceL * liftK };
            const pk = pickFastPose(fingL, hasRollL, this.rollL, lastLeft, 'left', dtTapL, 'press', false);
            fingL_ = pk.off ? { finger: pk.pose, off: pk.off } : null;
            poseL = 'hover';
            phaseL = 'pre';
            wExL = -4;
            tauL = isR5Artic ? 0.024 : 0.014;
            activeKeyL = true;
          } else if (!justReleasedLongL && dtTapL < tapHoldWinL && lastLeft) {
            const kp = mapKb(lastLeft.x, lastLeft.y);
            tgtL = { x: kp.x, y: kp.y + tapDropL };
            const pk = pickFastPose(fingL, hasRollL, this.rollL, lastLeft, 'left', dtTapL, 'press', false);
            fingL_ = pk.off ? { finger: pk.pose, off: pk.off } : null;
            poseL = pk.pose || 'hover';
            pressL = true;
            phaseL = 'press';
            wExL = 5;
            tauL = isR5Artic ? 0.030 : 0.020;
            activeKeyL = true;
          } else if (!reducedMotion && lastLeft && (lingerL ? dtTapL < ART_LINGER_MS : !justReleasedLongL && dtTapL < 340)) {
            const kp = mapKb(lastLeft.x, lastLeft.y);
            const postLift = hasRollL ? (1.4 * bounceL * Math.min(1.15, liftK)) : (3.2 * bounceL * liftK);
            tgtL = { x: kp.x, y: kp.y - postLift };
            const pk = pickFastPose(fingL, hasRollL, this.rollL, lastLeft, 'left', dtTapL, 'post', false);
            fingL_ = pk.off ? { finger: pk.pose, off: pk.off } : null;
            poseL = pk.pose || 'hover';
            phaseL = 'post';
            wExL = -1;
            tauL = 0.052;
            activeKeyL = true;
          } else if (mouseOnLeft && wantMouseActive && typeof desk.mousePos === 'function') {
            const m = mouseGrip('left', fingL);
            tgtL = m.tgt; fingL_ = m.fing; pressL = m.press; wExL = m.wEx; tauL = m.tau;
            poseL = m.press && m.fing ? m.fing.finger : 'hover';
            phaseL = 'mouse';
            activeMouseL = true;
          }
        }

        let tgtR = restR, wExR = 0, tauR = restTau, effArmR = armR, activeKeyR = false, activeMouseR = false, fingR_ = null, pressR = false, poseR = 'hover', phaseR = 'rest';
        if (armR) {
          if (isR5Artic && hasPrivStage && (covering || this.r4PrivStage > 0.001)) {
            const tuckU = smoothstep(0.54, 1.02, this.r4PrivStage);
            tgtR = { x: restR.x, y: lerp(restR.y, 244, tuckU) };
            tauR = this.r4PrivStage < 0.08 ? 0.14 : 0.048;
          } else if (covering && !privActive && fingR) {
            const liftW = hasPrivStage ? smoothstep(0, 0.48, this.r4PrivStage) : 1;
            tgtR = { x: restR.x, y: restR.y - 6 * liftW };
            tauR = hasPrivStage ? 0.055 : (this.coverArms ? 0.11 : 0.025);
          } else if (covering) {
            tgtR = { x: (eCx + eSpan * 1.18) * 4, y: eCy * 4 + 9 };
            wExR = 12;
            tauR = 0.05;
            effArmR = { ...armR, bend: -1 };
          } else if (heldRightItems.length > 0) {
            const chord = resolveHeldChord(fingR, heldRightItems, 'right', gameModeR, this.rollR, hasRollR);
            tgtR = { x: chord.kp.x, y: chord.kp.y + tapDropR };
            fingR_ = chord.off ? { finger: chord.pose, off: chord.off } : null;
            poseR = chord.pose || 'hover';
            pressR = true;
            phaseR = 'press';
            wExR = -5;
            tauR = isR5Artic ? 0.032 : 0.022;
            activeKeyR = true;
          } else if (preMsR > 0 && !justReleasedLongR && dtTapR < preMsR && lastRight) {
            const kp = mapKb(lastRight.x, lastRight.y);
            tgtR = { x: kp.x, y: kp.y - 3.6 * bounceR * liftK };
            const pk = pickFastPose(fingR, hasRollR, this.rollR, lastRight, 'right', dtTapR, 'press', gameModeR);
            fingR_ = pk.off ? { finger: pk.pose, off: pk.off } : null;
            poseR = 'hover';
            phaseR = 'pre';
            wExR = 4;
            tauR = isR5Artic ? 0.024 : 0.014;
            activeKeyR = true;
          } else if (!justReleasedLongR && dtTapR < tapHoldWinR && lastRight) {
            const kp = mapKb(lastRight.x, lastRight.y);
            tgtR = { x: kp.x, y: kp.y + tapDropR };
            const pk = pickFastPose(fingR, hasRollR, this.rollR, lastRight, 'right', dtTapR, 'press', gameModeR);
            fingR_ = pk.off ? { finger: pk.pose, off: pk.off } : null;
            poseR = pk.pose || 'hover';
            pressR = true;
            phaseR = 'press';
            wExR = -5;
            tauR = isR5Artic ? 0.030 : 0.020;
            activeKeyR = true;
          } else if (!reducedMotion && !gameModeR && lastRight && (lingerR ? dtTapR < ART_LINGER_MS : !justReleasedLongR && dtTapR < 320)) {
            const kp = mapKb(lastRight.x, lastRight.y);
            const postLift = hasRollR ? (1.4 * bounceR * Math.min(1.15, liftK)) : (3.2 * bounceR * liftK);
            tgtR = { x: kp.x, y: kp.y - postLift };
            const pk = pickFastPose(fingR, hasRollR, this.rollR, lastRight, 'right', dtTapR, 'post', false);
            fingR_ = pk.off ? { finger: pk.pose, off: pk.off } : null;
            poseR = pk.pose || 'hover';
            phaseR = 'post';
            wExR = 1;
            tauR = 0.052;
            activeKeyR = true;
          } else if (!mouseOnLeft && wantMouseActive && typeof desk.mousePos === 'function') {
            const m = mouseGrip('right', fingR);
            tgtR = m.tgt; fingR_ = m.fing; pressR = m.press; wExR = m.wEx; tauR = m.tau;
            poseR = m.press && m.fing ? m.fing.finger : 'hover';
            phaseR = 'mouse';
            activeMouseR = true;
          } else if (gameModeR && fingR) {
            // 游戏态松开 WASD 时手掌稳稳悬停在 WASD 键区上方，不缩回边缘
            tgtR = { x: restR.x + 5.0, y: restR.y - 3.5 };
            poseR = 'hover';
            tauR = 0.075;
          }
        }

        // 动态倾身与侧移（五指模型优先“身稳指动”：基准键排落入死区不晃身，仅跨区远探或移鼠时极轻微倾身）
        let tgtLeanX = 0, tgtLeanY = 0, tgtLeanRad = 0;
        const hasFingLean = Boolean(fingL || fingR);
        const compactFingLean = hasFingLean && kbScale <= 0.96;
        const leanActive = hasLeanCfg && onDesk && !covering && !reducedMotion;
        this.typeEnergy = reducedMotion ? 0 : damp(this.typeEnergy || 0, leanActive && (typingLeft || typingRight) ? 1 : 0, dt, 0.28);
        if (leanActive) {
          const leanScale = clamp(kbScale, 0.55, 1.0);
          const leanDead = compactFingLean ? Math.max(11, LEAN_DEAD_PX * 1.9 * leanScale) : (LEAN_DEAD_PX * leanScale);
          const leanFull = compactFingLean ? Math.max(30, LEAN_FULL_PX * Math.max(0.85, leanScale)) : Math.max(8, LEAN_FULL_PX * leanScale);
          const reachDir = (reach) => Math.sign(reach) * clamp((Math.abs(reach) - leanDead) / leanFull, 0, 1);
          const recency = (item, held) => (held ? 1 : (item ? 1 - smoothstep(LEAN_HOLD_MS, LEAN_FADE_MS, now - item.at) : 0));
          const foWeight = hasFingLean ? 0.92 : (kbScale < 0.85 ? 0.45 : 1.0);
          let dir = 0;
          if (armL && (heldLeftItem || lastLeft)) {
            const src = heldLeftItem ? { x: heldLeftItem.kx ?? heldLeftItem.x, y: heldLeftItem.ky ?? heldLeftItem.y, at: heldLeftItem.at } : lastLeft;
            const fo = fingerOff(fingL, src, 'left');
            dir += reachDir(mapKb(src.x, src.y).x - (fo ? fo.off[0] * foWeight : 0) - restL.x) * recency(src, Boolean(heldLeftItem));
          }
          if (armR && (heldRightItem || lastRight)) {
            const src = heldRightItem ? { x: heldRightItem.kx ?? heldRightItem.x, y: heldRightItem.ky ?? heldRightItem.y, at: heldRightItem.at } : lastRight;
            const fo = fingerOff(fingR, src, 'right');
            dir += reachDir(mapKb(src.x, src.y).x - (fo ? fo.off[0] * foWeight : 0) - restR.x) * recency(src, Boolean(heldRightItem));
          }
          dir = clamp(dir, -1, 1);
          tgtLeanX = dir * maxShiftX;
          tgtLeanRad = degToRad(dir * maxTiltDeg);
          const mouseTiltRatio = maxShiftX > 0.01 ? clamp(maxMouseShiftX / maxShiftX, 0, 1) : 1;
          const maxMouseTiltDeg = maxTiltDeg * mouseTiltRatio * 0.52;
          const smx = clamp(Number(desk.smx ?? desk.mx ?? 0.5), 0, 1);
          if (activeMouseR && tgtR && restR) {
            // 握鼠倾身与另一只手代敲倾身连续叠加；倾角按 mouseShiftX/shiftX 等比收敛，并随 smx ∈ [0..1] 单调平滑变化
            const reachR = clamp((tgtR.x - restR.x) / 135, -0.35, 0.85);
            const mDir = clamp(reachR * 0.75 + (smx - 0.5) * 0.60, -0.25, 1);
            tgtLeanX = clamp(tgtLeanX + mDir * maxMouseShiftX, -maxShiftX, maxShiftX);
            tgtLeanRad = clamp(tgtLeanRad + degToRad(mDir * maxMouseTiltDeg), -degToRad(maxTiltDeg), degToRad(maxTiltDeg));
          }
          if (activeMouseL && tgtL && restL) {
            const reachL = clamp((restL.x - tgtL.x) / 135, -0.35, 0.85);
            const mDir = clamp(reachL * 0.75 + (0.5 - smx) * 0.60, -0.25, 1);
            tgtLeanX = clamp(tgtLeanX - mDir * maxMouseShiftX, -maxShiftX, maxShiftX);
            tgtLeanRad = clamp(tgtLeanRad - degToRad(mDir * maxMouseTiltDeg), -degToRad(maxTiltDeg), degToRad(maxTiltDeg));
          }
          // 越界补偿：活跃手的局部目标超出模型手部参数范围时，身体再多侧移一点把它“送”进可达范围
          const overflowOf = (slot, tgt, fo) => {
            const idx = this.slots[slot]?.[0];
            if (idx == null || !tgt) return 0;
            const p = this.model.parameters;
            const loc0 = invLeanWith(tgt, pivotX, pivotY, tgtLeanX, 0, tgtLeanRad);
            const loc = fo ? { x: loc0.x - fo.off[0], y: loc0.y - fo.off[1] } : loc0;
            const lo = p.minimumValues[idx], hi = p.maximumValues[idx];
            return loc.x > hi ? loc.x - hi : (loc.x < lo ? loc.x - lo : 0);
          };
          const over = (activeKeyL ? overflowOf('handLX', tgtL, fingL_) : 0) + (activeKeyR ? overflowOf('handRX', tgtR, fingR_) : 0);
          if (over !== 0) {
            const cap = maxShiftX * LEAN_OVERFLOW_CAP;
            tgtLeanX = clamp(tgtLeanX + over * 1.08, -cap, cap);
          }
          const leanMag = maxShiftX > 0.01 ? clamp(Math.abs(tgtLeanX) / maxShiftX, 0, 1) : (maxTiltDeg > 0.01 ? Math.abs(tgtLeanRad) / degToRad(maxTiltDeg) : 0);
          // 上下起伏跟随“打字强度”包络而不是每次按键：快打时只是整体微微压低，不随每个键上下抖
          tgtLeanY = clamp(this.typeEnergy * 0.62 + leanMag * 0.38, 0, 1) * maxBounceY;
        }
        if (!hasLeanCfg || reducedMotion) {
          this.deskLeanX = 0;
          this.deskLeanY = 0;
          this.deskLeanRad = 0;
          this.deskLeanNorm = 0;
        } else {
          // 同向加深跟手、反向折返放慢，避免快打时上半身来回甩（五指紧凑键盘进一步加大阻尼，保持上半身沉稳）
          const reversing = Math.abs(this.deskLeanX) > 0.8 && Math.sign(tgtLeanX) !== Math.sign(this.deskLeanX);
          const leanFast = compactFingLean ? 0.22 : (isR5Artic ? 0.15 : 0.1);
          const tauLean = !leanActive ? (compactFingLean ? 0.26 : 0.2)
            : (reversing ? (compactFingLean ? 0.30 : 0.22)
              : (Math.abs(tgtLeanX) > Math.abs(this.deskLeanX) ? leanFast : (compactFingLean ? 0.26 : 0.18)));
          const tauBob = compactFingLean ? 0.20 : 0.12;
          this.deskLeanX = damp(this.deskLeanX, tgtLeanX, dt, tauLean);
          this.deskLeanRad = damp(this.deskLeanRad, tgtLeanRad, dt, tauLean);
          this.deskLeanY = damp(this.deskLeanY, tgtLeanY, dt, tauBob);
          const dbL = this.deskBlend;
          const ex = this.deskLeanX * dbL;
          const er = this.deskLeanRad * dbL;
          this.deskLeanNorm = maxShiftX > 0.01
            ? clamp(ex / maxShiftX, -1, 1)
            : (maxTiltDeg > 0.01 ? clamp(er / degToRad(maxTiltDeg), -1, 1) : 0);
        }

        const effLX = this.deskLeanX * this.deskBlend;
        const effLY = this.deskLeanY * this.deskBlend;
        const effLR = this.deskLeanRad * this.deskBlend;
        const applyInvLean = !covering && (Math.abs(effLX) > 1e-4 || Math.abs(effLY) > 1e-4 || Math.abs(effLR) > 1e-5);
        const invLean = (pt) => (applyInvLean ? invLeanWith(pt, pivotX, pivotY, effLX, effLY, effLR) : pt);

        const nextFingerL = fingL && !privActiveL ? (FINGER_CODE[poseL] || 1) : 0;
        const nextFingerR = fingR && !privActiveR ? (FINGER_CODE[poseR] || 1) : 0;
        // R5 退桌首 110ms 错拍收指；平时按键/长按即时响应，非按键回落加 55ms 驻留防抖消除 1-2 帧离散闪烁
        const applyFingerPose = (curCode, curAt, nextCode, isPressNow) => {
          if (reducedMotion || nextCode === curCode || !curCode || !nextCode || isPressNow) {
            return { code: nextCode, at: nextCode !== curCode ? now : curAt };
          }
          if (now - (curAt || 0) < FINGER_DWELL_MS) return { code: curCode, at: curAt };
          return { code: nextCode, at: now };
        };
        if (isR5Artic && !onDesk && this.deskPose >= 0.50 && !covering && !reducedMotion) {
          if (this.deskBlend <= 0.89 || !this.fingerL) { this.fingerL = nextFingerL; this.fingerLAt = now; }
          if (this.deskBlend <= 0.95 || !this.fingerR) { this.fingerR = nextFingerR; this.fingerRAt = now; }
        } else {
          const fl = applyFingerPose(this.fingerL, this.fingerLAt, nextFingerL, pressL);
          const fr = applyFingerPose(this.fingerR, this.fingerRAt, nextFingerR, pressR);
          this.fingerL = fl.code; this.fingerLAt = fl.at;
          this.fingerR = fr.code; this.fingerRAt = fr.at;
        }
        // 待机小动作接管悬停手势（手指轮流轻点 / 伸懒腰时张开）
        if (fingL && !covering && !activeKeyL && !activeMouseL && life.fingerL) this.fingerL = life.fingerL;
        if (fingR && !covering && !activeKeyR && !activeMouseR && life.fingerR) this.fingerR = life.fingerR;

        // 独立手腕敲击压腕/旋腕角（ParamHandLTilt / ParamHandRTilt）：克制微旋，突出“掌稳指动”
        const wristTiltTarget = (sideSign, pose, phase, press) => {
          if (covering || reducedMotion) return 0;
          const base = (FINGER_TILT_DEG[pose] || 0) * sideSign;
          const flick = phase === 'pre' ? -1.8 * sideSign
            : phase === 'press' ? 2.2 * sideSign
              : phase === 'post' ? -0.6 * sideSign
                : phase === 'mouse' ? (-1.8 + (press ? 2.4 : 0)) * sideSign
                  : 0;
          return clamp(base + flick, -8.5, 8.5);
        };
        const tgtTiltL = armL ? wristTiltTarget(-1, poseL, phaseL, pressL) : 0;
        const tgtTiltR = armR ? wristTiltTarget(1, poseR, phaseR, pressR) : 0;
        this.handLTilt = reducedMotion ? 0 : damp(this.handLTilt || 0, tgtTiltL, dt, pressL ? 0.036 : 0.065);
        this.handRTilt = reducedMotion ? 0 : damp(this.handRTilt || 0, tgtTiltR, dt, pressR ? 0.036 : 0.065);

        // 先解出手指能触及键帽的腕位，再让短击后的手腕逐渐回到待命区。
        const toHandParam = (side, pt) => {
          const m = !reducedMotion ? this._handMap?.[side] : null;
          if (!m || !pt) return pt;
          return { x: (pt.x - m.bx) / m.sx, y: (pt.y - m.by) / m.sy };
        };
        const handParamToWorld = (side, pt) => {
          const m = !reducedMotion ? this._handMap?.[side] : null;
          if (!m || !pt) return pt;
          return { x: m.sx * pt.x + m.bx, y: m.sy * pt.y + m.by };
        };
        const dScaleArt = Number(this.config?.deskScale) || Number(this.config?.scale) || 1;
        const hsArt = clamp((dScaleArt / 1.38) * 0.90, 0.72, 1.05);
        // 腕位使用指根的静态投影，实际绘制再叠加手背旋转和指节弯曲。
        const ART_MCP_U = { thumb: -0.44, index: -0.34, middle: -0.11, ring: 0.13, pinky: 0.35 };
        const ART_MCP_V = { thumb: 0.34, index: 0.94, middle: 1.00, ring: 0.96, pinky: 0.86 };
        const ART_BONE_LEN = { thumb: 7.4, index: 10.6, middle: 11.4, ring: 10.2, pinky: 8.6 };
        const solveContactWrist = (side, anchorParam, items, isGame, phase, elapsed) => {
          const m = !reducedMotion ? this._handMap?.[side] : null;
          if (!m || !anchorParam || !items.length) return null;
          const sideSign = side === 'right' ? 1 : -1;
          const homeW = handParamToWorld(side, anchorParam);
          const palmW = 19.2 * hsArt;
          const palmH = 8.0 * hsArt;
          const comfortLat = 2.4 * hsArt;
          let minX = -1e9, maxX = 1e9, minY = -1e9, maxY = 1e9;
          let sumCx = 0, sumCy = 0, cnt = 0;
          for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (!it) continue;
            const f = isGame ? gameFingerOf(it) : touchTypeFinger(it, side);
            const pt = artKeyTargetPoint(it.row, it.col, side, mapKb);
            const wPt = applyInvLean ? invLean(pt) : pt;
            const kOffX = (ART_MCP_U[f] || 0) * sideSign * palmW;
            const kOffY = (ART_MCP_V[f] || 0.94) * palmH;
            const boneY = (ART_BONE_LEN[f] || 10.4) * hsArt;
            const thumbBiasX = f === 'thumb' ? (-4.5 * sideSign * hsArt) : 0;
            const cx = wPt.x - kOffX - thumbBiasX;
            // 多排组合优先让长指够到远排，拇指可以横搭在空格键的近沿。
            const brace = isGame && f === 'thumb' && items.length > 1;
            const cy = brace ? wPt.y - kOffY + 1.5 * hsArt : wPt.y - kOffY - boneY * 0.88;
            sumCx += cx; sumCy += cy; cnt++;
            minX = Math.max(minX, cx - comfortLat);
            maxX = Math.min(maxX, cx + comfortLat);
            minY = Math.max(minY, wPt.y - kOffY - boneY * (items.length > 1 ? 1.02 : 0.88));
            const minReach = f === 'thumb' ? 1.5 * hsArt : boneY * (items.length > 1 ? 0.62 : 0.78);
            maxY = Math.min(maxY, brace ? cy : wPt.y - kOffY - minReach);
          }
          if (!cnt) return null;
          const wx = minX <= maxX ? clamp(homeW.x, minX, maxX) : (sumCx / cnt);
          // 多排跨度超过舒适区时，让最长的伸指至少能压到远排的近沿。
          const nearEdge = minY - 2.5 * kbScale;
          const wy = minY <= maxY ? clamp(homeW.y, minY, maxY) : Math.max(nearEdge, sumCy / cnt);
          const settle = phase === 'post' ? (isGame ? smoothstep(90, 255, elapsed) : 0.5 * smoothstep(110, 300, elapsed) + 0.5 * smoothstep(320, ART_LINGER_MS, elapsed)) : 0;
          return toHandParam(side, { x: lerp(wx, homeW.x, settle), y: lerp(wy, homeW.y, settle) });
        };
        const stabilizePalm = (rawPt, anchorPt, isGame, allowCross = false) => {
          if (reducedMotion || !anchorPt) return rawPt;
          const steadyFing = kbScale <= 0.96;
          const followX = allowCross ? 0.85 : (isGame ? 0.34 : (steadyFing ? 0.50 : 0.78));
          const followY = steadyFing ? 0.14 : (isGame ? 0.34 : 0.75);
          const maxDx = allowCross ? 44.0 : (isGame ? 11.0 : (steadyFing ? 16.0 : 18.0));
          const maxDy = steadyFing ? 1.6 : (isGame ? 5.0 : 5.6);
          const minDy = steadyFing ? -1.2 : -3.5;
          const baseY = anchorPt.y;
          const dx = clamp((rawPt.x - anchorPt.x) * followX, -maxDx, maxDx);
          const dy = clamp((rawPt.y - baseY) * followY, minDy, maxDy);
          return { x: anchorPt.x + dx, y: baseY + dy };
        };
        if (armL) {
          const atRestL = !covering && !activeKeyL && !activeMouseL;
          let localL = tgtL;
          if (applyInvLean) {
            if (activeKeyL || activeMouseL) {
              localL = invLean(tgtL);
            } else if (atRestL && anchorRest > 0) {
              const anc = invLean(restL);
              localL = { x: lerp(restL.x, anc.x, anchorRest), y: lerp(restL.y, anc.y, anchorRest) };
            }
          }
          if ((activeKeyL || activeMouseL) && fingL_) {
            if (activeMouseL && !reducedMotion && this._handMap?.left && typeof desk?.mousePos === 'function') {
              const mp = desk.mousePos();
              const mc = mapKb(mp.x, mp.y);
              const wTgt = applyInvLean ? invLean({ x: mc.x, y: mc.y - 10.0 * kbScale }) : { x: mc.x, y: mc.y - 10.0 * kbScale };
              localL = toHandParam('left', wTgt);
            } else {
              const activeItemsL = heldLeftItems.length > 0 ? heldLeftItems : (lastLeft ? [lastLeft] : []);
              const ancL = applyInvLean ? invLean(restL) : restL;
              const solvedL = activeKeyL && hasRollL && restL ? solveContactWrist('left', ancL, activeItemsL, false, phaseL, dtTapL) : null;
              if (solvedL) {
                localL = solvedL;
              } else {
                localL = { x: localL.x - fingL_.off[0], y: localL.y - fingL_.off[1] };
                if (activeKeyL && hasRollL && restL) {
                  const crossL = Boolean(activeMouseR && tgtL && tgtL.x > ancL.x + 28);
                  localL = stabilizePalm(localL, ancL, false, crossL);
                }
              }
            }
          }
          if (!covering && !activeMouseL) {
            // 静止时沿用上一次的前臂形态，并回到该形态自己的静止指尖位（零转角，不在回位时闪切）
            if (!atRestL) this.armLForm = pickArmForm(armL, localL, this.armLForm);
            if (this.armLForm === 1) {
              effArmL = shortArmChain(armL);
              if (atRestL) localL = applyInvLean && anchorRest > 0
                ? { x: lerp(effArmL.tip[0], invLean({ x: effArmL.tip[0], y: effArmL.tip[1] }).x, anchorRest), y: lerp(effArmL.tip[1], invLean({ x: effArmL.tip[0], y: effArmL.tip[1] }).y, anchorRest) }
                : { x: effArmL.tip[0], y: effArmL.tip[1] };
            }
          }
          if (!this.ikLeftPos || reducedMotion) {
            this.ikLeftPos = { x: localL.x, y: localL.y };
            this.ikLeftWrist = wExL;
          } else {
            const effTauL = (isR5Artic && !onDesk) ? tauL : (applyInvLean && atRestL ? Math.min(tauL, 0.032) : tauL);
            // 横向换键走一小段平滑位移（不瞬移），纵向抬指/下压保持干脆
            const tauXL = activeKeyL ? Math.max(effTauL, wristTravelTau(localL.x - this.ikLeftPos.x, this._handMap?.left)) : effTauL;
            this.ikLeftPos.x = damp(this.ikLeftPos.x, localL.x, dt, tauXL);
            this.ikLeftPos.y = damp(this.ikLeftPos.y, localL.y, dt, effTauL);
            this.ikLeftWrist = damp(this.ikLeftWrist, wExL, dt, tauL);
          }
          if (!isR5Artic && (this.slots.armLShoulder || this.slots.armLElbow || this.slots.armLWrist)) {
            const solL = solveLive2dArmIK(effArmL, this.ikLeftPos, this.ikLeftWrist);
            this._setRaw('armLShoulder', solL.shoulderDeg);
            this._setRaw('armLElbow', solL.elbowDeg);
            this._setRaw('armLWrist', solL.wristDeg);
          }
          if (this.slots.handLX) this._setRaw('handLX', this.ikLeftPos.x);
          if (this.slots.handLY) this._setRaw('handLY', this.ikLeftPos.y);
        }

        if (armR) {
          const atRestR = !covering && !activeKeyR && !activeMouseR;
          let localR = tgtR;
          if (applyInvLean) {
            if (activeKeyR || activeMouseR) {
              localR = invLean(tgtR);
            } else if (atRestR && anchorRest > 0) {
              const anc = invLean(restR);
              localR = { x: lerp(restR.x, anc.x, anchorRest), y: lerp(restR.y, anc.y, anchorRest) };
            }
          }
          if ((activeKeyR || activeMouseR) && fingR_) {
            if (activeMouseR && !reducedMotion && this._handMap?.right && typeof desk?.mousePos === 'function') {
              const mp = desk.mousePos();
              const mc = mapKb(mp.x, mp.y);
              const wTgt = applyInvLean ? invLean({ x: mc.x, y: mc.y - 10.0 * kbScale }) : { x: mc.x, y: mc.y - 10.0 * kbScale };
              localR = toHandParam('right', wTgt);
            } else {
              const activeItemsR = heldRightItems.length > 0 ? heldRightItems : (lastRight ? [lastRight] : []);
              const rawAncR = gameModeR ? { x: restR.x + 4.0, y: restR.y } : restR;
              const ancR = applyInvLean ? invLean(rawAncR) : rawAncR;
              const solvedR = activeKeyR && hasRollR && restR ? solveContactWrist('right', ancR, activeItemsR, gameModeR, phaseR, dtTapR) : null;
              if (solvedR) {
                localR = solvedR;
              } else {
                localR = { x: localR.x - fingR_.off[0], y: localR.y - fingR_.off[1] };
                if (activeKeyR && hasRollR && restR) {
                  const crossR = Boolean(activeMouseL && tgtR && tgtR.x < ancR.x - 28);
                  localR = stabilizePalm(localR, ancR, gameModeR, crossR);
                }
              }
            }
          }
          if (!covering && !activeMouseR) {
            if (!atRestR) this.armRForm = pickArmForm(armR, localR, this.armRForm);
            if (this.armRForm === 1) {
              effArmR = shortArmChain(armR);
              if (atRestR) localR = applyInvLean && anchorRest > 0
                ? { x: lerp(effArmR.tip[0], invLean({ x: effArmR.tip[0], y: effArmR.tip[1] }).x, anchorRest), y: lerp(effArmR.tip[1], invLean({ x: effArmR.tip[0], y: effArmR.tip[1] }).y, anchorRest) }
                : { x: effArmR.tip[0], y: effArmR.tip[1] };
            }
          }
          if (!this.ikRightPos || reducedMotion) {
            this.ikRightPos = { x: localR.x, y: localR.y };
            this.ikRightWrist = wExR;
          } else {
            const effTauR = (isR5Artic && !onDesk) ? tauR : (applyInvLean && atRestR ? Math.min(tauR, 0.032) : tauR);
            // 横向换键走一小段平滑位移（不瞬移），纵向抬指/下压保持干脆
            const tauXR = activeKeyR ? Math.max(effTauR, wristTravelTau(localR.x - this.ikRightPos.x, this._handMap?.right)) : effTauR;
            this.ikRightPos.x = damp(this.ikRightPos.x, localR.x, dt, tauXR);
            this.ikRightPos.y = damp(this.ikRightPos.y, localR.y, dt, effTauR);
            this.ikRightWrist = damp(this.ikRightWrist, wExR, dt, tauR);
          }
          if (!isR5Artic && (this.slots.armRShoulder || this.slots.armRElbow || this.slots.armRWrist)) {
            const solR = solveLive2dArmIK(effArmR, this.ikRightPos, this.ikRightWrist);
            this._setRaw('armRShoulder', solR.shoulderDeg);
            this._setRaw('armRElbow', solR.elbowDeg);
            this._setRaw('armRWrist', solR.wristDeg);
          }
          if (this.slots.handRX) this._setRaw('handRX', this.ikRightPos.x);
          if (this.slots.handRY) this._setRaw('handRY', this.ikRightPos.y);
        }

        // 真 10 指独立关节状态更新（供 Live2dView 关节手套渲染：每根手指独立按压、弯曲回弹并精准落在对应发光键帽/鼠标键上）
        this._stepArticulatedHands(now, dt, {
          desk, mapKb, kbScale, mouseOnLeft, wantMouseActive, gameModeR, covering, privActive, reducedMotion,
          heldLeftItems, heldRightItems, activeMouseL, activeMouseR,
          hasLeft: Boolean(armL && fingL), hasRight: Boolean(armR && fingR),
          palmDxL: armL && this.ikLeftPos && restL ? (this.ikLeftPos.x - restL.x) : 0,
          palmDxR: armR && this.ikRightPos && restR ? (this.ikRightPos.x - restR.x) : 0,
        });
      } else {
        this.ikLeftPos = null;
        this.ikRightPos = null;
        this.armLForm = 0;
        this.armRForm = 0;
        this.fingerL = 0;
        this.fingerR = 0;
        this.handLTilt = 0;
        this.handRTilt = 0;
        this.deskLeanX = 0;
        this.deskLeanY = 0;
        this.deskLeanRad = 0;
        this.deskLeanNorm = 0;
        if (this.artHands) {
          this.artHands.left.active = false;
          this.artHands.right.active = false;
        }
      }
      // 五指姿势（0 = 旧拳头/握鼠贴图，1 = 悬停，2..6 = 单指，7..13 = 组合/双指滚奏，14..16 = 蓄势/三指波浪/回撤）
      this._setRaw('fingerL', this.fingerL || 0);
      this._setRaw('fingerR', this.fingerR || 0);
      if (this.slots.handLTilt) this._setRaw('handLTilt', this.handLTilt || 0);
      if (this.slots.handRTilt) this._setRaw('handRTilt', this.handRTilt || 0);
      // 前臂形态选择器（0 = 伸展前臂，1 = 透视缩短前臂，2 = 该手正忙于捂眼/握鼠而隐藏打字臂；R5 左右手错拍 0.50/1.05）
      this._setRaw('armLForm', privActiveL || (mouseOnLeft && this.mouseActive >= 0.5) ? 2 : this.armLForm);
      this._setRaw('armRForm', privActiveR || (!mouseOnLeft && this.mouseActive >= 0.5) ? 2 : this.armRForm);

      // 捂眼偷看（可选 ParamPrivacyPeek）：R4/R5 在捂眼后 650ms 提前指缝偷看并轻摆；R5 退场首 80ms 避开键盘磨砂淡出再放手
      const hasPeek = Boolean(this.slots.privacyPeek);
      const peekReadyStage = 2.75;
      let wantPeek = 0;
      if (hasPeek && !reducedMotion) {
        if (covering) {
          wantPeek = hasPrivStage
            ? (this.r4PrivStage > peekReadyStage ? privacyPeekAtR4(now - this.coverSince) : 0)
            : (this.privacy > 0.92 ? privacyPeekAt(now - this.coverSince) : 0);
        } else if (isR5Artic && hasPrivStage && this.r4PrivStage > 2.86 && (this.peek || 0) > 0.01) {
          wantPeek = this.peek;
        }
      }
      const peekTau = isR5Artic && wantPeek < (this.peek || 0) ? 0.11 : 0.032;
      this.peek = hasPrivStage && !reducedMotion ? damp(this.peek || 0, wantPeek, dt, peekTau) : wantPeek;
      const outPeek = hasPrivStage && this.peek > 0.001 && this.peek < 0.999 ? clearSeam(this.peek, SEAMS_HALF) : this.peek;
      this._setUnit('privacyPeek', outPeek);
      if (!onDesk && this.deskPose < 0.50 && isR5Artic) {
        this.r4PrivProg = 0;
        this.r4PrivStage = 0;
      }
      if (hasPrivStage) this._setRaw('privacyStage', this.r4PrivStage);

      // v4.5 R4/R5 单轴主可见性门控（ParamStandBodyVis / ParamIdleArmsVis）与站姿驱动（Arm-Fix 优先于 3-DOF 关节臂）：
      if (isR4) {
        const deskStandVis = this.deskPose < 0.50 ? 1 : 0;
        const dragStandHi = isR5Drag ? 5.50 : 4.50;
        const dragStandVis = hasDragStage
          ? ((outDragStage < 0.50 || outDragStage > dragStandHi) ? 1 : 0)
          : (effDragMode ? 0 : 1);
        const sleepStandVis = hasSleepStage
          ? (outSleepStage < 0.50 ? 1 : 0)
          : (deepSleep ? 0 : 1);
        this.r4StandBodyVis = deskStandVis * dragStandVis * sleepStandVis;
      }

      if (isR5ArmFix) {
        this._stepR5ArmFixPose(now, dt, {
          eff: fullAct.eff,
          t: fullAct.t,
          miniEdge,
          peeking: isPeeking,
          fullWorkActive,
          isMultiWork,
          workT: this.r4WorkSince ? Math.max(0, (now - this.r4WorkSince) / 1000) : 0,
          deskBlend: this.deskBlend,
          deskPose: this.deskPose,
          dragStage: outDragStage,
          isDrag: action === 'drag',
          dragStillLanding: hasDragStage && action !== 'drag' && (this.r4DragLandActive || outDragStage > 0.001 || this.r5DragLiftT > 0.001),
          sleepStage: outSleepStage,
          sleepCrouch: this.r5SleepCrouch,
          standBodyVis: this.r4StandBodyVis,
          rm: reducedMotion,
        });
        if (this.r5AfSeamFreeze && !reducedMotion) {
          this.actTx = prevActTx;
          this.actTy = prevActTy;
          this.actRad = prevActRad;
          this.lookX = prevLookX;
          this.lookY = prevLookY;
          this.r4VfxPhase = prevR4VfxPhase;
          this._setUnit('actCycle', this.r5PrevActCycle);
          this._setUnit('actPhase', this.r5PrevActPhase);
          // 切层冻结帧同步锁住动作/工作 VFX 与所有副通道进度，防止任何头眼/粒子变化叠在臂部切缝上
          if (this.slots.actBlend) {
            this.r4ActPose = prevR4ActPose;
            this.r4ActProg = prevR4ActProg;
            this.r4ActBlend = prevR4ActBlend;
            this.r4ActStage = prevR4ActStage;
            this._setRaw('actPose', this.r4ActPose);
            this._setUnit('actBlend', this.r4ActBlend);
            if (this.slots.actStage) this._setRaw('actStage', this.r4ActStage);
          }
          if (hasWorkBlend) {
            this.r4WorkMode = prevR4WorkMode;
            this.r4WorkProg = prevR4WorkProg;
            this.r4WorkBlend = prevR4WorkBlend;
            this.r4WorkSub = prevR4WorkSub;
            this.workModeVal = this.r4WorkMode;
            this._setRaw('workMode', this.workModeVal);
            this._setUnit('workBlend', this.r4WorkBlend);
            this._setRaw('workSub', this.r4WorkSub);
          }
          this._setUnit('workBeat', this.r5PrevWorkBeat);
          this._setUnit('workAlt', this.r5PrevWorkAlt);
          this._setUnit('workGaze', this.r5PrevWorkGaze);
          this._setUnit('radarSweep', this.r5PrevRadarSweep);
          if (this.slots.vfxPhase) this._setUnit('vfxPhase', this.r5PrevVfxPhase);
        } else {
          this.r5PrevActCycle = fullAct.cycle;
          this.r5PrevActPhase = fullAct.phase;
          this.r5PrevWorkBeat = curWorkBeat;
          this.r5PrevWorkAlt = curWorkAlt;
          this.r5PrevWorkGaze = curWorkGaze;
          this.r5PrevRadarSweep = curRadarSweep;
          this.r5PrevVfxPhase = curVfxPhase;
        }
      } else if (isR5Artic) {
        this._stepR5ArticPose(now, dt, {
          eff: fullAct.eff,
          t: fullAct.t,
          miniEdge,
          peeking: isPeeking,
          fullWorkActive,
          isMultiWork,
          workT: this.r4WorkSince ? Math.max(0, (now - this.r4WorkSince) / 1000) : 0,
          deskBlend: this.deskBlend,
          deskPose: this.deskPose,
          dragStage: outDragStage,
          isDrag: action === 'drag',
          dragStillLanding: hasDragStage && action !== 'drag' && (this.r4DragLandActive || outDragStage > 0.001 || this.r5DragLiftT > 0.001),
          sleepStage: outSleepStage,
          sleepCrouch: this.r5SleepCrouch,
          rm: reducedMotion,
        });
      }

      const deskSeamFreeze = Boolean(isR5ArmFix && !reducedMotion && poseFade && ((this.deskPose >= 0.50) !== (prevDeskPose >= 0.50)));
      const dragSeamFreeze = Boolean((isR5Drag && fullAct.dragSeamFreeze) || (isR5ArmFix && this.r5AfSeamFreeze) || deskSeamFreeze);
      if (isR4) {
        const actArmVis = this.r4ActBlend < 0.50 ? 1 : 0;
        const microArmVis = this.idleMicroBlend < 0.50 ? 1 : 0;
        const workArmVis = this.r4WorkBlend < 0.50 ? 1 : 0;
        // R5 关节臂就是所有 19 站姿态的共享双臂，故 ParamIdleArmsVis === ParamStandBodyVis（永不因动作/工作闪烁消失）
        this.r4IdleArmsVis = isR5Artic ? this.r4StandBodyVis : (this.r4StandBodyVis * actArmVis * microArmVis * workArmVis);

        let tgtArmL = fullAct.idleArmL || 0;
        let tgtArmR = fullAct.idleArmR || 0;
        let afDirectArm = false;
        let tgtCrouch = reducedMotion ? 0 : (fullAct.crouch || 0);
        if (isR5ArmFix) {
          // Arm-Fix：
          // 1) 桌前近景入/退（deskBlend > 0.01）：-36° 顺滑内收贴合桌面袖轮廓，消除 1184/8672/10784ms 12% 跳切；
          // 2) 站姿过渡边：直写 1:1 求解器预旋角（r5AfEdgeArmL/R），无滞后无冻结错位；
          // 3) 待机(pose=0 且无过渡边)：粗壮闲置臂自然呼吸轻摆；其余归零贴合静帧。
          if (!reducedMotion && (this.deskPose >= 0.50 || this.deskBlend > 0.01) && outDragStage <= 0.001 && outSleepStage <= 0.001) {
            // 延迟至 deskBlend>=0.12 再直写内收双臂，此前沿阻尼柔缓归零，彻底消除 10208->10240 单帧回弹
            const dK = this.deskPose >= 0.50 ? 1 : smoothstep(0.12, DESK_SWAP_R5_BLEND, this.deskBlend);
            tgtArmL = -36 * dK;
            tgtArmR = -36 * dK;
            afDirectArm = this.deskPose >= 0.50 || dK > 0.001;
          } else if (this.r5AfEdgeArmL != null && this.r5AfEdgeArmR != null) {
            tgtArmL = this.r5AfEdgeArmL;
            tgtArmR = this.r5AfEdgeArmR;
            afDirectArm = true;
          } else {
            const afIdleLive = this.r4StandBodyVis > 0.5 && this.r5AfCurPose === 0 && !this.r5AfEdge
              && !fullWorkActive && this.deskBlend <= 0.01 && outDragStage <= 0.001 && outSleepStage <= 0.001 && !reducedMotion;
            if (!afIdleLive) {
              tgtArmL = 0;
              tgtArmR = 0;
            }
          }
          const afPoseBase = AF_POSES[this.r5AfCurPose]?.[0] ?? 1;
          if (this.r5AfEdge || afPoseBase !== 1 || this.r4StandBodyVis < 0.5 || outDragStage > 0.001 || outSleepStage > 0.001 || this.deskBlend > 0.01) {
            tgtCrouch = 0;
          }
        } else if (hasDragStage && outDragStage > 0.001) {
          tgtArmL = 0; tgtArmR = 0;
          tgtCrouch = isR5Drag ? 0 : (outDragStage >= 0.50 && outDragStage <= 4.50 ? Math.max(tgtCrouch, 0.03) : tgtCrouch);
        } else if (hasSleepStage && outSleepStage > 0.001) {
          const slpK = outSleepStage < 0.50 ? smoothstep(0, 0.48, outSleepStage) : 1;
          tgtArmL = isR5Sleep ? 0 : -16 * slpK;
          tgtArmR = isR5Sleep ? 0 : -16 * slpK;
          tgtCrouch = isR5Sleep ? 0 : Math.max(tgtCrouch, 0.28 * slpK);
        } else if (this.r4WorkProg > 0.001) {
          const wK = this.r4WorkBlend < 0.50 ? smoothstep(0, 0.48, this.r4WorkProg) : 1;
          const wArm = this.r4WorkMode === 2 ? -10 : -34;
          tgtArmL = wArm * wK; tgtArmR = wArm * wK;
        } else if (this.deskBlend > 0.01) {
          const dK = this.deskPose < 0.50 ? smoothstep(0, 0.48, this.deskBlend) : 1;
          tgtArmL = -28 * dK; tgtArmR = -28 * dK;
        }
        let tgtChest = fullAct.breathChest ?? 0.5;
        if (clipAlignBreath != null && !reducedMotion) {
          tgtChest = 0.5;
        } else if (hasPrivStage && this.r4PrivProg > 0.01 && !reducedMotion) {
          tgtChest = 0.5 + 0.22 * Math.sin((this.elapsed * Math.PI * 2) / 2.2) * smoothstep(0.45, 1.0, this.r4PrivProg);
        } else if (this.r4WorkBlend > 0.05 && !reducedMotion) {
          tgtChest = 0.5 + 0.22 * Math.sin((this.elapsed * Math.PI * 2) / (this.r4WorkMode === 2 ? 1.15 : 1.9)) * smoothstep(0.45, 1.0, this.r4WorkBlend);
        }
        if (reducedMotion) {
          this.r4IdleArmL = 0;
          this.r4IdleArmR = 0;
          this.r4BreathChest = fullAct.breathChest ?? 0.5;
          this.r4Crouch = 0;
        } else {
          if (afDirectArm || this.r4IdleArmsVis < 0.5) {
            this.r4IdleArmL = tgtArmL;
            this.r4IdleArmR = tgtArmR;
          } else if (!dragSeamFreeze) {
            this.r4IdleArmL = damp(this.r4IdleArmL, tgtArmL, dt, 0.036);
            this.r4IdleArmR = damp(this.r4IdleArmR, tgtArmR, dt, 0.036);
          }
          if (!dragSeamFreeze) this.r4BreathChest = damp(this.r4BreathChest, tgtChest, dt, 0.06);
          if (this.r4StandBodyVis < 0.5) {
            this.r4Crouch = tgtCrouch;
          } else if (!dragSeamFreeze) {
            this.r4Crouch = damp(this.r4Crouch, tgtCrouch, dt, 0.028);
          }
        }
        this._setUnit('standBodyVis', this.r4StandBodyVis);
        this._setUnit('idleArmsVis', this.r4IdleArmsVis);
        this._setRaw('idleArmL', this.r4IdleArmL);
        this._setRaw('idleArmR', this.r4IdleArmR);
        this._setUnit('breathChest', this.r4BreathChest);
        this._setUnit('crouch', this.r4Crouch);
      }

      // 头/身/眼角与微动态（配置 deskLean 时叠加柔和 2.5D 头身视线跟随；整体刚性倾斜已负责身体侧倾，
      // 故 bodyX / bodyZ 只轻量跟随，避免叠加旋转把袖子层带离手套）
      const thinkTilt = !isR4 && state === 'work' && phase === 'thinking' ? 0.22 : 0;
      const sleepTilt = hasSleepStage
        ? -0.26 * smoothstep(0.05, 1.4, outSleepStage)
        : (sleeping ? -0.26 : 0);
      // 左右手按键带来的头身微摆：先低通平滑，五指模型保持沉稳不随每键左右甩头或上下点头
      const hasFingHead = Boolean(this.config.armIk?.left?.fingers?.index || this.config.armIk?.right?.fingers?.index);
      if (!dragSeamFreeze) {
        this.keyBounceS = reducedMotion ? 0 : damp(this.keyBounceS || 0, this.leftDown - this.rightDown, dt, hasFingHead ? 0.20 : 0.14);
      }
      const keyBounce = this.keyBounceS * (hasFingHead ? 0.022 : 0.06);
      const leanFollow = this.config.deskLean ? clamp(this.config.deskLean.follow != null ? Number(this.config.deskLean.follow) : 0.42, 0, 1.5) : 0;
      const ln = this.deskLeanNorm * leanFollow;
      const lnAbs = Math.abs(ln);
      const lifeHeadY = life.live ? life.headY - life.nod * 0.55 - life.drowsy * 0.25 : 0;
      const privHeadY = (hasPrivStage ? -0.10 : -0.18) * Math.max(0, this.privPulse || 0)
        + (hasPrivStage ? 0.07 : 0.10) * Math.max(0, -(this.privPulse || 0));
      const privShyW = hasPrivStage && !reducedMotion ? smoothstep(0.55, 1.0, this.r4PrivProg) : 0;
      const privShyAx = privShyW ? 0.14 * Math.sin(this.elapsed * 2.2) * privShyW : 0;
      const privShyAz = privShyW ? 0.12 * Math.sin(this.elapsed * 1.9 + 0.5) * privShyW : 0;
      const swapHeadY = -0.08 * Math.abs(this.deskSwapPulse || 0) - 0.14 * deskLeadLean;
      const sleepTransHeadY = hasSleepStage && outSleepStage > 0.01 && outSleepStage < (isR5Sleep ? 3.5 : 2.5)
        ? (isR5Sleep ? -0.06 : -0.08) * smoothstep(0, 1.8, outSleepStage)
        : 0;
      const lBaseX = dragSeamFreeze ? this.r5PrevLBaseX : (this.r5PrevLBaseX = (fullAct.overrideLook ? 0 : this.lookX));
      const lBaseY = dragSeamFreeze ? this.r5PrevLBaseY : (this.r5PrevLBaseY = (fullAct.overrideLook ? 0 : this.lookY));
      // R4/R5 全身动作头身眼通道统一低通阻尼：R5 切换首 96ms 软启（hTau 0.145->0.068），Drag 跨缝单帧冻结头眼杜绝叠加超 8%
      if (isR4 && !reducedMotion) {
        if (!dragSeamFreeze) {
          const isDragDirect = hasDragStage ? (action === 'drag' || outDragStage > 0.001) : (action === 'drag');
          const r5Soft = isR5Artic && !isDragDirect && this.r5TransAge < 0.096 ? smoothstep(0, 0.096, this.r5TransAge) : 1;
          const hTau = isDragDirect ? 0.025 : lerp(isR5ArmFix ? 0.28 : 0.145, 0.068, r5Soft);
          const eTau = isDragDirect ? 0.025 : lerp(isR5ArmFix ? 0.22 : 0.115, 0.055, r5Soft);
          this.actHeadAx = damp(this.actHeadAx, fullAct.ax, dt, hTau);
          this.actHeadAy = damp(this.actHeadAy, fullAct.ay, dt, hTau);
          this.actHeadAz = damp(this.actHeadAz, fullAct.az, dt, hTau);
          this.actHeadEx = damp(this.actHeadEx, fullAct.ex, dt, hTau);
          this.actHeadEy = damp(this.actHeadEy, fullAct.ey, dt, hTau);
          this.actHeadBx = damp(this.actHeadBx, fullAct.bx, dt, hTau);
          this.actHeadBy = damp(this.actHeadBy, fullAct.by, dt, hTau);
          this.actHeadBz = damp(this.actHeadBz, fullAct.bz, dt, hTau);
          this.actEyeMul = damp(this.actEyeMul, fullAct.eyeMul ?? 1, dt, eTau);
        }
      } else {
        this.actHeadAx = fullAct.ax;
        this.actHeadAy = fullAct.ay;
        this.actHeadAz = fullAct.az;
        this.actHeadEx = fullAct.ex;
        this.actHeadEy = fullAct.ey;
        this.actHeadBx = fullAct.bx;
        this.actHeadBy = fullAct.by;
        this.actHeadBz = fullAct.bz;
        this.actEyeMul = fullAct.eyeMul ?? 1;
      }
      // R4/R5 悬空期间冻结 ParamBodyAngleX/Y/Z = 0，彻底防止 DeformBodyZBreath 拖偏揪起布尖支点
      const dragBodyScale = isR5Drag
        ? (outDragStage >= 0.50 && outDragStage <= 5.50 ? 0 : (outDragStage > 5.50 ? smoothstep(5.52, 5.95, outDragStage) : (1 - smoothstep(0.05, 0.45, outDragStage))))
        : (hasDragStage ? (1 - smoothstep(2.0, 2.5, outDragStage)) : 1);
      this._setSigned('eyeX', clamp(lBaseX + ln * 0.65 + (life.eyeDart || 0) + this.actHeadEx, -1, 1));
      this._setSigned('eyeY', clamp(lBaseY + this.actHeadEy, -1, 1));
      this._setSigned('angleX', clamp(lBaseX * 0.78 + keyBounce + ln * 1.05 + privShyAx + this.actHeadAx, -1, 1));
      const keyHeadDip = hasFingHead ? 0.02 : 0.07;
      let angleYNorm = clamp(lBaseY * 0.65 - (this.leftDown + this.rightDown) * keyHeadDip - lnAbs * 0.26 + lifeHeadY + privHeadY + swapHeadY + sleepTransHeadY + this.actHeadAy, -1, 1);
      // Group F 防黑团硬锁：sleep/flop >= -4.4°（norm >= -0.145），doze/empty/yawn >= -5.4°（norm >= -0.178）
      if (isR4) {
        if (deepSleep || (hasSleepStage && outSleepStage > 0.05)) {
          angleYNorm = Math.max(angleYNorm, -0.145);
        } else if (state === 'doze' || fullAct.pose === ACT_POSE.doze
          || (mood === 'empty' && !onDesk) || fullAct.pose === ACT_POSE.empty
          || action === 'yawn' || fullAct.pose === ACT_POSE.yawn) {
          angleYNorm = Math.max(angleYNorm, -0.178);
        }
      }
      this._setSigned('angleY', angleYNorm);
      this._setSigned('angleZ', clamp(lBaseX * -0.28 + (fullAct.active ? 0 : thinkTilt + sleepTilt) + keyBounce + ln * 0.5 + privShyAz + this.actHeadAz, -1, 1));
      this._setSigned('bodyX', clamp(lBaseX * 0.36 + keyBounce * 0.7 + ln * 0.3 + this.actHeadBx, -1, 1) * dragBodyScale);
      this._setSigned('bodyY', clamp(lBaseY * 0.22 + (life.live ? -life.nod * 0.18 : 0) + this.actHeadBy, -1, 1) * dragBodyScale);
      this._setSigned('bodyZ', clamp(lBaseX * -0.14 + keyBounce * 0.5 + ln * 0.3 + this.actHeadBz, -1, 1) * dragBodyScale);

      // Group F：低头/困倦/睡眠态平滑抬起中央白发刘海（ParamBangLift）+ 区分开心弯弧 / 宁静睡眼弧（ParamEyeCloseStyle）
      if (this.slots.bangLift) {
        if (!dragSeamFreeze || reducedMotion) {
          let tgtBang = 0;
          if (deepSleep || (hasSleepStage && outSleepStage > 0.05)) tgtBang = 0.72;
          else if (state === 'doze' && !onDesk) tgtBang = fullAct.snapAwake ? 0.15 : 0.72;
          else if (mood === 'empty' && !onDesk) tgtBang = 0.62;
          else if (action === 'yawn') tgtBang = 0.58;
          else if (angleYNorm < -0.06) tgtBang = clamp((-angleYNorm - 0.06) / 0.24, 0, 0.55);
          this.r5BangLift = reducedMotion ? tgtBang : damp(this.r5BangLift, tgtBang, dt, 0.06);
        }
        this._setUnit('bangLift', this.r5BangLift);
      }
      if (this.slots.eyeCloseStyle) {
        if (!dragSeamFreeze || reducedMotion) {
          const useSleepCurve = Boolean(
            deepSleep || (hasSleepStage && outSleepStage > 0.05)
            || (state === 'doze' && !onDesk && !fullAct.snapAwake)
            || action === 'yawn'
            || (mood === 'empty' && !onDesk)
            || action === 'dizzy'
            || (action === 'wake' && fullAct.t < 0.42)
            || (life.drowsy || 0) > 0.4,
          );
          this.r5EyeCloseStyle = useSleepCurve ? 1 : 0;
        }
        this._setUnit('eyeCloseStyle', this.r5EyeCloseStyle);
      }

      // 呼吸（切层冻结帧保持上一帧值；透明动作片段交接窗口内平滑收敛至 01 呼吸基准并相位锁定，退出叠化后无缝延续自然呼吸）
      if (this.config.breath !== false && !reducedMotion) {
        if (dragSeamFreeze) {
          this._setUnit('breath', this.r5PrevBreath);
        } else {
          const period = sleeping ? 4.8 : (isR4 ? 2.6 : 3.2);
          const baseTheta = (this.elapsed * Math.PI * 2) / period;
          if (clipAlignBreath != null && Number.isFinite(Number(clipAlignBreath))) {
            const bAnchor = clamp(Number(clipAlignBreath), 0, 1);
            this.actBreath = clipSnapBreath
              ? bAnchor
              : damp(this.actBreath ?? bAnchor, bAnchor, dt, 0.018);
            this.breathPhaseOffset = Math.asin(clamp(2 * this.actBreath - 1, -1, 1)) - baseTheta;
          } else {
            const bWave = 0.5 + 0.5 * Math.sin(baseTheta + (this.breathPhaseOffset || 0));
            const bTgt = (!isR4 && fullAct.breathOverride != null) ? clamp(fullAct.breathOverride, 0, 1) : bWave;
            this.actBreath = damp(this.actBreath ?? bWave, bTgt, dt, (!isR4 && fullAct.breathOverride != null) ? 0.075 : 0.14);
          }
          this.r5PrevBreath = this.actBreath;
          this._setUnit('breath', this.actBreath);
        }
      }

      // 键鼠参数（BongoCat 标准 + 扩展）
      this._setUnit('leftHandDown', this.config.armIk?.left?.fingers?.index ? 0 : this.leftDown);
      this._setUnit('rightHandDown', this.config.armIk?.right?.fingers?.index ? 0 : this.rightDown);
      this._setSigned('leftHandX', this.leftX);
      this._setSigned('leftHandY', this.leftY);
      this._setSigned('rightHandX', this.rightX);
      this._setSigned('rightHandY', this.rightY);
      this._setSigned('mouseX', this.mouseX);
      this._setSigned('mouseY', this.mouseY);
      // 五指模式下鼠标按键由手指表现（桌面鼠标本身仍会亮），不再叠旧握鼠贴图的按键反光
      const mouseArmFingers = Boolean((mouseOnLeft ? this.config.armIk?.left : this.config.armIk?.right)?.fingers?.index);
      this._setUnit('mouseLeft', mouseArmFingers ? 0 : this.mouseLeft);
      this._setUnit('mouseRight', mouseArmFingers ? 0 : this.mouseRight);
      this._setUnit('mouseActive', this.mouseActive);
      this._setUnit('privacy', privParam);

      // 表情覆盖/叠乘/叠加（doze 惊醒瞬间切 Surprised 并解锁 sleeping 闭眼覆写，清晰露出高亮蓝眼；Arm-Fix 探头首 128ms 柔缓延迟 Smile 切入）
      const delayPeekExpr = Boolean(isR5ArmFix && !reducedMotion && fullAct.eff === 'peek' && isPeeking && fullAct.t < 0.128);
      const effExpr = fullAct.snapAwake
        ? pickExpr('poke', 'startle', 'Surprised')
        : ((delayPeekExpr || fullAct.clearExpr) ? '' : (fullAct.expr || exprState));
      this._syncExpression(effExpr, dragSeamFreeze ? 0 : dt, reducedMotion);
      // 桌前小表情（叠在状态表情之上，按权重淡入淡出）
      for (const [name, w] of [['deskFrown', 0.6 * (life.frown || 0)], ['deskEnter', 0.4 * (life.enterSmile || 0)], ['deskDrowsy', life.drowsy || 0]]) {
        if (w < 0.005) continue;
        const k = this._reactionExpression(name);
        if (k) this._applyExprParams(this.expressions[k], w);
      }

      // 眨眼（在表情之后相乘，防止表情把闭眼撑开；动作片段交接窗口保持睁眼防叠化重影；doze snap-awake 惊醒拍解锁 sleeping 闭眼）
      const blinkSleeping = (sleeping && !fullAct.snapAwake) || (hasSleepStage && this.r4SleepStage > 1.2);
      if (clipHoldEyeOpen && !reducedMotion) {
        this.eyeOpen = clipSnapBreath ? 1 : damp(this.eyeOpen, 1, dt, 0.02);
        this.blinkPhase = 0;
        this.nextBlinkAt = Math.max(this.nextBlinkAt || 0, now + 900);
      } else if (!dragSeamFreeze) {
        this._stepBlink(now, dt, blinkSleeping, covering, reducedMotion);
      }
      // 专注快打时眼睛微眯；伸懒腰或全身动作（挥手/庆祝笑眼/打盹/多任务扶额）按系数收眼
      const effWorkEyeMul = dragSeamFreeze ? this.r5PrevWorkEyeMul : (this.r5PrevWorkEyeMul = workEyeMul);
      const lifeEye = (life.live ? (1 - 0.16 * (life.focus || 0)) * (life.eyeMul ?? 1) : 1) * this.actEyeMul * effWorkEyeMul;
      for (const idx of this.blinkIndices) {
        p.values[idx] = clamp(p.values[idx] * this.eyeOpen * lifeEye, p.minimumValues[idx], p.maximumValues[idx]);
      }
      const effSnapAwakeAmt = dragSeamFreeze ? this.r5PrevSnapAwakeAmt : (this.r5PrevSnapAwakeAmt = fullAct.snapAwakeAmt || 0);
      if (effSnapAwakeAmt > 0.25) {
        const awakeOpen = clamp(effSnapAwakeAmt * 1.05, 0.78, 1.0);
        for (const idx of this.blinkIndices) {
          const normalOpen = clamp(p.defaultValues[idx] > 0 ? p.defaultValues[idx] : 1, p.minimumValues[idx], p.maximumValues[idx]);
          p.values[idx] = Math.max(p.values[idx], normalOpen * awakeOpen);
        }
      }
      if (this.peek > 0 && this.slots.eyeLOpen) {
        // 偷看：角色左眼（画面右侧那只）在挪开的手后面睁开
        for (const idx of this.slots.eyeLOpen) {
          const normalOpen = clamp(p.defaultValues[idx] > 0 ? p.defaultValues[idx] : 1, p.minimumValues[idx], p.maximumValues[idx]);
          p.values[idx] = Math.max(p.values[idx], normalOpen * this.peek);
        }
      }

      // v4.5 R4 全量 physics3 物理输入：舞台加速度（ParamAccelX/Y）+ 相对真实世界重力倾角（ParamGravityTilt）
      const dragRef = action === 'drag' && opts?.dragAt && Number.isFinite(opts.dragAt.x) && Number.isFinite(opts.dragAt.y) ? opts.dragAt : null;
      const stageX = this.actTx + this.deskLeanX * this.deskBlend + (dragRef ? dragRef.x * 0.28 : 0);
      const stageY = this.actTy + this.deskLeanY * this.deskBlend + (dragRef ? dragRef.y * 0.28 : 0);
      const effGravRad = miniEdge === 'top' ? Math.PI : -(this.actRad + this.deskLeanRad * this.deskBlend);
      if (reducedMotion || !this.physHasPrev) {
        this.physPrevX = stageX;
        this.physPrevY = stageY;
        this.physPrevVx = 0;
        this.physPrevVy = 0;
        this.physAccelX = 0;
        this.physAccelY = 0;
        this.physGravTilt = 0;
        this.physHasPrev = true;
      } else if (!dragSeamFreeze) {
        const vx = clamp((stageX - this.physPrevX) / dt, -900, 900);
        const vy = clamp((stageY - this.physPrevY) / dt, -900, 900);
        const rawAx = clamp((vx - this.physPrevVx) / Math.max(dt, 0.016) / 2600, -1, 1);
        const rawAy = clamp((vy - this.physPrevVy) / Math.max(dt, 0.016) / 2600, -1, 1);
        this.physPrevX = stageX;
        this.physPrevY = stageY;
        this.physPrevVx = vx;
        this.physPrevVy = vy;
        const tgtAx = clamp(rawAx * 0.65 - (vx / 140) * 0.35, -1, 1);
        const tgtAy = clamp(rawAy * 0.65 - (vy / 140) * 0.35, -1, 1);
        this.physAccelX = damp(this.physAccelX, tgtAx, dt, 0.045);
        this.physAccelY = damp(this.physAccelY, tgtAy, dt, 0.045);
        this.physGravTilt = miniEdge === 'top' ? 0 : clamp(effGravRad / (Math.PI / 4), -1, 1);
      }
      this._setSigned('accelX', this.physAccelX);
      this._setSigned('accelY', this.physAccelY);
      this._setSigned('gravityTilt', this.physGravTilt);

      // 物理钟摆（连续真实世界重力方向 gravityRad：倒挂时 Math.PI 翻转，悬空/倾身时沿 -actRad 真实垂落；切层冻结帧仅重放上一帧输出，杜绝单帧归零闪跳）
      if (this.physicsRig && !reducedMotion) {
        if (dragSeamFreeze) this.physicsRig.applyOutputs(p);
        else this.physicsRig.step(p, dt, { gravityRad: effGravRad });
      }

      // 部件互斥
      this._stepPose(dt);
      // 服装/模型持久覆盖（partOpacities / params / expression），置于动作与互斥之后
      this._applyOutfitOverrides();

      if (typeof this.model.update === 'function') this.model.update();
    }

    /** 切换 toggle / textures 服装时原地更新配置并恢复旧的部件覆盖。 */
    applyOutfitConfig(nextConfig) {
      const parts = this.model?.parts;
      if (parts?.opacities && this._appliedPartOverrides?.size) {
        for (const idx of this._appliedPartOverrides) {
          parts.opacities[idx] = this._defaultPartOpacities ? this._defaultPartOpacities[idx] : 1;
        }
        this._appliedPartOverrides.clear();
      }
      this.config = nextConfig && typeof nextConfig === 'object' ? { ...nextConfig } : {};
      this.frontMask = buildFrontMask(this.model, this.config.frontParts);
      this.groundMask = buildFrontMask(this.model, this.config.groundParts);
      this._handMap = null;
      this._applyOutfitOverrides();
      try { if (typeof this.model?.update === 'function') this.model.update(); } catch { /* ignore */ }
    }

    /** 在每帧动作与互斥之后持久施加服装的参数、表情与部件不透明度覆盖。 */
    _applyOutfitOverrides() {
      const cfg = this.config;
      if (!cfg) return;
      const p = this.model?.parameters;
      if (p && cfg.params && typeof cfg.params === 'object') {
        for (const [id, rawVal] of Object.entries(cfg.params)) {
          const idx = this.paramIndex.get(id);
          const v = Number(rawVal);
          if (idx != null && Number.isFinite(v)) {
            p.values[idx] = clamp(v, p.minimumValues[idx], p.maximumValues[idx]);
          }
        }
      }
      if (p && typeof cfg.expression === 'string' && cfg.expression) {
        const key = this._resolveExpression(cfg.expression);
        const expr = key ? this.expressions?.[key] : null;
        if (expr && Array.isArray(expr.Parameters)) {
          for (const param of expr.Parameters) {
            const idx = this.paramIndex.get(param?.Id);
            const v = Number(param?.Value);
            if (idx == null || !Number.isFinite(v)) continue;
            const blend = param.Blend || 'Add';
            let cur = p.values[idx];
            if (blend === 'Multiply') cur = cur * v;
            else if (blend === 'Overwrite') cur = v;
            else cur = cur + v;
            p.values[idx] = clamp(cur, p.minimumValues[idx], p.maximumValues[idx]);
          }
        }
      }
      const parts = this.model?.parts;
      if (parts?.opacities && cfg.partOpacities && typeof cfg.partOpacities === 'object') {
        const entries = Object.entries(cfg.partOpacities);
        for (let e = 0; e < entries.length; e++) {
          const [pat, rawOp] = entries[e];
          const op = clamp(Number(rawOp), 0, 1);
          if (!Number.isFinite(op)) continue;
          if (pat.endsWith('*')) {
            const prefix = pat.slice(0, -1);
            for (let i = 0; i < (parts.count || 0); i++) {
              const id = parts.ids?.[i];
              if (typeof id === 'string' && id.startsWith(prefix)) {
                parts.opacities[i] = op;
                this._appliedPartOverrides.add(i);
              }
            }
          } else {
            const idx = this.partIndex.get(pat);
            if (idx != null) {
              parts.opacities[idx] = op;
              this._appliedPartOverrides.add(idx);
            }
          }
        }
      }
    }

    /** 双缓冲换装时从旧控制器继承镜头、视线、呼吸与桌面状态，避免切换瞬跳。 */
    copyContinuityFrom(prev) {
      if (!prev) return;
      const keys = [
        'deskBlend', 'deskPose', 'deskTarget', 'onDesk', 'lookX', 'lookY',
        'elapsed', 'eyeOpen', 'nextBlinkAt', 'blinkPhase', 'miniEdge',
        'privacy', 'privActive', 'workModeVal', 'r4WorkMode', 'r4SleepStage',
        'deskLeanX', 'deskLeanY', 'deskLeanRad', 'deskLeanNorm', 'typeEnergy',
        '_artLastPressedAt', 'hasStepped',
      ];
      for (const k of keys) {
        if (prev[k] !== undefined) this[k] = prev[k];
      }
      if (prev.artHands) this.artHands = prev.artHands;
    }

    /** 更新真 10 指独立关节运动学：10 根手指各自独立按压/抬起/跟随键帽或鼠标按键，零离散猫爪硬切。 */
    _stepArticulatedHands(now, dt, ctx) {
      if (!this.artHands) this.artHands = { left: createArtHandState(), right: createArtHandState() };
      const {
        desk, mapKb, kbScale, mouseOnLeft, wantMouseActive, gameModeR, covering, privActive, reducedMotion,
        heldLeftItems, heldRightItems, activeMouseL, activeMouseR, hasLeft, hasRight, palmDxL, palmDxR,
      } = ctx;
      const mouseBusy = Boolean(wantMouseActive);

      // 1) 吸收 desk.pressed 新增短促敲击事件（即使物理抬键早于渲染帧，也能保留清晰独立的单指点按与精准键槽映射）
      const pressed = Array.isArray(desk?.pressed) ? desk.pressed : null;
      if (pressed && pressed.length && !covering) {
        let maxSeen = this._artLastPressedAt || 0;
        for (let i = 0; i < pressed.length; i++) {
          const p = pressed[i];
          if (!p || !(p.at > (this._artLastPressedAt || 0))) continue;
          if (p.at > maxSeen) maxSeen = p.at;
          const loc = artKeyLocalCenter(p.row, p.col);
          let side = loc.x < 120 ? 'left' : 'right';
          if (mouseBusy) side = mouseOnLeft ? 'right' : 'left';
          const useGame = side === 'right' && gameModeR;
          const finger = useGame ? gameFingerOf(p) : touchTypeFinger(p, side);
          const hand = this.artHands[side];
          const fs = hand?.fingers?.[finger];
          if (fs) {
            const pt = artKeyTargetPoint(p.row, p.col, side, mapKb);
            fs.tapX = pt.x;
            fs.tapY = pt.y;
            fs.tapR = pt.r;
            fs.tapS = pt.s;
            // 同指再次落键时即使还没回到悬停位，也要先松开上一拍。DeskState 已滤掉系统长按重复。
            fs.reboundUntil = fs.press > 0.35 && !useGame ? p.at + 22 : 0;
            const frameMs = dt * 1000;
            const tapMs = clamp(frameMs * 2 + 3, ART_TAP_MS, 74);
            fs.tapUntil = p.at + tapMs;
            fs.key = p.key || '';
          }
        }
        this._artLastPressedAt = maxSeen;
      }

      const updateSide = (side, enabled, heldItems, isMouse, isGame, palmDx) => {
        const hand = this.artHands[side];
        hand.active = Boolean(enabled && !privActive);
        hand.mode = isMouse ? 'mouse' : 'kb';
        hand.gameMode = Boolean(isGame);
        if (!hand.active) { hand.grip = 0; return; }
        // 握上、离开鼠标时，手的倾斜平滑过渡
        hand.grip = reducedMotion ? Number(isMouse) : damp(hand.grip || 0, Number(isMouse), dt, 0.06);

        // 收集当前物理按住的每根手指（同一只手可同时按 2/3/4/5 根手指，精确绑定到目标键帽）
        const heldMap = new Map();
        for (let i = 0; i < heldItems.length; i++) {
          const it = heldItems[i];
          const f = isGame ? gameFingerOf(it) : touchTypeFinger(it, side);
          if (!heldMap.has(f)) {
            const pt = artKeyTargetPoint(it.row, it.col, side, mapKb);
            heldMap.set(f, { ...pt, key: it.key || '' });
          }
        }

        // 计算该手 5 根手指的自然待命/悬停目标位（游戏态保持标准 WASD+Shift+Space 阵型，打字态保持 ASDF/JKL; 阵型）
        const keyPt = (r, c, dx = 0, dy = 0) => {
          const loc = artKeyLocalCenter(r, c);
          return mapKb(loc.x + dx, loc.y + dy);
        };
        const restTargets = {};
        if (isMouse && typeof desk?.mousePos === 'function') {
          const mp = desk.mousePos();
          const mc = mapKb(mp.x, mp.y);
          hand.mousePt = mc;
          hand.gripPt = mc;
          const bs = side === 'left' ? -1 : 1;
          restTargets.index = { x: mc.x - 4.4 * bs * kbScale, y: mc.y + 4.8 * kbScale };
          restTargets.middle = { x: mc.x + 4.4 * bs * kbScale, y: mc.y + 5.2 * kbScale };
          restTargets.thumb = { x: mc.x - 11.2 * bs * kbScale, y: mc.y - 0.5 * kbScale };
          restTargets.ring = { x: mc.x + 9.8 * bs * kbScale, y: mc.y + 1.4 * kbScale };
          restTargets.pinky = { x: mc.x + 11.8 * bs * kbScale, y: mc.y - 2.4 * kbScale };
        } else {
          hand.mousePt = null;
          const driftX = clamp(palmDx * 0.42, -8.5, 8.5);
          if (side === 'right') {
            if (isGame) {
              restTargets.thumb = keyPt(3, 4, 14, 0);
              restTargets.index = keyPt(1, 2, 0, 0);   // D
              restTargets.middle = keyPt(0, 1, 0, -1.5); // W
              restTargets.ring = keyPt(1, 0, 0, 0);    // A
              restTargets.pinky = keyPt(2, 0, 0, 0);   // Shift
            } else {
              restTargets.thumb = keyPt(3, 4, 12 + driftX * 0.6, 0);
              restTargets.index = keyPt(1, 3, driftX, 0);  // F
              restTargets.middle = keyPt(1, 2, driftX, 0); // D
              restTargets.ring = keyPt(1, 1, driftX, 0);   // S
              restTargets.pinky = keyPt(1, 0, driftX, 0);  // A
            }
          } else {
            restTargets.thumb = keyPt(3, 4, -22 + driftX * 0.6, 0);
            restTargets.index = keyPt(1, 6, driftX, 0);  // J
            restTargets.middle = keyPt(1, 7, driftX, 0); // K
            restTargets.ring = keyPt(1, 8, driftX, 0);   // L
            restTargets.pinky = keyPt(1, 8, driftX, 0);  // ; / Enter
          }
        }

        // 先确定各指本帧的目标按压值与目标坐标
        const rawPress = {};
        for (const f of ART_FINGER_ORDER) {
          const fs = hand.fingers[f];
          const held = heldMap.get(f) || null;
          let targetPress = 0;
          let tx = restTargets[f].x;
          let ty = restTargets[f].y;

          if (isMouse) {
            fs.tapUntil = 0;
            fs.reboundUntil = 0;
            fs.targetR = -1;
            fs.targetS = -1;
            fs.slotKey = '';
            if (f === 'index') targetPress = desk?.mouseLeft ? 1 : 0;
            else if (f === 'middle') targetPress = desk?.mouseRight ? 1 : 0;
            else targetPress = 0.14;
            fs.key = targetPress > 0.5 ? (f === 'index' ? 'LMB' : 'RMB') : '';
          } else if (held) {
            targetPress = 1;
            tx = held.x;
            ty = held.y;
            fs.targetR = held.r;
            fs.targetS = held.s;
            fs.slotKey = held.slotKey;
            fs.key = held.key;
          } else if (now < fs.tapUntil) {
            targetPress = 1;
            tx = fs.tapX;
            ty = fs.tapY;
            fs.targetR = fs.tapR;
            fs.targetS = fs.tapS;
            fs.slotKey = `${fs.tapR}:${fs.tapS}`;
          } else {
            fs.key = '';
            if (fs.press < 0.08) {
              fs.targetR = -1;
              fs.targetS = -1;
              fs.slotKey = '';
            }
          }
          const rebound = !reducedMotion && !isGame && now < fs.reboundUntil;
          if (rebound) targetPress = 0;
          rawPress[f] = targetPress;

          if (reducedMotion || !fs.hasTip) {
            fs.press = targetPress;
            fs.tipX = tx;
            fs.tipY = ty;
            fs.hasTip = true;
          } else {
            const tauP = targetPress > fs.press ? 0.018 : 0.024;
            const tauT = targetPress > 0.5 ? 0.015 : 0.064;
            fs.press = damp(fs.press, targetPress, dt, rebound ? 0.010 : tauP);
            fs.tipX = damp(fs.tipX, tx, dt, tauT);
            fs.tipY = damp(fs.tipY, ty, dt, tauT);
          }
        }

        // 真实肌腱微联动：按下一指时相邻非按压手指有极轻微的跟随感，绝不僵硬张爪
        const neigh = {
          thumb: ['index'],
          index: ['middle'],
          middle: ['index', 'ring'],
          ring: ['middle', 'pinky'],
          pinky: ['ring'],
        };
        for (const f of ART_FINGER_ORDER) {
          const fs = hand.fingers[f];
          let sym = 0;
          if (rawPress[f] < 0.5) {
            for (const nb of neigh[f]) sym = Math.max(sym, (hand.fingers[nb]?.press || 0) * 0.14);
          }
          fs.sympathy = reducedMotion ? sym : damp(fs.sympathy || 0, sym, dt, 0.06);
        }
      };

      updateSide('left', hasLeft, heldLeftItems, activeMouseL, false, palmDxL);
      updateSide('right', hasRight, heldRightItems, activeMouseR, gameModeR, palmDxR);
    }
  }

  /* ---------- WebGL 渲染器 ---------- */

  const VERT_SRC = `
    attribute vec2 a_pos;
    attribute vec2 a_uv;
    uniform vec4 u_mat;
    uniform vec4 u_lean;
    uniform vec2 u_pivot;
    uniform vec2 u_scale;
    varying vec2 v_uv;
    void main() {
      float nx = a_pos.x * u_mat.x + u_mat.z;
      float ny = a_pos.y * u_mat.y + u_mat.w;
      float sx = (nx + 1.0) * 144.0;
      float sy = (1.0 - ny) * 112.0;
      float dx = (sx - u_pivot.x) * u_scale.x;
      float dy = (sy - u_pivot.y) * u_scale.y;
      float wx = u_pivot.x + u_lean.x + dx * u_lean.z - dy * u_lean.w;
      float wy = u_pivot.y + u_lean.y + dx * u_lean.w + dy * u_lean.z;
      gl_Position = vec4(wx / 144.0 - 1.0, 1.0 - wy / 112.0, 0.0, 1.0);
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
      this.quadUvBuf = null;
      this.quadIdxBuf = null;
      this.uvBufs = [];
      this.idxBufs = [];
      this.textures = [];
      this.bgTex = null;
      this.workLaptopTex = null;
      this._workLaptopActive = false;
      this.leftKeyTex = new Map();
      this.rightKeyTex = new Map();
      this.actionClips = new Map();
      this.actionTransitions = new Map();
      this._transitionClipsByKey = new Map();
      this._lazyTransitionLru = [];
      this._fetchClip = null;
      this._clipPlay = null;
      this._clipPending = null;
      this._poseAnchor = '01';
      this._bridgeQueue = [];
      this._windDown = null;
      this._peakCatchup = null;
      this._pendingDirectEntry = null;
      this._completedDirectTo = null;
      this._absorbedWakeSerial = -1;
      this._absorbedFlopSerial = -1;
      this._clipDirty = false;
      this._fade = null;
      this._fadeTex = null;
      this._stepNow = 0;
      this._renderedAt = -1;
      this._onClipFrame = null;
      this._onStatus = null;
      this._pageHidden = false;
      this._hiddenAt = 0;
      this.maskFbo = null;
      this.maskTex = null;
      this.maskW = 0;
      this.maskH = 0;

      this.core = null;
      this.flags = null;
      this.moc = null;
      this.model = null;
      this.ctrl = null;
      this._fingerStickerMask = null;
      this._leftFingerStickers = null;
      this._rightFingerStickers = null;
      this._leftHoverIdx = -1;
      this._rightHoverIdx = -1;
      this._articulatedHandsReady = false;
      this.order = [];
      this.packId = '';
      this.outfitId = '';
      this._hasPristineBaseModel = false;
      this._baseClipsIntact = false;
      this.clipPolicy = 'inherit';
      this.disabledActions = new Set();
      this.config = null;
      this.status = 'idle'; // idle | loading | ready | missing-core | error
      this.error = '';
      this.coreSource = '';
      this.loadSeq = 0;
      this.lastBundle = null;
      this._fetchCore = null;
      this._fetchBundle = null;

      if (canvas && canvas.addEventListener) {
        this._onLost = (ev) => {
          ev.preventDefault();
          this._clearTransitions();
          this._pauseActiveClip();
          this._clipPending = null;
          this.workLaptopTex = null;
          this._workLaptopActive = false;
          this._fade = null;
          this._fadeTex = null;
          this._renderedAt = -1;
          this._absorbedWakeSerial = -1;
          this._absorbedFlopSerial = -1;
          for (const c of this.actionClips.values()) {
            if (c) { c.tex = null; c.uploaded = false; c.hasFrame = false; }
          }
          for (const c of this._transitionClipsByKey.values()) {
            if (c) { c.tex = null; c.uploaded = false; c.hasFrame = false; }
          }
          this.gl = null;
          this.mainProg = this.maskProg = this.mainLoc = this.maskLoc = null;
          this.posBuf = this.quadUvBuf = this.quadIdxBuf = this.maskTex = this.maskFbo = null;
          this.maskW = this.maskH = 0;
          this.status = 'error';
          this.error = 'WebGL context lost';
          this._onStatus?.(this.status, this.error);
        };
        this._onRestored = () => {
          if (!this.core || !this.packId || !this._fetchBundle || !this.config) return;
          const prevOnStatus = this._onStatus;
          this._hasPristineBaseModel = false;
          this._baseClipsIntact = false;
          this.load(this.packId, this.config, {
            outfitId: this.outfitId,
            fetchCore: this._fetchCore,
            fetchBundle: this._fetchBundle,
            fetchClip: this._fetchClip,
            onClipFrame: this._onClipFrame,
            onStatus: (st, err) => {
              if (st === 'ready') {
                this._clipDirty = true;
                this._onClipFrame?.('');
              }
              prevOnStatus?.(st, err);
            },
          }).catch(() => undefined);
        };
        canvas.addEventListener('webglcontextlost', this._onLost);
        canvas.addEventListener('webglcontextrestored', this._onRestored);
      }
    }

    get ready() { return this.status === 'ready' && Boolean(this.model && this.ctrl && this.gl); }

    hasFrontSplit() { return Boolean(this.ctrl?.hasFrontSplit()); }

    hasBackground() { return Boolean(this.ctrl?.hasBackgroundAsset()); }

    hasKeyOverlays() { return Boolean(this.ctrl?.hasKeyOverlays()); }

    hasNativeActions() { return Boolean(this.ctrl?.hasNativeActions()); }

    supportsNativePeek() { return Boolean(this.ctrl?.supportsNativePeek()); }

    supportsBespokeEdgePeek() { return Boolean(this.ctrl?.supportsBespokeEdgePeek()); }

    edgePeekLayout() { return this.ctrl?.edgePeekLayout?.() || null; }

    shouldHideGroundParts() { return Boolean(this.ctrl?.shouldHideGroundParts()); }

    hidesDesk(petDesk) { return Boolean(this.ctrl?.hidesDesk(petDesk)); }

    _getClip(key) {
      if (!key) return null;
      return this.actionClips.get(key) || this._transitionClipsByKey.get(key) || null;
    }

    hasActionClip(action) {
      if (!action || this.disabledActions?.has(action)) return false;
      const c = this.actionClips.get(action);
      return Boolean(c && !c.failed);
    }

    hasDirectTransition(fromAction, toAction) {
      return Boolean(this.resolveDirectTransition(fromAction, toAction));
    }

    resolveDirectTransition(fromAction, toAction) {
      if (!fromAction || !toAction || fromAction === toAction) return null;
      if (this.disabledActions?.has(fromAction) || this.disabledActions?.has(toAction)) return null;
      const entry = this.actionTransitions.get(`${fromAction}->${toAction}`);
      if (entry && !entry.failed) return entry;
      return null;
    }

    actionTransitionKeys() {
      const out = [];
      for (const [k, c] of this.actionTransitions) {
        if (c && !c.failed) out.push(k);
      }
      return out;
    }

    allowsBottomActionClip(action) {
      return Boolean(action && BOTTOM_ACTION_CLIPS.has(action) && this.hasActionClip(action));
    }

    /** 贴着这条边时，这个动作放的是片段还是模型自己的原生动作。和 step() 里挑片段的条件一致。 */
    playsActionClip(action, edge, working) {
      if (!this.hasActionClip(action)) return false;
      if (!edge) return true;
      if (edge === 'bottom') return BOTTOM_ACTION_CLIPS.has(action);
      if (edge === 'top') return false;
      return WORK_CHAIN_CLIPS.has(action) || Boolean((working || this._workLaptopActive) && this.hasWorkStateClip());
    }

    hasWorkStateClip() {
      return this.hasActionClip('work1') || this.hasActionClip('work2') || this.hasActionClip('think');
    }

    clipAnchorOf(action) {
      return (action && CLIP_ANCHORS[action]) || DEFAULT_HUB_ANCHOR;
    }

    _clipBreathAnchor() {
      const cfgVal = this.config?.clipBreathAnchor;
      return cfgVal != null && Number.isFinite(Number(cfgVal))
        ? clamp(Number(cfgVal), 0, 1)
        : DEFAULT_CLIP_BREATH;
    }

    resolveBridgeSequence(fromAnchor, toAnchor) {
      if (!fromAnchor || !toAnchor || fromAnchor === toAnchor) return [];
      const direct = (a, b) => {
        if (a === '08' && b === '01') {
          if (this.hasActionClip('thinkOut')) return ['thinkOut'];
          const seq = [];
          if (this.hasActionClip('thinkToWork')) seq.push('thinkToWork');
          if (this.hasActionClip('workOut')) seq.push('workOut');
          return seq;
        }
        const list = CLIP_BRIDGES[`${a}->${b}`];
        if (!list) return [];
        return list.filter((k) => this.hasActionClip(k));
      };
      const hit = direct(fromAnchor, toAnchor);
      if (hit.length) return hit;
      if (fromAnchor !== '01' && toAnchor !== '01') {
        const out = direct(fromAnchor, '01');
        const into = direct('01', toAnchor);
        if (out.length || into.length) return [...out, ...into];
      }
      return [];
    }

    _resolveWorkClipKey(opts) {
      if (!opts || opts.state !== 'work') return '';
      if (opts.phase === 'thinking') {
        if (this.hasActionClip('think')) return 'think';
        if (this.hasActionClip('work1')) return 'work1';
        return '';
      }
      const multi = (Number(opts.tasks) || 0) >= 2 || (Number(opts.subagents) || 0) >= 1;
      if (multi && this.hasActionClip('work2')) return 'work2';
      if (this.hasActionClip('work1')) return 'work1';
      if (this.hasActionClip('work2')) return 'work2';
      return '';
    }

    _resolveStateClipKey(opts) {
      if (!opts) return '';
      if (opts.state === 'work') return this._resolveWorkClipKey(opts);
      if (opts.state === 'doze' && this.hasActionClip('doze')) return 'doze';
      if (opts.state === 'idle' && opts.mood === 'empty' && this.hasActionClip('empty')) return 'empty';
      if (opts.state === 'idle' && opts.mood === 'tight' && opts.nervous !== false && this.hasActionClip('tight')) return 'tight';
      return '';
    }

    hasStateClipFor(opts) {
      return Boolean(this._resolveStateClipKey(opts));
    }

    isWorkLaptopActive() {
      return Boolean(this._workLaptopActive || (this._clipPlay?.active && this._clipPlay.keepsWorkLaptop));
    }

    _clipBakesWorkLaptop(clip, play) {
      if (!play || !play.active) return false;
      if (WORK_CHAIN_CLIPS.has(play.action)) return true;
      if (play.isDirectTransition && (play.keepsWorkLaptop || clip?.keepsWorkLaptop)) return true;
      return false;
    }

    workClipBottomShow(opts) {
      const act = opts?.action || '';
      if (act && WORK_CHAIN_CLIPS.has(act)) {
        const ac = this.actionClips.get(act);
        if (ac && !ac.failed && ac.bottomShow > 0) return ac.bottomShow;
      }
      if (this.isWorkLaptopActive()) {
        const curClip = this._clipPlay?.active ? this._getClip(this._clipPlay.action) : null;
        if (curClip && !curClip.failed && curClip.bottomShow > 0) return curClip.bottomShow;
        return 0.587;
      }
      const key = this._resolveWorkClipKey({ state: 'work', ...(opts || {}) });
      if (!key) {
        if (act && WORK_CHAIN_CLIPS.has(act) && this.hasActionClip(act)) return 0.587;
        return 0;
      }
      const c = this.actionClips.get(key);
      if (!c || c.failed) return 0;
      return c.bottomShow > 0 ? c.bottomShow : 0.615;
    }

    actionClipDurationMs(action) {
      const c = action ? this.actionClips.get(action) : null;
      if (!c || c.failed) return 0;
      return c.durationMs || c.naturalDurationMs || 0;
    }

    actionClipDurations() {
      const out = {};
      for (const [k, c] of this.actionClips) {
        if (!c || c.failed || this.disabledActions?.has(k)) continue;
        const ms = c.durationMs || c.naturalDurationMs || 0;
        if (ms > 0) out[k] = ms;
      }
      return out;
    }

    activeClipInfo() {
      const p = this._clipPlay;
      if (!p || !p.active) return null;
      const c = this._getClip(p.action);
      const exited = Boolean(
        !p.isLoop && !p.isBridge && !this._windDown
        && (p.durationMs || 0) > 0
        && (p.mediaMs ?? p.elapsedMs ?? 0) >= p.durationMs
        && (p.mix || 0) <= 0.001,
      );
      return {
        action: p.action,
        elapsedMs: Math.round(p.elapsedMs || 0),
        durationMs: Math.round(p.durationMs || 0),
        mix: Number((p.mix || 0).toFixed(3)),
        ready: Boolean(c && c.ready && !c.failed),
        videoTime: c?.video ? Number((c.video.currentTime || 0).toFixed(3)) : 0,
        bridge: Boolean(p.isBridge),
        directTransition: Boolean(p.isDirectTransition),
        fromAction: p.fromAction || '',
        toAction: p.toAction || '',
        seekStartMs: Math.round(p.seekStartMs || 0),
        keepsWorkLaptop: Boolean(p.keepsWorkLaptop),
        workLaptopOverlay: Boolean(this._workLaptopActive),
        softBlendMs: Math.round(p.softBlendMs || 0),
        exited,
        windDown: Boolean(this._windDown),
      };
    }

    consumeClipDirty() {
      const d = this._clipDirty;
      this._clipDirty = false;
      return d;
    }

    isClipPending() {
      const p = this._clipPlay;
      const loading = Boolean(p?.active && p.readyAt < 0 && !this._pageHidden && (p.elapsedMs || 0) < CLIP_WAIT_MS);
      return Boolean(loading || (this._clipPending && this._clipPending.active) || this._bridgeQueue.length > 0 || this._windDown || this._peakCatchup);
    }

    /** 正在叠化或收尾：这几百毫秒要按设置的帧率画，不能用待机的低帧率。 */
    isBlending() {
      const p = this._clipPlay;
      const cover = this.ctrl?.privacy || 0;
      return Boolean(this._fade || this._windDown || (p?.active && p.mix > 0.001 && p.mix < 0.998) || (cover > 0 && cover < 1));
    }

    setPageHidden(hidden, now = Date.now()) {
      const next = Boolean(hidden);
      if (next === this._pageHidden) return;
      this._pageHidden = next;
      if (next) {
        this._hiddenAt = now;
        if (this._clipPlay?.active) {
          const c = this._getClip(this._clipPlay.action);
          if (c?.video && !c.video.paused) {
            try { c.video.pause(); } catch { /* ignore */ }
          }
        }
      } else {
        const pausedMs = this._hiddenAt > 0 ? Math.max(0, now - this._hiddenAt) : 0;
        this._hiddenAt = 0;
        if (this._clipPlay?.active && pausedMs > 0) {
          this._clipPlay.startNow += pausedMs;
          this._clipPlay.lastNow += pausedMs;
          if (this._clipPlay.readyAt >= 0) this._clipPlay.readyAt += pausedMs;
        }
        if (this._clipPending?.active && pausedMs > 0) {
          this._clipPending.since += pausedMs;
        }
        if (this._windDown && pausedMs > 0) {
          this._windDown.startNow += pausedMs;
        }
        if (this._peakCatchup && pausedMs > 0) {
          this._peakCatchup.startNow += pausedMs;
        }
        this._fade = null;
      }
    }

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
        lean: gl.getUniformLocation(this.mainProg, 'u_lean'),
        pivot: gl.getUniformLocation(this.mainProg, 'u_pivot'),
        scale: gl.getUniformLocation(this.mainProg, 'u_scale'),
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
        lean: gl.getUniformLocation(this.maskProg, 'u_lean'),
        pivot: gl.getUniformLocation(this.maskProg, 'u_pivot'),
        scale: gl.getUniformLocation(this.maskProg, 'u_scale'),
        tex: gl.getUniformLocation(this.maskProg, 'u_tex'),
        opacity: gl.getUniformLocation(this.maskProg, 'u_opacity'),
      };
      this.posBuf = gl.createBuffer();
      this.quadUvBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadUvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), gl.STATIC_DRAW);
      this.quadIdxBuf = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIdxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);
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

    _releaseClipEntry(c) {
      if (!c) return;
      const gl = this.gl;
      if (c.tex && gl && !gl.isContextLost?.()) {
        try { gl.deleteTexture(c.tex); } catch { /* ignore */ }
      }
      if (c.video) {
        try { c.video.pause(); c.video.removeAttribute('src'); c.video.load(); } catch { /* ignore */ }
      }
      if (c.url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(c.url); } catch { /* ignore */ }
      }
    }

    _releaseClipPool() {
      for (const c of this.actionClips.values()) this._releaseClipEntry(c);
      for (const c of this._transitionClipsByKey.values()) this._releaseClipEntry(c);
      this.actionClips.clear();
      this.actionTransitions.clear();
      this._transitionClipsByKey.clear();
      this._lazyTransitionLru = [];
      this._clipPlay = null;
      this._clipPending = null;
      this._poseAnchor = '01';
      this._bridgeQueue = [];
      this._windDown = null;
      this._peakCatchup = null;
      this._pendingDirectEntry = null;
      this._completedDirectTo = null;
      this._absorbedWakeSerial = -1;
      this._absorbedFlopSerial = -1;
      this._clipDirty = false;
      this._baseClipsIntact = false;
      this._lastFullClipSig = '';
      this._fade = null;
      this._renderedAt = -1;
    }

    _releaseModelResources(opts = {}) {
      const keepClips = opts.keepClips === true;
      const gl = this.gl;
      if (gl && !gl.isContextLost?.()) {
        for (const t of this.textures) if (t) gl.deleteTexture(t);
        if (this.bgTex?.tex) gl.deleteTexture(this.bgTex.tex);
        if (!opts.keepWorkLaptop && this.workLaptopTex?.tex) gl.deleteTexture(this.workLaptopTex.tex);
        for (const t of this.leftKeyTex.values()) if (t?.tex) gl.deleteTexture(t.tex);
        for (const t of this.rightKeyTex.values()) if (t?.tex) gl.deleteTexture(t.tex);
        for (const b of this.uvBufs) if (b) gl.deleteBuffer(b);
        for (const b of this.idxBufs) if (b) gl.deleteBuffer(b);
      }
      this.textures = [];
      this.bgTex = null;
      if (!opts.keepWorkLaptop) {
        this.workLaptopTex = null;
        this._workLaptopActive = false;
      }
      this.leftKeyTex.clear();
      this.rightKeyTex.clear();
      if (!keepClips) this._releaseClipPool();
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
      this._hasPristineBaseModel = false;
      this._fingerStickerMask = null;
      this._leftFingerStickers = null;
      this._rightFingerStickers = null;
      this._leftHoverIdx = -1;
      this._rightHoverIdx = -1;
      this._articulatedHandsReady = false;
    }

    unload() {
      this.loadSeq++;
      this._releaseModelResources();
      this.packId = '';
      this.outfitId = '';
      this.clipPolicy = 'inherit';
      this.disabledActions = new Set();
      this.config = null;
      this.lastBundle = null;
      this._fetchCore = null;
      this._fetchBundle = null;
      this._fetchClip = null;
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
        if (this.quadUvBuf) gl.deleteBuffer(this.quadUvBuf);
        if (this.quadIdxBuf) gl.deleteBuffer(this.quadIdxBuf);
        if (this.maskTex) gl.deleteTexture(this.maskTex);
        if (this.maskFbo) gl.deleteFramebuffer(this.maskFbo);
        if (this._fadeTex) gl.deleteTexture(this._fadeTex);
        if (this.mainProg) gl.deleteProgram(this.mainProg);
        if (this.maskProg) gl.deleteProgram(this.maskProg);
      }
      this.posBuf = this.quadUvBuf = this.quadIdxBuf = this.maskTex = this.maskFbo = this.mainProg = this.maskProg = null;
      this._fade = this._fadeTex = null;
      this.gl = null;
      if (this.canvas && this.canvas.removeEventListener) {
        if (this._onLost) this.canvas.removeEventListener('webglcontextlost', this._onLost);
        if (this._onRestored) this.canvas.removeEventListener('webglcontextrestored', this._onRestored);
      }
    }

    async load(packId, config, loaders) {
      const seq = ++this.loadSeq;
      const outfitId = typeof loaders?.outfitId === 'string' ? loaders.outfitId : '';
      const hotSwap = Boolean(
        loaders?.hotSwap
        && this.ready
        && packId
        && this.packId === packId
        && this.core
        && this.gl
        && !this.gl.isContextLost?.()
      );
      this._onClipFrame = typeof loaders?.onClipFrame === 'function' ? loaders.onClipFrame : null;
      this._onStatus = typeof loaders?.onStatus === 'function' ? loaders.onStatus : null;
      this._fetchClip = typeof loaders?.fetchClip === 'function' ? loaders.fetchClip : null;
      this._fetchCore = typeof loaders?.fetchCore === 'function' ? loaders.fetchCore : null;
      this._fetchBundle = typeof loaders?.fetchBundle === 'function' ? loaders.fetchBundle : null;
      if (!packId || !config || !loaders?.fetchBundle) {
        this._releaseModelResources();
        this.packId = '';
        this.outfitId = '';
        this.config = null;
        this.status = 'idle';
        this.error = '';
        return false;
      }
      if (!hotSwap) {
        this._releaseModelResources();
        this.packId = packId;
        this.outfitId = outfitId;
        this.config = config;
        this.lastBundle = null;
        this.status = 'loading';
        this.error = '';
      }
      try {
        const coreRes = hotSwap ? { core: this.core, source: this.coreSource } : await ensureCore(() => loaders.fetchCore?.(packId));
        if (seq !== this.loadSeq) return false;
        if (!coreRes.core) {
          this.status = coreRes.reason === 'missing-core' ? 'missing-core' : 'error';
          this.error = coreRes.error || (coreRes.reason === 'missing-core' ? '未导入 live2dcubismcore.min.js' : 'Live2D 核心初始化失败');
          loaders.onStatus?.(this.status, this.error);
          return false;
        }
        this.core = coreRes.core;
        this.coreSource = coreRes.source || '';
        const fetchOpts = hotSwap
          ? { skipBaseClips: this._baseClipsIntact, skipBaseModel: this._hasPristineBaseModel }
          : undefined;
        const bundle = await loaders.fetchBundle(packId, outfitId, fetchOpts);
        if (seq !== this.loadSeq) return false;
        if (!bundle || (!bundle.reuseBaseModel && !bundle.moc3)) {
          if (hotSwap) return false;
          this.status = 'error';
          this.error = '读取 Live2D 模型数据失败';
          loaders.onStatus?.(this.status, this.error);
          return false;
        }
        this.packId = packId;
        await this._mount(bundle, coreRes.core, seq, { hotSwap });
        if (seq !== this.loadSeq) return false;
      } catch (err) {
        if (seq !== this.loadSeq) return false;
        if (hotSwap) {
          if (typeof console !== 'undefined' && console.warn) console.warn('[TokenPulse Live2D hotSwap]', err);
          return false;
        }
        this.status = 'error';
        this.error = err?.message || 'Live2D 模型加载失败';
        if (typeof console !== 'undefined' && console.warn) console.warn('[TokenPulse Live2D]', this.error, err);
        loaders.onStatus?.(this.status, this.error);
        return false;
      }
      loaders.onStatus?.(this.status, this.error);
      return this.ready;
    }

    _syncClipPool(bundle, keepBaseClips) {
      const nextCfg = bundle?.config || this.config || {};
      this.clipPolicy = nextCfg.clipPolicy || 'inherit';
      this.disabledActions = new Set(Array.isArray(nextCfg.disabledActions) ? nextCfg.disabledActions : []);
      const canMountMedia = typeof document !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
      const mountClipItem = (mapRef, storageKey, item, extra = {}) => {
        if (!item) return null;
        const mime = String(item.mime || 'video/webm').toLowerCase();
        const durationMs = Number.isFinite(Number(item.durationMs)) && Number(item.durationMs) > 0 ? Math.round(Number(item.durationMs)) : 0;
        const stillMs = Number.isFinite(Number(item.stillMs)) && Number(item.stillMs) >= 0 ? Math.round(Number(item.stillMs)) : -1;
        const loop = Boolean(item.loop && !extra.isTransition);
        const bottomShow = Number.isFinite(Number(item.bottomShow)) ? clamp(Number(item.bottomShow), 0.3, 1) : 0;
        const endsAt = item.endsAt === 'idle' ? 'idle' : 'peak';
        const keepsWorkLaptop = Boolean(extra.isTransition && item.keepsWorkLaptop);
        const softExit = Boolean(extra.isTransition && item.softExit);
        const entry = {
          key: storageKey,
          path: String(item.path || ''),
          relUrl: String(item.relUrl || ''),
          source: item.source === 'outfit' ? 'outfit' : 'base',
          mime,
          url: '',
          video: null,
          img: null,
          tex: null,
          durationMs,
          stillMs,
          naturalDurationMs: mime.startsWith('image/') ? durationMs : 0,
          loop,
          bottomShow,
          endsAt,
          keepsWorkLaptop,
          softExit,
          isTransition: Boolean(extra.isTransition),
          lazy: Boolean(!item.data && (item.lazy || item.relUrl)),
          loading: false,
          ready: false,
          failed: false,
          lastFrameTime: -1,
          presentedFrames: 0,
          uploadedFrame: -1,
          rvfcActive: false,
          uploaded: false,
          hasFrame: false,
          lastW: 0,
          lastH: 0,
        };
        mapRef.set(storageKey, entry);
        if (item.data) {
          this._attachClipBytes(mapRef, entry, item.data, mime);
        }
        return entry;
      };

      const clipMap = bundle?.actionClips || null;
      const transMap = bundle?.actionTransitions || null;
      if (keepBaseClips) {
        if (clipMap && canMountMedia) {
          for (const [key, item] of Object.entries(clipMap)) {
            if (!item || (!item.data && !item.lazy && !item.relUrl)) continue;
            const old = this.actionClips.get(key);
            if (old) this._releaseClipEntry(old);
            const entry = mountClipItem(this.actionClips, key, item, { isTransition: false });
            if (entry) {
              const parsed = parseDirectTransitionKey(key);
              if (parsed) this.actionTransitions.set(`${parsed.from}->${parsed.to}`, entry);
            }
          }
        }
        if (transMap && canMountMedia) {
          for (const [rawPairKey, item] of Object.entries(transMap)) {
            if (!item || (!item.data && !item.lazy && !item.relUrl)) continue;
            const parsed = parseDirectTransitionKey(rawPairKey);
            if (!parsed) continue;
            const pairKey = `${parsed.from}->${parsed.to}`;
            const storageKey = `tr:${pairKey}`;
            const old = this._transitionClipsByKey.get(storageKey);
            if (old) this._releaseClipEntry(old);
            const entry = mountClipItem(this._transitionClipsByKey, storageKey, item, { isTransition: true });
            if (entry) this.actionTransitions.set(pairKey, entry);
          }
        }
        if (this._clipPlay?.active && !this.hasActionClip(this._clipPlay.action)) {
          this._pauseActiveClip();
          this._clipPlay = null;
        }
        const hasOutfitOverride = Boolean((clipMap && Object.keys(clipMap).length) || (transMap && Object.keys(transMap).length));
        this._baseClipsIntact = this._baseClipsIntact && !hasOutfitOverride;
        return;
      }

      if (this.actionClips.size || this._transitionClipsByKey.size || this._clipPlay) {
        this._releaseClipPool();
      }
      if (clipMap && canMountMedia) {
        for (const [key, item] of Object.entries(clipMap)) {
          if (!item || (!item.data && !item.lazy && !item.relUrl)) continue;
          const entry = mountClipItem(this.actionClips, key, item, { isTransition: false });
          if (entry) {
            const parsed = parseDirectTransitionKey(key);
            if (parsed && !this.actionTransitions.has(`${parsed.from}->${parsed.to}`)) {
              this.actionTransitions.set(`${parsed.from}->${parsed.to}`, entry);
            }
          }
        }
      }
      if (transMap && canMountMedia) {
        for (const [rawPairKey, item] of Object.entries(transMap)) {
          if (!item || (!item.data && !item.lazy && !item.relUrl)) continue;
          const parsed = parseDirectTransitionKey(rawPairKey);
          if (!parsed) continue;
          const pairKey = `${parsed.from}->${parsed.to}`;
          const storageKey = `tr:${pairKey}`;
          const entry = mountClipItem(this._transitionClipsByKey, storageKey, item, { isTransition: true });
          if (entry) this.actionTransitions.set(pairKey, entry);
        }
      }
      const oid = typeof bundle?.outfitId === 'string' ? bundle.outfitId : '';
      const hasOutfitOverride = Boolean(
        Object.values(clipMap || {}).some((c) => c?.source === 'outfit')
        || Object.values(transMap || {}).some((c) => c?.source === 'outfit')
      );
      this._baseClipsIntact = this.clipPolicy === 'inherit' && (!oid || (this.disabledActions.size === 0 && !hasOutfitOverride));
    }

    async _mount(bundle, core, seq = this.loadSeq, mountOpts = {}) {
      const hotSwap = mountOpts.hotSwap === true;
      const keepBaseClips = Boolean(hotSwap && bundle?.keepBaseClips);
      const keepWorkLaptop = Boolean(hotSwap && bundle?.keepWorkLaptop && !bundle?.workLaptopOverlay);
      const reuseBaseModel = Boolean(hotSwap && bundle?.reuseBaseModel && this.model && this.ctrl && this.gl && !this.gl.isContextLost?.());
      const nextOutfitId = typeof bundle?.outfitId === 'string' ? bundle.outfitId : '';
      const nextConfig = bundle?.config || this.config;

      const isPow2 = (n) => n > 0 && (n & (n - 1)) === 0;
      const uploadTex = (gl, img) => {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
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
        return { tex, w, h };
      };

      // 快路径：toggle / textures 服装或切回同模型默认态，复用现有 .moc3 零重载
      if (reuseBaseModel) {
        const repTex = bundle.outfitType === 'textures' && Array.isArray(bundle.textures) && bundle.textures.length ? bundle.textures : [];
        const [imgs, workLaptopImg] = await Promise.all([
          Promise.all(repTex.map((t) => loadImageFromBytes(t.data, t.mime))),
          (!keepWorkLaptop && bundle?.workLaptopOverlay) ? loadImageFromBytes(bundle.workLaptopOverlay.data, bundle.workLaptopOverlay.mime) : Promise.resolve(null),
        ]);
        if (seq !== this.loadSeq) return;
        const gl = this.gl;
        if (imgs.length) {
          const oldTex = this.textures;
          this.textures = imgs.map((img) => uploadTex(gl, img).tex);
          for (const t of oldTex) if (t) gl.deleteTexture(t);
          this._hasPristineBaseModel = false;
        } else {
          this._hasPristineBaseModel = !nextOutfitId || bundle.outfitType === 'toggle';
        }
        if (!keepWorkLaptop) {
          if (this.workLaptopTex?.tex) gl.deleteTexture(this.workLaptopTex.tex);
          this.workLaptopTex = workLaptopImg ? uploadTex(gl, workLaptopImg) : null;
          this._workLaptopActive = false;
        }
        this.config = nextConfig;
        this.outfitId = nextOutfitId;
        this.lastBundle = null;
        this.ctrl.applyOutfitConfig(nextConfig);
        this._detectFingerStickers();
        this._syncClipPool(bundle, keepBaseClips);
        this.status = 'ready';
        this.error = '';
        return;
      }

      const bongoRes = bundle?.resources || null;
      const leftEntries = bongoRes?.leftKeys ? Object.entries(bongoRes.leftKeys) : [];
      const rightEntries = bongoRes?.rightKeys ? Object.entries(bongoRes.rightKeys) : [];
      const [imgs, bgImg, workLaptopImg, leftImgs, rightImgs] = await Promise.all([
        Promise.all((bundle.textures || []).map((t) => loadImageFromBytes(t.data, t.mime))),
        bongoRes?.background ? loadImageFromBytes(bongoRes.background.data, bongoRes.background.mime) : Promise.resolve(null),
        (!keepWorkLaptop && bundle?.workLaptopOverlay) ? loadImageFromBytes(bundle.workLaptopOverlay.data, bundle.workLaptopOverlay.mime) : Promise.resolve(null),
        Promise.all(leftEntries.map(([, a]) => loadImageFromBytes(a.data, a.mime))),
        Promise.all(rightEntries.map(([, a]) => loadImageFromBytes(a.data, a.mime))),
      ]);
      if (seq !== this.loadSeq) return;

      // 在旧模型仍保持显示的情况下先解析新 .moc3 与创建新模型（失败时不破坏旧帧）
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
      const prevCtrl = hotSwap ? this.ctrl : null;
      if (this.model || this.moc || this.actionClips.size || this._transitionClipsByKey.size) {
        this._releaseModelResources({ keepClips: keepBaseClips, keepWorkLaptop });
      }

      this.flags = flagChecks(core);
      this.moc = moc;
      this.model = model;
      this.lastBundle = null;
      this.config = nextConfig;
      this.outfitId = nextOutfitId;
      this._hasPristineBaseModel = !nextOutfitId || bundle.outfitType === 'toggle';
      this.ctrl = new Live2dController(model, bundle);
      if (prevCtrl) this.ctrl.copyContinuityFrom(prevCtrl);
      this.ctrl._applyOutfitOverrides();
      this._detectFingerStickers();

      this.textures = imgs.map((img) => uploadTex(gl, img).tex);
      this.bgTex = bgImg ? uploadTex(gl, bgImg) : null;
      if (!keepWorkLaptop) {
        this.workLaptopTex = workLaptopImg ? uploadTex(gl, workLaptopImg) : null;
        this._workLaptopActive = false;
      }
      this.leftKeyTex.clear();
      for (let i = 0; i < leftEntries.length; i++) this.leftKeyTex.set(leftEntries[i][0], uploadTex(gl, leftImgs[i]));
      this.rightKeyTex.clear();
      for (let i = 0; i < rightEntries.length; i++) this.rightKeyTex.set(rightEntries[i][0], uploadTex(gl, rightImgs[i]));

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

      this._syncClipPool(bundle, keepBaseClips);
      this.status = 'ready';
      this.error = '';
    }

    _attachClipBytes(mapRef, entry, rawBytes, mimeRaw) {
      if (!entry || entry.failed || !rawBytes) return;
      const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
      const mime = String(mimeRaw || entry.mime || 'video/webm').toLowerCase();
      entry.mime = mime;
      const notifyDirty = () => {
        if (mapRef.get(entry.key) !== entry) return;
        this._clipDirty = true;
        this._onClipFrame?.(entry.key);
      };
      if (mime.startsWith('video/')) {
        const blob = new Blob([bytes], { type: mime });
        const url = URL.createObjectURL(blob);
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.loop = entry.loop;
        video.preload = 'auto';
        entry.url = url;
        entry.video = video;
        video.addEventListener('loadedmetadata', () => {
          if (mapRef.get(entry.key) !== entry) return;
          const d = Number(video.duration);
          if (Number.isFinite(d) && d > 0) entry.naturalDurationMs = Math.round(d * 1000);
          notifyDirty();
        });
        const markReady = () => {
          if (mapRef.get(entry.key) !== entry || entry.failed) return;
          if (video.readyState >= 2 && video.videoWidth > 0) {
            entry.ready = true;
            notifyDirty();
          }
        };
        video.addEventListener('loadeddata', markReady);
        video.addEventListener('canplay', markReady);
        video.addEventListener('seeked', () => {
          if (mapRef.get(entry.key) !== entry || entry.failed) return;
          entry.uploaded = false;
          entry.presentedFrames = (entry.presentedFrames || 0) + 1;
          markReady();
          notifyDirty();
        });
        if (typeof video.requestVideoFrameCallback === 'function') {
          entry.rvfcActive = true;
          let rvfcScheduled = false;
          const scheduleRvfc = () => {
            if (rvfcScheduled || entry.failed || mapRef.get(entry.key) !== entry || entry.video !== video) return;
            rvfcScheduled = true;
            try {
              video.requestVideoFrameCallback(() => {
                rvfcScheduled = false;
                if (mapRef.get(entry.key) !== entry || entry.video !== video || entry.failed) return;
                entry.presentedFrames = (entry.presentedFrames || 0) + 1;
                notifyDirty();
                if (!video.paused && !video.ended) scheduleRvfc();
              });
            } catch {
              rvfcScheduled = false;
              entry.rvfcActive = false;
            }
          };
          video.addEventListener('play', scheduleRvfc);
          video.addEventListener('loadeddata', scheduleRvfc);
        }
        video.addEventListener('error', () => {
          if (mapRef.get(entry.key) !== entry) return;
          entry.failed = true;
          entry.ready = false;
          notifyDirty();
        });
        video.src = url;
        try { video.load(); } catch { /* ignore */ }
      } else if (mime.startsWith('image/')) {
        loadImageFromBytes(bytes, mime).then((img) => {
          if (mapRef.get(entry.key) !== entry) return;
          entry.img = img;
          entry.ready = true;
          notifyDirty();
        }).catch(() => {
          if (mapRef.get(entry.key) !== entry) return;
          entry.failed = true;
          notifyDirty();
        });
      }
    }

    _touchLazyLru(entry) {
      if (!entry || !entry.lazy) return;
      const idx = this._lazyTransitionLru.indexOf(entry.key);
      if (idx >= 0) this._lazyTransitionLru.splice(idx, 1);
      this._lazyTransitionLru.push(entry.key);
      const keep = new Set([
        this._clipPlay?.action || '',
        this._clipPlay?.holdAction || '',
        this._pendingDirectEntry?.fromBridgeKey || '',
        this._pendingDirectEntry?.toAction || '',
        ...this._bridgeQueue.map((b) => b.key),
      ]);
      while (this._lazyTransitionLru.length > MAX_LAZY_CLIP_VIDEOS) {
        const victimIdx = this._lazyTransitionLru.findIndex((k) => !keep.has(k));
        if (victimIdx < 0) break;
        const victimKey = this._lazyTransitionLru.splice(victimIdx, 1)[0];
        const v = this._getClip(victimKey);
        if (!v) continue;
        if (v.video) {
          try { v.video.pause(); v.video.removeAttribute('src'); v.video.load(); } catch { /* ignore */ }
          v.video = null;
        }
        if (v.url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          try { URL.revokeObjectURL(v.url); } catch { /* ignore */ }
          v.url = '';
        }
        if (v.tex && this.gl && !this.gl.isContextLost?.()) {
          try { this.gl.deleteTexture(v.tex); } catch { /* ignore */ }
        }
        v.img = null;
        v.tex = null;
        v.ready = false;
        v.uploaded = false;
        v.hasFrame = false;
        v.loading = false;
        v.lastFrameTime = -1;
        v.presentedFrames = 0;
        v.uploadedFrame = -1;
        v.rvfcActive = false;
      }
    }

    _hydrateClipEntry(entry) {
      if (!entry || entry.failed || entry.video || entry.img || entry.loading) {
        if (entry?.lazy && (entry.video || entry.img)) this._touchLazyLru(entry);
        return;
      }
      const mapRef = this._transitionClipsByKey.get(entry.key) === entry ? this._transitionClipsByKey : this.actionClips;
      const seq = this.loadSeq;
      if (entry.path && this._fetchClip && this.packId) {
        entry.loading = true;
        const clipOutfit = entry.source === 'outfit' ? this.outfitId : '';
        Promise.resolve(this._fetchClip(this.packId, entry.path, clipOutfit)).then((res) => {
          entry.loading = false;
          if (seq !== this.loadSeq || mapRef.get(entry.key) !== entry) return;
          if (!res || !res.data) {
            entry.failed = true;
            this._clipDirty = true;
            this._onClipFrame?.(entry.key);
            return;
          }
          this._attachClipBytes(mapRef, entry, res.data, res.mime || entry.mime);
          this._touchLazyLru(entry);
        }).catch(() => {
          entry.loading = false;
          if (seq !== this.loadSeq || mapRef.get(entry.key) !== entry) return;
          entry.failed = true;
          this._clipDirty = true;
          this._onClipFrame?.(entry.key);
        });
        return;
      }
      if (entry.relUrl && typeof fetch === 'function') {
        entry.loading = true;
        fetch(entry.relUrl).then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.arrayBuffer();
        }).then((ab) => {
          entry.loading = false;
          if (seq !== this.loadSeq || mapRef.get(entry.key) !== entry) return;
          this._attachClipBytes(mapRef, entry, new Uint8Array(ab), entry.mime);
          this._touchLazyLru(entry);
        }).catch(() => {
          entry.loading = false;
          if (seq !== this.loadSeq || mapRef.get(entry.key) !== entry) return;
          entry.failed = true;
          this._clipDirty = true;
          this._onClipFrame?.(entry.key);
        });
        return;
      }
      entry.failed = true;
    }

    _modelBounds() {
      const ci = this.model?.canvasinfo || {};
      const ppu = Math.max(1e-3, Number(ci.PixelsPerUnit) || 1);
      const cw = Math.max(1e-3, (Number(ci.CanvasWidth) || 1000) / ppu);
      const ch = Math.max(1e-3, (Number(ci.CanvasHeight) || 1000) / ppu);
      const ox = (Number(ci.CanvasOriginX ?? (Number(ci.CanvasWidth) || 1000) / 2)) / ppu;
      const oy = (Number(ci.CanvasOriginY ?? (Number(ci.CanvasHeight) || 1000) / 2)) / ppu;
      return { cw, ch, ox, oy, minX: -ox, maxX: cw - ox, minY: -(ch - oy), maxY: oy };
    }

    _projection(bounds = this._modelBounds()) {
      const { cw, ch, ox, minY: bottomY } = bounds;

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
      const db = clamp(Number(this.ctrl?.deskBlend ?? (this.ctrl?.onDesk ? 1 : 0)), 0, 1);
      const baseScale = Number(this.config?.scale) || 1;
      const baseOx = Number(this.config?.offsetX) || 0;
      const baseOy = Number(this.config?.offsetY) || 0;
      const dScale = this.config?.deskScale != null ? (Number(this.config.deskScale) || baseScale) : baseScale;
      const dOx = this.config?.deskOffsetX != null ? (Number(this.config.deskOffsetX) || 0) : baseOx;
      const dOy = this.config?.deskOffsetY != null ? (Number(this.config.deskOffsetY) || 0) : baseOy;
      const userScale = lerp(baseScale, dScale, db);
      const rawOx = lerp(baseOx, dOx, db);
      const rawOy = lerp(baseOy, dOy, db);
      sx *= userScale;
      sy *= userScale;

      const centerX = cw * 0.5 - ox;
      const userTx = ((Number(rawOx) || 0) / LW) * 2;
      const userTy = -((Number(rawOy) || 0) / LH) * 2;
      const tx = -centerX * sx + userTx;
      const ty = -1 - bottomY * sy + userTy;
      return [sx, sy, tx, ty];
    }

    _drawQuad(mat, bounds, texObj) {
      if (!texObj?.tex || !this.quadUvBuf || !this.quadIdxBuf) return;
      const gl = this.gl;
      gl.disable(gl.CULL_FACE);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.mainProg);
      gl.uniform4f(this.mainLoc.mat, mat[0], mat[1], mat[2], mat[3]);
      gl.uniform4f(this.mainLoc.lean, 0, 0, 1, 0);
      gl.uniform2f(this.mainLoc.pivot, LW * 0.5, 236);
      gl.uniform2f(this.mainLoc.scale, 1, 1);
      gl.uniform2f(this.mainLoc.viewport, this.canvas.width, this.canvas.height);
      gl.uniform1f(this.mainLoc.opacity, 1);
      gl.uniform4f(this.mainLoc.mult, 1, 1, 1, 1);
      gl.uniform4f(this.mainLoc.screen, 0, 0, 0, 1);
      gl.uniform1f(this.mainLoc.useMask, 0);
      gl.uniform1f(this.mainLoc.invMask, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texObj.tex);
      gl.uniform1i(this.mainLoc.tex, 0);

      const verts = new Float32Array([
        bounds.minX, bounds.minY,
        bounds.maxX, bounds.minY,
        bounds.maxX, bounds.maxY,
        bounds.minX, bounds.maxY,
      ]);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(this.mainLoc.pos);
      gl.vertexAttribPointer(this.mainLoc.pos, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadUvBuf);
      gl.enableVertexAttribArray(this.mainLoc.uv);
      gl.vertexAttribPointer(this.mainLoc.uv, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIdxBuf);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }

    _pauseActiveClip() {
      if (!this._clipPlay) return;
      const prev = this._getClip(this._clipPlay.action);
      if (prev?.video && !prev.video.paused) {
        try { prev.video.pause(); } catch { /* ignore */ }
      }
      this._clipPlay = null;
    }

    _clipNeedsTexUpload(clip) {
      if (!clip || clip.failed) return false;
      if (!clip.uploaded) return true;
      if (!clip.video) return false;
      const v = clip.video;
      if (!(v.readyState >= 2 && v.videoWidth > 0 && !v.seeking)) return false;
      const curT = Number(v.currentTime);
      if (clip.rvfcActive) {
        return clip.presentedFrames !== clip.uploadedFrame || Math.abs(curT - clip.lastFrameTime) > 0.04;
      }
      return Math.abs(curT - clip.lastFrameTime) > 1e-4;
    }

    _drawActionClip(clip, mix) {
      const gl = this.gl;
      if (!gl || !clip || clip.failed) return false;
      const src = clip.video || clip.img;
      if (!src) return false;
      const canUpload = !clip.video || (clip.video.readyState >= 2 && clip.video.videoWidth > 0 && !clip.video.seeking);
      const rawW = clip.video ? clip.video.videoWidth : (clip.img.naturalWidth || clip.img.width || 0);
      const rawH = clip.video ? clip.video.videoHeight : (clip.img.naturalHeight || clip.img.height || 0);
      const srcW = rawW > 0 ? rawW : (clip.lastW || 0);
      const srcH = rawH > 0 ? rawH : (clip.lastH || 0);
      if (!(srcW > 0 && srcH > 0)) return false;
      if (rawW > 0 && rawH > 0) {
        clip.lastW = rawW;
        clip.lastH = rawH;
      }

      if (!clip.tex) {
        if (!canUpload) return false;
        clip.tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, clip.tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        clip.uploaded = false;
        clip.hasFrame = false;
      } else {
        gl.bindTexture(gl.TEXTURE_2D, clip.tex);
      }

      const curT = clip.video ? Number(clip.video.currentTime) : 0;
      const needUpload = canUpload && this._clipNeedsTexUpload(clip);
      if (needUpload) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
        clip.lastFrameTime = curT;
        clip.uploadedFrame = clip.presentedFrames || 0;
        clip.uploaded = true;
        clip.hasFrame = true;
      } else if (!clip.hasFrame) {
        return false;
      }

      const cw = Math.max(1, this.canvas.width);
      const ch = Math.max(1, this.canvas.height);
      const viewAsp = cw / ch;
      const clipAsp = srcW / srcH;
      let hw = 1, hh = 1;
      if (Math.abs(viewAsp - clipAsp) > 1e-3) {
        if (clipAsp > viewAsp) hh = viewAsp / clipAsp;
        else hw = clipAsp / viewAsp;
      }
      const verts = new Float32Array([
        -hw, -1,
        hw, -1,
        hw, -1 + 2 * hh,
        -hw, -1 + 2 * hh,
      ]);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, cw, ch);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.useProgram(this.mainProg);
      gl.uniform4f(this.mainLoc.mat, 1, 1, 0, 0);
      gl.uniform4f(this.mainLoc.lean, 0, 0, 1, 0);
      gl.uniform2f(this.mainLoc.pivot, LW * 0.5, 236);
      gl.uniform2f(this.mainLoc.scale, 1, 1);
      gl.uniform2f(this.mainLoc.viewport, cw, ch);
      gl.uniform1f(this.mainLoc.opacity, 1);
      gl.uniform4f(this.mainLoc.mult, 1, 1, 1, 1);
      gl.uniform4f(this.mainLoc.screen, 0, 0, 0, 1);
      gl.uniform1f(this.mainLoc.useMask, 0);
      gl.uniform1f(this.mainLoc.invMask, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, clip.tex);
      gl.uniform1i(this.mainLoc.tex, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadUvBuf);
      gl.enableVertexAttribArray(this.mainLoc.uv);
      gl.vertexAttribPointer(this.mainLoc.uv, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIdxBuf);

      const mClamped = clamp(mix, 0, 1);
      if (mix >= 0.998) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      } else if (hw < 0.999 || hh < 0.999) {
        // 非同宽高比片段：先将全画布既有 Live2D 统一按 (1 - mix) 衰减，再以 mix 叠加片段，防止四边留白外像素在 mix=1 突跳
        const fullVerts = new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]);
        gl.blendColor(0, 0, 0, 1 - mClamped);
        gl.blendFunc(gl.ZERO, gl.CONSTANT_ALPHA);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, fullVerts, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(this.mainLoc.pos);
        gl.vertexAttribPointer(this.mainLoc.pos, 2, gl.FLOAT, false, 0, 0);
        gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
        gl.blendColor(0, 0, 0, mClamped);
        gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE);
      } else {
        // 预乘线性交叉叠化：out = mix * clip + (1 - mix) * live2d，重叠处恒保持 alpha = 1.0，杜绝 0.75 半透明透底
        gl.blendColor(0, 0, 0, mClamped);
        gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(this.mainLoc.pos);
      gl.vertexAttribPointer(this.mainLoc.pos, 2, gl.FLOAT, false, 0, 0);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      return true;
    }

    /**
     * 画面即将突变（硬切到底层模型、旧片段没有纹理可垫、贴边姿势互换）时，把切换前的画面拷成纹理盖在最上面，再淡出。
     * hold：新片段还没解出首帧，先定格，就绪后由 step() 开始淡出（最多等 CLIP_WAIT_MS）。
     * shown：step() 开头记下的播放状态。走到这里时它可能已经被清掉，重画旧画面要用它。
     */
    _captureFade(now, shown, hold = false) {
      const gl = this.gl;
      const w = this.canvas?.width, h = this.canvas?.height;
      if (!gl || typeof gl.copyTexImage2D !== 'function' || gl.isContextLost?.() || this._pageHidden || !w || !h) return false;
      if (this._renderedAt < 0 || now - this._renderedAt > 500) return false;
      const play = this._clipPlay, laptop = this._workLaptopActive;
      this._clipPlay = shown.play;
      this._workLaptopActive = shown.laptop;
      this._lastFullClipSig = '';
      let drew = false;
      try { drew = this.render('all'); } finally {
        this._clipPlay = play;
        this._workLaptopActive = laptop;
        this._lastFullClipSig = '';
      }
      if (!drew) return false;
      gl.activeTexture(gl.TEXTURE0);
      if (!this._fadeTex) {
        this._fadeTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this._fadeTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      } else {
        gl.bindTexture(gl.TEXTURE_2D, this._fadeTex);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, w, h, 0);
      this._fade = { at: hold ? -1 : now, since: now };
      return true;
    }

    /** 预乘线性叠化：out = a * 旧画面 + (1 - a) * 新画面，重叠处不透底。 */
    _drawFade() {
      const gl = this.gl, loc = this.mainLoc, f = this._fade;
      const a = f.at < 0 ? 1 : 1 - smoothstep(0, FADE_MS, this._stepNow - f.at);
      if (a <= 0.002) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.useProgram(this.mainProg);
      gl.uniform4f(loc.mat, 1, 1, 0, 0);
      gl.uniform4f(loc.lean, 0, 0, 1, 0);
      gl.uniform2f(loc.pivot, LW * 0.5, 236);
      gl.uniform2f(loc.scale, 1, 1);
      gl.uniform2f(loc.viewport, this.canvas.width, this.canvas.height);
      gl.uniform1f(loc.opacity, 1);
      gl.uniform4f(loc.mult, 1, 1, 1, 1);
      gl.uniform4f(loc.screen, 0, 0, 0, 1);
      gl.uniform1f(loc.useMask, 0);
      gl.uniform1f(loc.invMask, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._fadeTex);
      gl.uniform1i(loc.tex, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadUvBuf);
      gl.enableVertexAttribArray(loc.uv);
      gl.vertexAttribPointer(loc.uv, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIdxBuf);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      // 从画布拷出来的纹理上下和图片相反，顶点顺序也反过来
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, 1, 1, 1, 1, -1, -1, -1]), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(loc.pos);
      gl.vertexAttribPointer(loc.pos, 2, gl.FLOAT, false, 0, 0);
      gl.blendColor(0, 0, 0, a);
      gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    /** 提前读入接下来会用到的片段，轮到它时不用现等。 */
    _prefetchNext(wantKey, anchor, working) {
      const next = this._bridgeQueue.slice(1).map((b) => b.key);
      if (wantKey) next.push(wantKey);
      if (working && !this._bridgeQueue.length) {
        next.push(...(anchor === '08' ? ['thinkToWork', 'thinkOut'] : ['workToThink', 'workOut']));
      }
      for (const key of next) {
        const c = this._getClip(key);
        if (c?.lazy && !c.video && !c.img && !c.loading && !c.failed) this._hydrateClipEntry(c);
      }
    }

    /** 在画布最前景叠加与动作片段同舞台坐标对齐的透明贴图（如工作态常驻悬空笔记本），不清屏、零偏色。 */
    _drawStageOverlay(texInfo, alpha = 1) {
      const gl = this.gl;
      if (!gl || !texInfo?.tex || !(texInfo.w > 0 && texInfo.h > 0) || alpha <= 0.001) return false;
      const cw = Math.max(1, this.canvas.width);
      const ch = Math.max(1, this.canvas.height);
      const viewAsp = cw / ch;
      const ovAsp = texInfo.w / texInfo.h;
      let hw = 1, hh = 1;
      if (Math.abs(viewAsp - ovAsp) > 1e-3) {
        if (ovAsp > viewAsp) hh = viewAsp / ovAsp;
        else hw = ovAsp / viewAsp;
      }
      const verts = new Float32Array([
        -hw, -1,
        hw, -1,
        hw, -1 + 2 * hh,
        -hw, -1 + 2 * hh,
      ]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, cw, ch);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.mainProg);
      gl.uniform4f(this.mainLoc.mat, 1, 1, 0, 0);
      gl.uniform4f(this.mainLoc.lean, 0, 0, 1, 0);
      gl.uniform2f(this.mainLoc.pivot, LW * 0.5, 236);
      gl.uniform2f(this.mainLoc.scale, 1, 1);
      gl.uniform2f(this.mainLoc.viewport, cw, ch);
      gl.uniform1f(this.mainLoc.opacity, clamp(alpha, 0, 1));
      gl.uniform4f(this.mainLoc.mult, 1, 1, 1, 1);
      gl.uniform4f(this.mainLoc.screen, 0, 0, 0, 1);
      gl.uniform1f(this.mainLoc.useMask, 0);
      gl.uniform1f(this.mainLoc.invMask, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texInfo.tex);
      gl.uniform1i(this.mainLoc.tex, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadUvBuf);
      gl.enableVertexAttribArray(this.mainLoc.uv);
      gl.vertexAttribPointer(this.mainLoc.uv, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIdxBuf);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(this.mainLoc.pos);
      gl.vertexAttribPointer(this.mainLoc.pos, 2, gl.FLOAT, false, 0, 0);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
      return true;
    }

    _inSameChain(prevKey, nextKey) {
      if (!prevKey || !nextKey) return false;
      if (WORK_CHAIN_CLIPS.has(prevKey) && WORK_CHAIN_CLIPS.has(nextKey)) return true;
      if (KNEEL_CHAIN_CLIPS.has(prevKey) && KNEEL_CHAIN_CLIPS.has(nextKey)) return true;
      if (CHEST_CHAIN_CLIPS.has(prevKey) && CHEST_CHAIN_CLIPS.has(nextKey)) return true;
      if (ZIPPER_CHAIN_CLIPS.has(prevKey) && ZIPPER_CHAIN_CLIPS.has(nextKey)) return true;
      if (SLEEP_CHAIN_CLIPS.has(prevKey) && SLEEP_CHAIN_CLIPS.has(nextKey)) return true;
      return false;
    }

    _clearTransitions() {
      this._bridgeQueue = [];
      this._windDown = null;
      this._peakCatchup = null;
      this._pendingDirectEntry = null;
      this._completedDirectTo = null;
    }

    resetTransitions() {
      this._clearTransitions();
      this._pauseActiveClip();
      this._clipPending = null;
      this._poseAnchor = '01';
      this._workLaptopActive = false;
      this._absorbedWakeSerial = -1;
      this._absorbedFlopSerial = -1;
    }

    step(now, opts) {
      if (!this.ready) return false;
      if (opts?.desk && this.usesArticulatedDesk()) {
        opts = { ...opts, petDesk: root.PulsePetDesk.fitArticulatedDesk(opts.petDesk) };
      }
      const shown = { play: this._clipPlay, laptop: this._workLaptopActive };
      const shownMix = shown.play?.active ? (shown.play.mix || 0) : 0;
      this._stepNow = now;
      if (this._fade && (opts?.reducedMotion || (this._fade.at >= 0 && now - this._fade.at >= FADE_MS))) this._fade = null;
      const rawReqAction = opts?.action || '';
      const rawActionSerial = opts?.actionSerial ?? 0;
      const miniEdge = opts?.miniEdge || '';
      const onDesk = Boolean(opts?.desk);
      const rm = Boolean(opts?.reducedMotion);
      if (rawReqAction !== 'wake') this._absorbedWakeSerial = -1;
      if (rawReqAction !== 'flop') this._absorbedFlopSerial = -1;
      // 挂载 sleepIn / sleepOut 时，无感把 Controller 的 flop / wake 转为 01<->18 桥梁队列，且锁定同 serial 防止 45% 锚点更新或收尾闪回原生动作
      const playingSleepIn = Boolean(
        (this._clipPlay?.active && this._clipPlay.action === 'sleepIn')
        || this._bridgeQueue.some((b) => b.key === 'sleepIn'),
      );
      const playingSleepOut = Boolean(
        (this._clipPlay?.active && this._clipPlay.action === 'sleepOut')
        || this._bridgeQueue.some((b) => b.key === 'sleepOut'),
      );
      const absorbFlop = Boolean(
        rawReqAction === 'flop' && !this.hasActionClip('flop') && this.hasActionClip('sleepIn') && !miniEdge && !onDesk
        && (this._poseAnchor === '01' || playingSleepIn || rawActionSerial === this._absorbedFlopSerial),
      );
      const absorbWake = Boolean(
        rawReqAction === 'wake' && !this.hasActionClip('wake') && this.hasActionClip('sleepOut') && !miniEdge && !onDesk
        && (this._poseAnchor === '18' || playingSleepOut || rawActionSerial === this._absorbedWakeSerial),
      );
      if (absorbFlop) this._absorbedFlopSerial = rawActionSerial;
      if (absorbWake) this._absorbedWakeSerial = rawActionSerial;
      const reqAction = (absorbFlop || absorbWake) ? '' : rawReqAction;
      const deskBlend = Number(this.ctrl?.deskBlend) || 0;
      const deskPose = Number(this.ctrl?.deskPose) || 0;
      const isSideMini = miniEdge === 'left' || miniEdge === 'right';
      const shownSidePose = this.ctrl?.miniEdge === 'left' || this.ctrl?.miniEdge === 'right';
      const sideWorkEnabled = isSideMini && this.hasWorkStateClip();
      const allowBottomAction = miniEdge === 'bottom' && BOTTOM_ACTION_CLIPS.has(reqAction);
      const allowSideWorkReaction = Boolean(
        sideWorkEnabled
        && (opts?.state === 'work' || this._workLaptopActive)
        && reqAction
        && reqAction !== 'drag'
        && reqAction !== 'land'
        && reqAction !== 'flop'
        && reqAction !== 'wake'
        && !SLEEP_CHAIN_CLIPS.has(reqAction)
      );
      const allowSideAction = isSideMini && (WORK_CHAIN_CLIPS.has(reqAction) || allowSideWorkReaction);
      const actionClip = reqAction && (!miniEdge || allowBottomAction || allowSideAction) ? this.actionClips.get(reqAction) : null;
      const stateKey = !reqAction && !onDesk && (!miniEdge || miniEdge === 'bottom' || isSideMini)
        ? this._resolveStateClipKey(opts)
        : '';
      const useAction = Boolean(actionClip && !actionClip.failed && !onDesk);
      const stateClip = stateKey ? this.actionClips.get(stateKey) : null;
      const useState = Boolean(!useAction && stateClip && !stateClip.failed && !onDesk && (!isSideMini || WORK_CHAIN_CLIPS.has(stateKey)));
      let wantKey = useAction ? reqAction : (useState ? stateKey : '');
      let wantClip = Boolean(wantKey && !onDesk && (
        !miniEdge
        || (miniEdge === 'bottom' && (useState || allowBottomAction))
        || (isSideMini && (useState || allowSideAction))
      ));
      const wantSerial = useState ? 0 : rawActionSerial;
      if (this._completedDirectTo) {
        if (wantKey && wantKey === this._completedDirectTo.action && wantSerial === this._completedDirectTo.serial) {
          wantKey = '';
          wantClip = false;
        } else {
          this._completedDirectTo = null;
        }
      }
      const wantSleep = Boolean(!onDesk && !miniEdge && !wantKey && !reqAction && !absorbWake && (opts?.state === 'sleep' || absorbFlop));
      const wantAnchor = wantClip ? this.clipAnchorOf(wantKey).start : (wantSleep ? '18' : '01');
      const hardBypass = Boolean(
        onDesk
        || rm
        || miniEdge === 'top'
        || reqAction === 'drag'
        || reqAction === 'land'
        || Boolean(reqAction && actionClip?.failed)
      );

      const clipPaused = Boolean(opts?.clipPaused);
      const clipSpeed = clamp(Number(opts?.clipSpeed) || 1, 0.1, 4);
      const calcProjMediaMs = (play, speed = 1) => {
        if (!play) return 0;
        if (rm || this._pageHidden) return play.mediaMs || 0;
        if (clipPaused) return Math.max(0, now - (play.startNow ?? now));
        if (play.readyAt != null && play.readyAt < 0) return play.mediaMs || 0;
        const dtMs = Math.max(0, now - (play.lastNow ?? now));
        return (play.mediaMs || 0) + dtMs * (speed || 1);
      };

      if (hardBypass) {
        this._clearTransitions();
        this._workLaptopActive = false;
      }

      // 1) 检查进行中的苹果级中途打断收束（前半程 55-90ms 平滑回 01，后半程最高 3.2x 加速落稳末帧 01 并平滑叠化）
      if (this._windDown) {
        const wd = this._windDown;
        const wdClip = this._getClip(wd.action);
        const wdEl = Math.max(0, now - wd.startNow);
        const curPlay = this._clipPlay;
        const projMs = (curPlay && curPlay.action === wd.action) ? calcProjMediaMs(curPlay, wd.speed || 1) : 0;
        const doneByFade = wd.mode === 'fade' && wdEl >= wd.durMs;
        const doneByAccel = wd.mode === 'accel' && (
          !curPlay || curPlay.action !== wd.action
          || projMs >= (curPlay.durationMs || 0) - 8
          || Boolean(wdClip?.video?.ended)
          || wdEl >= wd.durMs + 50
        );
        if (!wdClip || wdClip.failed || !curPlay || curPlay.action !== wd.action || doneByFade || doneByAccel) {
          this._windDown = null;
          this._poseAnchor = '01';
          if (curPlay && curPlay.action === wd.action) {
            this._pauseActiveClip();
          }
        }
      }

      // 1b) 检查进行中的“入峰快追”状态（点击过早尚未到达起手峰值时，顺滑 2.0-3.2x 追至峰值再无缝切入桥梁/直连过渡，杜绝半途硬切瞬移）
      if (this._peakCatchup) {
        const pc = this._peakCatchup;
        const pcClip = this._getClip(pc.action);
        const curPlay = this._clipPlay;
        const pcEl = Math.max(0, now - pc.startNow);
        const projMs = (curPlay && curPlay.action === pc.action) ? calcProjMediaMs(curPlay, pc.speed || 1) : 0;
        const targetLost = !wantKey || wantKey === pc.action || (pc.toAction && wantKey !== pc.toAction);
        const reachedPeak = Boolean(
          !pcClip || pcClip.failed || !curPlay || curPlay.action !== pc.action
          || projMs >= pc.targetMs
          || Boolean(pcClip.video?.ended)
          || pcEl >= pc.maxDurMs
        );
        if (targetLost || reachedPeak) {
          if (reachedPeak && curPlay && curPlay.action === pc.action && projMs > (curPlay.mediaMs || 0)) {
            curPlay.mediaMs = Math.min(curPlay.durationMs || projMs, projMs);
          }
          this._peakCatchup = null;
        }
      }

      // 2) 检查当前桥梁队列完成状态与中途目标变更（支持 Hub-and-Spoke 锚点桥 + 任意 A→B 直达过渡桥）
      let bridgeJustFinished = false;
      if (this._bridgeQueue.length > 0 && !hardBypass) {
        const head = this._bridgeQueue[0];
        const bClip = this._getClip(head.key);
        if (bClip?.lazy && !bClip.video && !bClip.img && !bClip.loading && !bClip.failed) {
          this._hydrateClipEntry(bClip);
        }
        const curPlay = this._clipPlay;
        const bDur = bClip ? (bClip.durationMs || bClip.naturalDurationMs || 1500) : 0;
        const headPlaying = Boolean(curPlay && curPlay.active && curPlay.isBridge && curPlay.action === head.key);
        const projMs = headPlaying ? calcProjMediaMs(curPlay, head.speed || 1) : 0;
        const settledBridgeEnded = Boolean(headPlaying && !curPlay.needInitialSeek && curPlay.readyAt >= 0 && bClip?.video && !bClip.video.seeking && bClip.video.ended);
        if (head.isDirectTransition) {
          const targetChanged = wantKey !== head.toAction;
          const loadTimedOut = Boolean(headPlaying && !bClip?.ready && (now - (curPlay.startNow || now)) >= 1500);
          const finished = !bClip || bClip.failed || loadTimedOut || (
            headPlaying && curPlay.readyAt >= 0 && !curPlay.needInitialSeek && (projMs >= bDur - 18 || settledBridgeEnded)
          );
          if (finished) {
            const aborted = !bClip || bClip.failed || loadTimedOut;
            this._bridgeQueue.shift();
            bridgeJustFinished = true;
            if (!aborted) {
              if (head.keepsWorkLaptop) {
                this._workLaptopActive = true;
              }
              if (head.endsAt === 'idle') {
                this._poseAnchor = '01';
                if (wantKey && wantKey === head.toAction) {
                  this._completedDirectTo = { action: wantKey, serial: wantSerial };
                  wantKey = '';
                  wantClip = false;
                }
              } else {
                const dstAnchor = this.clipAnchorOf(head.toAction);
                this._poseAnchor = dstAnchor.mid || dstAnchor.end || '01';
                if (wantKey && wantKey === head.toAction) {
                  this._pendingDirectEntry = {
                    action: wantKey,
                    serial: wantSerial,
                    fromBridgeKey: head.key,
                    keepsWorkLaptop: Boolean(head.keepsWorkLaptop),
                    softExit: Boolean(head.softExit),
                  };
                }
              }
            }
          } else if (targetChanged) {
            if (headPlaying && wantKey && this.resolveDirectTransition(head.toAction, wantKey) && projMs >= bDur * 0.70) {
              head.speed = Math.max(head.speed || 1, 1.6);
            } else if (headPlaying && projMs < Math.min(240, bDur * 0.25)) {
              this._bridgeQueue = [];
              if (projMs >= 50 && bClip.ready && !bClip.failed) {
                this._windDown = {
                  action: head.key,
                  serial: curPlay.serial,
                  mode: 'fade',
                  startNow: now,
                  durMs: Math.round(clamp(projMs * 0.35, 55, 85)),
                  speed: 1,
                  startMix: curPlay.mix || 1,
                };
              } else {
                this._pauseActiveClip();
              }
            } else {
              if (this._bridgeQueue.length > 1) this._bridgeQueue.length = 1;
              head.speed = Math.max(head.speed || 1, 1.8);
            }
          }
        } else {
          const headAnchor = this.clipAnchorOf(head.key);
          const tailAnchor = this.clipAnchorOf(this._bridgeQueue[this._bridgeQueue.length - 1].key);
          const targetChanged = tailAnchor.end !== wantAnchor;
          const finished = !bClip || bClip.failed || (
            headPlaying && curPlay.readyAt >= 0 && !curPlay.needInitialSeek && (projMs >= bDur - 18 || settledBridgeEnded)
          );
          if (finished) {
            this._poseAnchor = headAnchor.end;
            this._bridgeQueue.shift();
            bridgeJustFinished = true;
            if (this._bridgeQueue.length > 0 && this.clipAnchorOf(this._bridgeQueue[this._bridgeQueue.length - 1].key).end !== wantAnchor) {
              this._bridgeQueue = [];
            }
          } else if (targetChanged) {
            if (headPlaying && headAnchor.start === '01' && wantAnchor === '01' && projMs < Math.min(360, bDur * 0.28)) {
              this._bridgeQueue = [];
              this._poseAnchor = '01';
              if (projMs >= 60 && bClip.ready && !bClip.failed) {
                this._windDown = {
                  action: head.key,
                  serial: curPlay.serial,
                  mode: 'fade',
                  startNow: now,
                  durMs: Math.round(clamp(projMs * 0.35, 55, 85)),
                  speed: 1,
                  startMix: curPlay.mix || 1,
                };
              } else {
                this._pauseActiveClip();
              }
            } else {
              if (this._bridgeQueue.length > 1) this._bridgeQueue.length = 1;
              if ((wantKey && !useState) || reqAction) head.speed = Math.max(head.speed || 1, 1.6);
            }
          }
        }
      }

      // 3) 任意 A→B 直达过渡优先注入 + Hub-and-Spoke 声明式桥梁注入 & 苹果级中途打断判定（缺省直达过渡时 100% 向下兼容）
      if (!hardBypass && !this._windDown && !this._peakCatchup && !this._bridgeQueue.length && deskBlend <= 0.01 && deskPose <= 0.01) {
        const curActive = this._clipPlay?.active ? this._clipPlay : null;
        const prevKey = curActive ? curActive.action : '';
        const prevAnchorInfo = prevKey ? this.clipAnchorOf(prevKey) : null;
        const prevExited = Boolean(
          curActive && !curActive.isLoop && !curActive.isBridge
          && (curActive.durationMs || 0) > 0
          && (curActive.mediaMs ?? curActive.elapsedMs ?? 0) >= curActive.durationMs
          && (curActive.mix || 0) <= 0.001
        );
        let bridgeInjected = false;
        const prevClipObjForCut = prevKey ? this._getClip(prevKey) : null;
        const prevDurMs = curActive?.durationMs || 0;
        const prevProjMs = curActive ? calcProjMediaMs(curActive, 1) : 0;
        const prevStillMs = (prevClipObjForCut && prevClipObjForCut.stillMs > 0) ? prevClipObjForCut.stillMs : Math.round(prevDurMs * 0.45);
        const peakEntryMs = prevDurMs > 400 && prevStillMs > 0 ? Math.round(prevStillMs * 0.30) : 0;
        if (curActive && !prevExited && !curActive.isBridge && !bridgeJustFinished && prevKey && wantKey && prevKey !== wantKey) {
          const directTr = this.resolveDirectTransition(prevKey, wantKey);
          const edgeAllowed = !miniEdge || (
            miniEdge === 'bottom'
            && (BOTTOM_ACTION_CLIPS.has(prevKey) || WORK_CHAIN_CLIPS.has(prevKey))
            && (BOTTOM_ACTION_CLIPS.has(wantKey) || WORK_CHAIN_CLIPS.has(wantKey))
          ) || (
            sideWorkEnabled
            && (WORK_CHAIN_CLIPS.has(prevKey) || WORK_CHAIN_CLIPS.has(wantKey) || this._workLaptopActive || opts?.state === 'work')
            && !SLEEP_CHAIN_CLIPS.has(wantKey)
          );
          if (directTr && edgeAllowed) {
            let inWindow = Boolean(curActive.isLoop);
            let needCatchup = false;
            if (!inWindow) {
              const dur = prevDurMs;
              const el = prevProjMs;
              const stillRatio = (prevClipObjForCut && prevClipObjForCut.stillMs >= 0 && dur > 0) ? (prevClipObjForCut.stillMs / dur) : 0.45;
              const minRatio = Math.max(0.05, Math.min(0.12, stillRatio * 0.5));
              const maxDirectRatio = clamp(stillRatio + 0.25, 0.58, 0.74);
              const progress = dur > 0 ? el / dur : 0.5;
              if (dur <= 400) {
                inWindow = true;
              } else if (progress <= maxDirectRatio) {
                if (el < peakEntryMs && peakEntryMs - el >= 80 && prevClipObjForCut?.ready && !prevClipObjForCut.failed && !prevClipObjForCut.video?.ended) {
                  needCatchup = true;
                } else if (progress >= minRatio || el >= peakEntryMs) {
                  inWindow = true;
                }
              }
            }
            if (needCatchup) {
              if (directTr.lazy) this._hydrateClipEntry(directTr);
              const remToPeak = Math.max(80, peakEntryMs - prevProjMs);
              const catchSpeed = clamp(remToPeak / 160, 2.0, 3.2);
              this._peakCatchup = {
                action: prevKey,
                serial: curActive.serial,
                toAction: wantKey,
                targetMs: peakEntryMs,
                speed: catchSpeed,
                startNow: now,
                maxDurMs: Math.min(340, Math.ceil(remToPeak / catchSpeed) + 60),
              };
              bridgeInjected = true;
            } else if (inWindow) {
              if (directTr.lazy) this._hydrateClipEntry(directTr);
              const keepsLaptop = Boolean(directTr.keepsWorkLaptop);
              if (keepsLaptop) this._workLaptopActive = true;
              this._bridgeQueue = [{
                key: directTr.key,
                isDirectTransition: true,
                fromAction: prevKey,
                toAction: wantKey,
                endsAt: directTr.endsAt || 'peak',
                keepsWorkLaptop: keepsLaptop,
                softExit: Boolean(directTr.softExit),
                speed: 1.0,
              }];
              bridgeInjected = true;
            }
          }
        }
        let curAnchor = this._poseAnchor || '01';
        if (!bridgeInjected && !bridgeJustFinished && prevKey && prevAnchorInfo) {
          const curMediaMs = prevProjMs;
          if (!prevExited && wantKey && prevAnchorInfo.mid && this._inSameChain(prevKey, wantKey)) {
            const chainBridgeSeq = wantAnchor !== prevAnchorInfo.mid ? this.resolveBridgeSequence(prevAnchorInfo.mid, wantAnchor) : [];
            if (
              chainBridgeSeq.length > 0
              && !curActive.isLoop && !curActive.isBridge
              && curMediaMs < peakEntryMs && peakEntryMs - curMediaMs >= 80
              && prevClipObjForCut?.ready && !prevClipObjForCut.failed && !prevClipObjForCut.video?.ended
            ) {
              const remToPeak = Math.max(80, peakEntryMs - curMediaMs);
              const catchSpeed = clamp(remToPeak / 160, 2.0, 3.2);
              this._peakCatchup = {
                action: prevKey,
                serial: curActive.serial,
                toAction: wantKey,
                targetMs: peakEntryMs,
                speed: catchSpeed,
                startNow: now,
                maxDurMs: Math.min(340, Math.ceil(remToPeak / catchSpeed) + 60),
              };
              bridgeInjected = true;
            } else {
              curAnchor = prevAnchorInfo.mid;
            }
          } else if (prevExited || curActive.isLoop || curMediaMs >= (curActive.durationMs || 1) * 0.45) {
            curAnchor = prevAnchorInfo.end;
          } else {
            curAnchor = prevAnchorInfo.start;
          }
        }
        // 工作态常驻悬空笔记本信号：
        // 1) 若当前处于工作锚点（07/08）且工作仍在继续，用户触发非工作互动但尚无 work*->B 专属过渡时，若有前景笔电叠图则直接保持笔电常驻而不走 workOut 收起；
        // 2) 若互动期间笔电一直保持常驻，互动结束后若仍在工作态则跳过 workIn 直接无缝切回 work*；若工作已结束则从 07 走 workOut 自然收起笔电回 01。
        if (
          !bridgeInjected
          && this.workLaptopTex
          && (curAnchor === '07' || curAnchor === '08')
          && opts?.state === 'work'
          && useAction
          && wantKey
          && !WORK_CHAIN_CLIPS.has(wantKey)
          && !SLEEP_CHAIN_CLIPS.has(wantKey)
          && wantAnchor === '01'
        ) {
          this._workLaptopActive = true;
          curAnchor = '01';
        }
        if (!bridgeInjected && this._workLaptopActive) {
          if (wantKey && WORK_CHAIN_CLIPS.has(wantKey)) {
            curAnchor = wantAnchor;
          } else if (!wantKey || wantSleep) {
            if (!curActive || prevExited || curActive.isBridge) {
              this._workLaptopActive = false;
              curAnchor = '07';
              this._poseAnchor = '07';
            }
          }
        }
        const needSwitch = prevKey !== wantKey || (wantClip && curActive && curActive.serial !== wantSerial);
        if (!bridgeInjected && curAnchor !== wantAnchor) {
          const seq = this.resolveBridgeSequence(curAnchor, wantAnchor);
          if (seq.length > 0) {
            const isInterrupt = Boolean((wantKey || reqAction) && (curAnchor === '07' || curAnchor === '08' || curAnchor === '18'));
            const bSpeed = isInterrupt ? 1.6 : 1.0;
            this._bridgeQueue = seq.map((k) => ({ key: k, speed: bSpeed }));
            bridgeInjected = true;
          }
        }
        const sameChainHubPair = Boolean(
          this._inSameChain(prevKey, wantKey)
          && prevAnchorInfo?.start === '01' && prevAnchorInfo?.end === '01'
          && wantAnchor === '01' && !this.clipAnchorOf(wantKey).bridge
        );
        if (
          !bridgeInjected
          && !bridgeJustFinished && !prevExited && needSwitch && curActive && !curActive.isLoop && !curActive.isBridge
          && prevKey !== wantKey
          && (!this._inSameChain(prevKey, wantKey) || sameChainHubPair)
          && prevAnchorInfo?.end === '01' && wantAnchor === '01'
        ) {
          const prevClip = this._getClip(prevKey);
          const dur = curActive.durationMs || 0;
          const el = curActive.mediaMs ?? curActive.elapsedMs ?? 0;
          const rem = Math.max(0, dur - el);
          const prevLive = Boolean(prevClip && prevClip.ready && !prevClip.failed && !(prevClip.video && prevClip.video.ended));
          const directNonHub = Boolean(curActive.directSwap && prevAnchorInfo?.start !== '01');
          const minWindDownEl = directNonHub ? 0 : 160;
          if (prevLive && dur > 300 && el >= minWindDownEl && dur - prevProjMs > 8) {
            const progress = el / dur;
            if (rem <= 140) {
              // 已经在淡出：原速放完，不在半透明处切断
              this._windDown = {
                action: prevKey,
                serial: curActive.serial,
                mode: 'accel',
                startNow: now,
                durMs: Math.ceil(rem),
                speed: 1,
                startMix: curActive.mix || 1,
              };
            } else if (progress >= 0.45 && rem <= 1344) {
              const accelSpeed = clamp(rem / 240, 1.8, 3.2);
              this._windDown = {
                action: prevKey,
                serial: curActive.serial,
                mode: 'accel',
                startNow: now,
                durMs: Math.ceil(rem / accelSpeed),
                speed: accelSpeed,
                startMix: curActive.mix || 1,
              };
            } else {
              const fadeBaseEl = directNonHub ? Math.max(el, 200) : el;
              this._windDown = {
                action: prevKey,
                serial: curActive.serial,
                mode: 'fade',
                startNow: now,
                durMs: Math.round(clamp(fadeBaseEl * 0.35, 55, 90)),
                speed: 1,
                startMix: curActive.mix || 1,
              };
            }
          }
        }
      }

      // 4) 确定本帧实际要渲染的透明片段（优先执行 windDown > bridgeQueue > 目标动作/状态片段）
      let reqKey = wantKey;
      let isStateClip = useState;
      let isBridge = false;
      let activeBridgeHead = null;
      let internalSpeed = 1;
      let serial = wantSerial;
      if (this._windDown) {
        reqKey = this._windDown.action;
        isStateClip = false;
        serial = this._windDown.serial;
        internalSpeed = this._windDown.speed || 1;
      } else if (this._peakCatchup) {
        reqKey = this._peakCatchup.action;
        isStateClip = false;
        serial = this._peakCatchup.serial;
        internalSpeed = this._peakCatchup.speed || 1;
      } else if (this._bridgeQueue.length > 0) {
        activeBridgeHead = this._bridgeQueue[0];
        reqKey = activeBridgeHead.key;
        isStateClip = false;
        isBridge = true;
        internalSpeed = activeBridgeHead.speed || 1;
        serial = -1;
      }

      const clip = reqKey ? this._getClip(reqKey) : null;
      if (clip?.lazy && !clip.video && !clip.img && !clip.loading && !clip.failed) {
        this._hydrateClipEntry(clip);
      }
      const isLoop = Boolean(!isBridge && !this._windDown && (clip?.loop || isStateClip));
      const allowEdgeReq = Boolean(
        (miniEdge === 'bottom' && (
          isStateClip
          || BOTTOM_ACTION_CLIPS.has(reqKey)
          || (activeBridgeHead?.isDirectTransition && (BOTTOM_ACTION_CLIPS.has(activeBridgeHead.toAction) || WORK_CHAIN_CLIPS.has(activeBridgeHead.toAction)))
        ))
        || (isSideMini && (
          (isStateClip && WORK_CHAIN_CLIPS.has(reqKey))
          || WORK_CHAIN_CLIPS.has(reqKey)
          || (sideWorkEnabled && (opts?.state === 'work' || this._workLaptopActive) && !SLEEP_CHAIN_CLIPS.has(reqKey))
          || (activeBridgeHead?.isDirectTransition && (
            activeBridgeHead.keepsWorkLaptop
            || WORK_CHAIN_CLIPS.has(activeBridgeHead.fromAction)
            || WORK_CHAIN_CLIPS.has(activeBridgeHead.toAction)
            || this._workLaptopActive
          ))
        )),
      );
      const effWantClip = Boolean(clip && !clip.failed && !onDesk && (!miniEdge || allowEdgeReq));
      const canClip = effWantClip && deskBlend <= 0.01 && deskPose <= 0.01;
      const breathAnchor = this._clipBreathAnchor();

      if (!canClip) {
        if (!rm && !onDesk && (shownMix > 0.02 || shownSidePose !== isSideMini)) this._captureFade(now, shown);
        else if (this._fade && this._fade.at < 0) this._fade.at = now;
        this._pauseActiveClip();
        if (effWantClip) {
          if (!this._clipPending || this._clipPending.action !== reqKey || this._clipPending.serial !== serial) {
            this._clipPending = { action: reqKey, serial, since: now, active: true };
          } else if (now - this._clipPending.since >= 1500) {
            this._clipPending.active = false;
          }
          if (!rm && this.ctrl) {
            const recDt = this.ctrl.lastAt ? clamp((now - this.ctrl.lastAt) / 1000, 0.001, 0.05) : 0.016;
            this.ctrl.lookX = damp(this.ctrl.lookX || 0, 0, recDt, 0.025);
            this.ctrl.lookY = damp(this.ctrl.lookY || 0, 0, recDt, 0.025);
          }
        } else {
          this._clipPending = null;
          this._poseAnchor = wantSleep ? '18' : '01';
        }
        // 同步最新 deskScale / deskOffsetX / deskOffsetY 的腕口投影标定，确保任意机位缩放下鼠标与键位精准对齐
        if (this._articulatedHandsReady) this._ensureHandProjectionCalib();
        // 从桌前近景切入动作/工作片段时，先让 Live2D 以中立待机把机位拉回全身，并预对齐呼吸基准
        this.ctrl.step(now, effWantClip
          ? { ...opts, action: '', state: 'idle', look: null, clipAlignBreath: breathAnchor, clipHoldEyeOpen: true }
          : opts);
        if (effWantClip && (Number(this.ctrl?.deskBlend) || 0) <= 0.01 && (Number(this.ctrl?.deskPose) || 0) <= 0.01) {
          this._clipPending = null;
        }
        return true;
      }
      this._clipPending = null;

      const durMs = clip.durationMs || clip.naturalDurationMs || (reqKey === 'restock' ? 9500 : 8600);
      const stillSec = (clip.stillMs >= 0 ? clip.stillMs : durMs * 0.5) / 1000;

      if (!this._clipPlay || this._clipPlay.action !== reqKey || this._clipPlay.serial !== serial) {
        const prevPlay = this._clipPlay?.active ? this._clipPlay : null;
        const prevDone = Boolean(
          prevPlay && !prevPlay.isLoop && !prevPlay.isBridge
          && (prevPlay.durationMs || 0) > 0
          && (prevPlay.mediaMs ?? prevPlay.elapsedMs ?? 0) >= prevPlay.durationMs
          && (prevPlay.mix || 0) <= 0.001
        );
        const prevAction = prevPlay && !prevDone ? prevPlay.action : '';
        const prevWasWork = Boolean(prevAction && prevPlay.isStateClip && WORK_CHAIN_CLIPS.has(prevAction));
        const prevEnd = prevAction ? this.clipAnchorOf(prevAction).end : '';
        const curStart = this.clipAnchorOf(reqKey).start;
        const directEntry = (!isBridge && !this._windDown && this._pendingDirectEntry && this._pendingDirectEntry.action === reqKey && this._pendingDirectEntry.serial === serial)
          ? this._pendingDirectEntry
          : null;
        if (!isBridge && !this._windDown) this._pendingDirectEntry = null;
        const isDirectBridge = Boolean(isBridge && activeBridgeHead?.isDirectTransition);
        const enteringWorkFromOverlay = Boolean(this._workLaptopActive && !isBridge && WORK_CHAIN_CLIPS.has(reqKey));
        const startingOverlayReaction = Boolean(this._workLaptopActive && !isBridge && !WORK_CHAIN_CLIPS.has(reqKey) && prevWasWork);
        if (enteringWorkFromOverlay) {
          this._workLaptopActive = false;
        }
        const seamlessAnchorMatch = Boolean(prevAction && prevEnd && prevEnd === curStart && (prevPlay?.isBridge || isBridge || prevEnd !== '01'));
        const sameChain = Boolean(
          isDirectBridge
          || directEntry
          || enteringWorkFromOverlay
          || startingOverlayReaction
          || (isStateClip && WORK_CHAIN_CLIPS.has(reqKey) && prevWasWork)
          || this._inSameChain(prevAction, reqKey)
          || seamlessAnchorMatch
        );
        const prevHoldKey = directEntry?.fromBridgeKey || prevAction;
        const prevHold = sameChain && prevHoldKey && prevHoldKey !== reqKey ? this._getClip(prevHoldKey) : null;
        let holdAction = (prevHold && !prevHold.failed && prevHold.tex && prevHold.hasFrame) ? prevHoldKey : '';
        // 旧片段的纹理垫不住（没解出过首帧、不同组、画面里还叠着常驻电脑）就定格整张画面
        const snapped = Boolean(
          !rm && (!holdAction || enteringWorkFromOverlay)
          && (shownMix > 0.02 || sameChain || shownSidePose)
          && this._captureFade(now, shown, true)
        );
        if (snapped) holdAction = '';
        let seekStartMs = 0;
        if (directEntry && !isLoop) {
          const rawStill = clip.stillMs >= 0 ? clip.stillMs : Math.round(durMs * 0.45);
          seekStartMs = Math.round(clamp(rawStill, 0, Math.max(0, durMs - 220)));
        }
        const keepsWorkLaptop = Boolean(
          isDirectBridge
            ? activeBridgeHead.keepsWorkLaptop
            : (directEntry?.keepsWorkLaptop || this._workLaptopActive),
        );
        const softBlendMs = !holdAction
          ? 0
          : (directEntry?.softExit
            ? 120
            : ((isDirectBridge || directEntry || isBridge || prevPlay?.isBridge || startingOverlayReaction) ? 85 : 0));
        const startTargetSec = isLoop ? 0 : (seekStartMs / 1000);
        const curVidTime = clip.video && Number.isFinite(clip.video.currentTime) ? clip.video.currentTime : 0;
        const needsInitialSeek = Boolean(
          clip.video && (
            seekStartMs > 0
            || Math.abs(curVidTime - startTargetSec) > 0.06
            || clip.video.ended
          )
        );
        this._pauseActiveClip();
        this._clipPlay = {
          action: reqKey,
          serial,
          startNow: now,
          lastNow: now,
          readyAt: -1,
          elapsedMs: 0,
          mediaMs: seekStartMs,
          seekStartMs,
          needInitialSeek: needsInitialSeek,
          durationMs: durMs,
          mix: 0,
          active: true,
          startedPlay: false,
          isStateClip,
          isLoop,
          isBridge,
          isDirectTransition: isDirectBridge,
          fromAction: isDirectBridge ? (activeBridgeHead.fromAction || '') : '',
          toAction: isDirectBridge ? (activeBridgeHead.toAction || '') : '',
          keepsWorkLaptop,
          softBlendMs,
          directSwap: sameChain,
          snapped,
          holdAction,
        };
        clip.uploaded = false;
        if (!isLoop || needsInitialSeek) {
          clip.hasFrame = false;
          if (needsInitialSeek) clip.ready = false;
        }
      }

      const st = this._clipPlay;
      const dtRealMs = Math.max(0, now - st.lastNow);
      const elapsedMs = Math.max(0, now - st.startNow);
      const v = clip.video;
      const effPlaybackRate = clamp(clipSpeed * internalSpeed, 0.1, 4);
      if (v) {
        if (Boolean(v.loop) !== isLoop) {
          try { v.loop = isLoop; } catch { /* ignore */ }
        }
        const cycleSec = Number.isFinite(v.duration) && v.duration > 0
          ? v.duration
          : Math.max(0.2, durMs / 1000);
        const maxSec = Math.max(0.05, cycleSec - 0.04);
        // 先发出首帧 seek / play 指令，确保 Chromium 同步进入 v.seeking=true 后再判定 liveReady，杜绝旧末帧单帧闪现
        if (!rm && !clipPaused && !this._pageHidden) {
          if (Math.abs((v.playbackRate || 1) - effPlaybackRate) > 0.005) {
            try { v.playbackRate = effPlaybackRate; } catch { /* ignore */ }
          }
          if (!st.startedPlay && v.readyState >= 1) {
            st.startedPlay = true;
            const startTarget = isLoop ? 0 : clamp((st.seekStartMs || 0) / 1000, 0, maxSec);
            if (isLoop) {
              if (v.currentTime > 0.05 || v.ended) {
                try { v.currentTime = 0; } catch { /* ignore */ }
              }
              try { v.play()?.catch?.(() => undefined); } catch { /* ignore */ }
            } else {
              if (Math.abs(v.currentTime - startTarget) > 0.04 || v.ended) {
                try { v.currentTime = startTarget; } catch { /* ignore */ }
              }
              if (startTarget < maxSec - 0.04) {
                try { v.play()?.catch?.(() => undefined); } catch { /* ignore */ }
              }
            }
          }
        }
        if (st.needInitialSeek && st.startedPlay && !v.seeking && v.readyState >= 2) {
          const targetSeekSec = isLoop ? 0 : clamp((st.seekStartMs || 0) / 1000, 0, maxSec);
          if (Math.abs(v.currentTime - targetSeekSec) <= 0.14 || elapsedMs >= 450) {
            st.needInitialSeek = false;
            if (!isLoop && Number.isFinite(v.currentTime)) {
              st.mediaMs = Math.round(clamp(v.currentTime * 1000, 0, durMs));
            }
          }
        }
        const liveReady = !clip.failed && (rm || clipPaused || st.startedPlay) && !st.needInitialSeek && v.readyState >= 2 && v.videoWidth > 0 && !v.seeking;
        const cachedReady = !clip.failed && isLoop && !st.needInitialSeek && Boolean(clip.tex && clip.hasFrame);
        clip.ready = liveReady || cachedReady;
        if (clip.ready && st.readyAt < 0) {
          st.readyAt = now;
        }
        const blendElapsedMs = st.readyAt >= 0 ? Math.max(0, now - st.readyAt) : 0;
        if (liveReady && st.holdAction && !(st.softBlendMs > 0 && blendElapsedMs < st.softBlendMs)) st.holdAction = '';

        if (!rm && !clipPaused && !this._pageHidden) {
          if (clip.ready && !st.needInitialSeek) {
            st.mediaMs = (st.mediaMs || 0) + dtRealMs * internalSpeed;
          }
        } else if (clipPaused && !this._pageHidden) {
          st.mediaMs = (st.seekStartMs || 0) + elapsedMs;
        }

        if (rm) {
          if (!v.paused) { try { v.pause(); } catch { /* ignore */ } }
          const target = clamp(stillSec, 0, maxSec);
          if (v.readyState >= 1 && !v.seeking && Math.abs(v.currentTime - target) > 0.04) {
            try { v.currentTime = target; } catch { /* ignore */ }
          }
        } else if (clipPaused || this._pageHidden) {
          if (!v.paused) { try { v.pause(); } catch { /* ignore */ } }
          if (!this._pageHidden) {
            const rawSec = (st.mediaMs ?? elapsedMs) / 1000;
            const target = isLoop ? clamp(((rawSec % cycleSec) + cycleSec) % cycleSec, 0, maxSec) : clamp(rawSec, 0, maxSec);
            if (v.readyState >= 1 && !v.seeking && Math.abs(v.currentTime - target) > 0.02) {
              try { v.currentTime = target; } catch { /* ignore */ }
            }
          }
        } else if (st.startedPlay && !st.needInitialSeek) {
          if (isLoop) {
            if (v.ended && v.readyState >= 1 && !v.seeking) {
              try { v.currentTime = 0; } catch { /* ignore */ }
            }
            if (v.paused) {
              try { v.play()?.catch?.(() => undefined); } catch { /* ignore */ }
            }
          } else {
            const target = clamp((st.mediaMs ?? elapsedMs) / 1000, 0, maxSec);
            if (target >= maxSec - 0.02) {
              if (!v.paused) { try { v.pause(); } catch { /* ignore */ } }
            } else {
              const maxDrift = (this._windDown?.mode === 'accel' || this._peakCatchup)
                ? Math.min(0.18, Math.max(0.08, 0.08 * effPlaybackRate))
                : Math.max(0.10, 0.14 * effPlaybackRate);
              if (v.readyState >= 1 && !v.seeking && (v.ended || Math.abs(v.currentTime - target) > maxDrift)) {
                try { v.currentTime = target; } catch { /* ignore */ }
              }
              if (v.paused) {
                try { v.play()?.catch?.(() => undefined); } catch { /* ignore */ }
              }
            }
          }
        }
      } else {
        if (clip.ready && st.readyAt < 0) st.readyAt = now;
        const blendElapsedMs = st.readyAt >= 0 ? Math.max(0, now - st.readyAt) : 0;
        if (clip.ready && st.holdAction && !(st.softBlendMs > 0 && blendElapsedMs < st.softBlendMs)) st.holdAction = '';
        if (!rm && !clipPaused && !this._pageHidden) {
          if (clip.ready) {
            st.mediaMs = (st.mediaMs || 0) + dtRealMs * internalSpeed;
          }
        } else if (clipPaused && !this._pageHidden) {
          st.mediaMs = (st.seekStartMs || 0) + elapsedMs;
        }
      }
      st.elapsedMs = elapsedMs;
      st.durationMs = durMs;
      st.lastNow = now;
      st.isStateClip = isStateClip;
      st.isLoop = isLoop;
      st.isBridge = isBridge;

      if (this._fade && this._fade.at < 0 && (clip.ready || clip.failed || now - this._fade.since >= CLIP_WAIT_MS)) this._fade.at = now;
      if (st.readyAt >= 0) this._prefetchNext(wantKey, this._poseAnchor, opts?.state === 'work');

      const curAnchorInfo = this.clipAnchorOf(reqKey);
      if (!st.isDirectTransition && (isLoop || (st.mediaMs || 0) >= durMs * 0.45)) {
        this._poseAnchor = curAnchorInfo.end;
      }

      const holdClip = st.holdAction ? this._getClip(st.holdAction) : null;
      const hasHold = Boolean(holdClip && !holdClip.failed && holdClip.tex && holdClip.hasFrame);
      // 淡入从首帧就绪算起。按请求时刻算，片段加载稍慢就会从 0 直接跳到 1
      const shownMs = st.readyAt >= 0 ? Math.max(0, now - st.readyAt) : 0;
      const keepFullAtEnd = Boolean(
        (this._bridgeQueue.length > 1)
        || (isBridge && wantClip && (!activeBridgeHead?.isDirectTransition || activeBridgeHead.endsAt !== 'idle'))
        || (!st.isDirectTransition && curAnchorInfo.end !== '01' && curAnchorInfo.end !== '18')
      );
      if (!clip.ready && !hasHold) {
        st.mix = 0;
      } else if (this._windDown?.mode === 'fade') {
        const ease = smoothstep(0, Math.max(1, this._windDown.durMs), now - this._windDown.startNow);
        st.mix = clamp((this._windDown.startMix || 1) * (1 - ease), 0, 1);
      } else if (rm || ((st.directSwap || st.snapped) && isLoop)) {
        st.mix = 1;
      } else if (isLoop) {
        st.mix = clamp(smoothstep(0, 100, shownMs), 0, 1);
      } else {
        const enterMix = (st.directSwap || st.snapped) ? 1 : smoothstep(0, 80, shownMs);
        const mediaPos = st.mediaMs ?? elapsedMs;
        const exitSpan = this._windDown?.mode === 'accel' && this._windDown.speed > 1
          ? Math.min(180, Math.max(70, 75 * (this._windDown.speed || 1)))
          : 120;
        const exitMix = (!keepFullAtEnd && durMs > 300) ? (1 - smoothstep(durMs - exitSpan, durMs, mediaPos)) : 1;
        st.mix = clamp(Math.min(enterMix, exitMix), 0, 1);
      }

      // 底层 Live2D 姿态与呼吸相位对齐：
      // - 站姿 01 锚点：锁正面中立待机（ParamActPose=0）、头眼快回中、呼吸平滑锁至 0.30（交接耳区 IoU>=0.985）并防眨眼重影；
      // - 深睡 18 锚点（sleepIn 退场 / sleepOut 入场）：同步切入 Live2D 真实趴地深睡，杜绝起卧闪回站姿。
      const mediaPos = st.mediaMs ?? elapsedMs;
      const underSleep = Boolean(
        (curAnchorInfo.end === '18' && mediaPos >= Math.max(0, durMs - 140))
        || (curAnchorInfo.start === '18' && mediaPos <= 100)
      );
      if (!rm && !underSleep && this.ctrl && (Math.abs(this.ctrl.lookX || 0) > 1e-3 || Math.abs(this.ctrl.lookY || 0) > 1e-3)) {
        const recDt = this.ctrl.lastAt ? clamp((now - this.ctrl.lastAt) / 1000, 0.001, 0.05) : 0.016;
        this.ctrl.lookX = damp(this.ctrl.lookX, 0, recDt, 0.022);
        this.ctrl.lookY = damp(this.ctrl.lookY, 0, recDt, 0.022);
      }
      const clipExited = Boolean(!isLoop && !isBridge && !this._windDown && mediaPos >= durMs && st.mix <= 0.001);
      this.ctrl.step(now, underSleep
        ? { ...opts, miniEdge: '', action: '', state: 'sleep', look: null }
        : (clipExited
          ? { ...opts, miniEdge: isSideMini ? '' : miniEdge, action: '', state: 'idle', look: null }
          : {
            ...opts,
            miniEdge: '',
            action: '',
            state: 'idle',
            look: null,
            clipAlignBreath: breathAnchor,
            clipSnapBreath: st.mix >= 0.998 || (this._windDown?.mode !== 'fade' && mediaPos >= 100),
            clipHoldEyeOpen: true,
          }));
      return true;
    }

    /** 拖动时想被拎着的地方（舞台里的比例坐标）：模型能被拎着后领悬空晃时才有，否则 null（按住哪里拎哪里）。 */
    dragGrip() {
      if (!this.ready || !this.ctrl?._hangs() || !this.ctrl.hasNativeActions()) return null;
      return { x: this.ctrl._hangGripX() / LW, y: this.ctrl._hangTop() / LH };
    }

    /** 启动时探测模型内由 ParamFingerL/R 控制的离散静态爪贴片，以便桌前模式无缝升级为真 10 指连续关节手套渲染。 */
    _detectFingerStickers() {
      this._fingerStickerMask = null;
      this._leftFingerStickers = null;
      this._rightFingerStickers = null;
      this._leftHoverIdx = -1;
      this._rightHoverIdx = -1;
      this._articulatedHandsReady = false;
      this._coverArms = null;
      const ctrl = this.ctrl;
      if (ctrl) ctrl.coverArms = false;
      const m = this.model;
      if (!ctrl || !m || !ctrl.frontMask || (!ctrl.slots.fingerL && !ctrl.slots.fingerR)) return;
      const d = m.drawables;
      const p = m.parameters;
      if (!d || !p || typeof m.update !== 'function') return;
      const saved = Float32Array.from(p.values);
      const mask = ctrl.frontMask;
      try {
        ctrl._setRaw('deskMode', 1);
        ctrl._setRaw('deskBlend', 1);
        ctrl._setRaw('privacy', 0);
        ctrl._setRaw('mouseActive', 0);
        ctrl._setRaw('fingerL', 0);
        ctrl._setRaw('fingerR', 0);
        m.update();
        const baseOp = Float32Array.from(d.opacities);
        const leftSet = new Set();
        const rightSet = new Set();
        let leftHover = -1;
        let rightHover = -1;
        for (let code = 1; code <= 16; code++) {
          if (ctrl.slots.fingerL) {
            ctrl._setRaw('fingerL', code);
            ctrl._setRaw('fingerR', 0);
            m.update();
            for (let i = 0; i < d.count; i++) {
              if (mask[i] && baseOp[i] <= 0.01 && d.opacities[i] > 0.5) {
                leftSet.add(i);
                if (code === 1 && leftHover < 0) leftHover = i;
              }
            }
          }
          if (ctrl.slots.fingerR) {
            ctrl._setRaw('fingerL', 0);
            ctrl._setRaw('fingerR', code);
            m.update();
            for (let i = 0; i < d.count; i++) {
              if (mask[i] && baseOp[i] <= 0.01 && d.opacities[i] > 0.5) {
                rightSet.add(i);
                if (code === 1 && rightHover < 0) rightHover = i;
              }
            }
          }
        }
        if (leftSet.size >= 4 && rightSet.size >= 4 && leftHover >= 0 && rightHover >= 0) {
          const sm = new Uint8Array(d.count);
          for (const i of leftSet) sm[i] = 1;
          for (const i of rightSet) sm[i] = 1;
          this._fingerStickerMask = sm;
          this._leftFingerStickers = Array.from(leftSet);
          this._rightFingerStickers = Array.from(rightSet);
          this._leftHoverIdx = leftHover;
          this._rightHoverIdx = rightHover;
          this._articulatedHandsReady = true;
          this._handCalibKey = '';
          this._detectCoverArms();
        }
      } catch {
        this._articulatedHandsReady = false;
      } finally {
        p.values.set(saved);
        try { m.update(); } catch { /* ignore */ }
      }
      if (!this._articulatedHandsReady) {
        const hsCfg = this.config?.handStyle;
        if (Array.isArray(hsCfg?.wristAnchorL) && Array.isArray(hsCfg?.wristAnchorR)) {
          this._articulatedHandsReady = true;
          this._handCalibKey = '';
        }
      }
      if (this._articulatedHandsReady) this._ensureHandProjectionCalib();
    }

    /** 找出捂眼时互换的两组手臂图层：1 捂眼的手臂，2 桌上的手臂。凑不齐就沿用模型自己的直接切换。 */
    _detectCoverArms() {
      const ctrl = this.ctrl, m = this.model, d = m.drawables, mask = ctrl.frontMask;
      if (!ctrl.slots.privacy || ctrl.slots.privacyStage) return;
      // 和平时打字一样用悬停手势，模型自带的拳头贴图不算手臂
      ctrl._setRaw('fingerL', 1);
      ctrl._setRaw('fingerR', 1);
      m.update();
      const deskOp = Float32Array.from(d.opacities);
      ctrl._setRaw('privacy', 1);
      m.update();
      const kind = new Uint8Array(d.count);
      let elbow = -1e9, covers = 0, arms = 0;
      for (let i = 0; i < d.count; i++) {
        if (!mask[i] || this._fingerStickerMask[i]) continue;
        if (deskOp[i] > 0.5 && d.opacities[i] <= 0.01) { kind[i] = 2; arms++; }
        if (deskOp[i] > 0.01 || d.opacities[i] <= 0.5) continue;
        kind[i] = 1;
        covers++;
        // 模型坐标 y 向上。两只手臂里较高的底边是手肘，另一只的贴图可能连着衣摆，会更低
        const vp = d.vertexPositions[i];
        let low = 1e9;
        for (let k = 1; k < vp.length; k += 2) low = Math.min(low, vp[k]);
        elbow = Math.max(elbow, low);
      }
      if (covers < 2 || arms < 2) return;
      this._coverArms = { kind, elbow };
      ctrl.coverArms = true;
    }

    /** 捂眼进度对应的图层状态；没在捂眼、或模型没有可互换的手臂时返回 null。 */
    _coverState() {
      const arms = this._coverArms, u = Number(this.ctrl?.privacy) || 0;
      if (!arms || u <= 0.001 || (this.ctrl.deskPose || 0) < 0.5) return null;
      return { ...arms, ...coverLift(u) };
    }

    /** 捂眼的手臂画在键盘后面：先于键盘画，返回画没画。 */
    renderCoverArms() {
      return Boolean(this._coverState()) && this.render('cover');
    }

    /** 标定模型 ParamHandLX/LY/RX/RY 到 288×224 屏幕腕口坐标的线性映射（随 deskScale / deskOffsetX / deskOffsetY 自动更新）。 */
    _ensureHandProjectionCalib() {
      const ctrl = this.ctrl;
      const m = this.model;
      if (!this._articulatedHandsReady || !ctrl || !m || typeof m.update !== 'function') return;
      const key = `${this.config?.deskScale}|${this.config?.deskOffsetX}|${this.config?.deskOffsetY}`;
      if (this._handCalibKey === key && ctrl._handMap) return;
      const p = m.parameters;
      if (!p) return;
      const savedVals = Float32Array.from(p.values);
      const savedBlend = ctrl.deskBlend;
      const savedLx = ctrl.deskLeanX, savedLy = ctrl.deskLeanY, savedLr = ctrl.deskLeanRad;
      try {
        ctrl.deskBlend = 1;
        ctrl.deskLeanX = 0; ctrl.deskLeanY = 0; ctrl.deskLeanRad = 0;
        ctrl._setRaw('deskMode', 1);
        ctrl._setRaw('deskBlend', 1);
        ctrl._setRaw('privacy', 0);
        ctrl._setRaw('mouseActive', 0);
        ctrl._setRaw('fingerL', 1);
        ctrl._setRaw('fingerR', 1);
        const tf = this._renderTransform();
        const probe = (side, xSlot, ySlot, p0x, p0y, dPx, dPy) => {
          if (!ctrl.slots[xSlot] || !ctrl.slots[ySlot]) return null;
          ctrl._setRaw(xSlot, p0x); ctrl._setRaw(ySlot, p0y); m.update();
          const w0 = this._sampleWristAnchor(side, tf);
          ctrl._setRaw(xSlot, p0x + dPx); ctrl._setRaw(ySlot, p0y); m.update();
          const wX = this._sampleWristAnchor(side, tf);
          ctrl._setRaw(xSlot, p0x); ctrl._setRaw(ySlot, p0y + dPy); m.update();
          const wY = this._sampleWristAnchor(side, tf);
          if (!w0 || !wX || !wY) return null;
          const sx = (wX.wx - w0.wx) / dPx;
          const sy = (wY.wy - w0.wy) / dPy;
          if (Math.abs(sx) < 0.25 || Math.abs(sy) < 0.25) return null;
          return { sx, bx: w0.wx - sx * p0x, sy, by: w0.wy - sy * p0y };
        };
        const left = probe('left', 'handLX', 'handLY', 100, 190, 30, 16);
        const right = probe('right', 'handRX', 'handRY', 190, 190, -30, 16);
        if (left || right) {
          ctrl._handMap = { left, right };
          this._handCalibKey = key;
        }
      } catch { /* ignore */ } finally {
        p.values.set(savedVals);
        ctrl.deskBlend = savedBlend;
        ctrl.deskLeanX = savedLx; ctrl.deskLeanY = savedLy; ctrl.deskLeanRad = savedLr;
        try { m.update(); } catch { /* ignore */ }
      }
    }

    // 桌面布局不随进入/退出、捂眼时的手套可见性改变。
    usesArticulatedDesk() {
      return this._articulatedHandsReady && typeof root.PulsePetDesk?.fitArticulatedDesk === 'function';
    }

    /** 当前是否处于真 10 指关节手套渲染态（隐藏模型原 16 张静态爪贴片，保留蓝黑袖口并由 2D 连续关节渲染接管双手）。 */
    hasArticulatedHands() {
      return Boolean(
        this.ready
        && this._articulatedHandsReady
        && this.ctrl
        && !this.ctrl.privActive
        && (this.ctrl.deskBlend || 0) > 0.02
      );
    }

    /** 计算与 WebGL 顶点着色器严格一致的舞台投影、倾身与缩放参数，供渲染通道与腕口精确采样共享。 */
    _renderTransform() {
      const bounds = this._modelBounds();
      const mat = this._projection(bounds);
      const dbL = clamp(Number(this.ctrl?.deskBlend ?? 0), 0, 1);
      const offL = 1 - dbL;
      const hasActTf = offL > 0.001 && (
        Math.abs(this.ctrl?.actTx || 0) > 1e-4 || Math.abs(this.ctrl?.actTy || 0) > 1e-4 ||
        Math.abs(this.ctrl?.actRad || 0) > 1e-5 || Math.abs((this.ctrl?.actSx ?? 1) - 1) > 1e-4 ||
        Math.abs((this.ctrl?.actSy ?? 1) - 1) > 1e-4
      );
      let lX = (Number(this.ctrl?.deskLeanX) || 0) * dbL;
      let lY = (Number(this.ctrl?.deskLeanY) || 0) * dbL;
      let lR = (Number(this.ctrl?.deskLeanRad) || 0) * dbL;
      let sX = 1, sY = 1;
      const privP = Number(this.ctrl?.privPulse) || 0;
      if (dbL > 0.01 && Math.abs(privP) > 1e-4) {
        const pIn = Math.max(0, privP);
        const pOut = Math.max(0, -privP);
        lY += (2.2 * pIn - 1.2 * pOut) * dbL;
        sX = lerp(1, 1 + 0.02 * pIn - 0.012 * pOut, dbL);
        sY = lerp(1, 1 - 0.024 * pIn + 0.015 * pOut, dbL);
      }
      let leanPivotX = LW * 0.5;
      let leanPivotY = Number.isFinite(Number(this.ctrl?.deskLeanPivotY)) ? Number(this.ctrl.deskLeanPivotY) : 236;
      const groundVec = (Math.abs(lX) > 1e-4 || Math.abs(lY) > 1e-4 || Math.abs(lR) > 1e-5)
        ? [lX, lY, Math.cos(lR), Math.sin(lR)]
        : [0, 0, 1, 0];
      const groundPivotY = leanPivotY;
      if (hasActTf) {
        lX += (Number(this.ctrl.actTx) || 0) * offL;
        lY += (Number(this.ctrl.actTy) || 0) * offL;
        lR += (Number(this.ctrl.actRad) || 0) * offL;
        sX = lerp(1, Number(this.ctrl.actSx) || 1, offL);
        sY = lerp(1, Number(this.ctrl.actSy) || 1, offL);
        if (dbL < 0.5) {
          if (Number.isFinite(Number(this.ctrl.actPivotX))) leanPivotX = Number(this.ctrl.actPivotX);
          if (Number.isFinite(Number(this.ctrl.actPivotY))) leanPivotY = Number(this.ctrl.actPivotY);
        }
      }
      const leanVec = (Math.abs(lX) > 1e-4 || Math.abs(lY) > 1e-4 || Math.abs(lR) > 1e-5)
        ? [lX, lY, Math.cos(lR), Math.sin(lR)]
        : [0, 0, 1, 0];
      const scaleVec = [sX, sY];
      return { bounds, mat, dbL, leanVec, scaleVec, leanPivotX, leanPivotY, groundVec, groundPivotY };
    }

    /** 采样指定手在当前帧的实时袖口中心与可见度（精确投影 Live2D 网格顶点，像素级咬合袖口无接缝）。 */
    _sampleWristAnchor(side, tf) {
      const hsCfg = this.config?.handStyle;
      const [cuffMin, cuffMax] = Array.isArray(hsCfg?.cuffWidthRange) && hsCfg.cuffWidthRange.length === 2
        ? [Number(hsCfg.cuffWidthRange[0]) || 12, Number(hsCfg.cuffWidthRange[1]) || 26]
        : [12, 26];
      const hoverIdx = side === 'left' ? this._leftHoverIdx : this._rightHoverIdx;
      const stickers = side === 'left' ? this._leftFingerStickers : this._rightFingerStickers;
      const d = this.model?.drawables;
      if (!d || hoverIdx < 0 || !stickers?.length) {
        const explicit = side === 'left' ? hsCfg?.wristAnchorL : hsCfg?.wristAnchorR;
        if (Array.isArray(explicit) && explicit.length === 2 && this.ctrl) {
          const alpha = clamp(Number(this.ctrl.deskBlend) || 0, 0, 1);
          if (alpha <= 0.02) return null;
          const xSlot = side === 'left' ? 'handLX' : 'handRX';
          const ySlot = side === 'left' ? 'handLY' : 'handRY';
          const p = this.model?.parameters;
          const xi = this.ctrl.slots?.[xSlot]?.[0];
          const yi = this.ctrl.slots?.[ySlot]?.[0];
          const sx = (xi != null && p) ? (p.values[xi] - (p.defaultValues?.[xi] ?? explicit[0]) + explicit[0]) : explicit[0];
          const sy = (yi != null && p) ? (p.values[yi] - (p.defaultValues?.[yi] ?? explicit[1]) + explicit[1]) : explicit[1];
          const { leanVec, scaleVec, leanPivotX, leanPivotY } = tf;
          const dx = (sx - leanPivotX) * scaleVec[0];
          const dy = (sy - leanPivotY) * scaleVec[1];
          return {
            wx: leanPivotX + leanVec[0] + dx * leanVec[2] - dy * leanVec[3],
            wy: leanPivotY + leanVec[1] + dx * leanVec[3] + dy * leanVec[2],
            cuffW: clamp((cuffMin + cuffMax) * 0.5, cuffMin, cuffMax),
            alpha,
          };
        }
        return null;
      }
      let maxOp = 0;
      for (let k = 0; k < stickers.length; k++) {
        const op = d.opacities[stickers[k]] || 0;
        if (op > maxOp) maxOp = op;
      }
      if (maxOp <= 0.02) return null;
      const vp = d.vertexPositions[hoverIdx];
      if (!vp || vp.length < 4) return null;
      const { mat, leanVec, scaleVec, leanPivotX, leanPivotY } = tf;
      let minY = 1e9, maxY = -1e9;
      const pts = new Float32Array(vp.length);
      for (let j = 0; j < vp.length; j += 2) {
        const nx = vp[j] * mat[0] + mat[2];
        const ny = vp[j + 1] * mat[1] + mat[3];
        const sx = (nx + 1) * 144;
        const sy = (1 - ny) * 112;
        const dx = (sx - leanPivotX) * scaleVec[0];
        const dy = (sy - leanPivotY) * scaleVec[1];
        const wx = leanPivotX + leanVec[0] + dx * leanVec[2] - dy * leanVec[3];
        const wy = leanPivotY + leanVec[1] + dx * leanVec[3] + dy * leanVec[2];
        pts[j] = wx;
        pts[j + 1] = wy;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
      }
      const spanY = Math.max(4, maxY - minY);
      const topCut = minY + spanY * 0.28;
      let sumX = 0, cnt = 0, tx0 = 1e9, tx1 = -1e9;
      for (let j = 0; j < pts.length; j += 2) {
        if (pts[j + 1] <= topCut) {
          sumX += pts[j];
          cnt++;
          if (pts[j] < tx0) tx0 = pts[j];
          if (pts[j] > tx1) tx1 = pts[j];
        }
      }
      const wristX = cnt > 0 ? sumX / cnt : (pts[0] || 0);
      const wristY = minY + spanY * 0.28;
      const cuffW = cnt > 1 ? clamp(tx1 - tx0, cuffMin, cuffMax) : clamp(17, cuffMin, cuffMax);
      return { wx: wristX, wy: wristY, cuffW, alpha: clamp(maxOp, 0, 1) };
    }

    /**
     * 计算当帧双手 10 指的精确几何布局（供“真触键才亮”检测与渐变锥形动漫手套绘制复用，零重复计算、100% 像素一致）。
     */
    _computeArtHandLayout(opts = {}) {
      if (!this.hasArticulatedHands()) return null;
      const ctrl = this.ctrl;
      const art = ctrl?.artHands;
      if (!art) return null;
      const tf = this._renderTransform();
      const now = Number(opts.now) || Date.now();
      const reducedMotion = Boolean(opts.reducedMotion);
      const petDesk = opts.petDesk || null;
      const kbScale = typeof petDesk?.scale === 'number' && Number.isFinite(petDesk.scale)
        ? clamp(petDesk.scale, 0.5, 1.25)
        : 1;
      const dScale = Number(this.config?.deskScale) || Number(this.config?.scale) || 1;
      const hs = clamp((dScale / 1.38) * 0.90, 0.72, 1.05);

      const buildSide = (side) => {
        const hand = art[side];
        if (!hand?.active) return null;
        const anc = this._sampleWristAnchor(side, tf);
        if (!anc) return null;

        const sideSign = side === 'right' ? 1 : -1;
        const isMouse = hand.mode === 'mouse';
        const tiltDeg = side === 'left' ? (ctrl.handLTilt || 0) : (ctrl.handRTilt || 0);
        const typing = !isMouse && !hand.gameMode;
        // 前臂向内探时手背跟着向内转。腕部尽量贴着袖口，掌指关节可以展开。
        const wx = anc.wx;
        const wy = anc.wy;
        const homeX = ctrl.config.armIk?.[side]?.fingers?.home?.[0] ?? wx;
        const turn = typing ? 6 * sideSign + clamp((homeX - wx) * 0.38, -6, 6) : 0;
        const tiltRad = degToRad(turn + clamp(tiltDeg, -10, 10) * 0.45);
        const cosT = Math.cos(tiltRad), sinT = Math.sin(tiltRad);
        const rot = (dx, dy) => ({ x: dx * cosT - dy * sinT, y: dx * sinT + dy * cosT });

        const fingers = hand.fingers;
        const spread = typing ? Math.max(
          Math.min(fingers.index.press, fingers.pinky.press),
          0.6 * Math.min(fingers.index.press, fingers.ring.press),
          0.6 * Math.min(fingers.middle.press, fingers.pinky.press),
        ) : 0;
        const palmW = (isMouse ? 20.0 : 19.8 + 3.6 * spread) * hs;
        const palmH = (isMouse ? 8.6 : 8.0) * hs;
        const wristHalfW = clamp(anc.cuffW * 0.48, 7.2 * hs, 10.2 * hs);
        const mousePt = hand.mousePt && { x: hand.mousePt.x, y: hand.mousePt.y + (opts.mouse?.travel || 0) * kbScale };
        // 前臂从肩膀斜着伸向鼠标，手和鼠标一起顺着它转，不在手腕处拐直。绕鼠标中心整体转，指尖和按键的相对位置不变。
        // 离鼠标远时不转，避免带偏正在打字的手。
        const pivot = mousePt || hand.gripPt;
        const gripAngle = pivot && hand.grip > 0.001
          ? -sideSign * MOUSE_GRIP_RAD * hand.grip * (1 - smoothstep(6, 22, Math.hypot(wx - pivot.x, wy + 9 - pivot.y)))
          : 0;
        const palmCx = isMouse && mousePt ? wx + clamp((mousePt.x - wx) * 0.4, -3, 3) : wx;
        const palmBaseY = wy;
        const palmCy = palmBaseY + palmH * 0.52;

        const mcpSpec = {
          thumb:  { u: -0.46 * sideSign, v: 0.32 },
          index:  { u: -0.34 * sideSign, v: 0.94 },
          middle: { u: -0.10 * sideSign, v: 1.04 },
          ring:   { u:  0.14 * sideSign, v: 0.95 },
          pinky:  { u:  0.36 * sideSign, v: 0.77 },
        };
        const mcp = {};
        for (const f of ART_FINGER_ORDER) {
          const r = rot(mcpSpec[f].u * palmW, mcpSpec[f].v * palmH);
          mcp[f] = { x: palmCx + r.x, y: palmBaseY + r.y };
        }

        // 长度为投影尺寸。屈指时缩短指根到指腹的投影，伸展时仍受最大指长和侧偏限制。
        const fSpec = {
          thumb:  { bw: 4.7 * hs, tw: 3.8 * hs, maxR: 8.8 * hs,  minR: 4.8 * hs, maxLat: 6.2 * hs, arch: 1.4 * hs, restLen: 6.8 * hs, restDx: -2.8, phase: 0.4 },
          index:  { bw: 4.6 * hs, tw: 3.7 * hs, maxR: 11.4 * hs, minR: 6.4 * hs, maxLat: 4.4 * hs, arch: 2.0 * hs, restLen: 8.6 * hs, restDx: -0.5, phase: 1.2 },
          middle: { bw: 4.8 * hs, tw: 3.85 * hs, maxR: 12.2 * hs, minR: 6.8 * hs, maxLat: 3.8 * hs, arch: 2.2 * hs, restLen: 9.2 * hs, restDx:  0.0, phase: 2.1 },
          ring:   { bw: 4.5 * hs, tw: 3.6 * hs, maxR: 11.0 * hs, minR: 6.2 * hs, maxLat: 4.0 * hs, arch: 1.9 * hs, restLen: 8.3 * hs, restDx:  0.35, phase: 3.0 },
          pinky:  { bw: 4.0 * hs, tw: 3.25 * hs, maxR: 9.4 * hs,  minR: 5.4 * hs, maxLat: 4.6 * hs, arch: 1.6 * hs, restLen: 7.2 * hs, restDx:  0.75, phase: 3.9 },
        };

        // 待命时五指半伸着搭在键上。够键靠手掌带过去，单指按下只多伸 ART_PRESS_REACH，否则看着像手指被拉长。
        // 带修饰键的组合和游戏多键要同时够几排，放宽到 maxR。
        const hover = { thumb: 0.92, index: 1.02, middle: 1.03, ring: 1.02, pinky: 0.98 };
        const fan = { thumb: -3.8, index: -2.0, middle: -0.6, ring: 0.7, pinky: 1.9 };
        const modHeld = fingers.pinky.key === '⇧' || fingers.pinky.key === 'Ctrl' ? fingers.pinky.press : 0;
        const presses = ART_FINGER_ORDER.map((n) => fingers[n].press).sort((a, b) => b - a);
        const chord = typing ? modHeld : presses[1];
        const handPress = isMouse ? 0 : presses[0];
        const joints = {};
        for (const f of ART_FINGER_ORDER) {
          const fs = hand.fingers[f];
          const sp = fSpec[f];
          const k = mcp[f];
          const rawP = clamp(fs?.press || 0, 0, 1);
          const sym = clamp(fs?.sympathy || 0, 0, 0.22);
          const effP = clamp(rawP + sym * (1 - rawP), 0, 1);
          const idleBob = reducedMotion ? 0 : Math.sin(now * 0.0026 + sp.phase) * 0.22 * (1 - effP);

          let tx = fs?.hasTip ? fs.tipX : (k.x + sp.restDx * sideSign * hs);
          let ty = fs?.hasTip ? fs.tipY : (k.y + sp.restLen);

          if (!isMouse) {
            const natRestX = k.x + (typing ? fan[f] : sp.restDx) * sideSign * hs;
            const hintLimit = (typing ? 0.55 : 1.2) * hs;
            const softHintX = clamp((tx - natRestX) * 0.14, -hintLimit, hintLimit);
            const restX = natRestX + softHintX;
            // 一指按下，其余手指略抬
            const lift = (1.1 * handPress * (1 - rawP) + sym * 2.5) * hs;
            const restY = k.y + sp.restLen * hover[f] + idleBob - (f === 'thumb' ? 0 : lift);
            const reachU = smoothstep(0.06, 0.85, rawP);
            tx = lerp(restX, tx, reachU);
            // 触键时跟随键盘整体浮动和键帽下陷，待命指维持悬空。
            const travel = (opts.keyboardY || 0) + (opts.keySink || 0) * rawP;
            ty = lerp(restY, ty + travel, reachU);
          } else {
            const mc = mousePt;
            const mRx = 16.5 * kbScale;
            const mRy = 19.5 * kbScale;
            if (f === 'index' || f === 'middle') {
              const clickDrop = effP * 2.2 * hs;
              const btnX = mc ? (mc.x + (f === 'index' ? -5.8 : 4.2) * sideSign * kbScale) : tx;
              tx = lerp(k.x, btnX, 0.82);
              ty = mc
                ? Math.max(k.y + sp.restLen * 0.80, mc.y + mRy * 0.22 + clickDrop)
                : (k.y + sp.restLen * 0.94 + clickDrop + idleBob * 0.25);
            } else if (f === 'thumb') {
              tx = mc ? lerp(k.x, mc.x - mRx * 0.78 * sideSign, 0.66) : (k.x - 2.6 * sideSign * hs);
              ty = mc ? Math.max(k.y + sp.restLen * 0.65, mc.y + mRy * 0.05) : (k.y + sp.restLen * 0.80);
            } else if (f === 'ring') {
              tx = mc ? lerp(k.x, mc.x + mRx * 0.68 * sideSign, 0.64) : (k.x + 0.5 * sideSign * hs);
              ty = mc ? Math.max(k.y + sp.restLen * 0.66, mc.y + mRy * 0.10) : (k.y + sp.restLen * 0.82);
            } else {
              tx = mc ? lerp(k.x, mc.x + mRx * 0.80 * sideSign, 0.66) : (k.x + 0.9 * sideSign * hs);
              ty = mc ? Math.max(k.y + sp.restLen * 0.56, mc.y - mRy * 0.02) : (k.y + sp.restLen * 0.72);
            }
            ty += idleBob * 0.2;
          }

          const pressing = !isMouse && rawP > 0.12;
          const edgeFinger = f === 'index' || f === 'pinky';
          const extension = edgeFinger ? spread * 3.0 * hs : 0;
          const limLat = pressing ? sp.maxLat + extension : sp.maxLat * (isMouse || f === 'thumb' ? 0.90 : 0.55);
          const vx = clamp(tx - k.x, -limLat, limLat);
          let vy = ty - k.y;
          const minVy = pressing ? (f === 'thumb' ? 0.5 * hs : 3.2 * hs) : (f === 'thumb' ? 2.0 * hs : sp.minR * 0.72);
          if (!isMouse && vy < minVy) vy = minVy;
          const dist = Math.hypot(vx, vy) || 1;
          const maxLen = isMouse ? (sp.restLen * 1.18)
            : lerp(Math.min(sp.maxR, sp.restLen * hover[f] * ART_PRESS_REACH), sp.maxR + extension * 0.4, chord);
          const minLen = isMouse ? sp.minR : sp.minR * 0.65;
          const clampedDist = clamp(dist, minLen, maxLen);
          const ux = vx / dist;
          const uy = vy / dist;
          const fx = k.x + ux * clampedDist;
          const fy = k.y + uy * clampedDist;

          // 第二指节略向外拱，指腹收回掌心。下压时连同指节向前展开。
          const bend = f === 'thumb' ? -1.45 : fan[f] * (0.62 - 0.4 * rawP);
          const pipX = lerp(k.x, fx, 0.50) + bend * sideSign * hs;
          const pipY = lerp(k.y, fy, 0.55) - sp.arch * lerp(0.55, 0.16, rawP);
          // 远端指节随指腹回勾，松手时曲率更大。拇指只有一处转折。
          const tuck = f === 'thumb' ? 0 : (1 - rawP) * hs;
          const dipX = lerp(pipX, fx, 0.72) + (fx - k.x) * 0.16 + fan[f] * 0.2 * sideSign * tuck;
          const dipY = lerp(pipY, fy, 0.65) + tuck * 0.35;
          joints[f] = {
            kx: k.x, ky: k.y, pipX, pipY, dipX, dipY, tipX: fx, tipY: fy,
            bw: sp.bw, tw: sp.tw, press: effP, rawPress: rawP,
            targetR: fs?.targetR ?? -1, targetS: fs?.targetS ?? -1, slotKey: fs?.slotKey || '',
          };
        }

        return {
          side, sideSign, isMouse, mousePt, gripAngle, pivot, anc, wx, wy, palmW, palmH, wristHalfW,
          palmCx, palmBaseY, palmCy, tiltRad, mcp, joints,
        };
      };

      const layout = { hs, kbScale, now, left: buildSide('left'), right: buildSide('right') };
      this._artFrameCache = layout;
      return layout;
    }

    /**
     * 物理触键判定（真正“手指按到键帽才亮”，彻底杜绝隔空打字）：
     * 仅当某根手指真实绘制指尖 (tipX, tipY) 已触及对应键帽外框且按压深度达标时，才点亮该键帽或鼠标按键。
     */
    resolveKeyContacts(petDesk, desk, opts = {}) {
      // 手还捂着眼、没放回来：不亮键
      if (this.ready && this._coverState()) {
        if (!this.hasArticulatedHands() || this._coverState().hands < 0.5) return { keys: new Map(), hasMouseHand: false, mouseLeft: 0, mouseRight: 0 };
      }
      if (!this.hasArticulatedHands()) return null;
      if (this.usesArticulatedDesk()) petDesk = root.PulsePetDesk.fitArticulatedDesk(petDesk);
      const layout = this._computeArtHandLayout({ ...opts, petDesk, desk });
      if (!layout) return null;
      const kbOffX = typeof petDesk?.offsetX === 'number' && Number.isFinite(petDesk.offsetX) ? clamp(petDesk.offsetX, -64, 64) : 0;
      const kbOffY = typeof petDesk?.offsetY === 'number' && Number.isFinite(petDesk.offsetY) ? clamp(petDesk.offsetY, -96, 24) : 0;
      const kbScale = layout.kbScale;
      const mapKb = (x, y) => (kbOffX !== 0 || kbOffY !== 0 || kbScale !== 1)
        ? { x: LW * 0.5 + kbOffX + (x - LW * 0.5) * kbScale, y: 194 + kbOffY + (y - 194) * kbScale }
        : { x, y };

      const keys = new Map();
      const pad = 1.7 * layout.hs;
      let mouseLeft = 0;
      let mouseRight = 0;
      let hasMouseHand = false;

      for (const side of ['left', 'right']) {
        const h = layout[side];
        if (!h) continue;
        if (h.isMouse) {
          hasMouseHand = true;
          if (!h.mousePt) continue;
          const { rx = 15.2, ry = 20.5 } = opts.mouse || {};
          // 关节坐标还没有加上手的倾斜，鼠标的角度也换到同一坐标系里比较
          const angle = (opts.mouse?.angle || 0) - (h.gripAngle || 0);
          const buttonContact = (j, direction) => {
            const dx = (j.tipX - h.mousePt.x) / kbScale;
            const dy = (j.tipY - h.mousePt.y) / kbScale;
            const x = direction * (dx * Math.cos(angle) + dy * Math.sin(angle));
            const y = dy * Math.cos(angle) - dx * Math.sin(angle);
            if (x < -1 || y < -1 || Math.hypot(x / rx, y / ry) > 1) return 0;
            return smoothstep(0.28, 0.65, j.rawPress);
          };
          mouseLeft = buttonContact(h.joints.index, -h.sideSign);
          mouseRight = buttonContact(h.joints.middle, h.sideSign);
          continue;
        }
        for (const f of ART_FINGER_ORDER) {
          const j = h.joints[f];
          if (!j || j.rawPress < 0.45 || j.targetR < 0 || j.targetS < 0 || !j.slotKey) continue;
          const box = artKeyWorldBox(j.targetR, j.targetS, mapKb);
          const surfaceY = opts.keyboardY || 0;
          const touched = j.tipX >= box.x0 - pad && j.tipX <= box.x1 + pad
            && j.tipY >= box.y0 + surfaceY - pad && j.tipY <= box.y1 + surfaceY + pad;
          if (touched) {
            const strength = smoothstep(0.28, 0.62, j.rawPress);
            keys.set(j.slotKey, Math.max(keys.get(j.slotKey) || 0, strength));
          }
        }
      }
      return { keys, hasMouseHand, mouseLeft, mouseRight };
    }

    /**
     * 绘制纤巧修长锥形真 10 指动漫战术手套（位于键鼠之上、Live2D 袖口之下）：
     * - 完整保留角色原本蓝黑袖口，手腕自然藏入袖口零接缝；
     * - 三次贝塞尔控制近、远指节与指腹的弧度，按压时展开；
     * - 与 resolveKeyContacts 共享同帧精确指尖坐标，按到哪颗键哪颗键才亮，零隔空打字。
     */
    paintArticulatedHands(ctx, opts = {}) {
      if (!this.hasArticulatedHands() || !ctx) return false;
      const now = Number(opts.now) || Date.now();
      const layout = (this._artFrameCache && this._artFrameCache.now === now)
        ? this._artFrameCache
        : this._computeArtHandLayout(opts);
      if (!layout) return false;
      const hs = layout.hs;
      const hsCfg = this.config?.handStyle && typeof this.config.handStyle === 'object' ? this.config.handStyle : null;
      const handMode = hsCfg?.mode === 'fingerless' || hsCfg?.mode === 'bare' || hsCfg?.mode === 'paw' ? hsCfg.mode : 'glove';
      const pal = hsCfg?.palette && typeof hsCfg.palette === 'object' ? hsCfg.palette : {};
      const wristBand = hsCfg?.wristBand && typeof hsCfg.wristBand === 'object' && hsCfg.wristBand.color ? hsCfg.wristBand : null;
      const overlapY = Number.isFinite(Number(hsCfg?.overlapY)) ? clamp(Number(hsCfg.overlapY), -4, 24) : 4.8;
      const inkCol = pal.ink || (handMode === 'bare' ? '#2d201c' : '#0b0c10');
      const skinCol = pal.skin || '#fce1ca';
      const skinLight = pal.skinLight || '#fee4cd';
      const skinShadow = pal.skinShadow || '#e6bfaa';
      const gDark = pal.gloveDark || (handMode === 'paw' ? '#dfd4c9' : '#1c1b24');
      const gBase = pal.gloveBase || (handMode === 'paw' ? '#f2ece6' : '#2b2936');
      const gMid = pal.gloveMid || (handMode === 'paw' ? '#e7ddd3' : '#211f2b');
      const gLight = pal.gloveLight || (handMode === 'paw' ? '#fffaf5' : '#3e4051');
      const seamCol = pal.seam || '#191a27';
      const accentCol = pal.accent || '#557bb7';
      const padCol = pal.pad || '#f4a6b8';

      // 指节处稍宽，远端收细再过渡至圆形指腹。
      const knuckle = [0, 0.03, 0.17, 0.06, -0.16, -0.11, 0.08, 0.02, 0];
      const buildTaperedFingerPath = (j, inflate = 0) => {
        const steps = knuckle.length - 1;
        const leftPts = [];
        const rightPts = [];
        const rBase = j.bw * 0.50 + inflate;
        const rTip = j.tw * 0.46 + inflate;
        for (let i = 0; i <= steps; i++) {
          const t = i / steps;
          const mt = 1 - t;
          const a = mt * mt, b = 2 * mt * t, c = t * t;
          const px = a * mt * j.kx + 3 * a * t * j.pipX + 3 * mt * c * j.dipX + c * t * j.tipX;
          const py = a * mt * j.ky + 3 * a * t * j.pipY + 3 * mt * c * j.dipY + c * t * j.tipY;
          const dtx = a * (j.pipX - j.kx) + b * (j.dipX - j.pipX) + c * (j.tipX - j.dipX);
          const dty = a * (j.pipY - j.ky) + b * (j.dipY - j.pipY) + c * (j.tipY - j.dipY);
          const dlen = Math.hypot(dtx, dty) || 1;
          const nx = -dty / dlen;
          const ny = dtx / dlen;
          const w = lerp(rBase, rTip, t) + knuckle[i] * hs;
          leftPts.push({ x: px + nx * w, y: py + ny * w });
          rightPts.push({ x: px - nx * w, y: py - ny * w });
        }
        const tx = j.tipX - j.dipX;
        const ty = j.tipY - j.dipY;
        const tipAng = Math.atan2(ty, tx);
        ctx.beginPath();
        ctx.moveTo(leftPts[0].x, leftPts[0].y);
        for (let i = 1; i <= steps; i++) ctx.lineTo(leftPts[i].x, leftPts[i].y);
        ctx.arc(j.tipX, j.tipY, rTip, tipAng + Math.PI * 0.5, tipAng - Math.PI * 0.5, true);
        for (let i = steps; i >= 0; i--) ctx.lineTo(rightPts[i].x, rightPts[i].y);
        ctx.closePath();
      };

      const drawFingerShaded = (j) => {
        const ink = Math.max(0.75, 0.94 * hs);
        // 1) 真实触键接触阴影（指尖压上键帽时在指腹正下方投下清晰压影）
        if (j.press > 0.15) {
          ctx.save();
          ctx.fillStyle = `rgba(6, 10, 22, ${(0.38 * j.press).toFixed(3)})`;
          ctx.beginPath();
          ctx.ellipse(j.tipX, j.tipY + 0.9 * hs, j.tw * 0.68, j.tw * 0.38, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
        // 2) 纤巧渐变填充主体（按 handStyle.mode 渲染 glove / fingerless / bare / paw）
        if (handMode === 'glove') {
          const fg = ctx.createLinearGradient(j.kx, j.ky, j.tipX, j.tipY);
          fg.addColorStop(0, pal.gloveBase || '#282632');
          fg.addColorStop(0.32, pal.gloveLight || '#414254');
          fg.addColorStop(0.55, pal.gloveMid || '#20212f');
          fg.addColorStop(0.76, pal.gloveBase || '#313143');
          fg.addColorStop(1, pal.gloveTip || '#14141e');
          buildTaperedFingerPath(j, 0);
          ctx.fillStyle = fg;
          ctx.fill();
        } else if (handMode === 'fingerless') {
          ctx.save();
          buildTaperedFingerPath(j, 0);
          ctx.clip();
          const sg = ctx.createLinearGradient(j.kx, j.ky, j.tipX, j.tipY);
          sg.addColorStop(0, skinShadow);
          sg.addColorStop(0.45, skinCol);
          sg.addColorStop(0.82, skinLight);
          sg.addColorStop(1, skinShadow);
          ctx.fillStyle = sg;
          ctx.fillRect(Math.min(j.kx, j.tipX) - 10 * hs, Math.min(j.ky, j.tipY) - 10 * hs, Math.abs(j.tipX - j.kx) + 20 * hs, Math.abs(j.tipY - j.ky) + 20 * hs);
          // 近节指套覆盖（至 t≈0.44）
          const sx = lerp(j.kx, j.pipX, 0.85);
          const sy = lerp(j.ky, j.pipY, 0.85);
          const ddx = j.tipX - j.kx, ddy = j.tipY - j.ky;
          const dlen = Math.hypot(ddx, ddy) || 1;
          const nx = -ddy / dlen, ny = ddx / dlen;
          const hw = j.bw * 1.1;
          const bx = j.kx - (ddx / dlen) * 3 * hs, by = j.ky - (ddy / dlen) * 3 * hs;
          const cg = ctx.createLinearGradient(bx, by, sx, sy);
          cg.addColorStop(0, gDark);
          cg.addColorStop(0.65, gBase);
          cg.addColorStop(1, gLight);
          ctx.fillStyle = cg;
          ctx.beginPath();
          ctx.moveTo(bx + nx * hw, by + ny * hw);
          ctx.lineTo(sx + nx * hw, sy + ny * hw);
          ctx.lineTo(sx - nx * hw, sy - ny * hw);
          ctx.lineTo(bx - nx * hw, by - ny * hw);
          ctx.closePath();
          ctx.fill();
          ctx.strokeStyle = inkCol;
          ctx.lineWidth = Math.max(0.7, 0.85 * hs);
          ctx.beginPath();
          ctx.moveTo(sx + nx * hw, sy + ny * hw);
          ctx.lineTo(sx - nx * hw, sy - ny * hw);
          ctx.stroke();
          ctx.restore();
          buildTaperedFingerPath(j, 0);
        } else {
          const bg = ctx.createLinearGradient(j.kx, j.ky, j.tipX, j.tipY);
          if (handMode === 'bare') {
            bg.addColorStop(0, skinShadow);
            bg.addColorStop(0.35, skinCol);
            bg.addColorStop(0.78, skinLight);
            bg.addColorStop(1, skinShadow);
          } else {
            bg.addColorStop(0, gDark);
            bg.addColorStop(0.4, gBase);
            bg.addColorStop(0.85, gLight);
            bg.addColorStop(1, gMid);
          }
          buildTaperedFingerPath(j, 0);
          ctx.fillStyle = bg;
          ctx.fill();
          if (handMode === 'paw') {
            ctx.fillStyle = padCol;
            ctx.beginPath();
            ctx.arc(j.tipX, j.tipY, j.tw * 0.28, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        // 3) 细腻薄墨线勾边（清晰分指但不臃肿）
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.lineWidth = ink;
        ctx.strokeStyle = inkCol;
        ctx.stroke();
        // 4) 柔和动漫指背高光带（沿指背拱脊轻扫，赋予立体质感）
        ctx.strokeStyle = pal.highlight || (handMode === 'glove'
          ? `rgba(174, 194, 233, ${0.23 + 0.28 * j.rawPress})`
          : `rgba(255, 246, 236, ${0.28 + 0.22 * j.rawPress})`);
        ctx.lineWidth = Math.max(0.72, j.tw * 0.29);
        ctx.beginPath();
        ctx.moveTo(lerp(j.kx, j.pipX, 0.58) - 0.38 * hs, lerp(j.ky, j.pipY, 0.58));
        ctx.quadraticCurveTo(j.pipX - 0.4 * hs, j.pipY, lerp(j.pipX, j.tipX, 0.25), lerp(j.pipY, j.tipY, 0.25));
        ctx.stroke();
        // 指腹边缘的反光随落指深度变化。
        if (j.rawPress > 0.45) {
          ctx.strokeStyle = pal.pressGlow || `rgba(87, 161, 255, ${0.7 * smoothstep(0.45, 1, j.rawPress)})`;
          ctx.lineWidth = 0.9 * hs;
          ctx.beginPath();
          ctx.arc(j.tipX, j.tipY, j.tw * 0.32, 0.23 * Math.PI, 0.81 * Math.PI);
          ctx.stroke();
        }
      };

      const coverHands = this._coverState()?.hands ?? 1;
      const drawOneHand = (h) => {
        if (!h || coverHands <= 0.001) return;
        const { sideSign, isMouse, anc, wx, wy, palmW, palmH, wristHalfW, palmCx, palmBaseY, palmCy, tiltRad, mcp, joints } = h;
        ctx.save();
        ctx.globalAlpha *= anc.alpha * coverHands;
        if (h.gripAngle) {
          ctx.translate(h.pivot.x, h.pivot.y);
          ctx.rotate(h.gripAngle);
          ctx.translate(-h.pivot.x, -h.pivot.y);
        }

        // 1) 手掌柔和环境落影
        ctx.fillStyle = isMouse ? 'rgba(10, 14, 24, 0.14)' : 'rgba(10, 14, 24, 0.15)';
        ctx.beginPath();
        ctx.ellipse(palmCx, palmBaseY + palmH * 1.05, palmW * 0.56, palmH * 0.52, tiltRad * 0.5, 0, Math.PI * 2);
        ctx.fill();

        const wristTopY = wy - overlapY * hs;
        const wInner = { x: wx - wristHalfW * sideSign, y: wristTopY };
        const wOuter = { x: wx + wristHalfW * sideSign, y: wristTopY };
        const idx = mcp.index, mid = mcp.middle, rng = mcp.ring, pnk = mcp.pinky;
        const pnkSide = { x: pnk.x + 1.8 * sideSign * hs, y: pnk.y - 0.9 * hs };
        const idxSide = { x: idx.x - 2.0 * sideSign * hs, y: idx.y - 1.0 * hs };

        const buildPalmPath = () => {
          ctx.beginPath();
          ctx.moveTo(wInner.x, wInner.y);
          ctx.lineTo(wOuter.x, wOuter.y);
          ctx.quadraticCurveTo(lerp(wOuter.x, pnkSide.x, 0.65) + 0.9 * sideSign * hs, palmBaseY + palmH * 0.35, pnkSide.x, pnkSide.y);
          ctx.quadraticCurveTo(pnk.x, pnk.y + 1.8 * hs, rng.x, rng.y + 1.7 * hs);
          ctx.quadraticCurveTo(mid.x, mid.y + 2.0 * hs, idx.x, idx.y + 1.7 * hs);
          ctx.quadraticCurveTo(idxSide.x, idxSide.y + 1.2 * hs, lerp(wInner.x, idxSide.x, 0.5) - 0.6 * sideSign * hs, palmBaseY + palmH * 0.36);
          ctx.closePath();
        };

        // 2) 统一薄外轮廓底层（柔和整体感，不过度加粗）
        const inkOuter = Math.max(1.0, 1.25 * hs);
        buildPalmPath();
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.lineWidth = inkOuter * 1.7;
        ctx.strokeStyle = inkCol;
        ctx.stroke();
        for (const f of ART_FINGER_ORDER) {
          buildTaperedFingerPath(joints[f], inkOuter * 0.65);
          ctx.fillStyle = inkCol;
          ctx.fill();
        }

        // 3) 内侧拇指着色
        drawFingerShaded(joints.thumb);

        // 4) 手背体积渐变填充
        const grad = ctx.createLinearGradient(palmCx, wristTopY, palmCx, palmBaseY + palmH * 1.15);
        if (handMode === 'bare') {
          grad.addColorStop(0, skinShadow);
          grad.addColorStop(0.46, skinCol);
          grad.addColorStop(1, skinLight);
        } else {
          grad.addColorStop(0, gDark);
          grad.addColorStop(0.46, gBase);
          grad.addColorStop(1, gMid);
        }
        buildPalmPath();
        ctx.fillStyle = grad;
        ctx.fill();

        // 5) 其余四指着色（按下指画在最前）
        const four = ['pinky', 'ring', 'index', 'middle'].sort((a, b) => joints[a].press - joints[b].press);
        for (const f of four) drawFingerShaded(joints[f]);

        // 6) 手背顺着掌骨弧线覆盖指根，外侧收暗，内侧留一道折光。
        ctx.fillStyle = handMode === 'bare' ? skinCol : (pal.gloveBase || (handMode === 'paw' ? gBase : '#282633'));
        ctx.beginPath();
        ctx.moveTo(idxSide.x, idxSide.y);
        ctx.quadraticCurveTo(mid.x, mid.y + 2.1 * hs, pnkSide.x, pnkSide.y);
        ctx.lineTo(pnkSide.x - sideSign * hs, palmCy);
        ctx.lineTo(idxSide.x + sideSign * hs, palmCy);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = handMode === 'bare' ? skinLight : gLight;
        ctx.beginPath();
        ctx.moveTo(idx.x, idx.y - 1.5 * hs);
        ctx.quadraticCurveTo(palmCx, palmCy - 2.8 * hs, rng.x + 1.5 * sideSign * hs, rng.y - 1.6 * hs);
        ctx.quadraticCurveTo(mid.x, mid.y - 0.1 * hs, idx.x, idx.y - 1.5 * hs);
        ctx.fill();

        if (handMode === 'glove' || handMode === 'fingerless') {
          // 手背拼缝顺着指根弯曲，内侧缝线带点缀反光。
          ctx.save();
          ctx.translate(palmCx, palmCy);
          ctx.rotate(tiltRad);
          ctx.scale(sideSign * hs, hs);
          ctx.strokeStyle = seamCol;
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(-8, 1.6);
          ctx.quadraticCurveTo(-4, -3.4, 5.6, -1.4);
          ctx.lineTo(7.7, 0.6);
          ctx.stroke();
          ctx.strokeStyle = accentCol;
          ctx.lineWidth = 0.9;
          ctx.beginPath();
          ctx.moveTo(-7.2, 1.8);
          ctx.quadraticCurveTo(-6.0, 0.2, -3.3, -0.5);
          ctx.stroke();
          ctx.restore();
        } else if (handMode === 'paw') {
          ctx.fillStyle = padCol;
          ctx.beginPath();
          ctx.ellipse(palmCx, palmCy + 0.5 * hs, palmW * 0.22, palmH * 0.26, tiltRad, 0, Math.PI * 2);
          ctx.fill();
        }

        // 7) 可选护腕/手套腕带（如无指训练手套的钴蓝魔术贴腕带）
        if (wristBand) {
          const bandH = clamp(Number(wristBand.height ?? 3.6), 1, 16) * hs;
          const bw = wristHalfW + 0.8 * hs;
          const by = wristTopY + 0.6 * hs;
          ctx.save();
          ctx.fillStyle = wristBand.color;
          ctx.strokeStyle = inkCol;
          ctx.lineWidth = Math.max(0.75, 0.9 * hs);
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(wx - bw, by, bw * 2, bandH, 1.4 * hs);
          else ctx.rect(wx - bw, by, bw * 2, bandH);
          ctx.fill();
          ctx.stroke();
          if (wristBand.accent) {
            ctx.fillStyle = wristBand.accent;
            ctx.fillRect(wx - bw * 0.72, by + bandH * 0.28, bw * 1.44, Math.max(1, bandH * 0.44));
          }
          ctx.restore();
        }

        ctx.restore();
      };

      drawOneHand(layout.left);
      drawOneHand(layout.right);
      return true;
    }

    /** 渲染指定通道：'all' | 'back' | 'cover'（捂眼手臂）| 'front'。 */
    render(pass = 'all') {
      const ok = this._renderPass(pass);
      if (pass !== 'all') this._renderedAt = -1;
      else if (ok) {
        this._renderedAt = this._stepNow;
        if (this._fade) {
          this._drawFade();
          // 画面里叠着旧帧，下一次不能当成「没变」跳过
          this._lastFullClipSig = '';
        }
      }
      return ok;
    }

    _renderPass(pass) {
      if (!this.ready || !this.canvas.width || !this.canvas.height) return false;
      const gl = this.gl;
      if (gl.isContextLost?.()) return false;
      let activeClip = pass === 'all' && this._clipPlay?.active && this._clipPlay.mix > 0.001
        ? this._getClip(this._clipPlay.action)
        : null;
      const heldClip = pass === 'all' && this._clipPlay?.active && this._clipPlay.holdAction
        ? this._getClip(this._clipPlay.holdAction)
        : null;
      const heldReady = Boolean(heldClip && !heldClip.failed && heldClip.tex && heldClip.hasFrame);
      const blendElapsed = (this._clipPlay?.readyAt >= 0) ? Math.max(0, (this._clipPlay.lastNow || 0) - this._clipPlay.readyAt) : 0;
      const softBlending = Boolean(
        activeClip && activeClip.ready && !activeClip.failed
        && heldReady
        && (this._clipPlay.softBlendMs || 0) > 0
        && blendElapsed < this._clipPlay.softBlendMs,
      );
      if (activeClip && (!activeClip.ready || activeClip.failed) && heldReady) {
        activeClip = heldClip;
      }
      const needLaptopOverlay = Boolean(
        pass === 'all'
        && this._workLaptopActive
        && this.workLaptopTex
        && !this._clipBakesWorkLaptop(activeClip, this._clipPlay),
      );
      const clipMix = activeClip && (activeClip.ready || (activeClip.tex && activeClip.hasFrame)) && !activeClip.failed ? this._clipPlay.mix : 0;
      if (clipMix >= 0.998) {
        const fullSig = !softBlending
          ? `${activeClip.key}|${this.canvas.width}x${this.canvas.height}|${needLaptopOverlay ? 1 : 0}|${activeClip.uploadedFrame ?? 0}|${Math.round((activeClip.lastFrameTime || 0) * 1000)}`
          : '';
        if (fullSig && !this._fade && this._lastFullClipSig === fullSig && !this._clipDirty && activeClip.hasFrame && !this._clipNeedsTexUpload(activeClip)) {
          return true;
        }
        let drew = false;
        if (softBlending) {
          this._lastFullClipSig = '';
          const u = clamp(smoothstep(0, this._clipPlay.softBlendMs, blendElapsed), 0, 1);
          drew = this._drawActionClip(heldClip, 1);
          if (u > 0.001) drew = this._drawActionClip(activeClip, u) || drew;
        } else {
          drew = this._drawActionClip(activeClip, 1);
          if (drew) {
            this._clipDirty = false;
            this._lastFullClipSig = `${activeClip.key}|${this.canvas.width}x${this.canvas.height}|${needLaptopOverlay ? 1 : 0}|${activeClip.uploadedFrame ?? 0}|${Math.round((activeClip.lastFrameTime || 0) * 1000)}`;
          }
        }
        if (drew) {
          if (needLaptopOverlay) this._drawStageOverlay(this.workLaptopTex, 1);
          return true;
        }
      }
      this._lastFullClipSig = '';
      const d = this.model.drawables;
      const tf = this._renderTransform();
      const { bounds, mat, leanVec, scaleVec, leanPivotX, leanPivotY, groundVec, groundPivotY } = tf;
      const mask = this.ctrl.frontMask;
      const ground = this.ctrl.groundMask;
      const hideGround = Boolean(this.ctrl.shouldHideGroundParts?.() || this.ctrl.miniEdge);
      const hideFingerStickers = pass === 'front' && this.hasArticulatedHands() ? this._fingerStickerMask : null;
      const cover = pass === 'front' || pass === 'cover' ? this._coverState() : null;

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

      // BongoCat 背景层（resources/background.png，含桌板与键盘底图，与模型同坐标系）
      if (pass !== 'front' && pass !== 'cover' && this.bgTex) {
        this._drawQuad(mat, bounds, this.bgTex);
      }

      let lastMaskKey = '';
      const f = this.flags;
      const multColors = d.multiplyColors;
      const screenColors = d.screenColors;

      for (let oi = 0; oi < this.order.length; oi++) {
        const i = this.order[oi];
        if (pass === 'back' && mask && mask[i]) continue;
        if (pass === 'front' && (!mask || !mask[i])) continue;
        const coverKind = cover ? cover.kind[i] : 0;
        if (pass === 'cover' ? !coverKind : coverKind === 1) continue;
        if (hideFingerStickers && hideFingerStickers[i]) continue;
        if (hideGround && ground && ground[i]) continue;
        if (!coverKind && !f.visible(d.dynamicFlags[i])) continue;
        // 桌上的手臂画两份：键盘前面的随手淡出，后面那份垫着，等捂眼手臂抬到位再撤
        const opacity = !coverKind ? d.opacities[i]
          : (coverKind === 1 ? cover.cover : (pass === 'cover' ? cover.under : cover.hands));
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
            this._renderMask(mIds, mCount, mat, leanVec, leanPivotY, scaleVec, leanPivotX);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, this.canvas.width, this.canvas.height);
          }
        }

        const cFlags = d.constantFlags[i];
        if (f.doubleSided(cFlags)) gl.disable(gl.CULL_FACE);
        else { gl.enable(gl.CULL_FACE); gl.frontFace(gl.CCW); gl.cullFace(gl.BACK); }

        const cb = colorBlendOf(d, i);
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
        const onGround = Boolean(ground && ground[i]);
        // 捂眼手臂绕手肘那条线抬起
        const lift = coverKind === 1 ? cover.scaleY : 1;
        let lv = onGround ? groundVec : leanVec;
        let pivotY = onGround ? groundPivotY : leanPivotY;
        if (lift < 1) {
          const elbowY = (1 - cover.elbow * mat[1] - mat[3]) * 112;
          const dy = (elbowY - leanPivotY) * scaleVec[1];
          lv = [leanVec[0] - dy * leanVec[3], leanPivotY + leanVec[1] + dy * leanVec[2] - elbowY, leanVec[2], leanVec[3]];
          pivotY = elbowY;
        }
        gl.uniform4f(this.mainLoc.lean, lv[0], lv[1], lv[2], lv[3]);
        gl.uniform2f(this.mainLoc.pivot, onGround ? LW * 0.5 : leanPivotX, pivotY);
        gl.uniform2f(this.mainLoc.scale, onGround ? 1 : scaleVec[0], onGround ? 1 : scaleVec[1] * lift);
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

      // BongoCat 按键叠图最顶层（resources/{left,right}-keys/*.png，含高亮键帽与落爪）
      if (pass !== 'back' && pass !== 'cover') {
        if (this.ctrl.activeLeftKey) {
          const lt = this.leftKeyTex.get(this.ctrl.activeLeftKey);
          if (lt) this._drawQuad(mat, legacyKeyOverlayBounds(bounds, lt.w, lt.h), lt);
        }
        if (this.ctrl.activeRightKey) {
          const rt = this.rightKeyTex.get(this.ctrl.activeRightKey);
          if (rt) this._drawQuad(mat, legacyKeyOverlayBounds(bounds, rt.w, rt.h), rt);
        }
      }

      d.resetDynamicFlags?.();
      if (clipMix > 0.001 && clipMix < 0.998 && activeClip) {
        this._drawActionClip(activeClip, clipMix);
      }
      if (needLaptopOverlay) {
        this._drawStageOverlay(this.workLaptopTex, 1);
      }
      return true;
    }

    _renderMask(mIds, mCount, mat, leanVec = [0, 0, 1, 0], leanPivotY = 236, scaleVec = [1, 1], leanPivotX = LW * 0.5) {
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
      gl.uniform4f(this.maskLoc.lean, leanVec[0], leanVec[1], leanVec[2], leanVec[3]);
      gl.uniform2f(this.maskLoc.pivot, leanPivotX, leanPivotY);
      gl.uniform2f(this.maskLoc.scale, scaleVec[0], scaleVec[1]);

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

  /** 默认 01 站姿锚点对应的 Live2D 精确呼吸相位（经真实 Electron WebGL 逐像素标定，earIoU=0.9983 / IoU=0.9996）。 */
  const DEFAULT_CLIP_BREATH = 0.30;
  /** 当前段、垫底段、目标段，加上两段提前读入的收尾，再留几段给刚放过的。 */
  const MAX_LAZY_CLIP_VIDEOS = 8;
  /** 画面突变时新旧画面叠化多久；新片段最多等多久。 */
  const FADE_MS = 140;
  const CLIP_WAIT_MS = 1500;
  const DIRECT_TRANSITION_KEY_RE = /^(?:tr_([A-Za-z0-9_-]{1,40})_to_([A-Za-z0-9_-]{1,40})|([A-Za-z0-9_-]{1,40})(?:->|__to__)([A-Za-z0-9_-]{1,40}))$/;
  function parseDirectTransitionKey(key) {
    if (typeof key !== 'string' || !key) return null;
    const m = DIRECT_TRANSITION_KEY_RE.exec(key);
    if (!m) return null;
    const from = m[1] || m[3] || '';
    const to = m[2] || m[4] || '';
    if (!from || !to || from === to) return null;
    return { from, to };
  }
  const DEFAULT_HUB_ANCHOR = Object.freeze({ start: '01', end: '01', group: 'hub' });
  /** 01 中心枢纽 + 声明式特殊动作锚点表（未列出的任何新动作默认以 01 为唯一枢纽 O(1) 自动接入）。 */
  const CLIP_ANCHORS = Object.freeze({
    work1: Object.freeze({ start: '07', end: '07', group: 'work' }),
    work2: Object.freeze({ start: '07', end: '07', group: 'work' }),
    think: Object.freeze({ start: '08', end: '08', group: 'work' }),
    workIn: Object.freeze({ start: '01', end: '07', group: 'work', bridge: true }),
    workOut: Object.freeze({ start: '07', end: '01', group: 'work', bridge: true }),
    workToThink: Object.freeze({ start: '07', end: '08', group: 'work', bridge: true }),
    thinkToWork: Object.freeze({ start: '08', end: '07', group: 'work', bridge: true }),
    thinkOut: Object.freeze({ start: '08', end: '01', group: 'work', bridge: true }),
    workError: Object.freeze({ start: '07', end: '07', group: 'work' }),
    workWait: Object.freeze({ start: '07', end: '07', group: 'work' }),
    kneeDropL: Object.freeze({ start: '01', end: '01', mid: '11', group: 'kneel' }),
    kneeDropR: Object.freeze({ start: '01', end: '01', mid: '12', group: 'kneel' }),
    kneeDropLToApologize: Object.freeze({ start: '11', end: '09', group: 'kneel', bridge: true }),
    kneeDropRToApologize: Object.freeze({ start: '12', end: '09', group: 'kneel', bridge: true }),
    kneelApologize: Object.freeze({ start: '09', end: '09', group: 'kneel' }),
    kneelForgive: Object.freeze({ start: '09', end: '01', group: 'kneel' }),
    chestGuard: Object.freeze({ start: '01', end: '01', mid: '19', group: 'chest' }),
    chestGuardToEndure: Object.freeze({ start: '19', end: '01', group: 'chest', bridge: true }),
    chestEndure: Object.freeze({ start: '01', end: '01', mid: '20', group: 'chest' }),
    zipperResist: Object.freeze({ start: '01', end: '01', mid: '13', group: 'zipper' }),
    zipperResistToReveal: Object.freeze({ start: '13', end: '01', group: 'zipper', bridge: true }),
    zipperReveal: Object.freeze({ start: '01', end: '01', mid: '14', group: 'zipper' }),
    sleepIn: Object.freeze({ start: '01', end: '18', group: 'sleep', bridge: true }),
    sleepOut: Object.freeze({ start: '18', end: '01', group: 'sleep', bridge: true }),
  });
  /** 声明式跨锚点桥梁路由表（仅播放模型包实际挂载的片段，缺省时自动无感回落兼容旧包）。 */
  const CLIP_BRIDGES = Object.freeze({
    '01->07': ['workIn'],
    '01->08': ['workIn', 'workToThink'],
    '07->08': ['workToThink'],
    '08->07': ['thinkToWork'],
    '07->01': ['workOut'],
    '08->01': ['thinkOut'],
    '11->09': ['kneeDropLToApologize'],
    '12->09': ['kneeDropRToApologize'],
    '01->18': ['sleepIn'],
    '18->01': ['sleepOut'],
  });
  /** 贴底边（任务栏）允许直接播放的上半身互动与工作位透明视频片段（左右门框与顶边仍保护原生探头）。 */
  const BOTTOM_ACTION_CLIPS = new Set([
    'chestGuard', 'chestGuardToEndure', 'chestEndure',
    'shoulderL', 'shoulderR',
    'zipperResist', 'zipperResistToReveal', 'zipperReveal',
    'headPat',
    'workIn', 'workOut', 'workToThink', 'thinkToWork', 'thinkOut',
    'workError', 'workWait',
  ]);
  const WORK_CHAIN_CLIPS = new Set(['work1', 'work2', 'think', 'workIn', 'workOut', 'workToThink', 'thinkToWork', 'thinkOut', 'workError', 'workWait']);
  /** 跪地 QTE 与原谅起身连续姿势组：同组切换走 directSwap + holdAction 纹理保持，杜绝经由站姿单帧闪回。 */
  const KNEEL_CHAIN_CLIPS = new Set(['kneeDropL', 'kneeDropR', 'kneeDropLToApologize', 'kneeDropRToApologize', 'kneelApologize', 'kneelForgive']);
  const CHEST_CHAIN_CLIPS = new Set(['chestGuard', 'chestGuardToEndure', 'chestEndure']);
  const ZIPPER_CHAIN_CLIPS = new Set(['zipperResist', 'zipperResistToReveal', 'zipperReveal']);
  const SLEEP_CHAIN_CLIPS = new Set(['sleepIn', 'sleepOut']);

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
    DEFAULT_CLIP_BREATH,
    CLIP_ANCHORS,
    CLIP_BRIDGES,
    parseDirectTransitionKey,
    ACT_POSE,
    MOUSE_GRIP_RAD,
    coverLift,
    FIX10_CEL_KEYS,
    FIX10_RST_KEYS,
    evalHermite,
    solveLive2dArmIK,
    pickArmForm,
    shortArmChain,
    colorBlendOf,
    privacyPeekAt,
    privacyPeekAtR4,
    privacyParamOf,
    mapSignedParam,
    mapUnitParam,
    shouldHideBuiltInDesk,
    bongoKeyCandidates,
    resolveBongoOverlays,
    legacyKeyOverlayBounds,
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
