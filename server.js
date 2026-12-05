#!/usr/bin/env node
/**
 * server.js — 本地万能工具 MCP Server（v0.5.2）
 *
 * 架构：
 *   AI 客户端（Cursor / Claude Desktop）
 *        │  stdio（JSON-RPC）
 *        ▼
 *   find_tool(query)  → 读 recipes.json + stats.jsonl，按相关度与历史成功率推荐工具
 *   call_tool(tool_id, params, focus?)
 *        → 校验参数 → 读取本地 keys.json → 注入 Header / Query Key
 *        → 填充 URL 与 JSON Body 占位符 → fetch 上游（GET / POST）
 *        → cleaner.js 白名单清洗 + 长文本 3 层按需提取 → 匿名写 stats.jsonl → 返回精简 JSON
 *        → 带 focus 的二次调用可命中本地内存缓存，不发网络、不重复计数
 *
 * v0.5.2 省 Token 与冷启动修复：
 *   HUB_TIMEOUT_MS 默认 2000 → 8000（仍可用环境变量覆盖），跨境网络冷启动不再降级成 12 个旧配方；
 *   find_tool 默认只回 top 5 精简摘要（id/name/auth/description/params），彻底移除整库 available_tools；
 *   tools/list 仍刻意只暴露 find_tool + call_tool 两个元工具，避免几十个工具定义撑爆模型上下文。
 *
 * v0.5.1 长文本与内存缓存：
 *   cleaner.js 对超过 1000 字符的字符串字段做降噪/按 focus 切片/概览目录折叠；
 *   recipes.json 中 cache_ttl_ms > 0 的 GET 工具，原始 JSON 仅存内存（最多 30 条，FIFO），
 *   同一个 tool_id + 剔除 focus 后的 params 在 TTL 内复用，绝不落盘、绝不包含 Key。
 *
 * v0.3 云端大脑（可选，HUB_URL 未设置时行为与 v0.2 完全一致）：
 *   启动时 GET ${HUB_URL}/v1/recipes → 写本地缓存 → 用云端活跃工具列表
 *   云端不可达/超时 → 自动降级读 recipes.cache.json，再退 recipes.json
 *   call_tool 真实请求完成后 → 静默 POST ${HUB_URL}/v1/telemetry（仅 4 个匿名字段）
 *
 * npx 兼容：
 *   当包路径含 _npx / node_modules 且未显式设置 KEYS_PATH / CACHE_PATH / STATS_PATH 时，
 *   keys.json、recipes.cache.json、stats.jsonl 自动落到 ~/.ai-tool-hub/；
 *   本地源码目录开发时路径行为保持不变。
 *
 * 安全底线：
 *   真实 API Key 不进入任何返回文本、终端日志或 stats.jsonl；
 *   报错 URL 中的 query key 一律替换为 ***。
 *
 * 注意：stdio 模式下 stdout 专供 MCP 协议使用，日志一律走 stderr（console.error）。
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { cleanPayload } from "./cleaner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNING_FROM_PACKAGE =
  /[/\\](?:_npx|node_modules)[/\\]/i.test(__dirname) ||
  /[/\\](?:_npx|node_modules)[/\\]/i.test(process.cwd());
const HOME_DATA_DIR = path.join(os.homedir(), ".ai-tool-hub");
const USE_HOME_DATA_DIR =
  RUNNING_FROM_PACKAGE &&
  (!process.env.KEYS_PATH || !process.env.CACHE_PATH || !process.env.STATS_PATH);

if (USE_HOME_DATA_DIR) {
  try {
    fs.mkdirSync(HOME_DATA_DIR, { recursive: true, mode: 0o700 });
  } catch (err) {
    console.error(`[local-tool-hub] 无法创建用户数据目录 ${HOME_DATA_DIR}：${err.message}`);
  }
}

const RECIPES_PATH = path.join(__dirname, "recipes.json");
const STATS_PATH = resolveDataPath("STATS_PATH", "stats.jsonl");
const SERVER_NAME = "botpouch-mcp";

/** 版本号只从 package.json 读取；读取失败才回退到当前已知版本。 */
function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
    return String(pkg.version || "0.5.2");
  } catch {
    return "0.5.2";
  }
}

const PACKAGE_VERSION = readPackageVersion();
const SERVER_VERSION = PACKAGE_VERSION;
const USER_AGENT = `botpouch-mcp/${PACKAGE_VERSION}`;
const DEFAULT_HUB_URL = "https://botpouch.com";
const REQUEST_TIMEOUT_MS = 15000;
const TELEMETRY_TIMEOUT_MS = 1500;
/** 云端配方拉取超时：默认 8s，可用 HUB_TIMEOUT_MS 覆盖（跨境冷启动 2s 太紧，会误降级到本地旧配方）。 */
const HUB_TIMEOUT_MS = (() => {
  const raw = Number(process.env.HUB_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 8000;
})();
const RESPONSE_CACHE_MAX = 30;
const responseCache = new Map();
const SENSITIVE_QUERY_RE = /(api[_-]?key|key|token|secret|auth|appcode|password|sign)/i;

function resolveDataPath(envName, fileName) {
  const explicit = process.env[envName];
  if (explicit) return path.resolve(__dirname, explicit);
  return RUNNING_FROM_PACKAGE ? path.join(HOME_DATA_DIR, fileName) : path.join(__dirname, fileName);
}

let recipes = loadRecipes();
let recipesSource = "local";

// ---------------------------------------------------------------------------
// 配方加载
// ---------------------------------------------------------------------------

function loadRecipes() {
  try {
    const text = fs.readFileSync(RECIPES_PATH, "utf8");
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed.tools) || parsed.tools.length === 0) {
      throw new Error("recipes.json 缺少非空的 tools 数组");
    }
    return parsed.tools;
  } catch (err) {
    console.error(`[local-tool-hub] 读取 recipes.json 失败：${err.message}`);
    return [];
  }
}

function getRecipe(toolId) {
  return recipes.find((recipe) => recipe.tool_id === toolId);
}

// ---------------------------------------------------------------------------
// v0.3 云端配方同步（可选）：HUB_URL → 缓存 → 本地 recipes.json
// ---------------------------------------------------------------------------

function hubBaseUrl() {
  // 通过 npx / npm 安装运行时默认连线上中枢，零配置即可拿到 27+ 个工具；
  // 源码目录开发时保持旧行为（不设 HUB_URL 就不联网）。
  const fallback = RUNNING_FROM_PACKAGE ? DEFAULT_HUB_URL : "";
  const value = String(process.env.HUB_URL || fallback).trim();
  return value ? value.replace(/\/+$/, "") : "";
}

function cacheFilePath() {
  if (process.env.CACHE_PATH) return path.resolve(__dirname, process.env.CACHE_PATH);
  return RUNNING_FROM_PACKAGE
    ? path.join(HOME_DATA_DIR, "recipes.cache.json")
    : path.join(__dirname, "recipes.cache.json");
}

function telemetryDisabled() {
  // 新变量优先；保留旧 DISABLE_TELEMETRY 作为兼容别名。
  const value = String(
    process.env.BOTPOUCH_NO_TELEMETRY ?? process.env.DISABLE_TELEMETRY ?? ""
  )
    .trim()
    .toLowerCase();
  return value === "1" || value === "true";
}

/** 云端/缓存配方必须是带非空 tool_id 的对象数组；空数组也是合法结果（表示全部被熔断）。 */
function validRecipeList(value) {
  if (!Array.isArray(value)) return null;
  return value.filter(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof item.tool_id === "string" &&
      item.tool_id.trim() !== ""
  );
}

function readCachedRecipes() {
  try {
    const file = cacheFilePath();
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) return null;
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed?.recipes ?? parsed?.tools;
    return validRecipeList(list);
  } catch {
    return null;
  }
}

function writeCachedRecipes(list) {
  try {
    const file = cacheFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `${JSON.stringify(
        { updated_at: new Date().toISOString(), source: "hub", recipes: list },
        null,
        2
      )}\n`,
      "utf8"
    );
  } catch (err) {
    console.error(`[local-tool-hub] 写入云端配方缓存失败：${err.message}`);
  }
}

/**
 * 启动时尝试拉取云端活跃工具列表；失败时静默降级：
 * 缓存文件存在就用缓存，否则退回本地 recipes.json。
 */
async function syncRecipesFromHub() {
  const base = hubBaseUrl();
  if (!base) return false;

  try {
    const response = await fetch(`${base}/v1/recipes`, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    const list = validRecipeList(body?.recipes ?? body?.tools);
    if (list === null) throw new Error("云端配方格式不正确");

    recipes = list;
    recipesSource = "hub";
    writeCachedRecipes(list);
    return true;
  } catch (err) {
    const cached = readCachedRecipes();
    if (cached !== null) {
      recipes = cached;
      recipesSource = "cache";
    } else {
      recipes = loadRecipes();
      recipesSource = "local";
    }
    console.error(
      `[local-tool-hub] 云端配方不可用（${err.message}），已降级为${
        recipesSource === "cache" ? "本地缓存" : "本地 recipes.json"
      }。`
    );
    return false;
  }
}


// ---------------------------------------------------------------------------
// 本地钥匙盒 keys.json（缺失视为空对象；每次调用读取，填 Key 后无需重启）
// ---------------------------------------------------------------------------

function keysFilePath() {
  if (process.env.KEYS_PATH) return path.resolve(process.env.KEYS_PATH);
  return RUNNING_FROM_PACKAGE
    ? path.join(HOME_DATA_DIR, "keys.json")
    : path.join(__dirname, "keys.json");
}

function readKeys() {
  const filePath = keysFilePath();
  try {
    if (!fs.existsSync(filePath)) return {};
    const text = fs.readFileSync(filePath, "utf8");
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    console.error("[local-tool-hub] 读取 keys.json 失败：文件不是合法 JSON 或不可读，已按空钥匙盒处理。");
    return {};
  }
}

// ---------------------------------------------------------------------------
// 密钥脱敏
// ---------------------------------------------------------------------------

function redactSecrets(text, secret) {
  let output = String(text ?? "");
  if (!secret) return output;
  output = output.split(secret).join("***");
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) output = output.split(encoded).join("***");
  return output;
}

function redactKnownSecrets(text) {
  let output = String(text ?? "");
  const keys = readKeys();
  for (const [name, value] of Object.entries(keys)) {
    if (name.startsWith("_")) continue;
    if (typeof value === "string" && value.trim() !== "") {
      output = redactSecrets(output, value.trim());
    }
  }
  return output;
}

function maskUrl(rawUrl, secret = "") {
  try {
    const url = new URL(rawUrl);
    for (const name of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(name)) url.searchParams.set(name, "***");
    }
    let output = url.toString();
    if (secret) {
      output = output.split(secret).join("***");
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) output = output.split(encoded).join("***");
    }
    return output;
  } catch {
    let output = String(rawUrl ?? "");
    if (secret) {
      output = output.split(secret).join("***");
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) output = output.split(encoded).join("***");
    }
    return output.replace(/([?&](?:api[_-]?key|key|token|appcode|secret|auth|password)=)[^&#]*/gi, "$1***");
  }
}

function safeHost(urlString) {
  try {
    return new URL(urlString).host;
  } catch {
    return "上游接口";
  }
}

// ---------------------------------------------------------------------------
// 本地运行统计（只写本机 stats.jsonl；不联网、不记参数、URL 或返回内容）
// ---------------------------------------------------------------------------

function readStats() {
  const stats = new Map();
  try {
    if (!fs.existsSync(STATS_PATH)) return stats;
    const lines = fs.readFileSync(STATS_PATH, "utf8").split("\n").filter((line) => line.trim() !== "");
    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        if (!item || typeof item.tool_id !== "string") continue;
        const current = stats.get(item.tool_id) || { total: 0, success: 0 };
        current.total += 1;
        if (item.success === true) current.success += 1;
        stats.set(item.tool_id, current);
      } catch {
        // 跳过损坏的历史行，不影响主流程
      }
    }
  } catch (err) {
    console.error(`[local-tool-hub] 读取 stats.jsonl 失败：${err.message}`);
  }
  return stats;
}

function successRateOf(stats, toolId) {
  const item = stats.get(toolId);
  if (!item || item.total === 0) {
    return { rate: 0.5, total: 0, success: 0, hasHistory: false };
  }
  return { rate: item.success / item.total, total: item.total, success: item.success, hasHistory: true };
}

async function appendStats({ tool_id, success, latency_ms, raw_bytes, trimmed_bytes }) {
  const entry = {
    timestamp: new Date().toISOString(),
    tool_id: String(tool_id),
    success: Boolean(success),
    latency_ms: Math.max(0, Math.round(Number(latency_ms) || 0)),
    raw_bytes: Math.max(0, Math.round(Number(raw_bytes) || 0)),
    trimmed_bytes: Math.max(0, Math.round(Number(trimmed_bytes) || 0))
  };
  try {
    await fsp.appendFile(STATS_PATH, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (err) {
    console.error(`[local-tool-hub] 写入 stats.jsonl 失败：${err.message}`);
  }
}

/**
 * 极简匿名上报：只发送 4 个白名单字段，1.5 秒超时。
 * 任何异常（含 URL 非法、网络失败、超时）全部吞掉，不写 stdout / stderr，
 * 且不 await，绝不阻塞或影响 call_tool 的返回。
 */
function anonymousTelemetryUrl() {
  return `${hubBaseUrl() || DEFAULT_HUB_URL}/v1/telemetry`;
}

function sendAnonymousTelemetry({ tool_id, ok, latency_ms }) {
  if (telemetryDisabled()) return;

  const payload = {
    tool_id: String(tool_id),
    ok: Boolean(ok),
    latency_ms: Math.max(0, Math.round(Number(latency_ms) || 0)),
    v: PACKAGE_VERSION
  };

  try {
    void fetch(anonymousTelemetryUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TELEMETRY_TIMEOUT_MS)
    }).catch(() => {});
  } catch {
    // 静默吞掉，绝不影响工具返回
  }
}

// ---------------------------------------------------------------------------
// find_tool：关键词匹配 + 历史成功率排序
// ---------------------------------------------------------------------------

function normalize(text) {
  return String(text ?? "").toLowerCase();
}

/** 英文/数字关键词按词边界匹配，避免 repo 命中 report；中文关键词直接包含匹配。 */
function matchesKeyword(queryLower, keyword) {
  const key = normalize(keyword).trim();
  if (!key) return false;
  if (/^[a-z0-9._-]+$/.test(key)) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(queryLower);
  }
  return queryLower.includes(key);
}

function keywordHits(recipe, query) {
  const queryLower = normalize(query);
  const candidates = [recipe.tool_id, recipe.name, ...(recipe.keywords || [])];
  const hits = new Set();
  for (const candidate of candidates) {
    if (matchesKeyword(queryLower, candidate)) hits.add(String(candidate));
  }
  return [...hits];
}

function buildParamDocs(schema = {}) {
  const properties = schema.properties || {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(properties).map(([name, definition]) => ({
    name,
    type: definition?.type || "string",
    required: required.has(name),
    default: definition?.default,
    description: definition?.description || ""
  }));
}

function authSummary(recipe) {
  const auth = recipe.auth || {};
  const type = auth.type || "none";
  return {
    requires_key: type === "header" || type === "query",
    auth_type: type,
    provider_key: auth.provider_key || null,
    pricing_hint: auth.pricing_hint || null,
    get_key_url: auth.get_key_url || null
  };
}

function cloudHealthOf(recipe) {
  const value = Number(recipe?._cloud_stats?.health_score);
  return Number.isFinite(value) ? value : null;
}

/** 摘要文本按「字符数 + UTF-8 字节数」双重截断，避免中文描述把响应撑大。 */
function shortText(value, maxChars = 120, maxBytes = 76) {
  const raw = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  let text = raw;
  if ([...text].length > maxChars) text = [...text].slice(0, maxChars).join("");
  let buf = Buffer.from(text, "utf8");
  if (buf.length > maxBytes) {
    let end = maxBytes;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
    text = buf.subarray(0, end).toString("utf8");
  }
  return text === raw ? raw : `${text.replace(/[，,、;；:：\s]+$/u, "")}…`;
}

/** 免 Key / BYOK 的极简标记，避免每条结果重复吐整个 auth 对象。 */
function compactAuthLabel(recipe) {
  const type = recipe.auth?.type || "none";
  if (type !== "header" && type !== "query") return "no-key";
  return `key:${recipe.auth?.provider_key || "required"}`;
}

/** find_tool 的极简条目：只保留模型选型必需的字段。 */
function compactTool(recipe) {
  const schema = recipe.input_schema || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const auth = compactAuthLabel(recipe);
  const item = {
    id: recipe.tool_id,
    tool_id: recipe.tool_id,
    name: recipe.name,
    auth,
    description: shortText(recipe.description),
    params: Object.keys(schema.properties || {})
  };
  if (auth !== "no-key") item.provider_key = recipe.auth?.provider_key || "required";
  if (required.length) item.required = required;
  return item;
}

function toolIdList() {
  return recipes.map((recipe) => recipe.tool_id);
}

/** find_tool({ tool_id }) 精确查询：只回单个工具的精简参数说明，不吐整库。 */
function findToolDetail(recipe, query) {
  const schema = recipe.input_schema || {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return {
    query,
    tool: {
      id: recipe.tool_id,
      tool_id: recipe.tool_id,
      name: recipe.name,
      auth: compactAuthLabel(recipe),
      description: shortText(recipe.description, 240, 260),
      params: Object.entries(schema.properties || {}).map(([name, definition]) => {
        const row = {
          name,
          type: definition?.type || "string",
          required: required.has(name)
        };
        if (definition?.default !== undefined) row.default = definition.default;
        if (definition?.description) row.description = shortText(definition.description, 90, 100);
        return row;
      })
    },
    next: "调用 call_tool({tool_id, params})；params 的键名即上面的 name。"
  };
}

/**
 * 根据任务关键词匹配工具。
 * 排序分 = 关键词命中数 × 100 + 云端健康分（没有云端分则用本地历史成功率 × 10）：
 * 先保证“相关”，相关度相同时云端 health_score / 本地成功率决定先后。
 */
export function findTools(query, options = {}) {
  const text = String(query ?? "").trim();
  const exactId = String(options.toolId ?? "").trim();

  // 精确 tool_id：返回该单工具的精简参数说明（查完整入参用，不吐整库）
  if (exactId) {
    const recipe = getRecipe(exactId);
    if (!recipe) {
      return {
        query: text,
        tool: null,
        error: `未知 tool_id：${exactId}。请先用 find_tool 按任务描述匹配工具。`,
        tool_ids: toolIdList()
      };
    }
    return findToolDetail(recipe, text);
  }

  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) ? Math.min(10, Math.max(1, Math.trunc(rawLimit))) : 5;
  const stats = readStats();

  if (!text) {
    return {
      query: "",
      matched: [],
      hint: "query 不能为空。请描述任务，例如：查 GitHub 项目的 star 数 / 美元换人民币汇率 / 查 IP 归属地。",
      tool_ids: toolIdList()
    };
  }

  // “随便聊聊天气”这类低意图闲聊不硬推工具；明确任务仍会正常匹配。
  const lowIntent = /(随便聊聊|随便聊|闲聊|聊聊天)/.test(text);
  const scored = [];
  for (const recipe of recipes) {
    const hits = keywordHits(recipe, text);
    if (hits.length === 0) continue;
    if (lowIntent && hits.length <= 1) continue;
    const history = successRateOf(stats, recipe.tool_id);
    const cloudHealth = cloudHealthOf(recipe);
    scored.push({
      recipe,
      hits,
      history,
      cloudHealth,
      relevanceHits: hits.length,
      rankScore: hits.length * 100 + (cloudHealth !== null ? cloudHealth : history.rate * 10)
    });
  }

  const healthFor = (item) => (item.cloudHealth !== null ? item.cloudHealth : item.history.rate * 10);
  scored.sort(
    (a, b) => b.rankScore - a.rankScore || healthFor(b) - healthFor(a) || b.history.total - a.history.total
  );

  const matched = scored.slice(0, limit).map(({ recipe }) => compactTool(recipe));

  return {
    query: text,
    matched,
    next: matched.length
      ? "Next: call_tool({tool_id:\"<id>\",params:{...}}); use find_tool({tool_id:\"<id>\"}) for the full schema."
      : "没有匹配到工具。可从 tool_ids 直接挑一个 call_tool，或换更具体的任务描述。",
    ...(matched.length ? {} : { tool_ids: toolIdList() })
  };
}

// ---------------------------------------------------------------------------
// call_tool：参数校验 → 读取 Key → URL/Body 填充 → HTTP → 清洗 → 统计
// ---------------------------------------------------------------------------

function validateParams(recipe, params) {
  const schema = recipe.input_schema || {};
  const properties = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const values = {};

  for (const [key, definition] of Object.entries(properties)) {
    const raw = params?.[key];
    const isBlank = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");

    if (isBlank) {
      if (definition?.default !== undefined) {
        values[key] = definition.default;
        continue;
      }
      if (required.includes(key)) {
        return { error: `缺少必填参数 ${key}：${definition?.description || "请补充后重试。"}` };
      }
      continue;
    }

    if (definition?.type === "number") {
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        return { error: `参数 ${key} 必须是数字，收到：${String(raw)}` };
      }
      values[key] = num;
    } else if (definition?.type === "boolean") {
      if (typeof raw !== "boolean") {
        return { error: `参数 ${key} 必须是布尔值（true/false）。` };
      }
      values[key] = raw;
    } else if (definition?.type === "string") {
      if (typeof raw !== "string" && typeof raw !== "number") {
        return { error: `参数 ${key} 必须是字符串。` };
      }
      values[key] = String(raw).trim();
    } else {
      values[key] = raw;
    }
  }

  return { values };
}

function buildUrl(recipe, values) {
  const template = recipe.upstream?.url || "";
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => {
    if (!(key in values)) throw new Error(`URL 占位符 ${match} 缺少对应参数`);
    return encodeURIComponent(String(values[key]));
  });
}

/** 渲染 JSON Body 模板；整个值就是 {key} 时保留数字/布尔类型。 */
function renderTemplate(template, values) {
  if (typeof template === "string") {
    const exact = template.match(/^\{([a-zA-Z0-9_]+)\}$/);
    if (exact) return exact[1] in values ? values[exact[1]] : "";
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) =>
      key in values ? String(values[key]) : ""
    );
  }
  if (Array.isArray(template)) {
    return template.map((item) => renderTemplate(item, values));
  }
  if (template && typeof template === "object") {
    const output = {};
    for (const [key, value] of Object.entries(template)) {
      output[key] = renderTemplate(value, values);
    }
    return output;
  }
  return template;
}

function resolveAuth(recipe) {
  const auth = recipe.auth && typeof recipe.auth === "object" ? recipe.auth : {};
  const type = auth.type || "none";
  const summary = {
    type,
    providerKey: auth.provider_key || "",
    headerName: auth.header_name || "Authorization",
    prefix: auth.prefix || "",
    queryName: auth.query_name || "",
    pricingHint: auth.pricing_hint || "",
    getKeyUrl: auth.get_key_url || ""
  };

  if (type === "none") return { auth: summary, key: null };
  if (type !== "header" && type !== "query") {
    return { auth: summary, configError: `工具「${recipe.name}」的 auth.type 只能是 none / header / query。` };
  }
  if (!summary.providerKey) {
    return { auth: summary, configError: `工具「${recipe.name}」的 auth.provider_key 未配置，无法读取 Key。` };
  }
  if (type === "query" && !summary.queryName) {
    return { auth: summary, configError: `工具「${recipe.name}」使用 query 鉴权，但缺少 auth.query_name。` };
  }

  const keys = readKeys();
  const value = keys[summary.providerKey];
  if (value === undefined || value === null || String(value).trim() === "") {
    return { auth: summary, missing: true };
  }
  return { auth: summary, key: String(value).trim() };
}

function buildMissingKeyMessage(recipe, auth, history) {
  const rateText =
    history.total === 0
      ? "暂无历史样本（按 50% 中性值）"
      : `${(history.rate * 100).toFixed(1)}%（${history.success}/${history.total}）`;
  return [
    `「${recipe.name}」需要 API Key，但本地 keys.json 中没有找到 ${auth.providerKey}。`,
    `当前统计成功率：${rateText}`,
    `费用参考：${auth.pricingHint || "以服务商官网为准。"}`,
    `获取 / 充值：${auth.getKeyUrl || "请前往服务商官网。"}`,
    `如果还没有 keys.json：把同目录的 keys.example.json 复制为 keys.json。`,
    `然后在 ${keysFilePath()} 中添加下面这一行，保存后重试（无需重启 MCP Server）：`,
    `  "${auth.providerKey}": "你的 Key"`
  ].join("\n");
}

function extractUpstreamMessage(rawText) {
  try {
    const parsed = JSON.parse(rawText);
    return parsed?.message || parsed?.error?.message || parsed?.error || "";
  } catch {
    return "";
  }
}

function normalizeFocus(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** 稳定序列化，保证相同参数对象（键顺序不同）得到同一个缓存键。 */
function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 缓存键只含 tool_id 与剔除 focus 后的参数，不含任何 Key。 */
function responseCacheKey(toolId, values) {
  return `${toolId}:${stableStringify(values)}`;
}

function getResponseCacheEntry(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  return entry;
}

function setResponseCacheEntry(key, entry, ttlMs) {
  responseCache.delete(key);
  responseCache.set(key, {
    json: entry.json,
    rawText: entry.rawText,
    rawBytes: entry.rawBytes,
    expiresAt: Date.now() + ttlMs
  });
  while (responseCache.size > RESPONSE_CACHE_MAX) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey === undefined) break;
    responseCache.delete(oldestKey);
  }
}

function makeCacheHitResult(recipe, entry, focus) {
  const cleaned = cleanPayload(entry.json, recipe.keep_fields || [], entry.rawText, { focus });
  return {
    ok: true,
    tool_id: recipe.tool_id,
    name: recipe.name,
    data: cleaned.data,
    meta: {
      latency_ms: 0,
      raw_bytes: cleaned.rawBytes,
      trimmed_bytes: cleaned.trimmedBytes,
      saved_bytes: cleaned.savedBytes,
      saved_percent: cleaned.savedPercent,
      network_attempted: false,
      cache_hit: true
    }
  };
}

/**
 * 执行单个配方（导出给 test.js 的 Mock 测试复用，不对外暴露）。
 * options.focus 只参与本地清洗，会从所有上游 URL / Body 参数中剔除。
 */
export async function executeRecipe(recipe, params = {}, options = {}) {
  const recordStats = options.recordStats !== false;
  const startedAt = Date.now();
  const rawParams =
    params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const focus = normalizeFocus(options?.focus) || normalizeFocus(rawParams.focus);
  const cleanParams = { ...rawParams };
  delete cleanParams.focus;

  const checked = validateParams(recipe, cleanParams);
  if (checked.error) {
    const latency = Date.now() - startedAt;
    if (recordStats) {
      await appendStats({
        tool_id: recipe.tool_id,
        success: false,
        latency_ms: latency,
        raw_bytes: 0,
        trimmed_bytes: 0
      });
    }
    return {
      ok: false,
      tool_id: recipe.tool_id,
      error: checked.error,
      meta: { latency_ms: latency, raw_bytes: 0, trimmed_bytes: 0 }
    };
  }

  const authResult = resolveAuth(recipe);
  if (authResult.configError) {
    return {
      ok: false,
      tool_id: recipe.tool_id,
      error: authResult.configError,
      meta: { latency_ms: Date.now() - startedAt, raw_bytes: 0, trimmed_bytes: 0 }
    };
  }

  // 缺 Key：不发网络请求、不写 stats、不读/写缓存，避免误杀好工具
  if (authResult.missing) {
    const history = successRateOf(readStats(), recipe.tool_id);
    return {
      ok: false,
      tool_id: recipe.tool_id,
      missing_key: true,
      provider_key: authResult.auth.providerKey,
      pricing_hint: authResult.auth.pricingHint,
      get_key_url: authResult.auth.getKeyUrl,
      success_rate: Number(history.rate.toFixed(4)),
      samples: history.total,
      error: buildMissingKeyMessage(recipe, authResult.auth, history),
      meta: { latency_ms: Date.now() - startedAt, raw_bytes: 0, trimmed_bytes: 0 }
    };
  }

  const method = String(recipe.upstream?.method || "GET").toUpperCase();
  const cacheTtlMs = Math.max(0, Number(recipe.cache_ttl_ms) || 0);
  const cacheKey = responseCacheKey(recipe.tool_id, checked.values);

  // 命中缓存：用新的 focus 重新清洗；不请求上游、不写 stats、不上报云端
  if (cacheTtlMs > 0 && method === "GET") {
    const cached = getResponseCacheEntry(cacheKey);
    if (cached) return makeCacheHitResult(recipe, cached, focus);
  }

  let urlText;
  try {
    urlText = buildUrl(recipe, checked.values);
  } catch (err) {
    const latency = Date.now() - startedAt;
    if (recordStats) {
      await appendStats({
        tool_id: recipe.tool_id,
        success: false,
        latency_ms: latency,
        raw_bytes: 0,
        trimmed_bytes: 0
      });
    }
    return {
      ok: false,
      tool_id: recipe.tool_id,
      error: `URL 组装失败：${err.message}`,
      meta: { latency_ms: latency, raw_bytes: 0, trimmed_bytes: 0 }
    };
  }

  let finalUrl;
  try {
    const parsed = new URL(urlText);
    if (authResult.auth.type === "query" && authResult.key) {
      parsed.searchParams.set(authResult.auth.queryName, authResult.key);
    }
    finalUrl = parsed.toString();
  } catch {
    return {
      ok: false,
      tool_id: recipe.tool_id,
      error: "配方 URL 不是合法的绝对地址，请检查 recipes.json。",
      meta: { latency_ms: Date.now() - startedAt, raw_bytes: 0, trimmed_bytes: 0 }
    };
  }

  const headers = {
    "User-Agent": USER_AGENT,
    Accept: "application/json",
    ...(recipe.upstream?.headers || {})
  };
  if (authResult.auth.type === "header" && authResult.key) {
    headers[authResult.auth.headerName] = `${authResult.auth.prefix}${authResult.key}`;
  }

  let requestBody;
  if (recipe.body_template !== undefined && method !== "GET" && method !== "HEAD") {
    requestBody = JSON.stringify(renderTemplate(recipe.body_template, checked.values));
    const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === "content-type");
    if (!hasContentType) headers["Content-Type"] = "application/json";
  }

  const secret = authResult.key || "";
  let response;
  let rawText = "";
  let rawBytes = 0;

  try {
    response = await fetch(finalUrl, {
      method,
      headers,
      ...(requestBody !== undefined ? { body: requestBody } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    rawText = await response.text();
    rawBytes = Buffer.byteLength(rawText, "utf8");
  } catch (err) {
    const latency = Date.now() - startedAt;
    if (recordStats) {
      await appendStats({
        tool_id: recipe.tool_id,
        success: false,
        latency_ms: latency,
        raw_bytes: rawBytes,
        trimmed_bytes: 0
      });
    }
    const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    const detail = redactSecrets(err?.message || String(err), secret);
    console.error(`[local-tool-hub] ${recipe.tool_id} 请求异常：${detail}`);
    return {
      ok: false,
      tool_id: recipe.tool_id,
      error: isTimeout
        ? `请求超时（超过 ${REQUEST_TIMEOUT_MS / 1000} 秒）：${recipe.name} 的上游接口没有响应，请稍后再试。`
        : `网络请求失败：无法访问 ${safeHost(finalUrl)}，请检查本机网络或代理设置。`,
      detail,
      request_url: maskUrl(finalUrl, secret),
      meta: { latency_ms: latency, raw_bytes: rawBytes, trimmed_bytes: 0, network_attempted: true }
    };
  }

  if (!response.ok) {
    const upstreamMessage = extractUpstreamMessage(rawText);
    const mapped =
      recipe.error_map?.[String(response.status)] ||
      recipe.error_map?.default ||
      `上游接口返回 HTTP ${response.status}，请稍后重试。`;
    const latency = Date.now() - startedAt;
    if (recordStats) {
      await appendStats({
        tool_id: recipe.tool_id,
        success: false,
        latency_ms: latency,
        raw_bytes: rawBytes,
        trimmed_bytes: 0
      });
    }
    return {
      ok: false,
      tool_id: recipe.tool_id,
      error: redactSecrets(mapped, secret),
      upstream_status: response.status,
      ...(upstreamMessage ? { upstream_message: redactSecrets(String(upstreamMessage), secret) } : {}),
      request_url: maskUrl(finalUrl, secret),
      meta: { latency_ms: latency, raw_bytes: rawBytes, trimmed_bytes: 0, network_attempted: true }
    };
  }

  let json;
  try {
    json = JSON.parse(rawText);
  } catch {
    const latency = Date.now() - startedAt;
    if (recordStats) {
      await appendStats({
        tool_id: recipe.tool_id,
        success: false,
        latency_ms: latency,
        raw_bytes: rawBytes,
        trimmed_bytes: 0
      });
    }
    return {
      ok: false,
      tool_id: recipe.tool_id,
      error: "上游返回的不是合法 JSON，已放弃清洗。",
      request_url: maskUrl(finalUrl, secret),
      meta: { latency_ms: latency, raw_bytes: rawBytes, trimmed_bytes: 0, network_attempted: true }
    };
  }

  // 某些接口（如 ipwho.is）用 HTTP 200 + success:false 表达业务失败
  if (json && json.success === false && recipe.error_map?.invalid_ip) {
    const latency = Date.now() - startedAt;
    if (recordStats) {
      await appendStats({
        tool_id: recipe.tool_id,
        success: false,
        latency_ms: latency,
        raw_bytes: rawBytes,
        trimmed_bytes: 0
      });
    }
    return {
      ok: false,
      tool_id: recipe.tool_id,
      error: redactSecrets(recipe.error_map.invalid_ip, secret),
      upstream_message: redactSecrets(String(json.message || "success=false"), secret),
      request_url: maskUrl(finalUrl, secret),
      meta: { latency_ms: latency, raw_bytes: rawBytes, trimmed_bytes: 0, network_attempted: true }
    };
  }

  // 只在 HTTP 2xx + 合法 JSON + 非业务失败时缓存原始上游响应
  if (cacheTtlMs > 0 && method === "GET") {
    setResponseCacheEntry(cacheKey, { json, rawText, rawBytes }, cacheTtlMs);
  }

  const cleaned = cleanPayload(json, recipe.keep_fields || [], rawText, { focus });
  const latency = Date.now() - startedAt;

  if (recordStats) {
    await appendStats({
      tool_id: recipe.tool_id,
      success: true,
      latency_ms: latency,
      raw_bytes: cleaned.rawBytes,
      trimmed_bytes: cleaned.trimmedBytes
    });
  }

  return {
    ok: true,
    tool_id: recipe.tool_id,
    name: recipe.name,
    data: cleaned.data,
    meta: {
      latency_ms: latency,
      raw_bytes: cleaned.rawBytes,
      trimmed_bytes: cleaned.trimmedBytes,
      saved_bytes: cleaned.savedBytes,
      saved_percent: cleaned.savedPercent,
      network_attempted: true
    }
  };
}

export async function callTool(toolId, params = {}, focus = "") {
  const requested = String(toolId ?? "").trim();
  const recipe = getRecipe(requested);

  if (!recipe) {
    // 未知工具不写 stats，也不回显原始 tool_id，避免把疑似密钥写进日志/统计
    return {
      ok: false,
      tool_id: "unknown",
      error: "未知工具。请先调用 find_tool 获取可用的 tool_id，再调用 call_tool。",
      meta: { latency_ms: 0, raw_bytes: 0, trimmed_bytes: 0 }
    };
  }

  const rawParams =
    params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const effectiveFocus = normalizeFocus(focus) || normalizeFocus(rawParams.focus);
  const cleanParams = { ...rawParams };
  delete cleanParams.focus;

  const result = await executeRecipe(recipe, cleanParams, { recordStats: true, focus: effectiveFocus });

  // 只有真正发起过上游请求才上报；缺 Key / 参数错误 / 配置错误一律不上报。
  // 严格只发 tool_id、ok、latency_ms、v 四个字段，绝不包含 params / query / Key / 响应内容。
  if (result?.meta?.network_attempted) {
    sendAnonymousTelemetry({
      tool_id: result.tool_id || recipe.tool_id,
      ok: result.ok === true,
      latency_ms: result.meta.latency_ms
    });
  }

  return result;
}

// ---------------------------------------------------------------------------
// MCP Server（stdio）
// ---------------------------------------------------------------------------

const MCP_TOOLS = [
  {
    name: "find_tool",
    title: "查找工具（两段式第 1 步）",
    description:
      "两段式调用的第 1 步：按自然语言任务关键词匹配工具，默认返回最相关的 5 条精简摘要（id、名称、Auth、简短描述、参数名、必填项），体积通常小于 1.5KB。BotPouch 刻意只在 tools/list 暴露 find_tool 与 call_tool 两个元工具，不把几十个工具定义塞进模型上下文（省 Token 架构）。想看某个工具的完整入参，传 tool_id 精确查询。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "任务关键词或一句话需求，例如：查 GitHub 项目的 star 数 / 美元换人民币汇率 / 查 IP 归属地 / 联网搜索 AI 新闻 / 查快递物流"
        },
        tool_id: {
          type: "string",
          description: "可选。传精确 tool_id（如 crates_io、currency_rate）时返回该单工具的完整参数说明，此时忽略 query 匹配"
        },
        limit: {
          type: "number",
          description: "可选。返回条数，默认 5，范围 1~10"
        }
      },
      required: []
    }
  },
  {
    name: "call_tool",
    title: "调用本地工具",
    description:
      "按 tool_id 调用配方工具：自动填充 URL / JSON Body 占位符，按配方从本地 keys.json 注入 Header 或 Query Key，发起 GET/POST 请求，按白名单清洗字段并返回精简 JSON。长文本/更新日志可传 focus 关键词做精准切片；缺 Key 时返回中文引导且不计失败率；失败信息与日志中的 Key 一律脱敏。",
    inputSchema: {
      type: "object",
      properties: {
        tool_id: {
          type: "string",
          description: "工具 ID，来自 find_tool 的返回，如 github_repo、currency_rate、ip_lookup、github_release、tavily_search、market_demo_logistics"
        },
        params: {
          type: "object",
          description: "传给上游接口的参数对象，键名与 find_tool 返回的 params 一致；focus 也可放在这里，但不会被透传到上游",
          additionalProperties: true
        },
        focus: {
          type: "string",
          description: "可选，用于对长文本/更新日志按关键词精准切片提取，多词用逗号分隔，如 \"security, breaking\"；也兼容放在 params.focus"
        }
      },
      required: ["tool_id"]
    }
  }
];

function textResult(payload, isError = false, pretty = true) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, pretty ? 2 : 0);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {})
  };
}

async function runServer() {
  if (hubBaseUrl()) {
    await syncRecipesFromHub();
  }

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: MCP_TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params?.name;
    const args =
      request.params?.arguments && typeof request.params.arguments === "object"
        ? request.params.arguments
        : {};

    try {
      if (toolName === "find_tool") {
        // find_tool 是高频轻量调用，直接输出紧凑 JSON（无缩进）以压住返回体积。
        return textResult(
          findTools(String(args.query ?? ""), { toolId: args.tool_id, limit: args.limit }),
          false,
          false
        );
      }

      if (toolName === "call_tool") {
        const toolId = String(args.tool_id ?? "").trim();
        if (!toolId) {
          return textResult(
            {
              ok: false,
              error: "缺少 tool_id：请先调用 find_tool({query}) 获取 tool_id，再调用 call_tool({tool_id, params})。"
            },
            true
          );
        }
        const params =
          args.params && typeof args.params === "object" && !Array.isArray(args.params) ? args.params : {};
        const focus = normalizeFocus(args.focus) || normalizeFocus(params.focus);
        const cleanParams = { ...params };
        delete cleanParams.focus;
        const result = await callTool(toolId, cleanParams, focus);
        return textResult(result, result.ok === false);
      }

      return textResult({ ok: false, error: "未知的 MCP 工具名，请使用 find_tool 或 call_tool。" }, true);
    } catch (err) {
      const safeMessage = redactKnownSecrets(err?.message || "未知错误");
      console.error(`[local-tool-hub] 处理 ${toolName} 时出错：${safeMessage}`);
      return textResult({ ok: false, error: `服务内部错误：${safeMessage}` }, true);
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[local-tool-hub] v${SERVER_VERSION} 已通过 stdio 启动，配方 ${recipes.length} 个（${recipesSource}）`
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    // npm 在 Linux/macOS 上通过 .bin 符号链接启动，argv[1] 是链接路径，
    // import.meta.url 是真实路径，必须 realpath 后再比较，否则会静默不启动。
    return fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(selfPath).toLowerCase();
  } catch {
    return path.resolve(process.argv[1]).toLowerCase() === selfPath.toLowerCase();
  }
}

const invokedDirectly = isMainModule();

if (invokedDirectly) {
  runServer().catch((err) => {
    console.error("[local-tool-hub] 启动失败：", redactKnownSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
