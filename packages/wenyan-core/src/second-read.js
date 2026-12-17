'use strict';
const {earnedScore}=require('./grader');

function compute(q,rows) {
  const plan=q.pointPlan;
  if (!Array.isArray(plan)||!plan.length) return null;
  const error='评分点缺失、重名或分值异常，须人工核对';
  const values=new Map((rows||[]).map(b=>[b.name,b]));
  if (values.size!==plan.length || values.size!==rows.length ||
      new Set(plan.map(p=>p.name)).size!==plan.length) return {error};
  const breakdown=[];
  let penalty=0, missing=false;
  for (const p of plan) {
    const b=values.get(p.name), score=earnedScore(b?.score);
    if (!p.name || !(p.max>0) || score===null || score<0 || score>p.max) return {error};
    breakdown.push({...b,score,max:p.max,penalty:!!p.penalty});
    if (p.penalty) penalty+=score;
    if (p.required && !score) missing=true;
  }
  const picked=breakdown.filter(b=>!b.penalty).sort((a,b)=>b.score-a.score).slice(0,q.pickLimit||plan.length);
  for (const b of breakdown) b.counted=b.penalty||picked.includes(b);
  const sum=picked.reduce((n,b)=>n+b.score,0)-penalty;
  const cap=missing && Number.isFinite(q.requiredCap)?q.requiredCap:q.points;
  return {score:Math.max(0,Math.min(sum,cap,q.points)),breakdown};
}

async function assess(q,it,channel,ask) {
  const normalize=r=>{
    const calc=compute(q,r.breakdown);
    const score=calc?.score??earnedScore(r.score);
    return {score,reported:earnedScore(r.score),reason:String(r.reason||''),breakdown:calc?.breakdown||r.breakdown,
      certainty:r.certainty,issue:calc?.error||((score===null||score<0||score>q.points)?'判分缺失或越界':'')};
  };
  const initial=normalize({score:it.aiScore,reason:it.aiReason,breakdown:it.aiBreakdown,certainty:it.aiCertainty});
  const compact = text => String(text || '').normalize('NFKC').replace(/\s/g,'');
  function hasEvidence(value) {
    const source=compact(it.answer), quote=compact(value);
    if (!quote) return false;
    if (source.includes(quote)) return true;
    // 只允许明确分隔的引文，不能忽略引文之外的补写内容。
    const parts=quote.match(/「[^「」]+」|“[^“”]+”|"[^"]+"/g);
    if (!parts || !/^(?:及|和|与|、|,|，|；|;)*$/.test(
      quote.replace(/「[^「」]+」|“[^“”]+”|"[^"]+"/g,''))) return false;
    return parts.every(p=>source.includes(p.slice(1,-1)));
  }
  const apply=r=>{
    it.invalidPlan = !!(q.pointPlan?.length && r.issue);
    if (q.pointPlan?.length && !r.issue) {
      const issues = [];
      if (r.breakdown.some(b=>b.score>0 && !hasEvidence(b.evidence)))
        issues.push('部分评分点缺少可核对的原文，请对照作答');
      if (r.reported !== null && Math.abs(r.reported-r.score)>0.001)
        issues.push('模型报分与分项合计不同，已按评分点重算');
      if (issues.length) it.reviewIssue = issues.join('；');
    }
    it.aiScore=r.score;it.aiReason=r.reason;it.aiBreakdown=r.breakdown;it.aiCertainty=r.certainty;
  };
  if (q.pointPlan?.length && !initial.issue) apply(initial);
  if (initial.issue) {
    it.invalidPlan=!!q.pointPlan?.length;
    it.reviewIssue=initial.issue;
  }
  const risk=it.reviewIssue || it.uncertain || initial.issue || it.scoreConflict || it.confidence<0.75 ||
    (initial.certainty!=null && initial.certainty<.75) || (initial.score===0 && String(it.answer||'').length>10);
  if (channel.reviewMode!=='strict' && !(channel.reviewMode==='balanced' && risk)) return;
  it.assessments=[{...initial,role:'初评'}];
  const read=async(c,role)=>{
    const next={...normalize(await ask(c,role)),role};
    it.assessments.push(next);
    if (next.issue) throw new Error(next.issue);
    return next;
  };
  try {
    const second=await read(channel.reviewer||channel,'复评');
    if (initial.issue) {
      apply(second);it.reviewIssue='初评异常，暂取复评，请核对';return;
    }
    const gap=Math.abs(initial.score-second.score);
    if (gap>(channel.reviewGap??2)) {
      if (channel.arbiter) apply(await read(channel.arbiter,'仲裁'));
      else it.reviewIssue='两评差异超过阈值，保留初评，等待教师裁决';
    }
  } catch(e) {
    if (e.name==='AbortError') throw e;
    it.reviewIssue='复评或仲裁未完成，保留初评，请人工核对';
  }
}
module.exports={compute,assess};
