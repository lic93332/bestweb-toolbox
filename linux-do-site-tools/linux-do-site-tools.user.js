// ==UserScript==
// @name         LINUX DO 功能优化
// @namespace    local-userscripts
// @version      202612.2
// @description  在新标签页打开、旧帖标题颜色区分、首页列表虚拟分页。
// @match        https://linux.do/*
// @run-at       document-idle
// @grant        none
// @noframes
// @author       lic93332
// @homepageURL  https://github.com/lic93332
// @updateURL    https://raw.githubusercontent.com/lic93332/bestweb-toolbox/main/linux-do-site-tools/linux-do-site-tools.user.js
// @downloadURL  https://raw.githubusercontent.com/lic93332/bestweb-toolbox/main/linux-do-site-tools/linux-do-site-tools.user.js
// ==/UserScript==

(() => {
    'use strict';

    const homeTableSelector = '#list-area table.topic-list';
    const rowSelector = 'tr.topic-list-item';
    const topicTitleSelector = 'a.title[href]';
    const footerSelector = ':is(.more-topics__container, #suggested-topics, #related-topics, '
        + '[aria-labelledby~="suggested-topics-title"], [aria-labelledby~="related-topics-title"]) table.topic-list';
    const excludedContent = 'article, .topic-post, .cooked, .topic-body';
    const day = 86_400_000;
    const maxTimerDelay = 2_147_483_647;
    const trimThreshold = 150;
    const tableRows = ':scope > tbody > ' + rowSelector;
    const ageBands = [
        { days: 3, light: '#fff7f8', dark: '#271f22' },
        { days: 7, light: '#fcebed', dark: '#34252a' },
        { days: 14, light: '#f8dbdf', dark: '#432b32' },
        { days: 30, light: '#f2c8ce', dark: '#54333d' },
        { days: 90, light: '#ebafb8', dark: '#663d49' },
    ];

    const cellClass = 'ld-topic-created-cell';
    const replyBadgeClass = 'ld-topic-reply-count';
    const authorClass = 'ld-topic-author';
    const authorIdClass = 'ld-topic-author-id';
    const newTabClass = 'ld-topic-new-tab';
    const ownedMarkup = '.' + cellClass + ', .' + replyBadgeClass + ', .' + authorIdClass;
    const columns = ['posters', 'posts', 'views', 'activity'];
    const originalPosterRole = /(?:^| - )(?:原始发帖人|原始發帖人|Original Poster)(?=$|[、，,])/i;
    const links = new WeakMap();
    const rowStates = new Map();
    const pendingTopics = new Set();

    let decoratedTable = null;
    let activeTables = new Set();
    let mobile = false;
    let pageUrl = '';
    let trimmingInstalled = false;
    let retryTimer = 0;
    let retries = 0;
    let pendingAnchor = null;
    let ageTimer = 0;
    let nextAgeCheck = Infinity;

    function isHome() {
        return location.pathname === '/' || location.pathname === '/latest';
    }

    // Read the already loaded list once per changed batch. List order need not match DOM order.
    function currentTopics() {
        const result = new Map();
        try {
            const container = window.requirejs?.('discourse/lib/url')?.default?.container;
            const route = container?.lookup('service:router')?.currentRoute;
            for (const topic of route?.attributes?.list?.topics ?? []) {
                if (topic?.id != null) result.set(String(topic.id), topic);
            }
        } catch {
            // The loader or route model may not be ready yet. Use explicit DOM metadata instead.
        }
        return result;
    }

    function formatCreation(stamp) {
        if (!Number.isFinite(stamp)) return null;
        stamp = Math.floor(stamp / 60_000) * 60_000;
        const local = new Date(stamp);
        const pad = value => String(value).padStart(2, '0');
        const date = local.getFullYear() + '-' + pad(local.getMonth() + 1) + '-' + pad(local.getDate());
        return { date, time: pad(local.getHours()) + ':' + pad(local.getMinutes()), stamp };
    }

    function readTimestamp(value) {
        if (typeof value !== 'string') return null;
        const parts = value.match(/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i);
        if (!parts) return null;
        // Date.parse also accepts e.g. "0" and silently normalizes February 30 into March.
        const [year, month, date] = parts.slice(1).map(Number);
        if (!year || month < 1 || month > 12 || date < 1
            || date > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
        return formatCreation(Date.parse(value));
    }

    function readCreation(row, topic) {
        let created;
        try {
            created = topic?.created_at;
        } catch { /* Fall through to explicitly labelled creation dates. */ }
        const fromModel = readTimestamp(created);
        if (fromModel) return fromModel;
        // Never use activity's generic relative date: that is the last post, not the first.
        const activity = row.querySelector(':scope > td.activity');
        const fromDom = readTimestamp(row.dataset.createdAt) || readTimestamp(activity?.dataset.createdAt)
            || readTimestamp(row.querySelector('time[itemprop="dateCreated"], .created-at time')?.dateTime);
        if (fromDom) return fromDom;
        const tooltip = activity?.title || '';
        const match = tooltip.match(/^\s*(?:创建日期|建立日期|建立時間|創建日期)[：:]\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})(?::[0-5]\d)?(?=\s|$)/m);
        if (!match) return null;

        const [year, month, day, hour, minuteOfHour] = match.slice(1).map(Number);
        const localTime = new Date(year, month - 1, day, hour, minuteOfHour);
        if (localTime.getFullYear() !== year || localTime.getMonth() !== month - 1
            || localTime.getDate() !== day || localTime.getHours() !== hour
            || localTime.getMinutes() !== minuteOfHour) return null;

        return formatCreation(localTime.getTime());
    }

    function updateCell(cell, creation, viewCount) {
        const dateTime = creation.date + 'T' + creation.time;
        const timeText = creation.date.slice(2).replaceAll('-', '/') + ' ' + creation.time;
        const viewText = '浏览量：' + viewCount.textContent.trim();
        const viewTitle = viewCount.title;
        const [currentTime, currentView] = cell.children;
        if (currentTime?.textContent === timeText && currentTime.getAttribute('datetime') === dateTime
            && currentView?.textContent === viewText
            && currentView.title === viewTitle) return;

        const time = document.createElement('time');
        time.textContent = timeText;
        time.dateTime = dateTime;

        const views = document.createElement('span');
        views.textContent = viewText;
        if (viewTitle) views.title = viewTitle;
        cell.replaceChildren(time, views);
    }

    function updateReplyBadge(titleCell, link, replyCount) {
        let badge = titleCell.querySelector('.' + replyBadgeClass);
        if (!badge) {
            badge = document.createElement('span');
            badge.className = replyBadgeClass;
        }
        const text = '回复：' + replyCount.textContent.trim();
        if (badge.textContent !== text) badge.textContent = text;
        if (link.nextElementSibling !== badge) link.after(badge);
    }

    function updateAuthor(cell, topic) {
        const avatars = [...cell.querySelectorAll(':scope > a:has(img.avatar)')];
        let creator;
        try {
            creator = topic?.creator?.username?.trim();
        } catch { /* Fall back to an explicit original-poster role only. */ }
        const author = avatars.find(link => {
            const name = link.dataset.userCard?.trim();
            if (!name) return false;
            if (creator) return name.toLowerCase() === creator.toLowerCase();
            return originalPosterRole.test(link.querySelector('img.avatar')?.title || '');
        });
        const previous = cell.querySelector(':scope > a.' + authorClass + ', :scope > a:has(> .' + authorIdClass + ')');
        if (previous && previous !== author) {
            previous.classList.remove(authorClass);
            previous.querySelector('.' + authorIdClass)?.remove();
        }
        if (!author) return;

        if (!author.classList.contains(authorClass)) author.classList.add(authorClass);
        const username = author.dataset.userCard.trim();
        let label = author.querySelector(':scope > .' + authorIdClass);
        if (!label) {
            label = document.createElement('span');
            label.className = authorIdClass;
            author.append(label);
        }
        const id = '@' + username;
        if (label.textContent !== id) label.textContent = id;
        if (label.title !== id) label.title = id;
    }

    function nativeColumns(row, header) {
        if (!row) return null;
        const cells = [...row.cells].filter(cell => !cell.classList.contains(cellClass));
        const tag = header ? 'TH' : 'TD';
        if (cells.length !== columns.length + 1
            || cells.some(cell => cell.tagName !== tag || cell.colSpan !== 1 || cell.rowSpan !== 1)
            || !cells[0].classList.contains(header ? 'default' : 'main-link')
            || !columns.every((name, index) => cells[index + 1].classList.contains(name))) return null;
        return cells;
    }

    function layoutInputs(row, link, creation, topic) {
        if (!creation || !link) return null;
        const cells = nativeColumns(row, false);
        if (!cells || !cells[0].contains(link)) return null;
        const [titleCell, posters, posts, views] = cells;
        // Preserve Discourse's localized/abbreviated counts and full-value tooltip.
        const replyCount = posts.querySelector('.number');
        const viewCount = views.querySelector('.number');
        if (!replyCount?.textContent.trim() || !viewCount?.textContent.trim()) return null;
        return { titleCell, title: link, posters, replyCount, viewCount, topic };
    }

    function renderLayout(table, changed) {
        const headerRow = table.tHead?.rows.length === 1 ? table.tHead.rows[0] : null;
        const headerCells = nativeColumns(headerRow, true);
        // The header and body share column widths. Never mix native and compact rows.
        if (!headerCells || !rowStates.size || [...rowStates.values()].some(state => !state.layout)
            || table.querySelector(':scope > tbody > tr:not(.topic-list-item) > td.main-link')) {
            if (table.hasAttribute('data-ld-home')) clearLayout(table);
            return;
        }

        const titleHeader = headerCells[0];
        let header = headerRow.querySelector(':scope > .' + cellClass);
        if (!header) {
            header = document.createElement('th');
            header.className = cellClass;
            header.scope = 'col';
            header.textContent = '创建时间';
        }
        if (titleHeader.previousElementSibling !== header) titleHeader.before(header);
        const rows = table.hasAttribute('data-ld-home') ? changed : rowStates.keys();
        for (const row of rows) {
            const state = rowStates.get(row);
            if (!state) continue;
            const { titleCell, title, posters, replyCount, viewCount, topic } = state.layout;
            let cell = row.querySelector(':scope > .' + cellClass);
            if (!cell) {
                cell = document.createElement('td');
                cell.className = cellClass;
            }
            if (titleCell.previousElementSibling !== cell) titleCell.before(cell);
            updateCell(cell, state.creation, viewCount);
            updateReplyBadge(titleCell, title, replyCount);
            updateAuthor(posters, topic);
        }
        // Discourse rewrites the table's class list when appending topics.
        if (!table.hasAttribute('data-ld-home')) table.dataset.ldHome = '';
    }

    function resetAgeCheck() {
        clearTimeout(ageTimer);
        ageTimer = 0;
        nextAgeCheck = Infinity;
    }

    function updateTopicAge(row, createdStamp) {
        if (!Number.isFinite(createdStamp)) {
            delete row.dataset.ldTopicAge;
            return;
        }
        const now = Date.now();
        const age = now - createdStamp;
        const current = ageBands.findLast(band => age >= band.days * day);
        if (current) {
            const band = String(current.days);
            if (row.dataset.ldTopicAge !== band) row.dataset.ldTopicAge = band;
        } else if (row.dataset.ldTopicAge) {
            delete row.dataset.ldTopicAge;
        }

        const next = ageBands.find(band => age < band.days * day);
        if (!next) return;
        const expires = createdStamp + next.days * day;
        if (expires >= nextAgeCheck) return;
        clearTimeout(ageTimer);
        nextAgeCheck = expires;
        ageTimer = setTimeout(recheckAges, Math.min(expires - now, maxTimerDelay));
    }

    function recheckAges() {
        resetAgeCheck();
        if (!decoratedTable?.isConnected) return;
        for (const [row, state] of rowStates) updateTopicAge(row, state.creation?.stamp);
    }

    function rowTitle(row) {
        const link = row.querySelector(topicTitleSelector);
        return link?.closest('tr') === row && !link.closest(excludedContent) ? link : null;
    }

    function isTopicLink(link) {
        return link.origin === location.origin && /^\/t\/(?:[^/]+\/)?[1-9]\d*(?:\/(?:\d+|last|unread))?\/?$/.test(link.pathname)
            && !link.hasAttribute('download');
    }

    function updateRow(row, topics) {
        const table = row.parentElement?.parentElement;
        if (!activeTables.has(table) || !row.matches('tbody > ' + rowSelector)) return;
        const title = rowTitle(row);
        const link = title && isTopicLink(title) ? title : null;
        const previous = rowStates.get(row)?.link;
        if (previous && previous !== link) restoreLink(previous);
        if (link) openInNewTab(link);
        const state = { table, link };
        rowStates.set(row, state);
        if (table !== decoratedTable || mobile) return;

        const topic = topics.get(row.dataset.topicId);
        state.creation = readCreation(row, topic);
        if (row.dataset.topicId && (!topic || !state.creation)) pendingTopics.add(row);
        else pendingTopics.delete(row);
        state.layout = layoutInputs(row, title, state.creation, topic);
        updateTopicAge(row, state.creation?.stamp);
    }

    function clearLayout(root) {
        delete root.dataset.ldHome;
        for (const element of root.querySelectorAll(ownedMarkup)) element.remove();
        for (const author of root.querySelectorAll('.' + authorClass)) author.classList.remove(authorClass);
    }

    function openInNewTab(link) {
        if (!links.has(link)) {
            links.set(link, { target: link.getAttribute('target'), hadNoopener: link.relList.contains('noopener') });
            link.classList.add(newTabClass);
        }
        if (link.target !== '_blank') link.target = '_blank';
        if (!link.relList.contains('noopener')) link.relList.add('noopener');
    }

    function restoreLink(link) {
        const previous = links.get(link);
        if (!previous) return;
        if (link.target === '_blank') {
            if (previous.target === null) link.removeAttribute('target');
            else link.target = previous.target;
        }
        if (!previous.hadNoopener && link.relList.contains('noopener')) {
            link.relList.remove('noopener');
            if (link.rel === '') link.removeAttribute('rel');
        }
        link.classList.remove(newTabClass);
        links.delete(link);
    }

    function forgetRow(row, state) {
        if (state.link) restoreLink(state.link);
        if (state.table === decoratedTable) {
            delete row.dataset.ldTopicAge;
            clearLayout(row);
        }
        rowStates.delete(row);
        pendingTopics.delete(row);
    }

    function syncTables() {
        const home = isHome() ? document.querySelector(homeTableSelector) : null;
        const next = new Set(home ? [home] : location.pathname.startsWith('/t/')
            ? [...document.querySelectorAll(footerSelector)].filter(table => !table.closest(excludedContent)) : []);
        const isMobile = document.documentElement.classList.contains('mobile-view');
        if (home === decoratedTable && mobile === isMobile && next.size === activeTables.size
            && [...next].every(table => activeTables.has(table))) return false;

        // Discourse may cache detached nodes and later reuse them under another route.
        for (const [row, state] of rowStates) forgetRow(row, state);
        if (decoratedTable) clearLayout(decoratedTable);
        resetAgeCheck();
        clearTimeout(retryTimer);
        retryTimer = 0;
        retries = 0;
        mobile = isMobile;
        decoratedTable = home;
        activeTables = next;
        observeInputs();
        if (home) installTrimming();
        return true;
    }

    function refresh(records = []) {
        const rows = new Set();
        let full = !records.length || pageUrl !== location.href;
        let checkTables = full;
        let structure = false;
        let header = false;
        pageUrl = location.href;
        for (const record of records) {
            const target = record.target instanceof Element ? record.target : record.target.parentElement;
            if (!target) continue;
            const table = target.closest('table');
            if (!activeTables.has(table) || target === table) {
                if (!checkTables && record.type === 'childList') {
                    checkTables = [...activeTables].some(item => !item.isConnected)
                        || [...record.addedNodes].some(node => node instanceof Element
                            && (node.matches('table.topic-list') || node.querySelector('table.topic-list')));
                    if (checkTables && [...activeTables].some(item => target.contains(item))) full = true;
                } else if (record.type === 'attributes' && (target === document.documentElement
                    || target === table || target.querySelector('table.topic-list'))) checkTables = true;
                if (!activeTables.has(table)) continue;
            }
            if (target.closest(ownedMarkup)) continue;
            const row = target.closest('tbody > tr');
            if (row) {
                if (record.type === 'characterData' && !target.closest('td.posts, td.views')) continue;
                if (record.type === 'attributes') {
                    if (record.attributeName === 'class' && target === row) structure = true;
                    if (record.attributeName === 'title' && !target.matches('td.activity, td.views .number, td.posters img.avatar')) continue;
                    if (record.attributeName === 'href' && !target.matches('a.title')) continue;
                }
                rows.add(row);
                continue;
            }
            if (target.closest('thead') || target === table) header = true;
            if (record.type !== 'childList') continue;
            structure = true;
            for (const node of record.addedNodes) {
                if (!(node instanceof Element)) continue;
                if (node.matches(rowSelector)) rows.add(node);
                else for (const added of node.querySelectorAll(rowSelector)) rows.add(added);
            }
        }
        if (checkTables && syncTables()) full = true;
        if (full || structure) {
            for (const [row, state] of rowStates) {
                if (row.parentElement?.parentElement !== state.table || !row.matches('tbody > ' + rowSelector)) {
                    forgetRow(row, state);
                }
            }
        }
        if (full) {
            for (const table of activeTables) {
                for (const row of table.querySelectorAll(tableRows)) rows.add(row);
            }
        }
        if (full || header || structure || rows.size) updateRows(rows, true);
        // Only synchronous writes above are our own; do not process them as new site updates.
        observer.takeRecords();
        // Ember may flush the removal in a separate DOM update. Compensate before paint.
        if (pendingAnchor) restoreAnchor();
    }

    function updateRows(rows, checkLayout) {
        const topics = decoratedTable && !mobile && (rows.size || pendingTopics.size) ? currentTopics() : null;
        // A later append or count update may be the first batch with model data for earlier rows.
        if (topics?.size) {
            for (const row of pendingTopics) {
                if (topics.has(row.dataset.topicId)) rows.add(row);
            }
        }
        for (const row of rows) updateRow(row, topics);
        if (decoratedTable && (checkLayout || rows.size)) renderLayout(decoratedTable, rows);
        scheduleReadinessCheck();
    }

    function restoreAnchor() {
        const { table, url, id, top } = pendingAnchor;
        if (document.hidden || table !== decoratedTable || !table.isConnected || location.href !== url) {
            pendingAnchor = null;
            return;
        }
        const first = table.querySelector(tableRows);
        if (first?.dataset.topicId !== id) return;

        pendingAnchor = null;
        // If native scroll anchoring already kept the row in place, leave scrolling alone.
        const delta = first.getBoundingClientRect().top - top;
        if (Math.abs(delta) > 0.5) window.scrollBy({ top: delta, behavior: 'instant' });
    }

    function trimAfterAppend({ table, model, topics, count, lastId, url, startY }, join) {
        // Let readers scroll freely during the request. Keep the history on a large backtrack.
        if (pendingAnchor || document.hidden || location.href !== url || !table.isConnected
            || table !== decoratedTable || model.get('topics') !== topics || topics.length <= count
            || topics[count - 1]?.id !== lastId || startY - window.scrollY > window.innerHeight) return;

        const rows = table.querySelectorAll(tableRows);
        if (rows.length <= count || !rowStates.has(rows[count])
            || rows[count - 1].dataset.topicId !== String(lastId)) return;

        const header = document.querySelector('.d-header-wrap');
        const edge = Math.max(0, header?.getBoundingClientRect().bottom ?? 0);
        for (const row of rows) {
            const { top, bottom, height } = row.getBoundingClientRect();
            if (top >= window.innerHeight) return;
            if (!height || bottom <= edge) continue;

            // Anchor the current viewport, including a partially covered first row.
            const id = row.dataset.topicId;
            const cut = topics.findIndex(topic => String(topic.id) === id);
            if (cut <= 0) return;
            const anchor = { table, url, id, top };
            pendingAnchor = anchor;
            // One fallback only. Never pull the user back on a later scroll.
            requestAnimationFrame(() => {
                if (pendingAnchor !== anchor) return;
                restoreAnchor();
                pendingAnchor = null;
            });
            join(() => topics.splice(0, cut));
            return;
        }
    }

    function tryTrim(action) {
        try {
            return action();
        } catch (error) {
            console.warn('LINUX DO list trim skipped', error);
        }
    }

    function loadMore(params, join) {
        const list = tryTrim(() => {
            const table = decoratedTable;
            if (!table?.isConnected || !isHome() || document.hidden) return;
            const model = params.context?.model;
            const topics = model?.get?.('topics');
            const count = topics?.length;
            if (!Number.isInteger(count) || count < trimThreshold) return;
            const lastId = topics[count - 1]?.id;
            if (lastId == null) return;
            return { table, model, topics, count, lastId, url: location.href, startY: window.scrollY };
        });
        // Native request, return value and exceptions belong to Discourse. Never retry next().
        const request = params.next();
        if (list) tryTrim(() => request?.then?.(() => {
            if (!document.hidden) requestAnimationFrame(() => tryTrim(() => trimAfterAppend(list, join)));
        }, () => {}));
        return request;
    }

    function installTrimming() {
        if (trimmingInstalled || !decoratedTable) return;
        tryTrim(() => {
            const loader = window.requirejs;
            if (!loader?.has?.('discourse/lib/plugin-api') || !loader.has('@ember/runloop')) return;
            const { withPluginApi } = loader('discourse/lib/plugin-api');
            const { join } = loader('@ember/runloop');
            if (typeof join !== 'function') return;
            withPluginApi('1.0.0', api => tryTrim(() => {
                if (trimmingInstalled || typeof api.registerBehaviorTransformer !== 'function') return;
                const result = api.registerBehaviorTransformer('discovery-topic-list-load-more',
                    params => loadMore(params, join));
                // Some API versions register successfully without returning a value.
                trimmingInstalled = result !== false;
            }));
        });
    }

    function scheduleReadinessCheck() {
        if (!decoratedTable || retryTimer || retries >= 7 || (trimmingInstalled && !pendingTopics.size)) return;
        retryTimer = setTimeout(() => {
            retryTimer = 0;
            installTrimming();
            // Model availability is independent of plugin registration. Retry only missing rows.
            updateRows(new Set(), false);
            observer.takeRecords();
        }, 100 * 2 ** retries++);
    }

    function handleTopicClick(event) {
        if (!(event.target instanceof Element)) return;
        const link = event.target.closest(topicTitleSelector);
        if (!link || !isTopicLink(link)) return;
        const row = link.closest('tbody > ' + rowSelector);
        const table = row?.parentElement?.parentElement;
        if (!table || rowTitle(row) !== link) return;
        const inHome = isHome() && table === document.querySelector(homeTableSelector);
        const inFooter = location.pathname.startsWith('/t/') && table.matches(footerSelector);
        if (!inHome && !inFooter) return;

        openInNewTab(link);
        // Let the browser follow the link rather than the site's same-tab route handler.
        event.stopPropagation();
    }

    const style = document.createElement('style');
    style.textContent = [
        // The mobile list has a single native cell, not the desktop column layout.
        'html:not(.mobile-view) #list-area table[data-ld-home] {',
        '    width: 100%; table-layout: fixed;',
        // Claim the remaining width even when the last-visit separator spans six columns.
        '    & > thead > tr > th.default { width: 100%; }',
        '    & > thead > tr > th.ld-topic-created-cell { width: 7.15rem; box-sizing: border-box; }',
        '    & > thead > tr > th.posters { width: 6.5rem; box-sizing: border-box; }',
        '    & > thead > tr > th:is(.activity, .posts, .views),',
        '    & > tbody > tr.topic-list-item > td:is(.activity, .posts, .views) { display: none !important; }',
        '    & > tbody > tr.topic-list-item > td.main-link { overflow-wrap: anywhere; }',
        '}',
        '[data-ld-home] .ld-topic-created-cell {',
        '    text-align: start; white-space: nowrap; padding: 0.55em 0.7em;',
        '}',
        '[data-ld-home] td.ld-topic-created-cell {',
        '    color: var(--primary-high, inherit); font-size: var(--font-down-2, 0.758em); font-variant-numeric: tabular-nums;',
        '    line-height: 1.28; vertical-align: middle; padding-block: 0.35em;',
        '}',
        '[data-ld-home] td.ld-topic-created-cell > * { display: block; }',
        '[data-ld-home] .ld-topic-reply-count {',
        '    display: inline-block; margin-inline-start: 0.4em; padding: 0.12em 0.55em;',
        '    border-radius: 999px; white-space: nowrap; vertical-align: 0.08em;',
        '    color: var(--primary-high, inherit); font-size: var(--font-down-2, 0.758em);',
        '    background-color: color-mix(in srgb, var(--primary) 7%, transparent);',
        '    line-height: 1.3; font-variant-numeric: tabular-nums;',
        '}',
        '[data-ld-home] :is(th, td).posters { text-align: center; }',
        '[data-ld-home] td.posters { vertical-align: middle; }',
        '[data-ld-home] td.posters:has(> a.ld-topic-author) > a:has(img.avatar):not(.ld-topic-author) { display: none !important; }',
        '#list-area table[data-ld-home] > tbody > tr.topic-list-item > td.posters > a.ld-topic-author {',
        '    display: flex !important; float: none !important;',
        '    flex-direction: column; align-items: center; gap: 0.16em;',
        '    inline-size: max-content; max-inline-size: 100%; margin: 0 auto;',
        '}',
        '.ld-topic-author-id {',
        '    max-inline-size: 12ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
        '    font-size: var(--font-down-2, 0.758em); line-height: 1.2;',
        '}',
        ...ageBands.map(({ days, light, dark }) =>
            '#list-area table.topic-list > tbody > tr[data-ld-topic-age="' + days + '"] {'
            + ' --ld-topic-age-fill: light-dark(' + light + ', ' + dark + '); }'
        ),
        '#list-area table.topic-list > tbody > tr[data-ld-topic-age],',
        '#list-area table.topic-list > tbody > tr[data-ld-topic-age] > td {',
        '    background-color: var(--ld-topic-age-fill);',
        '}',
    ].join('\n');
    document.head.append(style);

    window.addEventListener('click', handleTopicClick, true);
    window.addEventListener('popstate', () => refresh());
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && nextAgeCheck <= Date.now()) recheckAges();
    });
    // Track outlet/table replacements at the stable root, but observe text and data only in live tables.
    function observeInputs() {
        observer.disconnect();
        observer.observe(document.documentElement, {
            childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'id', 'aria-labelledby'],
        });
        for (const table of activeTables) {
            observer.observe(table, {
                subtree: true, characterData: true, attributes: true,
                attributeFilter: ['title', 'href', 'download', 'data-user-card', 'data-topic-id',
                    'data-created-at', 'datetime', 'colspan', 'rowspan'],
            });
        }
    }

    const observer = new MutationObserver(refresh);
    observeInputs();
    refresh();
})();
