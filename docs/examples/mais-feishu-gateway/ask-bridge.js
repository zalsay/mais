/**
 * 把 DSH 的「向用户提问」搬进飞书。
 *
 * - 格式化：把 AskUserQuestionItem 变成一段可读的飞书文本；
 * - 解析：把用户的回复（数字 / 逗号多选 / 自由文本）变成 AskUserQuestionAnswerItem。
 *
 * 纯函数，便于单测；网络与状态机留在网关里。
 */

/** 一个问题块：标题、说明、编号后的选项。 */
export function formatQuestion(item, index, total) {
  const lines = [];
  const head = item?.header || item?.question || '需要你确认';
  lines.push(total > 1 ? `【${index + 1}/${total}】${head}` : head);
  if (item?.detail) lines.push(item.detail);
  const options = Array.isArray(item?.options) ? item.options : [];
  options.forEach((option, i) => {
    const desc = option?.description ? ` — ${option.description}` : '';
    lines.push(`${i + 1}. ${option?.label ?? ''}${desc}`);
  });
  if (options.length) {
    lines.push(item?.multiSelect ? '回复序号，可多选（如 1,3）；也可以直接打字补充。' : '回复序号；也可以直接打字。');
  } else {
    lines.push('直接回复你的答案即可。');
  }
  return lines.join('\n');
}

/**
 * 解析一条回复。
 * @returns {{ selected: string[], custom?: string } | null} null = 无法解析
 */
export function parseAnswer(text, item) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const options = Array.isArray(item?.options) ? item.options : [];
  if (!options.length) return { selected: [], custom: raw };

  const parts = raw.split(/[\s,，、]+/).filter(Boolean);
  const indexes = [];
  let allNumeric = true;
  for (const part of parts) {
    if (/^\d+$/.test(part)) indexes.push(Number(part));
    else { allNumeric = false; break; }
  }

  if (allNumeric && indexes.length) {
    const unique = [...new Set(indexes)];
    if (unique.some((n) => n < 1 || n > options.length)) return null;
    if (unique.length > 1 && !item?.multiSelect) return null;
    return { selected: unique.map((n) => String(options[n - 1]?.label ?? '')) };
  }

  // 非数字：当作自定义回答；单选且有选项时，也允许用户直接说选项名。
  const matched = options.find((option) => String(option?.label ?? '').trim() === raw);
  if (matched) return { selected: [String(matched.label)] };
  return { selected: [], custom: raw };
}

/** 汇总成一次工具调用所需的答案批次。 */
export function buildAnswer(questions, answers) {
  return {
    answers: (Array.isArray(questions) ? questions : []).map((question, i) => {
      const answer = answers[i] ?? { selected: [] };
      const item = { id: String(question?.id ?? i), selected: answer.selected ?? [] };
      if (answer.custom) item.custom = answer.custom;
      return item;
    }),
  };
}
