// DeepSeek 余额与 Token 用量 — Scriptable 主屏幕小组件
//
// 数据来源
//   余额：优先用官方接口 GET https://api.deepseek.com/user/balance（需要 API Key）；
//        没填 API Key 时，用平台 userToken 读取 /api/v0/users/get_user_summary 的钱包余额。
//        所以只填平台 userToken 也能同时查看余额和 Token 用量。
//   用量：DeepSeek 网页控制台内部接口
//        GET https://platform.deepseek.com/api/v0/usage/amount?month=…&year=…&tz=…
//        这是一个未公开的网页接口，API Key 不能调用它，需要平台 userToken。
//
// 第一次使用：在 Scriptable 里直接运行本脚本，按提示输入平台 userToken 即可。
// API Key 是可选的（有的话会优先用官方余额接口）。两项都填也可以。
// 凭据只保存在本机 Scriptable 的 Keychain 里，不会写进缓存或显示在小组件中。
// 如何取得平台 userToken：
//   1. 用电脑浏览器登录 https://platform.deepseek.com
//   2. 打开开发者工具 Console，输入：
//        JSON.parse(localStorage.getItem('userToken')).value
//   3. 复制返回的字符串，填到 Scriptable 的「平台 userToken」输入框。
//   userToken 过期后，用量会显示需要重新设置；重新运行脚本修改凭据即可。
//
// 小组件：小号只显示余额和今日/本月用量摘要；中号左右分栏；大号显示更多明细。
// 点按小组件会打开本脚本的菜单，可重新查询或修改凭据。

const C = {
    bg: new Color("EEF3FF"),
    card: new Color("FFFFFF"),
    ink: new Color("14203A"),
    sub: new Color("5B6985"),
    blue: new Color("4D6BFE"),
    blueSoft: new Color("E6ECFF"),
    green: new Color("178F57"),
    amber: new Color("A56A00"),
    amberSoft: new Color("FFF4D6"),
    red: new Color("B83A2E"),
    line: new Color("DCE5FA")
};

const API_KEY_STORE = "deepseek_usage_widget_api_key";
const PLATFORM_TOKEN_STORE = "deepseek_usage_widget_platform_token";
const CACHE_FILE = "deepseek-usage-widget-cache-v1.json";
const REQUEST_TIMEOUT = 15;
const AUTO_REFRESH_MINUTES = 30;

/* ---------- 凭据与缓存 ---------- */

function getSecret(name) {
    try {
        if (Keychain.contains(name)) return String(Keychain.get(name)).trim();
    } catch (e) {}
    return "";
}

function setSecret(name, value) {
    try { Keychain.set(name, value); return true; } catch (e) { return false; }
}

function cachePath() {
    const fm = FileManager.local();
    return fm.joinPath(fm.libraryDirectory(), CACHE_FILE);
}

function readCache() {
    try {
        const fm = FileManager.local(), p = cachePath();
        if (fm.fileExists(p)) {
            const parsed = JSON.parse(fm.readString(p));
            if (parsed && typeof parsed === "object") return parsed;
        }
    } catch (e) {}
    return {};
}

function writeCache(cache) {
    try {
        const fm = FileManager.local();
        fm.writeString(cachePath(), JSON.stringify(cache));
    } catch (e) {}
}

/* ---------- 格式化 ---------- */

function pad2(n) { return n < 10 ? "0" + n : String(n); }

function dateKey(d) {
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
}

function clockText(ms) {
    const d = new Date(ms);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
}

function dateTimeText(ms) {
    const d = new Date(ms);
    return (d.getMonth() + 1) + "月" + d.getDate() + "日 " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
}

function compactNumber(n) {
    n = Number(n);
    if (!Number.isFinite(n)) return "—";
    const abs = Math.abs(n);
    let value, suffix;
    if (abs >= 1e12) { value = n / 1e12; suffix = "T"; }
    else if (abs >= 1e9) { value = n / 1e9; suffix = "B"; }
    else if (abs >= 1e6) { value = n / 1e6; suffix = "M"; }
    else if (abs >= 1e3) { value = n / 1e3; suffix = "K"; }
    else return String(Math.round(n));
    const digits = Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2;
    const factor = Math.pow(10, digits);
    const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
    let s = rounded.toFixed(digits);
    if (s.indexOf(".") >= 0) s = s.replace(/0+$/, "").replace(/\.$/, "");
    return s + suffix;
}

function countText(n) {
    const s = String(Math.round(Number(n) || 0));
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function moneyText(n, currency) {
    const cur = String(currency || "CNY").toUpperCase();
    const symbol = cur === "CNY" ? "¥" : cur === "USD" ? "$" : cur + " ";
    const value = Number(n);
    return symbol + (Number.isFinite(value) ? value.toFixed(2) : "—");
}

function hitRateText(u) {
    if (!u || !u.input) return "—";
    return Math.round((u.hit / u.input) * 100) + "%";
}

function shortError(e) {
    const msg = e && e.message ? String(e.message) : String(e || "未知错误");
    return msg.length > 100 ? msg.slice(0, 100) + "…" : msg;
}

/* ---------- API 解析 ---------- */

function parseBalancePayload(payload) {
    if (!payload || !Array.isArray(payload.balance_infos)) {
        throw new Error("余额接口返回格式异常");
    }
    const infos = payload.balance_infos.map((info) => ({
        currency: String(info && info.currency || "CNY").toUpperCase(),
        total: Number(info && info.total_balance),
        granted: Number(info && info.granted_balance),
        toppedUp: Number(info && info.topped_up_balance)
    }));
    if (infos.length === 0) throw new Error("余额接口没有返回余额信息");
    const chosen = infos.find((i) => i.total > 0) || infos[0];
    return {
        isAvailable: payload.is_available === true,
        currency: chosen.currency,
        total: Number.isFinite(chosen.total) ? chosen.total : 0,
        granted: Number.isFinite(chosen.granted) ? chosen.granted : 0,
        toppedUp: Number.isFinite(chosen.toppedUp) ? chosen.toppedUp : 0
    };
}

function parsePlatformBalancePayload(payload) {
    if (!payload || typeof payload !== "object") throw new Error("平台余额接口返回格式异常");
    const code = payload.code === undefined ? 0 : Number(payload.code);
    if (code !== 0) {
        if (code === 40002 || code === 40003) throw new Error("平台 Token 已失效，请重新设置");
        throw new Error(payload.msg || ("平台余额接口返回 code " + code));
    }
    const data = payload.data;
    if (!data || typeof data !== "object") throw new Error("平台余额接口没有返回 data");
    const bizCode = data.biz_code === undefined ? 0 : Number(data.biz_code);
    if (bizCode !== 0) {
        if (bizCode === 40002 || bizCode === 40003) throw new Error("平台 Token 已失效，请重新设置");
        throw new Error(data.biz_msg || ("平台余额接口返回 biz_code " + bizCode));
    }
    const biz = data.biz_data;
    if (!biz || typeof biz !== "object") throw new Error("平台余额接口没有返回 biz_data");
    const wallets = {};
    const add = (list, field) => {
        if (!Array.isArray(list)) return;
        list.forEach((item) => {
            if (!item) return;
            const currency = String(item.currency || "CNY").toUpperCase();
            const amount = Number(item.balance);
            if (!Number.isFinite(amount)) return;
            if (!wallets[currency]) wallets[currency] = { toppedUp: 0, granted: 0 };
            wallets[currency][field] += amount;
        });
    };
    add(biz.normal_wallets, "toppedUp");
    add(biz.bonus_wallets, "granted");
    const keys = Object.keys(wallets);
    if (keys.length === 0) throw new Error("平台余额接口没有返回钱包");
    const currency = keys.find((k) => wallets[k].toppedUp + wallets[k].granted > 0) || keys[0];
    const w = wallets[currency];
    const total = w.toppedUp + w.granted;
    return { isAvailable: total > 0, currency, total, granted: w.granted, toppedUp: w.toppedUp };
}

function emptyUsage() {
    return { hit: 0, miss: 0, output: 0, requests: 0 };
}

function addUsage(acc, models) {
    if (!Array.isArray(models)) return;
    models.forEach((model) => {
        if (!model || !Array.isArray(model.usage)) return;
        model.usage.forEach((item) => {
            if (!item) return;
            const type = String(item.type || "").toUpperCase();
            const amount = Number(item.amount);
            if (!Number.isFinite(amount)) return;
            if (type === "PROMPT_CACHE_HIT_TOKEN") acc.hit += amount;
            else if (type === "PROMPT_CACHE_MISS_TOKEN" || type === "PROMPT_TOKEN") acc.miss += amount;
            else if (type === "RESPONSE_TOKEN") acc.output += amount;
            else if (type === "REQUEST") acc.requests += amount;
        });
    });
}

function finishUsage(acc) {
    const input = acc.hit + acc.miss;
    return { hit: acc.hit, miss: acc.miss, input, output: acc.output, total: input + acc.output, requests: acc.requests };
}

function findTopModel(models) {
    if (!Array.isArray(models)) return null;
    let name = null, max = 0;
    models.forEach((model) => {
        if (!model || !Array.isArray(model.usage)) return;
        let count = 0;
        model.usage.forEach((item) => {
            if (!item || String(item.type || "").toUpperCase() === "REQUEST") return;
            const n = Number(item.amount);
            if (Number.isFinite(n)) count += n;
        });
        if (model.model && count > max) { max = count; name = String(model.model); }
    });
    return name;
}

function parseUsagePayload(payload, now) {
    if (!payload || typeof payload !== "object") throw new Error("平台用量接口返回格式异常");
    const code = payload.code === undefined ? 0 : Number(payload.code);
    if (code !== 0) {
        if (code === 40002 || code === 40003) throw new Error("平台 Token 已失效，请重新设置");
        throw new Error(payload.msg || ("平台用量接口返回 code " + code));
    }
    const data = payload.data;
    if (!data || typeof data !== "object") throw new Error("平台用量接口没有返回 data");
    const bizCode = data.biz_code === undefined ? 0 : Number(data.biz_code);
    if (bizCode !== 0) {
        if (bizCode === 40002 || bizCode === 40003) throw new Error("平台 Token 已失效，请重新设置");
        throw new Error(data.biz_msg || ("平台用量接口返回 biz_code " + bizCode));
    }
    const biz = data.biz_data;
    if (!biz || typeof biz !== "object" || Array.isArray(biz)) throw new Error("平台用量接口没有返回 biz_data");

    const todayAcc = emptyUsage(), monthAcc = emptyUsage();
    const today = dateKey(now);
    let sawDays = false;
    if (Array.isArray(biz.days)) {
        biz.days.forEach((day) => {
            if (!day || !Array.isArray(day.data)) return;
            sawDays = true;
            if (String(day.date || "").slice(0, 10) === today) addUsage(todayAcc, day.data);
        });
    }

    if (Array.isArray(biz.total)) {
        addUsage(monthAcc, biz.total);
    } else if (sawDays) {
        biz.days.forEach((day) => { if (day && Array.isArray(day.data)) addUsage(monthAcc, day.data); });
    }

    return {
        today: finishUsage(todayAcc),
        month: finishUsage(monthAcc),
        topModel: findTopModel(biz.total),
        todayKey: today
    };
}

/* ---------- 网络 ---------- */

async function httpGetText(url, headers) {
    const req = new Request(url);
    req.method = "GET";
    req.headers = headers;
    req.timeoutInterval = REQUEST_TIMEOUT;
    let text = null, caught = null;
    try { text = await req.loadString(); } catch (e) { caught = e; }
    let status = 0;
    try { if (req.response) status = req.response.statusCode; } catch (e) {}
    if (caught && status !== 401 && status !== 403) throw new Error("网络请求失败");
    if (status === 0 && caught) throw new Error("网络请求失败");
    return { status, text: typeof text === "string" ? text : "" };
}

function parseJsonOrThrow(text, label) {
    try { return JSON.parse(text); }
    catch (e) { throw new Error(label + "返回的不是 JSON"); }
}

async function fetchBalance(apiKey) {
    const res = await httpGetText("https://api.deepseek.com/user/balance", {
        "Authorization": "Bearer " + apiKey,
        "Accept": "application/json"
    });
    if (res.status === 401) throw new Error("API Key 无效（401）");
    if (res.status === 403) throw new Error("余额接口拒绝访问（403）");
    if (res.status !== 200) throw new Error("余额接口 HTTP " + res.status);
    return parseBalancePayload(parseJsonOrThrow(res.text, "余额接口"));
}

async function fetchPlatformBalance(userToken) {
    const res = await httpGetText("https://platform.deepseek.com/api/v0/users/get_user_summary", {
        "Authorization": "Bearer " + userToken,
        "Accept": "application/json",
        "x-client-platform": "web",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
    });
    if (res.status === 401 || res.status === 403) throw new Error("平台 Token 已失效，请重新设置");
    if (res.status !== 200) throw new Error("平台余额接口 HTTP " + res.status);
    return parsePlatformBalancePayload(parseJsonOrThrow(res.text, "平台余额接口"));
}

async function fetchUsage(userToken, now) {
    const month = now.getMonth() + 1;
    const year = now.getFullYear();
    const tzSeconds = -now.getTimezoneOffset() * 60;
    const url = "https://platform.deepseek.com/api/v0/usage/amount?month=" + month +
        "&year=" + year + "&tz=" + tzSeconds;
    const res = await httpGetText(url, {
        "Authorization": "Bearer " + userToken,
        "Accept": "application/json",
        "x-client-platform": "web",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
    });
    if (res.status === 401 || res.status === 403) throw new Error("平台 Token 已失效，请重新设置");
    if (res.status !== 200) throw new Error("平台用量接口 HTTP " + res.status);
    return parseUsagePayload(parseJsonOrThrow(res.text, "平台用量接口"), now);
}

async function collectData() {
    const now = new Date();
    const previous = readCache();
    let cacheDirty = false;
    const result = {
        now,
        balance: null, balanceAt: 0, balanceError: null,
        usage: null, usageAt: 0, usageError: null
    };
    const apiKey = getSecret(API_KEY_STORE), token = getSecret(PLATFORM_TOKEN_STORE);
    const jobs = [];

    if (!apiKey && !token) {
        result.balanceError = "未配置 API Key 或平台 userToken";
    } else {
        jobs.push((async () => {
            try {
                let b = null, lastError = null;
                if (apiKey) {
                    try { b = await fetchBalance(apiKey); } catch (e) { lastError = e; }
                }
                if (!b && token) {
                    try { b = await fetchPlatformBalance(token); } catch (e) { lastError = e; }
                }
                if (!b) throw lastError || new Error("未获取余额");
                result.balance = b;
                result.balanceAt = Date.now();
                previous.balance = { at: result.balanceAt, data: b };
                cacheDirty = true;
            } catch (e) {
                result.balanceError = shortError(e);
                if (previous.balance && previous.balance.data) {
                    result.balance = previous.balance.data;
                    result.balanceAt = previous.balance.at || 0;
                }
            }
        })());
    }

    if (!token) {
        result.usageError = "未配置平台 userToken";
    } else {
        jobs.push((async () => {
            try {
                const u = await fetchUsage(token, now);
                result.usage = u;
                result.usageAt = Date.now();
                previous.usage = { at: result.usageAt, data: u };
                cacheDirty = true;
            } catch (e) {
                result.usageError = shortError(e);
                if (previous.usage && previous.usage.data) {
                    result.usage = previous.usage.data;
                    result.usageAt = previous.usage.at || 0;
                }
            }
        })());
    }

    await Promise.all(jobs);
    if (cacheDirty) writeCache(previous);
    return result;
}

/* ---------- 小组件绘制 ---------- */

function addText(parent, value, opts) {
    opts = opts || {};
    const t = parent.addText(String(value));
    t.font = opts.font || Font.regularSystemFont(12);
    t.textColor = opts.color || C.ink;
    t.lineLimit = opts.lineLimit === undefined ? 1 : opts.lineLimit;
    if (opts.minScale !== undefined) t.minimumScaleFactor = opts.minScale;
    return t;
}

function updatedText(data) {
    const at = Math.max(data.balanceAt || 0, data.usageAt || 0);
    if (!at) return "尚未更新";
    const stale = !!((data.balanceError && data.balance) || (data.usageError && data.usage));
    return (stale ? "缓存 " : "更新 ") + clockText(at);
}

function buildSmall(widget, data) {
    widget.backgroundColor = C.bg;
    widget.setPadding(12, 12, 12, 12);
    widget.spacing = 0;

    const top = widget.addStack();
    top.centerAlignContent();
    addText(top, "DeepSeek", { font: Font.boldSystemFont(14), color: C.blue });
    top.addSpacer();
    addText(top, "余额", { font: Font.mediumSystemFont(10), color: C.sub });

    widget.addSpacer();
    if (data.balance) {
        addText(widget, moneyText(data.balance.total, data.balance.currency), {
            font: Font.boldSystemFont(27), color: data.balance.isAvailable ? C.ink : C.amber, minScale: 0.65
        });
        if (!data.balance.isAvailable) {
            addText(widget, "当前不可用", { font: Font.mediumSystemFont(9), color: C.amber });
        }
    } else {
        addText(widget, "—", { font: Font.boldSystemFont(27), color: C.sub });
        addText(widget, data.balanceError || "未获取", {
            font: Font.regularSystemFont(9), color: data.balanceError ? C.red : C.sub, lineLimit: 2, minScale: 0.75
        });
    }

    widget.addSpacer(2);
    if (data.usage) {
        addText(widget, "今日 " + compactNumber(data.usage.today.total) + " Tokens", {
            font: Font.semiboldSystemFont(11), color: C.ink, minScale: 0.8
        });
        addText(widget, "本月 " + compactNumber(data.usage.month.total) + " · 命中 " + hitRateText(data.usage.today), {
            font: Font.regularSystemFont(9.5), color: C.sub, minScale: 0.8
        });
    } else {
        addText(widget, data.usageError || "用量未获取", {
            font: Font.mediumSystemFont(10), color: data.usageError ? C.amber : C.sub, lineLimit: 2, minScale: 0.75
        });
    }

    widget.addSpacer();
    const stale = !!((data.balanceError && data.balance) || (data.usageError && data.usage));
    addText(widget, updatedText(data), {
        font: Font.regularSystemFont(9), color: stale ? C.amber : C.sub
    });
}

function buildWide(widget, data, large) {
    widget.backgroundColor = C.bg;
    widget.setPadding(large ? 16 : 12, large ? 18 : 14, large ? 14 : 10, large ? 18 : 14);
    widget.spacing = 0;

    const top = widget.addStack();
    top.centerAlignContent();
    addText(top, "DeepSeek", { font: Font.boldSystemFont(large ? 20 : 16), color: C.blue });
    top.addSpacer(5);
    addText(top, "余额与 Tokens", { font: Font.mediumSystemFont(large ? 11 : 10), color: C.sub });
    top.addSpacer();
    const stale = !!((data.balanceError && data.balance) || (data.usageError && data.usage));
    addText(top, updatedText(data), { font: Font.regularSystemFont(large ? 10 : 9), color: stale ? C.amber : C.sub });
    widget.addSpacer(large ? 10 : 6);

    const body = widget.addStack();
    body.topAlignContent();
    const cardPad = large ? 10 : 7;

    // Left: balance
    const left = body.addStack();
    left.layoutVertically();
    left.backgroundColor = C.card;
    left.cornerRadius = 11;
    left.setPadding(cardPad, cardPad + 2, cardPad, cardPad + 2);
    addText(left, "账户余额", { font: Font.mediumSystemFont(large ? 11 : 10), color: C.sub });
    if (data.balance) {
        addText(left, moneyText(data.balance.total, data.balance.currency), {
            font: Font.boldSystemFont(large ? 31 : 25), color: data.balance.isAvailable ? C.ink : C.amber, minScale: 0.7
        });
        addText(left, "充值 " + moneyText(data.balance.toppedUp, data.balance.currency) +
            " · 赠金 " + moneyText(data.balance.granted, data.balance.currency), {
            font: Font.regularSystemFont(large ? 10 : 8.5), color: C.sub, minScale: 0.66
        });
        if (!data.balance.isAvailable) {
            addText(left, "当前不可用", { font: Font.mediumSystemFont(9), color: C.amber });
        }
        if (data.balanceError) {
            addText(left, "缓存 · " + data.balanceError, {
                font: Font.regularSystemFont(8.5), color: C.amber, lineLimit: 1, minScale: 0.65
            });
        }
    } else {
        addText(left, "—", { font: Font.boldSystemFont(large ? 31 : 25), color: C.sub });
        addText(left, data.balanceError || "未获取", {
            font: Font.regularSystemFont(large ? 10 : 8.5), color: data.balanceError ? C.red : C.sub,
            lineLimit: 2, minScale: 0.68
        });
    }

    body.addSpacer(8);

    // Right: token usage
    const right = body.addStack();
    right.layoutVertically();
    right.backgroundColor = C.card;
    right.cornerRadius = 11;
    right.setPadding(cardPad, cardPad + 2, cardPad, cardPad + 2);
    if (data.usage) {
        addText(right, "今日 Tokens" + (data.usageError ? " · 缓存" : ""), {
            font: Font.mediumSystemFont(large ? 11 : 10), color: data.usageError ? C.amber : C.sub
        });
        const t = data.usage.today, m = data.usage.month;
        addText(right, compactNumber(t.total), { font: Font.boldSystemFont(large ? 28 : 22), color: C.blue, minScale: 0.7 });
        addText(right, "输入 " + compactNumber(t.input) + " · 输出 " + compactNumber(t.output), {
            font: Font.regularSystemFont(large ? 10.5 : 9), color: C.sub, minScale: 0.7
        });
        addText(right, "本月 " + compactNumber(m.total) + " · " + countText(m.requests) + " 次请求", {
            font: Font.regularSystemFont(large ? 10.5 : 9), color: C.sub, minScale: 0.7
        });
        addText(right, "今日缓存命中 " + hitRateText(t), {
            font: Font.regularSystemFont(large ? 10.5 : 9), color: C.sub, minScale: 0.7
        });
        if (large) {
            addText(right, "今日请求 " + countText(t.requests) + " 次 · 输入 " + compactNumber(t.hit) + " 命中 / " + compactNumber(t.miss) + " 未命中", {
                font: Font.regularSystemFont(9.5), color: C.sub, minScale: 0.68
            });
        }
    } else {
        addText(right, "今日 Tokens", { font: Font.mediumSystemFont(large ? 11 : 10), color: C.sub });
        addText(right, "—", { font: Font.boldSystemFont(large ? 28 : 22), color: C.sub });
        addText(right, data.usageError || "未获取", {
            font: Font.regularSystemFont(large ? 10.5 : 9), color: data.usageError ? C.amber : C.sub,
            lineLimit: 2, minScale: 0.7
        });
        addText(right, "点按小组件打开脚本设置", { font: Font.regularSystemFont(9), color: C.sub, minScale: 0.8 });
    }

    if (large) {
        widget.addSpacer();
        if (data.usage && data.usage.topModel) {
            addText(widget, "本月主要模型：" + data.usage.topModel, { font: Font.regularSystemFont(10), color: C.sub, minScale: 0.75 });
        }
        addText(widget, "余额：DeepSeek 官方 API　·　用量：平台网页接口（非公开）", {
            font: Font.regularSystemFont(9), color: C.sub, minScale: 0.68
        });
    }
}

function buildSetupWidget(widget) {
    widget.backgroundColor = C.bg;
    widget.setPadding(16, 18, 16, 18);
    widget.spacing = 0;
    widget.addSpacer();
    const title = widget.addText("DeepSeek 余额与用量");
    title.font = Font.boldSystemFont(18);
    title.textColor = C.blue;
    title.centerAlignText();
    widget.addSpacer(8);
    const msg = widget.addText("点这里打开 Scriptable\n填写 API Key 和平台 userToken");
    msg.font = Font.mediumSystemFont(13);
    msg.textColor = C.ink;
    msg.lineLimit = 2;
    msg.centerAlignText();
    widget.addSpacer(6);
    const sub = widget.addText("凭据只保存在本机 Keychain");
    sub.font = Font.regularSystemFont(10);
    sub.textColor = C.sub;
    sub.centerAlignText();
    widget.addSpacer();
}

function buildWidget(data, family) {
    const widget = new ListWidget();
    widget.backgroundColor = C.bg;
    widget.url = URLScheme.forRunningScript();
    widget.refreshAfterDate = new Date(Date.now() + AUTO_REFRESH_MINUTES * 60 * 1000);
    if (family === "small") buildSmall(widget, data);
    else buildWide(widget, data, family === "large" || family === "extraLarge");
    return widget;
}

/* ---------- 在 Scriptable 里运行的设置/预览流程 ---------- */

function summaryText(data) {
    const lines = [];
    if (data.balance) {
        lines.push("余额：" + moneyText(data.balance.total, data.balance.currency) +
            (data.balance.isAvailable ? "" : "（当前不可用）"));
        lines.push("充值 " + moneyText(data.balance.toppedUp, data.balance.currency) +
            " · 赠金 " + moneyText(data.balance.granted, data.balance.currency));
        if (data.balanceError) lines.push("余额更新失败：" + data.balanceError + "（显示缓存）");
    } else {
        lines.push("余额：" + (data.balanceError || "未获取"));
    }
    lines.push("");
    if (data.usage) {
        const t = data.usage.today, m = data.usage.month;
        lines.push("今日 Tokens：" + compactNumber(t.total) + "（输入 " + compactNumber(t.input) +
            " / 输出 " + compactNumber(t.output) + "）");
        lines.push("今日请求：" + countText(t.requests) + " 次 · 缓存命中 " + hitRateText(t));
        lines.push("本月 Tokens：" + compactNumber(m.total) + " · 请求 " + countText(m.requests) + " 次");
        if (data.usageError) lines.push("用量更新失败：" + data.usageError + "（显示缓存）");
    } else {
        lines.push("Token 用量：" + (data.usageError || "未获取"));
    }
    const at = Math.max(data.balanceAt || 0, data.usageAt || 0);
    if (at) lines.push("获取时间：" + dateTimeText(at));
    return lines.join("\n");
}

async function editCredentials(firstRun) {
    const alert = new Alert();
    alert.title = "DeepSeek 小组件凭据";
    alert.message = firstRun
        ? "只填平台 userToken 即可查询余额和 Token 用量。\nAPI Key（sk-...）可选：填了会优先用官方余额接口。\n平台 userToken 登录 platform.deepseek.com 后，在浏览器 Console 读取 localStorage.userToken 的 value。\n两项只保存在本机 Keychain。"
        : "留空的字段会保持当前值。\n只填平台 userToken 也能同时查看余额和 Token 用量。\n两项只保存在本机 Keychain。";
    alert.addSecureTextField("DeepSeek API Key（sk-...）", "");
    alert.addSecureTextField("平台 userToken", "");
    alert.addAction("保存");
    alert.addCancelAction("取消");
    const choice = await alert.presentAlert();
    if (choice < 0) return false;
    const apiKey = String(alert.textFieldValue(0)).trim();
    const token = String(alert.textFieldValue(1)).trim();
    let saved = false;
    if (apiKey) saved = setSecret(API_KEY_STORE, apiKey) || saved;
    if (token) saved = setSecret(PLATFORM_TOKEN_STORE, token) || saved;
    if (!saved && !getSecret(API_KEY_STORE) && !getSecret(PLATFORM_TOKEN_STORE)) {
        const a = new Alert();
        a.title = "还没有凭据";
        a.message = "请填写平台 userToken。\nAPI Key 是可选项，可以不填。";
        a.addAction("知道了");
        await a.presentAlert();
        return false;
    }
    return true;
}

async function appFlow() {
    const apiKey = getSecret(API_KEY_STORE), token = getSecret(PLATFORM_TOKEN_STORE);
    if (!apiKey && !token) {
        if (!(await editCredentials(true))) return;
        if (!getSecret(API_KEY_STORE) && !getSecret(PLATFORM_TOKEN_STORE)) return;
    }
    const data = await collectData();
    const menu = new Alert();
    menu.title = "DeepSeek 余额与 Token 用量";
    menu.message = summaryText(data);
    menu.addAction("预览中号小组件");
    menu.addAction("修改凭据");
    menu.addCancelAction("关闭");
    const choice = await menu.presentAlert();
    if (choice === 0) {
        const widget = buildWidget(data, "medium");
        await widget.presentMedium();
    } else if (choice === 1) {
        if (await editCredentials(false)) await appFlow();
    }
}

async function main() {
    if (config.runsInWidget) {
        const family = config.widgetFamily || "medium";
        if (!getSecret(API_KEY_STORE) && !getSecret(PLATFORM_TOKEN_STORE)) {
            const widget = new ListWidget();
            widget.url = URLScheme.forRunningScript();
            widget.refreshAfterDate = new Date(Date.now() + 60 * 60 * 1000);
            buildSetupWidget(widget);
            Script.setWidget(widget);
        } else {
            const data = await collectData();
            Script.setWidget(buildWidget(data, family));
        }
    } else {
        await appFlow();
    }
    Script.complete();
}

await main();
