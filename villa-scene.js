/*!
 * villa-scene.js
 * 艺术家别墅展陈空间 —— 程序化生成的环境层（Three.js r128 / 经典脚本）
 *
 * 设计目标：只替换“环境”，不动“挂画 + 拖拽 + 旋转 + 组合”的业务逻辑。
 * 对外只暴露 wallHits（隐形拾取面，契约与老站完全一致）与 anchors（挂画锚点）。
 *
 * 用法：
 *   var V = VillaScene.build(scene, THREE, {
 *     renderer: renderer,      // ★ 必须：IBL(PMREM) / 曝光 / 阴影需要它
 *     artWidth: 6.4,           // 单位：米（老站是 cm，记得 /100）
 *     artHeight: 3.2,
 *     night: false,
 *     quality: 'high'          // 'high' | 'low'
 *   });
 *   wallHits = V.wallHits;
 *
 * 坐标系：单位米，y 向上。主展墙位于 z = 0 平面，面向 +Z，中心 x = 0。
 */
(function (global) {
  'use strict';

  var T3 = null;       // THREE 引用，由 build() 注入
  var ANISO = 4;       // 各向异性，由 build() 覆盖

  // 曝光基线（P0-1）。ACES + sRGB 输出下，1.0 会把白墙顶到 240~250，
  // 直方图整个挤在亮部，画面就永远读作"白模"。0.78 是量出来的甜点：
  // 主展墙 205~228、侧墙 175~195、暗部才留得住 95~135 的中间调。
  var EXPOSURE_DAY = 0.60;

  /* =========================================================================
   * 0. 基础数学 / 噪声
   * ========================================================================= */

  /** 确定性随机数发生器（保证每次刷新贴图一致）。 */
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * 可平铺（periodic）二维值噪声。
   * noise(x, y, period) —— period 必须为 <=256 的整数，采样坐标以 period 为周期回绕。
   */
  function makeNoise(seed) {
    var rnd = mulberry32(seed);
    var G = 256;
    var grid = new Float32Array(G * G);
    for (var i = 0; i < G * G; i++) { grid[i] = rnd(); }
    return function (x, y, period) {
      var p = period || G;
      if (p > G) { p = G; }
      var xi = Math.floor(x);
      var yi = Math.floor(y);
      var xf = x - xi;
      var yf = y - yi;
      var u = xf * xf * (3 - 2 * xf);
      var v = yf * yf * (3 - 2 * yf);
      var x0 = ((xi % p) + p) % p;
      var x1 = (((xi + 1) % p) + p) % p;
      var y0 = ((yi % p) + p) % p;
      var y1 = (((yi + 1) % p) + p) % p;
      var r0 = (y0 & 255) * G;
      var r1 = (y1 & 255) * G;
      var a = grid[r0 + (x0 & 255)];
      var b = grid[r0 + (x1 & 255)];
      var c = grid[r1 + (x0 & 255)];
      var d = grid[r1 + (x1 & 255)];
      return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
    };
  }

  /** 分形叠加（fBm），保持可平铺。 */
  function fbm(noise, u, v, base, oct, gain) {
    var g = gain === undefined ? 0.5 : gain;
    var sum = 0;
    var amp = 1;
    var norm = 0;
    var p = base;
    for (var o = 0; o < oct; o++) {
      sum += amp * noise(u * p, v * p, p);
      norm += amp;
      amp *= g;
      p = p * 2 > 256 ? 256 : p * 2;
    }
    return sum / norm;
  }

  function clamp01(x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }
  function mix(a, b, t) { return a + (b - a) * t; }
  function smoothstep(e0, e1, x) {
    var t = clamp01((x - e0) / (e1 - e0 || 1e-6));
    return t * t * (3 - 2 * t);
  }

  /* =========================================================================
   * 1. canvas 与贴图工具
   * ========================================================================= */

  function createCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  /**
   * 由 canvas 生成 THREE.CanvasTexture 并配置好平铺参数。
   * @param {HTMLCanvasElement} cv
   * @param {number} rx      横向 repeat
   * @param {number} ry      纵向 repeat
   * @param {boolean} srgb   是否为颜色贴图（颜色贴图用 sRGBEncoding）
   */
  /** 贴片专用：ClampToEdge，避免 RepeatWrapping 造成的首尾像素混色硬边。 */
  function texDecal(cv) {
    var t = new T3.CanvasTexture(cv);
    t.wrapS = T3.ClampToEdgeWrapping;
    t.wrapT = T3.ClampToEdgeWrapping;
    t.repeat.set(1, 1);
    t.anisotropy = ANISO;
    t.encoding = T3.LinearEncoding;
    t.needsUpdate = true;
    return t;
  }

  function tex(cv, rx, ry, srgb) {
    var t = new T3.CanvasTexture(cv);
    t.wrapS = T3.RepeatWrapping;
    t.wrapT = T3.RepeatWrapping;
    t.repeat.set(rx || 1, ry || 1);
    t.anisotropy = ANISO;
    t.encoding = srgb ? T3.sRGBEncoding : T3.LinearEncoding;
    t.needsUpdate = true;
    return t;
  }

  /* -------------------------------------------------------------------------
   * 1.1 微水泥（暖白）—— 大尺度斑驳 + 中频云 + 细颗粒 + 偶尔的针孔
   * ---------------------------------------------------------------------- */

  function paintCement(size, seed, tint, opts) {
    opts = opts || {};
    var contrast = opts.contrast === undefined ? 0.055 : opts.contrast;
    var grain = opts.grain === undefined ? 0.05 : opts.grain;
    var specks = opts.specks === undefined ? 0.0011 : opts.specks;

    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var n1 = makeNoise(seed);
    var n2 = makeNoise(seed + 137);
    var rnd = mulberry32(seed + 991);
    var inv = 1 / size;

    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var big = fbm(n1, u, v, 3, 4);          // 3m 级斑驳
        var fine = fbm(n2, u, v, 64, 2);        // 细颗粒
        var val = 1
          + (big - 0.5) * contrast
          + (fine - 0.5) * grain;
        if (rnd() < specks) { val -= 0.055; }   // 针孔 / 砂眼
        var i = (y * size + x) << 2;
        d[i] = clamp01(tint[0] * val) * 255;
        d[i + 1] = clamp01(tint[1] * val) * 255;
        d[i + 2] = clamp01(tint[2] * val) * 255;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /** 由灰度噪声生成 roughness 贴图（微水泥是半哑光）。 */
  function paintRough(size, seed, lo, hi, base) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var n1 = makeNoise(seed);
    var inv = 1 / size;
    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var n = fbm(n1, u, v, 4, 3);
        var r = clamp01(base + (n - 0.5) * (hi - lo));
        var i = (y * size + x) << 2;
        var g8 = r * 255;
        d[i] = g8; d[i + 1] = g8; d[i + 2] = g8; d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /* -------------------------------------------------------------------------
   * 1.2 深色抛光水磨石 —— 骨料斑点 + 大尺度斑驳
   * ---------------------------------------------------------------------- */

  function paintTerrazzo(size, seed, baseHex, aggPalette, count) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var rnd = mulberry32(seed);

    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, size, size);

    // 大尺度斑驳（先铺一层云）
    var n1 = makeNoise(seed + 3);
    var img = ctx.getImageData(0, 0, size, size);
    var d = img.data;
    var inv = 1 / size;
    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var n = fbm(n1, u, v, 3, 4);
        var k = 1 + (n - 0.5) * 0.34;
        var i = (y * size + x) << 2;
        d[i] = clamp01(d[i] / 255 * k) * 255;
        d[i + 1] = clamp01(d[i + 1] / 255 * k) * 255;
        d[i + 2] = clamp01(d[i + 2] / 255 * k) * 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    /* 骨料（石粒）
       —— 之前 0.7~4.1px（换算到地面 5~29mm）读作"黑底白漆点"，像花岗岩/星空。
       现按真实水磨石来：粒径 2~4mm、密度 ×3、颜色全部低饱和。
       贴图的 UV 重复已按"一格 ≈ 0.9m"标定，所以 1px ≈ 1.76mm，
       radius 0.6~1.2px 就是 2.1~4.2mm 的粒径。
       只有靠边的石子才做九宫格补偿，否则 14000 颗会画 12 万次。 */
    for (var a = 0; a < count; a++) {
      var ax = rnd() * size;
      var ay = rnd() * size;
      var rad = 0.60 + Math.pow(rnd(), 2.2) * 0.60;
      var radY = rad * (0.70 + rnd() * 0.5);
      var rot = rnd() * Math.PI;
      var col = aggPalette[(rnd() * aggPalette.length) | 0];
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.26 + rnd() * 0.34;
      var nearEdge = (ax < 4 || ax > size - 4 || ay < 4 || ay > size - 4);
      if (nearEdge) {
        for (var ox = -1; ox <= 1; ox++) {
          for (var oy = -1; oy <= 1; oy++) {
            ctx.beginPath();
            ctx.ellipse(ax + ox * size, ay + oy * size, rad, radY, rot, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else {
        ctx.beginPath();
        ctx.ellipse(ax, ay, rad, radY, rot, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    // 极细麻点：只当"石面细砂"，不能当"星星"—— 亮度和不透明度都压到几乎看不出颗粒
    for (var b = 0; b < count * 0.9; b++) {
      var s = 120 + ((rnd() * 52) | 0);
      ctx.fillStyle = 'rgba(' + s + ',' + s + ',' + (s - 6) + ',0.05)';
      ctx.fillRect(rnd() * size, rnd() * size, 0.9, 0.9);
    }
    return cv;
  }

  /* -------------------------------------------------------------------------
   * 1.3 橡木 —— 顺纹长纤维 + 板缝 + 色差
   * ---------------------------------------------------------------------- */

  function paintOak(size, seed, dark, light, planks) {
    planks = planks || 4;
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var n1 = makeNoise(seed);
    var n2 = makeNoise(seed + 41);
    var n3 = makeNoise(seed + 77);
    var rnd = mulberry32(seed + 5);
    var inv = 1 / size;

    // 每块板：色差 + 纹理相位偏移 + 端头接缝位置（错缝拼接）
    var plankTone = [];
    var plankPhase = [];
    var plankJoint = [];
    for (var p = 0; p < planks; p++) {
      // ±5%（原来 ±10%）：板与板之间色差一大，整块台面就读成"规则条纹的贴膜"
      plankTone.push(0.952 + rnd() * 0.096);
      plankPhase.push(rnd() * 1.0);                 // 每块板的木纹相位不同
      plankJoint.push(0.18 + rnd() * 0.64);         // 每块板一个错开的端头
    }

    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var pi = Math.floor(u * planks);
        if (pi >= planks) { pi = planks - 1; }

        // 顺纹长纤维：沿 V 方向拉出细长条纹（u*18 为整数倍，保证可平铺）
        var warp = (fbm(n1, u, v, 3, 3) - 0.5) * 1.15;
        var streak = 0.5 + 0.5 * Math.sin((u * 18 + warp + plankPhase[pi]) * Math.PI * 2);
        streak = Math.pow(streak, 0.8);
        var fiber = fbm(n2, u, v, 48, 2);       // 细纤维
        var tone = fbm(n3, u, v, 6, 3);         // 大色差
        // 对比度整体降下来了（0.15/0.13/0.10 → 0.10/0.075/0.065）：
        // 原来那组振幅在大面积上读作"塑料木纹贴膜"，真实橡木的明暗差更小、更闷。
        var val = 0.52 + streak * 0.10 + (fiber - 0.5) * 0.075 + (tone - 0.5) * 0.065;

        val *= plankTone[pi];

        // 板缝（暗线）：侧缝。加一点沿 v 的轻微抖动，缝就不是尺子画出来的直线了
        var jit = (fbm(n1, u, v, 14, 2) - 0.5) * 0.006;
        var f = u * planks - pi + jit;
        if (f < 0.0125 || f > 0.9875) { val *= 0.86; }
        else if (f < 0.032 || f > 0.968) { val *= 0.97; }
        // 端头接缝（错缝）—— 1.5mm 级别，之前 2.4cm 读作"黑胶带"
        if (Math.abs(v - plankJoint[pi]) < 0.0018) { val *= 0.88; }
        else if (Math.abs(v - plankJoint[pi]) < 0.0042) { val *= 0.97; }

        val = clamp01(val);
        var i = (y * size + x) << 2;
        d[i] = mix(dark[0], light[0], val) * 255;
        d[i + 1] = mix(dark[1], light[1], val) * 255;
        d[i + 2] = mix(dark[2], light[2], val) * 255;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /* -------------------------------------------------------------------------
   * 1.4 黑金花大理石 —— 近黑底 + 2~3 条主脉（宽窄变化 / 有分支 / 柔边）+ 零星细脉
   *    之前是"底 + 大块白石区 + ridged 分形细脉"，出来的是一层均匀的苔藓斑，
   *    读作"黑白迷彩"而不是大理石。真实石材的顺序是：底色 → 少数主脉 → 细脉。
   * ---------------------------------------------------------------------- */

  function paintMarble(size, seed) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var rnd = mulberry32(seed);

    ctx.fillStyle = '#0d0c0b';
    ctx.fillRect(0, 0, size, size);

    // 低频云：只交代"石头不是纯黑"，幅度刻意压到 ±7 灰阶
    var n1 = makeNoise(seed + 11);
    var img = ctx.getImageData(0, 0, size, size);
    var d = img.data;
    var inv = 1 / size;
    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var n = fbm(n1, u, v, 3, 4);
        var i = (y * size + x) << 2;
        var add = (n - 0.5) * 14;
        d[i] = clamp01((d[i] + add) / 255) * 255;
        d[i + 1] = clamp01((d[i + 1] + add) / 255) * 255;
        d[i + 2] = clamp01((d[i + 2] + add * 0.92) / 255) * 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    /* 一条脉：沿路径逐段描边，宽度 w0→w1 线性收窄；
       每段叠三层（宽低透明度 / 中 / 窄高透明度）做出"柔边"，
       否则就是一根矢量线，一眼假。脉色是灰白 214,208,196，不是纯白。 */
    function strokeVein(x0, y0, ang, len, w0, w1, wobble, depth) {
      var steps = 26;
      var x = x0, y = y0, a = ang;
      var seg = len / steps;
      var alphas = [0.34, 0.15, 0.055];
      for (var s = 0; s < steps; s++) {
        var t = s / steps;
        var w = mix(w0, w1, t);
        var nx = x + Math.cos(a) * seg;
        var ny = y + Math.sin(a) * seg;
        for (var k = 0; k < 3; k++) {
          var lw = w * (1 + k * 1.15);
          var al = alphas[k] * (1 - 0.35 * t);
          ctx.strokeStyle = 'rgba(214,208,196,' + al.toFixed(3) + ')';
          ctx.lineWidth = Math.max(0.55, lw);
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(nx, ny);
          ctx.stroke();
        }
        // 分支：只有主脉才分，且越靠近末端越不容易分
        if (depth < 2 && s > 3 && s < steps - 5 && rnd() < 0.010 * (1 - t * 0.6)) {
          strokeVein(x, y,
            a + (rnd() < 0.5 ? 1 : -1) * (0.45 + rnd() * 0.75),
            len * (0.22 + rnd() * 0.34),
            w * 0.55, w * 0.10, wobble * 1.5, depth + 1);
        }
        a += (rnd() - 0.5) * wobble;
        x = nx; y = ny;
      }
    }

    // 2~3 条主脉：从画面外斜着穿进来
    for (var m = 0; m < 3; m++) {
      strokeVein(
        rnd() * size, -size * 0.10,
        Math.PI * 0.5 + (rnd() - 0.5) * 0.9,
        size * (1.05 + rnd() * 0.30),
        2.6 + rnd() * 3.4, 0.5 + rnd() * 0.6, 0.26, 0);
    }

    // 零星细脉：短、细、淡，只交代"石头里还有别的方向"
    for (var f = 0; f < 26; f++) {
      strokeVein(rnd() * size, rnd() * size,
        rnd() * Math.PI * 2, size * (0.10 + rnd() * 0.26),
        0.75 + rnd() * 0.70, 0.35, 0.30, 2);
    }
    return cv;
  }

  /* -------------------------------------------------------------------------
   * 1.5 编织布（亚麻 / 黄麻）—— 平纹交错 + 粗细不匀
   * ---------------------------------------------------------------------- */

  function paintWeave(size, seed, cells, base, varAmt, slub) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var n1 = makeNoise(seed);
    var inv = 1 / size;

    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var cu = u * cells;
        var cvv = v * cells;
        var iu = Math.floor(cu);
        var iv = Math.floor(cvv);
        var fx = cu - iu;
        var fy = cvv - iv;

        // 平纹：经纬交替压在上面
        var warpOver = ((iu + iv) & 1) === 0;
        var hgt = warpOver ? Math.sin(fy * Math.PI) : Math.sin(fx * Math.PI);
        hgt = Math.pow(hgt, 0.65);

        // 纱线粗细不匀
        var sl = slub ? fbm(n1, u, v, 4, 2) : 0.5;
        var wobble = (sl - 0.5) * slub;
        var val = 0.62 + hgt * 0.38 + wobble;

        // 大尺度色差
        var big = (fbm(n1, u, v, 2, 2) - 0.5) * 0.16;
        val = clamp01(val + big);

        var i = (y * size + x) << 2;
        d[i] = clamp01(base[0] * (1 + (val - 0.8) * varAmt)) * 255;
        d[i + 1] = clamp01(base[1] * (1 + (val - 0.8) * varAmt)) * 255;
        d[i + 2] = clamp01(base[2] * (1 + (val - 0.8) * varAmt)) * 255;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /** 编织布的 bump（灰度）。 */
  function paintWeaveBump(size, seed, cells, slub) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var n1 = makeNoise(seed + 9);
    var inv = 1 / size;
    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var cu = u * cells, cvv = v * cells;
        var iu = Math.floor(cu), iv = Math.floor(cvv);
        var fx = cu - iu, fy = cvv - iv;
        var warpOver = ((iu + iv) & 1) === 0;
        var hgt = warpOver ? Math.sin(fy * Math.PI) : Math.sin(fx * Math.PI);
        hgt = Math.pow(Math.max(hgt, 0), 0.6);
        var wob = (fbm(n1, u, v, 4, 2) - 0.5) * slub;
        var g8 = clamp01(0.35 + hgt * 0.6 + wob) * 255;
        var i = (y * size + x) << 2;
        d[i] = g8; d[i + 1] = g8; d[i + 2] = g8; d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /* -------------------------------------------------------------------------
   * 1.6 皮革（细颗粒 bump）与绗缝
   * ---------------------------------------------------------------------- */

  function paintLeatherBump(size, seed) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var n1 = makeNoise(seed);
    var n2 = makeNoise(seed + 13);
    var rnd = mulberry32(seed + 71);
    var inv = 1 / size;
    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        // 皮纹：中频 + 高频颗粒
        var n = fbm(n1, u, v, 24, 3) * 0.6 + fbm(n2, u, v, 96, 2) * 0.4;
        var pore = rnd() < 0.02 ? -0.09 : 0;
        var g8 = clamp01(0.48 + (n - 0.5) * 0.62 + pore) * 255;
        var i = (y * size + x) << 2;
        d[i] = g8; d[i + 1] = g8; d[i + 2] = g8; d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /** 绗缝：3x2 分块的缝线凹槽 + 皮纹。 */
  function paintQuiltBump(size, seed) {
    var cv = paintLeatherBump(size, seed);
    var ctx = cv.getContext('2d');
    var img = ctx.getImageData(0, 0, size, size);
    var d = img.data;
    var cols = 3, rows = 2;
    var inv = 1 / size;
    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var fu = (u * cols) % 1;
        var fv = (v * rows) % 1;
        var edge = Math.min(fu, 1 - fu, fv, 1 - fv);
        // 缝线：在格边 0.02 内压下去
        var stitch = 1;
        if (edge < 0.016) { stitch = 0.22; }
        else if (edge < 0.040) { stitch = 0.80; }
        // 方块隆起
        var bulge = Math.sin(Math.PI * clamp01(edge / 0.5)) * 0.22;
        var i = (y * size + x) << 2;
        var g8 = clamp01((d[i] / 255) * stitch + bulge) * 255;
        d[i] = g8; d[i + 1] = g8; d[i + 2] = g8;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /* -------------------------------------------------------------------------
   * 1.7 竖向黑色凹槽板（镜头里的“黑色收边框景”）
   * ---------------------------------------------------------------------- */

  function paintRibs(size, seed, ribs, baseHex, hiHex) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var inv = 1 / size;
    var nb = makeNoise(seed);
    var base = [parseInt(baseHex.substr(1, 2), 16), parseInt(baseHex.substr(3, 2), 16), parseInt(baseHex.substr(5, 2), 16)];
    var hi = [parseInt(hiHex.substr(1, 2), 16), parseInt(hiHex.substr(3, 2), 16), parseInt(hiHex.substr(5, 2), 16)];
    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var f = (u * ribs) % 1;
        // 每条筋：侧面暗、脊线亮
        var prof = Math.pow(Math.sin(Math.PI * f), 0.55);
        var shade = 0.18 + prof * 0.82;
        var grain = (fbm(nb, u, v, 32, 2) - 0.5) * 0.08;
        shade = clamp01(shade + grain);
        var i = (y * size + x) << 2;
        d[i] = mix(base[0], hi[0], shade);
        d[i + 1] = mix(base[1], hi[1], shade);
        d[i + 2] = mix(base[2], hi[2], shade);
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /* -------------------------------------------------------------------------
   * 1.8 贴片：接触阴影 / LED 光晕 / 竖向渐变
   * ---------------------------------------------------------------------- */

  /** 圆形柔和接触阴影（黑色 + alpha 渐变）。 */
  function paintRadialShadow(size) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0.00, 'rgba(0,0,0,0.92)');
    g.addColorStop(0.28, 'rgba(0,0,0,0.62)');
    g.addColorStop(0.52, 'rgba(0,0,0,0.30)');
    g.addColorStop(0.76, 'rgba(0,0,0,0.09)');
    g.addColorStop(1.00, 'rgba(0,0,0,0.00)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    return cv;
  }

  /** 暖白 LED 光晕（用于 additive 贴片）。 */
  function paintGlow(size) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    // ★ 加法混合在深色水磨石上会让三个通道一起顶到 255（读作白光），
    //   所以峰值刻意压到 0.5 且偏暖，让"洗地"是暖色而不是白色过曝。
    g.addColorStop(0.00, 'rgba(255,198,138,0.50)');
    g.addColorStop(0.24, 'rgba(255,190,128,0.26)');
    g.addColorStop(0.50, 'rgba(255,182,120,0.10)');
    g.addColorStop(0.78, 'rgba(255,176,112,0.03)');
    g.addColorStop(1.00, 'rgba(255,172,104,0.00)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    return cv;
  }

  /** 单边竖向渐变（贴墙脚 / 墙顶用，压实结构转折）。 */
  function paintEdgeShadow(size, flip) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var g = ctx.createLinearGradient(0, flip ? 0 : size, 0, flip ? size : 0);
    g.addColorStop(0.00, 'rgba(0,0,0,0.78)');
    g.addColorStop(0.22, 'rgba(0,0,0,0.40)');
    g.addColorStop(0.52, 'rgba(0,0,0,0.13)');
    g.addColorStop(1.00, 'rgba(0,0,0,0.00)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    return cv;
  }

  /** 地面进深衰减（远离主光的部分压暗一点）。 */
  function paintDepthFade(size) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var g = ctx.createLinearGradient(0, 0, 0, size);
    g.addColorStop(0.00, 'rgba(0,0,0,0.00)');
    g.addColorStop(0.42, 'rgba(0,0,0,0.10)');
    g.addColorStop(0.72, 'rgba(0,0,0,0.34)');
    g.addColorStop(1.00, 'rgba(0,0,0,0.62)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    return cv;
  }

  /**
   * 天花专用：1:1 拉伸的极低频柔和斑驳。
   * ★ 大面积天花上绝对不能再铺"微水泥"那张贴图。微水泥带 fine 颗粒和针孔，
   *   在 14m 宽的面上 repeat 3.5×4 之后单格接近 4m，掠射角 + 各向异性过滤
   *   会把颗粒压成一片"瓦楞状斜条纹"，1440 全分辨率下极其刺眼
   *   （这是"一眼看出是渲染的"里最典型的一条技术瑕疵）。
   *   这里只留 ±3 个灰阶的云状起伏，肉眼只读得出"表面不是数学平面"。
   */
  function paintCeilWash(size, seed, base) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var n = makeNoise(seed);
    var b = base === undefined ? 236 : base;
    var inv = 1 / (size - 1);
    for (var y = 0; y < size; y++) {
      var v = y * inv;
      for (var x = 0; x < size; x++) {
        var u = x * inv;
        var f = fbm(n, u, v, 2, 3, 0.55);      // 基频 2 → 整幅只有两三个起伏
        var t = (f - 0.5) * 2;                 // -1 .. 1
        var val = b + t * 3.0;                 // ±3 灰阶
        var i = (y * size + x) << 2;
        d[i] = clamp01(val / 255) * 255;
        d[i + 1] = clamp01((val - 1.6) / 255) * 255;
        d[i + 2] = clamp01((val - 5.5) / 255) * 255;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /** 软边发光矩形（天窗 / 发光面用，四周羽化，避免纯白硬边）。 */
  function paintSoftRect(size, feather, rgb) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var f = feather === undefined ? 0.34 : feather;
    var cr = rgb ? rgb[0] : 255;
    var cg = rgb ? rgb[1] : 252;
    var cb = rgb ? rgb[2] : 244;
    for (var y = 0; y < size; y++) {
      var v = y / (size - 1);
      var ay = smoothstep(0, f, v) * smoothstep(0, f, 1 - v);
      for (var x = 0; x < size; x++) {
        var u = x / (size - 1);
        var ax = smoothstep(0, f, u) * smoothstep(0, f, 1 - u);
        var a = clamp01(ay * ax);
        var i = (y * size + x) << 2;
        d[i] = cr;
        d[i + 1] = cg;
        d[i + 2] = cb;
        d[i + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /**
   * LED 洗地光带：沿 v=0 的一侧（灯带所在边）最亮，向 v=1 衰减成一条宽带，
   * 两端横向羽化。比径向光斑更像"光把地面染暖"，而不是"地上有个亮点"。
   */
  function paintLedBand(size, softEnd, rgb) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var se = softEnd === undefined ? 0.16 : softEnd;
    var cr = rgb ? rgb[0] : 255;
    var cg = rgb ? rgb[1] : 198;
    var cb = rgb ? rgb[2] : 136;
    for (var y = 0; y < size; y++) {
      var v = y / (size - 1);
      // 灯带在下面（v 小），往外快速衰减但留一条比 0.6m 略宽的暖带
      var tt = clamp01(1 - v);
      // 峰值不去顶到 1、末端用 smoothstep 收干净：贴片的边界必须"看不见"，
      // 否则加法混合会在深色地面上画出一个硬边亮矩形（读作舞台灯）。
      var ay = (Math.pow(tt, 1.75) * 0.74 + Math.pow(tt, 0.55) * 0.26) * smoothstep(0, 0.30, tt) * 0.70;
      // ★ 收口轮：v=0 那条边原来 alpha = 0.70（硬边）。灯带贴片在好几处
      //   用到，而且不是每一处都被家具挡住（橡木平台右侧那条就直接露在
      //   地上），于是地面上出现一条 5m 长、25 个灰阶的硬直边 ——
      //   "地面被切成两块"的另一半原因。两端一起羽化，方向怎么摆都不会出硬边。
      ay *= smoothstep(0, 0.16, v);
      for (var x = 0; x < size; x++) {
        var u = x / (size - 1);
        var ax = smoothstep(0, se, u) * smoothstep(0, se, 1 - u);
        var a = clamp01(ay * ax);
        var i = (y * size + x) << 2;
        d[i] = cr;
        d[i + 1] = cg;
        d[i + 2] = cb;
        d[i + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /**
   * 抛光地面上的墙面倒影（假反射）：v=0 贴着墙脚最亮，随距离衰减；
   * 横向做成模糊边缘。加法混合叠在地面上，读作"地板表面有一层亮"，
   * 而不是照镜子（r128 核心没有 SSR）。
   */
  function paintWallRefl(size, blur, rgb) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var b = blur === undefined ? 0.16 : blur;
    var cr = rgb ? rgb[0] : 246;
    var cg = rgb ? rgb[1] : 241;
    var cb = rgb ? rgb[2] : 231;
    for (var y = 0; y < size; y++) {
      var v = y / (size - 1);
      var ay = Math.pow(clamp01(1 - v), 1.75);
      for (var x = 0; x < size; x++) {
        var u = x / (size - 1);
        var ax = smoothstep(0.00, b, u) * smoothstep(0.00, b, 1 - u);
        // 竖向微弱条纹：模拟抛光面把墙"拉"成一条条纵向拖影
        var streak = 0.86 + 0.14 * Math.sin(u * Math.PI * 9.0);
        var a = clamp01(ay * ax * streak);
        var i = (y * size + x) << 2;
        d[i] = cr;
        d[i + 1] = cg;
        d[i + 2] = cb;
        d[i + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /**
   * 窗洞凹底：上亮下暗、两侧被洞口边缘遮出暗边。
   * 6cm 进深在正视角下几乎看不出深浅，靠这张渐变把"这是个洞"读出来。
   */
  function paintSlotBack(size) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    for (var y = 0; y < size; y++) {
      var v = y / (size - 1);
      // 顶部（v=0）受光最多，往下快速衰减
      var av = 0.06 + 0.94 * Math.pow(1 - v, 1.6) * smoothstep(0, 0.05, v);
      for (var x = 0; x < size; x++) {
        var u = x / (size - 1);
        var ax = smoothstep(0, 0.22, u) * smoothstep(0, 0.22, 1 - u);
        var a = clamp01(av * (0.30 + 0.70 * ax));
        var i = (y * size + x) << 2;
        d[i] = mix(6, 62, a);
        d[i + 1] = mix(6, 58, a);
        d[i + 2] = mix(5, 50, a);
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /**
   * 结构缝 + 向外的柔和衰减（贴片用）。
   * u = 0 是墙边（缝里），u = 1 是离开墙边 BAND 米处。
   * 前 1.3cm 是实缝（alpha 0.92），之后 1.9 次幂一路衰减到 0。
   * 一条等宽的硬黑边会把整面墙变成"装裱好的画"，所以必须靠渐变过渡。
   * v 方向两端（也就是墙的四个角）额外加深 38%：真实阴影就是角上最重。
   */
  function paintSeamFalloff(size, band) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var CORE = 0.013 / band;
    for (var y = 0; y < size; y++) {
      var v = y / (size - 1);
      var corner = 0.62 + 0.38 * (smoothstep(0, 0.15, v) * smoothstep(0, 0.15, 1 - v));
      for (var x = 0; x < size; x++) {
        var u = x / (size - 1);
        var a;
        if (u <= CORE) {
          a = 0.92;
        } else {
          a = 0.92 * Math.pow(clamp01(1 - (u - CORE) / (1 - CORE)), 1.9);
        }
        var i = (y * size + x) << 2;
        d[i] = 24;
        d[i + 1] = 22;
        d[i + 2] = 17;
        d[i + 3] = Math.round(clamp01(a * corner) * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /**
   * 竖缝专用：**没有实缝核心**的纯柔阴影。
   * ★ 左右两条竖缝如果和底缝一样带 1.2cm 实黑核心，在 1440 下就是 3~5px 的
   *   等宽黑边，和上下两条一起围成一个矩形 —— 整面墙立刻读作"装裱好的画"。
   *   真实照片里竖缝只有一道明暗过渡（墙厚 + 环境遮蔽），
   *   所以这里从 u=0 就开始衰减、幂次 2.6 让前 2cm 掉得很快，之后留长尾。
   */
  function paintSeamSoft(size, band, peak) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(size, size);
    var d = img.data;
    var pk = peak === undefined ? 0.52 : peak;
    for (var y = 0; y < size; y++) {
      var v = y / (size - 1);
      // 四角最深 → 沿边缘往中间逐渐变浅（这是"不是画框"的关键）
      var corner = 0.42 + 0.58 * (smoothstep(0, 0.20, v) * smoothstep(0, 0.20, 1 - v));
      for (var x = 0; x < size; x++) {
        var u = x / (size - 1);
        var a = pk * Math.pow(clamp01(1 - u), 2.6);
        var i = (y * size + x) << 2;
        d[i] = 26;
        d[i + 1] = 24;
        d[i + 2] = 19;
        d[i + 3] = Math.round(clamp01(a * corner) * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  /** 墙面竖向大渐变：顶部干净、中部开始压、底部明显压暗（v=1 在墙脚）。 */
  function paintWallGrad(size) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var g = ctx.createLinearGradient(0, 0, 0, size);
    // 衰减集中在下面三分之一 —— 均匀线性渐变会在墙中间拉出一条横向色带，
    // 一眼就能看出是叠上去的渐变。
    // ★ 收口轮：底部 0.50 太狠了。墙下三分之一被压到 70，和上半截 150 断层，
    //   画面上半亮下半空，95~135 的中间调只剩 11%（照片 17~25%）。
    //   0.34 让墙脚落到 105~120 —— 这一段正好是"有厚度的墙"所在的区间。
    g.addColorStop(0.00, 'rgba(26,18,10,0.00)');
    g.addColorStop(0.46, 'rgba(26,18,10,0.02)');
    g.addColorStop(0.70, 'rgba(26,18,10,0.09)');
    g.addColorStop(0.88, 'rgba(26,18,10,0.21)');
    g.addColorStop(1.00, 'rgba(26,18,10,0.34)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    return cv;
  }

  /** 单边暖光渐变（墙顶洗墙光晕用；与 paintEdgeShadow 同一套翻转换算）。 */
  function paintEdgeLight(size, flip) {
    var cv = createCanvas(size, size);
    var ctx = cv.getContext('2d');
    var g = ctx.createLinearGradient(0, flip ? 0 : size, 0, flip ? size : 0);
    g.addColorStop(0.00, 'rgba(255,238,209,0.95)');
    g.addColorStop(0.28, 'rgba(255,232,196,0.46)');
    g.addColorStop(0.62, 'rgba(255,228,190,0.13)');
    g.addColorStop(1.00, 'rgba(255,226,186,0.00)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    return cv;
  }

  /* -------------------------------------------------------------------------
   * 1.9 等距柱状环境图（IBL）—— 真实感提升最大的一招
   * ---------------------------------------------------------------------- */

  function paintEnvMap(w) {
    var h = w / 2;
    var cv = createCanvas(w, h);
    var ctx = cv.getContext('2d');

    var g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0.00, '#FFF6E4');   // 天顶（天窗）
    g.addColorStop(0.10, '#FDF2DC');
    g.addColorStop(0.24, '#F4EBD8');   // 上部墙
    g.addColorStop(0.44, '#EBE1CB');   // 中部墙
    g.addColorStop(0.60, '#DDD2BA');   // 下部墙
    g.addColorStop(0.74, '#C3B79C');   // 地面反弹
    g.addColorStop(0.88, '#9E927A');
    g.addColorStop(1.00, '#726855');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);

    // 天窗亮带（水平一条）
    var sky = ctx.createLinearGradient(0, h * 0.02, 0, h * 0.16);
    sky.addColorStop(0, 'rgba(255,255,255,0.95)');
    sky.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sky;
    ctx.fillRect(0, h * 0.02, w, h * 0.16);

    // 几个柔和的“灯带”横向亮带
    for (var i = 0; i < 3; i++) {
      var y0 = h * (0.30 + i * 0.11);
      var lg = ctx.createLinearGradient(0, y0 - h * 0.04, 0, y0 + h * 0.05);
      lg.addColorStop(0, 'rgba(255,240,214,0)');
      lg.addColorStop(0.5, 'rgba(255,238,208,0.30)');
      lg.addColorStop(1, 'rgba(255,238,208,0)');
      ctx.fillStyle = lg;
      ctx.fillRect(0, y0 - h * 0.04, w, h * 0.09);
    }

    /* 竖向的暗色结构（柱 / 黑格栅 / 暗墙段）。
       没有这几条，抛光地面的掠射反射就是一片平滑的米色 —— 这正是
       "地面读作一块灰板"的根源：反射是对的，但反射里什么都没有。 */
    var bands = [
      [0.06, 0.030, 0.30], [0.20, 0.018, 0.20], [0.35, 0.042, 0.15],
      [0.54, 0.022, 0.24], [0.71, 0.046, 0.19], [0.89, 0.020, 0.27]
    ];
    for (var bi2 = 0; bi2 < bands.length; bi2++) {
      var bx = bands[bi2][0] * w;
      var bw = bands[bi2][1] * w;
      var bd = bands[bi2][2];
      var bg = ctx.createLinearGradient(bx - bw * 2.4, 0, bx + bw * 2.4, 0);
      bg.addColorStop(0.00, 'rgba(88,84,74,0)');
      bg.addColorStop(0.50, 'rgba(88,84,74,' + bd + ')');
      bg.addColorStop(1.00, 'rgba(88,84,74,0)');
      ctx.fillStyle = bg;
      ctx.fillRect(bx - bw * 2.4, 0, bw * 4.8, h);
    }

    // 左右两个略暗的方向，制造横向明暗变化（避免 env 完全均匀）
    var side = ctx.createLinearGradient(0, 0, w, 0);
    side.addColorStop(0.00, 'rgba(150,140,124,0.22)');
    side.addColorStop(0.18, 'rgba(255,255,255,0.10)');
    side.addColorStop(0.42, 'rgba(255,255,255,0.16)');
    side.addColorStop(0.62, 'rgba(150,140,124,0.16)');
    side.addColorStop(0.82, 'rgba(255,255,255,0.12)');
    side.addColorStop(1.00, 'rgba(150,140,124,0.24)');
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = side;
    ctx.fillRect(0, 0, w, h);

    return cv;
  }

  /* =========================================================================
   * 2. 几何工具
   * ========================================================================= */

  /** 圆角盒（用 BoxGeometry 顶点内缩 + 解析法线，视觉上接近 RoundedBox）。 */
  function roundedBox(w, h, d, r, seg) {
    seg = seg || 3;
    var limit = Math.min(w, h, d) * 0.5 - 0.0006;
    r = Math.max(0.0009, Math.min(r, limit));
    var g = new T3.BoxGeometry(w, h, d, seg, seg, seg);
    var pos = g.attributes.position;
    var n = pos.count;
    var hx = w * 0.5 - r;
    var hy = h * 0.5 - r;
    var hz = d * 0.5 - r;
    var arr = new Float32Array(n * 3);
    var nrm = new Float32Array(n * 3);

    for (var i = 0; i < n; i++) {
      var x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      var cx = Math.max(-hx, Math.min(hx, x));
      var cy = Math.max(-hy, Math.min(hy, y));
      var cz = Math.max(-hz, Math.min(hz, z));
      var dx = x - cx, dy = y - cy, dz = z - cz;
      var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      var nx = 0, ny = 1, nz = 0;
      if (len > 1e-9) { nx = dx / len; ny = dy / len; nz = dz / len; }
      arr[i * 3] = cx + nx * r;
      arr[i * 3 + 1] = cy + ny * r;
      arr[i * 3 + 2] = cz + nz * r;
      nrm[i * 3] = nx;
      nrm[i * 3 + 1] = ny;
      nrm[i * 3 + 2] = nz;
    }
    g.setAttribute('position', new T3.BufferAttribute(arr, 3));
    g.setAttribute('normal', new T3.BufferAttribute(nrm, 3));
    g.computeBoundingSphere();
    return g;
  }

  /** 水平面（朝上）。 */
  function planeXZ(w, d) {
    var g = new T3.PlaneGeometry(w, d, 1, 1);
    g.rotateX(-Math.PI / 2);
    return g;
  }

  /* =========================================================================
   * 2b. 房间常量 + 可挂面（hangSurfaces）
   * =========================================================================
   *
   * 房子本身是固定的（14 × 20m、双高 5.8m），四个外墙、天窗井、右墙真窗洞、
   * 周边跌级吊顶都是常量。这些数字原来写在 build() 里当局部变量，站点侧拿不到，
   * 所以"其他墙面 / 天花能不能挂"以前只能靠硬编码猜 —— 现在提到模块层，
   * build() 和站点侧（window.VillaScene.hangSurfaces()）读的是同一份数据，
   * 两边永远不会错位。
   *
   * ★ 只提出"常量"，不改变 build() 的局部变量语义：build() 里仍然保留
   *   X0/X1/Z0/Z1/H、SK、SLOT 这些名字，只是改成从下面这几个对象取值。
   */

  var HANG_ROOM = { x0: -7, x1: 7, z0: -8, z1: 12, h: 5.8 };

  // 顶部条形天窗（0.35m 宽的细长缝）：天花可挂区域必须绕开它
  var HANG_SK = { x0: -3.9, x1: -0.5, z0: -4.20, z1: -3.85, top: 6.6 };

  // 右墙真窗洞（v1216-1440：随客厅「沙发 ↔ 电视」对调一起按 z=7.85 镜像；原 7.59~7.85 → 7.85~8.11）
  var HANG_SLOT = { z0: 7.85, z1: 8.11, y0: 0.10, y1: 3.40, d: 0.06 };

  // 周边跌级吊顶：面内缩 bandIn，吊顶往下 0.42m —— 离墙 0.84m 以内的天花挂不了
  var HANG_SOFFIT = { bandOut: 0.13, bandIn: 0.78, drop: 0.42 };

  /* ★ v1216-1560（用户：「楼梯和楼梯的墙面现在不能放小画，调成跟所有墙、地面、天花板一样能放」）：
     楼梯间南面不是一块平面 —— 从大厅看过去依次是：侧墙(z=-2.86)、第二跑白色基座的阶梯前脸
     (z=-1.67)、第一跑/中间平台/起步块的前脸(z=-0.40)、橡木平台前脸(z=2.60/基座唇 2.78)。
     把它们合成一张「楼梯墙（南面）」可挂面：u/v 仍是矩形 x -7..0.37 × y 0..5.8，
     只是落点的 z（frontZ）按命中处的 (x,y) 取当时最靠前的那块白色/木质立面，
     画就贴在用户看到的那面上，不会藏到楼梯后面或悬空。
     数值与 build() 里 3.11 楼梯的局部常量一致（build 里同样从下面取）。 */
  var HANG_STAIR = {
    x0: -7.0, x1: 0.37, zWall: -2.86, zWallN: -3.02, h: 5.8,
    s2X0: -5.84, s2X1: 0.37, s2Step: 23, s2Tr: 0.27, s2Tt: 0.12,
    landTopY: 1.81, ri2: (5.8 - 1.81) / 24,
    baseZ: -1.67, frontZ: -0.40,
    platZ: 2.60, platLipZ: 2.78, platX0: -6.90, platX1: -3.95,
    blkX0: -3.88, blkX1: -2.96, blkTop: 0.62,
    landX0: -6.90, landX1: -5.84, landTop: 1.81, lipX1: -3.77
  };
  function hangStairTop(x) {
    var S = HANG_STAIR;
    var k = Math.floor((x - S.s2X0) / S.s2Tr);
    if (k < 0) k = 0;
    if (k > S.s2Step - 1) k = S.s2Step - 1;
    return S.landTopY + S.ri2 * (k + 1) - S.s2Tt + 0.002;
  }
  function hangStairFrontZ(uM, vM) {
    var S = HANG_STAIR, x = S.x0 + uM, y = vM;
    // 橡木平台下的白色基座唇（突出 18cm、高 20cm）
    if (y <= 0.20 && x >= S.x0 && x <= S.lipX1) return S.platLipZ;
    // 橡木平台前脸（中心偏低时改贴到更靠前的白色基座唇平面，避免下沿被 18cm 的唇挡住）
    if (x >= S.platX0 && x <= S.platX1 && y <= 0.45) return y <= 0.40 ? S.platLipZ : S.platZ;
    // 中间平台前脸（白色实体箱）
    if (x >= S.landX0 && x <= S.landX1 && y <= S.landTop) return S.frontZ;
    // 起步白色体块
    if (x >= S.blkX0 && x <= S.blkX1 && y <= S.blkTop) return S.frontZ;
    // 第一跑正面（踏板 + 暗缝）
    if (x >= S.s2X0 && x < S.platX1 && y >= 0.45 && y <= S.landTop) return S.frontZ;
    // 第二跑白色基座的阶梯前脸
    if (x >= S.s2X0 && x <= S.s2X1 && y <= hangStairTop(x)) return S.baseZ;
    // 其余 = 侧墙南面
    return S.zWall;
  }

  /**
   * 可挂面清单（纯数据，不含任何 three 对象）。
   *
   * 每一项的语义：
   *   origin  —— 该面的"左下角"世界坐标（m）。墙面是站在房间里看过去的左下角，
   *              天花是"从下往上看"的左下角。
   *   uAxis   —— 面内水平方向（单位向量，米）。从 origin 起算 u 增大 = 视觉上向右。
   *   vAxis   —— 面内竖直方向（单位向量）。墙面 = +Y（向上）；天花 = +Z。
   *   normal  —— 面的正法线，永远指向"看画的那一侧"（墙面朝房间内，天花朝下）。
   *   width/height —— 该面可用的净尺寸（m）。
   *   offset  —— 作品体块中心离开该面的距离（m），用来避免和面本身共面闪烁。
   *
   * 数学约定（站点侧换算必须一致）：
   *   uAxis × vAxis = normal （右手系，local X=u, Y=v, Z=normal）
   *   世界坐标 = origin + uAxis * u + vAxis * v + normal * offset
   */
  function hangSurfaceList() {
    var R = HANG_ROOM, SK = HANG_SK, SL = HANG_SLOT, SO = HANG_SOFFIT;
    var list = [];

    /* 左外墙 x = X0（法线 +X，朝房间里）。
       u 沿 -Z：站在这面墙前（面朝 -X），视线左→右就是 +Z → -Z。
       origin 取 z = Z1 那一端（视觉左下角）。高 0 到 H。 */
    list.push({
      id: 'wall-x0', kind: 'wall', label: '左外墙',
      origin: [R.x0, 0, R.z1],
      uAxis: [0, 0, -1], vAxis: [0, 1, 0], normal: [1, 0, 0],
      width: R.z1 - R.z0, height: R.h, offset: 0.014
    });

    /* 右外墙 x = X1（法线 -X）。
       u 沿 +Z，origin 在 z = Z0。
       ★ 净宽只到真窗洞前沿（7.85m）再退 5cm：窗洞那片是玻璃+侧壁，
         挂上去会穿模，所以直接不给可挂面（窗后 z>8.11 那一段也就没有了）。 */
    list.push({
      id: 'wall-x1', kind: 'wall', label: '右外墙',
      origin: [R.x1, 0, R.z0],
      uAxis: [0, 0, 1], vAxis: [0, 1, 0], normal: [-1, 0, 0],
      width: Math.max(0.8, SL.z0 - 0.05 - R.z0), height: R.h, offset: 0.014
    });

    /* 后外墙 z = Z0（法线 +Z），u 沿 +X */
    list.push({
      id: 'wall-z0', kind: 'wall', label: '后外墙',
      origin: [R.x0, 0, R.z0],
      uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1],
      width: R.x1 - R.x0, height: R.h, offset: 0.014
    });

    /* 前外墙 z = Z1（法线 -Z，朝机位那一侧），u 沿 -X */
    list.push({
      id: 'wall-z1', kind: 'wall', label: '前外墙',
      origin: [R.x1, 0, R.z1],
      uAxis: [-1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, -1],
      width: R.x1 - R.x0, height: R.h, offset: 0.014
    });

    /* 天花 y = H（法线 -Y，朝下），作品平挂在天花下方。
       ★ u = +X（宽），v = +Z（"高"）：local X × local Y = (1,0,0)×(0,0,1) = (0,-1,0)
         —— 正好等于 normal，右手系成立，从下往上看贴图方向也是正的。
       ★ 四面各退 0.84m：外面一圈是 0.42m 深的跌级吊顶 + 灯带，不退就会被吊顶切掉；
         后侧从 SK.z1 再退 0.84m，绕开天窗井。 */
    var inset = SO.bandIn + 0.06;                    // 0.84
    var cx0 = R.x0 + inset, cx1 = R.x1 - inset;
    var cz0 = SK.z1 + inset, cz1 = R.z1 - inset;
    list.push({
      id: 'ceiling', kind: 'ceiling', label: '天花（平挂）',
      origin: [cx0, R.h, cz0],
      uAxis: [1, 0, 0], vAxis: [0, 0, 1], normal: [0, -1, 0],
      width: cx1 - cx0, height: cz1 - cz0, offset: 0.025
    });

    /* 楼梯墙（南面）：侧墙 + 第二跑基座前脸 + 第一跑/平台/起步块 + 橡木平台前脸 —— 自适应深度 */
    list.push({
      id: 'stair-s', kind: 'wall', label: '楼梯墙（南面）',
      origin: [HANG_STAIR.x0, 0, HANG_STAIR.zWall],
      uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1],
      width: HANG_STAIR.x1 - HANG_STAIR.x0, height: HANG_STAIR.h, offset: 0.014,
      frontZ: hangStairFrontZ
    });
    /* 楼梯侧墙背面（朝后厅，x=0.37 在左 → u 沿 -X） */
    list.push({
      id: 'stair-n', kind: 'wall', label: '楼梯侧墙（背面）',
      origin: [HANG_STAIR.x1, 0, HANG_STAIR.zWallN],
      uAxis: [-1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, -1],
      width: HANG_STAIR.x1 - HANG_STAIR.x0, height: HANG_STAIR.h, offset: 0.014
    });

    return list;
  }

  /* =========================================================================
   * 3. build()
   * ========================================================================= */

  function build(scene, THREE, opts) {
    T3 = THREE;
    opts = opts || {};

    var renderer = opts.renderer || null;
    var quality = opts.quality === 'low' ? 'low' : 'high';
    var ART_W = (opts.artWidth === undefined ? 6.4 : opts.artWidth);
    var ART_H = (opts.artHeight === undefined ? 3.2 : opts.artHeight);
    var T_WALL = 0.35;                       // 主展墙厚度
    var isNight = !!opts.night;

    /* ---------------- 陈设开关 ----------------
     * 用户要的是"一个干净的建筑空间，自己往上挂作品"。
     * 所以示例陈设全部可关，默认值 = 只留建筑 + 客厅三件 + 地毯。
     * 关掉一件时，它的 contactShadow / 投影贴片必须跟着一起关，
     * 否则墙上或地上会留一块"幽灵影子"——比留着家具更假。
     * 注意：anchors 与 wallHits 与陈设无关，永远在。 */
    var DECOR_OFF = {
      painting: false, sculpture: false, wallOval: false,
      woodTable: false, stools: false, sideboard: false, bench: false,
      // 画廊厅的黄麻地毯：家具一撤，一张空地毯铺在空房间中间很怪，默认关。
      // 客厅的亚麻地毯（decor.rug）默认仍然开着。
      rugGallery: false
    };
    var DECOR_ON = { sofa: true, chair: true, coffeeTable: true, rug: true };
    var decor = {};
    var userDecor = opts.decor || null;
    (function normalizeDecor() {
      var k;
      for (k in DECOR_OFF) { if (DECOR_OFF.hasOwnProperty(k)) { decor[k] = DECOR_OFF[k]; } }
      for (k in DECOR_ON) { if (DECOR_ON.hasOwnProperty(k)) { decor[k] = DECOR_ON[k]; } }
      if (userDecor) {
        for (k in userDecor) {
          if (userDecor.hasOwnProperty(k) && decor.hasOwnProperty(k)) {
            decor[k] = !!userDecor[k];
          }
        }
      }
    })();

    // 贴图分辨率
    var SZ = quality === 'low' ? 256 : 512;
    var SZ_HERO = quality === 'low' ? 256 : 512;
    var SEG = quality === 'low' ? 2 : 3;

    if (renderer && renderer.capabilities && renderer.capabilities.getMaxAnisotropy) {
      ANISO = Math.min(8, renderer.capabilities.getMaxAnisotropy() || 1);
    }

    /* ---------------- 3.1 渲染器全局设置（三件套之一） ---------------- */
    if (renderer) {
      renderer.toneMapping = T3.ACESFilmicToneMapping;
      // ★ P0-1 曝光：ACES 下 1.0 会把白墙顶到 240+，整幅无暗部 → 观感必是白模。
      //   0.78 时主展墙落在 205~228，暗部才留得住 95~135 的中间调。
      renderer.toneMappingExposure = isNight ? 0.72 : EXPOSURE_DAY;
      if ('outputEncoding' in renderer) {
        renderer.outputEncoding = T3.sRGBEncoding;
      } else if ('outputColorSpace' in renderer) {
        renderer.outputColorSpace = T3.SRGBColorSpace;
      }
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = T3.PCFSoftShadowMap;
    }

    /* ---------------- 3.2 空间尺寸 ----------------
       ★ 数值来自 2b 节的 HANG_ROOM：可挂面算的是同一组房间边界，
         这里改成只读引用，避免两处硬编码各改一半。 */
    var X0 = HANG_ROOM.x0, X1 = HANG_ROOM.x1;   // 左右
    var Z0 = HANG_ROOM.z0, Z1 = HANG_ROOM.z1;   // 后 / 前（前侧留出机位）
    var H = HANG_ROOM.h;                        // 层高（双高）

    var HW = ART_W * 0.5;                // 3.2
    var RET_W = (opts.rightDepth === undefined ? 2.6 : opts.rightDepth);  // 主展墙右侧回墙的进深

    /* ---------------- 3.2b 门洞 / U 型左返墙（可选空间能力） ----------------
     * 老站的 addMainWallMesh() 会把主展墙按门洞拆成 2~3 段，U 型再补一道
     * 左返墙。上一轮替换环境层时这套分段逻辑被一起删掉了，后果是：
     *   1) hasDoorway 开关只剩 resolveNoOverlap 还在按门洞占位 —— 画面完全一样，
     *      配合作品被"推走"（请求 x=60 落到 x=10），用户无法解释；
     *   2) U 型没有左墙，wallHits 恒为 2 项 → 站点的 'u-left' 分支永远不可达，
     *      拖到左墙静默失效；同时默认作品被判成 wall-left 悬在空气里。
     * 门洞和 U 型是**空间能力**，属于这里；站点只负责把 cm 换算成米传进来。
     * 不传 = 完全没有这两样东西，默认 corner 场景的几何逐字节不变。 */
    var DOOR = null;
    if (opts.doorway) {
      var dW = +opts.doorway.width;
      var dH = +opts.doorway.height;
      var dX = +opts.doorway.offsetX;
      if (!(dW > 0)) { dW = 0.95; }
      if (!(dH > 0)) { dH = 2.10; }
      if (!(dX >= 0)) { dX = 0.35; }
      dW = Math.max(0.40, Math.min(ART_W - 0.40, dW));
      dH = Math.max(1.20, Math.min(ART_H - 0.10, dH));
      dX = Math.max(0, Math.min(ART_W - dW, dX));
      DOOR = { w: dW, h: dH, x: dX };    // x = 门洞左边缘距主墙左端（米）
    }
    var LRET = null;
    if (opts.leftReturn) {
      var lD = +opts.leftReturn.depth;
      if (!(lD > 0)) { lD = 2.40; }
      LRET = { depth: Math.max(0.60, Math.min(8.0, lD)) };
    }
    var SK = {                           // 顶部条形天窗（0.35m 宽的细长缝，不是发光天板）
      x0: HANG_SK.x0, x1: HANG_SK.x1,
      z0: HANG_SK.z0, z1: HANG_SK.z1,
      top: HANG_SK.top
    };

    var group = new T3.Group();
    group.name = 'villa';
    scene.add(group);

    /* ---------------- 3.2c L 型展墙整体平移（v1216-1430） ----------------
     * 用户要求把「中间那道 L 型展墙」（主展墙 + 右回墙 + 左返墙/门洞，以及它的
     * 墙脚阴影 / 地面倒影 / 墙面缝线 / 贴墙洗墙灯 / 拾取面）整体往 +Z（客厅一侧）
     * 平移。默认 0 = 旧布局逐字节不变。
     * 实现：所有属于 L 墙的东西都挂到 wallGroup（只做 Z 平移），墙体的局部坐标
     * 仍按 z=0 那套老坐标写 —— 不用改几十处硬编码，也不会漏掉某个贴片。
     * ⚠ 不属于 L 墙的（地板、外墙、天花、楼梯、沙发、四外墙拾取面）仍挂 group。 */
    var WALL_DZ = (opts.wallDz === undefined ? 0 : +opts.wallDz) || 0;
    /* v1216-1520：L 型展墙主墙（长边）缩短后，整道 L 墙沿 +X 平移量
       （保持右回墙/右端不动，左端收进来；默认 0 = 旧布局不变）。 */
    var WALL_DX = (opts.wallDx === undefined ? 0 : +opts.wallDx) || 0;
    var wallGroup = new T3.Group();
    wallGroup.name = 'lWall';
    wallGroup.position.set(WALL_DX, 0, WALL_DZ);
    group.add(wallGroup);
    function wadd(o) { wallGroup.add(o); return o; }

    var disposables = { geo: [], mat: [], tex: [] };
    function reg(geo, mat) {
      if (geo) { disposables.geo.push(geo); }
      if (mat) { disposables.mat.push(mat); }
      return geo;
    }

    /* ---------------- 3.3 生成全部贴图 ---------------- */
    /* 墙面色：奶白（#FBF6EC 附近）。
       ★ 原来是 0.925/0.900/0.845（偏暖灰的米色），在 ACES + 曝光下上墙后
         读成"灰米/浅驼"，不是奶白。现在三通道整体抬到接近白、并把饱和度收窄
         （B 通道抬得最多）；同时斑驳对比从 0.085 收到 0.055、颗粒 0.062→0.042，
         因为奶白乳胶漆比微水泥干净，颗粒留在上面会把白"压脏"。 */
    var cvWall = paintCement(SZ_HERO, 1337, [0.998, 0.993, 0.982], { contrast: 0.038, grain: 0.030 });
    /* ★ 2026-12-13 用户：地面过深、光斑不合理，改成跟墙一样的奶白。
   与墙面 cvWall [0.998,0.993,0.982] 只低 0.6% —— 视觉上同一色调，
   但保留一丝差别，否则地面和墙会糊成一片、看不出空间进深。 */
    var cvFloorLight = paintCement(SZ, 2201, [0.992, 0.986, 0.974], { contrast: 0.040, grain: 0.034 });
    // 低饱和暖灰 9 色骨料（原来 7 色里最亮的两色接近纯白，读作"漆点"）
    var cvTerrazzo = paintTerrazzo(SZ, 4409, '#2b2926',
      ['#5e5a52', '#7a7468', '#48443d', '#8e877a', '#6a655c',
       '#3e3b35', '#9c9486', '#565149', '#7f7768'], 14000);
    // 橡木：目标中间调 #A5804A。之前 OAK_D/OAK_L 是 [0.560,0.410,0.232]/[0.900,0.706,0.452]，
    // 在暖光下饱和度冲到全画面最高（近乎无彩的灰米色空间里就那一块橙），
    // 一眼跳出来。这里把两端的饱和度降 28%、明度再压 3~4%，
    // 中间调落到 #A5804A 一档 —— 还是暖胡桃橡木，但不再抢画面。
    var OAK_D = [0.494, 0.391, 0.268];
    var OAK_L = [0.815, 0.679, 0.502];
    var cvOak = paintOak(SZ, 5501, OAK_D, OAK_L, 6);
    // 平台顶面是"一整块实木" → 用一张 1024 的单贴图、repeat 1:1，彻底不重复。
    // 25 块板 / 2.95m = 11.8cm 板宽（目标 12cm）。
    var cvOakTop = paintOak(1024, 5501, OAK_D, OAK_L, 25);
    var cvWalnut = paintOak(SZ, 6607, [0.20, 0.125, 0.068], [0.50, 0.335, 0.185], 4);
    var cvMarble = paintMarble(SZ, 7703);
    var cvLinen = paintWeave(SZ, 8807, 84, [0.815, 0.790, 0.742], 0.58, 0.16);
    var cvLinenBump = paintWeaveBump(SZ, 8807, 84, 0.16);
    var cvJute = paintWeave(SZ, 9901, 46, [0.645, 0.590, 0.500], 0.64, 0.34);
    var cvJuteBump = paintWeaveBump(SZ, 9901, 46, 0.34);
    var cvLeather = paintQuiltBump(SZ, 1234);
    var cvLeatherPlain = paintLeatherBump(SZ, 4321);
    var cvRibs = paintRibs(256, 2468, 26, '#121010', '#3b3733');
    var cvShadow = paintRadialShadow(256);
    var cvGlow = paintGlow(256);
    var cvEdge = paintEdgeShadow(256, false);
    var cvEdgeTop = paintEdgeShadow(256, true);
    var cvDepthFade = paintDepthFade(256);
    var cvSkySoft = paintSoftRect(256, 0.46, [255, 246, 230]);
    var cvLedBand = paintLedBand(256, 0.26, [255, 214, 158]);
    var cvWallRefl = paintWallRefl(256, 0.17, [252, 249, 242]);
    var cvEdgeLight = paintEdgeLight(256, false);
    var cvWallGrad = paintWallGrad(256);
    var cvSlotBack = paintSlotBack(128);
    var cvSeamBand = paintSeamFalloff(256, 0.12);
    var cvSeamSoft = paintSeamSoft(256, 0.12, 0.52);
    var cvCeil = paintCeilWash(512, 3141, 236);
    var cvEdgeLightTop = paintEdgeLight(256, true);
    var cvRoughCement = paintRough(256, 5555, 0.30, 0.90, 0.62);
    var cvRoughPolish = paintRough(256, 6666, 0.06, 0.40, 0.16);

    /* ---------------- 3.4 材质 ---------------- */

    function cementMat(canvas, rx, ry, roughCanvas, roughVal, colorMul) {
      var m = new T3.MeshStandardMaterial({
        map: tex(canvas, rx, ry, true),
        color: colorMul === undefined ? 0xffffff : colorMul,
        roughness: roughVal === undefined ? 0.86 : roughVal,
        metalness: 0.0,
        envMapIntensity: 0.20
      });
      if (roughCanvas) { m.roughnessMap = tex(roughCanvas, rx, ry, false); }
      return m;
    }

    // 主展墙
    var matWallMain = cementMat(cvWall, ART_W / 4, ART_H / 4, cvRoughCement, 0.92);
    matWallMain.envMapIntensity = 0.17;
    matWallMain.bumpMap = tex(cvWall, ART_W / 4, ART_H / 4, false);
    matWallMain.bumpScale = 0.0055;

    // 主展墙的侧面 / 端头 / 顶面 —— 背光面，比正面暗 25%~30%。
    // 不这么做，35cm 厚的墙在画面上永远读成一张面板。
    // ★ 收口轮：b4b0a9(×0.71) 在暖光下还是偏亮，端头读成"一条比墙亮的窄条"，
    //   反而更像"板的厚度"。压到 0x9c9892（×0.61）才真的读作背光面。
    /* v1217-1420：用户要求「两面墙材质颜色统一成整体一样的奶白色」。
       原来这里是 0xa9a59e（压暗成灰水泥色）用来表现背光端头，现改回与主墙同一张
       cvWall 奶白微水泥、同一档 env / 增益 / 自发光，只靠真实光照区分明暗。 */
    var matWallReturn = cementMat(cvWall, 2.0, 1.2, cvRoughCement, 0.92);
    matWallReturn.envMapIntensity = 0.17;
    matWallReturn.bumpMap = tex(cvWall, 2.0, 1.2, false);
    matWallReturn.bumpScale = 0.0055;

    // 大面墙（背墙 / 前墙）
    var matWallBig = cementMat(cvWall, 3.5, 1.45, cvRoughCement, 0.92);
    matWallBig.envMapIntensity = 0.15;

    // 侧墙（20m 长）
    var matWallSide = cementMat(cvWall, 5.0, 1.45, cvRoughCement, 0.92);
    matWallSide.envMapIntensity = 0.14;

    /* 奶白涂料的自发光底子（★ 2026-12-13 用户「墙不够白」）：
       只靠 albedo 已到顶（0.998），而 ACESFilmic 会把白压到 ~0.8，
       再加光只会把地面和吊顶一起洗亮。改用极低强度 emissive 抬暗部：
       墙面整体读作乳白，同时保留明暗过渡（不会变成死白面板）。

       ★ 二调（2026-12-13 用户「近看不够奶白，只给墙加一档自发光补暗部」）
         先做了实测：emissiveIntensity 0.055 → 0.135，贴墙近看墙面只从
         222 走到 223 —— ACESFilmic 的肩部把这点加法全吃掉了，单靠 emissive
         抬不动（详见下面 WALL_GAIN 的注释）。所以改成「两件只作用在墙面的事」：
         1) 漫反射增益 WALL_GAIN：物理上 albedo 封顶 0.998，>1 只能这么表达；
            它乘的是入射光，所以明暗梯度原样保留（不会糊成一块白板）。
         2) 环境光 IBL 加成 envMapIntensity ×5：漫反射环境光只落在这些材质上，
            地面 / 天花 / 家具像素零变化。
         实测（1440×900，walk 贴墙 z=0.46m）：墙面 222,220,215 → 232,230,226；
         8m 远看墙心 228→237、侧墙 201→214；全屏 >252 的像素占比 0%（无过曝）；
         远看全画面标准差 30.3→35（层次反而更足）。
         注意：envMats 在 build 末尾会记录 __env，夜间自动 ×0.10 —— 别在
         setNight 里再乘一次，否则夜里会二次变暗。 */
    var WALL_GAIN = 1.55;
    [matWallMain, matWallBig, matWallSide, matWallReturn].forEach(function (m) {
      m.color.multiplyScalar(WALL_GAIN);
      m.emissive = new T3.Color(0xfff6ec);
      /* ★ v1216-1595：0.075 → 0.32。用户要「所有墙面都被洗墙灯均匀打亮、尽量没有墙上的阴影」
         （含楼梯侧墙，作品要挂到每一面墙）。自发光只作用在 4 个墙面材质（地面/天花/家具不受影响），
         把受光方向的明暗差抹平：后墙、左右外墙、楼梯南北两面、前墙、主墙正背面实测都到 232~243。 */
      m.emissiveIntensity = 0.32;
      m.envMapIntensity *= 5.0;
    });

    /* 天花
       ★ 原来复用 cvWall（微水泥）+ repeat 3.5×4，单格接近 4m。
         掠射角下细颗粒被压成斜向瓦楞条纹，1440 全分辨率一看就假。
         现在换成专用低频道贴图 + 1:1 拉伸（一次都不 repeat），
         顺带去掉 roughnessMap（天花不需要）。
       跌级吊顶（soffit）必须用同一族材质：之前它用 matWhiteFlat 纯白，
       在墙边围出一圈边界生硬的亮带 —— 那是"贯穿画面的横向亮带"的真凶。 */
    var matCeil = new T3.MeshStandardMaterial({
      map: tex(cvCeil, 1.0, 1.0, true),
      color: new T3.Color(0xffffff),
      emissive: new T3.Color(0xffeed3),
      emissiveIntensity: 0.030,
      roughness: 0.95,
      metalness: 0.0,
      envMapIntensity: 0.14
    });
    /* 跌级吊顶（底面）：和天花**完全同材质同色**。
       ★ 之前它比天花暗 4%（0xf2eee6 vs 0xffffff），本意是"两段之间靠色调读转折"，
         结果在 1440 下沿四面墙围出一圈边界生硬的亮/暗带 —— 就是
         "天花上一片斜向亮面 + 一条贯穿画面的横向亮带"。
         跌级和天花之间的转折交给 42cm 的实体高差本身（几何就在那儿），
         不靠人为的色差。 */
    var matCeilSoffit = matCeil;

    /* 地面：奶白哑光微水泥（★ 2026-12-13 整块替换原深色抛光水磨石）
       为什么这样改：
       1) 用户要求地面跟墙同色、更浅 → albedo 提到 [0.992,0.986,0.974]；
       2) 原来 roughness 0.29 + envMapIntensity 0.44 是"抛光"设定，
          掠射角下环境图在面上拉出一条斜向硬亮带 —— 用户看到的"不合理光斑"；
          奶白哑光地面不需要镜面，roughness 0.68 + env 0.09 直接消除；
       3) 不再挂 roughnessMap：roughnessMap 是"乘"上去的，会在浅色面上
          放出明暗相间的斑块。 */
    var matFloorLight = new T3.MeshStandardMaterial({
      map: tex(cvFloorLight, 14 / 3.2, 20 / 3.2, true),
      roughness: 0.68,
      metalness: 0.0,
      envMapIntensity: 0.09,
      color: 0xffffff,
      /* 地面受光面比墙面少（洗墙光朝墙打），只靠 albedo 会永远比墙暗一档。
         和墙面用同一招：极低强度自发光抬暗部，两面色调才真的"同色"。 */
      emissive: new T3.Color(0xfff6ec),
      emissiveIntensity: 0.075
    });

    // （原来的「楼梯厅纯白地面」已并入整块深色水磨石，见 3.6）

    // 深色抛光水磨石
    function terrazzoMat(rx, ry) {
      return new T3.MeshStandardMaterial({
        map: tex(cvTerrazzo, rx, ry, true),
        // ★ 这里不能挂 roughnessMap：roughnessMap 是"乘"上去的，
        //   0.32 × 0.16 ≈ 0.05 会变成镜子，把明亮的环境图整片反回来，
        //   深色水磨石会被照到 195，暗部占比直接归零。
        // 0.38 时那几盏贴着地面的 ledLight 会在抛光面上拉出三四条
        // 硬边白色高光条，读作「地上有白色灯管」；0.46 收成柔光，
        // 但整块地面变成哑光深灰地毯（P0-2：完全没有反光）。
        // 0.26 + env 0.62 才是"抛光水磨石"：能看见墙和光在面上的那一层亮，
        // 又不会像 1.2 那样整片被菲涅尔照到 177。
        roughness: 0.29,
        metalness: 0.0,
        envMapIntensity: 0.44,
        // 反光要保留（那是"抛光"的全部），但深色水磨石的**底色**必须更深：
        // 直接调高 env 会把整块地面抬到 90~120，暗部占比从 14% 掉到 2%。
        // 把 albedo 压到 0.70，镜面反射仍在，地面整体还是一片深色。
        color: 0xb2aea6
      });
    }
    // 重复次数 = 地面尺寸 / 0.9m（骨料粒径就是按这个标定算出来的）
    // 一整块地面：14m × 20m，按"一格 0.9m"标定骨料粒径
    // ★ 地面改用奶白微水泥（原深色抛光水磨石 terrazzoMat 已不再使用，保留定义备用）
    var matFloorFront = matFloorLight;

    // 橡木
    var matOak = new T3.MeshStandardMaterial({
      map: tex(cvOak, 1.0, 1.0, true),
      roughness: 0.68,
      metalness: 0.0,
      envMapIntensity: 0.12
    });

    var matOakTop = new T3.MeshStandardMaterial({
      map: tex(cvOakTop, 1.0, 1.0, true),
      roughness: 0.70,
      metalness: 0.0,
      envMapIntensity: 0.20
    });

    // 胡桃木（画廊长桌）
    var matWalnut = new T3.MeshStandardMaterial({
      map: tex(cvWalnut, 1.0, 1.0, true),
      roughness: 0.64,
      metalness: 0.0,
      envMapIntensity: 0.12
    });

    // 黑金花大理石
    var matMarble = new T3.MeshStandardMaterial({
      // repeat 1:1 —— 主脉是"一条横贯整块石头"的，平铺 2.6×4.0 会变成斑马纹
      map: tex(cvMarble, 1.0, 1.0, true),
      // 0.15 的粗糙度在这里等于镜子，主光会直接烧出一团白；
      // 0.34 + 低 envMapIntensity 才既读得出"抛光"又不糊掉纹理
      roughness: 0.46,
      metalness: 0.0,
      envMapIntensity: 0.06
    });

    // 亚麻地毯
    var matLinen = new T3.MeshStandardMaterial({
      map: tex(cvLinen, 2.2, 3.2, true),
      bumpMap: tex(cvLinenBump, 2.2, 3.2, false),
      bumpScale: 0.010,
      roughness: 0.96,
      metalness: 0.0,
      envMapIntensity: 0.16
    });

    // 黄麻地毯
    var matJute = new T3.MeshStandardMaterial({
      map: tex(cvJute, 3.4, 2.6, true),
      bumpMap: tex(cvJuteBump, 3.4, 2.6, false),
      bumpScale: 0.016,
      roughness: 0.98,
      envMapIntensity: 0.14
    });

    // 黑色皮革（绗缝）
    var matLeatherQuilt = new T3.MeshStandardMaterial({
      color: 0x121110,
      bumpMap: tex(cvLeather, 0.85, 0.75, false),
      bumpScale: 0.0032,
      // 粗糙度太低会读成亮面塑料；黑色皮革在照片里几乎是哑的
      roughness: 0.66,
      metalness: 0.0,
      envMapIntensity: 0.08
    });

    // 黑色皮革（无绗缝）
    var matLeatherPlain = new T3.MeshStandardMaterial({
      color: 0x0f0e0e,
      bumpMap: tex(cvLeatherPlain, 2.0, 2.0, false),
      bumpScale: 0.006,
      roughness: 0.62,
      metalness: 0.0,
      envMapIntensity: 0.08
    });

    // 皮革缝（极窄的深色沟槽）
    var matLeatherShade = new T3.MeshStandardMaterial({
      color: 0x8f8b83, roughness: 0.92, metalness: 0.0, envMapIntensity: 0.10
    });

    // 白色皮革
    var matLeatherWhite = new T3.MeshStandardMaterial({
      color: 0xe8e4dc,
      bumpMap: tex(cvLeatherPlain, 2.0, 2.0, false),
      bumpScale: 0.008,
      roughness: 0.48,
      metalness: 0.0,
      envMapIntensity: 0.34
    });

    // 白色微水泥（楼梯 / 台座）
    var matPlaster = new T3.MeshStandardMaterial({
      color: 0xefe7d5,
      roughness: 0.80,
      metalness: 0.0,
      envMapIntensity: 0.18
    });

    // 楼梯踏板：比墙略灰一档（照片里踏板和墙是同色系的两种白）
    var matTread = new T3.MeshStandardMaterial({
      color: 0xe9e2d2,
      roughness: 0.86,
      metalness: 0.0,
      envMapIntensity: 0.10
    });

    /* 踢面凹槽（踏板之间 4.5cm 的暗缝）。必须是一块真的深色实体塞在缝里：
       之前只把踏板做薄、留出空隙，可背景是同一面白墙 + 前场大光，
       空隙里看到的是白墙 → 楼梯整片"消失"。 */
    var matRecess = new T3.MeshStandardMaterial({
      color: 0x1c1915,
      roughness: 0.96,
      metalness: 0.0,
      envMapIntensity: 0.0
    });

    // 白墙（平整）
    var matWhiteFlat = new T3.MeshStandardMaterial({
      color: 0xf1e9d8,
      roughness: 0.90,
      metalness: 0.0,
      envMapIntensity: 0.16
    });

    // 天窗井内壁（被日光洗亮，带一点自发光，避免井壁发黑）
    var matWell = new T3.MeshStandardMaterial({
      color: 0xf9f2e2,
      emissive: new T3.Color(0xfff4e2),
      emissiveIntensity: 0.55,
      roughness: 0.9,
      metalness: 0.0,
      envMapIntensity: 0.30
    });

    // 黑钢
    var matSteelBlack = new T3.MeshStandardMaterial({
      color: 0x14120f,
      roughness: 0.38,
      metalness: 0.62,
      envMapIntensity: 0.60
    });

    // 拉丝铬（白色休闲椅腿）
    var matChrome = new T3.MeshStandardMaterial({
      color: 0xbfc2c4,
      roughness: 0.14,
      metalness: 0.95,
      envMapIntensity: 1.2
    });

    // 竖向凹槽黑饰面
    var matRibs = new T3.MeshStandardMaterial({
      map: tex(cvRibs, 1.0, 1.0, true),
      bumpMap: tex(cvRibs, 1.0, 1.0, false),
      bumpScale: 0.022,
      roughness: 0.42,
      metalness: 0.25,
      envMapIntensity: 0.7
    });

    // 极暗（结构缝 / 椭圆装置）
    var matSeam = new T3.MeshStandardMaterial({
      color: 0x2b2721,
      roughness: 0.95,
      metalness: 0.0,
      envMapIntensity: 0.10
    });

    var matBlackMatte = new T3.MeshStandardMaterial({
      color: 0x0c0b0a,
      roughness: 0.72,
      metalness: 0.0,
      envMapIntensity: 0.30
    });

    // 天花凹槽灯带（间接光，只做"槽里有一层亮"，不能读成灯管）
    var matLedCove = new T3.MeshStandardMaterial({
      color: 0x101010,
      emissive: new T3.Color(0xffe3bb),
      emissiveIntensity: 0.16,
      roughness: 1.0,
      metalness: 0.0
    });

    // 暖白 LED
    var matLed = new T3.MeshStandardMaterial({
      color: 0x101010,
      emissive: new T3.Color(0xffd9a0),
      // 1.9 时 ACES 把三个通道一起顶满 → 那道"灯带"读作纯白硬条（舞台灯）。
      // 1.05 才留得住 #FFD9A0 的暖色；平台底那条还是过曝成一条纯白亮线，
      // 再弱一档到 0.62 —— 它只是"板底漏出来的一点光"，不该是画面最亮的东西。
      emissiveIntensity: 0.42,
      roughness: 1.0,
      metalness: 0.0
    });

    /* 楼梯踏板专用灯带：比平台灯带暗 60%。
       原来 7 级踏板共用 matLed(0.86)，在暗槽里连成 7 条刺眼白线；
       0.35 之后只剩"缝里有一点光"，读作灯带而不是灯管。 */
    var matLedTread = new T3.MeshStandardMaterial({
      color: 0x101010,
      emissive: new T3.Color(0xffd9a0),
      emissiveIntensity: 0.58,
      roughness: 1.0,
      metalness: 0.0
    });

    // 天窗发光面
    var matSkylight = new T3.MeshStandardMaterial({
      color: 0x101010,
      emissive: new T3.Color(0xfff2da),
      emissiveMap: texDecal(cvSkySoft),
      emissiveIntensity: 1.10,   // 原来 2.6 直接过曝成纯白，四周还是硬的
      roughness: 1.0,
      metalness: 0.0
    });

    // 筒灯发光面
    var matDownlight = new T3.MeshStandardMaterial({
      color: 0x1a1a1a,
      emissive: new T3.Color(0xfff2d8),
      emissiveIntensity: 2.2,
      roughness: 1.0,
      metalness: 0.0
    });

    /* ---------------- 3.5 贴片材质 ---------------- */

    var shadowTexShared = texDecal(cvShadow);
    var glowTexShared = texDecal(cvGlow);
    var edgeTexShared = texDecal(cvEdge);
    var edgeTopTexShared = texDecal(cvEdgeTop);
    var edgeLightTexShared = texDecal(cvEdgeLight);
    var edgeLightTopTexShared = texDecal(cvEdgeLightTop);
    var wallGradTexShared = texDecal(cvWallGrad);
    var ledBandTexShared = texDecal(cvLedBand);
    var wallReflTexShared = texDecal(cvWallRefl);

    function contactShadow(w, d, opacity) {
      var m = new T3.MeshBasicMaterial({
        map: shadowTexShared,
        transparent: true,
        opacity: opacity === undefined ? 0.80 : opacity,
        depthWrite: false,
        color: 0x000000,
        blending: T3.NormalBlending,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2
      });
      var mesh = new T3.Mesh(planeXZ(w, d), m);
      mesh.position.y = 0.014;
      mesh.renderOrder = 1;
      mesh.userData.floorDecal = true;   // v1216-1590：地面假阴影贴片，顶视图隐藏
      return mesh;
    }

    function ledGlow(w, d, opacity) {
      var m = new T3.MeshBasicMaterial({
        map: glowTexShared,
        transparent: true,
        opacity: opacity === undefined ? 0.55 : opacity,
        depthWrite: false,
        blending: T3.AdditiveBlending,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3
      });
      var mesh = new T3.Mesh(planeXZ(w, d), m);
      mesh.position.y = 0.016;
      mesh.renderOrder = 2;
      mesh.userData.floorDecal = true;   // v1216-1590
      return mesh;
    }

    /**
     * 抛光地面上的"墙倒影"贴片（假反射）。加法混合，靠墙强、往画面下方衰减。
     * rotation.y = PI 让贴片的亮边落在 -Z 一端（也就是墙脚）。
     */
    function floorRefl(w, d, cx, cz, op, flip, toWall) {
      var m = new T3.MeshBasicMaterial({
        map: wallReflTexShared,
        transparent: true,
        opacity: op === undefined ? 0.18 : op,
        depthWrite: false,
        blending: T3.AdditiveBlending,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3
      });
      var mesh = new T3.Mesh(planeXZ(w, d), m);
      mesh.position.set(cx, 0.0125, cz);
      if (flip !== false) { mesh.rotation.y = Math.PI; }
      mesh.renderOrder = 2;
      mesh.userData.floorDecal = true;   // v1216-1590
      /* v1216-1600：L 墙地面假倒影一并关闭（不挂进场景，避免被顶视图逻辑重新设 visible=true） */
      return mesh;
    }

    /** LED 洗地光带贴片（沿一条边铺开 0.5~0.9m 的暖色带）。 */
    function ledBand(w, d, cx, cz, op, rotY) {
      var m = new T3.MeshBasicMaterial({
        map: ledBandTexShared,
        transparent: true,
        opacity: op === undefined ? 0.55 : op,
        depthWrite: false,
        blending: T3.AdditiveBlending,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3
      });
      var mesh = new T3.Mesh(planeXZ(w, d), m);
      mesh.position.set(cx, 0.017, cz);
      mesh.rotation.y = rotY || 0;
      mesh.renderOrder = 3;
      mesh.userData.floorDecal = true;   // v1216-1590
      group.add(mesh);
      return mesh;
    }

    /** 墙面竖直渐变（墙脚压暗）。
     *  ★ v1216-1595（用户：「所有墙面都用洗墙灯打上、尽可能不要有墙的影子，包括楼梯侧面」）：
     *  墙面压暗贴片全部关闭（统一 visible=false，调用点保留以便回退）。墙面现在是
     *  均匀的奶白，方便任何位置挂画。 */
    function wallBaseShadow(w, h, x, y, z, rotY, opacity) {
      var m = new T3.MeshBasicMaterial({
        map: edgeTexShared,
        transparent: true,
        opacity: opacity === undefined ? 0.34 : opacity,
        depthWrite: false,
        color: 0x000000,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2
      });
      var mesh = new T3.Mesh(new T3.PlaneGeometry(w, h), m);
      mesh.position.set(x, y, z);
      mesh.rotation.y = rotY || 0;
      mesh.renderOrder = 1;
      mesh.visible = false;   // v1216-1595：墙面阴影贴片关闭
      return mesh;
    }

    /* ---------------- 3.6 地面 ---------------- */
    function addFloor(mat, w, d, cx, cz, y) {
      var g = reg(planeXZ(w, d));
      var m = new T3.Mesh(g, mat);
      m.position.set(cx, y || 0, cz);
      m.receiveShadow = true;
      group.add(m);
      return m;
    }

    /* 整个空间是**一整块**深色抛光水磨石。
       之前拆成前场/左白/右深/后深四块 + 三道分缝，看起来像在地上铺了块地毯，
       交界是一条硬斜线——这是最容易被一眼看出来的地方。
       现在一块 14×20 铺满 X0..X1 / Z0..Z1，材质、骨料、粗糙度完全一致，
       倒影层也跟着连续。顺带把 4 个 draw call 合成 1 个。 */
    var FLOOR_W = X1 - X0;        // 14
    var FLOOR_D = Z1 - Z0;        // 20
    addFloor(matFloorFront, FLOOR_W, FLOOR_D, (X0 + X1) / 2, (Z0 + Z1) / 2, 0);

    /* 地面的“进深衰减”与墙脚阴影 —— 让大片空白地面不至于死平。
       ★ 收口轮：整块 floor 的黑色渐变贴片取消了。
         它让"墙脚一块浅灰、相机脚下一块深色"，中间虽然渐变很缓，
         但和墙倒影叠加后仍然读作"大厅中间铺了一块浅色地毯"，
         两轮都没解决的就是这一块。地面现在只有一种材质、一条连续的面，
         明暗起伏全部交给真实光照 + 墙脚 AO + 墙倒影。 */
    (function floorGrading() {
      // 主展墙墙脚的地面接触阴影（两侧都铺）
      function baseShadowOnFloor(w, d, cx, cz, flip, toWall) {
        var m = new T3.MeshBasicMaterial({
          map: texDecal(flip ? cvEdgeTop : cvEdge),
          transparent: true,
          opacity: 0.50,
          depthWrite: false,
          color: 0x000000,
          polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3
        });
        var mesh = new T3.Mesh(planeXZ(w, d), m);
        mesh.position.set(cx, 0.0115, cz);
        mesh.renderOrder = 1;
        mesh.userData.floorDecal = true;   // v1216-1590
        /* ★ v1216-1600（用户：L 型展墙附近地面那两块影子像 bug，「能调没就调没」）：
           墙脚地面假阴影整组关闭（墙脚 0.85m 大阴影、8cm 紧密 AO、回墙外侧阴影）。
           直接不挂进场景 —— 若只设 visible=false，顶视图逻辑会把所有 floorDecal 重新设回 visible。
           真实投影（key.castShadow）在 1595 已关，墙体现在不往地面投任何影子。 */
        return mesh;
      }
      // 筒灯在地面的光池（additive 贴片，几乎不耗性能）
      function lightPool(w, d, cx, cz, op) {
        var m = new T3.MeshBasicMaterial({
          map: glowTexShared, transparent: true, opacity: op,
          depthWrite: false, blending: T3.AdditiveBlending,
          polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3
        });
        var mesh = new T3.Mesh(planeXZ(w, d), m);
        mesh.position.set(cx, 0.0135, cz);
        mesh.renderOrder = 2;
        mesh.userData.floorDecal = true;   // v1216-1590
        group.add(mesh);
      }
      lightPool(4.6, 4.6, 0.0, 4.2, 0.010);
      lightPool(3.4, 3.4, -2.4, 7.4, 0.008);
      lightPool(4.2, 4.2, 5.3, 6.4, 0.006);

      /* ★ v1216-1530：`toWall=true` 的贴片挂在 wallGroup 下，x 必须是墙局部坐标
         （wallGroup 自己已经 +WALL_DX 平移）。v1520 加墙平移时这里误传了世界 x = WALL_DX，
         结果墙脚阴影 / 倒影整块被推到世界 x=2.6（墙右半 + 回墙外侧），
         地面上出现一条不属于墙的斜向亮带和矩形暗块 —— 用户说的"L 墙地面颜色不一致"。 */
      baseShadowOnFloor(ART_W + 0.5, 0.85, 0, 0.42, true, true);
      baseShadowOnFloor(ART_W + 0.5, 0.85, 0, -T_WALL - 0.42, false, true);
      baseShadowOnFloor(0.7, RET_W + 0.4, HW + 0.35, RET_W / 2, false, true);

      // 墙脚 8cm 的紧密 AO：让墙角"落地"，没有一道亮边
      baseShadowOnFloor(ART_W + 0.2, 0.09, 0, 0.045, true, true);
      baseShadowOnFloor(ART_W + 0.2, 0.09, 0, -T_WALL - 0.045, false, true);
      baseShadowOnFloor(14, 0.10, 0, Z0 + 0.05, true);

      /* ---- 假反射：地面读得出"墙在亮面上有一层模糊倒影" ----
         ★ 收口轮两个 bug 一起修：
         1) 加法强度整体降了（0.26+0.34 → 0.15+0.18）。原来墙脚叠 60% 近白，
            那一大片就成了"浅灰梯形"，和远处的地面一刀两断 ——
            这才是"地面被切成两块"的真正来源（不是两块 floor mesh）。
         2) **亮边方向原来是反的**。planeXZ 之后 local +Y 落在 -Z，
            rotation.y = π 把它翻到 +Z，而贴图的亮端在 v=0 ——
            结果最亮的一条压在贴片远离墙的那条边上，在 z=3.2 处形成
            一道 27 个灰阶的硬台阶（实测：z<3.2 是 72，z>3.2 是 40）。
            改成 flip = false，亮端才真的贴在墙脚。 */
      // 主展墙正面（前场）—— 局部 x=0（wallGroup 已平移）
      floorRefl(ART_W + 0.6, 3.4, 0, 1.70, 0.055, false, true);
      // 主展墙两侧近墙位置更亮一点
      floorRefl(ART_W + 0.6, 1.2, 0, 0.60, 0.065, false, true);
      // 右侧回墙（沿 X 方向的倒影）
      floorRefl(RET_W, 0.9, HW - 0.45, RET_W / 2, 0.045, false, true);
      // 楼梯厅侧墙在抛光面上的倒影（贴着墙脚，不悬在场地中间）
      floorRefl(4.4, 2.2, -5.6, 0.9, 0.030, false);
    })();

    /* ---------------- 3.7 墙体 ---------------- */
    function addWall(mat, w, h, x, y, z, rotY) {
      var g = reg(new T3.PlaneGeometry(w, h));
      var m = new T3.Mesh(g, mat);
      m.position.set(x, y, z);
      m.rotation.y = rotY || 0;
      m.receiveShadow = true;
      group.add(m);
      return m;
    }

    // 背墙（画廊端）
    addWall(matWallBig, 14, H, 0, H / 2, Z0, 0);
    // 左墙
    addWall(matWallSide, Z1 - Z0, H, X0, H / 2, (Z0 + Z1) / 2, Math.PI / 2);
    /* 右墙：在 z 7.59~7.85 / y 0.10~3.40 开一个真窗洞。
       贴片做不出"进深 6cm"，上一版就是"墙上刷了一道黑漆"。
       整面墙拆 4 片，接缝正好落在窗洞的两条竖边上，被窗洞侧壁盖住；
       每片的 UV repeat 按实际尺寸换算，墙的纹理密度才不会跳。 */
    var SLOT = {
      z0: HANG_SLOT.z0, z1: HANG_SLOT.z1,
      y0: HANG_SLOT.y0, y1: HANG_SLOT.y1, d: HANG_SLOT.d
    };
    (function rightWallWithSlot() {
      var TILE_W = 20 / 5.0;                 // matWallSide 一格 ≈ 4.0m
      function piece(z0, z1, y0, y1) {
        var w = z1 - z0;
        var h = y1 - y0;
        var mat = cementMat(cvWall, w / TILE_W, (h / H) * 1.45, cvRoughCement, 0.92);
        mat.envMapIntensity = 0.14;
        addWall(mat, w, h, X1, (y0 + y1) / 2, (z0 + z1) / 2, -Math.PI / 2);
      }
      piece(Z0, SLOT.z0, 0, H);
      piece(SLOT.z1, Z1, 0, H);
      piece(SLOT.z0, SLOT.z1, 0, SLOT.y0);
      piece(SLOT.z0, SLOT.z1, SLOT.y1, H);
    })();
    // 前墙（机位之后）
    addWall(matWallBig, 14, H, 0, H / 2, Z1, Math.PI);

    // 墙脚接触阴影
    group.add(wallBaseShadow(14, 0.55, 0, 0.275, Z0 + 0.006, 0, 0.42));
    group.add(wallBaseShadow(20, 0.55, X0 + 0.006, 0.275, (Z0 + Z1) / 2, Math.PI / 2, 0.42));
    group.add(wallBaseShadow(20, 0.55, X1 - 0.006, 0.275, (Z0 + Z1) / 2, -Math.PI / 2, 0.42));

    /* ---------------- 3.8 主展墙（悬浮体块） ---------------- */

    /* 主展墙。没有门洞时就是单块 box（几何与之前完全一致，默认场景零变化）；
       有门洞时拆成「左段 + 过梁 + 右段」，切口面靠 matWallReturn 自动变暗 ——
       六个面里 +X/−X/−Y 本来就是背光材质，所以门洞的两个侧壁和上沿天然是暗面，
       不需要额外的黑片，也不会出现"一圈亮描边"。 */
    var wallFaceMats = [
      matWallReturn, matWallReturn, matWallReturn,
      matWallReturn, matWallMain, matWallReturn
    ];
    function wallSeg(w, h, cx, cy) {
      var g = reg(new T3.BoxGeometry(w, h, T_WALL));
      var mesh = new T3.Mesh(g, wallFaceMats);
      mesh.position.set(cx, cy, -T_WALL * 0.5);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      wallGroup.add(mesh);      // L 墙局部坐标（z=0），随 wallGroup 一起平移
      return mesh;
    }
    var DOOR_XL = 0, DOOR_XR = 0, SEG_L = ART_W, SEG_R = 0;
    if (!DOOR) {
      wallSeg(ART_W, ART_H, 0, ART_H * 0.5);
    } else {
      DOOR_XL = -HW + DOOR.x;                 // 门洞左边缘（世界 x）
      DOOR_XR = DOOR_XL + DOOR.w;             // 门洞右边缘
      SEG_L = DOOR.x;                         // 左段宽
      SEG_R = ART_W - DOOR.x - DOOR.w;        // 右段宽
      if (SEG_L > 0.02) { wallSeg(SEG_L, ART_H, -HW + SEG_L * 0.5, ART_H * 0.5); }
      if (SEG_R > 0.02) { wallSeg(SEG_R, ART_H, DOOR_XR + SEG_R * 0.5, ART_H * 0.5); }
      // 过梁：只有门洞上方那一段，−Y 面就是门洞上沿的暗面
      wallSeg(DOOR.w, ART_H - DOOR.h, (DOOR_XL + DOOR_XR) * 0.5, (ART_H + DOOR.h) * 0.5);
    }

    /* —— 左侧端头的 35cm 侧返面 ——
     * 从右前方看，主展墙的左右端面都是背面（相机在墙的两端之间），
     * 所以平面矩形无论怎么打光都只是一张"面板"。这里在左端头补一个
     * 向 +Z 折返 0.35m 的返头：它朝向 +X 的那一面是可见的，且是背光面
     * （matWallReturn 比正面暗 28%），35cm 的厚度这才读得出来。
     * 位置完全在 ART_W 之外，wallHits 契约不受影响。 */
    var legW = 0.18;
    /* ★ U 型（LRET）时不建这个左端头：左返墙本身就是 35cm 厚的实体，
       端头的 +X 面正好与左返墙的内表面**共面**（都在 x = -HW），
       两个面叠在一起必然 z-fighting。省掉它，厚度感由左返墙自己承担。 */
    if (!LRET) {
      var legGeo = reg(new T3.BoxGeometry(legW, ART_H, T_WALL));
      /* 返头的正面（+Z）也不能用正面材质：它在墙前 35cm，从右前方看是可见的，
         一挂 matWallMain 就变成"一条比墙亮的竖条"。返头的所有面都是背光面。 */
      var legMesh = new T3.Mesh(legGeo, [
        matWallReturn, matWallReturn, matWallReturn,
        matWallReturn, matWallReturn, matWallReturn
      ]);
      legMesh.position.set(-HW - legW * 0.5, ART_H * 0.5, T_WALL * 0.5);
      legMesh.castShadow = true;
      legMesh.receiveShadow = true;
      wallGroup.add(legMesh);
      // 返头与正面之间的结构暗缝（同样是凹进去的缝，不是亮线）
      (function legSeam() {
        var m = new T3.MeshBasicMaterial({
          map: texDecal(cvSeamSoft), transparent: true, opacity: 0.40, depthWrite: false,
          polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -5
        });
        var mesh = new T3.Mesh(new T3.PlaneGeometry(0.08, ART_H), m);
        mesh.position.set(-HW + 0.040, ART_H * 0.5, 0.0018);
        mesh.renderOrder = 3;
        wallGroup.add(mesh);
      })();
    }
    disposables.mat.push(matWallReturn);

    // —— 结构缝（shadow gap）：贴着拾取面边界画四条极细暗线，
    //    既保证 wallHits 与墙面严丝合缝，又做出“体块悬浮”的高级感。
    /* 暗缝。★ 四条缝不能一样重：等重的四条 1.5cm 黑线围出一个矩形，
       整面墙就变成"一幅装裱好的画"，这是最容易一眼看出是 CG 的地方。
       真实做法是分层：落地那条最重（它是唯一真的在投影的缝），
       顶缝中等，两条竖缝几乎只剩一道明暗过渡。 */
    /* 缝做成"1.3cm 实缝 + 向外 12cm 的柔和衰减"，而不是一条等宽深色带。
       带子的局部 +X 轴指向"离开墙边"的方向，靠 rotation.z 把四条带摆到墙上：
         rotation.z =  0    → +X（左缝，从左往里）
         rotation.z =  π    → -X（右缝）
         rotation.z =  π/2  → +Y（底缝，从地往上）
         rotation.z = -π/2  → -Y（顶缝，从上往下）
       四条带在四个角上互相叠加，天然就是"角上最深"。 */
    var SG = 0.012;                       // 实缝宽 1.2cm
    var BAND = 0.10;                      // 内层衰减总宽 10cm
    var HALO = 0.22;                      // 外层柔影总宽 22cm
    var seamTex = texDecal(cvSeamBand);
    var seamSoftTex = texDecal(cvSeamSoft);
    function seamBand(len, x, y, rotZ, opacity, soft, haloOp) {
      var m = new T3.MeshBasicMaterial({
        map: soft ? seamSoftTex : seamTex,
        transparent: true,
        opacity: opacity === undefined ? 0.70 : opacity,
        depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -5
      });
      var mesh = new T3.Mesh(new T3.PlaneGeometry(BAND, len), m);
      mesh.position.set(x, y, 0.0018);
      mesh.rotation.z = rotZ;
      mesh.renderOrder = 2;
      wallGroup.add(mesh);
      // 外层：22cm 的柔和阴影，把"描边"糊成"阴影"
      if (haloOp) {
        var hm = new T3.MeshBasicMaterial({
          map: seamSoftTex, transparent: true, opacity: haloOp, depthWrite: false,
          polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4
        });
        var halo = new T3.Mesh(new T3.PlaneGeometry(HALO, len), hm);
        halo.position.set(x, y, 0.0016);
        halo.rotation.z = rotZ;
        halo.renderOrder = 1;
        wallGroup.add(halo);
      }
      return mesh;
    }
    /* 四条缝的权重必须是"底重、顶轻、两侧几乎只剩过渡"，而且每条都自带
       外层柔影（HALO）。只有一条 1.2cm 的实线、没有外扩的阴影，
       在 1440 下就是"用笔描上去的边"——这是 P0-3。
       四角最重、边中段最轻，靠贴图自己的 v 向 corner 系数实现。 */
    if (!DOOR) {
      seamBand(ART_W, 0, BAND * 0.5, Math.PI / 2, 0.62, false, 0.26);          // 底缝（最重）
    } else {
      // 门洞把底缝断开：只画"墙真的落地"的那两段。
      // 门洞内部靠 matWallReturn 的暗面 + 门槛 AO 表达厚度，不再叠描边。
      if (SEG_L > 0.02) { seamBand(SEG_L, -HW + SEG_L * 0.5, BAND * 0.5, Math.PI / 2, 0.62, false, 0.26); }
      if (SEG_R > 0.02) { seamBand(SEG_R, DOOR_XR + SEG_R * 0.5, BAND * 0.5, Math.PI / 2, 0.62, false, 0.26); }
    }
    seamBand(ART_W, 0, ART_H - BAND * 0.5, -Math.PI / 2, 0.26, false, 0.18);   // 顶缝
    seamBand(ART_H, -HW + BAND * 0.5, ART_H * 0.5, 0, 0.30, true, 0.16);       // 左缝
    seamBand(ART_H, HW - BAND * 0.5, ART_H * 0.5, Math.PI, 0.30, true, 0.16);  // 右缝

    // 墙顶收边：1.4cm 深色压条（原来 2cm，在 1440 下是 5px 的黑线，读作镜框上沿）
    var capGeo = reg(new T3.BoxGeometry(ART_W + 0.020, 0.014, T_WALL + 0.020));
    var capMesh = new T3.Mesh(capGeo, matSeam);
    capMesh.position.set(0, ART_H + 0.007, -T_WALL * 0.5);
    wallGroup.add(capMesh);

    /* 收边下沿：**不再是亮线**。
       ★ 原来两条都去掉了：一条 7×0.9m 的加法光雾（haze，在墙顶上方拉出一道
         边界生硬的亮带），一条 14cm 的加法渐变（topWash，压在收边下面，
         正好就是"镜框上边框"）。现在换成 8cm、不透明度 0.045 的**普通混合**
         白色渐变 —— 只把上沿抬 3~4 个灰阶，任何角度都看不出边界。 */
    (function topWash() {
      var m = new T3.MeshBasicMaterial({
        map: edgeLightTopTexShared,
        color: 0xffffff,
        transparent: true, opacity: 0.045,
        depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -5
      });
      var mesh = new T3.Mesh(new T3.PlaneGeometry(ART_W - 0.04, 0.085), m);
      mesh.position.set(0, ART_H - 0.051, 0.0019);
      mesh.renderOrder = 3;
      wallGroup.add(mesh);
    })();

    /* 主墙面上的竖直洗墙渐变 + 竖向大渐变。
       ★ 有门洞时这两层必须按"墙真的存在的那两段"切开来画。
         它们都是 z≈0.0015 的半透明平面，一旦整幅跨过门洞，
         就会在门洞里挂起一层看得见的纱（尤其竖向渐变 opacity 0.60）。
         过梁那段（y 在 2.1m 以上）不铺：渐变在那里本来就接近全透明，
         铺了反而要靠 repeat 裁切，得不偿失。 */
    if (!DOOR) {
      wallGroup.add(wallBaseShadow(ART_W, 2.20, 0, 1.10, 0.0018, 0, 0.16));
    } else {
      if (SEG_L > 0.02) { wallGroup.add(wallBaseShadow(SEG_L, 2.20, -HW + SEG_L * 0.5, 1.10, 0.0018, 0, 0.16)); }
      if (SEG_R > 0.02) { wallGroup.add(wallBaseShadow(SEG_R, 2.20, DOOR_XR + SEG_R * 0.5, 1.10, 0.0018, 0, 0.16)); }
    }

    // 墙面竖向大渐变：canvas 的 y=0 是画面顶部 → 需要 flip 使之在墙脚最暗
    (function wallVerticalGrad() {
      var m = new T3.MeshBasicMaterial({
        map: wallGradTexShared,
        transparent: true,
        opacity: 0.60,
        depthWrite: false,
        color: 0xffffff,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
      });
      function plane(w, cx) {
        var mesh = new T3.Mesh(new T3.PlaneGeometry(w, ART_H - 0.03), m);
        mesh.position.set(cx, ART_H * 0.5, 0.0014);
        mesh.renderOrder = 1;
        wallGroup.add(mesh);
      }
      if (!DOOR) {
        plane(ART_W - 0.03, 0);
      } else {
        if (SEG_L > 0.02) { plane(Math.max(0.05, SEG_L - 0.015), -HW + SEG_L * 0.5); }
        if (SEG_R > 0.02) { plane(Math.max(0.05, SEG_R - 0.015), DOOR_XR + SEG_R * 0.5); }
      }
    })();

    // 墙脚 6cm 的紧密 AO —— 墙是"落"在地上的，不是浮着的
    wallGroup.add(wallBaseShadow(ART_W, 0.075, 0, 0.037, 0.0022, 0, 0.62));
    wallGroup.add(wallBaseShadow(ART_W, 0.22, 0, 0.11, 0.0020, 0, 0.34));
    // 右侧回墙同样处理
    wallGroup.add(wallBaseShadow(RET_W, 0.075, HW - 0.0022, 0.037, RET_W * 0.5, -Math.PI / 2, 0.62));

    /* ---------------- 3.9 右侧回墙（次挂画墙） ---------------- */

    /* v1217-1420：右回墙沿 -Z 多补一个墙厚（z ∈ [-T_WALL, RET_W]），
       其背面与主墙背面(z=-T_WALL)齐平、外侧面(x=HW+T_WALL)与主墙背面垂直相交，
       从右后方看两面墙是干净的 90° 外角，不再有 35cm 的错台；房间内侧(z=0..RET_W)不变。 */
    var retGeo = reg(new T3.BoxGeometry(T_WALL, ART_H, RET_W + T_WALL));
    var retMesh = new T3.Mesh(retGeo, matWallMain);
    retMesh.position.set(HW + T_WALL * 0.5, ART_H * 0.5, (RET_W - T_WALL) * 0.5);
    retMesh.castShadow = true;
    retMesh.receiveShadow = true;
    wallGroup.add(retMesh);

    // 回墙表面缝
    function seamX(w, h, x, y, z, rotY) {
      var m = new T3.MeshBasicMaterial({
        color: 0x2b2620, transparent: true, opacity: 0.80, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4
      });
      var mesh = new T3.Mesh(new T3.PlaneGeometry(w, h), m);
      mesh.position.set(x, y, z);
      mesh.rotation.y = rotY === undefined ? -Math.PI / 2 : rotY;
      mesh.renderOrder = 2;
      wallGroup.add(mesh);
      return mesh;
    }
    seamX(RET_W, SG, HW - 0.0016, SG * 0.5, RET_W * 0.5);
    seamX(RET_W, SG, HW - 0.0016, ART_H - SG * 0.5, RET_W * 0.5);

    /* ---------------- 3.9b U 型左返墙 ----------------
     * 与右回墙严格镜像：x ∈ [-HW-T_WALL, -HW]、z ∈ [0, depth]、y ∈ [0, ART_H]，
     * 可见面朝 +X（房间内侧）。整块沿用 matWallMain，和右回墙一致 ——
     * 两面墙是同一档次挂画面，亮度不该有差。
     * 旧版没有这道墙时，U 型默认作品被判成 plane='wall-left' 渲染到 x=-2.39，
     * 背后空空如也，画是悬在空气里的。 */
    if (LRET) {
      var lretGeo = reg(new T3.BoxGeometry(T_WALL, ART_H, LRET.depth));
      var lretMesh = new T3.Mesh(lretGeo, matWallMain);
      lretMesh.position.set(-HW - T_WALL * 0.5, ART_H * 0.5, LRET.depth * 0.5);
      lretMesh.castShadow = true;
      lretMesh.receiveShadow = true;
      wallGroup.add(lretMesh);

      // 上/下两道细缝（与右墙同款，只是朝向 +X）
      seamX(LRET.depth, SG, -HW + 0.0016, SG * 0.5, LRET.depth * 0.5, Math.PI / 2);
      seamX(LRET.depth, SG, -HW + 0.0016, ART_H - SG * 0.5, LRET.depth * 0.5, Math.PI / 2);
      // 墙脚 AO：和主墙、右回墙同一套 6cm 紧密阴影
      wallGroup.add(wallBaseShadow(LRET.depth, 0.075, -HW + 0.0022, 0.037, LRET.depth * 0.5, Math.PI / 2, 0.62));
      // 端头收边：一道 4cm 的黑钢压边，把左返墙的远端收住（右墙用 ribMesh 收的）
      var lretCapGeo = reg(new T3.BoxGeometry(T_WALL + 0.03, 0.04, 0.06));
      var lretCap = new T3.Mesh(lretCapGeo, matSteelBlack);
      lretCap.position.set(-HW - T_WALL * 0.5, ART_H + 0.02, LRET.depth - 0.03);
      wallGroup.add(lretCap);
    }

    // 回墙端头的竖向凹槽黑饰面（“黑色收边框景”）
    var ribGeo = reg(new T3.BoxGeometry(T_WALL, ART_H, 0.56));
    var ribMesh = new T3.Mesh(ribGeo, matRibs);
    ribMesh.position.set(HW + T_WALL * 0.5, ART_H * 0.5, RET_W + 0.28);
    ribMesh.castShadow = true;
    ribMesh.receiveShadow = true;
    wallGroup.add(ribMesh);

    // 回墙端头的黑色钢框（薄薄一道，收边）
    var frameGeo = reg(new T3.BoxGeometry(T_WALL + 0.03, 0.04, 0.6));
    var frameMesh = new T3.Mesh(frameGeo, matSteelBlack);
    frameMesh.position.set(HW + T_WALL * 0.5, ART_H + 0.02, RET_W + 0.28);
    wallGroup.add(frameMesh);

    /* ---------------- 3.10 天花 + 周边凹槽灯带 + 天窗 ---------------- */

    function addCeil(w, d, cx, cz) {
      var g = reg(planeXZ(w, d));
      var m = new T3.Mesh(g, matCeil);
      m.position.set(cx, H, cz);
      m.rotation.x = Math.PI;  // 面朝下
      m.receiveShadow = true;
      group.add(m);
      return m;
    }

    /* 楼梯井（v1216-1500）：第二跑沿 +X 折返上行、最后一级落到 5.80 = 天花/2F 标高，
       所以天花上要开一个洞口让它穿上去：z 方向正好是第二跑的梯带（z0..z1），
       x 方向从 x -1.10 到顶端 x = +0.37（= 第二跑跑完的位置）。 */
    var ST2 = { z0: -2.86, z1: -1.66, wellX0: -1.10, wellX1: 0.37, top: H + 1.25 };

    // 天花按「天窗条」切成矩形网格，逐格铺板（跳过天窗洞）
    /* ★ v1216-1530（用户红框：楼梯井口那个凸出天花的白框是什么、去掉）：
       原来第二跑顶端在天花开了一个洞口（x -1.10..0.37 × z -2.86..-1.66），
       上面还有 1.25m 高的井壁 + 收口边条 + 顶盖，从楼梯厅仰视就是天花上一只
       白色凸框（用户误认成灯）。实测第二跑最后一级踏面顶 5.634、梯段全部在 H=5.8 以下，
       根本不需要洞口 —— 天花整片铺平盖住原洞口，井壁 / 收口 / 顶盖全部去掉，
       楼梯拾级而上直接收到天花线，天花干净完整。 */
    (function ceilingPanels() {
      var holes = [
        { x0: SK.x0, x1: SK.x1, z0: SK.z0, z1: SK.z1 }
      ];
      function cuts(lo, hi, key) {
        var a = [lo, hi];
        for (var i = 0; i < holes.length; i++) { a.push(holes[i][key + '0'], holes[i][key + '1']); }
        a = a.filter(function (v) { return v >= lo && v <= hi; }).sort(function (p, q) { return p - q; });
        return a.filter(function (v, i) { return i === 0 || v - a[i - 1] > 1e-6; });
      }
      var xs = cuts(X0, X1, 'x'), zs = cuts(Z0, Z1, 'z');
      for (var ix = 0; ix < xs.length - 1; ix++) {
        for (var iz = 0; iz < zs.length - 1; iz++) {
          var ccx = (xs[ix] + xs[ix + 1]) / 2, ccz = (zs[iz] + zs[iz + 1]) / 2;
          var inHole = false;
          for (var k = 0; k < holes.length; k++) {
            if (ccx > holes[k].x0 && ccx < holes[k].x1 && ccz > holes[k].z0 && ccz < holes[k].z1) { inHole = true; break; }
          }
          if (!inHole) addCeil(xs[ix + 1] - xs[ix], zs[iz + 1] - zs[iz], ccx, ccz);
        }
      }
    })();

    // 天窗井
    (function skylightWell() {
      var w = SK.x1 - SK.x0;
      var d = SK.z1 - SK.z0;
      var cx = (SK.x0 + SK.x1) / 2;
      var cz = (SK.z0 + SK.z1) / 2;
      var hh = SK.top - H;
      // 内壁 4 片
      var g1 = reg(new T3.PlaneGeometry(w, hh));
      var m1 = new T3.Mesh(g1, matWell);
      m1.position.set(cx, H + hh / 2, SK.z1);
      m1.rotation.y = Math.PI;
      group.add(m1);

      var g2 = reg(new T3.PlaneGeometry(w, hh));
      var m2 = new T3.Mesh(g2, matWell);
      m2.position.set(cx, H + hh / 2, SK.z0);
      group.add(m2);

      var g3 = reg(new T3.PlaneGeometry(d, hh));
      var m3 = new T3.Mesh(g3, matWell);
      m3.position.set(SK.x0, H + hh / 2, cz);
      m3.rotation.y = Math.PI / 2;
      group.add(m3);

      var g4 = reg(new T3.PlaneGeometry(d, hh));
      var m4 = new T3.Mesh(g4, matWell);
      m4.position.set(SK.x1, H + hh / 2, cz);
      m4.rotation.y = -Math.PI / 2;
      group.add(m4);

      // 发光面
      var g5 = reg(planeXZ(w, d));
      var skyMesh = new T3.Mesh(g5, matSkylight);
      skyMesh.position.set(cx, SK.top - 0.004, cz);
      skyMesh.rotation.x = Math.PI;
      group.add(skyMesh);

      // 天窗下的柔光雾
      var sg = new T3.MeshBasicMaterial({
        map: glowTexShared, transparent: true, opacity: 0.30,
        depthWrite: false, blending: T3.AdditiveBlending, side: T3.DoubleSide
      });
      var sgm = new T3.Mesh(new T3.PlaneGeometry(w * 1.9, d * 3.4), sg);
      sgm.position.set(cx, H - 0.02, cz);
      sgm.rotation.x = Math.PI / 2;
      sgm.renderOrder = 3;
      group.add(sgm);
    })();

    // （v1216-1530：楼梯井竖井 + 顶盖 + 收口边条已整体移除，见上 ceilingPanels 注释）

    // 周边凹槽：跌级吊顶 + 灯带
    (function perimeterCove() {
      var H_soffit = H - 0.42;
      var bandOut = 0.13;    // 与墙留出的缝（藏灯带）
      var bandIn = 0.78;

      /* 跌级吊顶（soffit）。
         ★ P0-1 的真凶就是这里：四个盒子原来整块用 matCeil，盒子的**竖向侧面**
           （0.42m 高、沿四面墙一圈）法线是水平的，吃 hemi / env 的方式和天花
           完全不同，于是比天花亮一大截。从相机看过去，那一圈侧返面就是
           "画面左上角一大片由左上斜向右下的浅灰楔形，边界是一条斜线"。
           现在竖向侧面单独给一个暗 18% 的材质，底面仍然是天花本体 ——
           近看是"吊顶的侧面有一层阴影"，远看就是一道柔和暗缝。 */
      var matCeilSoffitSide = new T3.MeshStandardMaterial({
        map: tex(cvCeil, 1.0, 1.0, true),
        color: new T3.Color(0xc9c4bb),
        roughness: 0.96,
        metalness: 0.0,
        envMapIntensity: 0.06
      });
      disposables.mat.push(matCeilSoffitSide);
      var soffitMats = [
        matCeilSoffitSide, matCeilSoffitSide,
        matCeilSoffitSide, matCeilSoffit,      // -Y 是底面（朝下）→ 天花本体
        matCeilSoffitSide, matCeilSoffitSide
      ];

      function soffit(w, d, cx, cz) {
        var g = reg(new T3.BoxGeometry(w, 0.42, d));
        var m = new T3.Mesh(g, soffitMats);
        m.position.set(cx, H_soffit + 0.21, cz);
        m.receiveShadow = true;
        group.add(m);
      }
      soffit(14 - bandOut * 2, bandIn - bandOut, 0, Z1 - (bandOut + bandIn) / 2);
      soffit(14 - bandOut * 2, bandIn - bandOut, 0, Z0 + (bandOut + bandIn) / 2);
      soffit(bandIn - bandOut, 20 - bandOut * 2, X0 + (bandOut + bandIn) / 2, (Z0 + Z1) / 2);
      soffit(bandIn - bandOut, 20 - bandOut * 2, X1 - (bandOut + bandIn) / 2, (Z0 + Z1) / 2);

      // 灯带发光条（贴墙内 0.13 处，朝上打）
      function coveStrip(w, d, cx, cz) {
        var g = reg(new T3.BoxGeometry(w, 0.014, d));
        var m = new T3.Mesh(g, matLedCove);
        m.position.set(cx, H - 0.055, cz);
        group.add(m);
      }
      coveStrip(13.6, 0.075, 0, Z1 - bandOut / 2);
      coveStrip(13.6, 0.075, 0, Z0 + bandOut / 2);
      coveStrip(0.075, 19.6, X0 + bandOut / 2, (Z0 + Z1) / 2);
      coveStrip(0.075, 19.6, X1 - bandOut / 2, (Z0 + Z1) / 2);
    })();

    // 筒灯：只留发光点 + 极弱的暖色光落点
    // ★ 收口轮：原来只有 6 个、半径 5.8cm，1440 下画面里只看得见 2~3 个，
    //   天花一大片空白，分布也不均。加到 10 个、半径 7.5cm，按 3.2m 网格排。
    (function downlights() {
      var pts = [
        [-5.2, -6.0], [-5.2, -1.4], [-5.2, 3.2], [-5.2, 7.2],
        [5.2, -6.0], [5.2, -1.4], [5.2, 3.2], [5.2, 7.2],
        [0.4, 1.0], [2.2, 5.8]
      ];
      var g = reg(new T3.CircleGeometry(0.075, 16));
      for (var i = 0; i < pts.length; i++) {
        var m = new T3.Mesh(g, matDownlight);
        m.position.set(pts[i][0], H - 0.006, pts[i][1]);
        m.rotation.x = Math.PI / 2;
        group.add(m);
        // 天花上的弱光落点：不能亮到读作"发光盘"，只是把纯平的天花板打散
        var pool = new T3.Mesh(new T3.PlaneGeometry(1.6, 1.6), new T3.MeshBasicMaterial({
          map: glowTexShared, transparent: true, opacity: 0.10, depthWrite: false,
          blending: T3.AdditiveBlending
        }));
        pool.position.set(pts[i][0], H - 0.012, pts[i][1]);
        pool.rotation.x = Math.PI / 2;
        pool.renderOrder = 1;
        group.add(pool);
      }
    })();

    /* ---------------- 3.11 左侧：楼梯厅 ---------------- */

    var STAIR_Y = 0.45;          // 橡木平台上表面
    var PL = {                   // 橡木平台
      x0: -6.9, x1: -3.95,
      z0: -1.75, z1: 2.6,
      y: STAIR_Y
    };
    var PLW = PL.x1 - PL.x0;     // 2.95
    var PLD = PL.z1 - PL.z0;     // 4.35
    var PLCX = (PL.x0 + PL.x1) / 2;
    var PLCZ = (PL.z0 + PL.z1) / 2;

    (function stairHall() {
      // 白色基座（照片里橡木平台坐在一层白色踏步上）
      // 两级：橡木平台 → 落地一级白色踏步（照片 1/2 都是先降一级再降一级），
      // 两个阴角里各藏一道灯带。
      var INSET = 0.13;
      var baseH = 0.20;          // 下级的顶面标高
      var baseGeo = reg(new T3.BoxGeometry(PLW + 0.36, baseH, PLD + 0.36));
      var baseMesh = new T3.Mesh(baseGeo, matTread);
      baseMesh.position.set(PLCX, baseH * 0.5, PLCZ);
      baseMesh.castShadow = true;
      baseMesh.receiveShadow = true;
      group.add(baseMesh);

      /* 这里原本还有一道"基座下沿 LED"。和下面那一道一起用，
         平台的正面就被两条平行白线夹起来，读作一个白色灯箱。
         两级台阶只需要一条藏在阴角里的灯带 —— 删掉。 */
      group.add(ledGlow(PLW + 1.6, 2.6, 0.34).translateX(PLCX).translateZ(PLCZ + PLD / 2 + 0.60));
      // 橡木挑出后，下面那条基座必须整体压暗 —— 否则读成一圈白色灯箱
      (function underPlatformAO() {
        var m = new T3.MeshBasicMaterial({
          map: shadowTexShared, transparent: true, opacity: 0.62, depthWrite: false,
          color: 0x000000,
          polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3
        });
        var mesh = new T3.Mesh(new T3.PlaneGeometry(PLW + 0.1, 0.62), m);
        mesh.position.set(PLCX, baseH - 0.002, PL.z1 - 0.10);
        mesh.rotation.x = -Math.PI / 2;
        mesh.renderOrder = 2;
        group.add(mesh);
        // 以及基座正面
        var m2 = new T3.MeshBasicMaterial({
          map: edgeTexShared, transparent: true, opacity: 0.55, depthWrite: false,
          color: 0x000000,
          polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3
        });
        var mesh2 = new T3.Mesh(new T3.PlaneGeometry(PLW - INSET * 2, baseH), m2);
        mesh2.position.set(PLCX, baseH * 0.5, PLCZ + (PLD - INSET * 2) / 2 + 0.002);
        mesh2.renderOrder = 2;
        group.add(mesh2);
      })();
      // 基座灯带在地面上的暖色光带
      ledBand(PLW + 1.4, 1.20, PLCX, PLCZ + PLD / 2 + 0.60, 0.16, Math.PI);

      // 橡木平台本体
      var oakGeo = reg(new T3.BoxGeometry(PLW, PL.y - baseH, PLD));
      var oakMesh = new T3.Mesh(oakGeo, matOakTop);
      oakMesh.position.set(PLCX, baseH + (PL.y - baseH) * 0.5, PLCZ);
      oakMesh.castShadow = true;
      oakMesh.receiveShadow = true;
      group.add(oakMesh);

      // 黑色 6cm 收边（fascia）
      var F = 0.06;
      function fascia(w, d, cx, cz) {
        var g = reg(new T3.BoxGeometry(w, F, d));
        var m = new T3.Mesh(g, matSeam);
        m.position.set(cx, PL.y - F * 0.5, cz);
        group.add(m);
      }
      fascia(PLW + 0.012, 0.014, PLCX, PL.z1 + 0.006);       // 前
      fascia(0.014, PLD + 0.012, PL.x1 + 0.006, PLCZ);      // 右
      fascia(PLW + 0.012, 0.014, PLCX, PL.z0 - 0.006);       // 后
      fascia(0.014, PLD + 0.012, PL.x0 - 0.006, PLCZ);      // 左

      /* 同理：黑收边下沿这一道也去掉了。橡木挑出后真正的阴角灯带是
         下面那条 underLed（藏在"橡木板底 / 白色踏步顶"之间），
         两条并存时正面会出现两条平行亮线，一眼就是灯箱。 */

      // 橡木挑出后，下沿的阴角灯带（这一道才是洗地的主力）
      var underLedGeo = reg(new T3.BoxGeometry(PLW - 0.10, 0.036, 0.036));
      var underLed = new T3.Mesh(underLedGeo, matLed);
      underLed.position.set(PLCX, baseH - 0.020, PL.z1 - 0.020);
      group.add(underLed);
      ledBand(PLW + 1.2, 1.70, PLCX, PL.z1 + 0.85, 0.26, Math.PI);

      var led2Geo = reg(new T3.BoxGeometry(0.042, 0.042, PLD - 0.06));
      var led2 = new T3.Mesh(led2Geo, matLed);
      led2.position.set(PL.x1 + 0.010, PL.y - F - 0.026, PLCZ);
      group.add(led2);

      // 地面光晕（径向）+ 一条真正的"暖光带"（贴片带方向性）
      group.add(ledGlow(PLW + 2.2, 3.0, 0.40).translateX(PLCX).translateZ(PL.z1 + 0.62));
      ledBand(PLW + 1.4, 1.80, PLCX, PL.z1 + 0.90, 0.24, Math.PI);
      group.add(ledGlow(2.8, PLD + 1.4, 0.32).translateX(PL.x1 + 0.56).translateZ(PLCZ));
      ledBand(PLD + 0.9, 1.65, PL.x1 + 0.82, PLCZ, 0.22, -Math.PI / 2);

      // —— 白色悬挑楼梯：双跑折返 180° + 中间平台 + 第二跑通顶（v1216-1500） ——
      /* ★ v1216-1500（用户附楼梯截图）：「楼梯我想再转、转到上面；楼梯旁边那个墙随着
         加楼梯往后退一退，给转过去的空间；挨着楼梯那面墙直通天花板」。
         第一跑（沿用 v1216 的尺寸）：橡木平台 0.45 → 沿 -X 上行 7 级踏板（踏面 0.27、
             踢面 0.17、梯宽 1.20），第 8 级踢面落到中间平台顶面 1.81m（x -6.90..-5.84）。
         第二跑（新增）：在平台 180° 折返，沿 +X 从平台北半侧上升 —— 梯带贴后退后的
             楼梯侧墙南面（z -2.86..-1.66，宽 1.20），23 级踏板 / 24 个踢面
             （踢面 = (5.8 - 1.81) / 24 = 0.16625），最后一级正好落到 5.80 = 天花/2F 标高；
             起步 x = -5.84，跑长 23×0.27 = 6.21m → 顶端 x = +0.37（= ST2.wellX1），
             顶端从天花洞口（x -1.10..0.37，见 3.10 stairWell）穿上去。
         中间平台：两跑并排（第一跑 z -1.60..-0.40、第二跑 z -2.86..-1.66），
             平台加长到 2.46m（z -2.86..-0.40）同时接住两跑；板下白色实体落地。
         楼梯侧墙：z 由 -1.68 后退到 -2.94（净让出 1.26m 给第二跑），高度由 4.3 加到 H=5.8。 */
      var TR = 0.27, RI = 0.17, TW = 1.20;       // 踏面 / 踢面 / 梯段净宽
      var N_STEP = 7;                            // 第一跑踏板级数（踢面 8 级 → 平台）
      var TT = 0.12;                             // 踏板厚度：踢面 0.17 → 每级下留 5cm 暗缝
      var startX = -3.95;                        // 第 1 级踏板的右边缘（= 楼梯厅右边界）
      var stairZ = -1.00;                        // 第一跑踏板 z 中轴 → z ∈ [-1.60, -0.40]
      var treadGeo = reg(new T3.BoxGeometry(TR, TT, TW));
      // 断面从 34×26mm 收到 20×16mm，再往里 6mm —— 发光体不能是"一根方管"
      var ledTreadGeo = reg(new T3.BoxGeometry(0.020, 0.016, TW - 0.10));
      var nosingGeo = reg(new T3.BoxGeometry(0.020, 0.015, TW + 0.004));
      // 踢面暗缝：把 5cm 的空气填成深色实体
      var gapH = RI - TT - 0.002;
      var gapGeo = reg(new T3.BoxGeometry(TR - 0.024, gapH, TW - 0.05));

      for (var i = 0; i < N_STEP; i++) {
        var topY = PL.y + RI * (i + 1);
        var cx2 = startX - TR * (i + 0.5);        // 踏板中心（从右往左退）
        var t = new T3.Mesh(treadGeo, matTread);
        t.position.set(cx2, topY - TT * 0.5, stairZ);
        t.castShadow = true;
        t.receiveShadow = true;
        group.add(t);

        // 踢面暗缝（实体，不是空气）—— 踏板之间的层次全靠它
        var gp = new T3.Mesh(gapGeo, matRecess);
        gp.position.set(cx2, topY - TT - gapH * 0.5, stairZ);
        group.add(gp);

        // 踏板前下沿 LED：塞进暗缝里发光，往外探出 3mm 保证看得见
        var l = new T3.Mesh(ledTreadGeo, matLedTread);
        l.position.set(cx2 - TR * 0.5 - 0.006, topY - TT - 0.012, stairZ);
        group.add(l);
        // 前缘底下的 1.5cm 投影暗线（贴在踢面上沿）
        var nz = new T3.Mesh(nosingGeo, matSeam);
        nz.position.set(cx2 - TR * 0.5 - 0.008, topY - TT - 0.0075, stairZ);
        group.add(nz);

        // 每级踏板下沿洗出一小片暖光（0.14 才是"踏板缝里漏出来的一点光"）
        group.add(ledGlow(0.62, 0.72, 0.14)
          .translateX(cx2 - TR * 0.5 - 0.03)
          .translateZ(stairZ + TW * 0.5 - 0.22)
          .translateY(0));
      }

      /* 中间平台 + 第二跑 */
      var landTopY = PL.y + RI * (N_STEP + 1);    // 1.81
      var landX0 = PL.x0;                         // -6.90
      var landX1 = startX - N_STEP * TR;          // -5.84
      var landW = Math.max(0.90, landX1 - landX0);
      var landCx = (landX0 + landX1) * 0.5;
      var landTh = 0.12;
      var S2_Z0 = ST2.z0;                         // -2.86（= 楼梯侧墙南面）
      var S2_ZC = S2_Z0 + TW * 0.5;               // -2.26
      var S2_Z1 = S2_Z0 + TW;                     // -1.66（南面外沿）
      var S2_X0 = landX1;                         // -5.84（第二跑起步）
      var S2_STEP = 23, S2_RISERS = 24;
      var S2_X1 = S2_X0 + S2_STEP * TR;           // +0.37
      var RI2 = (H - landTopY) / S2_RISERS;       // 0.16625
      var gapH2 = RI2 - TT - 0.002;
      var gapGeo2 = reg(new T3.BoxGeometry(TR - 0.024, gapH2, TW - 0.05));

      // 平台：z 要同时覆盖两跑（-2.86..-0.40 = 2.46m）
      var LAND_Z0 = ST2.z0, LAND_Z1 = stairZ + TW * 0.5;
      var landD = LAND_Z1 - LAND_Z0;
      var landCz = (LAND_Z0 + LAND_Z1) * 0.5;
      var landGeo = reg(new T3.BoxGeometry(landW, landTh, landD));
      var land = new T3.Mesh(landGeo, matTread);
      land.position.set(landCx, landTopY - landTh * 0.5, landCz);
      land.castShadow = true;
      land.receiveShadow = true;
      group.add(land);

      // 平台板下白色实体收头：北半段落在橡木平台外的地面上，整块从地面 0 起
      var supH = Math.max(0.2, landTopY - landTh);   // 1.69
      var supGeo = reg(new T3.BoxGeometry(landW - 0.03, supH, landD - 0.03));
      var sup = new T3.Mesh(supGeo, matWallSide);
      sup.position.set(landCx, supH * 0.5, landCz);
      sup.castShadow = true;
      sup.receiveShadow = true;
      group.add(sup);

      // 平台东缘黑色收边（第一跑到平台的收头那一段）
      var landNoseGeo = reg(new T3.BoxGeometry(0.016, 0.032, TW + 0.002));
      var landNose = new T3.Mesh(landNoseGeo, matSeam);
      landNose.position.set(landX1 - 0.008, landTopY - 0.016, stairZ);
      group.add(landNose);

      // 第二跑：沿 +X 上行，踏板贴后退后的侧墙，23 级踏板 → 顶端 x=+0.37（5.80）
      for (var j = 0; j < S2_STEP; j++) {
        var topY2 = landTopY + RI2 * (j + 1);
        var cx3 = S2_X0 + TR * (j + 0.5);
        var t2 = new T3.Mesh(treadGeo, matTread);
        t2.position.set(cx3, topY2 - TT * 0.5, S2_ZC);
        t2.castShadow = true;
        t2.receiveShadow = true;
        group.add(t2);

        var gp2 = new T3.Mesh(gapGeo2, matRecess);
        gp2.position.set(cx3, topY2 - TT - gapH2 * 0.5, S2_ZC);
        group.add(gp2);

        // 前下沿 LED / 黑投影线：行进方向是 +X，所以"前缘"在 +X 一侧
        var l2 = new T3.Mesh(ledTreadGeo, matLedTread);
        l2.position.set(cx3 + TR * 0.5 + 0.006, topY2 - TT - 0.012, S2_ZC);
        group.add(l2);
        var nz2 = new T3.Mesh(nosingGeo, matSeam);
        nz2.position.set(cx3 + TR * 0.5 + 0.008, topY2 - TT - 0.0075, S2_ZC);
        group.add(nz2);

        // 踏板下沿的暖光（贴地光晕，跟着踏板走）
        group.add(ledGlow(0.62, 0.72, 0.14)
          .translateX(cx3 + TR * 0.5 + 0.03)
          .translateZ(S2_Z0 + 0.20)
          .translateY(0));
      }

      /* ★ v1216-1510（用户附楼梯截图橙标区）：第二跑不再悬空——梯段正下方做成
         白色实体基座（同平台白盒的 matWallSide），剖面贴着每级踏板底面做成一阶一阶，
         从地面 y=0 直接落地、一直连到顶端；x 整段 -5.84..+0.37 贯通，南面与梯段
         外沿齐平（z≈-1.66）。从展厅一侧看过去：一面随楼梯一起升上去的白色墙面，
         底部与地面接成一整块白面。原有踏板 / 暗缝 / LED / 拉手全部保留在基座上方。 */
      (function secondFlightBase() {
        var S = new T3.Shape();
        var zInset = 0.01;
        S.moveTo(S2_X0, 0);
        S.lineTo(S2_X1, 0);
        var topEdgeY = [];
        for (var k = 0; k < S2_STEP; k++) {
          topEdgeY.push(landTopY + RI2 * (k + 1) - TT + 0.002);
        }
        S.lineTo(S2_X1, topEdgeY[S2_STEP - 1]);
        for (var k2 = S2_STEP - 1; k2 >= 0; k2--) {
          var xa = S2_X0 + k2 * TR;
          S.lineTo(xa, topEdgeY[k2]);
          if (k2 > 0) S.lineTo(xa, topEdgeY[k2 - 1]);
        }
        S.lineTo(S2_X0, 0);
        var baseGeo = reg(new T3.ExtrudeGeometry(S, {
          depth: TW - zInset * 2, bevelEnabled: false, steps: 1, curveSegments: 1
        }));
        var base = new T3.Mesh(baseGeo, matWallSide);
        base.position.z = S2_Z0 + zInset;
        base.castShadow = true;
        base.receiveShadow = true;
        group.add(base);
      })();

      // 楼梯侧墙（两跑共用；v1216-1500：后退到 z=-2.94，直通天花板 H）
      /* ★ v1216-1530（用户手绘补墙截图）：侧墙原来只做到 x=-2.97（第二跑中段），
         第二跑靠右一段（x -2.97..+0.37）背后是空的，楼梯上方能直接看穿到天花后侧。
         用户把那段墙补进草图——这里把侧墙东端（SW_X1）直接延到第二跑顶端 /
         楼梯井东沿 x = ST2.wellX1（+0.37），仍是 0..H 通高、与西段同一平面（z=-2.94），
         从展厅侧看整面白墙一直顶到天花，楼梯井北壁在墙后（z=-2.86）不受影响。 */
      var SW_T = 0.16;
      var SW_X0 = -7.0, SW_X1 = ST2.wellX1;       // +0.37（原 -2.97）
      var SW_W = SW_X1 - SW_X0;
      var SW_Z = ST2.z0 - SW_T * 0.5;             // -2.94（南面 = ST2.z0 = -2.86）
      var swGeo = reg(new T3.BoxGeometry(SW_W, H, SW_T));
      var sw = new T3.Mesh(swGeo, matWallSide);
      sw.position.set((SW_X0 + SW_X1) * 0.5, H * 0.5, SW_Z);
      sw.castShadow = true;
      sw.receiveShadow = true;
      group.add(sw);

      /* ★ v1216-1550（用户：「楼梯旁边那个墙顶儿上有脏的黑灰色斑状是什么」）：
         原来是 stairWallAO() —— 一张 4.03×5.45m 的径向黑色渐变贴片（shadowTexShared，
         opacity 0.28）铺在整面楼梯侧墙上。径向贴图拉大后中心在墙面中上部结成一团
         黑灰色圆斑，看着像墙脏了/发霉。整体删除，侧墙保持纯白。 */
      // 楼梯底部收进一个白色体块（起步段下面这块实体，梯宽跟着 1.20m 走）
      var blkGeo = reg(new T3.BoxGeometry(0.92, 0.62, TW));
      var blk = new T3.Mesh(blkGeo, matWallSide);
      blk.position.set(-3.42, 0.31, stairZ);
      blk.castShadow = true;
      blk.receiveShadow = true;
      group.add(blk);

      // 楼梯下方接触阴影
      group.add(contactShadow(3.6, 2.4, 0.5).translateX(-4.7).translateZ(-1.0));
      group.add(contactShadow(3.4, 5.0, 0.42).translateX(PLCX).translateZ(PLCZ + 0.1));
      // 后退后的楼梯侧墙墙脚接触阴影
      group.add(contactShadow(SW_W + 0.2, 1.2, 0.40).translateX((SW_X0 + SW_X1) * 0.5).translateZ(ST2.z0 - 0.30));
      // v1216-1510：第二跑白色基座南侧的落地接触阴影（沿 z=-1.66 外沿一条）
      group.add(contactShadow(6.4, 0.9, 0.34).translateX((S2_X0 + S2_X1) * 0.5).translateZ(S2_Z1 + 0.42));
    })();

    /* ---------------- 3.12 右侧：客厅 ---------------- */

    /* v1216-1440：用户要求「右下角沙发 + 电视 + 电视周边装饰 位置对调」。
       做法：把右后角这一整块（地毯 / 沙发 / 茶几 / 白椅 / 悬浮电视体块 / 黑竖条窗 /
       黑色格栅 / 顶部收边 / 洗地灯 / 两盏客厅筒灯）整体按 z = 7.85 做镜像（z' = 15.7 - z）：
         格栅 10.85 → 4.85（靠右回墙一侧）、电视 8.0~10.0 → 5.7~7.7、竖条窗 7.59~7.85 → 7.85~8.11、
         地毯 6.55 → 9.15（6.775~11.525）、沙发 4.85~7.55 → 8.15~10.85（贵妃位移到北端 8.15~9.05）、
         茶几 5.62 → 10.08、白椅 8.42 → 7.28。
       x 不变；原区域 z 4.175~11.5 的南北两端对调后仍落在 4.2~11.5。 */
    (function lounge() {
      var MZ = 15.7;                       // 镜像轴 z = 7.85 → z' = 15.7 - z
      var qu = SEG;

      // 亚麻地毯（比地面亮一点，才读得出是"地毯"）
      // v1216-1450：沙发组整体往最右下角挪 0.50m（z 9.15 → 9.63），接近南墙：
      // 地毯 z 7.28~11.98（长 4.70，比原来短 5cm 以免压进南墙）
      if (decor.rug) {
        var RUG_Z = 9.63, RUG_L = 4.70;
        var rug = new T3.Mesh(reg(planeXZ(3.05, RUG_L)), matLinen);
        rug.position.set(5.32, 0.007, RUG_Z);
        rug.receiveShadow = true;
        group.add(rug);

        // 地毯边缘的细暗缝，让它“贴”在地上
        var rugEdge = new T3.Mesh(planeXZ(3.09, RUG_L + 0.04), new T3.MeshBasicMaterial({
          color: 0x2a2620, transparent: true, opacity: 0.22, depthWrite: false,
          polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
        }));
        rugEdge.position.set(5.32, 0.0045, RUG_Z);
        rugEdge.renderOrder = 1;
        group.add(rugEdge);
      }

      /* ---- 黑色皮质模块沙发：靠右墙，面朝 -X（v1216-1450 整组南移 0.5m：z 8.65~11.35，贵妃位在北端） ---- */
      if (decor.sofa) {
      var sofaX = 6.34;          // 座面中轴
      var SZ0 = MZ - 7.05, SZ1 = MZ - 4.35;   // 沙发在 z 方向的范围：8.65 ~ 11.35
      var SZC = (SZ0 + SZ1) / 2;

      // 内缩踢脚（让沙发像“浮起来”，又压得住）
      var plinth = new T3.Mesh(reg(roundedBox(0.86, 0.10, (SZ1 - SZ0) - 0.16, 0.012, 2)), matBlackMatte);
      plinth.position.set(sofaX + 0.03, 0.05, SZC);
      group.add(plinth);

      // 座体大块
      var baseH = 0.30;
      var base = new T3.Mesh(reg(roundedBox(0.99, baseH, SZ1 - SZ0, 0.055, qu)), matLeatherPlain);
      base.position.set(sofaX, 0.10 + baseH / 2, SZC);
      base.castShadow = true; base.receiveShadow = true;
      group.add(base);

      // 贵妃位（向 -X 伸出一块）—— 镜像后移到北端（SZ0 侧）
      var chW = 0.96, chD = 0.90;
      var chaise = new T3.Mesh(reg(roundedBox(chW, baseH, chD, 0.055, qu)), matLeatherPlain);
      chaise.position.set(sofaX - 0.92, 0.10 + baseH / 2, SZ0 + chD / 2);
      chaise.castShadow = true; chaise.receiveShadow = true;
      group.add(chaise);

      // 靠背板
      var back = new T3.Mesh(reg(roundedBox(0.24, 0.62, SZ1 - SZ0, 0.075, qu)), matLeatherPlain);
      back.position.set(sofaX + 0.375, 0.37, SZC);
      back.castShadow = true; back.receiveShadow = true;
      group.add(back);

      // 扶手（两端各一块，低矮方正）
      var armGeo = reg(roundedBox(0.99, 0.26, 0.26, 0.065, qu));
      var armA = new T3.Mesh(armGeo, matLeatherPlain);
      armA.position.set(sofaX, 0.43, SZ0 + 0.13);
      armA.castShadow = true; armA.receiveShadow = true;
      group.add(armA);
      var armB = new T3.Mesh(reg(roundedBox(0.99, 0.26, 0.26, 0.065, qu)), matLeatherPlain);
      armB.position.set(sofaX, 0.43, SZ1 - 0.13);
      armB.castShadow = true; armB.receiveShadow = true;
      group.add(armB);

      /* 垫子只留 1 条浅凹痕。之前每块垫子拆 3×2=6 个小鼓包、缝只有 6mm，
         整张沙发读作"巧克力格"——密度一高就不是软包了。
         无 CSG 的做法：两块主体留 1.2cm 缝，缝底用一块下沉 9mm 的薄板封住，
         缝就成"一条浅凹痕"而不是把垫子切断。块与块之间再留 1.5cm。 */
      function creasedCushion(w, h, d, r, mat) {
        var g = new T3.Group();
        var GW = 0.012;
        var hd = (d - GW) / 2;
        var geo = reg(roundedBox(w, h, hd, r, 2));
        var ca = new T3.Mesh(geo, mat);
        ca.position.set(0, 0, -(hd + GW) / 2);
        var cb = new T3.Mesh(geo, mat);
        cb.position.set(0, 0, (hd + GW) / 2);
        var bed = new T3.Mesh(reg(roundedBox(w - 0.035, h - 0.018, GW + 0.018, 0.004, 1)), mat);
        bed.position.set(0, -0.009, 0);
        var parts = [ca, cb, bed];
        for (var q = 0; q < parts.length; q++) {
          parts[q].castShadow = true;
          parts[q].receiveShadow = true;
          g.add(parts[q]);
        }
        return g;
      }

      // 3 块坐垫，每块 0.86 × 0.81（≈90×90 的目标尺度），块间 1.5cm 缝
      var QR = 0.052, SC_D = 0.805, SC_STEP = SC_D + 0.015;
      for (var ci = 0; ci < 3; ci++) {
        var cz = SZ1 - 0.40 - 0.26 - ci * SC_STEP;   // 镜像后：原 SZ0+0.66+ci*STEP → SZ1-0.66-ci*STEP
        var cu = creasedCushion(0.86, 0.17, SC_D, QR, matLeatherQuilt);
        cu.position.set(sofaX - 0.03, 0.10 + baseH + 0.085, cz);
        group.add(cu);
      }
      // 贵妃位坐垫
      var chCu = creasedCushion(chW - 0.10, 0.17, chD - 0.10, QR, matLeatherQuilt);
      chCu.position.set(sofaX - 0.92, 0.10 + baseH + 0.085, SZ0 + chD / 2);
      group.add(chCu);

      // 靠背软垫：本身就是独立的一块，不再做绗缝，只留 1 条浅凹痕
      for (var bi = 0; bi < 3; bi++) {
        var bz = SZ1 - 0.40 - 0.26 - bi * SC_STEP;
        var bp = creasedCushion(0.22, 0.34, 0.78, 0.030, matLeatherQuilt);
        bp.position.set(sofaX + 0.24, 0.60, bz);
        bp.rotation.z = 0.13;
        group.add(bp);
      }

      // 抱枕（镜像后靠南端 SZ1）
      var pilGeo = reg(roundedBox(0.15, 0.42, 0.42, 0.065, 2));
      var p1 = new T3.Mesh(pilGeo, matLeatherPlain);
      p1.position.set(sofaX + 0.13, 0.66, SZ1 - 0.95);
      p1.rotation.z = 0.22; p1.rotation.x = -0.12;
      p1.castShadow = true;
      group.add(p1);

      group.add(contactShadow(2.5, 3.6, 0.85).translateX(sofaX - 0.35).translateZ(SZC));
      }

      /* ---- 黑色大理石矮茶几 ---- */
      if (decor.coffeeTable) {
      var tableX = 4.90, tableZ = MZ - 5.12;   // v1216-1450 南移 0.5m：10.08 → 10.58
      var slab = new T3.Mesh(reg(roundedBox(0.98, 0.095, 1.46, 0.010, 2)), matMarble);
      slab.position.set(tableX, 0.315, tableZ);
      slab.castShadow = true;
      slab.receiveShadow = true;
      group.add(slab);

      var plinth2 = new T3.Mesh(reg(roundedBox(0.74, 0.275, 1.24, 0.006, 2)), matBlackMatte);
      plinth2.position.set(tableX, 0.135, tableZ);
      plinth2.castShadow = true;
      group.add(plinth2);

      group.add(contactShadow(1.9, 2.3, 0.78).translateX(tableX).translateZ(tableZ));
      }

      /* ---- 白色横向波纹休闲椅 ---- */
      if (decor.chair) {
      var chairX = 4.78, chairZ = MZ - 7.92;   // v1216-1450 南移 0.5m：7.28 → 7.78
      var chG = new T3.Group();
      chG.position.set(chairX, 0, chairZ);
      chG.rotation.y = -1.15;                  // 镜像后转角取反：朝东北（面向新位置的电视）
      chG.scale.setScalar(0.92);

      // 座垫（带 2 道横向压痕，做出"包裹"的层次）
      var seat2 = new T3.Mesh(reg(roundedBox(0.62, 0.15, 0.60, 0.062, qu)), matLeatherWhite);
      seat2.position.set(0, 0.385, 0.03);
      seat2.castShadow = true; seat2.receiveShadow = true;
      chG.add(seat2);
      for (var sg = 0; sg < 2; sg++) {
        var groove = new T3.Mesh(reg(new T3.BoxGeometry(0.58, 0.014, 0.010)), matLeatherShade);
        groove.position.set(0, 0.462, -0.05 + sg * 0.17);
        chG.add(groove);
      }

      /* 靠背：一个「连续的包覆壳体 + 13 条浅竖槽 + 2 道横向包裹带」。
         上一版是 12 片各自圆角的薄板、互相留 2mm 缝 —— 圆角一上就变成
         一排独立圆柱，读作白色梳齿／烤面包机。
         这一版反过来做：13 片宽 5.6cm 的板、按 4.8cm 的节距互相压 8mm，
         相邻两片的前表面差 6mm（一凸一凹交替）。
         于是"凸"的那片露出 4cm 宽、"凹"的那片只露出 8mm 深的槽底 ——
         正好是浅竖向凹槽（节距 4.8cm / 槽宽 8mm / 起伏 6mm），
         而且片与片之间有重叠、不可能透光，整体读作一件壳。
         背板再厚 6cm，把 13 片的尾部全部吃掉。 */
      var FL = 13, FPITCH = 0.048, FSW = 0.056, FBH = 0.60;
      var fluteGeo = reg(roundedBox(FSW, FBH, 0.105, 0.008, 2));
      for (var i = 0; i < FL; i++) {
        var fx = (i - 6) * FPITCH;                    // -0.288 … 0.288
        var ft = fx / 0.288;                          // -1 … 1
        // 两端向前包 1.8cm，并且法线跟着曲面转 → 读作"包起来"而不是一块平板
        var wrapZ = 0.018 * ft * ft;
        var ry = -Math.atan(0.125 * ft);
        var dz = (i % 2 === 0) ? 0 : -0.006;          // 交替 6mm 起伏 = 竖槽
        var f = new T3.Mesh(fluteGeo, matLeatherWhite);
        f.position.set(fx, 0.735, -0.2745 + wrapZ + dz);
        f.rotation.x = -0.12;
        f.rotation.y = ry;
        f.rotation.z = -fx * 0.22;
        f.castShadow = true;
        f.receiveShadow = true;
        chG.add(f);
      }
      // 壳体背板：把 13 片的尾部全部吃进去，侧向也不透光
      var shell = new T3.Mesh(reg(roundedBox(0.635, 0.62, 0.062, 0.018, 2)), matLeatherWhite);
      shell.position.set(0, 0.735, -0.292);
      shell.rotation.x = -0.12;
      shell.castShadow = true;
      shell.receiveShadow = true;
      chG.add(shell);

      // 2 道横向包裹带：只比壳体前面凸出 ~1cm，读作软包的分段，不是两条腰带
      for (var wb = 0; wb < 2; wb++) {
        var bandY = 0.560 + wb * 0.320;
        var band = new T3.Mesh(reg(roundedBox(0.655, 0.052, 0.115, 0.024, 2)), matLeatherWhite);
        band.position.set(0, bandY, -0.262);
        band.rotation.x = -0.12;
        band.castShadow = true;
        band.receiveShadow = true;
        chG.add(band);
      }

      // 细钢管腿 + 横撑
      var lg = reg(new T3.CylinderGeometry(0.0115, 0.0115, 0.30, 8, 1));
      var legPos = [[-0.25, 0.25], [0.25, 0.25], [-0.25, -0.24], [0.25, -0.24]];
      for (var j = 0; j < 4; j++) {
        var lgM = new T3.Mesh(lg, matChrome);
        lgM.position.set(legPos[j][0], 0.155, legPos[j][1]);
        lgM.castShadow = true;
        chG.add(lgM);
      }
      var tubeGeo = reg(new T3.CylinderGeometry(0.0095, 0.0095, 0.50, 8, 1));
      var tubeA = new T3.Mesh(tubeGeo, matChrome);
      tubeA.rotation.z = Math.PI / 2;
      tubeA.position.set(0, 0.065, 0.25);
      chG.add(tubeA);
      var tubeB = new T3.Mesh(tubeGeo, matChrome);
      tubeB.rotation.z = Math.PI / 2;
      tubeB.position.set(0, 0.065, -0.24);
      chG.add(tubeB);

      group.add(chG);
      group.add(contactShadow(1.0, 1.0, 0.70).translateX(chairX).translateZ(chairZ));
      }

      /* ---------------------------------------------------------------
       * 照片 7 的"一眼认房子"三件套。比沙发缝线重要得多：
       *   ① 悬浮白色电视体块（四周暗缝 + 正面深色凹屏）
       *   ② 右侧黑色竖向格栅墙
       *   ③ TV 体块左侧的黑竖条窗（通高窄槽）
       * 外加通高的白色大墙 + 顶部收边，把双高关系交代清楚。
       * --------------------------------------------------------------- */

      var WX = X1;              // 右墙内表面 x = 7

      /* ① 悬浮白色电视体块
         照片 7 里它是：厚约 22cm、整体离墙 8cm 悬空、正面屏幕凹进去约 4cm、
         屏幕近黑、四周 1cm 暗缝。之前是 30cm 厚 + 贴墙 + 屏幕直接贴在正面上，
         所以整块读作"墙上挂了一块白板"。 */
      var tv = { z0: MZ - 10.00, z1: MZ - 8.00, y0: 0.80, y1: 2.30, d: 0.22, gap: 0.08 };  // 镜像：8.0~10.0 → 5.7~7.7
      var tvCz = (tv.z0 + tv.z1) / 2;
      var tvCy = (tv.y0 + tv.y1) / 2;
      var tvD = tv.y1 - tv.y0;       // 1.50
      var tvW = tv.z1 - tv.z0;       // 2.00
      var tvBack = WX - tv.gap;      // 6.92 背面
      var tvFront = tvBack - tv.d;   // 6.70 正面
      var RECESS = 0.04;             // 屏幕凹进去 4cm
      var SCR_W = 1.94, SCR_H = 1.30;

      var tvMat = cementMat(cvWall, 1.2, 0.9, cvRoughCement, 0.92, 0xf7f4ee);
      tvMat.envMapIntensity = 0.30;  // 之前 1.05 让体块自己发亮，读作发光灯箱
      disposables.mat.push(tvMat);

      // 主体：厚 22 - 4 = 18cm，正面就是屏幕所在的凹底
      var tvBodyD = tv.d - RECESS;
      var tvMesh = new T3.Mesh(reg(new T3.BoxGeometry(tvBodyD, tvD, tvW)), tvMat);
      tvMesh.position.set(tvFront + RECESS + tvBodyD / 2, tvCy, tvCz);
      tvMesh.castShadow = true;
      tvMesh.receiveShadow = true;
      group.add(tvMesh);

      // 前面 4cm 的框：上下左右四条，围出真正的凹口（凹口内壁就是这几条的侧面）
      (function tvFrame() {
        var fTopH = (tvD - SCR_H) / 2;      // 0.25
        var fSideW = (tvW - SCR_W) / 2;     // 0.16
        var bandT = reg(new T3.BoxGeometry(RECESS, fTopH, tvW));
        var bandS = reg(new T3.BoxGeometry(RECESS, SCR_H, fSideW));
        var b1 = new T3.Mesh(bandT, tvMat);
        b1.position.set(tvFront + RECESS / 2, tv.y1 - fTopH / 2, tvCz);
        var b2 = new T3.Mesh(bandT, tvMat);
        b2.position.set(tvFront + RECESS / 2, tv.y0 + fTopH / 2, tvCz);
        var b3 = new T3.Mesh(bandS, tvMat);
        b3.position.set(tvFront + RECESS / 2, tvCy, tv.z0 + fSideW / 2);
        var b4 = new T3.Mesh(bandS, tvMat);
        b4.position.set(tvFront + RECESS / 2, tvCy, tv.z1 - fSideW / 2);
        var fs = [b1, b2, b3, b4];
        for (var q = 0; q < fs.length; q++) {
          fs[q].castShadow = true;
          fs[q].receiveShadow = true;
          group.add(fs[q]);
        }
      })();

      // 屏幕四周 1cm 暗缝：靠"底片比屏幕大 2cm"实现，不用额外几何
      var seamMat = new T3.MeshStandardMaterial({
        color: 0x080807, roughness: 0.92, metalness: 0.0, envMapIntensity: 0.0
      });
      var seamPlane = new T3.Mesh(reg(new T3.PlaneGeometry(SCR_W + 0.020, SCR_H + 0.020)), seamMat);
      seamPlane.position.set(tvFront + RECESS - 0.0015, tvCy, tvCz);
      seamPlane.rotation.y = -Math.PI / 2;
      group.add(seamPlane);
      disposables.mat.push(seamMat);

      var screenMat = new T3.MeshStandardMaterial({
        color: 0x121212, roughness: 0.26, metalness: 0.0, envMapIntensity: 0.34
      });
      var screen = new T3.Mesh(reg(new T3.PlaneGeometry(SCR_W - 0.004, SCR_H - 0.004)), screenMat);
      screen.position.set(tvFront + RECESS - 0.0035, tvCy, tvCz);
      screen.rotation.y = -Math.PI / 2;
      group.add(screen);
      disposables.mat.push(screenMat);


      // 离墙 8cm 那道缝必须暗下去，否则"悬空"读不出来
      (function tvWallShadow() {
        var m = new T3.MeshBasicMaterial({
          map: shadowTexShared, transparent: true, opacity: 0.72, depthWrite: false,
          color: 0x000000,
          polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
        });
        var mesh = new T3.Mesh(new T3.PlaneGeometry(tvW + 0.42, tvD + 0.42), m);
        mesh.position.set(WX - 0.005, tvCy, tvCz);
        mesh.rotation.y = -Math.PI / 2;
        mesh.renderOrder = 1;
        group.add(mesh);
      })();
      // 落地阴影：证明体块悬在空中
      group.add(contactShadow(tvW + 0.30, 0.80, 0.60)
        .translateX(WX - 0.42).translateZ(tvCz));

      /* ③ 黑竖条窗：真窗洞。墙在 3.7 里已经开好口子，
         这里把 6cm 进深的窗井补上：凹底近黑、内壁吃一点环境光、边缘 3mm 亮边。 */
      (function slotWindow() {
        var slCz = (SLOT.z0 + SLOT.z1) / 2;
        var slCy = (SLOT.y0 + SLOT.y1) / 2;
        var slW = SLOT.z1 - SLOT.z0;      // 0.26
        var slH = SLOT.y1 - SLOT.y0;      // 3.30
        var DP = SLOT.d;

        // 凹底：用一张"上亮下暗、两侧压黑"的反照率贴图，
        // 加上 env 让它昼夜自动跟着走（不能挂 MeshBasic，否则夜里整个洞发灰）
        var backMat = new T3.MeshStandardMaterial({
          map: texDecal(cvSlotBack),
          roughness: 0.96, metalness: 0.0, envMapIntensity: 0.62
        });
        var back = new T3.Mesh(reg(new T3.PlaneGeometry(slW, slH)), backMat);
        back.position.set(X1 + DP - 0.002, slCy, slCz);
        back.rotation.y = -Math.PI / 2;
        group.add(back);
        disposables.mat.push(backMat);

        // 内壁：浅灰 + env，读作"洞里有光但不亮"; 夜里 env 掉了它自然沉下去
        var wellMat = new T3.MeshStandardMaterial({
          color: 0xa9a08e, roughness: 0.94, metalness: 0.0, envMapIntensity: 0.78
        });
        disposables.mat.push(wellMat);
        var gz = reg(new T3.PlaneGeometry(DP, slH));
        var rl = new T3.Mesh(gz, wellMat);
        rl.position.set(X1 + DP / 2, slCy, SLOT.z0 - 0.0005);
        group.add(rl);
        var rr = new T3.Mesh(gz, wellMat);
        rr.position.set(X1 + DP / 2, slCy, SLOT.z1 + 0.0005);
        rr.rotation.y = Math.PI;
        group.add(rr);
        var gy = reg(new T3.PlaneGeometry(DP, slW));
        var rt = new T3.Mesh(gy, wellMat);
        rt.position.set(X1 + DP / 2, SLOT.y1 + 0.0005, slCz);
        rt.rotation.x = Math.PI / 2;
        group.add(rt);
        var rb = new T3.Mesh(gy, wellMat);
        rb.position.set(X1 + DP / 2, SLOT.y0 - 0.0005, slCz);
        rb.rotation.x = -Math.PI / 2;
        group.add(rb);

        // 洞口边缘 3mm 亮边（墙板切口的高光）：3mm 才像"切出来的边"，
        // 亮一点点就够 —— 比墙更白、env 更高，所以是"受光的切口"而不是白条
        var slotEdgeMat = new T3.MeshStandardMaterial({
          color: 0xfdf6e6, roughness: 0.55, metalness: 0.0, envMapIntensity: 0.80
        });
        disposables.mat.push(slotEdgeMat);
        var edgeGeo = reg(new T3.PlaneGeometry(0.003, slH));
        var e1 = new T3.Mesh(edgeGeo, slotEdgeMat);
        e1.position.set(X1 - 0.0015, slCy, SLOT.z0 + 0.0015);
        e1.rotation.y = -Math.PI / 2;
        group.add(e1);
        var e2 = new T3.Mesh(edgeGeo, slotEdgeMat);
        e2.position.set(X1 - 0.0015, slCy, SLOT.z1 - 0.0015);
        e2.rotation.y = -Math.PI / 2;
        group.add(e2);
      })();

      /* ② 右侧黑色竖向格栅墙
         ★ 之前是 5cm 薄板贴在白墙上，两个面几乎在同一个平面里，
           读作"两块板子拼的"。现在做 16cm 厚：白墙 → 一道暗缝 → 格栅
           的侧面返面（能看到格栅自己的厚度）→ 正面。侧返面靠格栅的
           侧面自己给（matRibs 各向同性，侧面同样是黑的），
           再在墙上补一层柔影把"离开墙面"这件事交代清楚。 */
      var GR_D = 0.16;
      var grille = new T3.Mesh(reg(new T3.BoxGeometry(GR_D, 4.20, 1.30)), matRibs);
      grille.position.set(WX - GR_D / 2, 2.10, MZ - 10.85);   // 镜像：10.85 → 4.85（靠右回墙一侧）
      grille.castShadow = true;
      grille.receiveShadow = true;
      group.add(grille);

      // 格栅与白墙之间的柔影（贴在墙上，比格栅四周各大 3cm）
      (function grilleAO() {
        var m = new T3.MeshBasicMaterial({
          map: shadowTexShared, transparent: true, opacity: 0.68, depthWrite: false,
          color: 0x000000,
          polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
        });
        var mesh = new T3.Mesh(new T3.PlaneGeometry(1.72, 4.72), m);
        mesh.position.set(WX - 0.004, 2.10, MZ - 10.85);
        mesh.rotation.y = -Math.PI / 2;
        mesh.renderOrder = 1;
        group.add(mesh);
      })();
      // 格栅落地处压一道 1cm 的暗缝（否则底部像悬空）
      (function grilleFoot() {
        var m = new T3.Mesh(reg(new T3.BoxGeometry(GR_D + 0.02, 0.012, 1.32)), matSeam);
        m.position.set(WX - GR_D / 2, 0.006, MZ - 10.85);
        group.add(m);
      })();

      // 通高白墙的顶部收边（双高关系要交代）
      var capTrim = new T3.Mesh(reg(new T3.BoxGeometry(0.03, 0.045, 6.2)), matSeam);
      capTrim.position.set(WX - 0.014, 4.30, MZ - 9.0);   // 镜像：9.0 → 6.7（z 3.6~9.8）
      group.add(capTrim);
      group.add(wallBaseShadow(6.2, 0.34, WX - 0.020, 4.30 - 0.19, MZ - 9.0, -Math.PI / 2, 0.30));

      // 电视体块下方地面的一点洗地光（不然墙脚一片死平）
      ledBand(2.6, 0.72, WX - 0.62, MZ - 9.00, 0.09, Math.PI / 2);
    })();


    /* ---------------- 3.13 后方：画廊厅 ---------------- */

    (function gallery() {
      function qu0() { return quality === 'low' ? 2 : 3; }

      /* ---- 示例陈设：全部可关（默认全关） ----
         用户要的是干净的建筑空间，自己往上挂作品。所以这里每一件都包在
         if (decor.xxx) 里，连它自己的 contactShadow / 投影贴片一起包 ——
         只关物件不关影子，会在墙上或地上留一块"幽灵影子"，比留着更假。
         anchors / wallHits 与陈设无关，永远在（见 3.17）。 */

      // 巨型黑色椭圆装置（墙上的一件"作品"，默认不挂）
      if (decor.wallOval) {
        var ovalGeo = reg(new T3.SphereGeometry(1, 44, 30));
        var oval = new T3.Mesh(ovalGeo, matBlackMatte);
        oval.scale.set(1.38, 1.88, 0.105);
        oval.position.set(-4.75, 2.30, Z0 + 0.13);
        oval.castShadow = true;
        oval.receiveShadow = true;
        group.add(oval);

        // 椭圆投在墙上的柔和暗影（偏移到右下方）
        (function ovalShadow() {
          var m = new T3.MeshBasicMaterial({
            map: shadowTexShared,
            transparent: true,
            opacity: 0.42,
            depthWrite: false,
            color: 0x000000,
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -2
          });
          var mesh = new T3.Mesh(new T3.PlaneGeometry(4.6, 5.6), m);
          mesh.position.set(-5.15, 1.82, Z0 + 0.006);
          mesh.renderOrder = 1;
          group.add(mesh);
        })();
      }

      // 黄麻地毯（默认关：家具撤掉之后空屋里一张地毯读作"忘了收拾"）
      if (decor.rugGallery) {
        var jr = new T3.Mesh(reg(planeXZ(4.6, 3.6)), matJute);
        jr.position.set(-1.0, 0.007, -4.3);
        jr.receiveShadow = true;
        group.add(jr);
      }

      // 原木长桌（厚腿）+ 横撑 + 落地接触阴影
      if (decor.woodTable) {
        var tTop = new T3.Mesh(reg(roundedBox(2.35, 0.09, 0.95, 0.035, qu0())), matWalnut);
        tTop.position.set(-1.0, 0.75, -4.3);
        tTop.castShadow = true;
        tTop.receiveShadow = true;
        group.add(tTop);

        var legG = reg(roundedBox(0.12, 0.71, 0.12, 0.012, 2));
        var tLegs = [[-0.85, -0.32], [0.85, -0.32], [-0.85, 0.32], [0.85, 0.32]];
        for (var i = 0; i < 4; i++) {
          var lgm = new T3.Mesh(legG, matWalnut);
          lgm.position.set(-1.0 + tLegs[i][0], 0.355, -4.3 + tLegs[i][1]);
          lgm.castShadow = true;
          group.add(lgm);
        }
        // 横撑
        var strG = reg(roundedBox(1.62, 0.07, 0.09, 0.01, 2));
        var str = new T3.Mesh(strG, matWalnut);
        str.position.set(-1.0, 0.20, -4.3);
        str.castShadow = true;
        group.add(str);

        group.add(contactShadow(3.2, 2.2, 0.46).translateX(-1.0).translateZ(-4.3));
      }

      // 木块凳 ×2
      if (decor.stools) {
        var stoolG = reg(roundedBox(0.42, 0.46, 0.42, 0.03, 2));
        var s1 = new T3.Mesh(stoolG, matOak);
        s1.position.set(-2.30, 0.23, -3.92);
        s1.rotation.y = 0.32;
        s1.castShadow = true; s1.receiveShadow = true;
        group.add(s1);

        var s2 = new T3.Mesh(reg(roundedBox(0.40, 0.44, 0.40, 0.03, 2)), matOak);
        s2.position.set(0.28, 0.22, -4.62);
        s2.rotation.y = -0.5;
        s2.castShadow = true; s2.receiveShadow = true;
        group.add(s2);
      }

      // 靠左墙的木饰面边台（台面 + 黑色竖格栅柜体 + 接触阴影）
      if (decor.sideboard) {
        var conTop = new T3.Mesh(reg(roundedBox(0.44, 0.08, 1.9, 0.02, 2)), matWalnut);
        conTop.position.set(-6.70, 0.78, -5.4);
        conTop.castShadow = true;
        group.add(conTop);

        var conBody = new T3.Mesh(reg(new T3.BoxGeometry(0.42, 0.42, 1.86)), matRibs);
        conBody.position.set(-6.70, 0.53, -5.4);
        conBody.castShadow = true;
        conBody.receiveShadow = true;
        group.add(conBody);

        group.add(contactShadow(1.4, 2.6, 0.34).translateX(-6.6).translateZ(-5.4));
      }

      // v1216-1450：原后墙(z=Z0)的黑色钢框门洞已按用户要求移除 → 新门见 3.13b（右墙浅色门）。
    })();

    /* ---------------- 3.13b 右墙浅色门（v1216-1450） ----------------
       用户：把俯视图上方（后外墙）那个黑门去掉，挪到右墙红标区域
       （截图上红条 ≈ z -6.3..-4.2），并换成一樘浅色（白灰白）、好看一点的门。
       做法：在右墙内表面 x=X1 上做一樘现代「平板双开门 + 浅暖灰门套」——
         · 门套：左右门樘 + 上槛，暖浅灰（0xbfbab2 一档），出墙 8.5cm，
           在顶视图里压出一条浅灰门框条，能从墙带里读出来；
         · 门扇：奶白灰哑光平板双开门（总宽 1.80 × 高 2.46m，厚 4.8cm），
           中间 1cm 门缝 + 每扇两道浅竖槽；四周 2.2cm 退缝后是暗底，
           近看有"门扇嵌在门套里"的进深；
         · 拉手：中缝两侧各一根细长拉丝金属竖杆 + 圆形支座（高 0.95m）；
         · 位置：门中心 z = -5.28（投影到顶视图正好落在红标段内）。 */
    (function rightDoor() {
      var WX = X1;                          // 右墙内表面 x = 7（门朝 -X 面向室内）
      var DC = -5.28;                       // 门中心 z（顶视投影落在红标区中心）
      var LW = 1.80, LH = 2.46;             // 门扇总宽 / 高
      var LT = 0.048;                       // 门扇厚
      var SEAM = 0.010;                     // 双扇中缝
      var GAP = 0.022;                      // 门扇与门套内口之间的退缝
      var FR = 0.080, FD = 0.085;           // 门套宽 / 出墙厚度
      var LZ0 = DC - LW / 2, LZ1 = DC + LW / 2;          // -6.18 .. -4.38
      var IZ0 = LZ0 - GAP, IZ1 = LZ1 + GAP;              // 门套内口 -6.202 .. -4.358
      var ITOP = LH + 0.015 + GAP;                       // 门套内口上沿 2.457

      var matDoorLeaf = new T3.MeshStandardMaterial({
        color: 0xf3f1ec, roughness: 0.56, metalness: 0.0, envMapIntensity: 0.55,
        emissive: new T3.Color(0xfffaf3), emissiveIntensity: 0.150
      });
      var matDoorFrame = new T3.MeshStandardMaterial({
        color: 0xb6b1a9, roughness: 0.80, metalness: 0.0, envMapIntensity: 0.34
      });
      var matDoorShadow = new T3.MeshStandardMaterial({
        color: 0x2b2723, roughness: 0.96, metalness: 0.0, envMapIntensity: 0.08
      });
      var matDoorGroove = new T3.MeshStandardMaterial({
        color: 0xa9a49c, roughness: 0.88, metalness: 0.0, envMapIntensity: 0.18
      });
      var matDoorHandle = new T3.MeshStandardMaterial({
        color: 0xb2afa9, roughness: 0.24, metalness: 0.92, envMapIntensity: 1.00
      });
      disposables.mat.push(matDoorLeaf, matDoorFrame, matDoorShadow, matDoorGroove, matDoorHandle);

      function dbox(w, h, d, x, y, z, mat) {
        var m = new T3.Mesh(reg(new T3.BoxGeometry(w, h, d)), mat);
        m.position.set(x, y, z);
        m.castShadow = true;
        m.receiveShadow = true;
        group.add(m);
        return m;
      }

      // ① 退缝后面的暗底（贴在墙面内侧 1.5mm）
      var back = new T3.Mesh(reg(new T3.PlaneGeometry(IZ1 - IZ0 + 0.006, ITOP + 0.006)), matDoorShadow);
      back.position.set(WX - 0.0015, ITOP / 2, DC);
      back.rotation.y = -Math.PI / 2;
      group.add(back);

      // ② 浅暖灰门套：左樘 / 右樘 / 上槛（出墙 8.5cm）
      var fxc = WX - FD / 2;
      dbox(FD, ITOP + FR, FR, fxc, (ITOP + FR) / 2, IZ0 - FR / 2, matDoorFrame);
      dbox(FD, ITOP + FR, FR, fxc, (ITOP + FR) / 2, IZ1 + FR / 2, matDoorFrame);
      dbox(FD, FR, IZ1 - IZ0, fxc, ITOP + FR / 2, DC, matDoorFrame);

      // ③ 奶白灰双开门扇（退在门套内 3.7cm：门扇前脸 x = WX - 0.058）
      var LX = WX - 0.013 - LT / 2;         // 门扇中心 x（背距墙 1.3cm）
      var LF = WX - 0.013 - LT;             // 门扇前脸 x = 6.939
      var leafW = (LW - SEAM) / 2;          // 0.895
      var lczL = LZ0 + leafW / 2, lczR = LZ1 - leafW / 2;
      var LCY = 0.015 + LH / 2;             // 1.225
      dbox(LT, LH, leafW, LX, LCY, lczL, matDoorLeaf);
      dbox(LT, LH, leafW, LX, LCY, lczR, matDoorLeaf);

      // 每扇两道浅竖槽（贴在前脸上，深一档的灰，读作平板门的竖向分缝）
      var GRZ = 0.190;
      [lczL, lczR].forEach(function (lcz) {
        [-GRZ, GRZ].forEach(function (off) {
          dbox(0.0045, 2.06, 0.011, LF - 0.001, 1.31, lcz + off, matDoorGroove);
        });
      });

      // 中缝暗线（贴在门扇后面，从 1cm 中缝里透出来）
      var seamLine = new T3.Mesh(reg(new T3.PlaneGeometry(SEAM + 0.004, LH - 0.016)), matDoorShadow);
      seamLine.position.set(LF + LT - 0.004, LCY, DC);
      seamLine.rotation.y = -Math.PI / 2;
      group.add(seamLine);

      // ④ 拉丝金属长拉手：中缝两侧各一根（竖杆 + 上下支座）
      var HZ = 0.075, HY0 = 0.62, HY1 = 1.58;
      var hx = LF - 0.042;
      [-HZ, HZ].forEach(function (dz) {
        var hz = DC + dz;
        var bar = new T3.Mesh(reg(new T3.CylinderGeometry(0.0125, 0.0125, HY1 - HY0 + 0.12, 12, 1)), matDoorHandle);
        bar.position.set(hx, (HY0 + HY1) / 2, hz);
        bar.castShadow = true;
        group.add(bar);
        [HY0, HY1].forEach(function (hy) {
          var st = new T3.Mesh(reg(new T3.CylinderGeometry(0.0085, 0.0085, 0.036, 10, 1)), matDoorHandle);
          st.rotation.z = Math.PI / 2;
          st.position.set(hx + 0.018, hy, hz);
          group.add(st);
        });
      });
    })();

    /* ---------------- 3.14 灯光 ---------------- */

    var hemi = new T3.HemisphereLight(0xfff8ee, 0xd6c2a6, 0.115);
    group.add(hemi);

    var key = new T3.DirectionalLight(0xffe9c6, 0.15);
    // 从正前上方近乎垂直地打下来：主展墙正面被"迎面"照亮，回墙/楼梯的投影落到墙背后，
    // 不会再在主展墙上拉出一条斜向硬边（那正是之前 gallery 左墙三角硬阴影的来源）。
    key.position.set(0.45, 11.0, 12.8);
    key.target.position.set(-0.4, 0.6, -2.0);
    key.castShadow = false;   // v1216-1595：关掉定向光投影，避免墙面上出现斜向暗影（家具/楼梯落地影仍由地面贴片承担）
    key.shadow.mapSize.set(quality === 'low' ? 1024 : 2048, quality === 'low' ? 1024 : 2048);
    key.shadow.camera.left = -10;
    key.shadow.camera.right = 10;
    key.shadow.camera.top = 14;
    key.shadow.camera.bottom = -14;
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 40;
    key.shadow.bias = -0.0006;
    if ('normalBias' in key.shadow) { key.shadow.normalBias = 0.022; }
    key.shadow.radius = 8;   // P0-1：3 太硬，gallery 机位左墙上那道三角硬边就是它打的；8 之后融进接触阴影
    key.shadow.camera.updateProjectionMatrix();   // ★ 必须：否则包围盒不生效，全场没有投影
    group.add(key);
    group.add(key.target);

    // 前侧补光（模拟大进深里的漫反射）
    var fill = new T3.DirectionalLight(0xffeedd, 0.05);
    fill.position.set(6.0, 7.0, 10.0);
    fill.target.position.set(0, 1.2, 0);
    group.add(fill);
    group.add(fill.target);

    // 左右侧墙的补光（从对面斜打过来，只点亮对应朝向的墙面）
    var fillR = new T3.DirectionalLight(0xfff2e2, 1.05);   // v1216-1595：0.70→1.05（右墙均亮）
    fillR.position.set(-8.5, 5.4, 5.0);
    fillR.target.position.set(7, 1.9, 6.2);
    group.add(fillR);
    group.add(fillR.target);

    var fillL = new T3.DirectionalLight(0xfff2e2, 0.85);   // v1216-1595：0.46→0.85（左墙均亮）
    fillL.position.set(8.5, 5.4, 5.0);
    fillL.target.position.set(-7, 1.9, 6.2);
    group.add(fillL);
    group.add(fillL.target);

    // 前场“反射光”：主要用来把主展墙洗亮（没有 GI，只能手动补）
    // 放得很低很远：掠射打亮墙面，几乎不落到地面/家具顶面，避免把黑沙发洗灰
    // ★ 奶白墙这一轮把它从 0.24 提到 0.46：墙面要读作"奶白"而不是"浅驼"，
    //   靠的就是这一盏。它掠射，抬亮度几乎只落在墙面，地面/沙发不会被洗灰。
    var bounce = new T3.DirectionalLight(0xfff8ee, 1.10);   // v1216-1530：0.80→1.10，补回 artSpot 压低后的墙面亮度
    bounce.position.set(WALL_DX, 2.55, 12.5);
    bounce.target.position.set(WALL_DX, 1.85, 0);
    group.add(bounce);
    group.add(bounce.target);

    /* ★ v1216-1595：朝 -Z 的墙面补光（前墙内侧、楼梯侧墙背面、主墙背面）——
       原来这些面只在环境光下，比正面墙暗一截；加一盏无阴影平行光从后场往前打，均匀洗亮。 */
    var southWash = new T3.DirectionalLight(0xfff2e2, 0.60);
    southWash.position.set(0, 4.5, -11);
    southWash.target.position.set(0, 1.5, 5);
    group.add(southWash);
    group.add(southWash.target);

    // 地面反弹光：只作用于朝下的面（天花），物理上等价于地面反射
    var ceilFill = new T3.DirectionalLight(0xffe6c2, 0.30);
    ceilFill.position.set(0, -6, 0);
    ceilFill.target.position.set(0, 10, 0);
    group.add(ceilFill);
    group.add(ceilFill.target);

    // 主展墙洗墙（两盏不带阴影的 spot，做出画廊那种由亮到暗的渐变）
    /* v1216-1430：这两盏 + 墙顶 1 个 ledLight 跟着 L 墙走 → 挂到 wallGroup
       （灯位/朝向仍按墙局部 z=0 写；墙整体 +Z 平移后洗的仍是这面墙的正面）。 */
    function artSpot(x, ty) {
      /* ★ v1216-1530：强度 0.82 → 0.16。r128 的 spot 不投影，这两盏从正面 y=4.95、z=2.35 打向墙脚，
         锥体下半必然落到主墙前的地面上，在奶白地面照出一片 180→222 的亮斑（用户说的
         "L 墙地面颜色不一致、不像光斑"）。墙面本身已经被 bounce + fill + 发光抬到 222 左右，
         射灯基本不再贡献亮度：压到 0.16 后墙面实测均值 222.7→222.7（不变），地面亮斑基本消失。 */
      var s = new T3.SpotLight(0xffe4bd, 0.16, 17, 0.66, 0.72, 2);
      s.position.set(x, 4.95, 2.35);
      /* ★ v1216-1530：灯挂在 wallGroup 下，x 是墙局部坐标（墙中心=0），不能再加 WALL_DX；
         目标 x 按 0.42 收拢（墙缩短后两盏灯仍均匀洗在墙面上） */
      s.target.position.set(x * 0.42, ty, 0);
      wallGroup.add(s);
      wallGroup.add(s.target);
      return s;
    }
    var spotOff = Math.min(2.1, ART_W * 0.31);
    var spotA = artSpot(-spotOff, 1.75);
    var spotB = artSpot(spotOff, 1.75);

    // 画廊厅远景洗墙：前场的灯照不到 z=-8（物理上是对的），但画面上那面墙
    // 现在是一片平滑灰卡纸。用一盏窄角 spot 给一道从亮到暗的渐变。
    // ★ 位置必须在主展墙之后（z<0）。放在 z=3.6 时它的锥体会直接穿过主展墙，
    //   把墙照到 233 —— 上一版"墙一直发白"的真正原因。
    var backWash = new T3.SpotLight(0xffe6c4, 1.34, 30, 0.70, 0.99, 0.85);
    backWash.position.set(-0.8, 4.70, -2.40);
    backWash.target.position.set(-1.45, 1.80, -7.90);
    group.add(backWash);
    group.add(backWash.target);

    // LED 灯带的“实体光源”（3~5 个，暖色、短距离、decay 2）
    var ledLights = [];
    function ledLight(x, y, z, intensity, toWall) {
      var l = new T3.PointLight(0xffd49a, intensity, 3.2, 2.0);
      l.position.set(x, y, z);
      (toWall ? wallGroup : group).add(l);
      ledLights.push({ light: l, day: intensity, night: intensity * 5.5 });
      return l;
    }
    // 楼梯厅：平台前沿 2 个 + 踏板 1 个 + 基座 1 个
    // 强度必须很小：这些灯离地只有 0.3~0.4m，按平方衰减会把白地面直接烧穿
    // 这几盏离地只有 0.2~0.4m，在抛光面上会拉出三四条又硬又亮的竖向高光，
    // 读作"地上立着白色灯管"。整体减半，只留"地面被灯带染暖"的那一层。
    // ★ 地面换成 roughness 0.26 的抛光面之后，这几盏贴近地面的点光源
    //   在台阶前的地面上拉出 4~5 团很硬的白色高光（读作"地上一排射灯"）。
    //   强度再减半、位置再抬高 6~10cm，高光才散成一小片柔光。
    ledLight(PLCX + 0.9, PL.y + 0.02, PL.z1 + 0.14, 0.018);
    ledLight(PLCX - 0.9, PL.y + 0.02, PL.z1 + 0.14, 0.018);
    ledLight(-4.85, PL.y + 0.62, -0.62, 0.030);
    ledLight(PLCX, 0.30, PL.z1 + 0.34, 0.022);
    // 展墙顶部 1 个（上打光）—— 跟 L 墙一起平移
    ledLight(0, ART_H + 0.30, -0.55, 0.16, true);

    // 客厅的两盏筒灯：白天几乎不参与，夜里才亮（否则夜里客厅一片死黑）
    // 白天给一点点（真正的筒灯光），不是 0 —— 否则客厅靠两盏黑家具把均值拉到 108
    var loungeLightA = new T3.PointLight(0xffe5c2, 1.08, 8.4, 2.0);
    loungeLightA.position.set(5.35, 5.15, 15.7 - 6.5);    // 跟着客厅镜像：6.5 → 9.2
    group.add(loungeLightA);
    var loungeLightB = new T3.PointLight(0xffe5c2, 0.82, 8.4, 2.0);
    loungeLightB.position.set(4.05, 5.15, 15.7 - 8.8);    // 8.8 → 6.9
    group.add(loungeLightB);

    /* ---------------- 3.15 IBL 环境贴图（PMREM） ---------------- */
    var pmrem = null;
    var envRT = null;
    if (renderer && T3.PMREMGenerator) {
      var envCanvas = paintEnvMap(quality === 'low' ? 512 : 1024);
      var envTex = new T3.CanvasTexture(envCanvas);
      envTex.mapping = T3.EquirectangularReflectionMapping;
      envTex.encoding = T3.sRGBEncoding;
      envTex.needsUpdate = true;
      pmrem = new T3.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();
      envRT = pmrem.fromEquirectangular(envTex);
      scene.environment = envRT.texture;
      envTex.dispose();
      pmrem.dispose();
      pmrem = null;
    }

    /* ---------------- 3.16 wallHits（契约：与老站完全一致） ---------------- */

    var wallHits = [];

    // 主墙（side: 'left'）
    var lhGeo = new T3.PlaneGeometry(ART_W, ART_H);
    var lhMat = new T3.MeshBasicMaterial({ visible: false });
    var lh = new T3.Mesh(lhGeo, lhMat);
    lh.position.set(0, ART_H / 2, 0.005);
    lh.userData = { side: 'left' };
    wallGroup.add(lh);          // 拾取面跟 L 墙一起平移（世界坐标 = 局部 + WALL_DZ）
    wallHits.push(lh);
    disposables.geo.push(lhGeo);
    disposables.mat.push(lhMat);

    // 右墙（side: 'right'）—— 位于 x = ART_W/2 - 0.005，朝 -X
    var rhGeo = new T3.PlaneGeometry(RET_W, ART_H);
    var rhMat = new T3.MeshBasicMaterial({ visible: false });
    var rh = new T3.Mesh(rhGeo, rhMat);
    rh.rotation.y = -Math.PI / 2;
    rh.position.set(HW - 0.005, ART_H / 2, RET_W / 2);
    rh.userData = { side: 'right' };
    wallGroup.add(rh);
    wallHits.push(rh);
    disposables.geo.push(rhGeo);
    disposables.mat.push(rhMat);

    /* U 型左墙（side: 'u-left'）—— 严格照老站第三个拾取面：
          PlaneGeometry(depth, ART_H)
          position (-W/2 + 0.005, ART_H/2, depth/2)
          rotation.y = +PI/2                            → 法线 +X，朝向房间内侧
          userData.wLeftM = depth                        → 站点按 wLeftM 折算 xCm
       没有左返墙时**不建**，wallHits 长度回到 2，和老站在非 U 型下一致。 */
    if (LRET) {
      var lh2Geo = new T3.PlaneGeometry(LRET.depth, ART_H);
      var lh2Mat = new T3.MeshBasicMaterial({ visible: false });
      var lh2 = new T3.Mesh(lh2Geo, lh2Mat);
      lh2.rotation.y = Math.PI / 2;
      lh2.position.set(-HW + 0.005, ART_H / 2, LRET.depth / 2);
      lh2.userData = { side: 'u-left', wLeftM: LRET.depth };
      wallGroup.add(lh2);
      wallHits.push(lh2);
      disposables.geo.push(lh2Geo);
      disposables.mat.push(lh2Mat);
    }

    /* ---------------- 3.16b 四外墙 + 天花 的拾取面 ----------------
     *
     * 需求背景：只有主墙 / 右回墙 / 左返墙能挂，用户反馈"其他墙面还是安装不了"。
     * 做法：老的三项 wallHits **一个字节都不动**（2D 立面、计价、门洞避让全按它算），
     *       新面另开两个出口：
     *         hangSurfaces —— 纯数据（见 2b 节），站点侧拿它做 u/v ↔ 世界坐标的换算
     *         hangHits     —— 与 hangSurfaces 一一对应的隐形拾取网格（userData.hangId）
     * 这样站点可以在"用老契约"和"用新面"之间自由选择，不会互相污染。
     */
    var hangSurfaces = hangSurfaceList();
    var hangHits = [];
    (function buildHangHits() {
      for (var hi = 0; hi < hangSurfaces.length; hi++) {
        var sf = hangSurfaces[hi];
        var hg = new T3.PlaneGeometry(sf.width, sf.height);
        var hm = new T3.MeshBasicMaterial({ visible: false, side: T3.DoubleSide });
        var hmesh = new T3.Mesh(hg, hm);
        var u = new T3.Vector3(sf.uAxis[0], sf.uAxis[1], sf.uAxis[2]).normalize();
        var v = new T3.Vector3(sf.vAxis[0], sf.vAxis[1], sf.vAxis[2]).normalize();
        var n = new T3.Vector3(sf.normal[0], sf.normal[1], sf.normal[2]).normalize();
        // 平面几何的局部 +X/+Y 就是面内 u/v，局部 +Z 就是法线 → 直接摆基矩阵
        var basis = new T3.Matrix4().makeBasis(u, v, n);
        hmesh.quaternion.setFromRotationMatrix(basis);
        hmesh.position.set(sf.origin[0], sf.origin[1], sf.origin[2])
          .addScaledVector(u, sf.width * 0.5)
          .addScaledVector(v, sf.height * 0.5);
        hmesh.userData = { hangId: sf.id };
        group.add(hmesh);
        hangHits.push(hmesh);
        disposables.geo.push(hg);
        disposables.mat.push(hm);
      }

      /* v1216-1560：stair-s（楼梯墙南面）额外拾取片 —— 让射线在楼梯各块前脸处就近命中，
         命中点的 (x,y) 就是用户点到的真实位置（而不是投到背后 z=-2.86 的侧墙上）。 */
      (function stairPickExtras() {
        function pickPlane(x0, x1, y0, y1, z) {
          var pg = new T3.PlaneGeometry(x1 - x0, y1 - y0);
          var pm = new T3.MeshBasicMaterial({ visible: false, side: T3.DoubleSide });
          var mesh = new T3.Mesh(pg, pm);
          mesh.position.set((x0 + x1) / 2, (y0 + y1) / 2, z);
          mesh.userData = { hangId: 'stair-s' };
          group.add(mesh);
          hangHits.push(mesh);
          disposables.geo.push(pg);
          disposables.mat.push(pm);
        }
        var S = HANG_STAIR;
        // 第二跑白色基座阶梯前脸（按台阶顶边做多边形）
        var sh = new T3.Shape();
        var topY = [];
        for (var k = 0; k < S.s2Step; k++) { topY.push(S.landTopY + S.ri2 * (k + 1) - S.s2Tt + 0.002); }
        sh.moveTo(S.s2X0, 0);
        sh.lineTo(S.s2X1, 0);
        sh.lineTo(S.s2X1, topY[S.s2Step - 1]);
        for (var k2 = S.s2Step - 1; k2 >= 0; k2--) {
          var xa = S.s2X0 + k2 * S.s2Tr;
          sh.lineTo(xa, topY[k2]);
          if (k2 > 0) sh.lineTo(xa, topY[k2 - 1]);
        }
        sh.lineTo(S.s2X0, 0);
        var sg = new T3.ShapeGeometry(sh);
        var sm = new T3.MeshBasicMaterial({ visible: false, side: T3.DoubleSide });
        var smesh = new T3.Mesh(sg, sm);
        smesh.position.z = S.baseZ + 0.006;
        smesh.userData = { hangId: 'stair-s' };
        group.add(smesh);
        hangHits.push(smesh);
        disposables.geo.push(sg);
        disposables.mat.push(sm);
        // 第一跑 / 中间平台 / 起步块前脸
        pickPlane(S.landX0, S.landX1, 0, S.landTop, S.frontZ + 0.006);
        pickPlane(S.s2X0, S.platX1, 0.45, S.landTop + 0.02, S.frontZ + 0.006);
        pickPlane(S.blkX0, S.blkX1, 0, S.blkTop, S.frontZ + 0.006);
        // 橡木平台前脸 + 白色基座唇
        pickPlane(S.platX0, S.platX1, 0, 0.45, S.platZ + 0.001);
        pickPlane(S.x0, S.lipX1, 0, 0.20, S.platLipZ + 0.001);
      })();
    })();

    /* ---------------- 3.17 anchors ---------------- */

    var anchors = [
      {
        id: 'main',
        side: 'left',
        position: [WALL_DX, ART_H / 2, WALL_DZ],     // 世界坐标（已含 L 墙 +X / +Z 平移）
        normal: [0, 0, 1],
        width: ART_W,
        height: ART_H
      },
      {
        id: 'right',
        side: 'right',
        position: [WALL_DX + HW, ART_H / 2, WALL_DZ + RET_W / 2],
        normal: [-1, 0, 0],
        width: RET_W,
        height: ART_H
      }
    ];
    // 同时提供锚点名字访问（anchors.main / anchors.right），便于 demo 与业务侧使用
    anchors.main = anchors[0];
    anchors.right = anchors[1];

    /* ---------------- 3.18 昼夜 / 曝光 ---------------- */

    // ★ day 值直接读构造时设定的实时强度 —— 之前这张表是手抄的旧数值，
    //   NIGHT→DAY 切回去会把灯光恢复成错的亮度（实测 key 被恢复成 0.40）。
    var dayNight = [
      { obj: hemi, day: hemi.intensity, night: hemi.intensity * 0.52 },
      { obj: loungeLightA, day: loungeLightA.intensity, night: 0.40 },
      { obj: loungeLightB, day: loungeLightB.intensity, night: 0.30 },
      { obj: key, day: key.intensity, night: key.intensity * 0.26 },
      { obj: fill, day: fill.intensity, night: fill.intensity * 0.40 },
      { obj: fillR, day: fillR.intensity, night: fillR.intensity * 0.09 },
      { obj: fillL, day: fillL.intensity, night: fillL.intensity * 0.09 },
      { obj: spotA, day: spotA.intensity, night: spotA.intensity * 1.30 },
      { obj: spotB, day: spotB.intensity, night: spotB.intensity * 1.30 },
      { obj: bounce, day: bounce.intensity, night: bounce.intensity * 0.06 },
      { obj: ceilFill, day: ceilFill.intensity, night: ceilFill.intensity * 0.03 },
      { obj: backWash, day: backWash.intensity, night: backWash.intensity * 0.20 },
      { obj: southWash, day: southWash.intensity, night: southWash.intensity * 0.12 }
    ];

    // 收集所有“光晕贴片”与“天窗发光体”，昼夜一起切换
    var ledGlowMats = [];
    var skyMats = [matSkylight, matWell];
    var ledMats = [matLed, matLedTread, matDownlight, matLedCove];
    var envMats = [];        // 夜间必须把 IBL 一起降下来，否则“夜不夜”
    (function collectAnimatedMats() {
      group.traverse(function (o) {
        if (!o.isMesh || !o.material) { return; }
        var ms = Array.isArray(o.material) ? o.material : [o.material];
        for (var i = 0; i < ms.length; i++) {
          var m = ms[i];
          if (m.map === glowTexShared && ledGlowMats.indexOf(m) < 0) {
            m.__day = m.opacity;              // 记录白天基准透明度
            ledGlowMats.push(m);
          }
          if (m.isMeshStandardMaterial && envMats.indexOf(m) < 0) {
            m.__env = m.envMapIntensity;
            envMats.push(m);
          }
        }
      });
      // （收口轮删掉了墙顶光雾 haze —— 它在墙顶上方拉出一道边界生硬的亮带，
      //   正是"装裱画上边框"的来源。这里不再单独登记，所有 glow 贴片
      //   由上面的 traverse 自动收集。）
    })();

    var baseGlowOpacity = [];
    for (var gi = 0; gi < ledGlowMats.length; gi++) {
      baseGlowOpacity.push(ledGlowMats[gi].__day);
    }

    function setNight(night) {
      isNight = !!night;
      var i;
      for (i = 0; i < dayNight.length; i++) {
        dayNight[i].obj.intensity = night ? dayNight[i].night : dayNight[i].day;
      }
      for (i = 0; i < ledLights.length; i++) {
        ledLights[i].light.intensity = night ? ledLights[i].night : ledLights[i].day;
      }
      for (i = 0; i < ledMats.length; i++) {
        // 夜间的灯带各自有各自的值：凹槽灯带在夜里绝不能到 3.4，否则天上一条硬白线
        ledMats[i].emissiveIntensity = night
          ? (ledMats[i] === matDownlight ? 2.6
            : ledMats[i] === matLedCove ? 0.55
            : ledMats[i] === matLedTread ? 0.95 : 0.72)
          : (ledMats[i] === matDownlight ? 2.2
            : ledMats[i] === matLedCove ? 0.16
            : ledMats[i] === matLedTread ? 0.58 : 0.42);
      }
      for (i = 0; i < skyMats.length; i++) {
        if (skyMats[i] === matWell) {
          skyMats[i].emissiveIntensity = night ? 0.06 : 0.55;
        } else {
          skyMats[i].emissiveIntensity = night ? 0.22 : 1.10;
        }
      }
      for (i = 0; i < ledGlowMats.length; i++) {
        ledGlowMats[i].opacity = night
          ? Math.min(1, baseGlowOpacity[i] * 1.5)
          : baseGlowOpacity[i];
      }
      for (i = 0; i < envMats.length; i++) {
        envMats[i].envMapIntensity = night ? envMats[i].__env * 0.10 : envMats[i].__env;
      }
      if (renderer) {
        renderer.toneMappingExposure = night ? 0.72 : EXPOSURE_DAY;
      }
    }

    function setExposure(v) {
      if (renderer) { renderer.toneMappingExposure = v; }
    }

    /* ---------------- 3.19 dispose ---------------- */

    function dispose() {
      if (scene.environment && envRT && scene.environment === envRT.texture) {
        scene.environment = null;
      }
      if (envRT) { envRT.dispose(); envRT = null; }

      // 几何
      for (var i = 0; i < disposables.geo.length; i++) {
        if (disposables.geo[i] && disposables.geo[i].dispose) { disposables.geo[i].dispose(); }
      }
      // 材质 + 贴图
      var seen = [];
      function killMat(m) {
        if (!m || seen.indexOf(m) >= 0) { return; }
        seen.push(m);
        var keys = ['map', 'alphaMap', 'aoMap', 'bumpMap', 'emissiveMap', 'envMap',
          'lightMap', 'metalnessMap', 'normalMap', 'roughnessMap', 'specularMap', 'displacementMap'];
        for (var k = 0; k < keys.length; k++) {
          var t = m[keys[k]];
          if (t && t.dispose) { t.dispose(); }
        }
        if (m.dispose) { m.dispose(); }
      }
      group.traverse(function (o) {
        if (o.isMesh) {
          if (Array.isArray(o.material)) {
            for (var i2 = 0; i2 < o.material.length; i2++) { killMat(o.material[i2]); }
          } else {
            killMat(o.material);
          }
          if (o.geometry && seen.indexOf(o.geometry) < 0) {
            seen.push(o.geometry);
            if (o.geometry.dispose) { o.geometry.dispose(); }
          }
        }
      });
      for (var d = 0; d < disposables.mat.length; d++) { killMat(disposables.mat[d]); }

      if (group.parent) { group.parent.remove(group); }
      while (group.children.length) { group.remove(group.children[0]); }
    }

    /* ---------------- 3.20 返回 ---------------- */

    // 初始昼夜状态
    if (isNight) { setNight(true); }

    return {
      group: group,
      /* ★ 返回拷贝，不是内部数组的引用。
         站点侧是 `const wallHits = villa.wallHits;`，只要有人往里 push
         （老站自己就 push 过），就会污染 villa 内部的数组 ——
         下次 dispose / 重建时那两个隐形面还在数组里，但 mesh 已经不在场景里，
         raycast 拿到的是一个没有 parent 的脏对象。拷贝把这条路堵死。 */
      wallHits: wallHits.slice(),
      /* 新增（不动老契约）：四外墙 + 天花的可挂面。
         hangSurfaces 是纯数据（每次都新建，改它不影响下次 build）；
         hangHits 与它同序，是隐形拾取网格，userData.hangId 指回 hangSurfaces[i].id。 */
      hangSurfaces: hangSurfaceList(),
      hangHits: hangHits.slice(),
      anchors: anchors,
      setNight: setNight,
      setExposure: setExposure,
      dispose: dispose,
      // 以下为便利信息（非契约）
      decor: decor,
      meta: {
        room: { x0: X0, x1: X1, z0: Z0, z1: Z1, height: H },
        artWidth: ART_W,
        artHeight: ART_H,
        wallDx: WALL_DX,         // L 型展墙整体沿 +X 平移（m）：主墙世界 x = wallDx ± artWidth/2
        wallZ: WALL_DZ,          // L 型展墙（主墙正面）在房间里的世界 z（m）
        quality: quality,
        doorway: DOOR ? { width: DOOR.w, height: DOOR.h, offsetX: DOOR.x } : null,
        leftReturn: LRET ? { depth: LRET.depth } : null
      }
    };
  }

  /* =========================================================================
   * 4. 导出
   * ========================================================================= */

  global.VillaScene = {
    build: build,
    /* 可挂面清单（纯数据，不建场景也能取）：站点侧算 u/v ↔ 世界坐标、
       2D 提示、Inspector 显示都用它，和 build() 内部是同一个函数。 */
    hangSurfaces: function () { return hangSurfaceList(); },
    version: '1.1.0'
  };

})(typeof window !== 'undefined' ? window : this);
