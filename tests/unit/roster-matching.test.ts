import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);

type Student = { studentId: string; studentName: string; className: string };
const roster = (items: Array<[string, string, string]>): Student[] =>
  items.map(([studentId, studentName, className]) => ({ studentId, studentName, className }));

function loadRoster(): any {
  return require(coreEntry).roster;
}

describe('第十三轮：名册学号/班级/姓名多信号匹配', () => {
  it('班级归一化：1/一/1班/高一(1)班/高2029届1班 -> 1班；2029/高一/十3/乱码 -> 未知', () => {
    const r = loadRoster();
    for (const input of ['1', '01', '一', '一班', '1班', '高一(1)班', '高一（1）班', '高一1班', '高2029届1班', '2029届1班']) {
      expect(r.classKey(input), input).toBe('1班');
    }
    expect(r.classKey('二')).toBe('2班');
    expect(r.classKey('3班')).toBe('3班');
    expect(r.classKey('高一(3)')).toBe('3班');
    expect(r.classKey('高一三班')).toBe('3班');
    for (const input of ['2029', '高一', '十3', 'class', '什志华', '乙班', '考号', '']) {
      expect(r.classKey(input), input).toBe('');
    }
    expect(r.classKey('高10班')).toBe('10班');
  });

  it('学号证据：原始精确 / 去前导零 / 形近 / 一位差 / 尾片段 / 无关', () => {
    const r = loadRoster();
    expect(r.idEvidence('2026001', '2026001').kind).toBe('exact');
    // 去前导零不是 exact：202 可能来自 0202 或 0302，需配合班级/姓名
    expect(r.idEvidence('202', '0202').kind).toBe('normExact');
    expect(r.idEvidence('202', '0302').kind).toBe('close');
    expect(r.idEvidence('0107', '0107').kind).toBe('exact');
    expect(r.idEvidence('107', '0107').kind).toBe('normExact');
    // 形近数字对（0/8、1/7 等）
    expect(r.idEvidence('0128', '0120').kind).toBe('confusable');
    expect(r.idEvidence('36', '0436').kind).toBe('fragment');
    expect(r.idEvidence('D20231', '0231').kind).toBe('fragment');
    expect(r.idEvidence('2320232', '0232').kind).toBe('fragment');
    expect(r.idEvidence('5024', '0524').kind).toBe('fragment');
    expect(r.idEvidence('D235', '0235').kind).toBe('normExact');
    expect(r.idEvidence('0430', '0340')).toBeNull();
    expect(r.idEvidence('2026099', '2026002')).toBeNull();
    expect(r.idEvidence('', '0101')).toBeNull();
  });

  it('精确学号 + 班级/姓名支撑：干净匹配自动、OCR 姓名差异自动并提示', () => {
    const r = loadRoster();
    const list = roster([
      ['2026001', '张三', '高一(1)班'],
      ['0138', '朱孝宸', '一班'],
      ['0119', '冉恩其', '一班'],
      ['0123', '滕荷淼', '一班'],
      ['0125', '王境颐', '一班'],
      ['0103', '柴佳晨', '一班'],
    ]);
    const exact = r.matchCard({ studentId: '2026001', studentName: '张三', className: '高一(1)班' }, list);
    expect(exact).toMatchObject({ exactId: true, autoLink: true, studentId: '2026001', statusHint: '学号匹配' });

    // 学号精确 + 姓名 OCR 不符 + 班级一致 -> 自动（批次-012/022 类）
    const byClass = r.matchCard({ studentId: '0125', studentName: '王晓丽', className: '1' }, list);
    expect(byClass).toMatchObject({ exactId: true, autoLink: true, studentId: '0125', statusHint: '学号匹配·姓名不符' });
    expect(byClass.reasons.join('+')).toContain('班级一致');
    expect(byClass.reasons.join('+')).toContain('姓名 OCR 不符');

    // 学号精确 + 姓名一位差 + 班级 OCR 不符 -> 自动（批次-013）
    const byClose = r.matchCard({ studentId: '0119', studentName: '冉思其', className: '高一(3)班' }, list);
    expect(byClose).toMatchObject({ exactId: true, autoLink: true, studentId: '0119', statusHint: '学号匹配·姓名不符' });
    expect(byClose.reasons.join('+')).toContain('姓名 OCR 相近');

    // 学号精确 + 姓名远 + 班级未知 -> 不自动（批次-022 朱秀爱/朱孝宸）
    const unknownClass = r.matchCard({ studentId: '0138', studentName: '朱秀爱', className: '高10班' }, list);
    expect(unknownClass).toMatchObject({ exactId: true, autoLink: false, studentId: '0138', statusHint: '姓名或班级不符' });

    // 学号精确 + 姓名相近（滕荷雅/滕荷淼）+ 班级一致
    const closeName = r.matchCard({ studentId: '0123', studentName: '滕荷雅', className: '1' }, list);
    expect(closeName).toMatchObject({ autoLink: true, studentId: '0123', statusHint: '学号匹配·姓名不符' });

    // 学号精确 + 姓名相近 + 班级未知（批次-009 类）
    const closeUnknown = r.matchCard({ studentId: '0103', studentName: '柴传晨', className: '2029' }, list);
    expect(closeUnknown).toMatchObject({ autoLink: true, studentId: '0103', statusHint: '学号匹配·姓名不符' });
  });

  it('学号精确命中 A 但姓名/班级双否定、唯一 B 姓名+班级一致 -> 纠正到 B（批次-083）', () => {
    const r = loadRoster();
    const list = roster([
      ['0430', '王姝雯', '四班'],
      ['0340', '邹芷妍', '三班'],
      ['0302', '陈芷豪', '三班'],
    ]);
    const res = r.matchCard({ studentId: '0430', studentName: '邹芷妍', className: '3' }, list);
    expect(res).toMatchObject({ autoLink: true, studentId: '0340', studentName: '邹芷妍', exactId: false });
    expect(res.reasons.join('+')).toContain('姓名一致');
    expect(res.reasons.join('+')).toContain('班级一致');
  });

  it('202 去前导零不直接抢 0202：三班语境优先 0302（批次-086）', () => {
    const r = loadRoster();
    const list = roster([
      ['0202', '陈垠嘉', '二班'],
      ['0302', '陈芷豪', '三班'],
      ['0232', '严禹涵', '二班'],
    ]);
    const res = r.matchCard({ studentId: '202', studentName: '', className: '高一三班' }, list);
    expect(res).toMatchObject({ autoLink: true, studentId: '0302', studentName: '陈芷豪', kind: '学号' });
    expect(res.reasons.join('+')).toContain('班级一致');

    // 班级/姓名都没有时，不能把 202 直接自动绑到 0202
    const bare = r.matchCard({ studentId: '202', studentName: '', className: '' }, list);
    expect(bare.autoLink).toBe(false);
  });

  it('学号片段/尾号：10/D20231/36/5024 结合班级/姓名救回；D235 无佐证仅疑似', () => {
    const r = loadRoster();
    const list = roster([
      ['0110', '蒋昇原', '一班'],
      ['0231', '徐菲阳', '二班'],
      ['0235', '于晓晗', '二班'],
      ['0436', '袁浩天', '四班'],
      ['0524', '秦瑞妍', '五班'],
      ['0537', '陈曜临', '五班'],
    ]);
    expect(r.matchCard({ studentId: '10', studentName: '蒋异原', className: '1' }, list)).toMatchObject({ autoLink: true, studentId: '0110' });
    expect(r.matchCard({ studentId: 'D20231', studentName: '徐菲阳', className: '2' }, list)).toMatchObject({ autoLink: true, studentId: '0231' });
    expect(r.matchCard({ studentId: '36', studentName: '袁浩天', className: '4' }, list)).toMatchObject({ autoLink: true, studentId: '0436' });
    const qin = r.matchCard({ studentId: '5024', studentName: '秦瑞坤', className: '5' }, list);
    expect(qin).toMatchObject({ autoLink: true, studentId: '0524', kind: '姓名' });
    expect(qin.reasons.join('+')).toContain('班级一致');

    // D235：去前导零一致，但无姓名/班级佐证 -> 只能疑似，不自动
    const d235 = r.matchCard({ studentId: 'D235', studentName: '', className: '' }, list);
    expect(d235).toMatchObject({ autoLink: false, studentId: '0235', kind: '学号' });
    expect(d235.confidence).toBe('suspect');
  });

  it('姓名一致/相近 + 班级：姓名+班级自动；仅姓名或仅有弱线索保持疑似（批次-148/141/155）', () => {
    const r = loadRoster();
    const list = roster([
      ['0107', '桂思齐', '一班'],
      ['0110', '蒋昇原', '一班'],
      ['0424', '彭紫菡', '四班'],
      ['0521', '刘子墨', '五班'],
      ['0537', '陈曜临', '五班'],
    ]);
    // 批次-003：无学号，姓名一致 + 班级一致 -> 自动
    expect(r.matchCard({ studentId: '', studentName: '桂思齐', className: '1' }, list)).toMatchObject({ autoLink: true, studentId: '0107' });
    // 批次-025：姓名相近 + 学号片段 + 班级一致 -> 自动
    expect(r.matchCard({ studentId: '10', studentName: '蒋异原', className: '1' }, list)).toMatchObject({ autoLink: true, studentId: '0110', kind: '姓名' });
    // 批次-148：只有姓名一致，无班级/学号 -> 疑似（宁可人工确认）
    const onlyName = r.matchCard({ studentId: '', studentName: '刘子墨', className: '' }, list);
    expect(onlyName).toMatchObject({ autoLink: false, studentId: '0521', kind: '姓名' });
    expect(onlyName.reasons.join('+')).toContain('需人工确认');
    // 批次-141：姓名相近，无班级/学号 -> 疑似
    const closeOnly = r.matchCard({ studentId: '', studentName: '彭紫燕', className: '' }, list);
    expect(closeOnly).toMatchObject({ autoLink: false, studentId: '0424', kind: '姓名' });
    // 批次-155：姓名 OCR 差得远，只有 2 位尾号+班级 -> 不自动
    const farName = r.matchCard({ studentId: '37', studentName: '陈日耀临', className: '5' }, list);
    expect(farName).toMatchObject({ autoLink: false, studentId: '0537', kind: '学号' });
  });

  it('E2E 名册语义：精确 2026001 保持学号匹配；李晓明/李小明 相近只给疑似；同名同班多候选需核对', () => {
    const r = loadRoster();
    // 缓存版名册：李小明 高一(1)班；卡 2026099/李晓明/高一(2)班 -> 姓名 d1 + 班级冲突 -> 疑似
    const cacheRoster = roster([
      ['2026001', '张三', '高一(1)班'],
      ['2026002', '李小明', '高一(1)班'],
      ['2026003', '王五', '高一(1)班'],
    ]);
    const fuzzyCache = r.matchCard({ studentId: '2026099', studentName: '李晓明', className: '高一(2)班' }, cacheRoster);
    expect(fuzzyCache).toMatchObject({ autoLink: false, studentId: '2026002', kind: '姓名', statusHint: '疑似·姓名命中' });
    expect(r.suggestFor({ studentId: '2026099', studentName: '李晓明', className: '高一(2)班' }, cacheRoster)).toMatchObject({
      studentId: '2026002',
      kind: '姓名',
    });

    // 重生成版名册：李晓明 高一(2)班 -> 姓名一致 + 班级一致 -> autoLink，但预览状态仍由 service 保持 疑似·姓名命中
    const regenRoster = roster([
      ['2026001', '张三', '高一(1)班'],
      ['2026002', '李晓明', '高一(2)班'],
      ['2026003', '王五', '高一(3)班'],
    ]);
    const fuzzyRegen = r.matchCard({ studentId: '2026099', studentName: '李晓明', className: '高一(2)班' }, regenRoster);
    expect(fuzzyRegen).toMatchObject({ autoLink: true, studentId: '2026002', kind: '姓名', statusHint: '疑似·姓名命中' });
    expect(r.suggestFor({ studentId: '2026099', studentName: '李晓明', className: '高一(2)班' }, regenRoster)).toMatchObject({
      studentId: '2026002',
      kind: '姓名',
      autoLink: true,
    });

    // 同班同名两人：无其他证据时不能自动
    const twins = roster([
      ['2026010', '张伟', '高一(1)班'],
      ['2026011', '张伟', '高一(1)班'],
    ]);
    const ambiguous = r.matchCard({ studentId: '2026099', studentName: '张伟', className: '1' }, twins);
    expect(ambiguous.ambiguous).toBe(2);
    expect(ambiguous.autoLink).toBe(false);
    expect(ambiguous.statusHint).toContain('需核对');

    // 36 无班级无姓名：多个尾号候选 -> 多候选需核对
    const many = roster([
      ['0136', '甲', '一班'],
      ['0236', '乙', '二班'],
      ['0336', '丙', '三班'],
      ['0436', '丁', '四班'],
      ['0536', '戊', '五班'],
    ]);
    const amb = r.matchCard({ studentId: '36', studentName: '', className: '' }, many);
    expect(amb.ambiguous).toBeGreaterThan(1);
    expect(amb.autoLink).toBe(false);
  });

  it('单班名册未填班级（2班半期真实数据）：姓名精确/1字差自动，2字差疑似，短学号/长考号不抢姓名', () => {
    const r = loadRoster();
    const list = roster([
      ['1', '陈逸涵', ''],
      ['2', '陈垠嘉', ''],
      ['3', '董家妤', ''],
      ['9', '江悦菡', ''],
      ['15', '廖晗钰', ''],
      ['18', '刘子杨', ''],
      ['22', '彭家祥', ''],
      ['28', '王玺智', ''],
      ['30', '肖文煊', ''],
      ['34', '印钦', ''],
      ['37', '郑芷菡', ''],
      ['38', '周俊炜', ''],
      ['39', '周芷圭', ''],
    ]);
    // 姓名精确 + 班级未填/长考号：自动（旧规则因“班级未知/无学号”全部打回人工）
    const exact = r.matchCard({ studentId: '249020630', studentName: '陈垠嘉', className: '2' }, list);
    expect(exact).toMatchObject({ autoLink: true, studentId: '2', kind: '姓名' });
    expect(exact.reasons.join('+')).toContain('名册未提供班级');
    // 1 字差（董家好→董家妤）：自动
    const close = r.matchCard({ studentId: '249020429', studentName: '董家好', className: '2' }, list);
    expect(close).toMatchObject({ autoLink: true, studentId: '3', kind: '姓名' });
    // 长考号 249020611 的尾串 11 不应抢人；王金智/王玺智按姓名自动
    const wang = r.matchCard({ studentId: '2490203', studentName: '王金智', className: '2' }, list);
    expect(wang).toMatchObject({ autoLink: true, studentId: '28', kind: '姓名' });
    // 短学号 2 被 OCR 读成“班级/座号”，精确命中陈垠嘉，但姓名明确指向江悦菡 -> 按姓名自动
    const shortExact = r.matchCard({ studentId: '2', studentName: '江悦菡', className: '2' }, list);
    expect(shortExact).toMatchObject({ autoLink: true, studentId: '9', kind: '姓名', exactId: false });
    expect(shortExact.reasons.join('+')).toContain('学号 2 疑似');
    // 短学号 + 2 字差弱姓名（廖怡涵→廖晗钰）：给疑似候选，不自动
    const shortWeak = r.matchCard({ studentId: '2', studentName: '廖怡涵', className: '2' }, list);
    expect(shortWeak).toMatchObject({ autoLink: false, studentId: '15', kind: '姓名', statusHint: '疑似·姓名相近' });
    expect(shortWeak.reasons.join('+')).toContain('学号 2 疑似');
    // 2 字差弱姓名（邱钦→印钦）：给疑似候选，不自动
    const weak = r.matchCard({ studentId: '249020205', studentName: '邱钦', className: '二' }, list);
    expect(weak).toMatchObject({ autoLink: false, studentId: '34', kind: '姓名', statusHint: '疑似·姓名相近' });
    // 长考号 249020330 的尾串 30 不应把郑世燕拉到肖文煊(30)；应给郑芷菡(37) 疑似
    const zheng = r.matchCard({ studentId: '249020330', studentName: '郑世燕', className: '2' }, list);
    expect(zheng).toMatchObject({ autoLink: false, studentId: '37', kind: '姓名', statusHint: '疑似·姓名相近' });
    // 周燕燕与周芷圭/周俊炜都是“同姓+2字差”弱相近：并列候选需核对，不能落到 29/30
    const zhou = r.matchCard({ studentId: '249020229', studentName: '周燕燕', className: '2' }, list);
    expect(zhou.autoLink).toBe(false);
    expect(zhou.studentId).toBe('');
    expect(zhou.ambiguous).toBe(2);
    expect(zhou.candidates.map((x: any) => x.studentId).sort()).toEqual(['38', '39']);
  });

  it('单班名册未填班级且无姓名候选：短学号 + 姓名完全不符仍留人工，不自动冒险', () => {
    const r = loadRoster();
    const list = roster([
      ['1', '陈逸涵', ''],
      ['2', '陈垠嘉', ''],
      ['3', '于晓晗', ''],
    ]);
    const res = r.matchCard({ studentId: '2', studentName: '王小明', className: '2' }, list);
    expect(res).toMatchObject({
      autoLink: false,
      studentId: '2',
      exactId: true,
      statusHint: '姓名或班级不符',
    });
  });

  it('随机姓名/学号不会误配；空身份返回 none/未识别', () => {
    const r = loadRoster();
    const list = roster([
      ['0101', '蔡佳阳', '一班'],
      ['0102', '李四', '一班'],
    ]);
    expect(r.matchCard({ studentId: '9999', studentName: '王小明', className: '一班' }, list)).toMatchObject({
      studentId: '',
      ambiguous: 0,
    });
    expect(r.suggestFor({ studentId: '9999', studentName: '王小明', className: '一班' }, list)).toBeNull();
    expect(r.matchCard({ studentId: '', studentName: '', className: '' }, list)).toMatchObject({
      studentId: '',
      confidence: 'none',
    });
  });
});
