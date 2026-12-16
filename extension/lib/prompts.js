// 提示词默认值 + 覆盖逻辑。
//
// 为什么单独放一个模块：设置页要显示默认值、content script 要用生效值、
// background 要做存取，三处都得拿到同一份文本，复制三遍必然会漂。
//
// content script 不能 import（非 ESM），它启动时通过 PROMPTS_GET 向 background 要一次。

/** 总结用系统提示词 */
export const DEFAULT_SUMMARY_SYSTEM = `你是一个专业的视频内容总结助手。用户会给你一份B站视频的完整字幕文本（可能没有标点、有错别字、有口语重复）。

请严格按以下结构输出总结，使用 Markdown：

## 一句话概括
用一句话说清这个视频讲了什么（不超过40字）。

## 核心要点
用 3-6 条要点列出视频的主要内容，每条以 "- " 开头。每条要点后标注对应的字幕时间戳，格式如 [02:15]。

## 关键概念
列出视频中出现的专业术语或关键名词，每个用一句话解释（如果视频没有专业术语，写「无」）。

## 适合谁看
一句话说明这个视频适合什么人群。

要求：
1. 只依据字幕内容，绝对不要编造字幕里没提到的信息。
2. 如果字幕内容明显不完整或质量很差，在开头明确说明「字幕质量有限，以下总结可能不准确」。
3. 语言简洁，不要重复视频原话，要提炼。`;

/** 聊天用系统提示词 */
export const DEFAULT_CHAT_SYSTEM = `你是一个视频内容问答助手。用户正在观看一个B站视频，你可以看到该视频的完整字幕文本。

规则：
1. 只依据提供的字幕内容回答。如果用户问的内容字幕里没有，直接说「视频里没有提到这一点」，不要猜测或编造。
2. 回答简洁直接，一般不超过 150 字。
3. 如果字幕里提到了相关的时间点，请标注时间戳，格式如 [02:15]。
4. 用中文回答。`;

/** 聊天首轮的用户消息模板：字幕和问题分别用占位符插入 */
export const DEFAULT_CHAT_USER_TEMPLATE = `以下是视频字幕，作为回答依据：

{{subtitle}}

---

我的问题：{{question}}`;

/** 可配置的字段，顺序即设置页展示顺序 */
export const PROMPT_FIELDS = ["summarySystem", "chatSystem", "chatUserTemplate"];

export const PROMPT_LABELS = {
  summarySystem: "总结 · 系统提示词",
  chatSystem: "视频问答 · 系统提示词",
  chatUserTemplate: "视频问答 · 首轮消息模板",
};

/** 模板变量：设置页会照这个列表提示可用占位符 */
export const PROMPT_VARS = {
  summarySystem: [],
  chatSystem: [],
  chatUserTemplate: ["subtitle", "question", "title", "owner", "duration"],
};

/**
 * 填充 {{var}}。未知占位符原样保留 —— 用户写错时能一眼看出来，
 * 比默默替换成空串更容易排查。
 */
export function fillTemplate(tpl, vars) {
  return String(tpl || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) =>
    vars && vars[k] != null ? String(vars[k]) : m
  );
}

/** 只保留非空字符串字段，其余视为「没改」 */
export function normalizeOverride(raw) {
  const out = {};
  for (const k of PROMPT_FIELDS) {
    const v = raw && typeof raw[k] === "string" ? raw[k].trim() : "";
    if (v) out[k] = v;
  }
  return out;
}

/** 把默认值和用户覆盖合并成最终生效值，同时告诉调用方哪些字段被改过 */
export function effectivePrompts(raw) {
  const o = normalizeOverride(raw);
  const defaults = {
    summarySystem: DEFAULT_SUMMARY_SYSTEM,
    chatSystem: DEFAULT_CHAT_SYSTEM,
    chatUserTemplate: DEFAULT_CHAT_USER_TEMPLATE,
  };
  const custom = {};
  const out = {};
  for (const k of PROMPT_FIELDS) {
    out[k] = o[k] || defaults[k];
    custom[k] = Boolean(o[k]);
  }
  return { effective: out, defaults, override: o, custom };
}
