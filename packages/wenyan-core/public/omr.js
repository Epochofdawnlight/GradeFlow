/* ============================================================
 * 机读卡选择题批改核心（浏览器 / Node 均可运行）
 *
 * 布局模型（关键）：真实机读卡通常是「横向若干栏，每栏纵向若干题，
 * 每题右侧横排 A/B/C/D 方框」，而不是「一题一整行」。
 *   - 老师框出整块填涂区；
 *   - layout.columns       横向栏数（如 3：1-5 / 6-10 / 11-15）
 *   - layout.rowsPerColumn 每栏题数（如 5）
 *   - layout.labelRatio    每栏左侧题号数字占的宽度比例
 *   - layout.topSkip / bottomSkip 跳过标题行与底部空白
 * 每个选项框单独采样墨迹，同题内取最暗者；空白/多选按 0 分计并附提示。
 * 答案键支持「1.A 2.B …」和连续「ABCD…」两种写法。
 * 全部在本地 canvas 完成，图片不出域。
 * ============================================================ */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OmrCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULT_OPTIONS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

  /** 常见机读卡版式预设。 */
  var LAYOUT_PRESETS = {
    'columns3x5': { columns: 3, rowsPerColumn: 5, labelRatio: 0.17, topSkip: 0, bottomSkip: 0 },
    'columns2x8': { columns: 2, rowsPerColumn: 8, labelRatio: 0.14, topSkip: 0, bottomSkip: 0 },
    'columns1':   { columns: 1, rowsPerColumn: 15, labelRatio: 0.22, topSkip: 0, bottomSkip: 0 }
  };

  /**
   * 采样默认参数（对标 NeuroMark history-grading 的 opticalMarks.ts）：
   * - 每格独立估算背景（像素亮度 88 分位），阈值 = 背景 - 35，钳制在 90~204；
   * - 只采格子中心 20%~80%，避开边框与格内印刷字母的边缘；
   * - 判定用「绝对黑度门槛 + 相对比例门槛」，印刷字母/弱噪声不触发多选；
   * - 方案 E：额外算「成片度」（最大连通黑块占窗格比例）——涂黑成整片，
   *   印刷字母是细笔画、被切成多个小块，靠成片度这道绝对关卡把两者分开。
   */
  var DEFAULT_DETECT_OPT = {
    adaptive: true,          // 逐格自适应背景阈值，兼容扫描件整体偏灰
    backgroundQuantile: 0.88,
    backgroundOffset: 35,
    minThreshold: 90,
    maxThreshold: 204,
    threshold: 150,          // adaptive=false 时的固定阈值（兼容旧调用）
    centerRatio: 0.2,        // 中心采样窗口：20%~80%，避开边框
    insetRatio: 0.12,        // adaptive=false 时沿用的内缩比例
    step: 2,                 // 采样步长，兼顾大批量性能
    solidityMin: 0.16,       // 成片度门槛：最大连通黑块 / 采样点总数，低于此值只算印刷字
    blankInk: 0.025,         // 低于此值视为完全空白
    markInk: 0.42,           // 绝对黑度门槛：明显填涂（格内印刷字母约 0.1~0.3）
    noiseInk: 0.28,          // 次高墨迹低于此值视为印刷字母/弱噪声
    strongInk: 0.55,         // 主填涂足够黑时，允许忽略次高噪声
    strongGap: 2,            // 主填涂 / 次高墨迹 达到此倍数才忽略噪声
    multiRatio: 0.48,        // 次高 >= 最高 × 0.48 且绝对达标 → 真实多选
    minRatio: 0.26,          // 兼容旧字段（多选题 pickAnswers 仍参考）
    gapRatio: 0.32,          // 兼容旧字段
    weakRatio: 0.6           // 兼容旧字段
  };

  function num(v, dflt) {
    var n = Number(v);
    return Number.isFinite(n) ? n : (dflt === undefined ? 0 : dflt);
  }

  function clamp(v, lo, hi) {
    var n = num(v, lo);
    if (n < lo) return lo;
    if (n > hi) return hi;
    return n;
  }

  function toHalfWidth(str) {
    return String(str === undefined || str === null ? '' : str)
      .replace(/[\uFF01-\uFF5E]/g, function (ch) {
        return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
      })
      .replace(/\u3000/g, ' ');
  }

  function optionLetters(count) {
    var n = Math.max(2, Math.min(DEFAULT_OPTIONS.length, Math.round(num(count, 4))));
    return DEFAULT_OPTIONS.slice(0, n);
  }

  /** 规整布局参数。 */
  function normalizeLayout(layout, questionCount) {
    var L = layout || {};
    var n = Math.max(1, Math.round(num(questionCount, 15)));
    var columns = Math.max(1, Math.min(20, Math.round(num(L.columns, 3))));
    var rowsPerColumn = Math.max(1, Math.min(100, Math.round(num(L.rowsPerColumn, Math.ceil(n / columns)))));
    // 版式容量不足时，尾题会被挤到最后一栏并与已有行重叠。
    // 统一扩容每栏行数，保证 columns × rowsPerColumn >= 题目数。
    if (columns * rowsPerColumn < n) rowsPerColumn = Math.ceil(n / columns);
    return {
      columns: columns,
      rowsPerColumn: rowsPerColumn,
      labelRatio: clamp(num(L.labelRatio, 0.17), 0, 0.6),
      topSkip: clamp(num(L.topSkip, 0), 0, 0.4),
      bottomSkip: clamp(num(L.bottomSkip, 0), 0, 0.4),
      gapRatio: clamp(num(L.gapRatio, 0.03), 0, 0.25)
    };
  }

  /**
   * 解析答案键。
   * 支持：
   *   - 显式编号：1.A 2、B 3)C 4 D 5E，或 (1)A
   *   - 连续写法：ABCD / A B C D / A,B,C,D
   * @returns {{answers:Array, explicit:Boolean, missing:Array}}
   */
  function parseAnswerKey(text, questionCount) {
    var n = Math.max(1, Math.min(100, Math.round(num(questionCount, 15))));
    var src = toHalfWidth(text).toUpperCase();
    var answers = new Array(n).fill('');
    var explicit = new Map();

    // 显式写法支持多选集合，如「1.ABD 2.CE」；连续写法仍按单字母拆成多题。
    var re = /(?:^|[\s,，;；\n])[(（]?(\d{1,3})[)）]?\s*[.、:：)）\-]?\s*([A-Z]{1,8})(?=$|[\s,，;；\n])/g;
    var m;
    while ((m = re.exec(src)) !== null) {
      var qno = Number(m[1]);
      if (qno >= 1 && qno <= n && !explicit.has(qno)) explicit.set(qno, m[2]);
    }

    if (explicit.size > 0) {
      explicit.forEach(function (letter, qno) { answers[qno - 1] = letter; });
    } else {
      var letters = src.match(/[A-Z]/g) || [];
      for (var i = 0; i < Math.min(n, letters.length); i++) answers[i] = letters[i];
    }

    var missing = [];
    for (var j = 0; j < n; j++) if (!answers[j]) missing.push(j + 1);
    return { answers: answers, explicit: explicit.size > 0, missing: missing };
  }

  /** 按墨迹从高到低排序，保留字母与下标。 */
  function rankInk(list, letters) {
    return list.map(function (v, i) { return { ink: v, index: i, letter: letters[i] }; })
      .sort(function (a, b) { return b.ink - a.ink; });
  }

  /**
   * 四态判定：blank / single / multiple / uncertain。
   *
   * 判定链（方案 E）：
   * 1. ink 先排空白；
   * 2. 「算一处填涂」要求 ink 达标 且 成片度达标（solidity）——细笔画印刷字
   *    ink 可能很高但成片度极低，在这一关被挡掉，不再冒充第二处填涂；
   * 3. 多处达标填涂才按相对比例判多选；
   * 4. 不传 opt.solidities 时成片度默认视为 1，行为与旧版完全一致。
   */
  function classifyMarks(list, letters, opt) {
    var ranked = rankInk(list, letters);
    var first = ranked[0] || { ink: 0, letter: '' };

    var blankInk = num(opt.blankInk, DEFAULT_DETECT_OPT.blankInk);
    var markInk = clamp(num(opt.markInk, DEFAULT_DETECT_OPT.markInk), blankInk, 1);
    var noiseInk = clamp(num(opt.noiseInk, DEFAULT_DETECT_OPT.noiseInk), blankInk, markInk);
    var solidityMin = clamp(num(opt.solidityMin, DEFAULT_DETECT_OPT.solidityMin), 0, 1);
    var multiRatio = clamp(num(opt.multiRatio, DEFAULT_DETECT_OPT.multiRatio), 0.1, 1);
    var solidities = Array.isArray(opt.solidities) ? opt.solidities : null;
    var solidityOf = function (item) {
      if (!solidities) return 1;
      var v = num(solidities[item.index], 1);
      return Number.isFinite(v) ? v : 1;
    };
    var isMark = function (item) { return item.ink >= markInk && solidityOf(item) >= solidityMin; };

    if (first.ink < blankInk) {
      return { status: 'blank', answer: '', confidence: 0, reason: '未检测到清晰填涂' };
    }

    // 只把「成片达标」的格子当作真实填涂，按墨迹降序（ranked 已排序）。
    var marked = ranked.filter(isMark);
    var top = marked[0] || null;
    var next = marked[1] || null;

    if (top && next) {
      if (next.ink >= top.ink * multiRatio) {
        return {
          status: 'multiple',
          answer: '',
          confidence: clamp(next.ink / (top.ink || 1), 0, 1),
          reason: '墨迹接近，疑似多选（' + [top.letter, next.letter].sort().join(' / ') + '）'
        };
      }
      return { status: 'uncertain', answer: '', confidence: 0, reason: '识别不确定（多处墨迹均达标，请留意核对）' };
    }

    if (top) {
      // 次强墨迹即使 ink 高，只要成片度不够（印刷字母）就不参与判定。
      var rival = null;
      ranked.forEach(function (x) {
        if (x !== top && (!rival || x.ink > rival.ink)) rival = x;
      });
      var rivalInk = rival ? rival.ink : 0;
      if (ranked.some(function (item) {
        return item !== top && solidityOf(item) >= solidityMin && item.ink >= noiseInk && item.ink >= top.ink * 0.8;
      })) {
        return { status: 'uncertain', answer: '', confidence: 0, reason: '识别不确定（相邻强度的两处涂痕，请核对）' };
      }
      return {
        status: 'single',
        answer: top.letter,
        confidence: clamp(top.ink > 0 ? (top.ink - rivalInk) / top.ink : 1, 0, 1),
        reason: '检测到填涂 ' + top.letter
      };
    }

    // 没有成片达标的填涂：弱噪声判空白；成片但偏浅的涂痕判不确定并附提示。
    if (first.ink < noiseInk || solidityOf(first) < solidityMin) {
      return { status: 'blank', answer: '', confidence: 0, reason: '未检测到清晰填涂' };
    }
    return { status: 'uncertain', answer: '', confidence: 0, reason: '识别不确定（填涂过弱，请留意核对）' };
  }

  /**
   * 从一题各选项的墨迹分数里挑出答案。
   * @param {Array<Number>} scores 每个选项的墨迹比例（0~1）
   */
  function pickAnswer(scores, optionCount, opt) {
    opt = opt || {};
    var letters = optionLetters(optionCount);
    var list = [];
    for (var i = 0; i < letters.length; i++) list.push(Math.max(0, num(scores && scores[i], 0)));
    var c = classifyMarks(list, letters, opt);
    return {
      answer: c.answer, confidence: c.confidence, reason: c.reason, status: c.status, scores: list
    };
  }

  /**
   * 多选题：取所有明显填涂的选项，而不是只取最暗的一个。
   * 印刷字母级别墨迹（noiseInk 以下）一律不算，只有越过 markInk 才算一处填涂。
   */
  function pickAnswers(scores, optionCount, opt) {
    opt = opt || {};
    var letters = optionLetters(optionCount);
    var list = [];
    for (var i = 0; i < letters.length; i++) list.push(Math.max(0, num(scores && scores[i], 0)));
    var markInk = clamp(num(opt.markInk, DEFAULT_DETECT_OPT.markInk), 0.05, 1);
    var minRatio = Math.max(num(opt.minRatio, DEFAULT_DETECT_OPT.minRatio), markInk);
    var weakRatio = clamp(num(opt.weakRatio, DEFAULT_DETECT_OPT.weakRatio), 0.1, 1);
    var solidityMin = clamp(num(opt.solidityMin, DEFAULT_DETECT_OPT.solidityMin), 0, 1);
    var solidities = Array.isArray(opt.solidities) ? opt.solidities : null;
    var solidityAt = function (i) {
      if (!solidities) return 1;
      var v = num(solidities[i], 1);
      return Number.isFinite(v) ? v : 1;
    };
    // 成片度不达标的格子（印刷字）不参与基准与选取，避免抬高 best 漏掉真实填涂。
    var best = 0;
    for (var b = 0; b < list.length; b++) {
      if (list[b] >= minRatio && solidityAt(b) >= solidityMin && list[b] > best) best = list[b];
    }
    var picked = [];
    for (var j = 0; j < letters.length; j++) {
      if (list[j] >= minRatio && solidityAt(j) >= solidityMin && list[j] >= best * weakRatio) picked.push(letters[j]);
    }
    // 弱涂痕可能是漏读的另一个选项，不能把剩余集合直接当作确定答案。
    var unresolved = list.some(function (v, i) {
      return v >= num(opt.noiseInk, DEFAULT_DETECT_OPT.noiseInk) &&
        solidityAt(i) >= solidityMin && picked.indexOf(letters[i]) < 0;
    });
    if (!picked.length || unresolved) {
      var blank = !unresolved;
      return {
        answer: '', answers: [], confidence: 0,
        status: blank ? 'blank' : 'uncertain',
        reason: blank ? '未检测到清晰填涂' : '识别不确定（填涂过弱，需人工复核）',
        scores: list
      };
    }
    var weakest = best;
    picked.forEach(function (letter) {
      var v = list[letters.indexOf(letter)];
      if (v < weakest) weakest = v;
    });
    return {
      answer: picked.join(''),
      answers: picked,
      confidence: clamp(weakest / (best || 1), 0, 1),
      status: picked.length > 1 ? 'multiple' : 'single',
      reason: '检测到填涂 ' + picked.join(''),
      scores: list
    };
  }

  /**
   * 把题号按填涂区块分配：块数与栏数一致时用「每栏题数」，否则按块数均分。
   * @returns {Array<{start:Number,count:Number}>} 1 基起始题号与题数
   */
  function blockQuestionRanges(questionCount, blockCount, columns, rowsPerColumn) {
    var n = Math.max(1, Math.min(100, Math.round(num(questionCount, 15))));
    var blocks = Math.max(1, Math.min(n, Math.round(num(blockCount, 1))));
    var cols = Math.max(1, Math.round(num(columns, blocks)));
    var rpc = Math.max(1, Math.round(num(rowsPerColumn, Math.ceil(n / cols))));
    var useRpc = blocks === cols && rpc * blocks >= n;
    var out = [];
    var used = 0;
    for (var b = 0; b < blocks; b++) {
      var count = useRpc ? Math.min(rpc, n - used) : Math.floor(n / blocks) + (b < n % blocks ? 1 : 0);
      if (count <= 0) break;
      out.push({ start: used + 1, count: count });
      used += count;
    }
    return out;
  }

  /** 二值图中最大 4-邻接连通黑块的像素数（线性扫描，O(n)）。 */
  function largestBlob(binary, cols) {
    var n = binary.length;
    if (!n || cols < 1) return 0;
    var seen = new Uint8Array(n);
    var stack = [];
    var max = 0;
    for (var i = 0; i < n; i++) {
      if (!binary[i] || seen[i]) continue;
      var size = 0;
      stack.length = 0;
      stack.push(i);
      seen[i] = 1;
      while (stack.length) {
        var cur = stack.pop();
        size++;
        var row = Math.floor(cur / cols), col = cur % cols;
        var j;
        if (col > 0) { j = cur - 1; if (binary[j] && !seen[j]) { seen[j] = 1; stack.push(j); } }
        if (col < cols - 1) { j = cur + 1; if (binary[j] && !seen[j]) { seen[j] = 1; stack.push(j); } }
        if (row > 0) { j = cur - cols; if (binary[j] && !seen[j]) { seen[j] = 1; stack.push(j); } }
        if (cur + cols < n) { j = cur + cols; if (binary[j] && !seen[j]) { seen[j] = 1; stack.push(j); } }
      }
      if (size > max) max = size;
    }
    return max;
  }

  /**
   * 采样一格中心区域，一次取回两个特征：
   * - ink       墨迹占比（黑像素 / 采样点）
   * - solidity  成片度（最大连通黑块 / 采样点）——涂黑接近整片，印刷字母只是零散细笔画
   * 自适应模式下取该格亮度 88 分位作背景，阈值 = 背景 - 35（钳制 90~204）。
   */
  // 小矩形选择框中，2 像素采样可能总是落在同一组印刷线条上。
  // 统计格内能容下连续深色方块的面积。另测较浅的连续痕迹，避免漏掉第二处浅涂。
  function solidArea(data, w, h, paper) {
    var radius = Math.max(2, Math.round(h * 0.075));
    var side = 2 * radius + 1;
    var strong = 0, light = 0;
    var run = new Uint16Array(w), weakRun = new Uint16Array(w);
    for (var y = 0; y < h; y++) {
      var darkWidth = 0, lightWidth = 0;
      for (var x = 0; x < w; x++) {
        var i = (y * w + x) * 4;
        var diff = data[i+3] ? paper - (77*data[i]+150*data[i+1]+29*data[i+2])/256 : 0;
        darkWidth = diff >= 75 ? darkWidth+1 : 0;
        lightWidth = diff >= 35 ? lightWidth+1 : 0;
        run[x] = darkWidth >= side ? run[x]+1 : 0;
        weakRun[x] = lightWidth >= side ? weakRun[x]+1 : 0;
        if (run[x] >= side) strong++;
        if (weakRun[x] >= side) light++;
      }
    }
    return { strong:strong/(w*h), light:light/(w*h) };
  }

  function cellSample(ctx, x, y, w, h, opt) {
    var empty = { ink: 0, solidity: 0, invalid: true };
    opt = opt || {};
    var sx = Math.max(0, Math.floor(x));
    var sy = Math.max(0, Math.floor(y));
    var sw = Math.max(1, Math.floor(w));
    var sh = Math.max(1, Math.floor(h));
    var data;
    try { data = ctx.getImageData(sx, sy, sw, sh).data; }
    catch (e) { return empty; }

    var adaptive = opt.adaptive !== false;
    var ratio = adaptive
      ? clamp(num(opt.centerRatio, DEFAULT_DETECT_OPT.centerRatio), 0, 0.45)
      : clamp(num(opt.insetRatio, DEFAULT_DETECT_OPT.insetRatio), 0, 0.45);
    var loX = Math.ceil(sw * ratio), hiX = Math.floor(sw * (1 - ratio));
    var loY = Math.ceil(sh * ratio), hiY = Math.floor(sh * (1 - ratio));
    if (hiX <= loX || hiY <= loY) return empty;

    var step = Math.max(1, Math.floor(num(opt.step, DEFAULT_DETECT_OPT.step)));
    var values = [];
    for (var py = loY; py < hiY; py += step) {
      for (var px = loX; px < hiX; px += step) {
        var p = (py * sw + px) * 4;
        values.push(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
      }
    }
    if (!values.length) return empty;

    var threshold, paper;
    if (adaptive) {
      // 中心全被灰色铅笔覆盖时，中心的亮度分位数会把涂痕误作纸色。
      // 用整格高分位估计纸色，墨迹和连通度仍只从中心提取。
      var histogram = new Uint32Array(256), size = 0;
      for (var y0 = 0; y0 < sh; y0 += step) {
        for (var x0 = 0; x0 < sw; x0 += step) {
          var j = (y0 * sw + x0) * 4;
          if (!data[j + 3]) continue;
          histogram[Math.round(0.299 * data[j] + 0.587 * data[j+1] + 0.114 * data[j+2])]++;
          size++;
        }
      }
      if (size < Math.ceil(sw/step) * Math.ceil(sh/step) * 0.95) return empty;
      var quantile = clamp(num(opt.backgroundQuantile, DEFAULT_DETECT_OPT.backgroundQuantile), 0, 1);
      var rank = Math.floor((size - 1) * quantile);
      for (paper = 0; paper < 255 && rank >= histogram[paper]; paper++) rank -= histogram[paper];
      threshold = paper - num(opt.backgroundOffset, DEFAULT_DETECT_OPT.backgroundOffset);
      threshold = clamp(threshold,
        num(opt.minThreshold, DEFAULT_DETECT_OPT.minThreshold),
        num(opt.maxThreshold, DEFAULT_DETECT_OPT.maxThreshold));
    } else {
      threshold = num(opt.threshold, DEFAULT_DETECT_OPT.threshold);
    }

    var binary = new Uint8Array(values.length);
    var dark = 0, sum = 0;
    for (var k = 0; k < values.length; k++) {
      if (values[k] < threshold) { binary[k] = 1; dark++; sum += values[k]; }
    }
    var gridCols = Math.ceil((hiX - loX) / step);
    if (!dark) {
      // 浅痕只触发人工检查，不直接改变答案。
      if (adaptive) {
        for (var m=0;m<values.length;m++) binary[m] = values[m] < paper-30 ? 1 : 0;
        if (largestBlob(binary,gridCols)/values.length >= 0.28) return {ink:0, solidity:0, pale:true};
      }
      return { ink: 0, solidity: 0 };
    }
    return {
      area: adaptive && sh >= 18 && sh <= 96 && sw >= sh*1.15 && sw <= sh*2.6
        ? solidArea(data,sw,sh,paper) : null,
      ink: dark / values.length,
      solidity: largestBlob(binary, gridCols) / values.length,
      faint: adaptive && sum / dark > 90 && paper - sum / dark < 75
    };
  }

  /** 兼容旧接口：只取墨迹比例。 */
  function cellDarkRatio(ctx, x, y, w, h, opt) {
    return cellSample(ctx, x, y, w, h, opt).ink;
  }

  /** 只取成片度，便于单独测试与调参。 */
  function cellSolidity(ctx, x, y, w, h, opt) {
    return cellSample(ctx, x, y, w, h, opt).solidity;
  }

  /**
   * 计算每题每个选项框的像素矩形（归一化输入 → 画布像素）。
   * 供识别采样与界面预览共用，确保「看到的框」就是「采样的框」。
   * @returns {Array<Array<{x,y,w,h}>>} rects[q-1][选项下标]
   */
  function cellRects(questionCount, optionCount, grid, canvasW, canvasH, layout) {
    var n = Math.max(1, Math.min(100, Math.round(num(questionCount, 15))));
    var cols = optionLetters(optionCount).length;
    var L = normalizeLayout(layout, n);
    var g = grid || { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
    var gx = clamp(g.x, 0, 1) * canvasW;
    var gy = clamp(g.y, 0, 1) * canvasH;
    var gw = Math.max(1, clamp(g.w, 0.001, 1) * canvasW);
    var gh = Math.max(1, clamp(g.h, 0.001, 1) * canvasH);

    // 顶部标题 / 底部空白
    var top = gy + gh * L.topSkip;
    var usableH = gh * (1 - L.topSkip - L.bottomSkip);
    var colW = gw / L.columns;
    var rowH = usableH / L.rowsPerColumn;

    var rects = [];
    for (var q = 0; q < n; q++) {
      var ci = Math.floor(q / L.rowsPerColumn);
      if (ci >= L.columns) ci = L.columns - 1;
      var ri = q % L.rowsPerColumn;
      var colX = gx + ci * colW;
      var rowY = top + ri * rowH;
      var optStart = colX + colW * L.labelRatio;
      var optWidth = colW * (1 - L.labelRatio);
      var cellW = optWidth / cols;
      var cells = [];
      for (var c = 0; c < cols; c++) {
        cells.push({
          x: optStart + c * cellW + cellW * L.gapRatio,
          y: rowY,
          w: Math.max(1, cellW * (1 - 2 * L.gapRatio)),
          h: Math.max(1, rowH)
        });
      }
      rects.push(cells);
    }
    return rects;
  }

  /**
   * 把视觉模型定位的框（相对「填涂区裁剪图」的 0~1 坐标）换算成整张画布的像素矩形。
   * locatedBoxes[q][c] = {x,y,w,h}（0~1，相对裁剪图）
   */
  function rectsFromLocated(locatedBoxes, grid, canvasW, canvasH, questionCount, optionCount) {
    var g = grid || { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
    var gx = clamp(g.x, 0, 1) * canvasW;
    var gy = clamp(g.y, 0, 1) * canvasH;
    var gw = Math.max(1, clamp(g.w, 0.001, 1) * canvasW);
    var gh = Math.max(1, clamp(g.h, 0.001, 1) * canvasH);
    var n = Math.max(1, Math.min(100, Math.round(num(questionCount, 15))));
    var cols = optionLetters(optionCount).length;
    var out = [];
    for (var q = 0; q < n; q++) {
      var row = locatedBoxes[q];
      var cells = [];
      for (var c = 0; c < cols; c++) {
        var b = row && row[c];
        if (b && Number.isFinite(Number(b.x)) && Number.isFinite(Number(b.w))) {
          cells.push({
            x: gx + clamp(b.x, 0, 1) * gw,
            y: gy + clamp(b.y, 0, 1) * gh,
            w: Math.max(1, clamp(b.w, 0.001, 1) * gw),
            h: Math.max(1, clamp(b.h, 0.001, 1) * gh)
          });
        } else {
          cells.push(null); // 该框定位失败，交给上层判不确定并按 0 分计附提示
        }
      }
      out.push(cells);
    }
    return out;
  }

  /** 判断定位框是否完整可用（每题每选项都有框）。 */
  function locatedComplete(locatedBoxes, questionCount, optionCount) {
    if (!Array.isArray(locatedBoxes)) return false;
    var n = Math.max(1, Math.min(100, Math.round(num(questionCount, 15))));
    var cols = optionLetters(optionCount).length;
    var valid = 0;
    for (var q = 0; q < n; q++) {
      var row = locatedBoxes[q];
      for (var c = 0; c < cols; c++) {
        var b = row && row[c];
        if (b && Number.isFinite(Number(b.x)) && Number.isFinite(Number(b.w))) valid++;
      }
    }
    return valid === n * cols;
  }

  /**
   * 统一入口：优先使用视觉模型定位的框，否则回退到手动网格算法。
   */
  function resolveRects(questionCount, optionCount, grid, canvasW, canvasH, layout, locatedBoxes) {
    if (locatedComplete(locatedBoxes, questionCount, optionCount)) {
      return rectsFromLocated(locatedBoxes, grid, canvasW, canvasH, questionCount, optionCount);
    }
    return cellRects(questionCount, optionCount, grid, canvasW, canvasH, layout);
  }

  /**
   * 从画布识别所有题的填涂答案。
   * @param {HTMLCanvasElement} canvas 原始分辨率画布
   * @param {Object} grid 归一化填涂区 {x,y,w,h}
   * @param {Object} opt 采样参数 + layout 布局参数；opt.locatedBoxes 为模型定位框（可选）
   * @returns {{detections:Array, rects:Array}}
   */
  function detectFromCanvas(canvas, questionCount, optionCount, grid, opt) {
    opt = Object.assign({}, DEFAULT_DETECT_OPT, opt || {});
    if (!canvas || !canvas.width || !canvas.height) return { detections: [], rects: [] };
    var n = Math.max(1, Math.min(100, Math.round(num(questionCount, 15))));
    var cols = optionLetters(optionCount).length;
    var ctx = canvas.getContext('2d');
    if (!ctx) return { detections: [], rects: [] };

    var rects = resolveRects(n, cols, grid, canvas.width, canvas.height, opt.layout, opt.locatedBoxes);
    var out = [];
    for (var r = 0; r < n; r++) {
      var scores = [];
      var solidities = [];
      var hasNullCell = false;
      var weak = false, unreadable = false, areas = [];
      for (var c = 0; c < cols; c++) {
        var rc = rects[r][c];
        if (!rc) { hasNullCell = true; scores.push(0); solidities.push(0); continue; }
        // 一次采样同时拿 ink 与成片度，避免重复 getImageData。
        var sampled = cellSample(ctx, rc.x, rc.y, rc.w, rc.h, opt);
        if (sampled.invalid || Math.min(rc.w,rc.h) < 8) unreadable = true;
        if (sampled.pale) weak = true;
        if (sampled.faint && sampled.ink >= opt.noiseInk && sampled.solidity >= opt.solidityMin) weak = true;
        areas.push(sampled.area);
        scores.push(sampled.ink);
        solidities.push(sampled.solidity);
      }
      if (hasNullCell || unreadable || weak) {
        var issue = hasNullCell ? '该题部分选项框定位失败' :
          unreadable ? '选项图像缺失或尺寸过小' : '铅笔涂痕偏浅，请核对';
        out.push({
          qid: String(r + 1), answer: '', answers: [], status: 'uncertain', confidence: 0,
          reason: '识别不确定（' + issue + '）', scores: scores, solidities: solidities
        });
        continue;
      }
      var isMulti = Array.isArray(opt.multiFlags) && !!opt.multiFlags[r];
      var pickOpt = Object.assign({}, opt, { solidities: solidities });
      var picked = isMulti ? pickAnswers(scores, cols, pickOpt) : pickAnswer(scores, cols, pickOpt);
      // 只对单选题校验。实心涂块必须唯一且有足够中心墨迹，冲突时交教师核对。
      if (!isMulti && areas.length === cols && areas.every(Boolean)) {
        var winner = areas.findIndex(function (a) { return a.strong >= 0.10; });
        var unique = winner >= 0 && areas.every(function (a,i) { return i === winner || a.light < 0.025; });
        if (unique && scores[winner] >= opt.markInk && solidities[winner] >= opt.solidityMin &&
            (!picked.answer || picked.answer === DEFAULT_OPTIONS[winner])) {
          picked = { answer: DEFAULT_OPTIONS[winner], status:'single', confidence: Math.min(1,areas[winner].strong*4),
            reason:'检测到唯一连续填涂块' };
        } else if (picked.answer && (!unique || picked.answer !== DEFAULT_OPTIONS[winner])) {
          picked = {answer:'',status:'uncertain',confidence:0,reason:'识别不确定（填涂面积不足或存在其他涂痕）'};
        }
      }
      out.push({
        qid: String(r + 1),
        answer: picked.answer,
        answers: picked.answers || (picked.answer ? [picked.answer] : []),
        status: picked.status || '',
        confidence: picked.confidence,
        reason: picked.reason,
        scores: scores,
        solidities: solidities
      });
    }
    return { detections: out, rects: rects };
  }

  /** 由识别结果生成与现有阅卷链路兼容的结果对象。 */
  function buildOmrResult(o) {
    o = o || {};
    var key = Array.isArray(o.keyAnswers) ? o.keyAnswers : [];
    var det = Array.isArray(o.detections) ? o.detections : [];
    var pts = Array.isArray(o.points) ? o.points : [];
    var rules = Array.isArray(o.rules) ? o.rules : [];
    var n = Math.max(1, key.length);
    var normLetters = function (s) {
      return String(s || '').toUpperCase().replace(/[^A-Z]/g, '').split('').filter(function (ch, i, arr) { return arr.indexOf(ch) === i; }).sort().join('');
    };
    var identity = o.identity || {};
    var failReason = o.failReason ? String(o.failReason) : '';
    var results = [];
    var counts = { total: n, correct: 0, wrong: 0, review: 0 };
    var wrong = [], review = [], total = 0, fullScore = 0; // review 恒为空（复核机制已移除），保留字段兼容

    for (var i = 0; i < n; i++) {
      var qid = String(i + 1);
      var standard = String(key[i] || '').trim();
      var d = det[i] || { answer: '', confidence: 0, reason: failReason || '未识别', scores: [] };
      var answer = String(d.answer || '').trim();
      var point = Math.max(0, num(pts[i], 0));
      fullScore += point;

      var reasons = [];
      var rule = rules[i] && typeof rules[i] === 'object' ? rules[i] : {};
      var mode = rule.mode === 'partial' || rule.mode === 'exact' ? rule.mode : 'single';
      var stdSet = normLetters(standard);
      var ansSet = normLetters(answer);
      var maxSelect = Math.max(2, Math.min(7, Math.round(num(rule.maxSelect, 3))));
      var scoreNote = '';

      var uncertain = d.status === 'uncertain' || /识别不确定/.test(String(d.reason || ''));
      // 手写模式的非拦分提示（改涂取末写、形近归一）：答案照计，只进待核清单。
      var handNote = String(d.handNote || '');
      // 未可靠读出的填涂统一提示教师核对，保留原计分口径；但“客观题白卷”是合法作答状态，
      // 按未作答/0 分计，不标记为识别异常/待核对（第十二轮）。
      var needsAttention = d.blank ? false : (!stdSet || !ansSet || uncertain || !!handNote);
      if (!stdSet) reasons.push('答案键未填写，按 0 分计');
      if (!ansSet) {
        // 识别不确定：不猜答案，按 0 分计并附提示（复核机制已移除）。
        reasons.push(uncertain
          ? ('识别不确定，按 0 分计，请留意核对：' + String(d.reason || ''))
          : (failReason || d.reason || '未检测到填涂'));
      } else if (mode === 'single' && /多选/.test(String(d.reason || ''))) reasons.push(d.reason);

      var status;
      var score = 0;
      if (reasons.length) {
        status = 'wrong'; // 原 review 情形：直接按 0 分计，reasons 降级为提示
      } else {
        if (mode === 'single') {
          status = ansSet === stdSet ? 'correct' : 'wrong';
          score = status === 'correct' ? point : 0;
        } else if (ansSet.length > maxSelect) {
          status = 'wrong';
          scoreNote = '填涂 ' + ansSet.length + ' 项，超过上限 ' + maxSelect + ' 项';
        } else if (mode === 'exact') {
          status = ansSet === stdSet ? 'correct' : 'wrong';
          score = status === 'correct' ? point : 0;
          scoreNote = '须与答案完全一致（不多不少）';
        } else {
          var correctPoint = Math.max(0, num(rule.correctPoint, 0));
          var wrongPoint = num(rule.wrongPoint, 0);
          var hit = 0, miss = 0;
          ansSet.split('').forEach(function (ch) { if (stdSet.indexOf(ch) >= 0) hit++; else miss++; });
          score = clamp(hit * correctPoint + miss * wrongPoint, 0, point);
          status = score >= point - 1e-6 ? 'correct' : 'wrong';
          scoreNote = '命中 ' + hit + ' 项 / 错涂 ' + miss + ' 项';
        }
      }
      total += score;
      counts[status]++;
      if (status === 'wrong') wrong.push(qid);

      results.push({
        qid: qid,
        label: '机读选择题',
        type: 'choice',
        category: 'objective',
        points: point,
        maxScore: point,
        studentAnswer: answer,
        standard: standard,
        score: score,
        status: status,
        reviewReasons: [],
        infoNotes: handNote && reasons.indexOf(handNote) < 0 ? reasons.concat(handNote) : reasons,
        needsAttention: needsAttention,
        reason: (reasons.length ? reasons.join('；')
          : (scoreNote ? (scoreNote + '（机读 ' + ansSet + '，标准 ' + stdSet + '）') : ('机读 ' + ansSet + '，标准 ' + stdSet))) +
          (handNote && !reasons.length ? '（' + handNote + '）' : ''),
        confidence: num(d.confidence, 0),
        detail: { omr: true, scores: d.scores || [], status: d.status || '', mode: mode, maxSelect: maxSelect, correctPoint: num(rule.correctPoint, 0), wrongPoint: num(rule.wrongPoint, 0) },
        breakdown: null,
        deduction: null,
        pages: null,
        merged: false,
        fragments: 1,
        sourceQids: null,
        rawQid: qid,
        qidMode: 'exact',
        qidNote: '',
        manual: false
      });
    }

    return {
      sheetId: o.sheetId || '',
      name: o.name || '',
      pageCount: num(o.pageCount, 1),
      columnMode: 'omr',
      columnCount: num(o.optionCount, 4),
      status: 'done',
      error: null,
      studentId: String(identity.studentId || ''),
      studentName: String(identity.studentName || ''),
      grade: String(identity.grade || ''),
      className: String(identity.className || ''),
      results: results,
      total: total,
      fullScore: fullScore,
      counts: counts,
      wrong: wrong,
      review: review,
      quality: null,
      raw: '',
      logs: [failReason || ('机读批改完成：' + n + ' 题，得分 ' + total + '/' + fullScore)],
      elapsedMs: 0,
      source: 'omr',
      category: 'objective',
      layout: o.layout || null
    };
  }

  /**
   * 单题判分：与 buildOmrResult 的计分口径一致，供「选择题批改」页就地改判复用。
   * @param {string} answer 改判后的答案（可多字母）
   * @param {string} standard 标准答案
   * @param {Object} rule {mode,maxSelect,correctPoint,wrongPoint}
   * @param {number} point 本题满分
   */
  function scoreChoice(answer, standard, rule, point) {
    var norm = function (s) {
      return String(s || '').toUpperCase().replace(/[^A-Z]/g, '')
        .split('').filter(function (c, i, a) { return a.indexOf(c) === i; }).sort().join('');
    };
    var std = norm(standard), ans = norm(answer);
    var full = Math.max(0, num(point, 0));
    if (!std || !ans) return 0;
    var mode = rule && (rule.mode === 'partial' || rule.mode === 'exact') ? rule.mode : 'single';
    if (mode !== 'partial') return ans === std ? full : 0;
    var maxSelect = Math.max(2, Math.min(7, Math.round(num(rule && rule.maxSelect, 3))));
    if (ans.length > maxSelect) return 0;
    var cp = Number(rule && rule.correctPoint);
    if (!Number.isFinite(cp) || cp < 0) cp = Math.round(full / maxSelect * 100) / 100;
    var wp = Number(rule && rule.wrongPoint);
    if (!Number.isFinite(wp)) wp = 0;
    var hit = 0, miss = 0;
    ans.split('').forEach(function (c) { if (std.indexOf(c) >= 0) hit++; else miss++; });
    return clamp(hit * cp + miss * wp, 0, full);
  }

  // 可选的等分单选题配置。只提取坐标、答案和分值，不接受导入任务状态或接口设置。
  function singleChoiceTemplate(data) {
    if (!data || !Array.isArray(data.regions) || data.regions.length > 100 ||
        typeof data.answerKey !== 'string' || !/^[A-H]{1,100}$/.test(data.answerKey) ||
        !Number.isFinite(data.points) || data.points <= 0 || data.points > 1000 ||
        !Number.isFinite(data.labelRatio) || data.labelRatio < 0 || data.labelRatio > 0.45) return null;
    var n = data.answerKey.length, used = 0, regions = [], maxOptions = 2;
    for (var r of data.regions) {
      if (!r || ![r.page,r.questionCount,r.columns,r.optionCount].every(Number.isInteger) ||
          r.page < 1 || r.page > 150 || r.questionCount < 1 || r.questionCount > n ||
          r.columns < 1 || r.columns > Math.min(r.questionCount,20) ||
          r.optionCount < 2 || r.optionCount > 8 || ![r.x,r.y,r.w,r.h].every(Number.isFinite) ||
          r.x < 0 || r.y < 0 || r.w <= .001 || r.h <= .001 || r.x+r.w > 1 || r.y+r.h > 1) return null;
      var letters = optionLetters(r.optionCount);
      for (var i = 0; i < r.questionCount; i++) if (!letters.includes(data.answerKey[used++])) return null;
      maxOptions = Math.max(maxOptions,r.optionCount);
      regions.push({page:r.page,questionCount:r.questionCount,columns:r.columns,
        optionCount:r.optionCount,x:r.x,y:r.y,w:r.w,h:r.h});
    }
    if (used !== n) return null;
    return { questionCount:n,optionCount:maxOptions,scores:Array(n).fill(data.points),
      regions:regions,answerKey:data.answerKey,layoutPreset:'custom',
      layout:normalizeLayout({columns:1,labelRatio:data.labelRatio},n) };
  }

  return {
    singleChoiceTemplate: singleChoiceTemplate,
    scoreChoice: scoreChoice,
    DEFAULT_OPTIONS: DEFAULT_OPTIONS,
    LAYOUT_PRESETS: LAYOUT_PRESETS,
    DEFAULT_DETECT_OPT: DEFAULT_DETECT_OPT,
    optionLetters: optionLetters,
    normalizeLayout: normalizeLayout,
    parseAnswerKey: parseAnswerKey,
    rankInk: rankInk,
    classifyMarks: classifyMarks,
    pickAnswer: pickAnswer,
    pickAnswers: pickAnswers,
    blockQuestionRanges: blockQuestionRanges,
    cellDarkRatio: cellDarkRatio,
    cellSample: cellSample,
    cellSolidity: cellSolidity,
    largestBlob: largestBlob,
    cellRects: cellRects,
    rectsFromLocated: rectsFromLocated,
    locatedComplete: locatedComplete,
    resolveRects: resolveRects,
    detectFromCanvas: detectFromCanvas,
    buildOmrResult: buildOmrResult
  };
});
