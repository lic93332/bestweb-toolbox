// ==UserScript==
// @name         LINUX DO 功能优化
// @namespace    local-userscripts
// @version      202612.1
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
    const topicTitleSelector = rowSelector + ' a.title[href^="/t/"]';
    const footerSelector = '.more-topics__container table.topic-list';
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
    const renderedCountSelector = 'td.posts .number, td.views .number';
    const homeDataSelector = 'td.main-link, td.activity, td.posts, td.views, td.posters';
    const originalPosterRole = /(?:^| - )(?:原始发帖人|原始發帖人|Original Poster)(?=$|[、，,])/i;
    const links = new WeakMap();
    const processedRows = new WeakSet();

    let decoratedTable = null;
    let activeTables = new Set();
    let trimmingInstalled = false;
    let pendingAnchor = null;
    let ageTimer = 0;
    let nextAgeCheck = Infinity;

    function isHome() {
        return location.pathname === '/' || location.pathname === '/latest';
    }

    function readCreation(tooltip) {
        const match = tooltip.match(/^创建日期[：:]\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})(?=\s|$)/m);
        if (!match) return null;

        const [year, month, day, hour, minuteOfHour] = match.slice(1).map(Number);
        const localTime = new Date(year, month - 1, day, hour, minuteOfHour);
        if (localTime.getFullYear() !== year || localTime.getMonth() !== month - 1
            || localTime.getDate() !== day || localTime.getHours() !== hour
            || localTime.getMinutes() !== minuteOfHour) return null;

        const [yyyy, mm, dd, hh, min] = match.slice(1).map(part => part.padStart(2, '0'));
        return { date: yyyy + '-' + mm + '-' + dd, time: hh + ':' + min, stamp: localTime.getTime() };
    }

    function updateCell(cell, creation, viewCount) {
        const dateTime = creation ? creation.date + 'T' + creation.time : null;
        const timeText = creation ? creation.date.slice(2).replaceAll('-', '/') + ' ' + creation.time : '—';
        const viewText = '浏览量：' + (viewCount?.textContent.trim() || '—');
        const viewTitle = viewCount?.title || '';
        const [currentTime, currentView] = cell.children;
        if (currentTime?.textContent === timeText && currentTime.getAttribute('datetime') === dateTime
            && currentView?.textContent === viewText
            && currentView.title === viewTitle) return;

        const time = document.createElement(creation ? 'time' : 'span');
        time.textContent = timeText;
        if (dateTime) time.dateTime = dateTime;

        const views = document.createElement('span');
        views.textContent = viewText;
        if (viewTitle) views.title = viewTitle;
        cell.replaceChildren(time, views);
    }

    function updateReplyBadge(titleCell, link, replyCount) {
        let badge = titleCell.querySelector('.' + replyBadgeClass);
        if (!link || !titleCell.contains(link)) {
            badge?.remove();
            return;
        }

        if (!badge) {
            badge = document.createElement('span');
            badge.className = replyBadgeClass;
        }
        const text = '回复：' + (replyCount?.textContent.trim() || '—');
        if (badge.textContent !== text) badge.textContent = text;
        if (link.nextElementSibling !== badge) link.after(badge);
    }

    function updateAuthor(cell) {
        if (!cell) return;
        const avatars = cell.querySelectorAll(':scope > a:has(img.avatar)');
        const author = [...avatars].find(link =>
            originalPosterRole.test(link.querySelector('img.avatar')?.title || '')
        );
        const previous = cell.querySelector(':scope > a.' + authorClass);
        if (previous && previous !== author) {
            previous.classList.remove(authorClass);
            previous.querySelector('.' + authorIdClass)?.remove();
        }
        if (!author) return;

        author.classList.add(authorClass);
        const username = author.dataset.userCard?.trim();
        let label = author.querySelector(':scope > .' + authorIdClass);
        if (!username) {
            label?.remove();
            return;
        }
        if (!label) {
            label = document.createElement('span');
            label.className = authorIdClass;
            author.append(label);
        }
        const id = '@' + username;
        if (label.textContent !== id) label.textContent = id;
        if (label.title !== id) label.title = id;
    }

    function prepareTable(table) {
        const activityHeader = table.querySelector(':scope > thead > tr > th.activity');
        const titleHeader = activityHeader?.parentElement.querySelector(':scope > th.default');
        if (!titleHeader) return;

        const headerRow = titleHeader.parentElement;
        if (!headerRow.querySelector(':scope > .' + cellClass)) {
            const header = document.createElement('th');
            header.className = cellClass;
            header.scope = 'col';
            header.textContent = '创建时间';
            titleHeader.before(header);
        }
        // Discourse rewrites the table's class list when appending topics.
        table.dataset.ldHome = '';
    }

    function resetAgeCheck() {
        clearTimeout(ageTimer);
        ageTimer = 0;
        nextAgeCheck = Infinity;
    }

    function updateTopicAge(row, createdStamp) {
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
        for (const time of decoratedTable.querySelectorAll('td.' + cellClass + ' > time[datetime]')) {
            const row = time.closest(rowSelector);
            if (row) updateTopicAge(row, Date.parse(time.dateTime));
        }
    }

    function updateRow(row) {
        const table = row.closest('table.topic-list');
        if (!activeTables.has(table)) return;
        processedRows.add(row);

        const link = row.querySelector(topicTitleSelector);
        const previous = row.querySelector('a.' + newTabClass);
        if (previous && previous !== link) restoreLink(previous);
        if (link) openInNewTab(link);
        if (table !== decoratedTable) return;

        const titleCell = row.querySelector(':scope > td.main-link');
        if (!titleCell) return;
        const activity = row.querySelector(':scope > td.activity');
        const creation = readCreation(activity?.title || '');
        const replyCount = row.querySelector(':scope > td.posts .number');
        const viewCount = row.querySelector(':scope > td.views .number');
        let cell = row.querySelector(':scope > .' + cellClass);
        if (!cell) {
            cell = document.createElement('td');
            cell.className = cellClass;
            titleCell.before(cell);
        }
        updateCell(cell, creation, viewCount);
        updateReplyBadge(titleCell, link, replyCount);
        updateAuthor(row.querySelector(':scope > td.posters'));
        updateTopicAge(row, creation?.stamp);
    }

    function clearTable(table) {
        delete table.dataset.ldHome;
        for (const element of table.querySelectorAll(ownedMarkup)) element.remove();
        for (const row of table.querySelectorAll(rowSelector + '[data-ld-topic-age]')) delete row.dataset.ldTopicAge;
        for (const author of table.querySelectorAll('.' + authorClass)) author.classList.remove(authorClass);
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

    function syncTables(rows) {
        const home = isHome() ? document.querySelector(homeTableSelector) : null;
        const next = new Set(home ? [home] : location.pathname.startsWith('/t/')
            ? document.querySelectorAll(footerSelector) : []);
        if (decoratedTable !== home) {
            if (decoratedTable?.isConnected) clearTable(decoratedTable);
            resetAgeCheck();
            decoratedTable = home;
            if (home && !trimmingInstalled) installTrimming();
        }
        if (home && (!home.hasAttribute('data-ld-home')
            || !home.querySelector(':scope > thead > tr > th.' + cellClass))) {
            prepareTable(home);
        }

        for (const table of activeTables) {
            if (next.has(table) || !table.isConnected) continue;
            for (const link of table.querySelectorAll('a.' + newTabClass)) restoreLink(link);
        }
        for (const table of next) {
            if (activeTables.has(table)) continue;
            for (const row of table.querySelectorAll(tableRows)) rows.add(row);
        }
        activeTables = next;
    }

    function rowInputChanged(record, target, row, home) {
        if (record.type === 'characterData') return home && Boolean(target.closest(renderedCountSelector));
        if (record.type === 'attributes') {
            if (record.attributeName === 'data-topic-id') return target === row;
            if (record.attributeName === 'href') return target.matches('a.title');
            if (!home) return false;
            if (record.attributeName === 'data-user-card') return Boolean(target.closest('td.posters'));
            return target.matches('td.activity, td.views .number, td.posters img.avatar');
        }
        if ([...record.addedNodes, ...record.removedNodes].every(node =>
            node instanceof Element && node.matches(ownedMarkup)
        )) return false;
        return target === row || Boolean(target.closest(home ? homeDataSelector : 'td.main-link'));
    }

    function refresh(records = []) {
        const rows = new Set();
        syncTables(rows);
        for (const record of records) {
            const target = record.target instanceof Element ? record.target : record.target.parentElement;
            if (!target || target.closest(ownedMarkup)) continue;
            const table = target.closest('table.topic-list');
            if (!activeTables.has(table)) continue;
            const row = target.closest(rowSelector);
            if (row) {
                if (rowInputChanged(record, target, row, table === decoratedTable)) rows.add(row);
                continue;
            }
            if (record.type !== 'childList') continue;
            for (const node of record.addedNodes) {
                if (!(node instanceof Element)) continue;
                if (node.matches(rowSelector)) {
                    if (!processedRows.has(node)) rows.add(node);
                } else {
                    for (const added of node.querySelectorAll(rowSelector)) {
                        if (!processedRows.has(added)) rows.add(added);
                    }
                }
            }
        }
        for (const row of rows) updateRow(row);
        // Ember may flush the removal in a separate DOM update. Compensate before paint.
        if (pendingAnchor) restoreAnchor();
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
        if (rows.length <= count || !processedRows.has(rows[count])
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

    function installTrimming() {
        const loader = window.requirejs;
        if (!loader?.has?.('discourse/lib/plugin-api') || !loader.has('@ember/runloop')) return;
        const { withPluginApi } = loader('discourse/lib/plugin-api');
        const { join } = loader('@ember/runloop');
        withPluginApi('1.0.0', api => {
            trimmingInstalled = api.registerBehaviorTransformer?.('discovery-topic-list-load-more', ({ next, context }) => {
                const table = isHome() ? decoratedTable : null;
                const model = table ? context?.model : null;
                const topics = model?.get?.('topics');
                const count = topics?.length ?? 0;
                if (count < trimThreshold || document.hidden) return next();

                const list = {
                    table, model, topics, count, lastId: topics[count - 1].id,
                    url: location.href, startY: window.scrollY,
                };
                const request = next();
                // Preserve the native request/spinner. Let the row observer decorate the append first.
                request?.then?.(() => {
                    if (document.hidden) return;
                    requestAnimationFrame(() => {
                        try {
                            trimAfterAppend(list, join);
                        } catch (error) {
                            console.warn('LINUX DO list trim skipped', error);
                        }
                    });
                }, () => {});
                return request;
            }) === true;
        });
    }

    function handleTopicClick(event) {
        if (!(event.target instanceof Element)) return;
        const link = event.target.closest(topicTitleSelector);
        if (!link) return;

        const inHome = isHome() && link.closest(homeTableSelector);
        const inFooter = location.pathname.startsWith('/t/') && link.closest(footerSelector);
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
        // Reserve column one on raw rows until updateRow inserts the actual time cell.
        '    & > tbody > tr.topic-list-item:has(> td.main-link):not(:has(> td.ld-topic-created-cell))::before {',
        '        content: ""; display: table-cell;',
        '    }',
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
        '[data-ld-home] td.posters > a:has(img.avatar):not(.ld-topic-author) { display: none !important; }',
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
            '[data-ld-home] > tbody > tr[data-ld-topic-age="' + days + '"] {'
            + ' --ld-topic-age-fill: light-dark(' + light + ', ' + dark + '); }'
        ),
        '#list-area [data-ld-home] > tbody > tr[data-ld-topic-age],',
        '#list-area [data-ld-home] > tbody > tr[data-ld-topic-age] > td {',
        '    background-color: var(--ld-topic-age-fill);',
        '}',
    ].join('\n');
    document.head.append(style);

    window.addEventListener('click', handleTopicClick, true);
    window.addEventListener('popstate', () => refresh());
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && nextAgeCheck <= Date.now()) recheckAges();
    });
    const outlet = document.getElementById('main-outlet') || document.body;
    new MutationObserver(refresh).observe(outlet, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ['title', 'href', 'data-user-card', 'data-topic-id'],
    });
    refresh();
})();
