// Service Worker：扩展里唯一可以跨站、带登录态发请求的地方。
//
// ⚠️ 关键架构约束（实测得出）：字幕的**获取与下载都必须在 worker 里做**。
//   aisubtitle.hdslb.com 不返回 CORS 头，在 content script（页面上下文）里
//   fetch 会直接 `TypeError: Failed to fetch`（已验证）。
//   扩展的 host_permissions 授予了该域，worker 中的请求不受同源策略限制。
//
// 因此：content script 只负责 UI，所有网络与校验都在这里完成。

import {
  getSubtitlesForUrl,
  parseVideoUrl,
  fetchVideoInfo,
  setCookieHeader,
} from "./lib/subtitle.js";
import { DeepSeekClient, decodeJwtPayload, isTokenUsable } from "./lib/deepseek.js";
import { transcribeAll, transcribeWav, encodeWav, ASR_DEFAULTS } from "./lib/asr.js";
import { effectivePrompts, normalizeOverride } from "./lib/prompts.js";

// 字幕缓存。
//
// 为什么要 TTL：B站返回的分片会随机串号，同一视频多请求几次才稳，
// 缓存能避免每次进页面都重碰运气。
//
// 为什么只留 30 分钟：早期给的是 6 小时，代价太大 —— 只要有一次写进错误结果，
// 用户接下来半天都会看到同一段无关字幕，而且完全无感知（UI 不会提示「这是缓存」）。
// 现在有 view?cid= 的权威白名单兜底，错误结果本来就进不了缓存，
// 缩短 TTL 主要是给「万一」留一条自愈路径。
const CACHE_TTL_MS = 30 * 60 * 1000;

// 缓存版本号。**改动字幕获取/校验逻辑时必须 +1**：
// 老条目在 TTL 内不会被覆盖，只能靠版本号让它们整体失约。
//   v1 → 纯 cid 校验（会误杀纯哈希地址）
//   v2 → view?cid= 权威白名单（修掉了无字幕分P 显示别人字幕的问题）
const CACHE_VERSION = "v2";

// ---------------------------------------------------------------------------
// 登录态
//
// ⚠️ 用 `{domain:"bilibili.com"}` 是不够可靠的：Chrome 的 domain 过滤按
//    cookie 的 host 精确匹配，而 SESSDATA 实际存放在 `.bilibili.com`（带前导点，
//    表示对所有子域生效）。实测这种写法有时拿到 0 个 cookie，于是「明明登录了
//    却提示未登录」。
//
//    改用 `{url:...}` 过滤：它按「这个 URL 请求时会带上哪些 cookie」来匹配，
//    语义正是我们需要的。再叠加多个子域取并集，确保不漏。
// ---------------------------------------------------------------------------

const COOKIE_URLS = [
  "https://www.bilibili.com",
  "https://api.bilibili.com",
  "https://space.bilibili.com",
  "https://passport.bilibili.com",
];

/** 拿 B站所有相关 cookie（去重合并多个子域的结果） */
async function getAllBiliCookies() {
  const seen = new Map();
  for (const url of COOKIE_URLS) {
    try {
      const list = await chrome.cookies.getAll({ url });
      for (const c of list) seen.set(`${c.name}@${c.domain}@${c.path}`, c);
    } catch {
      // 单个 url 失败不影响其它
    }
  }
  // 兜底：再按 domain 取一次（有些 cookie 的 path 特殊）
  for (const domain of ["bilibili.com", ".bilibili.com"]) {
    try {
      const list = await chrome.cookies.getAll({ domain });
      for (const c of list) seen.set(`${c.name}@${c.domain}@${c.path}`, c);
    } catch {}
  }
  return [...seen.values()];
}

async function getBiliCookieHeader() {
  const cookies = await getAllBiliCookies();
  if (!cookies.length) return "";
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

/**
 * 登录检测。
 *
 * ⚠️ 判定依据是 **B站接口**，不是 `chrome.cookies`。
 *
 * 原因（实测）：`chrome.cookies.getAll()` 在部分环境下会返回 0 个 cookie，
 * 即便网络层明明带着登录态。典型例子是用 CDP/自动化方式启动的 Chrome profile：
 *   实测结果 → chrome.cookies.getAll({}) === 0
 *              fetch(nav, {credentials:"include"}) → isLogin: true, uname: "某某用户"
 * 如果拿 cookie 数量当判定依据，就会出现「明明登录了却提示未登录」。
 *
 * 所以流程是：
 *   1. 直接问 `x/web-interface/nav`，`data.isLogin` 才是权威结论；
 *   2. `chrome.cookies` 只用来补充 UID 之类的展示信息，读不到也不影响判断；
 *   3. 接口请求本身失败（断网）时才降级：读得到 cookie 就认为已登录，
 *      读不到则报 unknown（不武断地说「未登录」，避免误导用户）。
 */
async function checkLogin() {
  // 先试接口（权威）
  try {
    const resp = await fetch("https://api.bilibili.com/x/web-interface/nav", {
      credentials: "include",
      headers: { Accept: "application/json" },
      referrer: "https://www.bilibili.com/",
    });
    const data = await resp.json();
    const d = data.data || {};
    // cookie 读得到就顺便带上数量，读不到也不影响结论
    let count = 0;
    let hasSessdata = false;
    try {
      const cookies = await getAllBiliCookies();
      count = cookies.length;
      hasSessdata = cookies.some((c) => c.name === "SESSDATA" && c.value);
    } catch {}

    if (d.isLogin) {
      return {
        loggedIn: true,
        uid: String(d.mid || ""),
        uname: d.uname || "",
        count,
        hasSessdata,
        reason: "ok",
      };
    }
    // code === -101 表示「账号未登录」
    return {
      loggedIn: false,
      uid: "",
      uname: "",
      count,
      hasSessdata,
      reason: count === 0 && !hasSessdata ? "no-cookie" : `api:${data.code}`,
    };
  } catch (e) {
    // 网络失败：降级用 cookie 判断，但不武断下结论
    let count = 0;
    let hasSessdata = false;
    try {
      const cookies = await getAllBiliCookies();
      count = cookies.length;
      hasSessdata = cookies.some((c) => c.name === "SESSDATA" && c.value);
    } catch {}
    return {
      loggedIn: hasSessdata,
      uid: "",
      uname: "",
      count,
      hasSessdata,
      reason: hasSessdata ? "network" : "unknown",
    };
  }
}

/** 在 worker 里获取字幕（带登录态、无 CORS 限制） */
async function doGetSubtitles(url) {
  // 显式把 Cookie 交给 lib 层。
  // 注意：读不到 cookie 时 setCookieHeader("") 会让 lib 层只靠
  // credentials:"include"（实测同样能拿到登录态），所以这里不需要特殊处理。
  setCookieHeader(await getBiliCookieHeader());
  const login = await checkLogin();
  const result = await getSubtitlesForUrl(url);
  return { ...result, login };
}

/** 同一视频的并发去重，防止多个 content script 同时请求 */
const inflight = new Map();

/** 从 url 提取稳定缓存键（避免 ?p=1 与无参数的差异） */
function cacheKey(url) {
  const { bvid, page } = parseVideoUrl(url);
  return bvid ? `sub:${CACHE_VERSION}:${bvid}:p${page}` : null;
}

/**
 * 清掉非当前版本的字幕缓存。
 *
 * 缓存键里带版本号，所以升版本后老条目永远不会再被读到；但如果不删，
 * 它们会一直占着 storage 直到用户清理扩展数据。
 *
 * ⚠️ 只能在「已经响应过消息之后」调用。实测在 module 顶层直接调
 *    chrome.storage.local.get(null) 会拿到空对象（此时 storage 还没就绪），
 *    结果就是清理悄悄失效 —— 表现为升版本后旧键仍然堆在 storage 里。
 */
async function sweepStaleCache() {
  try {
    const all = await chrome.storage.local.get(null);
    const prefix = "sub:";
    const current = `sub:${CACHE_VERSION}:`;
    const stale = Object.keys(all).filter((k) => k.startsWith(prefix) && !k.startsWith(current));
    if (stale.length) await chrome.storage.local.remove(stale);
    return stale.length;
  } catch {
    return 0;
  }
}

// 一次性清理：真正开始取字幕时才做，确保 storage 已就绪。
let cacheSwept = false;
async function sweepOnce() {
  if (cacheSwept) return;
  cacheSwept = true;
  await sweepStaleCache();
}

/**
 * 带整轮重试的获取。
 *
 * 为什么需要两层重试：单次 getSubtitlesForUrl 内部已有 12 次快速重试，
 * 但实测偶尔会连续命中串号分片、耗尽 15 秒预算。
 * 此时隔一小段时间再整轮重试，命中率显著提升（服务端多副本分片会轮换）。
 */
async function doGetSubtitlesWithRetry(url, rounds = 2, onLog) {
  let last = null;
  for (let i = 0; i < rounds; i++) {
    last = await doGetSubtitles(url);
    if (last.ok) return last;
    // 只有「没字幕」值得重试；链接错误之类重试无意义
    if (last.reason !== "no-subtitle") return last;
    if (i < rounds - 1) {
      if (onLog) onLog(`第 ${i + 1} 轮未命中，稍后重试…`);
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  return last;
}

async function getSubtitlesCached(url, force = false) {
  // 第一次取字幕时顺手清掉旧版本缓存（storage 此时一定已就绪）
  await sweepOnce();
  const key = cacheKey(url);
  if (!force && key) {
    const got = await chrome.storage.local.get(key);
    const entry = got[key];
    if (entry && entry.data && entry.data.ok && Date.now() - entry.ts < CACHE_TTL_MS) {
      return { ...entry.data, fromCache: true };
    }
  }
  if (inflight.has(url)) return inflight.get(url);

  const p = (async () => {
    const data = await doGetSubtitlesWithRetry(url);
    if (data.ok && key) {
      await chrome.storage.local.set({ [key]: { ts: Date.now(), data } });
    }
    return data;
  })();

  inflight.set(url, p);
  try {
    return await p;
  } finally {
    inflight.delete(url);
  }
}

/** 清理字幕缓存（设置页用） */
async function clearSubtitleCache() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith("sub:"));
  if (keys.length) await chrome.storage.local.remove(keys);
  return keys.length;
}

// ---------------------------------------------------------------------------
// 语音转写：没有字幕轨时的兜底
//
// 音频只能在**页面上下文**里下载：CDN 校验 Referer/Origin，扩展后台直连一律 403
// （实测：页面内 credentials:"omit" 返回 200，后台在同样条件下返回 403）。
// 所以流程是 SW 注入一段 MAIN world 脚本，由它下载并解码成 16k 单声道 PCM，
// 再 postMessage 回 content script、转发给 SW 去调 ASR。
// ---------------------------------------------------------------------------

const ASR_MAX_SEC = 30 * 60;   // 超过 30 分钟只转前 30 分钟，避免一口气上百个请求

// 临时诊断：把关键节点写进 storage，SW 休眠后还能读
async function asrDbg(step, extra) {
  try {
    const { __asrDbg } = await chrome.storage.local.get("__asrDbg");
    const arr = Array.isArray(__asrDbg) ? __asrDbg : [];
    arr.push({ t: Date.now(), step, ...(extra || {}) });
    await chrome.storage.local.set({ __asrDbg: arr.slice(-40) });
  } catch {}
}

async function getAsrCfg() {
  const { asrCfg } = await chrome.storage.local.get("asrCfg");
  return { ...ASR_DEFAULTS, ...(asrCfg || {}) };
}

/**
 * 注入到页面执行的函数（会被序列化，不能引用外部变量）。
 * 只做三件事：拿 playurl、下载音频、解码成 16kHz 单声道 Int16。
 *
 * 注意 postMessage **不带 transfer**：隔离世界和主世界共享 window，
 * 但部分 Chrome 版本对跨世界 transfer 支持不一致，复制一份更稳。
 */
async function pageFetchAudio({ bvid, cid, token }) {
  const post = (msg) => window.postMessage({ __bdAsr: true, token, ...msg }, "*");
  try {
    const u = new URL("https://api.bilibili.com/x/player/playurl");
    u.searchParams.set("bvid", bvid);
    u.searchParams.set("cid", String(cid));
    u.searchParams.set("fnval", "16");
    u.searchParams.set("fourk", "1");
    const j = await (await fetch(u.toString(), { credentials: "include" })).json();
    const audio = (j.data && j.data.dash && j.data.dash.audio) || [];
    if (!audio.length) {
      post({ error: "这个视频没有音频轨" });
      return;
    }
    // 码率最低的那条就够 ASR 用，体积最小
    const track = [...audio].sort((a, b) => a.bandwidth - b.bandwidth)[0];
    const r = await fetch(track.baseUrl, { credentials: "omit" });
    if (!r.ok) {
      post({ error: `音频下载失败 HTTP ${r.status}` });
      return;
    }
    const buf = await r.arrayBuffer();
    post({ stage: "downloaded", bytes: buf.byteLength });

    const ac = new AudioContext({ sampleRate: 16000 });
    const ab = await ac.decodeAudioData(buf.slice(0));
    const ch = ab.numberOfChannels;
    const len = ab.length;
    const chans = [];
    for (let i = 0; i < ch; i++) chans.push(ab.getChannelData(i));
    const out = new Int16Array(len);
    for (let i = 0; i < len; i++) {
      let v = 0;
      for (let c = 0; c < ch; c++) v += chans[c][i];
      v /= ch;
      out[i] = Math.max(-1, Math.min(1, v)) * 32767;
    }
    await ac.close();
    // 页面把 PCM 交给 content script（同一窗口内 postMessage，可承载 ArrayBuffer），
    // 由它切成 base64 分片转发给 SW —— chrome.runtime.sendMessage 是 JSON 序列化，
    // 直接发 ArrayBuffer 会变成 {}，这是踩过的坑。
    post({ stage: "decoded", duration: len / 16000, pcm: out.buffer });
  } catch (e) {
    post({ error: String((e && e.message) || e) });
  }
}

/** token → 一次转写会话（接收 content 转来的分片） */
const asrSessions = new Map();

function base64ToInt16(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

/**
 * 开始一次取音频会话：注入页面脚本 + 建会话。
 * 返回 promise，在所有分片拼齐后拿到完整 Int16Array。
 */
function startAudioSession(tabId, payload, onStage) {
  const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const s = { parts: new Map(), total: 0, onStage, done: false };
  s.promise = new Promise((resolve, reject) => {
    s.resolve = resolve;
    s.reject = reject;
  });
  s.timer = setTimeout(() => {
    if (s.done) return;
    s.done = true;
    asrSessions.delete(token);
    s.reject(new Error("等待页面音频超时"));
  }, 240000);
  asrSessions.set(token, s);

  chrome.scripting
    .executeScript({ target: { tabId }, world: "MAIN", func: pageFetchAudio, args: [{ ...payload, token }] })
    .catch((e) => {
      if (s.done) return;
      s.done = true;
      clearTimeout(s.timer);
      asrSessions.delete(token);
      s.reject(e);
    });

  return s.promise;
}

function asrAssemble(s) {
  if (s.done) return;
  // 必须先把「分片是否到齐」判断完，再标记完成并清超时。
  // 之前是先置 done 再检查缺片，结果 META 先到、分片还没到时会话就被判死，
  // 超时也被清掉，Promise 永远不 resolve —— 表现就是一直转圈。
  if (!s.total || s.parts.size < s.total) return;
  s.done = true;
  clearTimeout(s.timer);
  const chunks = [];
  let len = 0;
  for (let i = 0; i < s.total; i++) {
    const part = s.parts.get(i);
    if (!part) return;
    chunks.push(part);
    len += part.length;
  }
  const out = new Int16Array(len);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  s.resolve(out);
}

/**
 * 跑一次完整转写：取音频 → 分段调 ASR → 拼成字幕 → 写缓存。
 * 音频全程只在内存中，函数返回后即被回收；缓存里只有 cues。
 */
async function runAsr(url, tabId) {
  if (!tabId) throw new Error("找不到当前标签页，请刷新页面重试");
  const cfg = await getAsrCfg();
  if (!cfg.key) throw new Error("还没有配置语音转写的 API Key，请到设置页填写");

  const { bvid, aid, page: pageIdx } = parseVideoUrl(url);
  const info = await fetchVideoInfo(bvid, aid);
  const target = info.pages.find((p) => p.index === pageIdx) || info.pages[0];
  if (!target) throw new Error("没有找到分P信息");

  const onStage = (stage, extra) => {
    chrome.tabs.sendMessage(tabId, { type: "ASR_STAGE", url, stage, ...extra }).catch(() => {});
  };

  const pcmAll = await startAudioSession(tabId, { bvid: info.bvid || bvid, cid: target.cid }, onStage);
  if (!pcmAll.length) throw new Error("音频解码结果为空");

  const rate = cfg.sampleRate || ASR_DEFAULTS.sampleRate;
  let pcm = pcmAll;
  const maxSamples = ASR_MAX_SEC * rate;
  if (pcm.length > maxSamples) pcm = pcm.subarray(0, maxSamples);

  const cues = await transcribeAll(pcm, cfg, (done, total) => {
    onStage("transcribing", { done, total });
  });
  if (!cues.length) throw new Error("转写结果为空，可能是音频里没有人声");

  const data = {
    ok: true,
    source: "asr",
    track: { lan: "asr", lan_doc: "语音转写", ai_type: 0 },
    cues,
    page: { index: target.index, cid: target.cid, part: target.part, duration: target.duration },
    info: { bvid: info.bvid || bvid, title: info.title, owner: info.owner },
    login: await checkLogin(),
  };

  const key = cacheKey(url);
  if (key) await chrome.storage.local.set({ [key]: { ts: Date.now(), data } });
  return data;
}

// ---------------------------------------------------------------------------
// DeepSeek 登录态
//
// token 存在 chat.deepseek.com 的 localStorage.userToken 里。
// worker 读不到别的域的 localStorage，所以有两种取法：
//   1. 用 chrome.scripting 往 chat.deepseek.com 的标签页里注入函数读取（MAIN world）
//   2. 用户在设置页手动粘贴
// 拿到后缓存在 chrome.storage.local，失效时再走一次流程。
// ---------------------------------------------------------------------------

const DS_ORIGIN = "https://chat.deepseek.com";

async function findDeepSeekTab() {
  const tabs = await chrome.tabs.query({ url: DS_ORIGIN + "/*" });
  return tabs.length ? tabs[0] : null;
}

/** 往 chat.deepseek.com 标签页注入脚本读 localStorage（必须 MAIN world） */
async function readTokenFromTab(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN", // localStorage 属于页面，同源才能读
      func: () => {
        const out = { token: null, key: null, user: null };
        try {
          const bag = ["userToken"];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && /token/i.test(k) && !bag.includes(k)) bag.push(k);
          }
          for (const k of bag) {
            const raw = localStorage.getItem(k);
            if (!raw) continue;
            let v = raw;
            try {
              const j = JSON.parse(raw);
              if (j && typeof j === "object") v = j.value || j.token || v;
            } catch {}
            if (typeof v === "string" && v.trim()) {
              out.token = v;
              out.key = k;
              break;
            }
          }
        } catch {}
        try {
          const raw = localStorage.getItem("__appKit_userInfo");
          if (raw) {
            const j = JSON.parse(raw);
            out.user = j && j.value ? j.value : j;
          }
        } catch {}
        return out;
      },
    });
    return results?.[0]?.result || null;
  } catch {
    return null;
  }
}

/** 校验 token 是否真的可用（只读接口） */
async function verifyDeepSeekToken(token) {
  try {
    const res = await fetch(DS_ORIGIN + "/api/v0/users/current", {
      headers: {
        Authorization: "Bearer " + token,
        Accept: "*/*",
        "x-client-platform": "web",
        "x-client-version": "1.0.0",
      },
    });
    const body = await res.json();
    return {
      ok: body.code === 0 && !!body.data,
      code: body.code,
      msg: body.msg,
      data: body.data || null,
    };
  } catch (e) {
    return { ok: false, msg: String(e && e.message) };
  }
}

/**
 * 同步 DeepSeek 登录态。
 * @param {boolean} openLogin 未登录时是否自动打开登录页
 */
async function syncDeepSeek(openLogin = false) {
  const tab = await findDeepSeekTab();

  if (tab) {
    const info = await readTokenFromTab(tab.id);
    if (info && info.token) {
      const auth = {
        token: info.token,
        user: info.user || null,
        syncedAt: Date.now(),
        jwt: decodeJwtPayload(info.token),
      };
      await chrome.storage.local.set({ ds_auth: auth });
      return { ok: true, auth };
    }
  }

  if (openLogin) {
    const url = DS_ORIGIN + "/sign_in";
    if (tab) {
      await chrome.tabs.update(tab.id, { url, active: true });
      return { ok: false, reason: "opened", tabId: tab.id, msg: "已跳转到登录页" };
    }
    const created = await chrome.tabs.create({ url, active: true });
    return { ok: false, reason: "opened", tabId: created.id, msg: "已打开登录页" };
  }

  return {
    ok: false,
    reason: tab ? "no_token" : "no_tab",
    msg: tab ? "页面里没有找到登录 token" : "没有打开 chat.deepseek.com",
  };
}

async function getDeepSeekAuth() {
  const { ds_auth } = await chrome.storage.local.get("ds_auth");
  if (ds_auth && isTokenUsable(ds_auth.token)) {
    // 顺手验一次，避免拿到过期 token 还以为有效
    const v = await verifyDeepSeekToken(ds_auth.token);
    if (v.ok) {
      return { ...ds_auth, verified: true, user: v.data || ds_auth.user };
    }
  }
  // 尝试从标签页里救一次
  const r = await syncDeepSeek(false);
  return r.ok ? r.auth : null;
}

// ---------------------------------------------------------------------------
// 提示词（总结 / 视频问答）
// ---------------------------------------------------------------------------

async function getPrompts() {
  const { promptCfg } = await chrome.storage.local.get("promptCfg");
  return effectivePrompts(promptCfg);
}

async function savePrompts(raw) {
  const override = normalizeOverride(raw);
  if (Object.keys(override).length) {
    await chrome.storage.local.set({ promptCfg: override });
  } else {
    await chrome.storage.local.remove("promptCfg");
  }
  return getPrompts();
}

// ---------------------------------------------------------------------------
// 消息路由
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "SUBTITLES": {
          const data = await getSubtitlesCached(msg.url, Boolean(msg.force));
          sendResponse({ ok: true, data });
          return;
        }
        case "ASR_RUN": {
          // 转写要跑几分钟，不能占着消息通道等结果 —— Chrome 会在通道超时后
          // 报「channel closed before a response was received」。
          // 这里立刻应答，进度和结果都用 tabs.sendMessage 主动推回去。
          const tabId = sender.tab && sender.tab.id;
          const url = msg.url;
          asrDbg("run", { tabId: tabId || null, url: String(url).slice(-30) });
          sendResponse({ ok: true, data: { started: true } });
          (async () => {
            try {
              const data = await runAsr(url, tabId);
              asrDbg("done", { cues: data.cues.length });
              chrome.tabs.sendMessage(tabId, { type: "ASR_DONE", url, data }).catch(() => {});
            } catch (e) {
              asrDbg("fail", { msg: String((e && e.message) || e) });
              chrome.tabs
                .sendMessage(tabId, { type: "ASR_FAIL", url, error: String((e && e.message) || e) })
                .catch(() => {});
            }
          })();
          return;
        }
        case "ASR_EVENT": {
          // 页面里的阶段/错误事件，按 token 接回对应会话
          const s = asrSessions.get(msg.token);
          if (s) {
            if (msg.error) {
              if (!s.done) {
                s.done = true;
                clearTimeout(s.timer);
                asrSessions.delete(msg.token);
                s.reject(new Error(msg.error));
              }
            } else {
              s.onStage?.(msg.stage, { bytes: msg.bytes, duration: msg.duration });
            }
          }
          sendResponse({ ok: true });
          return;
        }
        case "ASR_META": {
          const s = asrSessions.get(msg.token);
          if (s) {
            s.total = Number(msg.total) || 0;
            if (s.total <= 0) {
              s.done = true;
              clearTimeout(s.timer);
              asrSessions.delete(msg.token);
              s.reject(new Error("音频解码结果为空"));
            } else {
              asrAssemble(s);
            }
          }
          sendResponse({ ok: true });
          return;
        }
        case "ASR_CHUNK": {
          const s = asrSessions.get(msg.token);
          if (!s) {
            // 会话丢了（比如 worker 中途重启），让 content 立刻停下而不是一直等
            sendResponse({ ok: false, error: "转写会话已失效，请重试" });
            return;
          }
          if (!s.done) {
            s.parts.set(Number(msg.idx) || 0, base64ToInt16(msg.b64 || ""));
            if (s.total && s.parts.size >= s.total) asrAssemble(s);
          }
          sendResponse({ ok: true });
          return;
        }
        case "ASR_TEST": {
          // 用 1 秒静音探一次接口，只验证 Key 和地址是否可用
          const cfg = await getAsrCfg();
          if (!cfg.key) {
            sendResponse({ ok: false, error: "还没有填写 API Key" });
            return;
          }
          const wav = encodeWav(new Int16Array(16000), 16000);
          const text = await transcribeWav(wav, cfg);
          sendResponse({ ok: true, data: { text } });
          return;
        }
        case "CLEAR_SUB_CACHE": {
          const n = await clearSubtitleCache();
          sendResponse({ ok: true, data: { removed: n } });
          return;
        }
        case "LOGIN_STATE": {
          sendResponse({ ok: true, data: await checkLogin() });
          return;
        }
        case "VIDEO_INFO": {
          const { bvid, aid } = parseVideoUrl(msg.url);
          const info = await fetchVideoInfo(bvid, aid);
          sendResponse({ ok: true, data: info });
          return;
        }
        case "SERVER_HEALTH": {
          // 纯 JS 版没有本地服务了，保留消息类型以兼容旧 UI
          sendResponse({ ok: false, data: null });
          return;
        }
        case "DS_SYNC": {
          sendResponse({ ok: true, data: await syncDeepSeek(Boolean(msg.open)) });
          return;
        }
        case "DS_AUTH_STATE": {
          const auth = await getDeepSeekAuth();
          sendResponse({
            ok: true,
            data: auth
              ? { loggedIn: true, user: auth.user, syncedAt: auth.syncedAt }
              : { loggedIn: false },
          });
          return;
        }
        case "DS_SET_TOKEN": {
          const tok = String(msg.token || "").trim();
          if (!tok) {
            sendResponse({ ok: false, error: "token 为空" });
            return;
          }
          const v = await verifyDeepSeekToken(tok);
          if (!v.ok) {
            sendResponse({ ok: false, error: `token 无效：${v.msg || v.code}` });
            return;
          }
          const auth = {
            token: tok,
            user: v.data,
            jwt: decodeJwtPayload(tok),
            syncedAt: Date.now(),
            manual: true,
          };
          await chrome.storage.local.set({ ds_auth: auth });
          sendResponse({ ok: true, data: { loggedIn: true, user: v.data } });
          return;
        }
        case "DS_CLEAR": {
          await chrome.storage.local.remove("ds_auth");
          sendResponse({ ok: true });
          return;
        }
        case "PROMPTS_GET": {
          sendResponse({ ok: true, data: await getPrompts() });
          return;
        }
        case "PROMPTS_SAVE": {
          sendResponse({ ok: true, data: await savePrompts(msg.value) });
          return;
        }
        case "PROMPTS_RESET": {
          await chrome.storage.local.remove("promptCfg");
          sendResponse({ ok: true, data: await getPrompts() });
          return;
        }
        case "OPEN_OPTIONS": {
          chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          return;
        }
        default:
          sendResponse({ ok: false, error: "unknown message type" });
      }
    } catch (e) {
      sendResponse({
        ok: false,
        error: e.message || String(e),
        status: e.status || 0,
        offline: !e.status,
      });
    }
  })();
  return true;
});

// ---------------------------------------------------------------------------
// DeepSeek 流式问答
//
// 用 long-lived port 承载：content script 关闭面板或切换视频时请求不会丢，
// 而且能逐字把增量推回 UI。
//
// port 名 "ds_stream"，协议：
//   发 → {type:"start", payload:{
//          prompt, systemPrompt?, chatSessionId?, parentMessageId?,
//          thinking, search, files?:[{name, mimeType, dataUrl}]
//        }}
//   收 ← {type:"delta", text}     正文增量
//        {type:"think", text}     思维链增量（深度思考时）
//        {type:"session", sessionId}
//        {type:"upload", text}    文件上传/解析进度
//        {type:"done", text, thinking, messageId}
//        {type:"error", msg, needLogin}
//
// 关于 systemPrompt：只在该会话的**第一轮**传。后续轮次靠 chat_session_id
// + parent_message_id 维持上下文，重复拼系统提示词既浪费 token 又可能让模型
// 把规则当成用户的新要求重复回应。
// ---------------------------------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "ds_stream") return;

  let aborted = false;
  port.onDisconnect.addListener(() => {
    aborted = true;
  });

  port.onMessage.addListener(async (msg) => {
    if (msg.type === "abort") {
      aborted = true;
      return;
    }
    if (msg.type !== "start") return;

    const p = msg.payload || {};
    try {
      const auth = await getDeepSeekAuth();
      if (!auth) {
        port.postMessage({ type: "error", msg: "未登录 DeepSeek", needLogin: true });
        return;
      }

      const client = new DeepSeekClient({ token: auth.token });

      let sessionId = p.chatSessionId;
      if (!sessionId) {
        const s = await client.createSession();
        sessionId = s.chatSessionId;
        port.postMessage({ type: "session", sessionId });
      }

      // 上传附件（如有），必须等解析完成才能引用
      const refFileIds = [];
      const files = Array.isArray(p.files) ? p.files : [];
      for (const f of files) {
        if (aborted) return;
        port.postMessage({ type: "upload", text: `上传 ${f.name}…` });
        const bytes = dataUrlToBytes(f.dataUrl);
        const info = await client.uploadFile(bytes, f.name, f.mimeType);
        port.postMessage({ type: "upload", text: `解析 ${f.name}…` });
        await client.waitFileReady(info.id, {
          onProgress: (status) => {
            if (!aborted) port.postMessage({ type: "upload", text: `解析 ${f.name}… ${status}` });
          },
        });
        refFileIds.push(info.id);
        port.postMessage({ type: "upload", text: `${f.name} ✓` });
      }

      // 系统提示词只拼在第一轮
      const prompt = p.systemPrompt ? `${p.systemPrompt}\n\n---\n\n${p.prompt}` : p.prompt;

      const result = await client.completion({
        prompt,
        chatSessionId: sessionId,
        parentMessageId: p.parentMessageId || null,
        thinkingEnabled: !!p.thinking,
        searchEnabled: !!p.search,
        refFileIds,
        onDelta: (t) => {
          if (!aborted) port.postMessage({ type: "delta", text: t });
        },
        onThink: (t) => {
          if (!aborted) port.postMessage({ type: "think", text: t });
        },
        onToast: (d) => {
          if (!aborted) port.postMessage({ type: "toast", data: d });
        },
      });

      if (!aborted) {
        port.postMessage({
          type: "done",
          text: result.text,
          thinking: result.thinking,
          messageId: result.messageId,
        });
      }
    } catch (e) {
      const msgText = String((e && e.message) || e);
      if (!aborted) {
        port.postMessage({
          type: "error",
          msg: msgText,
          needLogin: msgText === "AUTH_EXPIRED",
        });
      }
    }
  });
});

/** 把 dataUrl 还原成 Uint8Array（content script 传文件用这个格式） */
function dataUrlToBytes(dataUrl) {
  const m = /^data:([^;]*);base64,(.*)$/.exec(dataUrl);
  if (!m) throw new Error("无效的文件数据");
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

chrome.runtime.onInstalled.addListener(async () => {
  // 纯 JS 版不再需要本地服务地址
  await chrome.storage.local.remove(["serverBase", "bili"]);
  // 升级（含版本号变更）时立刻清掉旧版字幕缓存，
  // 否则用户会在 TTL 内继续读到用旧逻辑写入的错误结果。
  await sweepStaleCache();
});

// 点击图标：跳到设置页（面板已内嵌在页面里，不再需要独立标签页）
chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});
