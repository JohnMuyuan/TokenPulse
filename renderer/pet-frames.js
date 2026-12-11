'use strict';
/*
 * 动作图逐帧播放器：自定义图片宠物与 Live2D 全态包里按状态给的动图（WebP / GIF / APNG）。
 *
 * <img> 只按图里写的帧时长一格一格播。这里用 ImageDecoder 解出每一帧画到画布上，时间轴和原图完全一致，
 * 只在“相邻两帧几乎一样”（打盹、发呆、轻轻晃）时，在帧尾做一小段原地交叉淡化，让细小动作不那么跳；
 * 大动作（受惊、戳一下、跳起来、拖动）原样逐帧切，保持干脆，不补位移、不叠影。
 * 不支持 ImageDecoder、只有一帧、解码失败时 decode 返回 null，由调用方继续用 <img>。
 * 纯计算部分（轮廓差、时间轴采样）不依赖浏览器，Node 单测直接用。
 */
(function (root) {
  const DEFAULT_FRAME_MS = 100;
  const MIN_FRAME_MS = 11; // 和 Chromium 一致：≤10ms 的帧按 100ms 播
  const XF_MAX = 0.5; // 交叉淡化窗口最多占一帧时长的 50%（帧的后半段慢慢淡入下一帧）
  const XF_MIN = 0.15;
  const XF_SLOPE = 5; // 两帧轮廓差每多 0.01，淡化窗口缩短 5%
  const BLEND_MAX_DIFF = 0.07; // 轮廓差超过 7% 算大动作：不淡化，原样切帧
  const ANALYSIS_SCALE = 0.25;
  const MAX_FRAMES = 240;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const smooth = (x) => x * x * (3 - 2 * x);

  /** ImageDecoder / VideoFrame 的帧时长（微秒）换算成毫秒；缺省或过短按 100ms。 */
  function frameMs(durationUs) {
    const ms = Number(durationUs) / 1000;
    return Number.isFinite(ms) && ms >= MIN_FRAME_MS ? ms : DEFAULT_FRAME_MS;
  }

  /** b 相对 a 平移 (dx, dy) 后的轮廓差：Σ|a − b'| / Σmax(a, b')，0 表示完全重合。a、b 为 0..1 的 alpha。 */
  function maskDiff(a, b, w, h, dx, dy) {
    let diff = 0, uni = 0;
    for (let y = 0; y < h; y++) {
      const yb = y + dy;
      const rowB = yb >= 0 && yb < h ? yb * w : -1;
      const rowA = y * w;
      for (let x = 0; x < w; x++) {
        const va = a[rowA + x];
        const xb = x + dx;
        const vb = rowB >= 0 && xb >= 0 && xb < w ? b[rowB + xb] : 0;
        if (va === 0 && vb === 0) continue;
        diff += va > vb ? va - vb : vb - va;
        uni += va > vb ? va : vb;
      }
    }
    return uni > 0 ? diff / uni : 0;
  }

  /**
   * 由每帧时长和相邻帧轮廓差（含最后一帧回到第一帧）建时间轴。
   * xf[i]：第 i 帧末尾淡入下一帧的窗口（占该帧时长的比例），轮廓差越大越短，超过 BLEND_MAX_DIFF 为 0（直接切）。
   */
  function buildTrack(durations, diffs) {
    const n = durations.length;
    const dur = durations.map((d) => (Number.isFinite(d) && d > 0 ? d : DEFAULT_FRAME_MS));
    const start = [];
    let total = 0;
    for (let i = 0; i < n; i++) { start.push(total); total += dur[i]; }
    const xf = dur.map((_, i) => {
      const d = Number(diffs?.[i]);
      if (!Number.isFinite(d) || d > BLEND_MAX_DIFF) return 0;
      return clamp(XF_MAX - XF_SLOPE * d, XF_MIN, XF_MAX);
    });
    return { n, dur, start, total, xf };
  }

  /**
   * 在 tMs（从开始播放算起，循环）处采样：当前帧 i、下一帧 j、淡入比例 mix。
   * blend=false（减弱动效）时只按原帧切换。
   */
  function sampleTrack(track, tMs, blend = true) {
    const { n, dur, start, total, xf } = track;
    let t = Number(tMs) || 0;
    t = ((t % total) + total) % total;
    let i = n - 1;
    for (let k = 0; k < n; k++) { if (t < start[k] + dur[k]) { i = k; break; } }
    if (!blend || n < 2 || !(xf[i] > 0)) return { i, j: i, mix: 0 };
    const j = (i + 1) % n;
    const p = clamp((t - start[i]) / dur[i], 0, 1);
    const w = xf[i];
    return { i, j, mix: smooth(clamp((p - (1 - w)) / w, 0, 1)) };
  }

  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  let scratch = null;
  /**
   * 按 object-fit: contain + object-position: 50% 100%（和 <img> 一致）把采样画进 box。
   * 两帧交叉淡化先在一张清空的内部画布上合成（lighter 叠加要求底下是空的），再整块画到目标上，目标原有内容不受影响。
   */
  function drawSample(g, set, sample, box) {
    const k = Math.min(box.w / set.width, box.h / set.height);
    const ox = (box.w - set.width * k) / 2;
    const oy = box.h - set.height * k;
    const c = set.crop;
    const single = sample.mix <= 0.002 || sample.mix >= 0.998 || sample.i === sample.j;
    const tw = Math.max(1, Math.ceil(box.w)), th = Math.max(1, Math.ceil(box.h));
    let t = g, bx = box.x, by = box.y;
    if (!single) {
      if (!scratch) scratch = makeCanvas(tw, th);
      if (scratch.width !== tw || scratch.height !== th) { scratch.width = tw; scratch.height = th; }
      t = scratch.getContext('2d');
      t.setTransform(1, 0, 0, 1, 0, 0);
      t.globalAlpha = 1;
      t.globalCompositeOperation = 'source-over';
      t.clearRect(0, 0, tw, th);
      bx = 0; by = 0;
    }
    t.imageSmoothingEnabled = true;
    t.imageSmoothingQuality = 'high';
    const put = (idx, alpha, op) => {
      t.globalAlpha = alpha;
      t.globalCompositeOperation = op;
      t.drawImage(set.frames[idx], bx + ox + c.x * k, by + oy + c.y * k, c.w * k, c.h * k);
    };
    if (single) {
      if (sample.mix >= 0.998 && sample.i !== sample.j) put(sample.j, 1, 'source-over');
      else put(sample.i, 1, 'source-over');
    } else {
      put(sample.i, 1 - sample.mix, 'source-over');
      put(sample.j, sample.mix, 'lighter');
      t.globalAlpha = 1;
      t.globalCompositeOperation = 'source-over';
      g.drawImage(scratch, box.x, box.y);
    }
    t.globalAlpha = 1;
    t.globalCompositeOperation = 'source-over';
  }

  /**
   * 解码一张 data: URL 动图。返回 { width, height, crop, frames: ImageBitmap[], track, bytes, close() }；
   * 不是动图（只有一帧）、格式不支持或失败时返回 null。frames 只保留所有帧并集轮廓的裁切框，省内存。
   */
  async function decode(src) {
    if (typeof ImageDecoder !== 'function' || typeof createImageBitmap !== 'function' || typeof src !== 'string') return null;
    const m = /^data:([^;,]+)[;,]/i.exec(src);
    const type = m ? m[1].toLowerCase() : '';
    if (!/^image\/(webp|gif|png|apng|avif)$/.test(type)) return null;
    let dec = null;
    const raw = [];
    const bitmaps = [];
    try {
      if (typeof ImageDecoder.isTypeSupported === 'function' && !(await ImageDecoder.isTypeSupported(type))) return null;
      const data = await (await fetch(src)).arrayBuffer();
      dec = new ImageDecoder({ data, type });
      await dec.tracks.ready;
      const count = dec.tracks.selectedTrack ? dec.tracks.selectedTrack.frameCount : 0;
      if (!(count > 1) || count > MAX_FRAMES) return null;
      for (let i = 0; i < count; i++) {
        const { image } = await dec.decode({ frameIndex: i, completeFramesOnly: true });
        raw.push({ image, ms: frameMs(image.duration) });
      }
      const W = raw[0].image.displayWidth, H = raw[0].image.displayHeight;
      if (!(W > 0 && H > 0)) return null;
      const aw = Math.max(8, Math.round(W * ANALYSIS_SCALE)), ah = Math.max(8, Math.round(H * ANALYSIS_SCALE));
      const ac = makeCanvas(aw, ah);
      const ag = ac.getContext('2d', { willReadFrequently: true });
      const masks = [];
      let bx0 = aw, by0 = ah, bx1 = -1, by1 = -1;
      for (const { image } of raw) {
        ag.clearRect(0, 0, aw, ah);
        ag.drawImage(image, 0, 0, aw, ah);
        const px = ag.getImageData(0, 0, aw, ah).data;
        const mask = new Float32Array(aw * ah);
        for (let p = 0, q = 3; p < mask.length; p++, q += 4) {
          const a = px[q] / 255;
          mask[p] = a;
          if (a > 0.02) {
            const x = p % aw, y = (p - x) / aw;
            if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
          }
        }
        masks.push(mask);
      }
      if (bx1 < 0) return null;
      const sx = W / aw, sy = H / ah;
      const cx0 = clamp(Math.floor(bx0 * sx) - 3, 0, W - 1), cy0 = clamp(Math.floor(by0 * sy) - 3, 0, H - 1);
      const cx1 = clamp(Math.ceil((bx1 + 1) * sx) + 3, cx0 + 1, W), cy1 = clamp(Math.ceil((by1 + 1) * sy) + 3, cy0 + 1, H);
      const crop = { x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 };
      for (const { image } of raw) bitmaps.push(await createImageBitmap(image, crop.x, crop.y, crop.w, crop.h));
      const diffs = [];
      for (let i = 0; i < count; i++) diffs.push(maskDiff(masks[i], masks[(i + 1) % count], aw, ah, 0, 0));
      const track = buildTrack(raw.map((r) => r.ms), diffs);
      const frames = bitmaps.splice(0);
      return {
        width: W,
        height: H,
        crop,
        frames,
        track,
        bytes: crop.w * crop.h * 4 * frames.length,
        close() { for (const b of frames) { try { b.close(); } catch { /* ignore */ } } frames.length = 0; },
      };
    } catch {
      return null;
    } finally {
      for (const r of raw) { try { r.image.close(); } catch { /* ignore */ } }
      for (const b of bitmaps) { try { b.close(); } catch { /* ignore */ } }
      if (dec) { try { dec.close(); } catch { /* ignore */ } }
    }
  }

  root.PulsePetFrames = {
    DEFAULT_FRAME_MS,
    BLEND_MAX_DIFF,
    frameMs,
    maskDiff,
    buildTrack,
    sampleTrack,
    drawSample,
    decode,
  };
})(typeof window !== 'undefined' ? window : globalThis);
