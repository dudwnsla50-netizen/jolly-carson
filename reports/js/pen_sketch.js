/**
 * [설계 의도] "지문 위 손글씨 필기" 공통 모듈 (window.PenSketch).
 * 연도별 모의고사 풀이 화면과 오답 복습 화면이 같은 코드를 씁니다. 스타일은 ../css/pen_sketch.css.
 *
 * - 풀이 화면(yearly_practice.html, wrong_answers/index.html): 태블릿 펜(S펜 등, pointerType === 'pen')으로만 지문·보기 위에 필기합니다.
 *   손가락은 기존처럼 스크롤/보기 선택에 쓰이고, 손바닥 터치는 무시됩니다(손바닥은 pointerType === 'touch').
 *   펜을 짧게 톡 치는 동작은 필기가 아니라 클릭으로 취급해, 펜으로도 보기를 고를 수 있습니다.
 * - 필기는 선(획) 좌표 JSON으로 저장합니다. 이미지보다 훨씬 작고 화면 크기가 달라도 선명하게 다시 그릴 수 있습니다.
 *   풀이 중에는 IndexedDB에 즉시 저장해 새로고침·네트워크 끊김에도 남고, 답안 제출 시 서버로 함께 보냅니다.
 * - 결과 화면(yearly_result.html, PC 포함)에서는 보기 전용으로, 필기할 당시의 지문·보기 배치를 같은 폭으로
 *   다시 그린 뒤 그 위에 필기를 겹쳐 보여줍니다.
 *   결과 화면에서 새로 쓴 필기는 서버(/api/result-sketches)에도 저장해, 태블릿에서 쓴 필기를 PC에서도 볼 수 있습니다.
 *
 * 저장 형식(문항 1개): { v:1, w:기준폭, h:기준높이, order:[보기 표시 순서], strokes:[{ t:'pen'|'hl', c:'ink'|'red'|'blue'|'hl', p:[x,y,압력(0~100), ...] }] }
 * 색은 hex가 아닌 키로 저장해, 다크/라이트 테마가 바뀌어도 기본 잉크가 배경에 묻히지 않게 합니다.
 */
(function () {
    'use strict';

    const DEFAULT_DB_NAME = 'jc_yearly_sketch';
    const STORE = 'drafts';
    const PEN_BASE_WIDTH = 2.4;
    const HL_WIDTH = 16;
    const ERASE_RADIUS = 12;
    const MAX_UNDO = 50;
    const TAP_SLOP = 4;   // 이 거리(px) 미만으로 움직인 펜 터치는 필기가 아니라 클릭으로 봅니다.

    function isLightTheme() {
        return document.body && document.body.getAttribute('data-theme') === 'light';
    }

    function resolveColor(key) {
        switch (key) {
            case 'red': return isLightTheme() ? '#d1242f' : '#f87171';
            case 'blue': return isLightTheme() ? '#0969da' : '#60a5fa';
            case 'hl': return isLightTheme() ? '#facc15' : '#fde047';
            default: return isLightTheme() ? '#111827' : '#f8fafc';
        }
    }

    // ---------------------------------------------------------------
    // IndexedDB 임시 저장소 (풀이 중 문항별 필기). 실패하면(사생활 보호 모드 등) 메모리에만 둡니다.
    // ---------------------------------------------------------------
    const SketchStore = {
        dbName: DEFAULT_DB_NAME,
        _dbPromise: null,
        open() {
            if (this._dbPromise) return this._dbPromise;
            this._dbPromise = new Promise((resolve) => {
                try {
                    const req = indexedDB.open(this.dbName, 1);
                    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => resolve(null);
                } catch (e) {
                    resolve(null);
                }
            });
            return this._dbPromise;
        },
        _tx(mode, fn) {
            return this.open().then(db => new Promise((resolve) => {
                if (!db) return resolve(null);
                try {
                    const tx = db.transaction(STORE, mode);
                    const result = fn(tx.objectStore(STORE));
                    tx.oncomplete = () => resolve(result && result.__value !== undefined ? result.__value : result);
                    tx.onerror = () => resolve(null);
                    tx.onabort = () => resolve(null);
                } catch (e) {
                    resolve(null);
                }
            }));
        },
        getAll() {
            const out = { __value: {} };
            return this._tx('readonly', store => {
                const req = store.openCursor();
                req.onsuccess = () => {
                    const cur = req.result;
                    if (cur) {
                        out.__value[cur.key] = cur.value;
                        cur.continue();
                    }
                };
                return out;
            }).then(v => v || {});
        },
        put(key, value) { return this._tx('readwrite', store => { store.put(value, key); }); },
        del(key) { return this._tx('readwrite', store => { store.delete(key); }); },
        clear() { return this._tx('readwrite', store => { store.clear(); }); }
    };

    // ---------------------------------------------------------------
    // 공통 그리기
    // ---------------------------------------------------------------
    function drawStroke(ctx, stroke, scale) {
        const p = stroke.p || [];
        if (p.length < 3) return;
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = resolveColor(stroke.c);
        ctx.fillStyle = ctx.strokeStyle;

        if (stroke.t === 'hl') {
            // 형광펜은 겹치는 구간이 진해지지 않도록 한 경로로 한 번에 그립니다.
            ctx.globalAlpha = 0.35;
            ctx.lineWidth = HL_WIDTH * scale;
            ctx.beginPath();
            ctx.moveTo(p[0] * scale, p[1] * scale);
            if (p.length === 3) ctx.lineTo(p[0] * scale + 0.1, p[1] * scale);
            for (let i = 3; i < p.length; i += 3) ctx.lineTo(p[i] * scale, p[i + 1] * scale);
            ctx.stroke();
        } else {
            const widthAt = (pr) => PEN_BASE_WIDTH * (0.45 + 0.9 * (pr / 100)) * scale;
            if (p.length === 3) {
                ctx.beginPath();
                ctx.arc(p[0] * scale, p[1] * scale, widthAt(p[2]) / 2, 0, Math.PI * 2);
                ctx.fill();
            }
            for (let i = 3; i < p.length; i += 3) {
                ctx.beginPath();
                ctx.lineWidth = widthAt((p[i - 1] + p[i + 2]) / 2);
                ctx.moveTo(p[i - 3] * scale, p[i - 2] * scale);
                ctx.lineTo(p[i] * scale, p[i + 1] * scale);
                ctx.stroke();
            }
        }
        ctx.restore();
    }

    function sizeCanvas(canvas, cssW, cssH) {
        const dpr = window.devicePixelRatio || 1;
        const w = Math.max(1, Math.round(cssW * dpr));
        const h = Math.max(1, Math.round(cssH * dpr));
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
        }
        canvas.style.width = cssW + 'px';
        canvas.style.height = cssH + 'px';
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        return ctx;
    }

    function hasInk(data) {
        return !!(data && Array.isArray(data.strokes) && data.strokes.length > 0);
    }

    // ---------------------------------------------------------------
    // 풀이 화면: 펜 입력
    // ---------------------------------------------------------------
    const Pad = {
        area: null,
        canvas: null,
        ctx: null,
        toolbar: null,
        drafts: {},          // { question_num: data }
        loaded: null,        // 초기 IndexedDB 로드 Promise
        qnum: null,
        order: null,
        tool: 'pen',         // pen | hl | eraser
        color: 'red',        // 기본 펜 색: 빨간색
        enabled: true,
        undoStack: {},       // { question_num: [strokes 스냅샷...] }
        active: null,        // 진행 중인 획 { stroke, scale, lastX, lastY, startTs, dist, erasing }
        suppressClickUntil: 0,
        saveTimer: null,

        // options.areaId: 필기 영역 요소 id
        // options.hostId: 필기 영역이 화면 갱신 때마다 새로 만들어지는 경우(학습상세분석의 선택 문항 상세), 펜 입력을 받을
        //                 고정된 바깥 요소 id. 이때 실제 필기 영역은 attachArea()로 그때그때 연결합니다.
        // options.dbName: 화면별 임시 저장소 이름(모의고사/오답복습/학습상세분석이 서로 섞이지 않게)
        // options.avoidTopEl / avoidTopMedia: 동그라미 버튼이 가리면 안 되는 상단 요소(헤더, 고정된 OMR 보드 등)와 적용할 화면 조건
        init(options) {
            const opts = options || {};
            if (opts.dbName) SketchStore.dbName = opts.dbName;
            // options.remote: 서버 저장 API 경로(있으면 필기를 서버와 동기화해 다른 기기·PC에서도 보임)
            this.remote = opts.remote || null;
            // options.inlineClear: 펜 메뉴가 없는 PC에서도 지울 수 있게, 필기가 있는 문항 아래에 "필기 지우기" 버튼을 둡니다.
            this.inlineClear = !!opts.inlineClear;
            this.area = opts.areaId ? document.getElementById(opts.areaId) : (opts.hostId ? null : document.getElementById('sketch-area'));
            this.host = opts.hostId ? document.getElementById(opts.hostId) : this.area;
            this.toolbar = document.getElementById('sketch-toolbar');
            if (!this.host) return;

            this.canvas = document.createElement('canvas');
            this.canvas.className = 'sketch-canvas';
            this.canvas.setAttribute('aria-hidden', 'true');
            if (this.area) {
                this.area.appendChild(this.canvas);
            }

            // 필기는 기본으로 꺼져 있고, 오른쪽 위 동그라미 버튼 메뉴에서 켭니다(화면을 열 때마다 꺼진 상태로 시작).
            this.enabled = false;
            this.menu = document.getElementById('sketch-menu');
            this.loaded = SketchStore.getAll().then(all => {
                // 새 시험으로 초기화됐다면 이전 시험의 필기는 불러오지 않습니다.
                if (this.wasReset) return;
                // 사용자가 이미 그린 필기(로드 전에 그린 것)가 있으면 덮어쓰지 않습니다.
                Object.keys(all).forEach(k => {
                    if (!this.drafts[k]) this.drafts[k] = all[k];
                });
                this.redraw();
                this.updateInlineClear();
            });

            if (this.area) this.createInlineClear(this.area);
            this.bindToolbar();
            this.bindPointer();
            if (opts.avoidTopEl) this.bindAvoidTop(opts.avoidTopEl, opts.avoidTopMedia);

            // 지문 길이·화면 폭이 바뀌면 캔버스 크기를 다시 맞춥니다.
            if (window.ResizeObserver) {
                this.resizeObserver = new ResizeObserver(() => this.redraw());
                if (this.area) this.resizeObserver.observe(this.area);
            } else {
                window.addEventListener('resize', () => this.redraw());
            }

            // 터치 화면(태블릿·폰)이면 도구 막대를 보여주고, PC라도 펜 입력이 감지되면 그때 보여줍니다.
            const coarse = window.matchMedia && window.matchMedia('(any-pointer: coarse)').matches;
            if (coarse) this.showToolbar();
            document.addEventListener('pointerdown', (e) => {
                if (e.pointerType === 'pen') this.showToolbar();
            }, { capture: true, passive: true });

            this.applyEnabledState();
        },

        showToolbar() {
            if (this.toolbar && this.toolbar.hidden) this.toolbar.hidden = false;
            this.updateInlineClear();
        },

        // 필기 영역 바로 아래에 "문제 위 필기 지우기" 버튼을 붙입니다(options.inlineClear일 때).
        createInlineClear(el) {
            if (!this.inlineClear || !el) return;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sketch-inline-clear';
            btn.hidden = true;
            btn.textContent = '✕ 문제 위 필기 지우기';
            btn.addEventListener('click', () => {
                if (!window.confirm('이 문항의 문제 위 필기를 모두 지울까요?')) return;
                this.clearCurrent();
            });
            el.insertAdjacentElement('afterend', btn);
            this.inlineClearBtn = btn;
        },

        // PC(펜 메뉴가 안 보이는 화면)에서 현재 문항에 필기가 있을 때만 "문제 위 필기 지우기" 버튼을 보여줍니다.
        updateInlineClear() {
            const btn = this.inlineClearBtn;
            if (!btn) return;
            const menuVisible = this.toolbar && !this.toolbar.hidden;
            btn.hidden = menuVisible || !hasInk(this.drafts[this.qnum]);
        },

        // 새로 그려진 필기 영역(지문+보기를 감싼 요소)에 캔버스를 옮겨 붙입니다(hostId 방식에서 사용).
        attachArea(el) {
            if (!el || !this.canvas) return;
            this.area = el;
            this.active = null;
            el.appendChild(this.canvas);
            this.createInlineClear(el);
            if (this.resizeObserver) {
                this.resizeObserver.disconnect();
                this.resizeObserver.observe(el);
            }
            this.applyEnabledState();
            requestAnimationFrame(() => this.redraw());
        },

        // 화면 맨 위에 걸쳐 있는 요소(헤더, 상단에 고정된 OMR 보드 등)가 있으면, 그 요소가 화면 위쪽에 보이는 동안
        // 동그라미 버튼을 그 아래로 내려 가리지 않게 합니다. 요소가 위로 사라지거나 아래쪽에 있으면 원래 자리(오른쪽 위)입니다.
        bindAvoidTop(selector, media) {
            const el = document.querySelector(selector);
            if (!el || !this.toolbar) return;
            const mq = media && window.matchMedia ? window.matchMedia(media) : null;
            let ticking = false;
            const update = () => {
                ticking = false;
                let top = 12;
                if (!mq || mq.matches) {
                    const r = el.getBoundingClientRect();
                    if (r.top < 60 && r.bottom > 0) top = Math.max(12, Math.round(r.bottom + 8));
                }
                this.toolbar.style.top = top + 'px';
            };
            const schedule = () => {
                if (!ticking) {
                    ticking = true;
                    requestAnimationFrame(update);
                }
            };
            window.addEventListener('scroll', schedule, { passive: true });
            window.addEventListener('resize', schedule);
            update();
        },

        // 새 시험을 시작할 때 이전 시험의 필기를 모두 지웁니다.
        resetSession() {
            this.wasReset = true;
            this.drafts = {};
            this.undoStack = {};
            SketchStore.clear();
            this.redraw();
        },

        // key: 문항을 구분하는 값(기본은 모의고사 문항 번호, 오답복습은 문항 id처럼 따로 넘깁니다)
        showQuestion(q, order, key) {
            if (!q) return;
            this.qnum = (key !== undefined && key !== null) ? String(key) : Number(q.question_num);
            this.order = Array.isArray(order) ? order.slice() : null;
            this.active = null;
            // 지문/보기 DOM이 바뀐 직후라 다음 프레임에 크기를 재서 다시 그립니다.
            requestAnimationFrame(() => this.redraw());
            this.updateToolbarState();
            if (this.remote && key !== undefined && key !== null) this.fetchRemote(this.qnum);
        },

        currentData(create) {
            let d = this.drafts[this.qnum];
            if (!d && create) {
                const rect = this.area.getBoundingClientRect();
                d = { v: 1, w: Math.round(rect.width), h: Math.round(rect.height), order: this.order, strokes: [] };
                this.drafts[this.qnum] = d;
            }
            return d;
        },

        scaleFor(d) {
            const rect = this.area.getBoundingClientRect();
            return d && d.w ? rect.width / d.w : 1;
        },

        redraw() {
            if (!this.area || !this.canvas || !this.area.isConnected) return;
            const rect = this.area.getBoundingClientRect();
            this.ctx = sizeCanvas(this.canvas, rect.width, rect.height);
            this.ctx.clearRect(0, 0, rect.width, rect.height);
            const d = this.drafts[this.qnum];
            if (!hasInk(d)) return;
            const scale = rect.width / d.w;
            d.strokes.forEach(s => drawStroke(this.ctx, s, scale));
        },

        pushUndo() {
            const d = this.currentData(false);
            const stack = this.undoStack[this.qnum] || (this.undoStack[this.qnum] = []);
            stack.push(d ? JSON.stringify(d.strokes) : '[]');
            if (stack.length > MAX_UNDO) stack.shift();
        },

        persist() {
            const qnum = this.qnum;
            const cur = this.drafts[qnum];
            if (cur) {
                cur.ts = Date.now();
                if (this.remote) cur.dirty = true;
            }
            clearTimeout(this.saveTimer);
            this.saveTimer = setTimeout(() => {
                const d = this.drafts[qnum];
                if (hasInk(d)) SketchStore.put(qnum, d);
                else {
                    delete this.drafts[qnum];
                    SketchStore.del(qnum);
                }
                if (this.remote) this.pushRemote(qnum);
            }, 250);
            this.updateToolbarState();
        },

        // ---- 서버 동기화 (options.remote 를 준 화면만: 학습상세분석) ----
        // 태블릿에서 쓴 필기를 PC에서도 볼 수 있게 서버에 문항별로 저장합니다.
        // 로컬(IndexedDB)에는 dirty 표시로 "아직 서버에 못 올린 필기"를 남겨, 네트워크가 끊겼다가 다시 열 때 올립니다.
        pushRemote(key) {
            const d = this.drafts[key];
            const body = { key: String(key), data: null };
            if (hasInk(d)) {
                body.data = Object.assign({}, d);
                delete body.data.dirty;
            }
            return fetch(`${this.remote}/save`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            }).then(res => {
                if (!res.ok) return;
                const now = this.drafts[key];
                // 올리는 사이에 더 그렸다면(ts가 바뀜) 다음 저장 때 다시 올립니다.
                if (now && now.dirty && now.ts === (body.data && body.data.ts)) {
                    now.dirty = false;
                    SketchStore.put(key, now);
                }
            }).catch(() => {});
        },

        fetchRemote(key) {
            const k = String(key);
            const req = fetch(`${this.remote}?key=${encodeURIComponent(k)}`)
                .then(res => res.ok ? res.json() : Promise.reject(new Error('http ' + res.status)))
                .then(json => (json && json.sketch) || null);
            Promise.all([req, this.loaded || Promise.resolve()]).then(([server]) => {
                const local = this.drafts[k];
                // 이 문항을 그리는 중이면 건드리지 않습니다(끝나면 persist가 올림).
                if (this.active && this.qnum === k) return;
                // dirty: 아직 서버에 못 올린 필기 / ts 없음: 서버 동기화 도입 전 이 기기에만 저장된 필기 → 둘 다 올립니다.
                if (local && (local.dirty || local.ts === undefined)) {
                    if (local.ts === undefined) local.ts = 0;
                    if (!server || (local.ts || 0) >= (server.ts || 0)) {
                        this.pushRemote(k);
                        return;
                    }
                }
                if (hasInk(server)) {
                    if (local && JSON.stringify(local.strokes) === JSON.stringify(server.strokes)) return;
                    this.drafts[k] = server;
                    SketchStore.put(k, server);
                } else if (local) {
                    // 다른 기기에서 지운 필기입니다.
                    delete this.drafts[k];
                    SketchStore.del(k);
                } else {
                    return;
                }
                if (this.qnum === k) {
                    this.redraw();
                    this.updateToolbarState();
                }
            }).catch(() => {});
        },

        bindPointer() {
            // 이벤트는 고정된 바깥 요소(host)에서 받고, 좌표 계산은 현재 필기 영역(this.area) 기준으로 합니다.
            const area = this.host;

            area.addEventListener('pointerdown', (e) => {
                if (e.pointerType !== 'pen' || !this.enabled || this.qnum === null) return;
                if (!this.area || !this.area.isConnected || !this.area.contains(e.target)) return;
                // S펜 옆 버튼(보조 버튼) 또는 펜 뒤쪽 지우개 끝이면 지우개로 동작합니다.
                const erasing = this.tool === 'eraser' || (e.buttons & 2) || (e.buttons & 32);
                // 여기서는 포인터 캡처를 하지 않습니다. 캡처하면 펜으로 톡 친 클릭이 보기 버튼이 아닌
                // 필기 영역으로 가 버려 보기가 선택되지 않습니다. 실제로 긋기 시작하면(pointermove) 캡처합니다.
                e.preventDefault();

                if (erasing) {
                    this.pushUndo();
                    this.active = { erasing: true, removed: 0, startTs: Date.now(), dist: 0, lastX: e.clientX, lastY: e.clientY };
                    this.eraseAt(e);
                    return;
                }

                const d = this.currentData(true);
                const scale = this.scaleFor(d);
                const pt = this.toRef(e, scale);
                const stroke = { t: this.tool === 'hl' ? 'hl' : 'pen', c: this.tool === 'hl' ? 'hl' : this.color, p: [pt.x, pt.y, pt.pr] };
                this.active = { stroke, scale, startTs: Date.now(), dist: 0, lastX: e.clientX, lastY: e.clientY };
            });

            area.addEventListener('pointermove', (e) => {
                const a = this.active;
                if (!a || e.pointerType !== 'pen') return;
                e.preventDefault();
                if (!a.captured && a.dist >= TAP_SLOP) {
                    a.captured = true;
                    try { area.setPointerCapture(e.pointerId); } catch (err) { /* 무시 */ }
                }
                const events = (typeof e.getCoalescedEvents === 'function' && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
                events.forEach(ev => {
                    a.dist += Math.hypot(ev.clientX - a.lastX, ev.clientY - a.lastY);
                    a.lastX = ev.clientX;
                    a.lastY = ev.clientY;
                    if (a.erasing) {
                        this.eraseAt(ev);
                        return;
                    }
                    const pt = this.toRef(ev, a.scale);
                    const p = a.stroke.p;
                    const px = p[p.length - 3], py = p[p.length - 2];
                    // 너무 촘촘한 점은 버려 용량을 줄입니다(기준 좌표 1px 미만).
                    if (Math.hypot(pt.x - px, pt.y - py) < 1) return;
                    p.push(pt.x, pt.y, pt.pr);
                    // 진행 중인 획은 마지막 구간만 이어 그립니다.
                    drawStroke(this.ctx, { t: a.stroke.t, c: a.stroke.c, p: p.slice(-6) }, a.scale);
                });
            });

            const finish = (e) => {
                const a = this.active;
                if (!a || e.pointerType !== 'pen') return;
                this.active = null;
                // 거의 움직이지 않은 짧은 터치는 클릭으로, 스크롤 등으로 취소된 미세한 터치는 버립니다.
                const isTap = a.dist < TAP_SLOP && ((Date.now() - a.startTs) < 300 || e.type === 'pointercancel');

                if (a.erasing) {
                    if (a.removed > 0) {
                        this.suppressClickUntil = Date.now() + 400;
                        this.persist();
                    } else {
                        // 지운 것이 없으면 실행 취소 기록도 남기지 않습니다.
                        const stack = this.undoStack[this.qnum];
                        if (stack) stack.pop();
                        if (!isTap) this.suppressClickUntil = Date.now() + 400;
                    }
                    return;
                }

                if (isTap) {
                    // 펜으로 톡 친 것은 필기가 아니라 클릭(보기 선택 등)으로 취급합니다.
                    const d = this.currentData(false);
                    if (d && !hasInk(d)) delete this.drafts[this.qnum];
                    this.redraw();
                    return;
                }

                const d = this.currentData(true);
                this.pushUndo();
                d.strokes.push(a.stroke);
                const rect = this.area.getBoundingClientRect();
                d.h = Math.max(d.h || 0, Math.round(rect.height / a.scale));
                this.suppressClickUntil = Date.now() + 400;
                this.redraw();
                this.persist();
            };
            area.addEventListener('pointerup', finish);
            area.addEventListener('pointercancel', finish);

            // 펜으로 긋는 동안 화면이 스크롤되지 않도록, 같은 접촉의 touchmove를 막습니다(pointermove가 먼저 와서 거리가 갱신됨).
            // touchstart는 막지 않습니다. 막으면 펜으로 톡 친 클릭까지 사라져 보기를 고를 수 없습니다.
            area.addEventListener('touchmove', (e) => {
                const a = this.active;
                if (a && (a.erasing || a.dist >= TAP_SLOP)) e.preventDefault();
            }, { passive: false });

            // 필기 획을 끝낸 위치가 보기 버튼이어도 보기가 선택되지 않게 합니다.
            area.addEventListener('click', (e) => {
                if (Date.now() < this.suppressClickUntil) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }, true);
            area.addEventListener('contextmenu', (e) => {
                if (this.enabled && e.pointerType === 'pen') e.preventDefault();
            });
        },

        toRef(e, scale) {
            const rect = this.area.getBoundingClientRect();
            const pr = (e.pressure && e.pressure > 0) ? e.pressure : 0.5;
            return {
                x: Math.round((e.clientX - rect.left) / scale * 10) / 10,
                y: Math.round((e.clientY - rect.top) / scale * 10) / 10,
                pr: Math.round(pr * 100)
            };
        },

        eraseAt(e) {
            const d = this.currentData(false);
            if (!hasInk(d)) return;
            const scale = this.scaleFor(d);
            const pt = this.toRef(e, scale);
            const r = ERASE_RADIUS / scale;
            const before = d.strokes.length;
            d.strokes = d.strokes.filter(s => {
                const p = s.p;
                for (let i = 0; i < p.length; i += 3) {
                    if (Math.abs(p[i] - pt.x) <= r && Math.abs(p[i + 1] - pt.y) <= r) return false;
                }
                return true;
            });
            if (d.strokes.length !== before) {
                this.active.removed += before - d.strokes.length;
                this.redraw();
            }
        },

        undo() {
            const stack = this.undoStack[this.qnum];
            if (!stack || !stack.length) return;
            const d = this.currentData(true);
            d.strokes = JSON.parse(stack.pop());
            this.redraw();
            this.persist();
        },

        clearCurrent() {
            const d = this.currentData(false);
            if (!hasInk(d)) return;
            this.pushUndo();
            d.strokes = [];
            this.redraw();
            this.persist();
        },

        setTool(tool, color) {
            this.tool = tool;
            if (color) this.color = color;
            if (!this.enabled) {
                this.enabled = true;
                this.applyEnabledState();
            }
            this.updateToolbarState();
        },

        toggleEnabled() {
            this.enabled = !this.enabled;
            this.applyEnabledState();
        },

        setMenuOpen(open) {
            if (!this.menu) return;
            this.menu.hidden = !open;
            const fab = this.toolbar && this.toolbar.querySelector('[data-sketch="menu"]');
            if (fab) fab.setAttribute('aria-expanded', open ? 'true' : 'false');
        },

        applyEnabledState() {
            if (this.area) this.area.classList.toggle('is-sketching', this.enabled);
            this.updateToolbarState();
        },

        bindToolbar() {
            if (!this.toolbar) return;
            this.toolbar.addEventListener('click', (e) => {
                const btn = e.target.closest('[data-sketch]');
                if (!btn) return;
                const action = btn.dataset.sketch;
                if (action === 'menu') this.setMenuOpen(this.menu && this.menu.hidden);
                else if (action === 'toggle') this.toggleEnabled();
                else if (action === 'pen') this.setTool('pen', btn.dataset.color);
                else if (action === 'hl') this.setTool('hl');
                else if (action === 'eraser') this.setTool('eraser');
                else if (action === 'undo') this.undo();
                else if (action === 'clear') this.clearCurrent();
            });
            // 메뉴 밖을 손가락·마우스로 누르면 메뉴를 접습니다(펜으로 필기하는 중에는 펼쳐 둡니다).
            document.addEventListener('pointerdown', (e) => {
                if (!this.menu || this.menu.hidden || e.pointerType === 'pen') return;
                if (!this.toolbar.contains(e.target)) this.setMenuOpen(false);
            }, { passive: true });
        },

        updateToolbarState() {
            this.updateInlineClear();
            if (!this.toolbar) return;
            this.toolbar.classList.toggle('is-off', !this.enabled);
            // 동그라미 버튼은 필기가 켜져 있을 때 강조되고, 현재 펜 색을 테두리로 보여줍니다.
            this.toolbar.classList.toggle('is-on', this.enabled);
            this.toolbar.style.setProperty('--sketch-current', this.tool === 'hl' ? resolveColor('hl') : (this.tool === 'eraser' ? '#94a3b8' : resolveColor(this.color)));
            this.toolbar.querySelectorAll('[data-sketch]').forEach(btn => {
                const a = btn.dataset.sketch;
                let on = false;
                if (a === 'toggle') on = this.enabled;
                else if (a === 'pen') on = this.enabled && this.tool === 'pen' && this.color === btn.dataset.color;
                else if (a === 'hl' || a === 'eraser') on = this.enabled && this.tool === a;
                btn.classList.toggle('is-active', on);
                if (a === 'toggle') {
                    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
                    const label = btn.querySelector('.sketch-toggle-label');
                    if (label) label.textContent = on ? '필기 켜짐' : '필기 꺼짐';
                }
            });
            const stack = this.undoStack[this.qnum];
            const undoBtn = this.toolbar.querySelector('[data-sketch="undo"]');
            if (undoBtn) undoBtn.disabled = !(stack && stack.length);
            const clearBtn = this.toolbar.querySelector('[data-sketch="clear"]');
            if (clearBtn) clearBtn.disabled = !hasInk(this.drafts[this.qnum]);
        },

        // 제출용: 필기가 있는 문항만 { question_num: data } 로 돌려줍니다.
        collectAll() {
            const loaded = this.loaded || Promise.resolve();
            return loaded.then(() => {
                const out = {};
                Object.keys(this.drafts).forEach(k => {
                    if (hasInk(this.drafts[k])) out[k] = this.drafts[k];
                });
                return out;
            });
        }
    };

    // ---------------------------------------------------------------
    // 결과 화면: 보기 전용
    // ---------------------------------------------------------------
    const Viewer = {
        sketches: null,       // Promise<{ question_num: data }>
        historyId: null,      // 서버에 저장된 응시 이력 id (필기 삭제에 사용)
        gridEl: null,

        load(result) {
            this.historyId = (result && (result.sketch_history_id || result.id)) || null;
            if (result && result.sketches && typeof result.sketches === 'object') {
                this.sketches = Promise.resolve(result.sketches);
                return this.sketches;
            }
            const historyId = result && (result.sketch_history_id || result.id);
            if (!historyId) {
                this.sketches = Promise.resolve({});
                return this.sketches;
            }
            this.sketches = fetch(`/api/yearly-exam/sketches?history_id=${encodeURIComponent(historyId)}`)
                .then(res => res.ok ? res.json() : {})
                .then(data => (data && data.sketches) || {})
                .catch(() => ({}));
            return this.sketches;
        },

        // OMR 반응 보드의 칸 중 필기가 있는 문항에 표시를 붙입니다.
        markCells(gridEl) {
            this.gridEl = gridEl || null;
            if (!this.sketches || !gridEl) return;
            this.sketches.then(map => {
                gridEl.querySelectorAll('[data-qnum]').forEach(cell => {
                    if (hasInk(map[cell.dataset.qnum])) {
                        cell.classList.add('has-sketch');
                        cell.title += ' · 풀이 필기 있음';
                    }
                });
            });
        },

        /**
         * 선택 문항 상세 카드 안에 "내 풀이 필기"를 붙입니다.
         * 필기할 당시와 같은 폭(w)으로 지문·보기를 다시 배치하고 그 위에 획을 그린 뒤, 패널 폭에 맞게 축소합니다.
         */
        renderInto(hostEl, q, detail) {
            if (!this.sketches || !hostEl || !q) return;
            const qnum = Number(detail.question_num);
            this.sketches.then(map => {
                const data = map[qnum] || map[String(qnum)];
                if (!hasInk(data)) return;
                // 그 사이 다른 문항을 눌렀다면 붙이지 않습니다.
                const card = hostEl.querySelector('.yearly-wrong-detail-card');
                if (!card || Number(card.dataset.questionNum) !== qnum) return;
                if (card.querySelector('.sketch-review')) return;

                const wrap = document.createElement('div');
                // 기본은 접어 두고, 제목을 누르면 펼칩니다.
                wrap.className = 'sketch-review is-collapsed';
                wrap.innerHTML = `
                    <div class="sketch-review-head">
                        <button type="button" class="sketch-review-toggle" aria-expanded="false">
                            <span class="sketch-review-caret" aria-hidden="true">▸</span>
                            <span>✏️ 내 풀이 필기</span>
                        </button>
                        <button type="button" class="sketch-review-zoom" hidden>크게 보기</button>
                        <button type="button" class="sketch-review-delete" title="이 문항의 풀이 필기를 삭제합니다">삭제</button>
                    </div>
                    <div class="sketch-review-stage" hidden><div class="sketch-review-inner"></div></div>
                `;
                const anchor = card.querySelector('details');
                if (anchor) card.insertBefore(wrap, anchor);
                else card.appendChild(wrap);

                const inner = wrap.querySelector('.sketch-review-inner');
                inner.style.width = data.w + 'px';

                const badge = (typeof window.getNewTrendBadgeHtml === 'function') ? window.getNewTrendBadgeHtml(q) : '';
                const uAns = Array.isArray(detail.user_answer) ? Number(detail.user_answer[0]) : Number(detail.user_answer);
                const order = (Array.isArray(data.order) && data.order.length === q.options.length)
                    ? data.order
                    : q.options.map((_, i) => i);
                const optionsHtml = order.map((origIdx, displayIdx) => `
                    <div class="option-btn${uAns === origIdx + 1 ? ' selected' : ''}">
                        <span class="option-num">${displayIdx + 1}</span>
                        <span class="option-text">${q.options[origIdx]}</span>
                    </div>`).join('');
                inner.innerHTML = `
                    <div class="question-body">${badge}${q.question}</div>
                    <div class="options-container">${optionsHtml}</div>
                `;
                const canvas = document.createElement('canvas');
                canvas.className = 'sketch-canvas';
                inner.appendChild(canvas);

                const stage = wrap.querySelector('.sketch-review-stage');
                const zoomBtn = wrap.querySelector('.sketch-review-zoom');
                let zoomed = false;

                const toggleBtn = wrap.querySelector('.sketch-review-toggle');
                let open = false;
                const layout = () => {
                    if (!open) return;
                    const fullH = Math.max(data.h || 0, inner.offsetHeight);
                    const avail = stage.clientWidth || data.w;
                    const s = zoomed ? 1 : Math.min(1, avail / data.w);
                    inner.style.transform = `scale(${s})`;
                    stage.style.height = Math.ceil(fullH * s) + 'px';
                    stage.classList.toggle('is-zoomed', zoomed && avail < data.w);
                    const ctx = sizeCanvas(canvas, data.w, fullH);
                    ctx.clearRect(0, 0, data.w, fullH);
                    data.strokes.forEach(st => drawStroke(ctx, st, 1));
                };
                zoomBtn.addEventListener('click', () => {
                    zoomed = !zoomed;
                    zoomBtn.textContent = zoomed ? '맞춰 보기' : '크게 보기';
                    layout();
                });
                const deleteBtn = wrap.querySelector('.sketch-review-delete');
                deleteBtn.addEventListener('click', () => {
                    if (!window.confirm(`${qnum}번 문항의 풀이 필기를 삭제할까요?\n삭제하면 되돌릴 수 없습니다.`)) return;
                    deleteBtn.disabled = true;
                    this.deleteSketch(qnum).then(ok => {
                        if (!ok) {
                            deleteBtn.disabled = false;
                            alert('필기를 삭제하지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.');
                            return;
                        }
                        wrap.remove();
                    });
                });
                toggleBtn.addEventListener('click', () => {
                    open = !open;
                    wrap.classList.toggle('is-collapsed', !open);
                    toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
                    stage.hidden = !open;
                    zoomBtn.hidden = !open;
                    // 펼친 뒤에야 패널 폭을 잴 수 있으므로 그때 배치합니다.
                    layout();
                });
                if (window.ResizeObserver) new ResizeObserver(() => layout()).observe(stage);
            });
        }
    };

    // 결과 화면 "내 풀이 필기" 한 문항분 삭제: 서버 기록을 지우고, 화면에 들고 있던 필기·OMR 표시도 없앱니다.
    Viewer.deleteSketch = function (qnum) {
        const dropLocal = () => (this.sketches || Promise.resolve({})).then(map => {
            delete map[qnum];
            delete map[String(qnum)];
            const cell = this.gridEl && this.gridEl.querySelector(`[data-qnum="${qnum}"]`);
            if (cell) {
                cell.classList.remove('has-sketch');
                cell.title = cell.title.replace(' · 풀이 필기 있음', '');
            }
            return true;
        });
        const historyId = Number(this.historyId);
        // 서버 이력이 없는 결과(제출 대기 중 등)는 화면에서만 지웁니다.
        if (!historyId) return dropLocal();
        return fetch('/api/yearly-exam/sketches/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ history_id: historyId, question_num: Number(qnum) })
        }).then(res => res.ok ? dropLocal() : false).catch(() => false);
    };

    window.PenSketch = {
        initPad: (options) => Pad.init(options),
        attachArea: (el) => Pad.attachArea(el),
        resetSession: () => Pad.resetSession(),
        showQuestion: (q, order, key) => Pad.showQuestion(q, order, key),
        collectAll: () => Pad.collectAll(),
        clearDrafts: () => { Pad.drafts = {}; return SketchStore.clear(); },
        loadForResult: (result) => Viewer.load(result),
        markCells: (gridEl) => Viewer.markCells(gridEl),
        renderInto: (hostEl, q, detail) => Viewer.renderInto(hostEl, q, detail)
    };
})();
