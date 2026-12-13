// Indexes are pinned to immutable FAQ ids/content in fixtures/faq-index.json.
// A linked test proves its stated assertions, not every possible interpretation of a FAQ.
export const inherited: { faq: number[]; test: string }[] = [
  { faq: [28, 121, 355], test: 'briefing and delayed arrivals expose only the public sheet until the pieces enter play' },
  {
    faq: [22, 70],
    test: 'BTX complete failed loop reaches final guesses; a wrong guess loses and correct guesses win',
  },
  {
    faq: [49, 51, 52, 222],
    test: 'simultaneous serial killers cannot cancel one another by execution order',
  },
  { faq: [50], test: 'immortality prevents guard consumption and actual death triggers' },
  {
    faq: [60],
    test: 'optional refusal consumes no use; an accepted no-op consumes the ability once',
  },
  {
    faq: [306],
    test: 'Q2: established hospital batch kills everyone before loop interruption, fool completion still fires',
  },
  { faq: [307], test: 'Q2: interrupted horrific murder does not run spread or fool completion' },
  {
    faq: [275, 276, 461, 462],
    test: 'LL fifth death is checked only in day-end, and final-plan hope disables traitors',
  },
  {
    faq: [465],
    test: 'LL sixth communication wins before ability effects; refusal never registers communication',
  },
  {
    faq: [287, 288, 472, 473],
    test: 'LL key reveal on the final day schedules same-day mandatory death, not next-loop restrictions',
  },
  { faq: [289, 474], test: 'LL private roles are visible only to their owner' },
  {
    faq: [290, 475],
    test: 'explicit goodwill incident thresholds override AI total-counter substitution',
  },
];
export const nonRuntime = [
  23, 27, 100, 267, 326, 353, 354, 357, 358, 359, 360, 361, 362,
  363, 364, 365, 455, 456, 477, 478,
];
export const unsupported = [96, 97, 98, 99, 101];
export const manual: number[] = [];
export const sourceConflicts: Record<number, string> = {
  281: '表格答“不能”。纸本 LL Q6（FAQ 466）区分 C 的个人事件推理与全员最终决战。实测 C 失去背叛者资格，跳过个人推理，与另外两席共同进入身份决战。表格中的“最终决战”指哪一种，仍待资料裁定。',
};
export const limits: Record<number, string> = {
  22: '实测 BTX 的身份决战；FS 用尽轮回后直接判剧作家胜利，LL 等模组还有专属胜利条件。',
  24: '实测讨论配置和不同阶段的许可。按玩家熟练度选择约定由剧作家决定。',
  25: '实测预设轮数在简报公开且终局依此判定。未验证纸本剧本推荐轮数的选择。',
  50: '不死优先于护卫和实际死亡的盘面已实测；这一例只覆盖“不能优先”原则的一种冲突。',
  69: '轮限能力用尽后从可用菜单移除。在仍开放的主人公能力窗口直接重复声明，可收到“已经使用过了”的答复。桌面口头声明无法自动验收。',
  355: '数字简报已验证公开事件及特规文字；拍照、口传等实体传达方式由玩家选择。',
  356: '实测预设轮数、讨论策略。纸本星标的推荐区间与填写方式由剧作家掌握。',
};
export const statusLabels = {
  passed: '关联断言通过', partial: '部分覆盖', conflict: '来源表述有分歧',
  nonruntime: '桌面或资料问答', unsupported: '未支持的文本特规', manual: '待人类验收',
  failed: '回归失败', missing: '缺少证据',
};
export function disposition(i: number, hasEvidence: boolean, failed: boolean) {
  if (failed) return 'failed';
  if (sourceConflicts[i]) return 'conflict';
  if (unsupported.includes(i)) return 'unsupported';
  if (nonRuntime.includes(i)) return 'nonruntime';
  if (manual.includes(i)) return 'manual';
  if (!hasEvidence) return 'missing';
  return limits[i] ? 'partial' : 'passed';
}
