// ==UserScript==
// @name         EH本地查询器
// @namespace    http://tampermonkey.net/
// @version      2.0
// @description  高亮显示EH网站的画廊是否在本地Lanraragi数据库内，并支持追溯清理旧版本
// @author       K4W1H0R53
// @match        https://exhentai.org/*
// @match        https://e-hentai.org/*
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @connect      lrr-cn.ostdb.top
// @connect      lrr-jp.ostdb.top
// @connect      lrr-anth.ostdb.top
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    // ================= 配置区 =================
    const lanraragiInstances = [
        "https://lrr-cn.ostdb.top",
        "https://lrr-jp.ostdb.top",
        "https://lrr-anth.ostdb.top"
    ];
    const apiKey = "870818";
    // ==========================================

    const galleryUrlPattern = /https:\/\/(exhentai|e-hentai)\.org\/g\/\d+\/\w+\//;
    let hideExistingGalleries = false;

    // 工具类：等待DOM加载
    async function waitForSelector(selector) {
        return new Promise(resolve => {
            const check = setInterval(() => {
                const el = document.querySelectorAll(selector);
                if (el && el.length > 0) {
                    clearInterval(check);
                    resolve(el);
                }
            }, 300);
        });
    }

    // 主入口
    window.addEventListener('DOMContentLoaded', async () => {
        const currentUrl = window.location.href;

        // 场景 1：在画廊详情页
        if (galleryUrlPattern.test(currentUrl)) {
            // 1. 检查当前画廊状态
            const result = await checkUrlInLanraragiAsync(currentUrl);
            if (result.found) {
                const link = `${result.baseUrl}/reader?id=${result.id}`;
                showGalleryStatus(`本画廊已经在数据库中`, link, result.id, result.baseUrl);
            }
            // 2. 启动“旧版本追溯与清理”功能
            await traceAndCheckOldVersions(document, currentUrl);
            return;
        }

        // 场景 2：在画廊列表页
        const gl1tDivs = await waitForSelector('div.gl1t');
        startGalleryCheck(gl1tDivs);
    });

    // ==============================================
    // 核心 API 交互区
    // ==============================================

    // 并发查询单画廊所有实例
    function checkUrlInLanraragiAsync(url) {
        const modifiedUrl = url.replace('e-hentai.org', 'exhentai.org');
        const authHeader = 'Basic ' + btoa(apiKey + ':');

        return Promise.all(lanraragiInstances.map(baseUrl => {
            return new Promise(resolve => {
                const endpoint = `${baseUrl}/api/plugins/use?plugin=urlfinder&arg=${encodeURIComponent(modifiedUrl)}`;
                GM_xmlhttpRequest({
                    method: 'POST',
                    url: endpoint,
                    headers: { 'Authorization': authHeader },
                    onload: function(response) {
                        try {
                            const data = JSON.parse(response.responseText);
                            if (data.success === 1) {
                                resolve({ found: true, id: data.data.id, baseUrl });
                                return;
                            }
                        } catch(e) {}
                        resolve({ found: false, baseUrl });
                    },
                    onerror: () => resolve({ found: false, baseUrl, error: true })
                });
            });
        })).then(results => {
            const foundItem = results.find(r => r.found);
            return foundItem ? foundItem : { found: false };
        });
    }

    // 异步删除 API
    function deleteGalleryAsync(galleryId, baseUrl) {
        return new Promise(resolve => {
            const endpoint = `${baseUrl}/api/archives/${galleryId}`;
            const authHeader = 'Basic ' + btoa(apiKey + ':');

            GM_xmlhttpRequest({
                method: 'DELETE',
                url: endpoint,
                headers: { 'Authorization': authHeader },
                onload: (res) => resolve(res.status === 200),
                onerror: () => resolve(false)
            });
        });
    }

    // 异步获取网页 HTML
    function fetchHtmlAsync(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                onload: (response) => resolve(response.responseText),
                onerror: reject
            });
        });
    }

    // ==============================================
    // 新功能：旧版本追溯与清理
    // ==============================================

    // 从 DOM 中提取 Parent URL
    function getParentUrlFromDoc(doc) {
        const gdt1s = doc.querySelectorAll('.gdt1');
        for (let td of gdt1s) {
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

    // 创建侧边栏 UI
    function createOldVersionPanel() {
        const panel = document.createElement('div');
        Object.assign(panel.style, {
            position: 'fixed', top: '100px', left: '10px',
            backgroundColor: 'rgba(0,0,0,0.85)', color: 'white',
            padding: '12px', zIndex: 10000, borderRadius: '8px',
            boxShadow: '0 0 10px rgba(0,0,0,0.5)', width: '320px',
            fontFamily: 'sans-serif', fontSize: '13px'
        });
        panel.innerHTML = `
            <div style="font-weight:bold; margin-bottom:8px; border-bottom:1px solid #555; padding-bottom:4px; display:flex; justify-content:space-between;">
                <span>🔄 旧版本清理助手</span>
                <span id="ov-close" style="cursor:pointer; color:#ccc;">×</span>
            </div>
            <div id="ov-status" style="color:#00bfff; margin-bottom:8px;">正在提取关系树...</div>
            <ul id="ov-list" style="list-style:none; padding:0; margin:0; max-height: 300px; overflow-y: auto;"></ul>
        `;
        document.body.appendChild(panel);
        panel.querySelector('#ov-close').onclick = () => panel.style.display = 'none';
        return panel;
    }

    // 核心追溯逻辑
    async function traceAndCheckOldVersions(currentDocument, currentUrl) {
        let parentUrl = getParentUrlFromDoc(currentDocument);
        if (!parentUrl) return; // 如果当前画廊没有旧版本，直接不打扰用户

        const panel = createOldVersionPanel();
        const statusEl = panel.querySelector('#ov-status');
        const listEl = panel.querySelector('#ov-list');

        let urlToCheck = parentUrl;
        let depth = 1;

        // 限制最大追溯深度为 6 次，防止死循环
        while (urlToCheck && depth <= 6) {
            statusEl.textContent = `🔍 正在追溯旧版本... (深度 ${depth})`;

            // 查询本地是否存在
            const result = await checkUrlInLanraragiAsync(urlToCheck);
            const gidMatch = urlToCheck.match(/\/g\/(\d+)\//);
            const gid = gidMatch ? gidMatch[1] : '未知';

            const li = document.createElement('li');
            li.style.cssText = 'margin-bottom:6px; padding:8px; background:rgba(255,255,255,0.1); border-radius:4px;';

            if (result.found) {
                // 如果在本地找到了旧版本
                const instanceName = new URL(result.baseUrl).hostname;
                li.innerHTML = `
                    <div style="margin-bottom: 6px;">
                        <a href="${urlToCheck}" target="_blank" style="color:#f1c40f; text-decoration:none; font-weight:bold;">📄 ID: ${gid}</a>
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <span style="color:#2ecc71; font-size:12px;">✅ 发现于 ${instanceName}</span>
                    </div>
                `;
                const delBtn = document.createElement('button');
                delBtn.textContent = '🗑️ 删除残留';
                Object.assign(delBtn.style, {
                    backgroundColor: '#e74c3c', color: 'white', border: 'none',
                    padding: '4px 8px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px'
                });

                // 绑定删除事件
                delBtn.onclick = async () => {
                    if(!confirm(`确定要从数据库彻底删除旧版本 (ID: ${gid}) 吗？`)) return;
                    delBtn.disabled = true;
                    delBtn.textContent = '⏳ 删除中...';
                    delBtn.style.backgroundColor = '#95a5a6';

                    const success = await deleteGalleryAsync(result.id, result.baseUrl);
                    if (success) {
                        delBtn.textContent = '已清理';
                        li.style.opacity = '0.5';
                        li.style.textDecoration = 'line-through';
                    } else {
                        delBtn.textContent = '❌ 失败';
                        delBtn.style.backgroundColor = '#e74c3c';
                        delBtn.disabled = false;
                    }
                };
                li.querySelector('div:last-child').appendChild(delBtn);
            } else {
                // 如果本地没有旧版本
                li.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <a href="${urlToCheck}" target="_blank" style="color:#bdc3c7; text-decoration:none;">📄 ID: ${gid}</a>
                        <span style="color:#95a5a6; font-size:12px;">❌ 未在本地</span>
                    </div>
                `;
            }

            listEl.appendChild(li);

            // 获取旧版本的 HTML 以继续追溯
            try {
                let html = await fetchHtmlAsync(urlToCheck);
                let nextDoc = new DOMParser().parseFromString(html, 'text/html');
                urlToCheck = getParentUrlFromDoc(nextDoc);
            } catch (e) {
                console.error("无法获取更早的版本 HTML", e);
                urlToCheck = null;
            }
            depth++;
        }

        statusEl.textContent = `✅ 追溯完成。`;
        statusEl.style.color = '#2ecc71';
    }

    // ==============================================
    // 列表页与当前画廊展示组件 (原有逻辑优化)
    // ==============================================

    function showGalleryStatus(message, link, galleryId, baseUrlForDelete) {
        const statusDiv = document.createElement('div');
        statusDiv.innerHTML = `
            <div style="margin-bottom: 8px;">
                <a href="${link}" target="_blank" style="color:white; font-weight:bold;">🟢 ${message}</a>
            </div>
        `;

        const deleteButton = document.createElement('button');
        deleteButton.textContent = '🗑️ 删除当前画廊';
        Object.assign(deleteButton.style, {
            display: 'block', backgroundColor: '#c0392b', color: 'white',
            border: 'none', padding: '6px 10px', borderRadius: '6px', cursor: 'pointer', width: '100%'
        });
        deleteButton.onclick = async function () {
            if (confirm(`确定要删除画廊 (ID: ${galleryId}) 吗？`)) {
                deleteButton.textContent = '删除中...';
                const success = await deleteGalleryAsync(galleryId, baseUrlForDelete);
                if(success) {
                    statusDiv.style.display = 'none';
                    alert('删除成功');
                } else {
                    alert('删除失败，请检查网络或后端状态');
                    deleteButton.textContent = '🗑️ 删除当前画廊';
                }
            }
        };
        statusDiv.appendChild(deleteButton);

        Object.assign(statusDiv.style, {
            position: 'fixed', top: '10px', left: '10px',
            backgroundColor: 'rgba(0,0,0,0.85)', color: 'white',
            padding: '12px', zIndex: 10000, borderRadius: '8px',
            boxShadow: '0 0 10px rgba(0,0,0,0.4)', width: '200px'
        });
        document.body.appendChild(statusDiv);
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

        // 隐藏按钮
        const toggleButton = document.createElement('button');
        toggleButton.textContent = '👁️ 隐藏已存在画廊';
        Object.assign(toggleButton.style, {
            position: 'fixed', top: '10px', right: '10px', zIndex: 10001,
            backgroundColor: 'rgba(0,0,0,0.7)', color: 'white', padding: '10px',
            border: 'none', borderRadius: '6px', cursor: 'pointer', boxShadow: '0 0 6px rgba(0,0,0,0.3)'
        });
        document.body.appendChild(toggleButton);

        toggleButton.onclick = function () {
            hideExistingGalleries = !hideExistingGalleries;
            toggleButton.textContent = hideExistingGalleries ? '👁️ 显示所有画廊' : '👁️ 隐藏已存在画廊';
            hiddenDivs.forEach(div => div.style.display = hideExistingGalleries ? 'none' : div.dataset.originalDisplay);
        };

        // 进度窗口
        const progressWindow = document.createElement('div');
        Object.assign(progressWindow.style, {
            position: 'fixed', bottom: '10px', right: '10px', width: '280px',
            backgroundColor: 'rgba(0,0,0,0.85)', color: 'white', padding: '12px',
            borderRadius: '8px', fontSize: '14px', zIndex: 10002, fontFamily: 'monospace',
            boxShadow: '0 0 10px rgba(0,0,0,0.4)'
        });
        progressWindow.innerHTML = `
            <div><b>Lanraragi 查询中...</b> <span id="pw-close" style="float:right; cursor:pointer;">×</span></div>
            <div id="progress-text" style="margin-top:4px;">已检查 0 / ${hrefs.length}</div>
            <div id="progress-found" style="color:#f1c40f;">已存在：0</div>
            <div id="instance-table" style="margin-top:8px; border-top:1px solid #444; padding-top:8px;"></div>
            <div id="progress-bar" style="width:100%;background:#444;height:8px;border-radius:4px;margin-top:10px;">
                <div id="progress-bar-inner" style="width:0%;height:100%;background:#00bfff;border-radius:4px; transition:width 0.3s;"></div>
            </div>
        `;
        document.body.appendChild(progressWindow);
        progressWindow.querySelector('#pw-close').onclick = () => progressWindow.style.display = 'none';

        const progressText = progressWindow.querySelector('#progress-text');
        const progressFound = progressWindow.querySelector('#progress-found');
        const progressBarInner = progressWindow.querySelector('#progress-bar-inner');
        const instanceTable = progressWindow.querySelector('#instance-table');

        const instanceStats = {};
        lanraragiInstances.forEach(baseUrl => {
            instanceStats[baseUrl] = { found: 0, total: 0, status: '⏳' };
        });

        function renderInstanceTable() {
            let html = '';
            for (const baseUrl in instanceStats) {
                const s = instanceStats[baseUrl];
                const cleanName = new URL(baseUrl).hostname.padEnd(12);
                html += `<div>${cleanName} ${s.status} <span style="float:right">${s.found}/${s.total}</span></div>`;
            }
            instanceTable.innerHTML = html;
        }
        renderInstanceTable();

        let hiddenCount = 0;
        let checkedCount = 0;

        // 【优化】并发控制 (Chunking)：每次处理 5 个，防止瞬间请求爆炸打宕本地 NAS
        const CHUNK_SIZE = 100; // 您可以在这里调整并发查询的数量
        for (let i = 0; i < hrefs.length; i += CHUNK_SIZE) {
            const chunk = hrefs.slice(i, i + CHUNK_SIZE);

            await Promise.all(chunk.map(async href => {
                const div = divMap.get(href);
                div.dataset.originalDisplay = div.style.display || '';

                // 这个内部逻辑与原先一致，为了统计各实例状态保留原本的多发请求逻辑
                const result = await Promise.all(lanraragiInstances.map(async baseUrl => {
                    const modifiedUrl = href.replace('e-hentai.org', 'exhentai.org');
                    const authHeader = 'Basic ' + btoa(apiKey + ':');

                    return new Promise(resolve => {
                        const endpoint = `${baseUrl}/api/plugins/use?plugin=urlfinder&arg=${encodeURIComponent(modifiedUrl)}`;
                        GM_xmlhttpRequest({
                            method: 'POST',
                            url: endpoint,
                            headers: { 'Authorization': authHeader },
                            onload: function(response) {
                                instanceStats[baseUrl].total++;
                                try {
                                    const data = JSON.parse(response.responseText);
                                    if (data.success === 1) {
                                        instanceStats[baseUrl].found++;
                                        instanceStats[baseUrl].status = '✅';
                                        resolve({ found: true, id: data.data.id, baseUrl });
                                        return;
                                    } else {
                                        instanceStats[baseUrl].status = '❌';
                                    }
                                } catch(e) {
                                    instanceStats[baseUrl].status = '❌';
                                }
                                resolve({ found: false, baseUrl });
                            },
                            onerror: () => {
                                instanceStats[baseUrl].status = '❌';
                                resolve({ found: false, baseUrl, error: true });
                            }
                        });
                    });
                }));

                const foundItem = result.find(r => r.found);
                if (foundItem) {
                    hiddenCount++;
                    div.style.backgroundColor = 'rgba(255,255,0,0.3)';
                    hiddenDivs.add(div);
                    if (hideExistingGalleries) div.style.display = 'none';
                }

                checkedCount++;
                progressText.textContent = `已检查 ${checkedCount} / ${hrefs.length}`;
                progressFound.textContent = `已存在：${hiddenCount}`;
                progressBarInner.style.width = `${((checkedCount / hrefs.length) * 100).toFixed(1)}%`;
                renderInstanceTable();
            }));
        }

        progressWindow.querySelector('b').textContent = '✅ 查询完成';
        progressBarInner.style.background = '#28a745';
    }

})();