// ==UserScript==
// @name         EH本地查询器
// @namespace    http://tampermonkey.net/
// @version      2.15
// @description  高亮显示EH网站的画廊是否在本地Lanraragi数据库内，并支持追溯清理旧版本
// @author       K4W1H0R53
// @match        https://exhentai.org/*
// @match        https://e-hentai.org/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      lrr-cn.ostdb.top
// @connect      lrr-jp.ostdb.top
// @connect      lrr-anth.ostdb.top
// @connect      exhentai.org
// @connect      e-hentai.org
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ================= 配置区 =================
    const lanraragiInstances = [
        "https://lrr-cn.ostdb.top",
        "https://lrr-jp.ostdb.top",
        "https://lrr-anth.ostdb.top"
    ];

    // API Key 不再硬编码在源码里：仓库是公开的，写死 Key 等于把库的
    // 查询乃至删除权限一起公开。首次运行会弹出配置面板要求填写，
    // 保存在 Tampermonkey 存储（GM_setValue('lrrApiKey', ...)）中，
    // 之后可通过左下角 ⚙ 按钮随时修改。
    //
    // 鉴权方式沿用 ?key= 查询参数：LANraragi 的 Basic 头在 openresty
    // 反代后会被丢弃，实测只有 ?key= 有效。
    const STORAGE_KEY_APIKEY = 'lrrApiKey';
    function readStoredApiKey() {
        try {
            return (typeof GM_getValue === 'function' && GM_getValue(STORAGE_KEY_APIKEY, '')) || '';
        } catch (e) {
            return '';
        }
    }
    let apiKey = readStoredApiKey();

    // 性能参数。
    //
    // 关键结论：本场景必须「接近无并发上限」。
    //
    // GM_xmlhttpRequest 每次请求都新建 TCP+TLS 连接，单请求约 400~850ms
    // 几乎全是握手开销，服务端真正处理只要约 13ms。这是纯粹的「延迟
    // 受限」场景，唯一有效的手段是全部同时发起。
    //
    // 实测（144 请求 = 24 画廊 x 3 实例 x 2 候选，Connection: close）：
    //   并发上限 24  => 29721ms
    //   并发上限 500 =>   880ms（全部同时发起，即最初版行为）
    //
    // 限流池在这里是纯粹的负优化：24 并发意味着要排队 6 轮，每轮都
    // 付一次完整握手延迟，直接慢 34 倍。因此日常场景不设限。
    //
    // 但完全不设上限在「每页 100+ 项」或跨页合并类脚本下会一次性打出
    // 上千个连接，可能撞上扩展/反代的连接数上限。故保留一个远高于
    // 正常页面的闸门作为兜底：普通列表页（<150 请求）行为与不限并发
    // 完全一致，只有极端大页才会排队。
    const REQUEST_TIMEOUT = 15000;   // 通用请求超时(ms)
    const SEARCH_TIMEOUT  = 15000;   // 查库请求超时(ms)
    const CACHE_TTL       = 5 * 60 * 1000; // 查询结果缓存(ms)
    const MAX_TRACE_DEPTH = 6;       // 旧版本最大追溯深度
    const MAX_CONCURRENCY = 150;     // 全局在途请求上限(兜底，非日常限流)
    // ==========================================

    // 查询结果三态：找到 / 确认没有 / 无法确定
    const STATE = { FOUND: 'found', ABSENT: 'absent', ERROR: 'error' };

    const galleryUrlPattern = /https:\/\/(exhentai|e-hentai)\.org\/g\/(\d+)\/([0-9a-zA-Z]+)/;
    let hideExistingGalleries = false;

    // ==============================================
    // 通用工具
    // ==============================================

    function onReady(fn) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', fn, { once: true });
        } else {
            fn();
        }
    }

    // 等待选择器出现，超时返回 null（避免在无结果页永久轮询）
    function waitForSelector(selector, timeoutMs = 15000) {
        return new Promise(resolve => {
            const existing = document.querySelectorAll(selector);
            if (existing.length > 0) {
                resolve(existing);
                return;
            }

            let timer = null;
            const check = setInterval(() => {
                const el = document.querySelectorAll(selector);
                if (el && el.length > 0) {
                    cleanup();
                    resolve(el);
                }
            }, 300);

            function cleanup() {
                clearInterval(check);
                if (timer) clearTimeout(timer);
            }

            timer = setTimeout(() => {
                cleanup();
                resolve(null);
            }, timeoutMs);
        });
    }

    // 构造带鉴权的 API 地址
    function buildApiUrl(baseUrl, path, params) {
        const url = new URL(path, baseUrl);
        url.searchParams.set('key', apiKey);
        if (params) {
            Object.keys(params).forEach(k => url.searchParams.set(k, params[k]));
        }
        return url.toString();
    }

    // ---------------------------------------------------------------
    // 统一请求层
    //
    // 为什么不用 fetch：
    // lrr-*.ostdb.top 解析到 100.100.100.200，属于 100.64.0.0/10
    // （运营商级 NAT / CGNAT 保留段）。Chromium 的 Private Network
    // Access 策略会把它判定为「本地网络」，fetch 因此每次都会触发
    // Windows 的「想要访问本地网络中的设备」权限弹窗，且反复弹。
    //
    // GM_xmlhttpRequest 由 Tampermonkey 扩展进程发起，不经过页面的
    // PNA 检查，不会弹窗。代价是它不复用 keep-alive 连接，每次请求
    // 约 400~850ms 的握手开销，属于「延迟受限」场景。
    //
    // 因此性能策略是：
    //   1) 日常不设并发限制，全部请求同时发出（实测限流反而慢 34 倍）；
    //      仅保留 MAX_CONCURRENCY 作为极端大页的兜底闸门
    //   2) 同一画廊的多个 source 候选并行发出，而非串行
    //   3) 结果缓存持久化到 GM 存储，翻页/回退零请求；刷新则强制重查
    // ---------------------------------------------------------------

    // 全局并发闸门：在途请求超过 MAX_CONCURRENCY 时排队。
    // 普通列表页远达不到上限，行为与「不限并发」一致。
    let inFlight = 0;
    const waitQueue = [];
    function acquireSlot() {
        if (inFlight < MAX_CONCURRENCY) {
            inFlight++;
            return Promise.resolve();
        }
        return new Promise(resolve => waitQueue.push(resolve));
    }
    function releaseSlot() {
        const next = waitQueue.shift();
        if (next) {
            // 让出槽位给队首，保持 inFlight 不变
            next();
        } else {
            inFlight--;
        }
    }

    // 唯一请求出口：GM_xmlhttpRequest + 超时保护 + 并发闸门
    function xhrRequest(options) {
        const method = options.method || 'GET';
        const timeout = options.timeout || REQUEST_TIMEOUT;

        return acquireSlot().then(() => new Promise(resolve => {
            let settled = false;
            const done = (value) => {
                if (settled) return;
                settled = true;
                releaseSlot();
                resolve(value);
            };

            GM_xmlhttpRequest({
                method: method,
                url: options.url,
                headers: options.headers || undefined,
                data: options.data,
                timeout: timeout,
                onload: res => done({ ok: true, status: res.status, text: res.responseText }),
                onerror: () => done({ ok: false, status: 0, reason: '网络错误' }),
                ontimeout: () => done({ ok: false, status: 0, timeout: true, reason: '请求超时' }),
                onabort: () => done({ ok: false, status: 0, reason: '请求被中止' })
            });
        }));
    }

    // 从任意 EH 画廊链接解析出 gid / token
    function parseGalleryUrl(url) {
        const m = String(url).match(/(?:exhentai|e-hentai)\.org\/g\/(\d+)\/([0-9a-zA-Z]+)/);
        if (!m) return null;
        return { gid: m[1], token: m[2] };
    }

    // 构造 urlfinder 插件参数：统一成 exhentai 域，插件内部按 source 精确匹配
    function buildUrlfinderArg(galleryUrl) {
        return String(galleryUrl).replace('e-hentai.org', 'exhentai.org');
    }

    // 查询结果缓存：持久化到 GM 存储，翻页/前进后退零请求。
    //
    // 之前的实现是纯内存 Map，但 EH 翻页是整页刷新，脚本重载后缓存
    // 即清空，注释里承诺的「翻页零请求」从未兑现。这里改为读写
    // GM_setValue/GM_getValue，并对旧条目做 TTL 淘汰。
    //
    // 重要：缓存只在「站内导航」时复用。用户主动刷新页面时必须重新
    // 查询，否则刷新后仍显示旧结果（新增了档案也看不到），这就是
    // 之前「刷新不重新触发检查」的原因。靠 isHardReload() 区分。
    const STORAGE_KEY_CACHE = 'lrrQueryCache';
    const queryCache = new Map();
    let cachePersistTimer = null;

    // 判断本次加载是否为「用户主动刷新」。刷新应当强制重查；站内翻页、
    // 前进后退属于正常导航，可以走缓存。
    function isHardReload() {
        try {
            const entries = performance.getEntriesByType && performance.getEntriesByType('navigation');
            if (entries && entries.length && entries[0].type) {
                return entries[0].type === 'reload';
            }
            if (performance.navigation) {
                return performance.navigation.type === 1; // 1 = TYPE_RELOAD
            }
        } catch (e) {
            // 环境不支持时按「非刷新」处理，行为与旧版一致
        }
        return false;
    }

    function clearPersistedCache() {
        queryCache.clear();
        try {
            if (typeof GM_setValue === 'function') GM_setValue(STORAGE_KEY_CACHE, '');
        } catch (e) {
            // 忽略
        }
    }

    function loadPersistedCache() {
        try {
            if (typeof GM_getValue !== 'function') return;
            const raw = GM_getValue(STORAGE_KEY_CACHE, null);
            if (!raw) return;
            const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
            const now = Date.now();
            for (const key in obj) {
                const entry = obj[key];
                if (entry && entry.at && (now - entry.at) <= CACHE_TTL) {
                    queryCache.set(key, entry);
                }
            }
        } catch (e) {
            // 缓存损坏不应影响主流程，直接忽略
        }
    }

    // 写回 GM 存储：合并短时间内的多次写入，避免频繁落盘
    function persistCacheSoon() {
        if (cachePersistTimer) return;
        cachePersistTimer = setTimeout(() => {
            cachePersistTimer = null;
            try {
                if (typeof GM_setValue !== 'function') return;
                const obj = {};
                for (const [k, v] of queryCache) obj[k] = v;
                GM_setValue(STORAGE_KEY_CACHE, JSON.stringify(obj));
            } catch (e) {
                // 存储失败不影响功能
            }
        }, 500);
    }

    function cacheGet(key) {
        const hit = queryCache.get(key);
        if (!hit) return null;
        if (Date.now() - hit.at > CACHE_TTL) {
            queryCache.delete(key);
            return null;
        }
        return hit.value;
    }
    function cacheSet(key, value) {
        queryCache.set(key, { at: Date.now(), value });
        if (queryCache.size > 2000) {
            // 简单淘汰最旧的一条
            queryCache.delete(queryCache.keys().next().value);
        }
        persistCacheSoon();
    }
    // 删除成功后让缓存失效，避免刷新后仍显示"已存在"
    function cacheInvalidate(galleryUrl) {
        const arg = buildUrlfinderArg(galleryUrl);
        for (const baseUrl of lanraragiInstances) {
            queryCache.delete(`${baseUrl}|${arg}`);
        }
        persistCacheSoon();
    }

    // ==============================================
    // 核心 API 交互区
    // ==============================================

    // 查询单个实例。
    //
    // 为什么用 POST /api/plugins/use?plugin=urlfinder 而不是 /api/search：
    //
    //   接口                 命中        未命中      响应体
    //   POST urlfinder       34ms        36ms        134B
    //   GET  search(source:) 1495ms      439ms       943B
    //
    // search 慢 40 倍，因为它要对 5.3 万条记录逐条匹配 source 字段；
    // urlfinder 直接查哈希表。且 urlfinder 对带/不带协议前缀的 source
    // 都兼容，一次请求即可，不必像 search 那样试多个候选。
    //
    // 注意：该接口必须用 POST。用 GET 会返回空数组 []，且不报错，
    // 极易被误判为「插件不存在」。
    async function queryInstance(baseUrl, galleryUrl) {
        if (!parseGalleryUrl(galleryUrl)) {
            return { state: STATE.ERROR, baseUrl, reason: '无法解析画廊链接' };
        }

        const arg = buildUrlfinderArg(galleryUrl);
        const cacheKey = `${baseUrl}|${arg}`;

        const cached = cacheGet(cacheKey);
        if (cached) return cached;

        const url = buildApiUrl(baseUrl, '/api/plugins/use', {
            plugin: 'urlfinder',
            arg: arg
        });
        const res = await xhrRequest({ method: 'POST', url, timeout: SEARCH_TIMEOUT });

        if (!res.ok) {
            return { state: STATE.ERROR, baseUrl, reason: res.reason };
        }
        if (res.status === 401 || res.status === 403) {
            return { state: STATE.ERROR, baseUrl, reason: 'API Key 无效或未授权 (401)' };
        }
        if (res.status !== 200) {
            return { state: STATE.ERROR, baseUrl, reason: `HTTP ${res.status}` };
        }

        let data;
        try {
            data = JSON.parse(res.text);
        } catch (e) {
            return { state: STATE.ERROR, baseUrl, reason: '响应解析失败' };
        }

        // 命中
        if (data && data.success === 1 && data.data && data.data.id) {
            const found = {
                state: STATE.FOUND,
                id: data.data.id,
                title: '',
                baseUrl
            };
            cacheSet(cacheKey, found);
            return found;
        }

        // 未命中。注意：urlfinder 在"库里没有"时也会返回 error 字段
        // （"URL not found in database."），所以必须先识别这个特例，
        // 否则会把正常的"未收藏"误判成"查询失败"。
        const errMsg = data && data.error ? String(data.error) : '';
        if (/URL not found/i.test(errMsg)) {
            const absent = { state: STATE.ABSENT, baseUrl };
            cacheSet(cacheKey, absent);
            return absent;
        }

        // 其余 error 才是真故障：插件缺失（"Plugin not found on system."）、
        // 插件执行异常等。此时无法断言是否收藏。
        if (errMsg) {
            return { state: STATE.ERROR, baseUrl, reason: errMsg };
        }

        // success === 0 且无 error，同样视为明确的"没有"
        const absent = { state: STATE.ABSENT, baseUrl };
        cacheSet(cacheKey, absent);
        return absent;
    }

    // 并发查询所有实例，返回全部命中与全部错误
    async function checkUrlInLanraragiAsync(url) {
        const results = await Promise.all(
            lanraragiInstances.map(baseUrl => queryInstance(baseUrl, url))
        );

        const hits = results.filter(r => r.state === STATE.FOUND);
        const errors = results.filter(r => r.state === STATE.ERROR);

        let state;
        if (hits.length > 0) {
            state = STATE.FOUND;
        } else if (errors.length === results.length) {
            state = STATE.ERROR;       // 全部实例都查不到结果 => 不能断言"未收藏"
        } else if (errors.length > 0) {
            state = STATE.ABSENT;      // 有实例明确回答"没有" => 可判定未收藏
        } else {
            state = STATE.ABSENT;
        }

        return {
            state,
            hits,
            errors,
            // 兼容旧调用方式
            found: hits.length > 0,
            id: hits.length > 0 ? hits[0].id : null,
            baseUrl: hits.length > 0 ? hits[0].baseUrl : null
        };
    }

    // 异步删除（同样使用 ?key= 鉴权）
    async function deleteGalleryAsync(galleryId, baseUrl) {
        const url = buildApiUrl(baseUrl, `/api/archives/${encodeURIComponent(galleryId)}`);
        const res = await xhrRequest({ method: 'DELETE', url });
        return res.ok && (res.status === 200 || res.status === 202 || res.status === 204);
    }

    // 异步获取网页 HTML（走统一请求层，享受并发池与超时保护）
    async function fetchHtmlAsync(url) {
        const res = await xhrRequest({ method: 'GET', url, timeout: REQUEST_TIMEOUT });
        if (!res.ok) {
            throw new Error(res.reason || '网络错误');
        }
        if (res.status < 200 || res.status >= 300) {
            throw new Error(`HTTP ${res.status}`);
        }
        return res.text;
    }

    // 带重试的 HTML 抓取：追溯链上一旦某次网络抖动就整条中断，代价偏高，
    // 因此对瞬时失败做一次退避重试。
    async function fetchHtmlWithRetry(url, attempts = 2, backoffMs = 400) {
        let lastErr;
        for (let i = 0; i < attempts; i++) {
            try {
                return await fetchHtmlAsync(url);
            } catch (e) {
                lastErr = e;
                if (i < attempts - 1) {
                    await new Promise(r => setTimeout(r, backoffMs));
                }
            }
        }
        throw lastErr;
    }

    // 判断抓回的是否真的是画廊页（防止登录墙 / sadpanda / CF 校验页）
    function isGalleryPage(doc) {
        return !!(doc.querySelector('.gdt1') || doc.querySelector('#gdd') || doc.querySelector('#gd2'));
    }

    // 脱敏显示 Key，便于排查
    function maskKey(key) {
        if (!key) return '(空)';
        if (key.length <= 3) return '***';
        return key.slice(0, 2) + '***' + key.slice(-1);
    }

    // ==============================================
    // 设置面板（API Key 配置）
    // ==============================================

    const SETTINGS_PANEL_ID = 'lrr-settings-panel';

    // 打开设置面板。opts.onSaved 在保存成功后回调；opts.firstRun 用于
    // 首次运行时的文案。
    function openSettingsPanel(opts = {}) {
        const existing = document.getElementById(SETTINGS_PANEL_ID);
        if (existing) existing.remove();

        const panel = document.createElement('div');
        panel.id = SETTINGS_PANEL_ID;
        Object.assign(panel.style, {
            position: 'fixed', top: '10px', left: '10px', zIndex: 20001,
            backgroundColor: 'rgba(0,0,0,0.9)', color: 'white',
            padding: '14px', borderRadius: '8px', width: '320px',
            fontFamily: 'sans-serif', fontSize: '13px',
            boxShadow: '0 0 12px rgba(0,0,0,0.6)'
        });

        const title = document.createElement('div');
        title.style.cssText = 'font-weight:bold; margin-bottom:8px; border-bottom:1px solid #555; padding-bottom:4px;';
        title.textContent = '⚙ LANraragi 查询器设置';
        panel.appendChild(title);

        if (opts.firstRun) {
            const hint = document.createElement('div');
            hint.style.cssText = 'font-size:12px; color:#f1c40f; margin-bottom:8px;';
            hint.textContent = '首次使用：请填写 LANraragi 的 API Key。';
            panel.appendChild(hint);
        }

        const label = document.createElement('div');
        label.style.cssText = 'font-size:12px; color:#bbb; margin-bottom:4px;';
        label.textContent = 'API Key（保存于 Tampermonkey 存储，不写入源码）';
        panel.appendChild(label);

        const input = document.createElement('input');
        input.type = 'text';
        input.value = apiKey || '';
        input.placeholder = '例如 0123456789abcdef';
        Object.assign(input.style, {
            width: '100%', boxSizing: 'border-box', padding: '6px 8px',
            borderRadius: '4px', border: '1px solid #555',
            backgroundColor: '#1a1a1a', color: 'white', fontSize: '13px'
        });
        panel.appendChild(input);

        const row = document.createElement('div');
        row.style.cssText = 'display:flex; gap:8px; margin-top:10px;';

        const saveBtn = document.createElement('button');
        saveBtn.textContent = '保存';
        Object.assign(saveBtn.style, {
            flex: '1', padding: '7px', border: 'none', borderRadius: '4px',
            backgroundColor: '#2ecc71', color: 'white', cursor: 'pointer', fontWeight: 'bold'
        });

        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = '取消';
        Object.assign(cancelBtn.style, {
            flex: '1', padding: '7px', border: 'none', borderRadius: '4px',
            backgroundColor: '#555', color: 'white', cursor: 'pointer'
        });

        row.appendChild(saveBtn);
        row.appendChild(cancelBtn);
        panel.appendChild(row);

        const status = document.createElement('div');
        status.style.cssText = 'font-size:12px; margin-top:8px; min-height:14px;';
        panel.appendChild(status);

        function close() { panel.remove(); }

        cancelBtn.onclick = close;
        saveBtn.onclick = () => {
            const value = input.value.trim();
            if (!value) {
                status.style.color = '#e67e22';
                status.textContent = 'Key 不能为空。';
                return;
            }
            try {
                if (typeof GM_setValue === 'function') GM_setValue(STORAGE_KEY_APIKEY, value);
            } catch (e) {
                status.style.color = '#e74c3c';
                status.textContent = '保存失败：' + e.message;
                return;
            }
            apiKey = value;
            status.style.color = '#2ecc71';
            status.textContent = '已保存。';
            setTimeout(close, 600);
            if (typeof opts.onSaved === 'function') opts.onSaved(value);
        };

        document.body.appendChild(panel);
        input.focus();
        input.select();
    }

    // 左下角常驻的齿轮按钮，随时可改 Key
    function createSettingsButton() {
        const btn = document.createElement('button');
        btn.textContent = '⚙';
        btn.title = 'LANraragi 查询器设置';
        Object.assign(btn.style, {
            position: 'fixed', bottom: '10px', left: '10px', zIndex: 20000,
            width: '34px', height: '34px', borderRadius: '50%', border: 'none',
            cursor: 'pointer', fontSize: '18px', lineHeight: '1',
            backgroundColor: 'rgba(0,0,0,0.6)', color: 'white',
            boxShadow: '0 0 6px rgba(0,0,0,0.4)'
        });
        btn.onclick = () => openSettingsPanel({});
        document.body.appendChild(btn);
    }

    // ==============================================
    // 旧版本追溯与清理（内联）
    //
    // 往 EH 信息表里加一行 "Old versions:"，排在 "Local:" 下面。
    // 默认只显示一个可点击的折叠符号（▸ N），点击才在浮层里展开逐层结果：
    //     ID: 12345 — lrr-cn ×  lrr-jp ×
    // 浮层固定宽度 + 滚动，不撑破信息表；删除按钮复用 buildLibraryHits。
    // ==============================================

    const OLD_VERSION_ROW_ID = 'lrr-old-row';

    // 从 DOM 中提取 Parent URL
    function getParentUrlFromDoc(doc) {
        const gdt1s = doc.querySelectorAll('.gdt1');
        for (const td of gdt1s) {
            if (td.textContent.includes('Parent:')) {
                const nextTd = td.nextElementSibling;
                if (nextTd && nextTd.classList.contains('gdt2')) {
                    const a = nextTd.querySelector('a');
                    if (a) return a.href;
                }
            }
        }
        return null; // 没有找到或者是 None
    }

    // 找到（或创建）承载旧版本追溯结果的内联容器。
    // 优先放进 EH 信息表里 "Local:" 行的正下方；找不到表则退到标题徽章 / 轻量盒子。
    function ensureOldVersionContainer() {
        const table = findInfoTable();
        if (table) {
            ensureGalleryBoxGrows();
            const row = document.createElement('tr');
            row.id = OLD_VERSION_ROW_ID;
            const label = document.createElement('td');
            label.className = 'gdt1';
            label.textContent = 'Old versions:';
            // 值单元格可能很高（多层旧版本），强制顶对齐，否则标签会被垂直居中
            label.style.verticalAlign = 'top';
            const cell = document.createElement('td');
            cell.className = 'gdt2';
            cell.style.verticalAlign = 'top';
            // EH 的值单元格很窄且可能禁止换行，长条目会溢出到右侧标签区。
            // 显式允许在单元格内换行，避免撑宽表格 / 越界。
            cell.style.whiteSpace = 'normal';
            cell.style.overflowWrap = 'anywhere';
            row.appendChild(label);
            row.appendChild(cell);

            const body = table.tBodies && table.tBodies[0];
            const localRow = document.getElementById('lrr-local-row');
            if (body && localRow && localRow.parentNode === body) {
                body.insertBefore(row, localRow.nextSibling);
            } else {
                (body || table).appendChild(row);
            }
            return cell;
        }

        // 退一步：贴在画廊标题后面
        const gn = document.querySelector('#gn');
        if (gn) {
            const badge = document.createElement('span');
            badge.id = 'lrr-old-badge';
            badge.style.cssText = 'margin-left:10px; font-size:13px; font-weight:normal; display:inline-block;';
            gn.appendChild(badge);
            return badge;
        }

        // 兜底：右上角轻量面板
        const box = document.createElement('div');
        box.id = 'lrr-old-box';
        Object.assign(box.style, {
            position: 'fixed', top: '10px', right: '10px', zIndex: 10000,
            backgroundColor: '#fff', color: '#333', border: '1px solid #d5d5d5',
            borderRadius: '4px', padding: '6px 10px', fontSize: '12px',
            boxShadow: '0 1px 4px rgba(0,0,0,0.15)'
        });
        document.body.appendChild(box);
        return box;
    }

    // 追溯列表里的一条记录（内联行）：ID 链接 + 命中实例 / 状态
    function buildOldVersionEntry(urlToCheck, result) {
        const parsed = parseGalleryUrl(urlToCheck);
        const gid = parsed ? parsed.gid : '未知';

        const row = document.createElement('div');
        row.style.cssText = 'margin:2px 0; white-space:normal; line-height:1.5;';

        const link = document.createElement('a');
        link.href = urlToCheck;
        link.target = '_blank';
        link.textContent = `ID: ${gid}`;
        link.title = urlToCheck;
        link.style.cssText = 'color:#3b6ea5; text-decoration:none; white-space:nowrap;';
        row.appendChild(link);

        const gap = document.createElement('span');
        gap.textContent = '  ';
        row.appendChild(gap);

        if (result.state === STATE.FOUND) {
            const dot = document.createElement('span');
            dot.textContent = '●';
            dot.style.cssText = 'color:#2ecc71; margin-right:6px;';
            row.appendChild(dot);
            // 删除按钮复用 buildLibraryHits，与 "Local:" 行保持一致的降噪样式；
            // 删除后失效的是该旧版本 URL 的缓存，而非当前页面。
            row.appendChild(buildLibraryHits(result.hits, () => { row.style.opacity = '0.5'; }, urlToCheck));
        } else if (result.state === STATE.ERROR) {
            const label = document.createElement('span');
            const detail = result.errors.map(e => `${new URL(e.baseUrl).hostname}: ${e.reason}`).join('; ');
            label.textContent = '⚠️ 查询失败';
            label.title = detail;
            label.style.cssText = 'color:#e67e22; font-size:12px;';
            row.appendChild(label);
        } else {
            const label = document.createElement('span');
            label.textContent = '❌ 未在本地';
            label.style.cssText = 'color:#999; font-size:12px;';
            row.appendChild(label);
        }

        return row;
    }

    // 核心追溯逻辑：结果默认折叠成一个符号，点击才展开。
    // 展开内容放在浮层里，固定宽度 + 滚动，绝不撑破信息表 / 越界。
    async function traceAndCheckOldVersions(currentDocument, currentUrl) {
        let parentUrl = getParentUrlFromDoc(currentDocument);
        if (!parentUrl) return; // 如果当前画廊没有旧版本，直接不打扰用户

        // 避免重复注入（例如前进后退恢复页面时脚本再次运行）
        document.querySelectorAll('#lrr-old-row, #lrr-old-badge, #lrr-old-box, #lrr-old-pop')
            .forEach(el => el.remove());

        const cell = ensureOldVersionContainer();

        // 常驻元素只有这个折叠符号
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.title = '展开旧版本追溯结果';
        toggle.style.cssText =
            'border:1px solid #d5d5d5; background:#f7f7f7; border-radius:3px; cursor:pointer;' +
            'font-size:12px; line-height:1; padding:2px 6px; color:#3b6ea5; vertical-align:middle;';
        toggle.textContent = '▸';
        cell.appendChild(toggle);

        // 追溯进度（临时行，正常结束后移除）
        const statusEl = document.createElement('span');
        statusEl.style.cssText = 'font-size:12px; color:#999; margin-left:6px;';
        statusEl.textContent = '正在追溯旧版本...';
        cell.appendChild(statusEl);

        // 展开浮层：默认隐藏，点符号才出现
        const pop = document.createElement('div');
        pop.id = 'lrr-old-pop';
        pop.style.cssText =
            'position:absolute; display:none; z-index:10000; background:#fff; color:#333;' +
            'border:1px solid #d5d5d5; border-radius:4px; box-shadow:0 2px 8px rgba(0,0,0,0.2);' +
            'padding:8px 10px; font-size:12px; width:280px; max-height:260px; overflow-y:auto;';
        const listEl = document.createElement('div');
        pop.appendChild(listEl);
        document.body.appendChild(pop);

        let open = false;
        let count = 0;

        function label() {
            return `${open ? '▾' : '▸'}${count ? ' ' + count : ''}`;
        }
        function positionPop() {
            const r = toggle.getBoundingClientRect();
            const pw = pop.offsetWidth || 280;
            const margin = 8;

            // 水平：贴左，超出视口则钳制到视口内
            let left = r.left;
            if (r.left + pw > window.innerWidth - margin) left = window.innerWidth - margin - pw;
            if (left < margin) left = margin;
            pop.style.left = (left + window.scrollX) + 'px';

            // 垂直：EH 的信息框高度固定，浮层超出框底会盖住下方内容。
            // 以整个 #gmid 信息框的上下边作为"范围"（该框已放开高度、会随内容增高），
            // 优先向下，放不下就向上，并限高滚动，始终留在框内、不盖住下方工具栏。
            const box = document.getElementById('gmid');
            const br = box ? box.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
            const spaceBelow = Math.min(br.bottom, window.innerHeight) - r.bottom - margin;
            const spaceAbove = r.top - Math.max(br.top, 0) - margin;

            pop.style.maxHeight = 'none';
            const naturalH = pop.offsetHeight;

            if (naturalH <= spaceBelow || spaceBelow >= spaceAbove) {
                pop.style.maxHeight = Math.max(100, spaceBelow) + 'px';
                pop.style.top = (r.bottom + window.scrollY + 4) + 'px';
            } else {
                pop.style.maxHeight = Math.max(100, spaceAbove) + 'px';
                pop.style.top = (r.top + window.scrollY - pop.offsetHeight - 4) + 'px';
            }
        }
        function setOpen(v) {
            open = v;
            pop.style.display = v ? 'block' : 'none';
            toggle.textContent = label();
            toggle.title = v ? '收起旧版本追溯结果' : '展开旧版本追溯结果';
            if (v) positionPop();
        }
        toggle.onclick = (e) => { e.stopPropagation(); setOpen(!open); };
        // 点浮层以外的地方自动收起
        document.addEventListener('click', (e) => {
            if (open && !pop.contains(e.target) && e.target !== toggle) setOpen(false);
        });
        window.addEventListener('resize', () => { if (open) positionPop(); });

        let urlToCheck = parentUrl;
        let depth = 1;
        let stoppedByError = null;

        // 限制最大追溯深度，防止死循环
        while (urlToCheck && depth <= MAX_TRACE_DEPTH) {
            statusEl.textContent = `正在追溯旧版本... (深度 ${depth})`;

            const result = await checkUrlInLanraragiAsync(urlToCheck);
            listEl.appendChild(buildOldVersionEntry(urlToCheck, result));
            count++;
            toggle.textContent = label();

            // 获取旧版本的 HTML 以继续追溯
            try {
                const html = await fetchHtmlWithRetry(urlToCheck);
                const nextDoc = new DOMParser().parseFromString(html, 'text/html');

                if (!isGalleryPage(nextDoc)) {
                    stoppedByError = '无法读取旧版本页面（可能未登录 ExHentai 或被 Cloudflare 拦截）';
                    break;
                }
                urlToCheck = getParentUrlFromDoc(nextDoc);
            } catch (e) {
                console.error('无法获取更早的版本 HTML:', e);
                stoppedByError = `抓取旧版本页面失败：${e.message}`;
                break;
            }
            depth++;
        }

        if (stoppedByError) {
            statusEl.textContent = `⚠️ ${stoppedByError}`;
            statusEl.style.color = '#e67e22';
        } else {
            // 追溯正常结束：移除进度提示，只留折叠符号
            statusEl.remove();
        }
    }

    // ==============================================
    // 详情页状态提示
    //
    // 不再浮一个黑色弹窗在页面上，改用内联方式呈现"已在库"：
    //   1) 首选：往 EH 自己的信息表里加一行 "Local:"，与 Category /
    //      Uploader 等字段并列，视觉上就像站点自带的内容；
    //   2) 退一步：贴在画廊标题 #gn 后面；
    //   3) 兜底：右上角一个轻量浅色小面板。
    // 每个命中实例是一个可点开的链接，后面跟一个低调的 × 删除按钮
    // （悬停才变红），避免原来那种满屏红色按钮的拥挤感。
    // ==============================================

    const LOCAL_STATUS_IDS = '#lrr-local-row, #lrr-local-badge, #lrr-local-box';

    // 找到 EH 的画廊信息表（含 Category/Uploader 等字段的那张）
    function findInfoTable() {
        const cells = document.querySelectorAll('.gdt1');
        for (const cell of cells) {
            if (/^(category|uploader|posted|language|file size|length|favorites|parent)/i.test(cell.textContent.trim())) {
                return cell.closest('table');
            }
        }
        return cells.length ? cells[0].closest('table') : null;
    }

    // EH 的 #gmid 是写死的固定高度（height:330px），而左列 #gd3 是浮动的。
    // 我们往信息表里注入的 "Local:" / "Old versions:" 行会把左列撑高，
    // 超出的部分会顶破 #gmid 的固定边界，盖住下方 E-Hentai Downloader 工具栏
    // （实测 1280px 宽度下会溢出约 23px）。
    // #gmid 本身是浮动元素（会建立 BFC），只要放开高度就能自动包住浮动子列：
    // min-height 保留原始 330px 外观，内容更多时自然增高，绝不溢出。
    function ensureGalleryBoxGrows() {
        if (document.getElementById('lrr-layout-fix')) return;
        const style = document.createElement('style');
        style.id = 'lrr-layout-fix';
        style.textContent = '#gmid{height:auto !important; min-height:330px;}';
        (document.head || document.documentElement).appendChild(style);
    }

    // 构建实例列表内容：链接 + 低调删除按钮
    // invalidateUrl 用于删除成功后失效对应 URL 的缓存，默认是当前页面。
    function buildLibraryHits(hits, onAllDeleted, invalidateUrl) {
        const frag = document.createDocumentFragment();
        let alive = hits.length;

        hits.forEach(hit => {
            const host = new URL(hit.baseUrl).hostname;

            const wrap = document.createElement('span');
            wrap.style.cssText = 'white-space:nowrap; margin-right:8px;';

            const link = document.createElement('a');
            link.href = `${hit.baseUrl}/reader?id=${encodeURIComponent(hit.id)}`;
            link.target = '_blank';
            link.textContent = host;
            link.title = `在 ${host} 中打开`;
            link.style.color = '#3b6ea5';
            wrap.appendChild(link);

            const del = document.createElement('button');
            del.type = 'button';
            del.textContent = '×';
            del.title = `从 ${host} 删除此画廊`;
            del.style.cssText =
                'border:none;background:none;cursor:pointer;color:#bbb;' +
                'font-size:12px;line-height:1;padding:0 2px;vertical-align:1px;';
            del.onmouseenter = () => { if (!del.disabled) del.style.color = '#c0392b'; };
            del.onmouseleave = () => { del.style.color = '#bbb'; };

            del.onclick = async () => {
                const detail = hit.title ? `\n${hit.title}` : '';
                if (!confirm(`确定要从 ${host} 删除该画廊吗？\nID: ${hit.id}${detail}`)) return;

                del.disabled = true;
                del.style.cursor = 'default';
                const success = await deleteGalleryAsync(hit.id, hit.baseUrl);
                if (success) {
                    cacheInvalidate(invalidateUrl || window.location.href);
                    wrap.remove();
                    alive--;
                    if (alive === 0 && typeof onAllDeleted === 'function') onAllDeleted();
                } else {
                    alert('删除失败，请检查网络或后端状态');
                    del.disabled = false;
                    del.style.cursor = 'pointer';
                    del.style.color = '#bbb';
                }
            };

            wrap.appendChild(del);
            frag.appendChild(wrap);
        });

        return frag;
    }

    // 状态值：绿点 + 实例列表
    function buildLibraryStatusValue(result) {
        const value = document.createElement('span');

        const dot = document.createElement('span');
        dot.textContent = '●';
        dot.style.cssText = 'color:#2ecc71; margin-right:6px;';
        value.appendChild(dot);

        value.appendChild(buildLibraryHits(result.hits, () => {
            dot.style.color = '#ccc';
            const note = document.createElement('span');
            note.textContent = '已全部清理';
            note.style.color = '#999';
            value.appendChild(note);
        }));

        return value;
    }

    function showGalleryStatus(result) {
        // 避免重复注入（例如前进后退恢复页面时脚本再次运行）
        document.querySelectorAll(LOCAL_STATUS_IDS).forEach(el => el.remove());

        const value = buildLibraryStatusValue(result);

        // 1) 插进 EH 信息表
        const table = findInfoTable();
        if (table) {
            ensureGalleryBoxGrows();
            const row = document.createElement('tr');
            row.id = 'lrr-local-row';
            const label = document.createElement('td');
            label.className = 'gdt1';
            label.textContent = 'Local:';
            label.style.verticalAlign = 'top';
            const cell = document.createElement('td');
            cell.className = 'gdt2';
            cell.style.verticalAlign = 'top';
            cell.style.whiteSpace = 'normal';
            cell.style.overflowWrap = 'anywhere';
            cell.appendChild(value);
            row.appendChild(label);
            row.appendChild(cell);
            const body = table.tBodies && table.tBodies[0];
            (body || table).appendChild(row);
            return;
        }

        // 2) 贴在画廊标题后面
        const gn = document.querySelector('#gn');
        if (gn) {
            const badge = document.createElement('span');
            badge.id = 'lrr-local-badge';
            badge.style.cssText = 'margin-left:10px; font-size:13px; font-weight:normal;';
            badge.appendChild(value);
            gn.appendChild(badge);
            return;
        }

        // 3) 兜底：右上角轻量面板
        const box = document.createElement('div');
        box.id = 'lrr-local-box';
        Object.assign(box.style, {
            position: 'fixed', top: '10px', right: '10px', zIndex: 10000,
            backgroundColor: '#fff', color: '#333', border: '1px solid #d5d5d5',
            borderRadius: '4px', padding: '6px 10px', fontSize: '12px',
            boxShadow: '0 1px 4px rgba(0,0,0,0.15)'
        });
        box.appendChild(value);
        document.body.appendChild(box);
    }

    // 查询失败时用轻量浅色面板提示（这类信息需要显眼，保留浮动面板）
    function showQueryError(result) {
        const panel = document.createElement('div');
        Object.assign(panel.style, {
            position: 'fixed', top: '10px', left: '10px', zIndex: 10000,
            backgroundColor: '#fff', color: '#333', border: '1px solid #e0e0e0',
            borderLeft: '3px solid #e67e22',
            padding: '10px 12px', borderRadius: '4px', maxWidth: '280px',
            boxShadow: '0 1px 6px rgba(0,0,0,0.15)',
            fontFamily: 'sans-serif', fontSize: '12px', lineHeight: '1.5'
        });

        const header = document.createElement('div');
        header.style.cssText = 'font-weight:bold; margin-bottom:6px; color:#e67e22;';
        header.textContent = '⚠️ 本地查询失败';
        panel.appendChild(header);

        result.errors.forEach(err => {
            const line = document.createElement('div');
            line.style.cssText = 'color:#555; margin-bottom:2px;';
            line.textContent = `${new URL(err.baseUrl).hostname}: ${err.reason}`;
            panel.appendChild(line);
        });

        const hint = document.createElement('div');
        hint.style.cssText = 'font-size:11px; color:#999; margin-top:8px;';
        hint.textContent = `当前 API Key: ${maskKey(apiKey)}`;
        panel.appendChild(hint);

        document.body.appendChild(panel);
    }

    // ==============================================
    // 列表页批量查询
    // ==============================================

    const LIST_STATUS_ID = 'lrr-list-status';

    // 列表页顶部的状态栏：不再用角落里的深色悬浮框，而是插在结果网格正上方、
    // 与 EH 自身米色面板（#F2F0E4 / 边框 #D9D7CC / 暗红点缀）融为一体的内联条。
    // 进度、命中数、失败数、进度条、隐藏开关都收进这一条里；每个实例的明细放进
    // title 悬浮提示，保持界面干净。
    function createListStatusBar(total) {
        const bar = document.createElement('div');
        bar.id = LIST_STATUS_ID;
        bar.style.cssText = [
            'display:flex', 'align-items:center', 'flex-wrap:wrap', 'gap:10px',
            'width:99%', 'max-width:1180px', 'margin:8px auto', 'padding:6px 10px',
            'background:#F2F0E4', 'border:1px solid #D9D7CC', 'border-left:3px solid #5C0D12',
            'border-radius:4px', 'box-sizing:border-box',
            'font-size:12px', 'color:#333', 'font-family:Verdana,Arial,sans-serif'
        ].join(';');

        const text = document.createElement('span');
        text.textContent = `本地库检查中… 0/${total}`;

        const found = document.createElement('span');
        found.style.cssText = 'color:#8F4701;';
        found.textContent = '已入库 0';

        const error = document.createElement('span');
        error.style.cssText = 'color:#b5651d; display:none;';

        const track = document.createElement('span');
        track.style.cssText = 'flex:0 0 120px; height:6px; background:#D9D7CC; border-radius:3px; overflow:hidden;';
        const fill = document.createElement('span');
        fill.style.cssText = 'display:block; height:100%; width:0; background:#8F4701; transition:width .25s;';
        track.appendChild(fill);

        const toggle = document.createElement('a');
        toggle.href = '#';
        toggle.style.cssText = 'margin-left:auto; color:#5C0D12; text-decoration:none; cursor:pointer; display:none;';
        toggle.textContent = '隐藏已入库';

        bar.append(text, found, error, track, toggle);
        return { bar, text, found, error, fill, toggle };
    }

    async function startGalleryCheck(gl1tDivs) {
        const hrefs = [];
        const divMap = new Map();
        const hiddenDivs = new Set();

        gl1tDivs.forEach(div => {
            const aTag = div.querySelector('a');
            if (aTag) {
                hrefs.push(aTag.href);
                divMap.set(aTag.href, div);
            }
        });
        if (hrefs.length === 0) return;

        // 避免重复注入（例如站内翻页后脚本再次运行）
        const stale = document.getElementById(LIST_STATUS_ID);
        if (stale) stale.remove();

        const ui = createListStatusBar(hrefs.length);

        // 插到结果网格的正上方，让它成为页面流的一部分。
        const grid = gl1tDivs[0].parentElement;
        if (grid && grid.parentNode) {
            grid.parentNode.insertBefore(ui.bar, grid);
        } else {
            const nav = document.querySelector('.searchnav');
            if (nav && nav.parentNode) nav.parentNode.insertBefore(ui.bar, nav.nextSibling);
            else document.body.insertBefore(ui.bar, document.body.firstChild);
        }

        ui.toggle.onclick = (e) => {
            e.preventDefault();
            hideExistingGalleries = !hideExistingGalleries;
            ui.toggle.textContent = hideExistingGalleries ? '显示全部' : '隐藏已入库';
            hiddenDivs.forEach(div => {
                div.style.display = hideExistingGalleries ? 'none' : (div.dataset.originalDisplay || '');
            });
        };

        const instanceStats = {};
        lanraragiInstances.forEach(baseUrl => {
            instanceStats[baseUrl] = { found: 0, query: 0, error: 0 };
        });

        let existsCount = 0;
        let errorCount = 0;
        let checkedCount = 0;
        const startedAt = Date.now();

        function renderStatus(final) {
            if (final) {
                const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
                ui.text.textContent = `本地库检查完成（${totalSec}s）`;
                ui.fill.style.width = '100%';
                ui.fill.style.background = '#6b8f47';
            } else {
                const elapsed = Math.max(1, Date.now() - startedAt);
                const rate = (checkedCount / (elapsed / 1000)).toFixed(1);
                ui.text.textContent = `本地库检查中… ${checkedCount}/${hrefs.length}（${rate}/s）`;
                ui.fill.style.width = `${((checkedCount / hrefs.length) * 100).toFixed(1)}%`;
            }
            ui.found.textContent = `已入库 ${existsCount}/${hrefs.length}`;
            if (errorCount > 0) {
                ui.error.style.display = '';
                ui.error.textContent = `失败 ${errorCount}`;
            }
            // 每个实例的明细放进悬浮提示，状态栏保持精简
            ui.bar.title = Object.keys(instanceStats).map(baseUrl => {
                const s = instanceStats[baseUrl];
                return `${new URL(baseUrl).hostname}: 命中 ${s.found}/${s.query}${s.error ? `，失败 ${s.error}` : ''}`;
            }).join('\n');
            if (existsCount > 0) ui.toggle.style.display = '';
        }

        // 不做分片、不限并发：所有画廊一次性投递，全部请求同时发出。
        // UI 更新用 rAF 节流，避免上百次同步重排。
        let rafPending = false;
        let finished = false;
        function scheduleRender() {
            if (rafPending || finished) return;
            rafPending = true;
            requestAnimationFrame(() => {
                rafPending = false;
                // 结束时可能还挂着一帧待渲染，别让它把"完成"状态覆盖回"检查中"
                if (finished) return;
                renderStatus(false);
            });
        }

        await Promise.all(hrefs.map(async href => {
            const div = divMap.get(href);
            if (!div) return;
            if (!div.dataset.originalDisplay) {
                div.dataset.originalDisplay = div.style.display || '';
            }

            const results = await Promise.all(
                lanraragiInstances.map(baseUrl => queryInstance(baseUrl, href))
            );

            results.forEach(r => {
                const stat = instanceStats[r.baseUrl];
                stat.query++;
                if (r.state === STATE.FOUND) {
                    stat.found++;
                } else if (r.state === STATE.ERROR) {
                    stat.error++;
                }
            });

            const anyFound = results.some(r => r.state === STATE.FOUND);

            if (anyFound) {
                existsCount++;
                // 柔和暖色底 + 左侧金色强调条，取代原来刺眼的亮黄背景与描边，
                // 既贴合 EH 的米色系，又能一眼扫出已在库的画廊。
                div.style.backgroundColor = '#F6E7B8';
                div.style.boxShadow = 'inset 3px 0 0 #C8A24B';
                hiddenDivs.add(div);
                if (hideExistingGalleries) div.style.display = 'none';
            } else if (results.every(r => r.state === STATE.ERROR)) {
                errorCount++;
                div.style.boxShadow = 'inset 3px 0 0 #b5651d';
            }

            checkedCount++;
            scheduleRender();
        }));

        finished = true;
        renderStatus(true);
    }

    // ==============================================
    // 主入口
    // ==============================================

    async function runMain() {
        const currentUrl = window.location.href;

        // 场景 1：在画廊详情页
        if (galleryUrlPattern.test(currentUrl)) {
            const result = await checkUrlInLanraragiAsync(currentUrl);

            if (result.state === STATE.FOUND) {
                showGalleryStatus(result);
            } else if (result.state === STATE.ERROR) {
                showQueryError(result);
            }

            // 启动"旧版本追溯与清理"功能
            await traceAndCheckOldVersions(document, currentUrl);
            return;
        }

        // 场景 2：在画廊列表页
        const gl1tDivs = await waitForSelector('div.gl1t');
        if (!gl1tDivs) return; // 非列表页 / 无结果页，静默退出

        startGalleryCheck(gl1tDivs);
    }

    let mainStarted = false;
    function startMain() {
        if (mainStarted) return;
        mainStarted = true;
        runMain();
    }

    onReady(() => {
        // 刷新时清空缓存，强制重新查询；站内导航则复用缓存。
        if (isHardReload()) {
            clearPersistedCache();
        } else {
            loadPersistedCache();
        }
        createSettingsButton();

        // 没有配置 Key：先弹配置面板，保存后再启动查询
        if (!apiKey) {
            openSettingsPanel({ firstRun: true, onSaved: startMain });
            return;
        }
        startMain();
    });

})();
