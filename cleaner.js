/**
 * cleaner.js — 零成本数据清洗模块（v0.5.1）
 *
 * 职责：
 * 1. 按白名单（keep_fields）从上游 JSON 中提取字段，支持 "connection.isp" 这类点路径；
 * 2. 递归去除空值（null / undefined / 空字符串 / 空数组 / 空对象），保留 0 和 false；
 * 3. 对长文本做 3 层智能按需提取：无损降噪 → focus 精准切片 → 概览 + 目录折叠；
 * 4. 统计清洗前后的字节数、节省量与压缩率。
 *
 * 无第三方依赖，Node.js 18+ 可直接运行。
 */

const LONG_TEXT_CHARS = 1000;
const FOCUS_SECTION_CHARS = 1200;
const FOCUS_TOTAL_CHARS = 1500;
const OVERVIEW_CHARS = 400;
const MAX_TOC_ITEMS = 20;

/** 按点路径取值，如 getByPath(obj, "connection.isp")。 */
export function getByPath(source, path) {
  if (source === null || source === undefined || typeof source !== "object") return undefined;
  return String(path)
    .split(".")
    .reduce((current, key) => (current === null || current === undefined ? undefined : current[key]), source);
}

/**
 * 把 "items[].name" 拆成 token：key items → array → key name。
 * 仅支持极简的 [] 数组投影，不改变普通点路径的行为。
 */
function parseArrayPath(path) {
  const tokens = [];
  for (const part of String(path).split(".")) {
    let rest = part;
    while (true) {
      const arrayIndex = rest.indexOf("[]");
      if (arrayIndex === -1) {
        if (rest !== "") tokens.push({ type: "key", key: rest });
        break;
      }
      const key = rest.slice(0, arrayIndex);
      if (key !== "") tokens.push({ type: "key", key });
      tokens.push({ type: "array" });
      rest = rest.slice(arrayIndex + 2);
    }
  }
  return tokens;
}

/** 按 token 递归投影，返回与 keepFields 对应的嵌套结构。 */
function projectArrayPath(value, tokens, index = 0) {
  if (index >= tokens.length) return value;
  const token = tokens[index];

  if (token.type === "array") {
    if (!Array.isArray(value)) return undefined;
    const projected = value
      .map((item) => projectArrayPath(item, tokens, index + 1))
      .filter((item) => item !== undefined);
    return projected;
  }

  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const child = value[token.key];
  if (child === undefined) return undefined;
  const projected = projectArrayPath(child, tokens, index + 1);
  if (projected === undefined) return undefined;
  return { [token.key]: projected };
}

/** 合并同一数组字段的多个投影，例如 hits[].title 与 hits[].url 合并到同一行。 */
function mergeArray(target, source) {
  for (let index = 0; index < source.length; index += 1) {
    const item = source[index];
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      if (!target[index] || typeof target[index] !== "object" || Array.isArray(target[index])) {
        target[index] = {};
      }
      mergeInto(target[index], item);
    } else {
      target[index] = item;
    }
  }
}

function mergeInto(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (Array.isArray(value)) {
      if (!Array.isArray(target[key])) target[key] = [];
      mergeArray(target[key], value);
    } else if (value !== null && typeof value === "object") {
      if (!target[key] || typeof target[key] !== "object" || Array.isArray(target[key])) {
        target[key] = {};
      }
      mergeInto(target[key], value);
    } else {
      target[key] = value;
    }
  }
}

/** 判断一个值是否属于“空值”（0 与 false 不算空）。 */
export function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string" && value.trim() === "") return true;
  if (Array.isArray(value) && value.length === 0) return true;
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) return true;
  return false;
}

/** 递归去空值，返回新对象，不修改原始数据。 */
export function stripEmpty(value) {
  if (Array.isArray(value)) {
    return value.map(stripEmpty).filter((item) => !isEmptyValue(item));
  }
  if (value !== null && typeof value === "object") {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      const cleaned = stripEmpty(item);
      if (!isEmptyValue(cleaned)) result[key] = cleaned;
    }
    return result;
  }
  return value;
}

/** 按 keepFields 白名单提取字段，并还原成嵌套结构。 */
export function pickFields(source, keepFields = []) {
  const result = {};
  for (const fieldPath of keepFields) {
    if (String(fieldPath).includes("[]")) {
      const projected = projectArrayPath(source, parseArrayPath(fieldPath));
      if (projected !== undefined) mergeInto(result, projected);
      continue;
    }

    const value = getByPath(source, fieldPath);
    if (value === undefined || value === null) continue;

    const keys = String(fieldPath).split(".");
    let cursor = result;
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (index === keys.length - 1) {
        cursor[key] = value;
      } else {
        if (cursor[key] === null || typeof cursor[key] !== "object") cursor[key] = {};
        cursor = cursor[key];
      }
    }
  }
  return result;
}

/** 计算任意值的 UTF-8 字节数；传入字符串时按原样计算，避免二次序列化。 */
export function byteLength(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Buffer.byteLength(text ?? "", "utf8");
}

/** 把字节数格式化成人类可读的 B / KB / MB。 */
export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

// ---------------------------------------------------------------------------
// v0.5.1 长文本 3 层按需提取（零依赖、纯字符串处理）
// ---------------------------------------------------------------------------

/**
 * 第 1 层：无损 Markdown 降噪。
 * 只做可逆的视觉/链接清理，不丢正文语义。
 */
export function denoiseMarkdown(text = "") {
  let output = String(text).replace(/\r\n?/g, "\n");

  // HTML 注释
  output = output.replace(/<!--[\s\S]*?-->/g, "");

  // 徽章 / 图片：先删 linked badge，再删普通图片
  output = output.replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "");
  output = output.replace(/!\[[^\]]*\]\([^)]*\)/g, "");

  // 尾部常见凑数板块（忽略大小写）
  output = output.replace(/(?:^|\n)##\s+(?:New Contributors|Full Changelog)\b[\s\S]*$/i, "");

  // 完整 GitHub PR / Issue 链接 → #123
  output = output.replace(
    /https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/(\d+)(?:[^\s)]*)?/gi,
    "#$1"
  );

  // 3 个及以上连续空行 → 2 个换行
  output = output.replace(/\n[ \t]*\n[ \t]*\n+/g, "\n\n");

  return output.trim();
}

function normalizeFocus(focus) {
  return typeof focus === "string" ? focus.trim() : "";
}

function splitFocusKeywords(focus) {
  return [...new Set(
    normalizeFocus(focus)
      .toLowerCase()
      .split(/[\s,，]+/)
      .map((item) => item.trim())
      .filter(Boolean)
  )];
}

function textIncludesKeyword(text, keywords) {
  const lower = String(text || "").toLowerCase();
  return keywords.some((keyword) => keyword && lower.includes(keyword));
}

/** 按 Markdown # ~ #### 标题切分章节块，保留标题与其正文。 */
function splitMarkdownSections(text) {
  const lines = String(text).split("\n");
  const sections = [];
  let current = { heading: "", title: "", level: 0, lines: [] };

  const flush = () => {
    if (current.heading || current.lines.some((line) => line.trim() !== "")) {
      sections.push(current);
    }
  };

  for (const line of lines) {
    const match = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      current = {
        heading: line.trim(),
        title: match[2].trim(),
        level: match[1].length,
        lines: [line.trim()]
      };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return sections;
}

function sectionText(section) {
  return section.lines.join("\n").trim();
}

function truncateWithNote(text, limit, note) {
  const value = String(text);
  if (value.length <= limit) return value;
  const suffix = note || "…";
  const available = Math.max(0, limit - suffix.length);
  return `${value.slice(0, available).replace(/\s+$/g, "")}${suffix}`;
}

function formatSectionDirectory(sections, levels = null) {
  const items = [];
  const seen = new Set();
  for (const section of sections) {
    if (!section.heading) continue;
    if (levels && !levels.includes(section.level)) continue;
    const key = section.heading.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(`- ${section.heading}`);
    if (items.length >= MAX_TOC_ITEMS) break;
  }
  return items.join("\n");
}

function extractByFocus(denoised, focus) {
  const keywords = splitFocusKeywords(focus);
  if (keywords.length === 0) return null;

  const sections = splitMarkdownSections(denoised);
  const blocks = [];

  for (const section of sections) {
    const fullText = sectionText(section);
    if (!fullText) continue;

    if (section.heading && textIncludesKeyword(section.title, keywords)) {
      blocks.push(
        truncateWithNote(
          fullText,
          FOCUS_SECTION_CHARS,
          "\n…（本章节超过 1200 字符，已截断）"
        )
      );
      continue;
    }

    const contentLines = section.lines.slice(section.heading ? 1 : 0);
    const matchedLines = contentLines.filter(
      (line) => line.trim() !== "" && textIncludesKeyword(line, keywords)
    );
    if (matchedLines.length === 0) continue;

    const block = [section.heading, ...matchedLines].filter(Boolean).join("\n");
    blocks.push(
      truncateWithNote(
        block,
        FOCUS_SECTION_CHARS,
        "\n…（本章节超过 1200 字符，已截断）"
      )
    );
  }

  if (blocks.length === 0) {
    const directory = formatSectionDirectory(sections);
    const prompt = `未找到与 [${focus}] 匹配的条目，可参考以上目录更换关键词。`;
    if (!directory) return prompt;
    const heading = "章节目录：\n";
    const directoryBudget = Math.max(
      120,
      FOCUS_TOTAL_CHARS - prompt.length - heading.length - 4
    );
    const directoryText = truncateWithNote(
      directory,
      directoryBudget,
      "\n…（目录过长，已截断）"
    );
    return `${heading}${directoryText}\n\n${prompt}`;
  }

  return truncateWithNote(
    blocks.join("\n\n"),
    FOCUS_TOTAL_CHARS,
    "\n…（提取内容超过 1500 字符，已截断）"
  );
}

function makeOverview(text) {
  let overview = text.slice(0, OVERVIEW_CHARS);
  if (overview.length < text.length) {
    const breakAt = Math.max(overview.lastIndexOf("\n"), overview.lastIndexOf(" "));
    if (breakAt >= 200) overview = overview.slice(0, breakAt);
  }
  return overview.replace(/[ \t]+$/g, "").trimEnd();
}

function makeOverviewToc(text) {
  const lines = [];
  const seen = new Set();
  for (const line of text.split("\n")) {
    const match = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const heading = `${match[1]} ${match[2]}`.trim();
    const key = heading.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- ${heading}`);
    if (lines.length >= MAX_TOC_ITEMS) break;
  }
  return lines.join("\n");
}

function makeOverviewResult(originalText, denoised) {
  const overview = makeOverview(denoised);
  const toc = makeOverviewToc(denoised);
  const parts = [`概览：\n${overview}`];
  if (toc) parts.push(`章节目录：\n${toc}`);
  parts.push(
    `原文共 ${originalText.length} 字符，已折叠为概览${toc ? "与章节目录" : ""}；建议传入 focus 参数指定关键词精准提取。`
  );
  return parts.join("\n\n");
}

/**
 * 对单个长文本做 3 层提取。
 * - 未传 focus：无损降噪后仍超过 1000 字符，返回概览 + 目录 + 提示；
 * - 传 focus：按章节/行精准切片；全部未命中时返回目录 + 友好提示。
 */
export function extractLongText(text, focus = "") {
  const original = String(text ?? "");
  const denoised = denoiseMarkdown(original);
  const focusText = normalizeFocus(focus);

  if (focusText) {
    const focused = extractByFocus(denoised, focusText);
    if (focused !== null) return focused;
  }

  if (denoised.length > LONG_TEXT_CHARS) {
    return makeOverviewResult(original, denoised);
  }

  return denoised;
}

/** 递归遍历清洗结果，对超过 1000 字符的字符串字段做长文本提取。 */
function applyLongTextExtraction(value, focus) {
  if (typeof value === "string") {
    return value.length > LONG_TEXT_CHARS ? extractLongText(value, focus) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => applyLongTextExtraction(item, focus));
  }
  if (value !== null && typeof value === "object") {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = applyLongTextExtraction(item, focus);
    }
    return result;
  }
  return value;
}

/**
 * 清洗主入口。
 * @param {unknown} raw 上游返回的已解析 JSON
 * @param {string[]} keepFields 白名单字段路径
 * @param {string} [rawText] 上游原始响应文本（用于精确统计网络字节数）
 * @param {{focus?: string}} [options] 可选：focus 关键词，多词用逗号/空格分隔
 */
export function cleanPayload(raw, keepFields = [], rawText = "", options = {}) {
  const focus = normalizeFocus(options && options.focus);
  const picked = stripEmpty(pickFields(raw, keepFields));
  const data = applyLongTextExtraction(picked, focus);
  const rawBytes = typeof rawText === "string" && rawText.length > 0 ? byteLength(rawText) : byteLength(raw);
  const trimmedBytes = byteLength(data);
  const savedBytes = Math.max(rawBytes - trimmedBytes, 0);
  const savedPercent = rawBytes === 0 ? 0 : Number(((savedBytes / rawBytes) * 100).toFixed(1));

  return { data, rawBytes, trimmedBytes, savedBytes, savedPercent };
}
