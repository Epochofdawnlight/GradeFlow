// 名册仅在本机解析。选择文件、查看匹配建议都不会写入任务。
// 2.3.0：名册升级为「本机名册库」（下拉切换 / 上传即入库留痕 / 改名 / 删除），
// 核对表增加「疑似建议」——学号形近位、姓名编辑距离/形近字、同名用班级缩歧义。
// 红线：疑似永不静默改名；apply() 的签名与语义与旧版完全一致（roster, groups, choices[]）。
(() => {
  'use strict';
  const trim = x => String(x ?? '').trim();
  function normalize(rows) {
    const [header = [], ...body] = rows.filter(row => row.some(x => trim(x)));
    const columns = header.map(x => trim(x).toLowerCase().replace(/[\s_]/g,''));
    const id = columns.findIndex(x => ['学号','考号','准考证号','studentid','id'].includes(x));
    const name = columns.findIndex(x => ['姓名','学生姓名','studentname','name'].includes(x));
    const cls = columns.findIndex(x => ['班级','班级名称','class','classname'].includes(x));
    if (id < 0 || name < 0) throw Error('首行需要“学号”和“姓名”两列，班级可选。');
    if (!body.length) throw Error('名册没有学生记录。');
    const seen = new Set();
    return body.map((row,i) => {
      const studentId = trim(row[id]), studentName = trim(row[name]);
      if (!studentId || !studentName) throw Error('第 '+(i+1)+' 条记录缺少学号或姓名。');
      if (seen.has(studentId)) throw Error('名册学号重复，请修正后导入：'+studentId);
      seen.add(studentId);
      return {studentId, studentName, className:trim(row[cls])};
    });
  }

  function parseCsv(text) {
    const src = text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
    const sep = src.split('\n',1)[0].includes('\t') ? '\t' : ',';
    const rows = [];
    let row = [], field = '', quoted = false;
    for (let i=0; i<src.length; i++) {
      const c = src[i];
      if (quoted && c==='"' && src[i+1]==='"') { field+='"'; i++; }
      else if (c==='"' && (quoted || !field)) quoted = !quoted;
      else if (!quoted && (c===sep || c==='\n')) {
        row.push(field);
        field = '';
        if (c==='\n') { rows.push(row); row=[]; }
      } else field += c;
    }
    if (quoted) throw Error('CSV 引号未闭合。');
    rows.push([...row,field]);
    return normalize(rows);
  }

  async function xlsx(bytes) {
    const all = (node,key) => node ? Array.from(node.getElementsByTagNameNS('*',key)) : [];
    async function xml(path) {
      const data = await window.DocExtract.zipReadByName(bytes,'xl/'+path);
      if (!data) return null;
      const text = new TextDecoder().decode(data);
      if (data.length > 16*1024*1024 || /<!DOCTYPE/i.test(text)) throw Error('请简化工作表或另存为 CSV。');
      const doc = new DOMParser().parseFromString(text,'application/xml');
      if (all(doc,'parsererror').length) throw Error('工作簿 XML 无法解析。');
      return doc;
    }
    const first = all(await xml('workbook.xml'),'sheet')[0];
    const rel = all(await xml('_rels/workbook.xml.rels'),'Relationship')
      .find(r => r.getAttribute('Id')===first?.getAttribute('r:id'));
    const path = rel?.getAttribute('Target')?.replace(/^\/?xl\//,'') || 'worksheets/sheet1.xml';
    const sheet = await xml(path);
    if (!sheet) throw Error('无法读取第一张工作表，请另存为 CSV。');
    const rich = item => all(item,'t').filter(t => t.parentNode.localName!=='rPh').map(t => t.textContent).join('');
    const shared = all(await xml('sharedStrings.xml'),'si').map(rich);
    const styles = await xml('styles.xml');
    const formats = new Map(all(styles,'numFmt').map(fmt => [fmt.getAttribute('numFmtId'),fmt.getAttribute('formatCode')]));
    const masks = all(all(styles,'cellXfs')[0],'xf').map(x => formats.get(x.getAttribute('numFmtId')));
    const rows = all(sheet,'row').map(row => {
      const values = [];
      for (const c of all(row,'c')) {
        const col = c.getAttribute('r')?.match(/^[A-Z]{1,3}/)?.[0];
        const index = col ? Array.from(col).reduce((n,ch)=>n*26+ch.charCodeAt(0)-64,0)-1 : values.length;
        const type = c.getAttribute('t');
        const raw = all(c,'v')[0]?.textContent || '';
        const mask = masks[c.getAttribute('s')];
        if (type==='s') values[index] = shared[Number(raw)];
        else if (type==='inlineStr') values[index] = rich(c);
        else if (/^[\d.]+$/.test(raw) && /0\s*[";]?\s*0/.test(mask||'')) {
          const digits = (mask.match(/0/g) || []).length, numeric = Number(raw);
          values[index] = Number.isFinite(numeric) ? String(Math.round(numeric)).padStart(digits,'0') : raw;
        } else values[index] = raw;
      }
      return values;
    });
    return normalize(rows);
  }

  async function read(file) {
    if (!file || file.size > 10*1024*1024) throw Error('名册超过 10 MB，请仅保留学生信息列。');
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (file.name.toLowerCase().endsWith('.xlsx') || (bytes[0]===0x50 && bytes[1]===0x4b)) return xlsx(bytes);
    const head = bytes.subarray(0,4);
    if (head[0]===0x50 && head[1]===0x4b) return xlsx(bytes);
    if (head[0]===0xd0 && head[1]===0xcf) throw Error('不支持旧版 .xls，请另存为 .xlsx 或 CSV。');
    try { return parseCsv(new TextDecoder('utf-8',{fatal:true}).decode(buffer)); }
    catch (e) { return parseCsv(new TextDecoder('gb18030').decode(buffer)); }
  }

  /* ---------------- 模糊匹配（2.3.0，纯函数，宁漏报不误报） ----------------
   * 姓名：归一化后全等=3；2 字名只认「形近字单字差」（一字之差很可能是两个人）；
   *       3 字名认编辑距离 1；4 字以上认距离≤2 且同位命中≥2/3。
   * 学号：等长、仅 1 位不同、且该位是手写/OCR 形近数字对。
   * 同名多候选：用识别班级收窄到唯一；收窄不了就整行标「需核对」，不给建议。
   */
  const toHalf = s => String(s || '').replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, '');
  const NAME_VARIANTS = { '峯': '峰', '〇': '零', '尓': '尔' };
  function normName(s) {
    return toHalf(s).replace(/[\s·・．.、\-–—]/g, '').split('').map(c => NAME_VARIANTS[c] || c).join('');
  }
  const CONFUSE = new Set();
  ['曰日','己已','已巳','己巳','未末','分份','玉王','士土','干于','甲由','申电','木术','太犬','人八','白自','月用','刀力','又叉','天夫','史吏','口回','尔尓']
    .forEach(p => { CONFUSE.add(p[0] + p[1]); CONFUSE.add(p[1] + p[0]); });
  const CONFUSE_DIGITS = new Set();
  [['0','8'],['0','6'],['3','5'],['5','6'],['5','8'],['6','8'],['1','7'],['2','7'],['3','9'],['7','9']]
    .forEach(([a,b]) => { CONFUSE_DIGITS.add(a + b); CONFUSE_DIGITS.add(b + a); });

  function editDistance(a, b, cap) {
    cap = cap || 2;
    if (Math.abs(a.length - b.length) > cap) return cap + 1;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      let min = i;
      for (let j = 1; j <= b.length; j++) {
        const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        cur.push(v);
        if (v < min) min = v;
      }
      if (min > cap) return cap + 1;
      prev = cur;
    }
    return prev[b.length];
  }

  function isConfuseDiff(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0, x = '', y = '';
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { diff++; x = a[i]; y = b[i]; if (diff > 1) return false; }
    return diff === 1 && CONFUSE.has(x + y);
  }

  /**
   * 姓名匹配分：3 确定 / 2 高置信 / 1 弱相近（仅作疑似候选）/ 0 不建议。
   * 第十四轮放宽（针对 OCR 抄名误差）：
   * - 三字名：1 字差=2；2 字差但同姓（首字一致）→ 1（如 廖怡涵/廖晗钰、郑世燕/郑芷菡）；
   *   仅尾字相同不算（避免 郑世燕 误连 周燕燕）；
   * - 两字名：形近字=2；1 字差且首/尾至少一字相同 → 1（如 印钦/邱钦）。
   * 弱相近只用于“疑似候选/一键采纳”，默认不自动关联（除非有学号/班级强佐证）。
   */
  function nameScore(rec, p) {
    const a = normName(rec), b = normName(p);
    if (!a || !b) return 0;
    if (a === b) return 3;
    const d = editDistance(a, b, 2);
    if (d > 2) return 0;
    const len = Math.max(a.length, b.length);
    if (len <= 2) {
      if (isConfuseDiff(a, b)) return 2;
      return d === 1 && (a[0] === b[0] || a[a.length - 1] === b[b.length - 1]) ? 1 : 0;
    }
    if (len === 3) {
      if (d === 1) return 2;
      if (d === 2 && a[0] === b[0]) return 1;
      return 0;
    }
    if (d <= 2 && (len - d) / len >= 2 / 3) return 2;
    if (d <= 2 && d > 0 && a[0] === b[0]) return 1;
    return 0;
  }

  /** 学号形近位救回：等长、仅 1 位、形近数字对。 */
  function idRescue(recId, pId) {
    recId = trim(recId); pId = trim(pId);
    if (!recId || !pId || recId.length !== pId.length || recId.length < 4) return false;
    let diff = 0, x = '', y = '';
    for (let i = 0; i < recId.length; i++) if (recId[i] !== pId[i]) { diff++; x = recId[i]; y = pId[i]; if (diff > 1) return false; }
    return diff === 1 && CONFUSE_DIGITS.has(x + y);
  }

  /* ---------------- 第十三轮：学号 / 班级 / 姓名多信号匹配 ----------------
   * 目标：把“学号精确但姓名 OCR 错”“学号被读成片段/少前导零”“班级写成 1/4/高一(2)班”
   * 这些原来只能人工的卷尽量自动/给出可解释候选，同时坚持宁漏不误：
   * - 班级先归一化（1/01/一/一班/高一(1)班/高2029届1班 -> 1班），不在名册班级集合里的
   *   写法一律当“未知”，不当作冲突；
   * - 学号证据：精确 / 形近位 / 一位差 / 去前导零 / 尾部片段；片段或弱证据必须叠加
   *   班级或姓名支撑才自动；
   * - 姓名证据沿用 nameScore；
   * - 输出 auto（自动关联）/ suspect（疑似，一键采纳）/ ambiguous（多候选）/ none。
   */
  const CLASS_CN_NUM = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
  function cnNumber(s) {
    const text = String(s || '');
    if (!text) return NaN;
    if (/^\d+$/.test(text)) return Number(text);
    if (text === '十') return 10;
    if (text.length === 1) return CLASS_CN_NUM[text] || NaN;
    const tenAt = text.indexOf('十');
    if (tenAt >= 0) {
      const left = tenAt === 0 ? 1 : (CLASS_CN_NUM[text[tenAt - 1]] || 0);
      const right = tenAt === text.length - 1 ? 0 : (CLASS_CN_NUM[text[tenAt + 1]] || 0);
      const value = left * 10 + right;
      return value > 0 ? value : NaN;
    }
    return NaN;
  }
  /** 班级归一化键：统一成 "N班"；无法判断（2029/高一/乱码/空）返回 ''。 */
  function classKey(value) {
    let s = toHalf(value).trim().replace(/\s+/g, '').replace(/[（(]/g, '(').replace(/[）)]/g, ')');
    if (!s) return '';
    // 去掉年级/届/级前缀：高一、高二、高三、高2029届、2029届、2029级、高2029级
    let rest = s.replace(/^(?:高[一二三](?:年级)?|高?20\d{2}(?:届|级)(?:高)?)/, '');
    rest = rest.replace(/^高?20\d{2}(?:届|级)/, '');
    if (!rest) return '';
    // 纯数字 1-2 位（可带“班”/括号）：1 / 01 / 1班 / (1) / (1)班
    let m = rest.match(/^\(?(\d{1,2})\)?班?$/);
    if (m) {
      const n = Number(m[1]);
      return n > 0 ? n + '班' : '';
    }
    // 中文数字：一 / 一班 / (一) / (一)班 / 十一班
    m = rest.match(/^\(?([一二三四五六七八九十]{1,3})\)?班?$/);
    if (m) {
      const n = cnNumber(m[1]);
      return Number.isFinite(n) && n > 0 ? n + '班' : '';
    }
    // 高10班 / 10班（rest 去掉“高”前缀后仍带数字）：作为 10班，由名册班级集合决定是否未知
    m = rest.match(/^高?(\d{1,2})班$/);
    if (m) {
      const n = Number(m[1]);
      return n > 0 ? n + '班' : '';
    }
    // 无法解析出数字班级（乙班/十3/实验班/乱码）一律当未知；由名册班级集合决定是否可比。
    return '';
  }
  function idDigits(value) {
    return toHalf(value).replace(/\D/g, '');
  }
  function stripLeadZeros(digits) {
    return String(digits || '').replace(/^0+(?=\d)/, '');
  }
  /**
   * 学号证据。返回 {kind:'exact'|'confusable'|'close'|'fragment', score, suffix?, reasons} 或 null。
   * 说明：exact 包含去前导零/去字母后的相等（如 D0107 与 0107 视为同一学号）。
   */
  function idEvidence(recId, pId) {
    const recRaw = trim(recId), pRaw = trim(pId);
    if (!recRaw || !pRaw) return null;
    const recUp = recRaw.toUpperCase(), pUp = pRaw.toUpperCase();
    if (recUp === pUp) return { kind: 'exact', score: 100, suffix: 0, reasons: ['学号一致'] };
    const recD = idDigits(recRaw), pD = idDigits(pRaw);
    if (!recD || !pD) return null;
    const recN = stripLeadZeros(recD), pN = stripLeadZeros(pD);
    if (recN && pN && recN === pN) {
      // 注意：去前导零/字母后的相等不是“原始学号精确”。例如 OCR 读成 202 时，
      // 名册里可能同时有 0202（二班）和 0302（三班）；如果直接当精确会把 202
      // 误绑到 0202。这里只给 normExact，由后续姓名/班级证据决定，或与 0302
      // 的 close 候选比较后再定。
      return { kind: 'normExact', score: 85, suffix: 0, reasons: ['学号去前导零/字母后一致'] };
    }
    // 等长一位差：先判形近数字对，再判普通一位差；至少 3 位避免 2 位短号乱配
    if (recD.length === pD.length && recD.length >= 3) {
      let diff = 0, x = '', y = '';
      for (let i = 0; i < recD.length; i++) {
        if (recD[i] !== pD[i]) { diff++; x = recD[i]; y = pD[i]; if (diff > 1) break; }
      }
      if (diff === 1) {
        const confuse = CONFUSE_DIGITS.has(x + y);
        return {
          kind: confuse ? 'confusable' : 'close',
          score: confuse ? 78 : 68,
          suffix: 0,
          reasons: [confuse ? '学号形近位（' + x + '↔' + y + '）' : '学号仅 1 位不同'],
        };
      }
    }
    // 去前导零后等长一位差：202 vs 0302 -> 202 vs 302
    if (recN.length === pN.length && recN.length >= 2 && recN !== pN) {
      let diff = 0, x = '', y = '';
      for (let i = 0; i < recN.length; i++) {
        if (recN[i] !== pN[i]) { diff++; x = recN[i]; y = pN[i]; if (diff > 1) break; }
      }
      if (diff === 1) {
        const confuse = CONFUSE_DIGITS.has(x + y);
        return {
          kind: confuse ? 'confusable' : 'close',
          score: confuse ? 72 : 64,
          suffix: 0,
          reasons: [confuse ? '学号形近位（去前导零后）' : '学号相近（去前导零后 1 位不同）'],
        };
      }
    }
    // 第十四轮：OCR 常把 9 位考号抄进“学号”（如 249020429），而名册学号只有 1~42；
    // 这种“超长号 → 短学号”的尾串/前缀匹配基本是巧合（429→29、330→30），会让
    // 姓名本来很接近的正确候选被学号噪声压过。长度差 ≥4 且名册号 ≤3 位时直接忽略。
    if (recD.length - pD.length >= 4 && pD.length <= 3) {
      return null;
    }
    // 尾部片段：OCR 漏掉前导数字/学生只写 1–2 位座号（如 5->0105, 33->0133, 36->0436）。
    const recPad2 = recD.length === 1 ? '0' + recD : recD;
    let suffix = 0;
    const maxSuffix = Math.min(recPad2.length, pD.length);
    while (suffix < maxSuffix && recPad2[recPad2.length - 1 - suffix] === pD[pD.length - 1 - suffix]) suffix++;
    if (suffix >= 2) {
      let score = suffix >= 3 ? 62 : 52;
      let reason = '学号尾部 ' + recPad2.slice(-suffix) + ' 一致';
      if (pD.endsWith(recPad2) || recPad2.endsWith(pD)) {
        score += 10;
        reason = '座号/尾号一致（' + recD + ' → ' + pD + '）';
      }
      return { kind: 'fragment', score, suffix, reasons: [reason] };
    }
    // 短学号被读成前缀（如 2026 读成 202）：仅当 p 以 rec 开头且 rec 长度>=3 时给弱证据
    if (recD.length >= 3 && pD.length > recD.length && pD.startsWith(recD)) {
      return { kind: 'fragment', score: 46, suffix: recD.length, reasons: ['学号前缀片段'] };
    }
    return null;
  }

  function reasonsText(reasons) {
    return Array.from(new Set((reasons || []).filter(Boolean))).join(' + ');
  }

  /**
   * 给一份身份卡做多信号匹配。
   * 返回：{ studentId, studentName, kind, confidence:'auto'|'suspect'|'none',
   *         autoLink, statusHint, reasons:[], ambiguous, candidates:[...], exactId }
   */
  function matchCard(card, roster) {
    const recId = trim(card && card.studentId);
    const recName = trim(card && card.studentName);
    const recCls = classKey(card && card.className);
    const list = Array.isArray(roster) ? roster.filter(p => p && trim(p.studentId)) : [];
    const empty = {
      studentId: '', studentName: '', kind: '', confidence: 'none', autoLink: false,
      statusHint: '未匹配', reasons: [], ambiguous: 0, candidates: [], exactId: false,
    };
    if (!list.length) return empty;
    const rosterClassKeys = new Set();
    for (const p of list) { const k = classKey(p.className); if (k) rosterClassKeys.add(k); }
    // 第十四轮：名册整列没填班级（单班名册常见）→ 班级不可作为姓名匹配的否决条件，
    // 也不能因“班级未知”把唯一姓名命中打回人工。
    const rosterHasClass = rosterClassKeys.size > 0;
    // 识别班级不在名册班级集合中（2029/高10班/乱码等）-> 未知；不当作冲突
    const recClsKnown = recCls && rosterClassKeys.has(recCls) ? recCls : '';
    const classRel = p => {
      const pk = classKey(p.className);
      if (!recClsKnown || !pk) return 'unknown';
      return pk === recClsKnown ? 'match' : 'mismatch';
    };

    // 0.5) 短学号（1–2 位座号，如 33 / 5）+ 识别出班级（如 1班）→ 自动补全为两位班号+两位座号（0133 / 0105）
    const recDigitsOnly = idDigits(recId);
    if (recDigitsOnly.length >= 1 && recDigitsOnly.length <= 2 && recClsKnown) {
      const clsNum = Number(recClsKnown.replace(/班$/, ''));
      if (Number.isFinite(clsNum) && clsNum > 0) {
        const seat2 = recDigitsOnly.padStart(2, '0');
        const candIds = new Set([
          String(clsNum).padStart(2, '0') + seat2,
          String(clsNum) + seat2,
        ]);
        const seatHits = list.filter(
          (p) => candIds.has(idDigits(p.studentId)) && classRel(p) === 'match',
        );
        if (seatHits.length === 1) {
          const hit = seatHits[0];
          const ns = nameScore(recName, hit.studentName);
          if (ns >= 1 || !recName) {
            const reasons = [
              `班号+座号补全（${recClsKnown} ${recDigitsOnly}→${hit.studentId}）`,
              ns >= 3 ? '姓名一致' : ns >= 1 ? '姓名相近' : '',
            ].filter(Boolean);
            return {
              studentId: hit.studentId,
              studentName: hit.studentName,
              kind: 'id_class_seat',
              confidence: 'auto',
              autoLink: true,
              statusHint: '学号匹配',
              reasons,
              ambiguous: 0,
              candidates: [{ studentId: hit.studentId, studentName: hit.studentName, className: hit.className || '', reasons }],
              exactId: true,
            };
          }
        }
      }
    }

    // 1) 学号精确命中：学号是主键，但需要班级/姓名/相近姓名来支撑“姓名 OCR 不符”的自动关联。
    const exactHits = [];
    for (const p of list) {
      const ie = idEvidence(recId, p.studentId);
      if (ie && ie.kind === 'exact') exactHits.push({ p, ie, ns: nameScore(recName, p.studentName), cls: classRel(p) });
    }
    if (exactHits.length) {
      // 名册学号唯一；若历史脏数据有重复，先按姓名/班级排序取最合理并提示
      exactHits.sort((a, b) => (b.ns - a.ns) || ((b.cls === 'match') - (a.cls === 'match')));
      const c = exactHits[0];
      const nameEmpty = !normName(recName);
      const nameExact = c.ns === 3;
      const nameClose = c.ns === 2;
      // 第十四轮：1~2 位短学号常被 OCR 读成班级/座号（如把“2班”读成学号 2），
      // 从而精确命中名册 2 号陈垠嘉；但识别姓名（江悦菡/刘子杨/廖怡涵）明确指向
      // 另一位学生。此时以姓名证据为准，避免把短学号噪声当成学号匹配。
      const recDigits = idDigits(recId);
      if (recDigits.length > 0 && recDigits.length <= 2 && !nameExact && !nameClose) {
        const nameCands = list
          .filter(p => p.studentId !== c.p.studentId)
          .map(p => ({ p, ns: nameScore(recName, p.studentName), cls: classRel(p) }))
          .filter(x => x.ns >= 1)
          .sort((a, b) => (b.ns - a.ns) || ((b.cls === 'match') - (a.cls === 'match')));
        if (nameCands.length) {
          const top = nameCands[0];
          const nearName = nameCands.filter(x => x.ns >= top.ns);
          if (nearName.length === 1) {
            const auto = top.ns >= 2;
            const why = [];
            if (top.ns === 3) why.push('姓名一致');
            else if (top.ns === 2) why.push('姓名 OCR 相近');
            else why.push('姓名仅部分相近');
            if (top.cls === 'match') why.push('班级一致');
            why.push('学号 ' + recId + ' 疑似为班级/座号，姓名证据更强');
            return {
              studentId: top.p.studentId,
              studentName: top.p.studentName,
              kind: '姓名',
              confidence: auto ? 'auto' : 'suspect',
              autoLink: auto,
              statusHint: auto ? '疑似·姓名命中' : '疑似·姓名相近',
              reasons: why,
              ambiguous: 0,
              candidates: nameCands.slice(0, 5).map(x => ({
                studentId: x.p.studentId,
                studentName: x.p.studentName,
                className: x.p.className,
                score: (x.ns === 3 ? 100 : x.ns === 2 ? 72 : 42) + (x.cls === 'match' ? 18 : 0),
                reasons: reasonsText([
                  x.ns === 3 ? '姓名一致' : x.ns === 2 ? '姓名 OCR 相近' : '姓名仅部分相近',
                  x.cls === 'match' ? '班级一致' : '',
                ]),
              })),
              exactId: false,
            };
          }
          return {
            ...empty,
            ambiguous: nearName.length,
            statusHint: '需核对·候选 ' + nearName.length + ' 人',
            candidates: nearName.slice(0, 5).map(x => ({
              studentId: x.p.studentId,
              studentName: x.p.studentName,
              className: x.p.className,
              score: x.ns === 3 ? 100 : x.ns === 2 ? 72 : 42,
              reasons: reasonsText([
                x.ns === 3 ? '姓名一致' : x.ns === 2 ? '姓名 OCR 相近' : '姓名仅部分相近',
              ]),
            })),
            reasons: ['短学号与姓名指向不同学生，无法唯一确定'],
            exactId: true,
          };
        }
      }
      // 学号精确命中 A，但 A 的姓名/班级证据与识别不符时，检查是否存在
      // “姓名完全一致 + 班级一致”的唯一 B。典型：批次-083（OCR 学号 0430 命中
      // 四班王姝雯，但姓名是邹芷妍、班级三班；实际应为 0340 邹芷妍 三班）。
      const strongOthers = list.filter(p =>
        p.studentId !== c.p.studentId &&
        nameScore(recName, p.studentName) === 3 &&
        classRel(p) === 'match'
      );
      const doubleNeg = !nameEmpty && !nameExact && !nameClose && c.cls === 'mismatch';
      if (strongOthers.length) {
        if (doubleNeg && strongOthers.length === 1) {
          const b = strongOthers[0];
          return {
            studentId: b.studentId,
            studentName: b.studentName,
            kind: '姓名',
            confidence: 'auto',
            autoLink: true,
            statusHint: '疑似·姓名命中',
            reasons: ['姓名一致', '班级一致', '学号 ' + recId + ' 指向 ' + c.p.studentName + '，但姓名与班级均不符；按姓名+班级纠正'],
            ambiguous: 0,
            candidates: [
              { studentId: b.studentId, studentName: b.studentName, className: b.className, score: 118, reasons: '姓名一致 + 班级一致' },
              { studentId: c.p.studentId, studentName: c.p.studentName, className: c.p.className, score: 100 + (nameExact ? 20 : 0) + (c.cls === 'match' ? 10 : 0), reasons: '学号一致（姓名/班级冲突）' },
            ],
            exactId: false,
          };
        }
        // A 与 B 各有强证据（学号 vs 姓名+班级）或同分候选 -> 人工核对
        const conflictCandidates = [
          { studentId: c.p.studentId, studentName: c.p.studentName, className: c.p.className, score: 100 + (nameExact ? 20 : nameClose ? 10 : 0) + (c.cls === 'match' ? 10 : 0), reasons: '学号一致' + (nameExact ? ' + 姓名一致' : nameClose ? ' + 姓名相近' : '') + (c.cls === 'match' ? ' + 班级一致' : '') },
          ...strongOthers.map(p => ({ studentId: p.studentId, studentName: p.studentName, className: p.className, score: 118, reasons: '姓名一致 + 班级一致' })),
        ];
        return {
          ...empty,
          ambiguous: conflictCandidates.length,
          statusHint: '需核对·候选 ' + conflictCandidates.length + ' 人',
          reasons: ['学号与姓名/班级指向不同学生，无法唯一确定'],
          candidates: conflictCandidates.slice(0, 5),
          exactId: true,
        };
      }
      const reasons = ['学号一致'];
      let auto = false;
      if (nameExact) { auto = true; reasons.push('姓名一致'); if (c.cls === 'mismatch') reasons.push('班级 OCR 不符'); }
      else if (nameClose) { auto = true; reasons.push('姓名 OCR 相近'); if (c.cls === 'match') reasons.push('班级一致'); }
      else if (c.cls === 'match') { auto = true; reasons.push('班级一致'); if (!nameEmpty) reasons.push('姓名 OCR 不符'); else reasons.push('姓名未识别'); }
      else if (nameEmpty && c.cls !== 'mismatch') { auto = true; reasons.push('姓名未识别'); reasons.push('班级未识别'); }
      else {
        // 学号精确，但姓名远且班级未知/冲突：保留人工/候选，不自动冒险
        auto = false;
        reasons.push(nameEmpty ? '姓名未识别' : '姓名 OCR 不符');
        reasons.push(c.cls === 'mismatch' ? '班级不一致' : '班级无法核对');
      }
      let statusHint;
      if (!auto) statusHint = '姓名或班级不符';
      else if (nameExact) statusHint = c.cls === 'mismatch' ? '学号匹配·班级不符' : '学号匹配';
      else if (nameClose) statusHint = '学号匹配·姓名不符';
      else if (c.cls === 'match') statusHint = '学号匹配·姓名不符';
      else statusHint = '学号匹配';
      return {
        studentId: c.p.studentId,
        studentName: c.p.studentName,
        kind: '学号',
        confidence: auto ? 'auto' : 'suspect',
        autoLink: auto,
        statusHint,
        reasons,
        ambiguous: 0,
        candidates: exactHits.slice(0, 5).map(h => ({
          studentId: h.p.studentId, studentName: h.p.studentName, className: h.p.className,
          score: 100 + (h.ns === 3 ? 20 : h.ns === 2 ? 10 : 0) + (h.cls === 'match' ? 10 : 0),
          reasons: reasonsText(['学号一致', h.ns === 3 ? '姓名一致' : h.ns === 2 ? '姓名 OCR 相近' : '', h.cls === 'match' ? '班级一致' : '']),
        })),
        exactId: true,
      };
    }

    // 2) 非精确学号：在所有名册学生上组合 姓名/学号/班级 证据打分。
    const cands = [];
    for (const p of list) {
      const ie = idEvidence(recId, p.studentId); // 只可能是 confusable/close/fragment
      const ns = nameScore(recName, p.studentName);
      const cls = classRel(p);
      if (!ie && !ns) continue; // 班级单独不能定位到人
      let score = 0;
      const reasons = [];
      if (ns === 3) { score += 100; reasons.push('姓名一致'); }
      else if (ns === 2) { score += 72; reasons.push('姓名 OCR 相近'); }
      else if (ns === 1) { score += 42; reasons.push('姓名仅部分相近'); }
      if (ie) {
        score += ie.score;
        reasons.push(...(ie.reasons || []));
      }
      if (cls === 'match') { score += 18; reasons.push('班级一致'); }
      else if (cls === 'mismatch') { score -= 14; reasons.push('班级不一致'); }
      else if (recCls && rosterHasClass) { reasons.push('班级写法不在名册中'); }
      else if (recCls && !rosterHasClass) { reasons.push('名册未提供班级'); }
      if (ns && ie && cls === 'match') score += 8;
      cands.push({ p, ie, ns, cls, score, reasons });
    }
    if (!cands.length) return empty;
    cands.sort((a, b) => b.score - a.score);
    const topScore = cands[0].score;
    // 10 分以内算近似候选：例如 202 对 0202(normExact) 与 0302(close+班级) 时，
    // 三班语境下 0302 82 vs 0202 71 可唯一；若分差更小则交人工。
    const near = cands.filter(c => c.score >= topScore - 10);
    // 多种证据互相冲突且分数接近 -> 候选并列，交人工
    if (near.length > 1) {
      return {
        ...empty,
        ambiguous: near.length,
        statusHint: '需核对·候选 ' + near.length + ' 人',
        candidates: near.slice(0, 5).map(c => ({
          studentId: c.p.studentId, studentName: c.p.studentName, className: c.p.className,
          score: c.score, reasons: reasonsText(c.reasons),
        })),
        reasons: ['多个候选证据接近，无法唯一确定'],
      };
    }
    const best = cands[0];
    const nameEmpty = !normName(recName);
    const strongId = Boolean(
      best.ie &&
        (best.ie.kind === 'normExact' ||
          best.ie.kind === 'confusable' ||
          best.ie.kind === 'close' ||
          (best.ie.kind === 'fragment' && best.ie.suffix >= 3)),
    );
    let auto = false;
    if (best.ns === 3) {
      // 姓名完全一致：名册未提供班级（单班名册整列空）时，唯一姓名即可自动；
      // 有班级信息时仍要求班级不冲突且有班级/学号佐证，避免同名跨班误绑。
      auto = !rosterHasClass || (best.cls !== 'mismatch' && (best.cls === 'match' || Boolean(best.ie)));
      if (auto) {
        if (!rosterHasClass) best.reasons.push('名册未提供班级，按姓名匹配');
      } else {
        best.reasons.push('仅姓名一致，缺少班级/学号佐证，需人工确认');
      }
    } else if (best.ns === 2) {
      // 姓名 OCR 相近：名册未提供班级时唯一相近姓名即可自动（1 字差 OCR 常见）；
      // 有班级信息时仍要求班级一致或强学号证据，班级明确冲突留给人工。
      auto = !rosterHasClass || (best.cls !== 'mismatch' && (best.cls === 'match' || strongId));
      if (auto) {
        if (!rosterHasClass) best.reasons.push('名册未提供班级，按姓名相近匹配');
      } else {
        best.reasons.push('姓名相近但缺少班级/强学号佐证，需人工确认');
      }
    } else if (best.ns === 1) {
      // 姓名仅部分相近（2 字差/两字名 1 字差）：只作为疑似候选/一键采纳，不自动；
      // 除非另有强学号/班级佐证（当前这些案例没有，保持保守）。
      auto = false;
      best.reasons.push('姓名仅部分相近，需人工确认');
    } else if (best.ie) {
      // 没有姓名支撑（姓名空缺或 OCR 完全不符）：只认「强学号证据 + 班级一致（或名册无班级）+ 姓名空缺」；
      // 姓名明确不符、或只有 2 位尾片段、或班级冲突 -> 只给疑似。
      auto = nameEmpty && (best.cls === 'match' || !rosterHasClass) && strongId;
      if (auto && !rosterHasClass) best.reasons.push('名册未提供班级，按强学号匹配');
      if (!auto) best.reasons.push(nameEmpty ? '缺少姓名佐证' : '姓名 OCR 不符，仅学号/班级线索');
    }
    // 若最高分低于阈值（例如只有 2 位尾片段 + 无班级 + 无姓名）不自动
    if (auto && best.score < 50) auto = false;
    // 无姓名且无学号证据时不自动（理论上不会进候选，双保险）
    if (auto && nameEmpty && !best.ie) auto = false;
    // 非精确学号里，姓名（含 OCR 相近）优先决定 kind，E2E/历史 matchKind 保持 学号/姓名 二元。
    // 弱相近（ns=1）若同时有学号证据仍归“学号”（如陈日耀临/37→0537 保持学号类），
    // 纯弱姓名候选（如印钦/邱钦、郑世燕/郑芷菡）归“姓名”。
    const kind = best.ns >= 2 || (best.ns === 1 && !best.ie) ? '姓名' : '学号';
    const statusHint = auto
      ? kind === '姓名'
        ? '疑似·姓名命中'
        : '疑似·学号+班级命中'
      : best.ns === 1
        ? '疑似·姓名相近'
        : kind === '姓名'
          ? '疑似·姓名命中'
          : '疑似·学号形近';
    return {
      studentId: best.p.studentId,
      studentName: best.p.studentName,
      kind,
      confidence: auto ? 'auto' : 'suspect',
      autoLink: auto,
      statusHint,
      reasons: best.reasons,
      ambiguous: 0,
      candidates: cands.slice(0, 5).map(c => ({
        studentId: c.p.studentId, studentName: c.p.studentName, className: c.p.className,
        score: c.score, reasons: reasonsText(c.reasons),
      })),
      exactId: false,
    };
  }

  /**
   * 给一份卡找疑似候选（向后兼容旧调用）：
   * 唯一候选返回 {studentId,studentName,kind,reasons,autoLink,...}；
   * 多候选返回 {ambiguous:n,candidates}。
   */
  function suggestFor(card, roster) {
    const res = matchCard(card, roster);
    if (res.ambiguous) {
      return { ambiguous: res.ambiguous, candidates: res.candidates || [] };
    }
    if (!res.studentId) return null;
    return {
      studentId: res.studentId,
      studentName: res.studentName || '',
      kind: res.kind || '',
      reasons: res.reasons || [],
      autoLink: Boolean(res.autoLink),
      confidence: res.confidence,
      candidates: res.candidates || [],
    };
  }

  function identity(group) {
    const p = group?.files[0]?.rosterIdentity;
    return p ? {studentId:trim(p.studentId),studentName:trim(p.studentName),className:trim(p.className)} : {};
  }
  function current(g) {
    const p = identity(g), res = groupResult(g) || {}, omr = groupOmrResult(g) || {};
    return {
      studentId:trim(p.studentId ?? res.studentId) || trim(omr.studentId),
      studentName:trim(p.studentName || res.studentName || omr.studentName),
      className:trim(p.className || res.className || res.class || omr.className)
    };
  }
  function preview(roster, groups, autoAdopt) {
    const byId = new Map(roster.map(p=>[p.studentId,p]));
    const cards = groups.map(current), counts = new Map();
    for (const c of cards) counts.set(c.studentId,(counts.get(c.studentId)||0)+1);
    let suspect = 0, ambiguous = 0;
    // 一行占一个学号：精确匹配与自动采纳的疑似都先登记，后来的行不再重复预填
    // （两行都预填同一学号会在「确认保存」时才报重复，白填一遍）。
    const claimed = new Set();
    const claim = (id) => { if (!id || claimed.has(id)) return false; claimed.add(id); return true; };
    const rows = cards.map((c,i) => {
      const p = byId.get(c.studentId);
      const conflict = p && ((c.studentName && c.studentName!==p.studentName) ||
        (c.className && p.className && c.className!==p.className));
      let status = !c.studentId ? '缺少学号' : counts.get(c.studentId)>1 ? '答卷学号重复'
        : !p ? '未匹配' : conflict ? '姓名或班级不符'
        : identity(groups[i]).studentId ? '已关联' : '学号匹配';
      let suggested = status==='学号匹配' ? c.studentId : '';
      if (suggested || status==='已关联') claim(suggested || c.studentId);
      let suggest = null;
      // 2.3.0：仅当学号没有精确命中（未匹配/缺少学号）才试模糊——学号始终是第一主键。
      if (!p && (status==='未匹配' || status==='缺少学号')) {
        const s = suggestFor(c, roster);
        if (s && s.ambiguous) { status = '需核对·候选 ' + s.ambiguous + ' 人'; ambiguous++; }
        else if (s) {
          suggest = s; suspect++;
          status = s.kind === '学号' ? '疑似·学号形近' : '疑似·姓名命中';
          if (autoAdopt && claim(s.studentId)) suggested = s.studentId;
        }
      }
      return {card:c, status, suggested, suggest};
    });
    return {rows, byId, absent:roster.filter(p=>!counts.has(p.studentId)), suspect, ambiguous};
  }
  function absent() {
    return state.roster?.length ? preview(state.roster,buildAllGroups()).absent : [];
  }
  function apply(roster,groups,choices) {
    const byId = new Map(roster.map(p=>[p.studentId,p]));
    const taken = new Set();
    // 先验证全部选择；允许暂存未解决的重复答卷，但不得把新关联写到已占用的学号。
    groups.forEach((g,i) => { if (!choices[i]) taken.add(current(g).studentId); });
    const changes = groups.map((g,i) => {
      const id = choices[i];
      if (!id) return null;
      const p = byId.get(id);
      if (!p) throw Error('名册中找不到学号 '+id);
      if (taken.has(id)) throw Error('关联学号重复，请核对答卷：'+id);
      taken.add(id);
      return {studentId:id, studentName:trim(p.studentName), className:trim(p.className) || current(g).className};
    });
    changes.forEach((p,i) => {
      if (!p) return;
      const g = groups[i];
      recordRevision(g,'名册关联');
      g.files[0].rosterIdentity = p;
      for (const file of g.files) {
        if (file.result) Object.assign(file.result,p);
        if (file.omrResult) Object.assign(file.omrResult,p);
      }
    });
    state.roster = roster;
  }

  const describe = p => [p.studentId,p.studentName,p.className].filter(Boolean).join(' · ');
  function open() {
    const {dialog,button} = window.WYDesk;
    const d = dialog('学生名册与答卷核对');
    const bar = el('div','wy-roster-bar');
    const sel = el('select');
    sel.setAttribute('aria-label','当前名册');
    const file = el('input');
    file.type='file';
    file.accept='.csv,.xlsx';
    file.setAttribute('aria-label','选择学生名册');
    file.hidden=true;
    const btnUpload = button('＋ 上传新名册', () => file.click());
    const btnRename = button('改名', () => {
      const e = rosterActiveEntry();
      if (!e) { error.textContent = '还没有可改名的名册。'; return; }
      const inp = el('input');
      inp.value = e.name; inp.maxLength = 40;
      info.textContent = '';
      info.append(el('label','','名册名 '), inp, button('保存名称', () => { rosterRenameEntry(e.id, inp.value); drawAll(); }));
    });
    let delArmed = 0;
    const btnDel = button('删除', () => {
      const e = rosterActiveEntry();
      if (!e) { error.textContent = '还没有可删除的名册。'; return; }
      if (Date.now() - delArmed > 4000) { delArmed = Date.now(); btnDel.textContent = '再点一次确认删除'; return; }
      delArmed = 0; btnDel.textContent = '删除';
      const nm = e.name;
      rosterRemoveEntry(e.id);
      error.textContent = '';
      drawAll();
      toast('已删除名册「' + nm + '」；已写入的学号关联保持不变', 'ok', 6000);
    });
    bar.append(el('label','','当前名册'), sel, btnUpload, btnRename, btnDel);
    const info = el('p','wy-roster-info');
    const error = el('p');
    error.setAttribute('role','alert');
    const body = el('div');
    d.append(el('p','','首行填写学号、姓名和班级（可选）。支持 CSV 和 XLSX 第一张工作表。请将学号列设为文本，保留前导零。'),
      bar,file,info,error,body);

    function drawAll() {
      sel.innerHTML = '';
      sel.append(new Option('（无）',''));
      for (const e of (state.rosterLib || [])) sel.append(new Option(e.name + ' · ' + e.count + ' 人', e.id));
      sel.value = state.rosterActiveId || '';
      const e = rosterActiveEntry();
      if (e) {
        const when = e.createdAt ? new Date(e.createdAt).toLocaleString('zh-CN', { hour12: false }).slice(0, 16) : '—';
        info.textContent = e.name + ' · ' + e.count + ' 人 · 导入于 ' + when
          + (e.fileName ? ' · 来源：' + e.fileName : '')
          + '　　名册存本机、跨考试共用；「确认保存」只把学号关联写入当前任务。';
      } else {
        info.textContent = '还没有名册：点「＋ 上传新名册」导入。上传即入库留痕，不需要先点确认。';
      }
      drawTable();
      syncRosterBadges();
    }
    function drawTable() {
      body.replaceChildren();
      const entry = rosterActiveEntry();
      if (!entry || !entry.students.length) {
        body.append(el('p','','上传名册后，这里显示每份答卷的核对结果。'));
        return;
      }
      const roster = entry.students;
      const groups = buildAllGroups();
      const auto = !!state.rosterAutoAdopt;
      const {rows, byId, absent:missing, suspect, ambiguous} = preview(roster,groups,auto);
      const sum = el('p','wy-roster-sum');
      sum.textContent = '名册 ' + roster.length + ' 人 · 答卷 ' + groups.length + ' 份 · 已预填 '
        + rows.filter(r=>r.suggested).length + ' 份 · 疑似 ' + suspect + ' 份 · 需核对 ' + ambiguous
        + ' 份 · 未收卷 ' + missing.length + ' 人';
      const chk = el('input');
      chk.type='checkbox';
      chk.checked=auto;
      chk.onchange=()=>{ state.rosterAutoAdopt=chk.checked; saveSettings(); drawTable(); };
      const switchRow = el('label','mini-check');
      switchRow.append(chk, '自动采纳高置信疑似（默认关；开启后疑似行直接预填，仍可逐行清空撤销）');
      const options = el('datalist');
      options.id='wy-roster-'+Date.now();
      for (const p of roster) options.append(new Option(describe(p),p.studentId));
      const details = el('details');
      details.append(el('summary','','未收卷 '+missing.length+' 人（名册有、答卷无）'),el('p','',missing.map(describe).join('；')));
      const table = el('table'), head = el('tr'), wrap = el('div');
      wrap.style.cssText='max-height:43vh;overflow:auto';
      wrap.append(table);
      for (const label of ['答卷','现有身份','核对结果','关联学号','名册姓名 / 班级']) head.append(el('th','',label));
      table.append(head);
      const inputs = rows.map((row,i) => {
        const tr = el('tr'), input = el('input'), cell = el('td'), infoCell = el('td');
        input.setAttribute('list',options.id);
        input.setAttribute('aria-label',groups[i].name+' 关联学号');
        input.style.width='9em';
        input.placeholder='留空不改';
        input.value=row.suggested;
        input.oninput=()=>{
          const id=trim(input.value) || row.card.studentId, p=byId.get(id);
          infoCell.textContent=p ? [p.studentName,p.className].filter(Boolean).join(' / ') : id ? '无此学号' : '—';
        };
        input.oninput();
        const statusCell = el('td','',row.status);
        if (row.suggest) statusCell.className = 'wy-suspect';
        if (row.status.indexOf('需核对') === 0) statusCell.className = 'wy-danger-text';
        if (row.suggest && !auto) input.classList.add('wy-suspect-input');
        cell.append(input);
        if (row.suggest && !auto) {
          // 未开自动采纳：疑似行不预填，给「采纳」按钮，点一下才写入输入框（确认保存前不落库）
          cell.append(el('br'), button('采纳 ' + row.suggest.studentId + ' · ' + row.suggest.studentName, (b) => {
            input.value = row.suggest.studentId;
            input.oninput();
            input.classList.remove('wy-suspect-input');
            b.remove();
          }));
        }
        tr.append(el('td','',groups[i].name),el('td','',describe(row.card)||'—'),statusCell,cell,infoCell);
        table.append(tr);
        return input;
      });
      const save = button('确认保存名册与关联',()=>{
        try {
          const latest=buildAllGroups();
          if (groups.length!==latest.length || groups.some((g,i)=>g.id!==latest[i].id ||
              JSON.stringify(current(latest[i]))!==JSON.stringify(rows[i].card))) throw Error('答卷已变化，请重新打开核对。');
          apply(roster,latest,inputs.map(input=>trim(input.value)));
        } catch(e) { error.textContent=e.message; return; }
        saveSettings();
        d.close();
        renderScores();
        renderStats();
        toast('已保存名册 '+roster.length+' 人');
      });
      body.append(sum, switchRow,
        el('p','','输入学号可手动关联，留空保留现有身份。名册库切换不会自动改写已确认的关联。'),
        options,details,wrap,save);
    }
    sel.onchange = () => { rosterSetActive(sel.value); error.textContent=''; drawAll(); };
    file.onchange = async () => {
      const chosen=file.files[0];
      if (!chosen) return;
      file.disabled=true;
      error.textContent='正在读取…';
      try {
        const students = await read(chosen);
        const entry = rosterAddEntry(students, chosen.name);
        if (!entry) { error.textContent='名册库已达本机上限，请先删除旧名册。'; return; }
        error.textContent='';
        drawAll();
        toast('名册已入库：' + entry.name + '（' + entry.count + ' 人）', 'ok');
      }
      catch(e) { error.textContent=e.message; }
      finally { file.disabled=false; file.value=''; }
    };
    drawAll();
  }
  window.WYRoster = {open, absent, identity, parseCsv, read, preview, apply, current,
    normName, nameScore, idRescue, suggestFor, editDistance,
    classKey, idEvidence, matchCard};
})();
