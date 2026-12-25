// ==UserScript==
// @name         LINUX DO 帖内优化
// @namespace    http://tampermonkey.net/
// @version      202612.3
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
    const retryDelays = [350, 1200];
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
    let installing = false;
    let bootFailure;

    function nativeBatchTemplate(template, createTemplateFactory, BatchSort) {
        const { block, scope, isStrictMode } = template?.()?.parsedLayout ?? {};
        if (!Array.isArray(block?.[0])) throw new Error('无法读取原生树形模板布局');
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
        if (!match || start !== -1 || elements.length || typeof scope !== 'function' || !scope()?.NestedSortSelector) {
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
        if (installed || installing || !load?.has?.('discourse/lib/url')) return;
        const undo = [];
        installing = true;
        try {
            const discourseUrl = load('discourse/lib/url').default;
            const controller = discourseUrl?.container?.lookup('controller:topic');
            if (!controller) return;
            install(load, controller, discourseUrl, cleanup => undo.push(cleanup));
            document.removeEventListener('discourse:navigation-complete', boot);
            installed = true;
        } catch (error) {
            for (const cleanup of undo.reverse()) cleanUp(cleanup);
            const reason = error?.message ?? String(error);
            if (bootFailure !== reason) console.warn('LINUX DO 树形初始化失败，保留原生正文', error);
            bootFailure = reason;
        } finally {
            installing = false;
        }
    }

    function requireMethods(label, target, ...names) {
        const missing = names.find(name => typeof target?.[name] !== 'function');
        if (missing) throw new Error(label + ' 缺少 ' + missing);
    }

    function cleanUp(action) {
        try {
            action?.();
        } catch (error) {
            console.warn('LINUX DO 树形清理失败', error);
        }
    }

    function replaceMethod(target, key, method) {
        const original = Object.getOwnPropertyDescriptor(target, key);
        Object.defineProperty(target, key, {
            configurable: original?.configurable ?? true,
            writable: true, enumerable: original?.enumerable ?? false, value: method,
        });
        return () => {
            if (Object.getOwnPropertyDescriptor(target, key)?.value !== method) return;
            if (original) Object.defineProperty(target, key, original);
            else delete target[key];
        };
    }

    function protectToc(owner, currentTree) {
        const undo = [];
        const restore = () => {
            for (const action of undo.splice(0).reverse()) cleanUp(action);
        };
        try {
            const toc = owner.lookup('service:toc-processor');
            const marker = Symbol.for('ld-native-tree-batch.toc');
            const { getCurrentPost: getPost, checkPostforTOC: check, shouldDisplayToc: shouldDisplay } = toc ?? {};
            if ([getPost, check, shouldDisplay].some(method => typeof method !== 'function' || method[marker])) return;

            const treeFor = topic => {
                const name = toc.router?.currentRouteName;
                if (typeof name === 'string' && name.includes('docs')) return null;
                const state = currentTree();
                return state && state.topic === topic ? state : null;
            };
            const wrap = (name, method) => {
                method[marker] = true;
                undo.push(replaceMethod(toc, name, method));
            };

            let checking = null;
            wrap('getCurrentPost', function (...args) {
                const original = getPost.apply(this, args);
                if (this !== toc) return original;
                const [topic] = args;
                const state = original == null ? treeFor(topic) : null;
                const floor = state && topic.currentPost;
                const cached = typeof floor === 'number' || typeof floor === 'string' ? state.posts.get(Number(floor)) : undefined;
                const post = original ?? cached;
                if (checking && checking.topic === topic) checking.missing = post == null;
                return post ?? original;
            });
            wrap('checkPostforTOC', function (...args) {
                const [topic] = args;
                const previous = checking;
                checking = this === toc && treeFor(topic) ? { topic, missing: false } : null;
                try {
                    return check.apply(this, args);
                } finally {
                    checking = previous;
                }
            });
            wrap('shouldDisplayToc', function (...args) {
                // Use DiscoTOC's normal no-TOC path when neither source has this floor.
                if (this === toc && args[0] == null && checking?.missing && treeFor(checking.topic)) return false;
                return shouldDisplay.apply(this, args);
            });
            return restore;
        } catch (error) {
            restore();
            console.warn('LINUX DO 未能启用树形目录兼容，保留原生目录', error);
        }
    }

    function skipEmptyTopicTimers(backburner, isManaged) {
        const scheduleExpired = backburner?._scheduleExpiredTimers;
        if (typeof scheduleExpired !== 'function') return;

        return replaceMethod(backburner, '_scheduleExpiredTimers', function (...args) {
            // An empty callback makes Backburner abort before draining any later timers.
            // Match its six-slot layout and the malformed timer observed on the topic page.
            const timers = this._timers;
            if (this === backburner && isManaged() && Array.isArray(timers) && timers.length % 6 === 0) {
                const now = this._platform?.now?.();
                for (let index = 0; index < timers.length && typeof timers[index] === 'number' && timers[index] <= now;) {
                    if (typeof timers[index + 1] === 'number' && timers[index + 2] === undefined
                        && timers[index + 3] === undefined && Array.isArray(timers[index + 4])) {
                        timers.splice(index, 6);
                    } else {
                        index += 6;
                    }
                }
            }
            return scheduleExpired.apply(this, args);
        });
    }

    function install(load, controller, discourseUrl, onCleanup) {
        const owner = load('@ember/application').getOwner(controller);
        requireMethods('Ember 容器', owner, 'lookup', 'register', 'unregister', 'factoryFor');
        const { default: Classic, getComponentTemplate, setComponentTemplate } = load('@ember/component');
        const Glimmer = load('@glimmer/component').default;
        const EmberObject = load('@ember/object').default;
        const { readOnly } = load('@ember/object/computed');
        const NativeView = load('discourse/components/nested').default;
        const NativeSort = load('discourse/components/nested/sort-selector').default;
        const { createTemplateFactory } = load('@ember/template-factory');
        const { modifier } = load('ember-modifier');
        const { join, schedule: scheduleRunLoop, _backburner } = load('@ember/runloop');
        const screen = owner.lookup('service:screen-track');
        const events = owner.lookup('service:app-events');
        const site = owner.lookup('service:site');
        const user = owner.lookup('service:current-user');
        const keyboard = owner.lookup('service:keyboard-shortcuts');
        const router = owner.lookup('service:router');
        const search = owner.lookup('service:search');
        const searchHighlight = load('discourse/lib/highlight-search').default;
        const { highlightQuote } = load('discourse/lib/quote');
        requireMethods('帖子导航', discourseUrl, 'jumpToPost', 'navigatedToPost', 'replaceState', 'routeTo');
        requireMethods('帖子控制器', controller, 'replyToPost', 'jumpBottom', 'notifyPropertyChange',
            'currentPostChanged', 'currentPostScrolled');
        requireMethods('阅读跟踪', screen, 'setOnscreen');
        requireMethods('站点事件', events, 'on', 'off', 'trigger');
        requireMethods('站点路由', router, 'on', 'off', 'transitionTo');
        requireMethods('键盘导航', keyboard,
            typeof keyboard?._moveAmongNestedPosts === 'function' ? '_moveAmongNestedPosts' : '_findArticles');
        if (!site?.siteSettings || typeof searchHighlight !== 'function' || typeof highlightQuote !== 'function') {
            throw new Error('站点设置或原生高亮组件不可用');
        }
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
        if (owner.hasRegistration?.(viewName)) throw new Error('树形组件已注册');
        owner.register(viewName, Wrapper);
        onCleanup(() => owner.unregister(viewName));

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
        onCleanup(() => style.remove());

        let active = null;
        let pending = false;
        let disposed = false;
        let failedTree = null;
        let jumpSequence = 0;
        let nativeThread = null;
        let failedThreadAddress = null;
        onCleanup(() => {
            disposed = true;
            stop();
            releaseNativeThread(nativeThread);
        });

        const onEvent = (name, handler) => {
            events.on(name, null, handler);
            onCleanup(() => events.off(name, null, handler));
        };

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

        function ownsTree(state) {
            return active === state && controller.model === state.topic && state.native.isConnected
                && state.topic.postStream === state.stream && (!state.host || state.host.isConnected)
                && route()?.topicId === Number(state.topic.id) && !hasFilter(state.stream)
                && !document.getElementById('ldr-native-tree-toolbar');
        }

        function currentTree() {
            return active?.host?.isConnected && !active.host.hidden && ownsTree(active) ? active : null;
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

        function beginJump(destination = location.pathname) {
            const source = location.pathname;
            return {
                generation: ++jumpSequence,
                atAddress: () => location.pathname === source || location.pathname === destination,
            };
        }

        function jumpRequested(state, request) {
            return request.generation === jumpSequence && request.atAddress() && controller.model === state.topic
                && state.topic.postStream === state.stream && !hasFilter(state.stream);
        }

        async function jumpToTree(state, floor, options, request) {
            const number = Number(floor);
            if (!Number.isInteger(number) || number < 1) return false;
            state.jumping = request.generation;
            state.jumpAddress = request.atAddress;
            const stillRequested = () => jumpRequested(state, request) && (!active || active === state);
            try {
                let article = visibleNode(state, number);
                if (!article && state.posts.has(number)) article = expandPath(state, number);
                if (!article && !state.posts.has(number)) {
                    let target = state.stream.postForPostNumber(number);
                    if (!target) {
                        await state.stream.refresh({ nearPost: number, refreshInPlace: true });
                        if (!stillRequested()) return true;
                        const nearest = state.stream.closestPostNumberFor(number);
                        target = state.stream.postForPostNumber(nearest);
                    }
                    if (target && ownsTree(state)) {
                        state = beginTree(state.topic, state.native, state.stream, target.post_number, request);
                        const ready = await state.ready;
                        if (!stillRequested()) return true;
                        if (!ready) return false;
                        article = visibleNode(state, target.post_number);
                    }
                }
                if (!stillRequested()) return true;
                if (!article || !ownsTree(state)) return false;
                goToArticle(state, article, options);
                return true;
            } catch (error) {
                if (!stillRequested()) return true;
                throw error;
            } finally {
                if (state.jumping === request.generation) {
                    state.jumping = null;
                    state.queueProgress?.();
                }
            }
        }

        function requestJump(state, floor, opts, fallback, request = beginJump()) {
            const result = jumpToTree(state, floor, opts ?? {}, request);
            const useNative = error => {
                if (!jumpRequested(state, request)) return;
                if (active?.topic === state.topic) {
                    fallbackTree(active, '定位', error ?? new Error('树中找不到指定楼层'), false);
                }
                return fallback?.();
            };
            void result.then(done => { if (!done) return useNative(); }, useNative)
                .catch(error => console.warn('LINUX DO 原生定位失败', error));
        }
        function reachedTreeTail(state, viewportHeight = window.innerHeight) {
            return state.tail.isConnected && state.tail.getBoundingClientRect().top <= viewportHeight + 2;
        }

        function treeIsComplete(state) {
            const ids = state.stream.stream;
            return state.completedId !== null && state.completedId === ids.at(-1) && sameIds(ids, state.streamSnapshot);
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
            // Do not let a failing native service or view teardown leave the topic hidden.
            cleanUp(() => old.native.classList.remove('ld-tree-test-hide'));
            if (old.host) old.host.hidden = true;
            cleanUp(old.cancelRetry);
            cleanUp(old.restoreFooter);
            cleanUp(old.stopReading);
            cleanUp(old.stopTail);
            for (const view of old.views) cleanUp(() => join(() => view.destroy()));
            cleanUp(() => old.host?.remove());
            cleanUp(old.restoreToc);
            cleanUp(old.restoreTimers);
        }

        function fallbackTree(state, stage, error, preservePosition = true) {
            if (active !== state) return;
            const visible = state.host?.isConnected && !state.host.hidden && ownsTree(state);
            failedTree = { native: state.native, stream: state.stream, floor: route()?.floor || state.floor,
                retryAfter: Date.now() + 5000 };
            stop();
            console.warn('LINUX DO 树形' + stage + '失败，已恢复原生正文', error);
            if (preservePosition && visible && !state.jumping) {
                const article = state.native.querySelector('[data-post-number="' + state.floor + '"]');
                if (article?.getClientRects().length) {
                    cleanUp(() => onTarget(article));
                } else {
                    void jumpInNative(state, state.floor).catch(cause => console.warn('LINUX DO 无法恢复原生阅读位置', cause));
                }
            }
        }

        async function loadPosts(state, ids) {
            const loaded = new Map();
            for (let offset = 0; offset < ids.length; offset += 20) {
                if (!ownsTree(state)) return [];
                const posts = await state.stream.findPostsByIds(ids.slice(offset, offset + 20));
                for (const post of posts) loaded.set(post.id, post);
            }
            return ids.map(id => loaded.get(id)).filter(Boolean);
        }

        function sameIds(left, right) {
            return left.length === right.length && left.every((id, index) => id === right[index]);
        }

        async function loadCompletePosts(state, requested) {
            const posts = await loadPosts(state, requested);
            if (!ownsTree(state)) return null;
            if (posts.length !== requested.length) {
                throw new Error('帖子返回不完整（' + posts.length + '/' + requested.length + '）');
            }
            return posts;
        }

        async function retryData(state, load, commit) {
            for (let attempt = 0; ownsTree(state); attempt++) {
                let result;
                try {
                    result = await load();
                    if (!result || !ownsTree(state)) return false;
                    if (!sameIds(result.snapshot, state.stream.stream)) throw new Error('加载期间帖子列表已变化');
                } catch (error) {
                    if (!ownsTree(state)) return false;
                    if (attempt === retryDelays.length) throw error;
                    if (state.tail) state.tail.textContent = '加载失败，正在重试…';
                    await new Promise(resolve => {
                        const timer = setTimeout(resolve, retryDelays[attempt]);
                        state.cancelRetry = () => { clearTimeout(timer); resolve(); };
                    });
                    state.cancelRetry = null;
                    continue;
                }
                // Commit against the same stream that was requested, without another await.
                return commit(result);
            }
            return false;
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
                if (view) cleanUp(() => join(() => view.destroy()));
                cleanUp(() => section.remove());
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
            if (sameIds(state.stream.stream, state.streamSnapshot)) return;
            state.reconciling = true;
            try {
                await retryData(state, async () => {
                    const snapshot = state.stream.stream.slice();
                    const startIndex = state.fromStart ? 0 : snapshot.findIndex(id => state.handledIds.has(id));
                    const lastIndex = snapshot.findLastIndex(id => state.handledIds.has(id));
                    const inserted = startIndex < 0 ? [] : snapshot.slice(startIndex, lastIndex + 1)
                        .filter(id => id > 0 && !state.handledIds.has(id));
                    const recovered = await loadCompletePosts(state, inserted);
                    return recovered && { snapshot, recovered };
                }, ({ snapshot, recovered }) => {
                    const membership = new Set(snapshot);
                    const incoming = new Map();
                    for (const post of recovered) {
                        const batch = state.batches.find(part => post.post_number <= part.last) ?? state.batches.at(-1);
                        if (!incoming.has(batch)) incoming.set(batch, []);
                        incoming.get(batch).push(post);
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
                    if (!state.batches.length) throw new Error('帖子列表不再包含已显示的楼层');
                    const wasComplete = treeIsComplete(state);
                    state.streamSnapshot = snapshot;
                    if (treeIsComplete(state) !== wasComplete) join(() => controller.notifyPropertyChange('loadedAllPosts'));
                    for (const id of state.handledIds) {
                        if (!membership.has(id)) state.handledIds.delete(id);
                    }
                    for (const post of recovered) state.handledIds.add(post.id);
                });
            } catch (error) {
                fallbackTree(state, '同步', error);
            } finally {
                state.reconciling = false;
                state.tail.textContent = '';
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
            const activeTree = () => ownsTree(state) && state.host.isConnected && !state.host.hidden;
            const setOnscreen = screen.setOnscreen;

            // The hidden linear stream must not overwrite the tree's visible posts.
            const filterLinearStream = function (onscreen, readOnscreen) {
                if (!activeTree() || !tracksTopic()) {
                    return setOnscreen.call(this, onscreen, readOnscreen);
                }
            };
            const publish = (onscreen, readOnscreen) => setOnscreen.call(screen, onscreen, readOnscreen);

            function updateProgress() {
                progressTimer = null;
                if (!activeTree() || state.jumping) return;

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
                if (active !== state || document.hidden || !document.hasFocus()) return;
                if (!activeTree()) {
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
            let restoreOnscreen;
            state.stopReading = () => {
                clearInterval(refreshClocks);
                clearTimeout(progressTimer);
                changes.disconnect();
                layout.disconnect();
                window.removeEventListener('scroll', queueProgress);
                window.removeEventListener('resize', resize);
                document.removeEventListener('visibilitychange', queueProgress);
                cleanUp(restoreOnscreen);
                if (tracksTopic()) publish([], []);
            };

            restoreOnscreen = replaceMethod(screen, 'setOnscreen', filterLinearStream);
            changes.observe(state.host, { childList: true, subtree: true });
            layout.observe(state.host);
            window.addEventListener('scroll', queueProgress, { passive: true });
            window.addEventListener('resize', resize, { passive: true });
            document.addEventListener('visibilitychange', queueProgress);
            state.host.querySelectorAll(articleSelector).forEach(watch);
            state.queueProgress = queueProgress;
        }

        async function append(state) {
            if (currentTree() !== state || state.loading || state.reconciling) return;
            const lastId = state.stream.stream.at(-1);
            if (lastId > 0 && lastId === state.last) {
                setTreeCompletion(state, lastId);
                return;
            }
            state.loading = true;
            state.tail.textContent = '加载中…';
            let appended = false;
            try {
                await retryData(state, async () => {
                    const snapshot = state.stream.stream.slice();
                    const ids = snapshot.filter(id => id > 0);
                    let index = ids.indexOf(state.last);
                    if (index < 0) index = ids.findLastIndex(id => state.handledIds.has(id));
                    if (index < 0) throw new Error('续载前找不到已显示的楼层');
                    const requested = ids.slice(index + 1).filter(id => !state.handledIds.has(id)).slice(0, nextLimit);
                    const posts = await loadCompletePosts(state, requested);
                    return posts && { snapshot, posts };
                }, ({ snapshot, posts }) => {
                    if (!posts.length) {
                        const end = snapshot.at(-1);
                        if (end > 0) setTreeCompletion(state, end);
                        return;
                    }
                    setTreeCompletion(state, null);
                    mountBatch(state, posts);
                    state.last = posts.at(-1).id;
                    for (const post of posts) state.handledIds.add(post.id);
                    appended = true;
                });
            } catch (error) {
                fallbackTree(state, '续载', error);
            } finally {
                state.loading = false;
                state.tail.textContent = '';
                if (appended) queueMicrotask(() => state.checkTail?.());
            }
        }

        function watchTail(state) {
            state.checkTail = () => {
                if (currentTree() !== state || !state.tail.isConnected) return;
                if (reachedTreeTail(state)) void append(state);
            };
            const bottom = new IntersectionObserver(state.checkTail);
            state.stopTail = () => {
                bottom.disconnect();
                window.removeEventListener('scroll', state.checkTail);
                document.removeEventListener('scroll', state.checkTail);
            };
            bottom.observe(state.tail);
            window.addEventListener('scroll', state.checkTail, { passive: true });
            document.addEventListener('scroll', state.checkTail, { passive: true });
        }

        async function start(state, floor) {
            const { native, stream } = state;
            let refreshed = false;
            return retryData(state, async () => {
                let snapshot = stream.stream.slice();
                let ids = snapshot.filter(id => id > 0);
                let targetIndex = ids.indexOf(stream.postForPostNumber(floor)?.id);
                if (targetIndex < 0 && floor > firstLimit && ids.length > firstLimit && !refreshed) {
                    await stream.refresh({ nearPost: floor, refreshInPlace: true });
                    if (!ownsTree(state)) return null;
                    snapshot = stream.stream.slice();
                    ids = snapshot.filter(id => id > 0);
                    targetIndex = ids.indexOf(stream.postForPostNumber(floor)?.id);
                    refreshed = targetIndex >= 0;
                }
                const windowStart = ids.indexOf(stream.posts[0]?.id);
                let from = 0;
                if (targetIndex >= firstLimit) {
                    from = windowStart >= 0 && windowStart <= targetIndex && targetIndex < windowStart + firstLimit
                        ? windowStart : Math.min(targetIndex - Math.floor(firstLimit / 2), ids.length - firstLimit);
                }
                const posts = await loadCompletePosts(state, ids.slice(from, from + firstLimit));
                if (!posts) return null;
                if (!posts.some(post => post.post_number === floor)) throw new Error('首批数据不包含第 ' + floor + ' 楼');
                return { snapshot, posts, from };
            }, ({ snapshot, posts, from }) => {
                if (state.jumping && (state.jumping !== jumpSequence || !state.jumpAddress())) return false;
                state.host = document.createElement('div');
                state.host.className = 'ld-tree-test';
                state.host.hidden = true;
                state.tail = document.createElement('div');
                state.tail.className = 'ld-tree-test-tail';
                state.tail.setAttribute('role', 'status');
                state.host.append(state.tail);
                native.before(state.host);

                state.restoreTimers = skipEmptyTopicTimers(_backburner, () => ownsTree(state));
                mountBatch(state, posts);
                const targetArticle = findFloor(state, floor);
                if (!targetArticle) throw new Error('当前楼层不在首批原生树中');

                state.last = posts.at(-1).id;
                for (const post of posts) state.handledIds.add(post.id);
                state.fromStart = from === 0;
                state.streamSnapshot = snapshot;
                state.observedLastId = snapshot.at(-1);
                bindTopicFooter(state);
                state.restoreToc = protectToc(owner, currentTree);
                observeReading(state);
                watchTail(state);
                native.classList.add('ld-tree-test-hide');
                state.host.hidden = false;
                onTarget(targetArticle);
                state.checkTail();
                state.queueProgress();
                void loadPins(state).catch(error => console.warn('LINUX DO 树形置顶信息加载失败', error));
                return true;
            });
        }

        async function activateNativeThread(request) {
            let lastError;
            const current = () => nativeThread === request && controller.model === request.topic
                && route()?.topicId === Number(request.topic.id)
                && (location.pathname === request.pathname || route()?.floor === request.floor);
            const displayed = () => document.querySelector('.nested-context-view [data-post-number="' + request.floor + '"]');
            for (let attempt = 0; attempt < 3; attempt++) {
                // Let the original topic transition and its address updates settle first.
                await new Promise(resolve => setTimeout(resolve, 350));
                if (!current()) {
                    releaseNativeThread(request);
                    return;
                }
                if (displayed()) return;
                const name = router.currentRouteName;
                const topicRoute = name?.startsWith('topic.') && owner.lookup('route:' + name);
                if (!topicRoute) continue;
                try {
                    await join(() => {
                        request.changed = true;
                        request.topic.set('is_nested_view', true);
                        if (Number(topicRoute.paramsFor?.(name)?.nearPost) === request.floor
                            && typeof topicRoute.refresh === 'function') return topicRoute.refresh();
                        return router.transitionTo('topic.fromParamsNear', request.topic.slug, request.topic.id, request.floor, {
                            queryParams: { context: 0, sort: 'old' },
                        });
                    });
                } catch (error) {
                    lastError = error;
                }
                if (current() && displayed()) return;
            }
            if (current()) {
                failedThreadAddress = location.href;
                releaseNativeThread(request);
                console.warn('LINUX DO 原生回复串打开失败，保留原生页面', lastError ?? '没有找到目标回复串');
                schedule();
            }
        }

        function releaseNativeThread(request) {
            if (!request || nativeThread !== request) return;
            nativeThread = null;
            if (request.changed && request.topic.is_nested_view === true) {
                cleanUp(() => request.topic.set('is_nested_view', request.original));
            }
        }

        function nativeThreadRequested(topic, here) {
            const address = new URL(location.href);
            const requested = /^#ld-tree-thread(?:-(\d+))?$/.exec(location.hash);
            const floor = Number(requested?.[1]) || here?.floor;
            if (nativeThread && (nativeThread.topic !== topic || here?.topicId !== Number(topic?.id)
                || (floor && floor !== nativeThread.floor) || (!requested && !address.searchParams.has('context')))) {
                releaseNativeThread(nativeThread);
            }
            if (nativeThread) return true;
            if (failedThreadAddress && failedThreadAddress !== address.href) failedThreadAddress = null;
            if (!requested || !floor || here?.topicId !== Number(topic?.id) || failedThreadAddress === address.href) return false;
            const request = { topic, original: topic.is_nested_view, floor, pathname: address.pathname, changed: false };
            nativeThread = request;
            void activateNativeThread(request).catch(error => {
                if (nativeThread !== request) return;
                failedThreadAddress = location.href;
                releaseNativeThread(request);
                console.warn('LINUX DO 原生回复串打开失败，保留原生页面', error);
                schedule();
            });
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
            const floor = here.floor || Number(topic.currentPost) || 1;
            if (failedTree && (failedTree.native !== native || failedTree.stream !== stream || failedTree.floor !== floor)) {
                failedTree = null;
            }
            if (failedTree && Date.now() < failedTree.retryAfter) return;
            requireMethods('帖子流', stream, 'postForPostNumber', 'findPostsByIds', 'refresh', 'closestPostNumberFor');
            if (active?.topic === topic && active.native === native && active.stream === stream
                && (!active.host || active.host.isConnected)) {
                if (active.jumping && active.jumpAddress()) return;
                if (active.jumping) {
                    ++jumpSequence;
                    active.jumping = null;
                    active.queueProgress?.();
                }
                if (active.floor === floor) return;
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

        function beginTree(topic, native, stream, floor, request = null) {
            if (!request) ++jumpSequence;
            stop();
            const state = {
                topic, native, stream, floor, views: [],
                jumping: request?.generation, jumpAddress: request?.atAddress,
                completedId: null, handledIds: new Set(), batches: [], streamSnapshot: [],
                posts: new Map(), parents: new Map(), outsideParents: new Map(),
            };
            active = state;
            state.ready = start(state, floor).then(ready => {
                if (!ready && active === state) stop();
                return ready;
            }).catch(error => {
                fallbackTree(state, '启动', error);
                return false;
            });
            return state;
        }

        function schedule() {
            if (pending || disposed) return;
            pending = true;
            queueMicrotask(() => {
                if (disposed) return;
                try {
                    sync();
                } catch (error) {
                    if (active) fallbackTree(active, '识别或切换', error);
                    else console.warn('LINUX DO 无法识别原生正文，未启用树形', error);
                }
            });
        }

        // The original navigation and selection services still own their user actions.
        const nativeJump = discourseUrl.jumpToPost;
        async function jumpInNative(state, floor, options, receiver = discourseUrl) {
            const number = Number(floor);
            if (!Number.isInteger(number) || number <= 0) return nativeJump.call(receiver, floor, options);
            const pathname = location.pathname;
            const generation = jumpSequence;
            const input = new AbortController();
            const stillRequested = () => !input.signal.aborted && !active && jumpSequence === generation
                && pathname === location.pathname && controller.model === state.topic && state.topic.postStream === state.stream
                && state.native.isConnected && !hasFilter(state.stream);
            if (!stillRequested()) return;

            const cancelOnInput = event => {
                if (!event.isTrusted) return;
                if (event.type === 'keydown'
                    && !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'j', 'k'].includes(event.key)) return;
                input.abort();
            };
            const findPost = () => state.native.querySelector('#post_' + floor);
            try {
                for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
                    window.addEventListener(type, cancelOnInput, { capture: true, passive: true, signal: input.signal });
                }
                // The native stream can return from refresh before the post has been rendered.
                if (!findPost()) {
                    await state.stream.refresh({ nearPost: number, refreshInPlace: true });
                    if (!stillRequested()) return;
                    floor = state.stream.closestPostNumberFor(number) || number;
                }
                const deadline = Date.now() + 2500;
                while (stillRequested() && Date.now() < deadline) {
                    const post = findPost();
                    if (post?.getBoundingClientRect().height > 0) return nativeJump.call(receiver, floor, options);
                    // A background tab can suspend requestAnimationFrame entirely.
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
            } finally {
                input.abort();
            }
        }
        onCleanup(replaceMethod(discourseUrl, 'jumpToPost', function (floor, options) {
            const state = currentTree();
            if (!state) {
                if (active?.jumping) ++jumpSequence;
                return nativeJump.call(this, floor, options);
            }
            requestJump(state, floor, options, () => jumpInNative(state, floor, options, this));
        }));

        const nativeNavigate = discourseUrl.navigatedToPost;
        onCleanup(replaceMethod(discourseUrl, 'navigatedToPost', function (oldPath, path, options = {}) {
            const state = currentTree();
            if (state) {
                const address = new URL(path, location.href);
                const destination = route(address.pathname);
                const floor = destination?.floor || Number(/^#post_(\d+)$/.exec(address.hash)?.[1]);
                if (address.origin === location.origin && destination?.topicId === Number(state.topic.id)
                    && floor > 0 && !hasUrlFilter(address.href)) {
                    const request = beginJump(address.pathname);
                    this.replaceState(path, { shouldReplace: () => jumpRequested(state, request) });
                    const anchor = options.anchor ?? address.hash.slice(1);
                    requestJump(state, floor, { ...options, anchor },
                        () => nativeNavigate.call(this, oldPath, path, options), request);
                    return true;
                }
            }
            return nativeNavigate.call(this, oldPath, path, options);
        }));

        const nativeJumpBottom = controller.jumpBottom;
        const restoreJumpBottom = replaceMethod(controller, 'jumpBottom', function (...args) {
            const state = currentTree();
            if (!state) return nativeJumpBottom.apply(this, args);
            return discourseUrl.routeTo(state.topic.urlForPostNumber(state.topic.highest_post_number), { keepFilter: true });
        });
        onCleanup(() => {
            restoreJumpBottom();
            join(() => controller.notifyPropertyChange('jumpBottom'));
        });
        join(() => controller.notifyPropertyChange('jumpBottom'));

        if (typeof keyboard._moveAmongNestedPosts !== 'function') {
            const findArticles = keyboard._findArticles;
            onCleanup(replaceMethod(keyboard, '_findArticles', function (...args) {
                const state = currentTree();
                return state ? state.host.querySelectorAll(articleSelector) : findArticles.apply(this, args);
            }));
        }

        onEvent('keyboard:move-selection', ({ selectedArticle, articles }) => {
            const state = currentTree();
            if (state && selectedArticle && state.host.contains(selectedArticle) && selectedArticle === articles?.at(-1)) void append(state);
        });

        onEvent('post:highlight', (floor, options = {}) => {
            const state = currentTree();
            const article = state && visibleNode(state, floor);
            if (article) decorateHighlights(state, article, options.highlightQuote);
        });

        onEvent('composer:edited-post', () => {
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

        onEvent('composer:created-post', ({ postId } = {}) => {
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

        onEvent('page:topic-loaded', schedule);
        router.on('routeDidChange', schedule);
        onCleanup(() => router.off('routeDidChange', schedule));
        document.addEventListener('discourse:navigation-complete', schedule);
        onCleanup(() => document.removeEventListener('discourse:navigation-complete', schedule));
        page.addEventListener('popstate', schedule);
        onCleanup(() => page.removeEventListener('popstate', schedule));
        const onOnline = () => {
            failedTree = null;
            schedule();
        };
        page.addEventListener('online', onOnline);
        onCleanup(() => page.removeEventListener('online', onOnline));
        const outlet = document.getElementById('main-outlet') || document.body;
        const outletObserver = new MutationObserver(records => {
            if (active?.host) {
                if (!active.host.isConnected || !active.native.isConnected) schedule();
                return;
            }
            if (records.some(record => [...record.addedNodes, ...record.removedNodes]
                .some(node => node instanceof Element && (node.matches('.post-stream') || node.querySelector('.post-stream'))))) {
                schedule();
            }
        });
        onCleanup(() => outletObserver.disconnect());
        outletObserver.observe(outlet, { childList: true, subtree: true });
        schedule();
    }

    function waitForBoot(attempt = 0) {
        boot();
        if (!installed && attempt < 48) setTimeout(() => waitForBoot(attempt + 1), 250);
    }

    document.addEventListener('discourse:navigation-complete', boot);
    waitForBoot();
})();
