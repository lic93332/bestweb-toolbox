// ==UserScript==
// @name         LINUX DO 帖内优化
// @namespace    http://tampermonkey.net/
// @version      202612.1
// @description  帖子标题显示优化、帖内树形评论、帖子内容紧凑结构。
// @author       lic93332
// @homepageURL  https://github.com/lic93332
// @match        https://linux.do/*
// @run-at       document-idle
// @grant        unsafeWindow
// @noframes
// @updateURL    https://raw.githubusercontent.com/lic93332/bestweb-toolbox/main/linux-do-enhancer/linux-do-enhancer.user.js
// @downloadURL  https://raw.githubusercontent.com/lic93332/bestweb-toolbox/main/linux-do-enhancer/linux-do-enhancer.user.js
// ==/UserScript==

(() => {
    'use strict';

    const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    const firstLimit = 80;
    const nextLimit = 40;
    const articleSelector = ':is(.nested-view__op-article, .nested-post__article, .nested-post__placeholder)[data-post-number]';
    const filterParams = ['filter', 'username_filters', 'replies_to_post_number', 'filter_upwards_post_id', 'context'];
    const nativeSelector = '#topic .post-stream';
    const viewName = 'component:ld-native-tree-batch';
    const sortModes = ['old', 'new', 'top'];
    const minute = 60_000;
    const hour = 60 * minute;
    const day = 24 * hour;
    const ageFormat = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'always' });
    const ageUnits = [
        ['year', 365 * day], ['month', 30 * day], ['day', day],
        ['hour', hour], ['minute', minute],
    ];
    const actions = [
        'replyToPost', 'deletePost', 'editPost', 'changeNotice', 'changePostOwner',
        'grantBadge', 'lockPost', 'permanentlyDeletePost', 'rebakePost', 'recoverPost',
        'showActivityLog', 'showFlags', 'showHistory', 'showPagePublish',
        'togglePostType', 'toggleWiki', 'unhidePost', 'unlockPost',
        'postSelected', 'selectBelow', 'selectReplies', 'togglePostSelection',
    ];
    let installed = false;

    function nativeBatchTemplate(template, createTemplateFactory, BatchSort) {
        const { block, scope, isStrictMode } = template().parsedLayout;
        const [statements, symbols, globals] = block;
        const modifier = 4;
        const openElement = 10;
        const openElementWithSplat = 11;
        const flushElement = 12;
        const closeElement = 13;
        const staticAttribute = 14;
        const staticComponentAttribute = 24;
        const conditional = 41;
        const getSymbol = 30;

        const isId = ([op, key]) =>
            (op === staticAttribute || op === staticComponentAttribute)
            && (key === 1 || key === 'id');
        const isTreeBody = ([op, condition, focused, normal]) =>
            op === conditional && Array.isArray(focused?.[0]) && Array.isArray(normal?.[0])
            && condition?.[0] === getSymbol && condition[1] === 0
            && condition[2]?.length === 1 && condition[2][0] === 'isMobileFocused';
        const isTopic = element => element.isTopic;

        // Pair the mobile-focus branch with its #topic ancestor, not the outer page layout.
        const elements = [];
        let start = -1;
        let match;
        for (const [index, statement] of statements.entries()) {
            const [op] = statement;
            if (op === openElement || op === openElementWithSplat) {
                if (start !== -1) throw new Error('原生树形元素结构已变化');
                start = index;
            } else if (op === flushElement) {
                if (start === -1) throw new Error('原生树形元素结构已变化');
                const opening = statements.slice(start, index + 1);
                elements.push({ opening, isTopic: opening.some(attr => isId(attr) && attr[2] === 'topic') });
                start = -1;
            } else if (op === closeElement) {
                if (start !== -1 || !elements.length) throw new Error('原生树形元素结构已变化');
                elements.pop().closing = statement;
            } else if (start === -1 && isTreeBody(statement)) {
                const topic = elements.findIndex(isTopic);
                if (topic === -1) continue;
                if (match || topic !== elements.findLastIndex(isTopic)) {
                    throw new Error('无法唯一识别原生树形正文');
                }
                match = { path: elements.slice(topic), body: statement };
            }
        }
        if (!match || start !== -1 || elements.length || typeof scope !== 'function' || !scope().NestedSortSelector) {
            throw new Error('原生树形容器已变化');
        }

        // Keep only the path to the tree body; batches must not duplicate IDs or topic-wide modifiers.
        const opening = match.path.flatMap(({ opening }) =>
            opening.filter(statement => statement[0] !== modifier && !isId(statement))
        );
        const closing = match.path.map(element => element.closing).reverse();

        return createTemplateFactory({
            id: null,
            moduleName: 'ld-native-tree-batch-view',
            block: JSON.stringify([[...opening, match.body, ...closing], symbols, globals]),
            isStrictMode,
            scope: () => ({ ...scope(), NestedSortSelector: BatchSort }),
        });
    }

    function mountTemplate(createTemplateFactory) {
        const fields = [
            'topic', 'primary', 'opPost', 'rootNodes', 'sort', 'effectiveSort', 'changeSort',
            'scrollToFloor', 'captureAnchor', 'restoreAnchor', 'fetchedChildrenCache', 'expansionState', 'pinnedPostIds',
            'multiSelect', ...actions,
        ];
        const invokeComponent = 8;
        const getSymbol = 30;
        const component = [
            invokeComponent, [getSymbol, 0, ['BatchView']], null,
            [
                fields.map(field => '@' + field),
                fields.map(field => [getSymbol, 0, [field]]),
            ],
            null,
        ];
        return createTemplateFactory({
            id: null,
            moduleName: 'ld-native-tree-batch-mount',
            block: JSON.stringify([[component], [], []]),
            isStrictMode: false,
        });
    }

    function route(pathname = location.pathname) {
        const parts = pathname.split('/').filter(Boolean);
        if (parts[0] !== 't') return null;
        const index = /^\d+$/.test(parts[1] || '') ? 1 : 2;
        if (!/^\d+$/.test(parts[index] || '')) return null;
        return { topicId: Number(parts[index]), floor: Number(parts[index + 1]) || 0 };
    }

    function hasUrlFilter(address = location.href) {
        const query = new URL(address, location.href).searchParams;
        return filterParams.some(key => Boolean(query.get(key)));
    }

    function hasFilter(stream) {
        const filters = stream?.streamFilters;
        return hasUrlFilter() || filterParams.some(key => Boolean(filters?.[key]));
    }

    function onTarget(element) {
        const top = document.querySelector('.d-header-wrap')?.getBoundingClientRect().bottom ?? 0;
        const shift = element.getBoundingClientRect().top - top;
        if (Math.abs(shift) > 1) window.scrollBy({ top: shift, behavior: 'instant' });
    }

    function absoluteTime(date) {
        const pad = value => String(value).padStart(2, '0');
        const dayText = [pad(date.getFullYear() % 100), pad(date.getMonth() + 1), pad(date.getDate())].join('/');
        return dayText + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }

    function renderPostTime(time, now) {
        const age = now - time.stamp;
        const unit = ageUnits.find(([, size]) => age >= size);
        const relative = unit ? ageFormat.format(-Math.floor(age / unit[1]), unit[0]) : '刚刚';
        const label = '（' + relative + '）' + time.absolute;
        if (time.element.textContent !== label) time.element.textContent = label;
        if (time.link.getAttribute('aria-label') !== label) time.link.setAttribute('aria-label', label);
    }

    function addPostTime(link, now) {
        const native = link.querySelector('.relative-date[data-time]');
        if (!native || link.querySelector('.ld-tree-post-time')) return null;
        const stamp = Number(native.dataset.time);
        const date = new Date(stamp);
        if (!(stamp > 0) || !Number.isFinite(date.getTime())) return null;

        const element = document.createElement('time');
        element.className = 'ld-tree-post-time';
        element.dateTime = date.toISOString();
        element.title = native.title;
        const time = { element, link, stamp, absolute: absoluteTime(date) };
        renderPostTime(time, now);
        native.after(element);
        native.classList.add('ld-tree-time-source');
        return time;
    }

    function boot() {
        const load = page.requirejs;
        if (installed || !load?.has?.('discourse/lib/url')) return;
        const controller = load('discourse/lib/url').default.container?.lookup('controller:topic');
        if (!controller) return;

        installed = true;
        document.removeEventListener('discourse:navigation-complete', boot);

        try {
            install(load, controller);
        } catch (error) {
            console.warn('LINUX DO 树形测试保留原生正文', error);
        }
    }

    function skipEmptyTopicTimers(backburner) {
        const scheduleExpired = backburner?._scheduleExpiredTimers;
        if (typeof scheduleExpired !== 'function') return;

        backburner._scheduleExpiredTimers = function (...args) {
            const timers = this._timers;
            // An empty callback makes Backburner abort before draining any later timers.
            // Match its six-slot layout and the malformed timer observed on the topic page.
            if (location.pathname.startsWith('/t/') && Array.isArray(timers) && timers.length % 6 === 0) {
                const now = this._platform?.now?.();
                for (let index = 0; index < timers.length && timers[index] <= now;) {
                    if (typeof timers[index + 1] === 'number' && timers[index + 2] === undefined
                        && timers[index + 3] === undefined && Array.isArray(timers[index + 4])) {
                        timers.splice(index, 6);
                    } else {
                        index += 6;
                    }
                }
            }
            return scheduleExpired.apply(this, args);
        };
    }

    function install(load, controller) {
        const owner = load('@ember/application').getOwner(controller);
        const { default: Classic, getComponentTemplate, setComponentTemplate } = load('@ember/component');
        const Glimmer = load('@glimmer/component').default;
        const EmberObject = load('@ember/object').default;
        const { readOnly } = load('@ember/object/computed');
        const NativeView = load('discourse/components/nested').default;
        const NativeSort = load('discourse/components/nested/sort-selector').default;
        const { createTemplateFactory } = load('@ember/template-factory');
        const { modifier } = load('ember-modifier');
        const { join, schedule: scheduleRunLoop, _backburner } = load('@ember/runloop');
        skipEmptyTopicTimers(_backburner);
        const discourseUrl = load('discourse/lib/url').default;
        const screen = owner.lookup('service:screen-track');
        const events = owner.lookup('service:app-events');
        const site = owner.lookup('service:site');
        const user = owner.lookup('service:current-user');
        const keyboard = owner.lookup('service:keyboard-shortcuts');
        const router = owner.lookup('service:router');
        const search = owner.lookup('service:search');
        const searchHighlight = load('discourse/lib/highlight-search').default;
        const { highlightQuote } = load('discourse/lib/quote');
        const decorated = new WeakMap();
        const pinsByTopic = new Map();

        // A single observer below supplies the site's screen-track service for all batches.
        const viewport = {
            registerPost: modifier(() => {}),
            getCloakingData: () => ({ active: false }),
        };

        class BatchView extends Glimmer {
            viewportTracker = viewport;
            emptyPath = [];
            focus = EmberObject.create({ path: [], direction: 'forward' });
            captureScrollAnchor = () => this.args.captureAnchor();
            returnAnchor = null;

            get currentUser() { return this.args.primary ? user : null; }
            get focusedPath() { return this.focus.get('path'); }
            get isMobileFocused() { return site.mobileView && this.focusedPath.length > 0; }
            get viewClass() { return this.isMobileFocused ? 'nested-view -mobile-focused' : 'nested-view'; }
            get focusedNodes() { return this.focusedPath.slice(-1); }
            get ancestorPath() { return this.focusedPath.slice(0, -1); }
            get mobileFocusClass() { return 'nested-view__mobile-focus --' + this.focus.get('direction'); }

            focusPath = (path, anchor) => {
                if (!site.mobileView || !path?.length) return;
                if (!this.isMobileFocused) this.returnAnchor = anchor ?? this.args.captureAnchor();
                this.focus.setProperties({
                    direction: path.length >= this.focusedPath.length ? 'forward' : 'back',
                    path,
                });
            };

            returnToAncestor = index => this.focusPath(this.focusedPath.slice(0, index + 1));

            clearFocus = () => {
                const floor = this.focusedPath[0]?.post?.post_number;
                const anchor = this.returnAnchor;
                this.returnAnchor = null;
                this.focus.set('path', []);
                scheduleRunLoop('afterRender', () => {
                    if (anchor && this.args.restoreAnchor(anchor)) return;
                    if (floor) this.args.scrollToFloor(floor);
                });
            };

            scrollMobileFocusIntoContext = element => onTarget(element);
        }

        class BatchSort extends NativeSort {
            get sortOptions() {
                // Server-computed thread scores are unavailable in the linear post stream.
                return super.sortOptions.filter(option => sortModes.includes(option.value));
            }
        }

        setComponentTemplate(getComponentTemplate(NativeSort), BatchSort);
        const layout = nativeBatchTemplate(getComponentTemplate(NativeView), createTemplateFactory, BatchSort);
        setComponentTemplate(layout, BatchView);
        const Wrapper = Classic.extend({
            tagName: '',
            layout: mountTemplate(createTemplateFactory),
            multiSelect: readOnly('topicController.multiSelect'),
        });
        owner.register(viewName, Wrapper);

        const menu = '.post-menu-area > .post-controls > .actions';
        const menuButtons = ':is(' + menu + ' > :is(button,a):not(.discourse-reactions-counter), '
            + menu + ' .discourse-reactions-reaction-button)';
        const style = document.createElement('style');
        style.textContent = [
            '.ld-tree-test-hide { display: none !important; }',
            '.ld-tree-test img.avatar { width: 32px; height: 32px; }',
            '.ld-tree-test .cooked img:not(.avatar):not(.emoji) { max-width: 100%; height: auto; object-fit: contain; }',
            '.ld-tree-test .cooked pre { overflow: auto; }',
            '.ld-tree-test .nested-post:not(.--depth-0) { --nested-line-width: 2px; --nested-line-center-adjust: 1px; --nested-rail-color: #000; }',
            '.ld-tree-test .nested-post:not(.--depth-0)::before, .ld-tree-test .nested-post:not(.--depth-0) > .nested-post__gutter .nested-post__depth-line--collapsed::after { border-color: #000; }',
            '.ld-tree-test .nested-post:not(.--depth-0):not(:last-child)::after, .ld-tree-test .nested-post:not(.--depth-0) > .nested-post__gutter .nested-post__depth-line:not(.nested-post__depth-line--collapsed)::after { background-color: #000; opacity: 1; }',
            '.ld-tree-test .ld-tree-time-source { display: none !important; }',
            '.ld-tree-test .ld-tree-post-time { white-space: nowrap; }',
            '.ld-tree-test :is(.ld-tree-floor,.ld-tree-parent) { color: var(--tertiary); margin-inline-start: .45em; white-space: nowrap; }',
            '.ld-tree-test .topic-meta-data:has(.ld-tree-post-time) > .names { flex: 0 1 auto; margin-inline-end: 0; }',
            '.ld-tree-test .topic-meta-data:has(.ld-tree-post-time) > .post-infos { flex: 1 1 auto; min-inline-size: 0; margin-inline-start: var(--space-1, .25rem); }',
            '.ld-tree-test .post-info.post-date:has(.ld-tree-post-time) { order: -1; margin-inline-end: auto; }',
            `.ld-tree-test :is(.nested-post__article, .nested-view__op-body):has(> .post-menu-area > .post-controls):has(> :is(.nested-post__header, .topic-meta-data) .ld-tree-floor) {
                display: flex; flex-wrap: wrap; align-items: center; column-gap: 0.35rem;
                & > :is(.nested-post__header, .topic-meta-data) {
                    order: -3; flex: 1 1 0; inline-size: auto; min-inline-size: min(100%, 13rem); max-inline-size: max-content;
                }
                & > :is(.nested-post__header, .topic-meta-data) .names { min-inline-size: 0; }
                & > :is(.nested-post__header, .topic-meta-data) .names .first {
                    min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
                }
                & > :is(.nested-post__header, .topic-meta-data) .post-infos { flex: 0 0 auto; align-items: center; }
                & > :is(.nested-post__header, .topic-meta-data) .post-info.post-date { margin-inline-end: 0; }
                & > :not(.nested-post__header, .topic-meta-data, .post-menu-area),
                & > .post-menu-area > :not(.post-controls) { flex: 0 0 100%; min-inline-size: 0; }
                & > .post-notice { order: -4; }
                & > .post-menu-area, & > .post-menu-area > .post-controls { display: contents; }
                & > .post-menu-area::before, & > .post-menu-area::after { content: none; }
                & > .post-menu-area > .post-controls > :not(.actions) { order: -2; max-inline-size: 100%; }
                & > .post-menu-area > .post-controls > .actions {
                    order: -1; flex: 1 1 0; flex-wrap: wrap; align-items: center; min-inline-size: min(100%, 4rem); max-inline-size: max-content;
                }
                & > .post-menu-area > .post-controls :is(.actions > button, .actions > a, button.reaction-button) { padding: 0.2em 0.35em; }
                & > .post-menu-area > .discourse-boosts__post-menu:not(:has(> *)) { display: none; }
            }`,
            '@media (hover: hover) and (pointer: fine) {',
            '  .ld-tree-test ' + menuButtons + ' { opacity: 0; pointer-events: none; }',
            '  .ld-tree-test :is(.nested-post__article,.nested-view__op-article):is(:hover,:has(.post-menu-area .actions :focus-visible)) ' + menuButtons + ' { opacity: 1; pointer-events: auto; }',
            '}',
            '.ld-tree-test .ld-tree-divider { display: flex; align-items: center; gap: .7em; margin: 1.25em 0 .75em; color: var(--primary-medium); font-size: var(--font-down-1); }',
            '.ld-tree-test .ld-tree-divider::before,.ld-tree-test .ld-tree-divider::after { content: ""; flex: 1; border-block-start: 1px solid var(--primary-low); }',
            '.ld-tree-test-tail { min-height: 24px; overflow-anchor: none; color: var(--primary-medium); text-align: center; }',
        ].join('\n');
        document.head.append(style);

        let active = null;
        let pending = false;
        let failedNative = null;
        let jumpSequence = 0;
        let nativeThread = null;

        const topicActions = Object.fromEntries(actions.map(action => [action, (...args) => {
            if (action === 'replyToPost') return controller.replyToPost(args[0]);
            if (typeof controller[action] === 'function') return controller[action](...args);
            return controller.nestedController?.[action]?.(...args);
        }]));

        function findFloor(state, floor) {
            return state.host?.querySelector(articleSelector + '[data-post-number="' + floor + '"]');
        }

        function captureAnchor(state, excludedNumbers = new Set()) {
            const top = document.querySelector('.d-header-wrap')?.getBoundingClientRect().bottom ?? 0;
            for (const article of state.host.querySelectorAll(articleSelector)) {
                const rect = article.getBoundingClientRect();
                const floor = Number(article.dataset.postNumber);
                if (rect.height && rect.bottom > top && rect.top < innerHeight && !excludedNumbers.has(floor)) {
                    return { postNumber: floor, offsetFromTop: rect.top - top, scrollY };
                }
            }
            return null;
        }

        function restoreAnchor(state, anchor) {
            if (active !== state || !anchor || state.jumping) return false;
            const article = findFloor(state, anchor.postNumber);
            if (!article?.getClientRects().length) return false;
            const top = document.querySelector('.d-header-wrap')?.getBoundingClientRect().bottom ?? 0;
            const shift = article.getBoundingClientRect().top - top - anchor.offsetFromTop;
            if (Math.abs(shift) > 1) window.scrollBy({ top: shift, behavior: 'instant' });
            state.queueProgress?.();
            return true;
        }

        function currentTree() {
            return active?.host?.isConnected && !active.host.hidden
                && controller.model === active.topic && !hasFilter(active.stream) ? active : null;
        }

        function decorateHighlights(state, article, explicitQuote) {
            const cooked = article.querySelector('.cooked');
            if (!cooked) return null;
            const floor = Number(article.dataset.postNumber);
            const term = search.highlightTerm;
            const quote = explicitQuote ?? state.stream.quoteHighlights?.get(floor)?.quote;
            const old = decorated.get(cooked);
            if (old?.term && old.term !== term) {
                for (const mark of old.searchMarks ?? []) {
                    if (!mark.isConnected) continue;
                    const parent = mark.parentNode;
                    mark.replaceWith(...mark.childNodes);
                    parent.normalize();
                }
            }
            let searchMarks = old?.term === term ? old?.searchMarks ?? [] : [];
            if (term?.length > 2 && old?.term !== term) {
                const before = new Set(cooked.querySelectorAll('span.highlighted'));
                searchHighlight(cooked, term, { defaultClassName: true });
                searchMarks = [...cooked.querySelectorAll('span.highlighted')].filter(mark => !before.has(mark));
            }
            const quoted = quote && old?.quote !== quote ? highlightQuote(cooked, quote)[0] : old?.quoted;
            decorated.set(cooked, { term, quote, quoted, searchMarks });
            return quoted?.isConnected ? quoted : null;
        }

        function visibleNode(state, floor) {
            const article = findFloor(state, floor);
            return article?.getClientRects().length ? article : null;
        }

        function expandPath(state, floor) {
            const backButtons = state.host.querySelectorAll('.nested-view__mobile-focus-back');
            for (const button of backButtons) join(() => button.click());
            const path = [floor];
            for (let parent = state.parents.get(floor); parent; parent = state.parents.get(parent)) path.unshift(parent);
            for (const number of path) {
                const collapsed = state.host.querySelector('.nested-post__collapsed-bar[data-post-number="' + number + '"]');
                if (collapsed) join(() => collapsed.click());
            }
            return visibleNode(state, floor);
        }

        function goToArticle(state, article, options) {
            const quoted = decorateHighlights(state, article, options.highlightQuote);
            let target = quoted ?? article;
            if (options.anchor) {
                let name = options.anchor;
                try { name = decodeURIComponent(name); } catch { /* Keep the original anchor. */ }
                const anchor = CSS.escape(name);
                target = article.querySelector('#' + anchor + ',a[name="' + anchor + '"]') ?? target;
            }
            const header = document.querySelector('.d-header-wrap')?.getBoundingClientRect().bottom ?? 0;
            const rect = target.getBoundingClientRect();
            const onScreen = rect.top >= header && rect.bottom <= innerHeight;
            state.floor = Number(article.dataset.postNumber);
            if (state.floor === 1 && !options.anchor && !quoted && !options.skipIfOnScreen) {
                window.scrollTo({ top: 0, behavior: 'instant' });
            } else if (options.jumpEnd && rect.height > innerHeight - header) {
                window.scrollBy({ top: rect.bottom - innerHeight + 12, behavior: 'instant' });
            } else if (!options.skipIfOnScreen || !onScreen) {
                onTarget(target);
            }
            article.setAttribute('tabindex', '-1');
            article.focus({ preventScroll: true });
            state.queueProgress?.();
        }

        async function jumpToTree(state, floor, options = {}) {
            const number = Number(floor);
            if (!Number.isInteger(number) || number < 1) return false;
            const generation = ++jumpSequence;
            state.jumping = generation;
            const stillCurrent = () => active === state && generation === jumpSequence && !hasFilter(state.stream);
            try {
                let article = visibleNode(state, number);
                if (!article && state.posts.has(number)) article = expandPath(state, number);
                if (!article && !state.posts.has(number)) {
                    let target = state.stream.postForPostNumber(number);
                    if (!target) {
                        await state.stream.refresh({ nearPost: number, refreshInPlace: true });
                        if (!stillCurrent()) return true;
                        const nearest = state.stream.closestPostNumberFor(number);
                        target = state.stream.postForPostNumber(nearest);
                    }
                    if (target && stillCurrent()) {
                        state = beginTree(state.topic, state.native, state.stream, target.post_number);
                        state.jumping = generation;
                        await state.ready;
                        if (!stillCurrent()) return true;
                        article = visibleNode(state, target.post_number);
                    }
                }
                if (!article || !stillCurrent()) return false;
                goToArticle(state, article, options);
                return true;
            } finally {
                if (state.jumping === generation) state.jumping = null;
            }
        }

        function requestJump(state, floor, opts, fallback) {
            void jumpToTree(state, floor, opts ?? {}).then(done => {
                if (!done) fallback?.();
            }).catch(error => {
                console.warn('LINUX DO 树形定位失败', error);
                fallback?.();
            });
        }
        function reachedTreeTail(state, viewportHeight = window.innerHeight) {
            return state.tail.isConnected && state.tail.getBoundingClientRect().top <= viewportHeight + 2;
        }

        function treeIsComplete(state) {
            return state.completedId !== null && state.completedId === state.stream.stream.at(-1);
        }

        function setTreeCompletion(state, postId) {
            if (state.completedId === postId) return;
            state.completedId = postId;
            join(() => controller.notifyPropertyChange('loadedAllPosts'));
            state.queueProgress?.();
        }

        function bindTopicFooter(state) {
            const key = 'loadedAllPosts';
            const original = Object.getOwnPropertyDescriptor(controller, key);
            const prototype = Object.getPrototypeOf(controller);
            const loadedAllPosts = function () {
                if (active === state && this.model === state.topic && state.host.isConnected) {
                    return treeIsComplete(state);
                }
                if (original?.get) return original.get.call(this);
                return original ? original.value : Reflect.get(prototype, key, this);
            };
            Object.defineProperty(controller, key, { configurable: true, get: loadedAllPosts });
            state.restoreFooter = () => {
                if (Object.getOwnPropertyDescriptor(controller, key)?.get !== loadedAllPosts) return;
                if (original) Object.defineProperty(controller, key, original);
                else delete controller[key];
                join(() => controller.notifyPropertyChange(key));
            };
            join(() => controller.notifyPropertyChange(key));
        }

        function stop() {
            const old = active;
            active = null;
            if (!old) return;
            old.bottom?.disconnect();
            if (old.checkTail) {
                window.removeEventListener('scroll', old.checkTail);
                document.removeEventListener('scroll', old.checkTail);
            }
            old.stopReading?.();
            if (old.host) {
                join(() => old.views.forEach(view => view.destroy()));
                old.host.remove();
                old.native.classList.remove('ld-tree-test-hide');
            }
            old.restoreFooter?.();
        }

        async function loadPosts(state, ids) {
            const loaded = new Map();
            for (let offset = 0; offset < ids.length; offset += 20) {
                if (active !== state) return [];
                const posts = await state.stream.findPostsByIds(ids.slice(offset, offset + 20));
                for (const post of posts) loaded.set(post.id, post);
            }
            return ids.map(id => loaded.get(id)).filter(Boolean);
        }

        function makeBatch(state, posts) {
            const nodes = new Map(posts.map(post => [
                post.post_number, { post, children: [], depth: 0, _renderKey: post.id },
            ]));
            const roots = [];
            const fetchedChildrenCache = new Map();
            const maxDepth = Number(site.siteSettings.nested_replies_max_depth) || 10;
            for (const node of nodes.values()) {
                const number = node.post.post_number;
                if (number === 1) continue;
                const parentNumber = Number(node.post.reply_to_post_number);
                const parent = nodes.get(parentNumber);
                if (parent && parentNumber > 1 && parentNumber < number && parent.depth < maxDepth) {
                    node.depth = parent.depth + 1;
                    node.displayParent = parentNumber;
                    parent.children.push(node);
                } else {
                    if (parentNumber > 1 && parentNumber < number) node.outsideParent = parentNumber;
                    roots.push(node);
                }
            }
            for (const node of nodes.values()) {
                const key = state.topic.id + ':' + node.post.post_number;
                const entry = { childNodes: node.children, page: 0, hasMore: false, fetchedFromServer: true };
                fetchedChildrenCache.set(key, entry);
                for (const sort of sortModes) fetchedChildrenCache.set(key + ':' + sort, entry);
            }
            return { nodes, roots, opPost: nodes.get(1)?.post, fetchedChildrenCache };
        }

        function sortedRoots(roots, sort) {
            if (sort === 'old') return roots;
            if (sort === 'new') {
                return [...roots].sort((a, b) =>
                    Date.parse(b.post.created_at) - Date.parse(a.post.created_at)
                    || b.post.post_number - a.post.post_number
                );
            }
            return [...roots].sort((a, b) =>
                (Number(b.post.like_count) || 0) - (Number(a.post.like_count) || 0)
                || a.post.post_number - b.post.post_number
            );
        }

        function rememberNodes(state, nodes) {
            for (const [number, node] of nodes) {
                state.posts.set(number, node.post);
                if (node.displayParent) state.parents.set(number, node.displayParent);
                if (node.outsideParent) state.outsideParents.set(number, node.outsideParent);
            }
        }

        function knownPins(state) {
            const topic = state.topic;
            const nested = controller.nestedController;
            const pins = topic.pinned_post_ids ?? topic.details?.pinned_post_ids
                ?? (String(nested?.topic?.id) === String(topic.id) ? nested.pinnedPostIds : null)
                ?? state.pins;
            return Array.isArray(pins) ? pins.map(Number).filter(id => id > 0) : [];
        }

        async function loadPins(state) {
            if (knownPins(state).length) return;
            const topic = state.topic;
            let request = pinsByTopic.get(topic.id);
            if (!request) {
                const path = '/n/' + encodeURIComponent(topic.slug || 'topic') + '/' + topic.id + '.json';
                request = fetch(path + '?sort=old&track_visit=false&page=0').then(response => {
                    if (!response.ok) return [];
                    return response.json().then(body => {
                        if (Number(body.topic?.id) !== Number(topic.id)) return [];
                        return Array.isArray(body.pinned_post_ids) ? body.pinned_post_ids : [];
                    });
                }).catch(() => []);
                pinsByTopic.set(topic.id, request);
            }
            state.pins = await request;
            if (currentTree() !== state || !knownPins(state).length) return;
            const anchor = captureAnchor(state);
            join(() => {
                for (const batch of state.batches) {
                    batch.view.setProperties({
                        pinnedPostIds: knownPins(state),
                        rootNodes: sortedBatchRoots(state, batch.roots, batch.view.sort),
                    });
                }
                scheduleRunLoop('afterRender', () => restoreAnchor(state, anchor));
            });
        }

        function sortedBatchRoots(state, roots, sort) {
            const ordered = sortedRoots(roots, sort);
            const pins = knownPins(state);
            if (!pins.length) return ordered;
            const pinned = new Set(pins.map(String));
            return [...ordered].sort((a, b) => Number(pinned.has(String(b.post.id))) - Number(pinned.has(String(a.post.id))));
        }

        function mountBatch(state, posts) {
            const { nodes, roots, opPost, fetchedChildrenCache } = makeBatch(state, posts);
            const first = posts[0].post_number;
            const last = posts.at(-1).post_number;
            const section = document.createElement('section');
            section.className = 'ld-tree-batch';
            section.dataset.ldBatch = first;
            const range = first === last ? '第 ' + first + ' 楼' : '第 ' + first + '–' + last + ' 楼';
            section.setAttribute('aria-label', range);
            const primary = state.views.length === 0;
            if (!primary) {
                const divider = document.createElement('div');
                divider.className = 'ld-tree-divider';
                divider.textContent = range;
                section.append(divider);
            }
            state.tail.before(section);

            const batch = { first, last, section, posts, roots, view: null };
            let view;
            const changeSort = sort => {
                if (!sortModes.includes(sort) || view.sort === sort) return;
                const anchor = captureAnchor(state);
                join(() => {
                    view.setProperties({ sort, effectiveSort: sort, rootNodes: sortedBatchRoots(state, batch.roots, sort) });
                    scheduleRunLoop('afterRender', () => restoreAnchor(state, anchor));
                });
            };
            try {
                join(() => {
                    view = owner.factoryFor(viewName).create({
                        BatchView, topicController: controller, topic: state.topic, primary, opPost,
                        rootNodes: sortedBatchRoots(state, roots, 'old'), expansionState: new Map(),
                        fetchedChildrenCache, pinnedPostIds: knownPins(state),
                        sort: 'old', effectiveSort: 'old', changeSort,
                        scrollToFloor: floor => {
                            const target = findFloor(state, floor);
                            if (target && !state.jumping) onTarget(target);
                        },
                        captureAnchor: () => captureAnchor(state),
                        restoreAnchor: anchor => restoreAnchor(state, anchor),
                        ...topicActions,
                    });
                    view.appendTo(section);
                });
                if (!section.querySelector('.nested-view__controls .nested-sort-selector')
                    || section.querySelectorAll(articleSelector).length !== posts.length) {
                    throw new Error('原生树形视图没有完整显示本批楼层');
                }
            } catch (error) {
                if (view) join(() => view.destroy());
                section.remove();
                throw error;
            }

            batch.view = view;
            state.batches.push(batch);
            state.views.push(view);
            rememberNodes(state, nodes);
        }

        function updateBranchLinks(state, article, floorLabel) {
            const floor = Number(article.dataset.postNumber);
            const parent = state.outsideParents.get(floor);
            const previous = floorLabel.nextElementSibling;
            if (previous?.classList.contains('ld-tree-thread-links')) {
                if (Number(previous.dataset.parentFloor) === parent) return;
                previous.remove();
            }
            if (!parent) return;

            const links = document.createElement('span');
            links.className = 'ld-tree-thread-links';
            links.dataset.parentFloor = parent;
            const link = document.createElement('a');
            link.className = 'ld-tree-parent';
            link.href = state.topic.urlForPostNumber(parent);
            link.textContent = '接续第 ' + parent + ' 楼';
            const threadUrl = new URL(link.href, location.href);
            threadUrl.searchParams.set('context', '0');
            threadUrl.hash = 'ld-tree-thread-' + parent;
            const thread = document.createElement('a');
            thread.className = 'ld-tree-parent';
            thread.href = threadUrl.href;
            thread.target = '_blank';
            thread.rel = 'noopener';
            thread.textContent = '查看回复串';
            links.append(link, thread);
            floorLabel.after(links);
        }

        function rebuildBatch(state, batch, posts) {
            batch.section.querySelector('.nested-view__mobile-focus-back')?.click();
            for (const post of batch.posts) {
                const floor = post.post_number;
                state.posts.delete(floor);
                state.parents.delete(floor);
                state.outsideParents.delete(floor);
            }
            batch.posts = posts;
            if (!posts.length) {
                batch.view.destroy();
                batch.section.remove();
                state.views.splice(state.views.indexOf(batch.view), 1);
                state.batches.splice(state.batches.indexOf(batch), 1);
                return;
            }
            const { roots, opPost, fetchedChildrenCache, nodes } = makeBatch(state, posts);
            // The native child-list component keeps its own hydrated list.
            batch.revision = (batch.revision ?? 0) + 1;
            for (const root of roots) root._renderKey = root.post.id + ':' + batch.revision;
            batch.roots = roots;
            rememberNodes(state, nodes);
            batch.view.setProperties({
                opPost, fetchedChildrenCache, pinnedPostIds: knownPins(state),
                rootNodes: sortedBatchRoots(state, roots, batch.view.sort),
            });
            scheduleRunLoop('afterRender', () => {
                if (active !== state || !batch.section.isConnected) return;
                for (const article of batch.section.querySelectorAll(articleSelector)) {
                    const label = article.querySelector('.ld-tree-floor');
                    if (label) updateBranchLinks(state, article, label);
                }
            });
        }

        async function syncStream(state) {
            if (state.reconciling || state.loading || state.jumping) return;
            const currentIds = state.stream.stream;
            if (currentIds.length === state.streamSnapshot.length
                && currentIds.every((id, index) => id === state.streamSnapshot[index])) return;
            const ids = currentIds.slice();
            state.reconciling = true;
            try {
                const membership = new Set(ids);
                const past = new Set(state.streamSnapshot);
                const startIndex = ids.findIndex(id => state.handledIds.has(id));
                const lastIndex = ids.findLastIndex(id => state.handledIds.has(id));
                const inserted = startIndex < 0 ? [] : ids.slice(startIndex, lastIndex + 1)
                    .filter(id => id > 0 && !past.has(id));
                const recovered = await loadPosts(state, inserted);
                if (currentTree() !== state) return;
                const incoming = new Map();
                for (const post of recovered) {
                    const batch = state.batches.find(part => post.post_number <= part.last);
                    if (batch && post.post_number >= state.batches[0].first) {
                        if (!incoming.has(batch)) incoming.set(batch, []);
                        incoming.get(batch).push(post);
                        state.handledIds.add(post.id);
                    }
                }
                const removedFloors = new Set([...state.posts.values()]
                    .filter(post => !membership.has(post.id)).map(post => post.post_number));
                const anchor = captureAnchor(state, removedFloors);
                join(() => {
                    for (const batch of [...state.batches]) {
                        const retained = batch.posts.filter(post => membership.has(post.id));
                        const added = incoming.get(batch) ?? [];
                        if (!added.length && retained.length === batch.posts.length) continue;
                        rebuildBatch(state, batch, [...retained, ...added].sort((a, b) => a.post_number - b.post_number));
                    }
                    const first = state.batches[0];
                    first?.view.set('primary', true);
                    first?.section.querySelector('.ld-tree-divider')?.remove();
                    scheduleRunLoop('afterRender', () => restoreAnchor(state, anchor));
                });
                state.streamSnapshot = ids;
                if (!state.batches.length) {
                    failedNative = state.native;
                    stop();
                }
            } catch (error) {
                console.warn('LINUX DO 树形同步失败', error);
            } finally {
                state.reconciling = false;
                state.checkTail?.();
            }
        }

        function observeReading(state) {
            const observed = new WeakSet();
            const times = new Map();
            let lastTimeMinute = -1;
            let articles = null;
            let progressTimer = null;
            let currentArticle = null;

            const tracksTopic = () => String(screen._topicId) === String(state.topic.id);
            const activeTree = () => active === state && controller.model === state.topic
                && state.host.isConnected && !state.host.hidden;
            const setOnscreen = screen.setOnscreen;
            const originalMethod = Object.getOwnPropertyDescriptor(screen, 'setOnscreen');

            // The hidden linear stream must not overwrite the tree's visible posts.
            const filterLinearStream = function (onscreen, readOnscreen) {
                if (!activeTree() || !tracksTopic()) {
                    return setOnscreen.call(this, onscreen, readOnscreen);
                }
            };
            const publish = (onscreen, readOnscreen) => setOnscreen.call(screen, onscreen, readOnscreen);

            function updateProgress() {
                progressTimer = null;
                if (!activeTree()) return;

                articles ??= [...state.host.querySelectorAll(articleSelector)]
                    .filter(article => article.getClientRects().length > 0);
                const top = Math.max(0, document.querySelector('.d-header-wrap')?.getBoundingClientRect().bottom ?? 0);
                const bottom = window.innerHeight;
                let first = 0;
                let end = articles.length;
                // Post articles are laid out in DOM order, including reordered branches.
                while (first < end) {
                    const middle = (first + end) >> 1;
                    if (articles[middle].getBoundingClientRect().bottom <= top) first = middle + 1;
                    else end = middle;
                }

                const visible = [];
                for (let index = first; index < articles.length; index++) {
                    const article = articles[index];
                    const rect = article.getBoundingClientRect();
                    if (rect.top >= bottom) break;
                    const post = state.posts.get(Number(article.dataset.postNumber));
                    if (post && rect.height > 0 && rect.bottom > top) visible.push({ article, rect, post });
                }

                if (tracksTopic()) {
                    publish(
                        visible.map(({ post }) => post.post_number),
                        visible.filter(({ post }) => post.read).map(({ post }) => post.post_number)
                    );
                }

                const current = visible[0];
                const atEnd = treeIsComplete(state) && reachedTreeTail(state, bottom);
                if (!current && !atEnd) return;
                join(() => {
                    if (current && currentArticle !== current.article) {
                        currentArticle = current.article;
                        // URL replacement during scrolling is not an explicit floor jump.
                        state.floor = current.post.post_number;
                        controller.currentPostChanged({ post: current.post });
                    }
                    if (atEnd) {
                        // The timeline reaches the footer without reporting unseen posts as read.
                        events.trigger('topic:current-post-scrolled', {
                            postIndex: state.stream.filteredPostsCount,
                            percent: 1,
                        });
                    } else {
                        const percent = Math.min(1, Math.max(0, (top - current.rect.top) / current.rect.height));
                        controller.currentPostScrolled({ percent });
                    }
                });
            }

            function queueProgress() {
                if (progressTimer === null) progressTimer = setTimeout(updateProgress, 45);
            }

            function watch(article) {
                articles = null;
                if (observed.has(article)) return;
                observed.add(article);
                decorateHighlights(state, article);
                const dateLink = article.querySelector('.nested-post__header a.post-date, .nested-view__op-row a.post-date');
                if (!dateLink) return;
                const time = addPostTime(dateLink, Date.now());
                if (time) times.set(article, time);
                if (article.querySelector('.ld-tree-floor')) return;
                const floor = Number(article.dataset.postNumber);
                const label = document.createElement('span');
                label.className = 'ld-tree-floor';
                label.textContent = '#' + floor;
                dateLink.after(label);
                if (article.matches('.nested-post__article')) updateBranchLinks(state, article, label);
            }

            function unwatch(article) {
                if (article.isConnected || !observed.delete(article)) return;
                articles = null;
                times.delete(article);
            }

            const changes = new MutationObserver(records => {
                for (const record of records) {
                    for (const node of record.removedNodes) {
                        if (!(node instanceof Element) || node.isConnected) continue;
                        if (node.matches(articleSelector)) unwatch(node);
                        node.querySelectorAll(articleSelector).forEach(unwatch);
                    }
                    for (const node of record.addedNodes) {
                        if (!(node instanceof Element)) continue;
                        if (node.matches(articleSelector)) watch(node);
                        node.querySelectorAll(articleSelector).forEach(watch);
                    }
                }
                if (articles === null) queueProgress();
            });
            const layout = new ResizeObserver(queueProgress);
            const resize = () => {
                articles = null;
                queueProgress();
            };
            const refreshClocks = setInterval(() => {
                if (!activeTree() || document.hidden || !document.hasFocus()) return;
                if (hasFilter(state.stream)) {
                    schedule();
                    return;
                }
                void syncStream(state);
                const lastId = state.stream.stream.at(-1);
                if (state.observedLastId !== lastId) {
                    state.observedLastId = lastId;
                    setTreeCompletion(state, null);
                    state.checkTail?.();
                }
                const now = Date.now();
                const currentMinute = Math.floor(now / minute);
                if (currentMinute === lastTimeMinute) return;
                lastTimeMinute = currentMinute;
                for (const time of times.values()) renderPostTime(time, now);
            }, 500);
            state.stopReading = () => {
                clearInterval(refreshClocks);
                clearTimeout(progressTimer);
                changes.disconnect();
                layout.disconnect();
                window.removeEventListener('scroll', queueProgress);
                window.removeEventListener('resize', resize);
                document.removeEventListener('visibilitychange', queueProgress);
                if (screen.setOnscreen === filterLinearStream) {
                    if (originalMethod) Object.defineProperty(screen, 'setOnscreen', originalMethod);
                    else delete screen.setOnscreen;
                }
                if (tracksTopic()) publish([], []);
            };

            screen.setOnscreen = filterLinearStream;
            changes.observe(state.host, { childList: true, subtree: true });
            layout.observe(state.host);
            window.addEventListener('scroll', queueProgress, { passive: true });
            window.addEventListener('resize', resize, { passive: true });
            document.addEventListener('visibilitychange', queueProgress);
            state.host.querySelectorAll(articleSelector).forEach(watch);
            state.queueProgress = queueProgress;
        }

        async function append(state) {
            if (active !== state || state.loading || state.reconciling || Date.now() < state.retryAfter) return;
            const ids = state.stream.stream;
            let index = ids.indexOf(state.last);
            if (index < 0) index = ids.findLastIndex(id => state.handledIds.has(id));
            if (index < 0) {
                failedNative = state.native;
                stop();
                return;
            }
            const requested = ids.slice(index + 1, index + 1 + nextLimit);
            if (!requested.length) {
                const lastId = ids.at(-1);
                if (lastId > 0) setTreeCompletion(state, lastId);
                return;
            }
            setTreeCompletion(state, null);

            state.loading = true;
            state.tail.textContent = '加载中…';
            try {
                const posts = await loadPosts(state, requested);
                if (active !== state) return;
                if (posts.length) mountBatch(state, posts);
                state.last = requested.at(-1);
                for (const id of requested) state.handledIds.add(id);
                state.tail.textContent = '';
                queueMicrotask(state.checkTail);
            } catch (error) {
                if (active !== state) return;
                state.retryAfter = Date.now() + 1500;
                state.tail.textContent = '续载失败，继续向下滚动可重试';
                console.warn('LINUX DO 树形测试续载失败', error);
            } finally {
                state.loading = false;
            }
        }

        function watchTail(state) {
            state.checkTail = () => {
                if (active !== state || !state.tail.isConnected) return;
                if (reachedTreeTail(state)) void append(state);
            };
            state.bottom = new IntersectionObserver(state.checkTail);
            state.bottom.observe(state.tail);
            window.addEventListener('scroll', state.checkTail, { passive: true });
            document.addEventListener('scroll', state.checkTail, { passive: true });
        }

        async function start(state, floor) {
            const { native, stream } = state;
            const ids = stream.stream;
            const target = stream.postForPostNumber(floor);
            const targetIndex = target ? ids.indexOf(target.id) : -1;
            const windowStart = ids.indexOf(stream.posts[0]?.id);
            const from = ids.length <= firstLimit || targetIndex < firstLimit ? 0 : Math.max(0, windowStart);
            const requested = ids.slice(from, from + firstLimit);
            const posts = await loadPosts(state, requested);
            if (active !== state || !native.isConnected || !posts.length) return;

            state.host = document.createElement('div');
            state.host.className = 'ld-tree-test';
            state.host.hidden = true;
            state.tail = document.createElement('div');
            state.tail.className = 'ld-tree-test-tail';
            state.tail.setAttribute('role', 'status');
            state.host.append(state.tail);
            native.before(state.host);

            mountBatch(state, posts);
            const targetArticle = findFloor(state, floor);
            if (!targetArticle) throw new Error('当前楼层不在首批原生树中');

            state.last = requested.at(-1);
            for (const id of requested) state.handledIds.add(id);
            state.streamSnapshot = stream.stream.slice();
            state.observedLastId = stream.stream.at(-1);
            native.classList.add('ld-tree-test-hide');
            state.host.hidden = false;
            bindTopicFooter(state);
            observeReading(state);
            watchTail(state);
            onTarget(targetArticle);
            state.checkTail();
            state.queueProgress();
            void loadPins(state);
        }

        async function activateNativeThread(request) {
            let lastError;
            const current = () => nativeThread === request && controller.model === request.topic;
            const displayed = () => document.querySelector('.nested-context-view [data-post-number="' + request.floor + '"]');
            for (let attempt = 0; attempt < 3; attempt++) {
                // Let the original topic transition and its address updates settle first.
                await new Promise(resolve => setTimeout(resolve, 350));
                if (!current() || displayed()) return;
                const name = router.currentRouteName;
                const topicRoute = name?.startsWith('topic.') && owner.lookup('route:' + name);
                if (!topicRoute) continue;
                try {
                    await join(() => {
                        request.topic.set('is_nested_view', true);
                        if (Number(topicRoute.paramsFor(name)?.nearPost) === request.floor) return topicRoute.refresh();
                        return router.transitionTo('topic.fromParamsNear', request.topic.slug, request.topic.id, request.floor, {
                            queryParams: { context: 0, sort: 'old' },
                        });
                    });
                } catch (error) {
                    lastError = error;
                }
                if (displayed()) return;
            }
            if (current()) {
                request.topic.set('is_nested_view', request.original);
                console.warn('LINUX DO 原生回复串打开失败', lastError);
            }
        }

        function nativeThreadRequested(topic, here) {
            if (nativeThread && (nativeThread.topic !== topic || !new URL(location.href).searchParams.has('context'))) {
                const previous = nativeThread;
                nativeThread = null;
                previous.topic.set('is_nested_view', previous.original);
            }
            if (nativeThread) return true;
            const requested = /^#ld-tree-thread(?:-(\d+))?$/.exec(location.hash);
            if (!requested || !here || Number(topic?.id) !== here.topicId) return false;
            const floor = Number(requested[1]) || here.floor;
            if (!floor) return false;
            nativeThread = { topic, original: topic.is_nested_view, floor };
            void activateNativeThread(nativeThread);
            return true;
        }

        function sync() {
            pending = false;
            const here = route();
            const topic = controller.model;
            if (nativeThreadRequested(topic, here)) {
                stop();
                return;
            }
            const native = document.querySelector(nativeSelector);
            const stream = topic?.postStream;
            if (!here || !native || Number(topic?.id) !== here.topicId
                || topic.archetype !== 'regular' || stream?.isMegaTopic || hasFilter(stream)
                || !stream?.posts?.length || !stream?.stream?.length
                || document.getElementById('ldr-native-tree-toolbar')) {
                stop();
                return;
            }
            if (native === failedNative) return;

            const floor = here.floor || Number(topic.currentPost) || 1;
            if (active?.topic === topic && active.native === native) {
                if (active.jumping) return;
                if (active.floor === floor || !active.views.length) return;
                const target = findFloor(active, floor);
                if (target) {
                    active.floor = floor;
                    onTarget(target);
                    active.queueProgress?.();
                    return;
                }
            }

            beginTree(topic, native, stream, floor);
        }

        function beginTree(topic, native, stream, floor) {
            stop();
            const state = {
                topic, native, stream, floor, retryAfter: 0, views: [],
                completedId: null, handledIds: new Set(), batches: [], streamSnapshot: [],
                posts: new Map(), parents: new Map(), outsideParents: new Map(),
            };
            active = state;
            state.ready = start(state, floor).catch(error => {
                if (active !== state) return;
                failedNative = native;
                stop();
                console.warn('LINUX DO 树形测试已恢复原生正文', error);
            });
            return state;
        }

        function schedule() {
            if (pending) return;
            pending = true;
            queueMicrotask(sync);
        }

        // The original navigation and selection services still own their user actions.
        const nativeJump = discourseUrl.jumpToPost;
        discourseUrl.jumpToPost = function (floor, options) {
            const state = currentTree();
            if (!state) return nativeJump.call(this, floor, options);
            requestJump(state, floor, options, () => nativeJump.call(this, floor, options));
        };

        const nativeNavigate = discourseUrl.navigatedToPost;
        discourseUrl.navigatedToPost = function (oldPath, path, options = {}) {
            const state = currentTree();
            if (state) {
                const address = new URL(path, location.href);
                const destination = route(address.pathname);
                const floor = destination?.floor || Number(/^#post_(\d+)$/.exec(address.hash)?.[1]);
                if (address.origin === location.origin && destination?.topicId === Number(state.topic.id)
                    && floor > 0 && !hasUrlFilter(address.href)) {
                    this.replaceState(path);
                    const anchor = options.anchor ?? address.hash.slice(1);
                    requestJump(state, floor, { ...options, anchor }, () => nativeNavigate.call(this, oldPath, path, options));
                    return true;
                }
            }
            return nativeNavigate.call(this, oldPath, path, options);
        };

        const nativeJumpBottom = controller.jumpBottom;
        Object.defineProperty(controller, 'jumpBottom', { configurable: true, writable: true, value: function (...args) {
            const state = currentTree();
            if (!state) return nativeJumpBottom.apply(this, args);
            return discourseUrl.routeTo(state.topic.urlForPostNumber(state.topic.highest_post_number), { keepFilter: true });
        } });
        join(() => controller.notifyPropertyChange('jumpBottom'));

        if (typeof keyboard._moveAmongNestedPosts !== 'function') {
            const findArticles = keyboard._findArticles;
            keyboard._findArticles = function (...args) {
                const state = currentTree();
                return state ? state.host.querySelectorAll(articleSelector) : findArticles.apply(this, args);
            };
        }

        events.on('keyboard:move-selection', null, ({ selectedArticle, articles }) => {
            const state = currentTree();
            if (state && selectedArticle && state.host.contains(selectedArticle) && selectedArticle === articles?.at(-1)) void append(state);
        });

        events.on('post:highlight', null, (floor, options = {}) => {
            const state = currentTree();
            const article = state && visibleNode(state, floor);
            if (article) decorateHighlights(state, article, options.highlightQuote);
        });

        events.on('composer:edited-post', null, () => {
            const state = currentTree();
            if (!state) return;
            scheduleRunLoop('afterRender', () => {
                for (const article of state.host.querySelectorAll(articleSelector)) {
                    const cooked = article.querySelector('.cooked');
                    const previous = cooked && decorated.get(cooked);
                    if (previous && !previous.searchMarks?.some(mark => mark.isConnected) && !previous.quoted?.isConnected) {
                        decorated.delete(cooked);
                    }
                    decorateHighlights(state, article);
                }
            });
        });

        events.on('composer:created-post', null, ({ postId } = {}) => {
            const state = currentTree();
            if (!state || !(Number(postId) > 0)) return;
            void (async () => {
                const post = state.stream.findLoadedPost(postId) ?? (await loadPosts(state, [postId]))[0];
                if (currentTree() !== state || !post || Number(post.topic_id ?? post.topic?.id) !== Number(state.topic.id)) return;
                if (!state.stream.stream.includes(post.id)) {
                    await state.stream.triggerNewPostsInStream([post.id], { background: true });
                }
                if (currentTree() !== state) return;
                const here = state.stream.stream.indexOf(state.last);
                const target = state.stream.stream.indexOf(post.id);
                if (here >= 0 && target > here && target - here <= nextLimit) await append(state);
                if (currentTree() === state) discourseUrl.routeTo(state.topic.urlForPostNumber(post.post_number));
            })().catch(error => console.warn('LINUX DO 树形新回复定位失败', error));
        });

        events.on('page:topic-loaded', null, schedule);
        router.on('routeDidChange', schedule);
        document.addEventListener('discourse:navigation-complete', schedule);
        page.addEventListener('popstate', schedule);
        const outlet = document.getElementById('main-outlet') || document.body;
        new MutationObserver(records => {
            if (active?.host?.isConnected && active.native.isConnected) return;
            if (records.some(record => [...record.addedNodes, ...record.removedNodes]
                .some(node => node instanceof Element && (node.matches('.post-stream') || node.querySelector('.post-stream'))))) {
                schedule();
            }
        }).observe(outlet, { childList: true, subtree: true });
        schedule();
    }

    function waitForBoot(attempt = 0) {
        boot();
        if (!installed && attempt < 48) setTimeout(() => waitForBoot(attempt + 1), 250);
    }

    document.addEventListener('discourse:navigation-complete', boot);
    waitForBoot();
})();
