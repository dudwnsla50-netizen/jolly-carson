/**
 * ==========================================================================
 * [Jolly-Carson 기출 분석 대시보드 공통 스크립트 - dashboard_common.js]
 * - 작성 목적: 대시보드 내 아코디언 렌더링, 필터링, 이미지 크롭 뷰어 연동 및 모드 토글을 공통화합니다.
 * - 설계 특징: HTML 내에서 선언한 DASHBOARD_TYPE("official" / "frequent")에 맞춰 
 *             UI 구성을 실시간으로 커스터마이징 렌더링합니다.
 * ==========================================================================
 */

// [설계 의도] 이 파일은 원래 "페이지당 과목 1개"를 전제로 설계되어 window.SUBJECT_CODE 등
// bare 전역 변수를 그대로 썼습니다. 5개 과목을 한 페이지에서 동시에 보여주는 통합 뷰
// (all_official_scopes.html)를 지원하기 위해, "현재 어느 과목을 대상으로 동작 중인가"를
// 가리키는 활성 컨텍스트 포인터(DashboardCtx)를 도입합니다. 과목별 단독 페이지는 과목이
// 하나뿐이므로 인스턴스를 1개만 등록해 그대로 동일하게 동작하고, 통합 뷰는 5개를 등록해
// 각각 독립된 데이터/DOM을 갖습니다.
//
// 비동기 레이스 방지 원칙: fetch(...).then(...) 콜백이나 onclick 핸들러로 실행되는 모든
// 진입점 함수는 본문 첫 줄에서 DashboardCtx.active = code를 다시 설정합니다(이때 code는
// 인자로 받거나 클로저로 캡처한 값이며, 그 시점에 window.SUBJECT_CODE를 다시 읽지 않습니다).
// JS는 싱글스레드이므로 동기 블록 시작 시점에 포인터를 재확정하면 그 블록 안에서는
// 5개 과목의 fetch가 동시에 날아가도 서로 상태가 섞이지 않습니다.
const DashboardCtx = { active: null, instances: {} };

function dctx() {
    return DashboardCtx.instances[DashboardCtx.active];
}

function registerDashboardInstance(code, container, name) {
    DashboardCtx.instances[code] = {
        code,
        name: name || window.SUBJECT_NAME || null,
        container: container || document,
        dashboardData: null,
        quizStats: {},
        quizSummary: { total_attempts: 0, total_correct: 0, total_solved: 0, avg_score: 0.0 },
        quizFullHistoryList: [],
        yearlyExamQuestionLogs: [],
        loadedQuestions: {},
        questionStartTimes: {},
        currentDraftAnswers: {},
        quizSubmittedResults: {},
        rollingSession: null,
        gamState: null,
        gamComboCount: 0,
        gamPetBubbleTimeout: null,
        QSearchState: { query: '' },
        qsearchDebounceTimer: null,
        pendingImageEdits: {},
        examDatabase: null
    };
}

// 페이지 전체에 1개만 존재한다고 가정하는 정적 컨테이너 id(아코디언 컨테이너, 검색창,
// EXP 카드, 토픽 모달 등)를 조회하는 헬퍼입니다. 통합 뷰는 id에 과목 코드 접미사를 붙여
// 5벌을 구분하고, 기존 단독 페이지는 접미사 없는 원래 id 그대로이므로 그 경우 폴백으로
// 동작합니다(단독 페이지 HTML은 변경하지 않습니다).
function $id(base) {
    return document.getElementById(base + '-' + DashboardCtx.active) || document.getElementById(base);
}

// 페이지 로드 완료 시 초기화 구동
document.addEventListener('DOMContentLoaded', () => {
    // [설계 의도] 단독 과목 페이지는 window.SUBJECT_CODE 하나만 존재하는 "단일 인스턴스" 케이스입니다.
    // 통합 뷰(all_official_scopes.html)는 이 DOMContentLoaded 부트스트랩을 타지 않고, 자신의
    // 인라인 스크립트에서 5개 과목에 대해 registerDashboardInstance + loadDashboardDataAndInit을
    // 직접 호출합니다(아래 window.SUBJECT_CODE가 없으므로 이 블록은 과목 데이터가 없는 페이지에서도
    // 안전하게 no-op됩니다 - loadDashboardDataAndInit 내부의 accordionContainer 가드 참고).
    const defaultCode = window.SUBJECT_CODE || '__default__';
    registerDashboardInstance(defaultCode, document);
    // [설계 의도] 리치 텍스트 에디터(startEditQuestion/saveEditQuestion 등, 통합 뷰에서는
    // 쓰이지 않아 이번 리팩터링 범위에서 제외함)는 여전히 bare window.loadedQuestions/
    // window.pendingImageEdits를 직접 참조합니다. 단독 과목 페이지는 인스턴스가 1개뿐이라
    // 과목 간 충돌 우려가 없으므로, 이 인스턴스의 버퍼를 window.* 전역과 같은 객체로
    // 공유(별칭)시켜 에디터 코드를 전혀 건드리지 않고도 계속 동작하게 합니다.
    DashboardCtx.instances[defaultCode].loadedQuestions = window.loadedQuestions = window.loadedQuestions || {};
    DashboardCtx.instances[defaultCode].pendingImageEdits = window.pendingImageEdits = window.pendingImageEdits || {};
    loadDashboardDataAndInit(defaultCode);
    initDashboardSubjectSelector();
    initDashboardThemeSelector();
    updateTabTitleWithDbMode();
});

// 대시보드 공통 테마 상태
const DashboardThemeState = {
    currentTheme: 'dark',
    dbType: null
};

const DASHBOARD_THEME_STORAGE_KEY = 'jc_theme';

/**
 * 대시보드 공통 테마를 적용합니다.
 */
function applyDashboardTheme(theme, persist = false) {
    const normalized = theme === 'light' ? 'light' : 'dark';
    DashboardThemeState.currentTheme = normalized;
    document.body.setAttribute('data-theme', normalized);

    const selector = document.getElementById('dashboard-theme-select');
    if (selector) {
        selector.value = normalized;
    }

    if (persist) {
        localStorage.setItem(DASHBOARD_THEME_STORAGE_KEY, normalized);
    }
}

/**
 * [설계 의도] 메인 대시보드 상단에 5개 과목을 각각 배지(링크)로 나열하던 것을 콤보박스
 * 하나로 축약합니다. 기본값은 "전체"이며(특정 과목으로 고정 표시하지 않음), 과목을
 * 선택하면 해당 과목 페이지로 바로 이동합니다. 테마 셀렉터와 동일한 배지 스타일을 써서
 * 시각적으로 통일감 있게 맞춥니다.
 */
function initDashboardSubjectSelector() {
    if (document.getElementById('dashboard-subject-select')) return;

    const navBadges = document.getElementById('dynamic-nav-badges');
    if (!navBadges) return;

    const subjectLinks = Array.from(navBadges.querySelectorAll('.subject-badge'));
    if (subjectLinks.length === 0) return;

    const options = subjectLinks.map(a => ({
        href: a.getAttribute('href'),
        label: a.textContent.trim()
    }));

    const wrapper = document.createElement('span');
    wrapper.className = 'badge dashboard-theme-badge';
    wrapper.id = 'dashboard-subject-selector-wrap';
    wrapper.innerHTML = `
        <select id="dashboard-subject-select" class="dashboard-theme-select" aria-label="과목 선택">
            <option value="all_official_scopes.html">전체</option>
            ${options.map(o => `<option value="${o.href}">${o.label}</option>`).join('')}
        </select>
    `;

    // 기존 과목 링크들이 있던 자리에 콤보박스를 끼워 넣고, 정적 링크는 제거합니다.
    subjectLinks[0].parentNode.insertBefore(wrapper, subjectLinks[0]);
    subjectLinks.forEach(a => a.remove());

    const selector = document.getElementById('dashboard-subject-select');
    if (selector) {
        // 현재 페이지 파일명과 일치하는 옵션을 기본 선택값으로 지정합니다.
        // (지정하지 않으면 <select>는 항상 첫 번째 옵션인 "전체"를 보여줍니다.)
        const currentFile = window.location.pathname.split('/').pop();
        const matchedOption = Array.from(selector.options).find(opt => opt.value === currentFile);
        if (matchedOption) {
            selector.value = currentFile;
        }

        selector.addEventListener('change', (e) => {
            if (e.target.value) {
                window.location.href = e.target.value;
            }
        });
    }
}

/**
 * 메인 대시보드 테마 셀렉터 초기화
 */
function initDashboardThemeSelector() {
    if (document.getElementById('dashboard-theme-select')) return;

    const navBadges = document.getElementById('dynamic-nav-badges');
    if (!navBadges) return;

    const wrapper = document.createElement('span');
    wrapper.className = 'badge dashboard-theme-badge';
    wrapper.id = 'dashboard-theme-selector-wrap';
    wrapper.innerHTML = `
        <span class="theme-label">🎨 테마</span>
        <select id="dashboard-theme-select" class="dashboard-theme-select" aria-label="대시보드 테마 선택">
            <option value="light">라이트</option>
            <option value="dark">다크</option>
        </select>
    `;

    navBadges.appendChild(wrapper);

    const selector = document.getElementById('dashboard-theme-select');
    if (selector) {
        selector.addEventListener('change', (e) => {
            applyDashboardTheme(e.target.value, true);
        });
    }
}

/**
 * 서버에 설정된 DB 타입(SQLite / Postgres) 정보를 가져와 브라우저 타이틀 및 헤더 부제목에 주입합니다.
 */
function updateTabTitleWithDbMode() {
    fetch('/api/db-mode')
        .then(res => res.ok ? res.json() : null)
        .then(data => {
            if (data && data.db_type) {
                const dbTypeStr = data.db_type.toUpperCase();
                DashboardThemeState.dbType = dbTypeStr;

                // 이미 추가되어 있는 경우 중복 추가 방지
                if (!document.title.includes(`[${dbTypeStr}]`)) {
                    document.title = `${document.title} [${dbTypeStr}]`;
                }

                // __HEADER_SUBTITLE__ 위치에 DB 모드 동적 주입
                const subtitleEl = document.getElementById('db-mode-subtitle');
                if (subtitleEl) {
                    subtitleEl.textContent = `데이터베이스 연결 모드: ${dbTypeStr}`;
                }

                // 요구사항: SQLITE 연결이면 라이트 테마 기본, 그 외는 다크 테마 기본
                const savedTheme = localStorage.getItem(DASHBOARD_THEME_STORAGE_KEY);
                if (savedTheme === 'light' || savedTheme === 'dark') {
                    applyDashboardTheme(savedTheme, false);
                } else {
                    applyDashboardTheme(dbTypeStr === 'SQLITE' ? 'light' : 'dark', false);
                }
            }
        })
        .catch(err => {
            console.warn("[경고] DB 모드 정보 조회 실패:", err);
            const savedTheme = localStorage.getItem(DASHBOARD_THEME_STORAGE_KEY);
            if (savedTheme === 'light' || savedTheme === 'dark') {
                applyDashboardTheme(savedTheme, false);
            } else {
                applyDashboardTheme('dark', false);
            }
        });
}

/**
 * 과목 코드에 대응하는 기본 펫을 전역 설정에서 조회하여 반환합니다.
 */
function gamGetDefaultPetForSubject(subjectCode) {
    if (window.APP_CONFIG && window.APP_CONFIG.SUBJECT_DEFAULT_PETS) {
        return window.APP_CONFIG.SUBJECT_DEFAULT_PETS[subjectCode] || 'pikachu';
    }
    // 폴백
    if (subjectCode === 'SC') return 'growlithe';
    if (subjectCode === 'DB') return 'metagross';
    if (subjectCode === 'PM') return 'sirfetchd';
    if (subjectCode === 'SA') return 'rotom';
    return 'pikachu';
}

/**
 * 펫 키에 해당하는 프로필 데이터를 조회하여 반환합니다.
 */
function gamGetPetProfile(petKey) {
    if (window.APP_CONFIG && window.APP_CONFIG.PET_PROFILES) {
        return window.APP_CONFIG.PET_PROFILES[petKey] || window.APP_CONFIG.PET_PROFILES['pikachu'];
    }
    // 폴백
    const fallbackProfiles = {
        'pikachu': { name: '피카츄', src: '/reports/images_game/pikachuRun.gif', defaultMsg: '오늘도 합격을 향해 백만볼트! ⚡' },
        'growlithe': { name: '가디 보안관', src: '/reports/images_game/growlithe_security.png', defaultMsg: '침입자 및 오답 철저 차단! 든든하게 지켜요! 🚨' },
        'rotom': { name: '로토무', src: '/reports/images_game/rotom_architect.png', defaultMsg: '시스템 성능 최적화 완료! 아키텍처 설계를 지원해요! ⚙️' },
        'sirfetchd': { name: '창파나이트', src: '/reports/images_game/sirfetchd_pm.png', defaultMsg: '기사도 정신으로 법령 준수! 공정한 계약과 감리를 집행해요! ⚖️' },
        'metagross': { name: '메타그로스', src: '/reports/images_game/metagross.png', defaultMsg: '데이터베이스 대기 중... 메타그로스의 인덱스 연산을 시작하세요! 🧠' }
    };
    return fallbackProfiles[petKey] || fallbackProfiles['pikachu'];
}

/**
 * 배열 요소들의 순서를 무작위로 섞은 새로운 배열을 반환합니다. (Fisher-Yates Shuffle)
 */
function shuffleArray(array) {
    if (!array) return [];
    const arr = [...array];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

/**
 * 🔄 개별 기출문항의 최종 롤링 가중치를 계산합니다.
 */
function calculateQuestionWeight(code, qId) {
    if (!window.APP_CONFIG || !window.APP_CONFIG.ROLLING_WEIGHT_CONFIG) {
        console.error("[오류] config.js가 정상적으로 로드되지 않았거나 ROLLING_WEIGHT_CONFIG가 설정되지 않았습니다.");
        return 0;
    }
    const config = window.APP_CONFIG.ROLLING_WEIGHT_CONFIG;

    const ctx = DashboardCtx.instances[code];
    const history = (ctx && ctx.quizFullHistoryList) || [];
    // 해당 문제(qId)의 모든 학습 시도 이력을 필터링합니다.
    const qAttempts = history.filter(log => {
        if (!log.details) return false;
        let logQId = null;
        if (typeof log.details === 'object') {
            logQId = log.details.q_id;
        } else {
            try {
                const parsed = JSON.parse(log.details);
                logQId = parsed.q_id;
            } catch (e) { }
        }
        return logQId === qId;
    });

    // 1. 학습한 적이 없는 문제는 미학습 문제 가중치(+1) 반환
    if (qAttempts.length === 0) {
        return config.UNSTUDIED_ADDITIVE_WEIGHT;
    }

    // 2. 학습한 문제 가중치 연산
    let correctCount = 0;
    let wrongCount = 0;

    qAttempts.forEach(log => {
        let isCorrect = false;
        if (log.details) {
            if (typeof log.details === 'object') {
                isCorrect = !!log.details.is_correct;
            } else {
                try {
                    const parsed = JSON.parse(log.details);
                    isCorrect = !!parsed.is_correct;
                } catch (e) { }
            }
        } else {
            isCorrect = (log.correct_count || 0) > 0;
        }

        if (isCorrect) {
            correctCount++;
        } else {
            wrongCount++;
        }
    });

    const formula = config.STUDIED_WEIGHT_FORMULA;
    let weight = (wrongCount * formula.wrongMultiplier) - (correctCount * formula.correctMultiplier);

    // 3. 최근 연속 정답에 따른 누적 가중 차감 연산 (최근 기록부터 탐색하여 끊어질 때까지의 연속 정답수 계산)
    let consecutiveCount = 0;
    for (let i = 0; i < qAttempts.length; i++) {
        let isCorrect = false;
        const log = qAttempts[i];
        if (log.details) {
            if (typeof log.details === 'object') {
                isCorrect = !!log.details.is_correct;
            } else {
                try {
                    const parsed = JSON.parse(log.details);
                    isCorrect = !!parsed.is_correct;
                } catch (e) { }
            }
        } else {
            isCorrect = (log.correct_count || 0) > 0;
        }

        if (isCorrect) {
            consecutiveCount++;
        } else {
            break; // 정답 연속성이 깨지면 탐색을 중단
        }
    }

    const limit = config.CONSECUTIVE_CORRECT_LIMIT || 3;
    const penaltyUnit = config.CONSECUTIVE_CORRECT_PENALTY || 1.0;
    const maxPenalty = config.MAX_CONSECUTIVE_PENALTY || 5.0;

    if (consecutiveCount >= limit) {
        // 연속 정답 3회차부터 매 1회 증가마다 가중치가 추가 차감되며 최대 maxPenalty(5.0) 한도까지 가중 감점됨
        const cumulativePenalty = Math.min((consecutiveCount - limit + 1) * penaltyUnit, maxPenalty);
        weight -= cumulativePenalty;
    }

    // 4. 하한값 제한
    return Math.max(weight, formula.minWeight);
}

/**
 * 🔄 문제별 롤링 가중치를 반영한 가중 비복원 추출 기반의 셔플을 수행합니다. (Weighted Random Sampling without replacement)
 */
function weightedShuffle(code, array) {
    if (!array || array.length === 0) return [];

    const list = [...array];
    const result = [];

    // 1. 각 문제의 롤링 가중치를 미리 연산
    const weightsMap = {};
    list.forEach(q => {
        weightsMap[q.qId] = calculateQuestionWeight(code, q.qId);
    });

    // 2. 가중치가 음수일 때 비복원 추출 확률 계산이 불가능하므로 최소값 양수 보정 처리
    let minW = Infinity;
    list.forEach(q => {
        const w = weightsMap[q.qId];
        if (w < minW) minW = w;
    });

    // 가중치가 가장 낮은 문제도 최소 0.1의 선택 확률을 확보하도록 offset 설정
    const offset = minW < 0 ? -minW + 0.1 : 0.1;
    const positiveWeights = {};
    list.forEach(q => {
        positiveWeights[q.qId] = weightsMap[q.qId] + offset;
    });

    // 3. 비복원 추출 루프
    while (list.length > 0) {
        let totalWeight = 0;
        list.forEach(q => {
            totalWeight += positiveWeights[q.qId];
        });

        let r = Math.random() * totalWeight;
        let cumulative = 0;
        let selectedIdx = -1;

        for (let i = 0; i < list.length; i++) {
            cumulative += positiveWeights[list[i].qId];
            if (r <= cumulative) {
                selectedIdx = i;
                break;
            }
        }

        if (selectedIdx === -1) {
            selectedIdx = list.length - 1;
        }

        result.push(list[selectedIdx]);
        list.splice(selectedIdx, 1);
    }

    return result;
}

/**
 * API 서버로부터 대시보드 데이터를 로드한 후 초기화를 구동합니다.
 * 서버에 연결할 수 없는 경우, 로컬 폴백을 시도합니다.
 */
function loadDashboardDataAndInit(code) {
    DashboardCtx.active = code;
    // [설계 의도] 이 스크립트는 대시보드 페이지뿐 아니라 오답 복습 스케줄러 등 독립 페이지에서도
    // 공용 유틸리티(테마, 이미지 편집 등)를 쓰기 위해 함께 로드됩니다. 기출문제 아코디언 컨테이너가
    // 없는 페이지에서는 이 초기화(및 "나의 기출 분석 리포트" 카드 등 대시보드 전용 UI 주입)를 건너뜁니다.
    const accordionContainer = $id('accordionContainer') || $id('accordion-container');
    if (!accordionContainer) return;

    const subject = code || window.SUBJECT_CODE || "DB";
    const type = window.DASHBOARD_TYPE || "frequent";

    // API 주소 구성
    const apiUrl = `/api/dashboard?subject=${subject}&type=${type}`;

    fetch(apiUrl)
        .then(response => {
            if (!response.ok) throw new Error("HTTP error " + response.status);
            return response.json();
        })
        .then(data => {
            DashboardCtx.active = code;
            dctx().dashboardData = data;
            initDashboard(code);
        })
        .catch(error => {
            DashboardCtx.active = code;
            console.warn("[경고] API 서버 연동 실패. 로컬 폴백 모드로 구동을 시도합니다.", error);
            // 만약 HTML 내부에 기존 window.dashboardData가 이미 정의되어 있다면 로드
            if (window.dashboardData) {
                dctx().dashboardData = window.dashboardData;
                initDashboard(code);
            } else {
                const container = $id('accordionContainer') || $id('accordion-container');
                if (container) {
                    container.innerHTML = '<div style="padding: 3rem 2rem; text-align: center; color: var(--text-secondary); font-size: 0.95rem; line-height: 1.8;">' +
                        '⚠️ API 서버가 구동되지 않았거나 로컬 파일로 열려 있습니다.<br>' +
                        '프로젝트 루트 디렉토리에서 <code style="background: rgba(255,255,255,0.08); padding: 0.2rem 0.4rem; border-radius: 4px; color: #ef4444; font-family: monospace;">python server.py</code>를 실행하신 후,<br>' +
                        '<a href="http://localhost:8000/reports/' + window.location.pathname.split('/').pop() + '" style="color: #8b5cf6; text-decoration: underline; font-weight: 600;">여기(로컬 호스트 주소)</a>로 접속해 주시면 정상 가동됩니다.' +
                        '</div>';
                }
            }
        });
}

/**
 * 1. 대시보드 초기 셋업
 */
function initDashboard(code) {
    DashboardCtx.active = code;
    // 1) 상단 내비게이션 및 모드 스위치 초기화
    initDashboardNav();

    // 2) 전체 문제 개수 뱃지 계산 및 세팅
    setupStatsBadges(code);

    // 3) 퀴즈 통계 로드 및 병합 후 렌더링 시작
    loadQuizStatsAndMerge(code).then(() => {
        DashboardCtx.active = code;
        renderDashboard(code);
        if (typeof initGamification === 'function') {
            initGamification(code);
        }
        injectQuestionSearchBox(code);
    });
}

/**
 * 1-A. 백엔드 통계 API 정보와 LocalStorage 백업 이력을 병합(Hybrid Merge)합니다.
 * render.com의 DB 영속성 초기화 리스크를 방어하기 위함입니다.
 */
function loadQuizStatsAndMerge(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const subject = code || window.SUBJECT_CODE || "DB";

    // [설계 의도] 시간 문자열을 UTC 타임스탬프로 통일하여 정합성 비교를 수행하는 헬퍼 함수
    const getUTCTime = (dateStr) => {
        if (!dateStr) return 0;
        let standardized = dateStr;
        if (!dateStr.includes('T') && dateStr.includes(' ')) {
            standardized = dateStr.replace(' ', 'T') + 'Z';
        } else if (!dateStr.endsWith('Z') && dateStr.includes('T')) {
            standardized = dateStr + 'Z';
        }
        const t = new Date(standardized).getTime();
        return isNaN(t) ? 0 : t;
    };

    // [설계 의도] "나의 풀이 이력" 팝업에 연도별 모의고사로 푼 이력도 함께 보여주기 위해,
    // 통계 집계(recalculateQuizSummaryAndStats)에는 관여하지 않는 별도 버퍼(window.yearlyExamQuestionLogs)로
    // 모의고사 이력을 문항 단위로 쪼개어 따로 적재합니다. quiz_history 기반 통계/가중치 계산 로직에는
    // 영향을 주지 않고, 문항 상세 화면의 이력 리스트에서만 병합해 사용합니다.
    const yearlyExamLogsPromise = fetch('/api/yearly-exam/history')
        .then(res => res.ok ? res.json() : [])
        .catch(() => [])
        .then(examList => {
            const questionLogs = [];
            (Array.isArray(examList) ? examList : []).forEach(exam => {
                let examDetails = [];
                try {
                    examDetails = (typeof exam.details === 'string') ? JSON.parse(exam.details) : (exam.details || []);
                } catch (e) {
                    examDetails = [];
                }
                examDetails.forEach(detail => {
                    if (!detail.q_id) return;
                    questionLogs.push({
                        created_at: exam.created_at,
                        details: {
                            q_id: detail.q_id,
                            is_correct: detail.is_correct,
                            user_choice: detail.user_answer
                        }
                    });
                });
            });
            ctx.yearlyExamQuestionLogs = questionLogs;
        });

    return fetch(`/api/quiz/stats?subject=${subject}`)
        .then(res => {
            if (!res.ok) throw new Error("HTTP error " + res.status);
            return res.json();
        })
        .then(data => Promise.all([data, yearlyExamLogsPromise]))
        .then(([data]) => {
            const mergedLogs = [];
            const serverLogs = data.logs || [];

            serverLogs.forEach(log => {
                if (log.created_at) {
                    let parsedDetails = log.details;
                    if (typeof log.details === 'string') {
                        try {
                            parsedDetails = JSON.parse(log.details);
                        } catch (e) {
                            console.warn("Failed to parse log details", e);
                        }
                    }
                    mergedLogs.push({
                        ...log,
                        details: parsedDetails
                    });
                }
            });

            // 시간 정렬을 위해 정밀화된 UTC 타임스탬프 순으로 정렬 (오직 서버 데이터베이스(DB) 기준 일관성 유지)
            mergedLogs.sort((a, b) => getUTCTime(b.created_at) - getUTCTime(a.created_at));
            ctx.quizFullHistoryList = mergedLogs;

            // 데이터베이스(서버 로그)를 전적으로 활용하여 실시간 재카운팅(집계)
            // (집계 결과는 아코디언 항목별 📝 퀴즈 이력 뱃지에서 계속 사용됩니다)
            recalculateQuizSummaryAndStats(code);
        })
        .catch(error => {
            console.error("[퀴즈 통계 오류] 퀴즈 통계 API 조회 실패.", error);
            ctx.quizFullHistoryList = [];
            recalculateQuizSummaryAndStats(code);
        });
}

/**
 * ctx.quizFullHistoryList(최종 마스터 로그 배열)를 기반으로
 * 인스턴스별 통계 변수(ctx.quizStats, ctx.quizSummary)를 직접 전수 재계산(집계)합니다.
 */
function recalculateQuizSummaryAndStats(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const conceptStats = {};
    let totalAttempts = 0;
    let totalCorrect = 0;
    let totalSolved = 0;

    (ctx.quizFullHistoryList || []).forEach(log => {
        // 1) 이 로그가 가리키는 문제 ID가 무엇인지 확인
        let qId = null;
        if (log.details) {
            if (typeof log.details === 'object') {
                qId = log.details.q_id;
            } else {
                try {
                    const parsed = JSON.parse(log.details);
                    qId = parsed.q_id;
                } catch (e) { }
            }
        }

        // 2) 이 q_id를 포함하고 있는 모든 concept들을 dashboardData에서 탐색
        let targetConcepts = [];
        if (qId && ctx.dashboardData) {
            const parts = qId.split('_'); // [year, num]
            if (parts.length === 2) {
                const yearVal = parts[0];
                const numVal = parts[1];
                ctx.dashboardData.forEach(d => {
                    const hasQ = d.questions && d.questions.some(q => String(q.year) === String(yearVal) && String(q.num) === String(numVal));
                    if (hasQ) {
                        targetConcepts.push(d.concept);
                    }
                });
            }
        }

        // 3) 만약 찾지 못했다면 폴백으로 로그에 기록된 원래 concept 사용
        if (targetConcepts.length === 0) {
            targetConcepts.push(log.concept || "기타");
        }

        // 4) 탐색된 모든 targetConcepts에 해당 로그의 점수를 각각 가중 누적
        targetConcepts.forEach(con => {
            if (!conceptStats[con]) {
                conceptStats[con] = {
                    concept: con,
                    attempt_count: 0,
                    total_correct: 0,
                    total_solved: 0,
                    last_attempt_at: log.created_at
                };
            }
            const s = conceptStats[con];
            s.attempt_count += 1;
            s.total_correct += (log.correct_count || 0);
            s.total_solved += (log.total_questions || 0);
            if (new Date(log.created_at) > new Date(s.last_attempt_at)) {
                s.last_attempt_at = log.created_at;
            }
        });

        // 5) 전체 시도 요약은 중복 없이 1회만 계산
        totalAttempts += 1;
        totalCorrect += (log.correct_count || 0);
        totalSolved += (log.total_questions || 0);
    });

    // ctx.quizStats 초기화 및 갱신
    ctx.quizStats = {};
    Object.keys(conceptStats).forEach(con => {
        const s = conceptStats[con];
        ctx.quizStats[con] = {
            attempt_count: s.attempt_count,
            avg_score: s.total_solved > 0 ? Math.round((s.total_correct * 100.0 / s.total_solved) * 10) / 10 : 0.0,
            last_attempt_at: s.last_attempt_at
        };
    });

    // ctx.quizSummary 갱신
    ctx.quizSummary = {
        total_attempts: totalAttempts,
        total_correct: totalCorrect,
        total_solved: totalSolved,
        avg_score: totalSolved > 0 ? Math.round((totalCorrect * 100.0 / totalSolved) * 10) / 10 : 0.0
    };

    // [설계 의도] Learning_History 등 이 파일 바깥의 다른 페이지가 여전히 bare
    // window.quizStats/window.quizSummary를 직접 읽습니다. 단독 과목 페이지(인스턴스 1개)에서는
    // 이 값이 항상 "그 과목의" 통계와 같으므로 안전하게 미러링합니다. 통합 뷰(인스턴스 5개)는
    // 이 bare 전역을 다른 페이지와 공유할 일이 없으므로 미러링돼도 무해합니다.
    window.quizStats = ctx.quizStats;
    window.quizSummary = ctx.quizSummary;
}

/**
 * 1-C. LocalStorage 캐시 및 서버 초기화
 */
window.resetQuizHistoryLocal = function () {
    if (confirm("정말 나의 퀴즈 풀이 이력(서버 기록 및 로컬 캐시 전체)을 초기화하시겠습니까?\n이 작업은 되돌릴 수 없습니다.")) {
        localStorage.removeItem('jolly_carson_quiz_history');
        alert("이력이 성공적으로 초기화되었습니다.");
        window.location.reload();
    }
}

/**
 * 1-D. 모바일 퀴즈 러너로 라우팅합니다.
 */
function startQuiz(sub, concept, event) {
    if (event) event.stopPropagation();
    window.location.href = `quiz_runner.html?subject=${sub}&concept=${encodeURIComponent(concept)}`;
}

/**
 * 2. 상단 헤더의 통계 뱃지 데이터 자동 계산
 */
function setupStatsBadges(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const topicCountEl = $id('topic-count-badge');
    const totalQuestionEl = $id('total-question-badge');

    if (topicCountEl && ctx.dashboardData) {
        topicCountEl.textContent = ctx.dashboardData.length;
    }

    if (totalQuestionEl && ctx.dashboardData) {
        const uniqueQuestions = new Set();
        ctx.dashboardData.forEach(item => {
            if (item.questions) {
                item.questions.forEach(q => {
                    uniqueQuestions.add(`${q.year}_${q.num}`);
                });
            }
        });
        totalQuestionEl.textContent = uniqueQuestions.size;
    }
}

/**
 * [설계 의도] 5대 과목 전체를 대상으로 오답 복습 스케줄러의 "오늘 복습 대상" 문항 총 개수를 집계합니다.
 * 네비게이션 배지는 모든 과목을 한 번에 다루는 오답 복습 페이지로 연결되므로, 특정 과목이 아닌 전체 합계를 보여줍니다.
 */
function fetchTotalSrsDueCount() {
    // [설계 의도] 과목마다 따로 호출하면 원격 Postgres 왕복 지연이 5배로 누적되어 메인 화면
    // 로딩이 느려집니다. subject=all 배치 모드로 한 번에 받아와 합산합니다.
    return fetch('/api/srs/due?subject=all')
        .then(res => res.ok ? res.json() : {})
        .catch(() => ({}))
        .then(bySubject => {
            return Object.values(bySubject || {}).reduce((sum, r) => sum + ((r.due || []).length), 0);
        });
}

/**
 * 5. 페이지 진입 시 내비게이션바 하이라이트 매핑
 */
function initDashboardNav() {
    const currentPath = window.location.pathname;

    // 오답 복습 배지 동적 삽입 연동
    const navBadges = document.getElementById('dynamic-nav-badges');
    if (navBadges && !document.getElementById('wrong-answers-badge')) {
        const wrongBadge = document.createElement('a');
        wrongBadge.id = 'wrong-answers-badge';
        wrongBadge.href = 'wrong_answers/index.html';
        wrongBadge.className = 'badge';
        wrongBadge.style.textDecoration = 'none';
        wrongBadge.style.background = 'rgba(239, 68, 68, 0.15)';
        wrongBadge.style.borderColor = 'rgba(239, 68, 68, 0.35)';
        wrongBadge.style.color = '#f87171';
        wrongBadge.style.fontWeight = '700';
        wrongBadge.style.borderStyle = 'solid';
        wrongBadge.style.borderWidth = '1px';
        wrongBadge.innerHTML = '❌ 오답 복습';

        const homeBadge = navBadges.querySelector('.home-badge');
        if (homeBadge) {
            homeBadge.parentNode.insertBefore(wrongBadge, homeBadge.nextSibling);
        } else {
            navBadges.appendChild(wrongBadge);
        }

        // [설계 의도] 오답 복습 스케줄러에서 "오늘 복습 대상"으로 잡힌 문항 총 개수를 비동기로 조회해
        // 배지 라벨에 덧붙입니다. 명칭 자체는 바꾸지 않고 개수만 괄호로 표시합니다.
        fetchTotalSrsDueCount().then(count => {
            const badgeEl = document.getElementById('wrong-answers-badge');
            if (badgeEl) badgeEl.innerHTML = `❌ 오답 복습(${count})`;
        });
    }

    // 연도별 모의고사 배지 동적 삽입 연동
    if (navBadges && !document.getElementById('yearly-exam-badge')) {
        const yearlyBadge = document.createElement('a');
        yearlyBadge.id = 'yearly-exam-badge';
        yearlyBadge.href = 'exam_mock/yearly_exam.html';
        yearlyBadge.className = 'badge';
        yearlyBadge.style.textDecoration = 'none';
        yearlyBadge.style.background = 'rgba(59, 130, 246, 0.15)';
        yearlyBadge.style.borderColor = 'rgba(59, 130, 246, 0.35)';
        yearlyBadge.style.color = '#60a5fa';
        yearlyBadge.style.fontWeight = '700';
        yearlyBadge.style.borderStyle = 'solid';
        yearlyBadge.style.borderWidth = '1px';
        yearlyBadge.innerHTML = '📅 연도별 모의고사';

        const wrongBadge = document.getElementById('wrong-answers-badge');
        if (wrongBadge) {
            wrongBadge.parentNode.insertBefore(yearlyBadge, wrongBadge.nextSibling);
        } else {
            const homeBadge = navBadges.querySelector('.home-badge');
            if (homeBadge) {
                homeBadge.parentNode.insertBefore(yearlyBadge, homeBadge.nextSibling);
            } else {
                navBadges.appendChild(yearlyBadge);
            }
        }
    }

    // [설계 의도] "전체 문제 롤링 시작" 버튼은 지문 검색창과 같은 줄에 배치되므로
    // (injectQuestionSearchBox 참고) 여기서는 더 이상 내비게이션 배지로 만들지 않습니다.

    // [설계 의도] "IT 용어 사전" 메인 화면 배지는 더 이상 노출하지 않습니다(사용 빈도가 낮아 제거 요청).
    // 단어장 기능 자체(reports/vocabulary/)와 관련 API는 그대로 유지되며, 필요 시 주소로 직접 접근 가능합니다.

    // [설계 의도] 빈출/공식 두 모드를 오가던 토글이 사라지고 항상 공식 범위순 페이지로만 연결되므로,
    // 과목 배지는 이제 정적 href만 보고 "현재 보고 있는 과목"인지 판단해 강조 표시합니다.
    const badges = document.querySelectorAll('.subject-badge');
    badges.forEach(badge => {
        const target = badge.getAttribute('href');
        if (target && currentPath.includes(target)) {
            badge.classList.add('accent');
            badge.style.color = '#ffffff';
            badge.style.background = 'rgba(139, 92, 246, 0.12)';
            badge.style.borderColor = 'rgba(139, 92, 246, 0.25)';
        } else {
            badge.classList.remove('accent');
            badge.style.color = '';
            badge.style.background = '';
            badge.style.borderColor = '';
        }
    });
}

/**
 * 6. 카테고리(대단원) 필터 기능
 */
function filterCategory(codeOrCategory, categoryMaybe) {
    // [설계 의도] 5개 단독 과목 페이지의 정적 HTML에 이미 박혀 있는 필터 버튼들은
    // onclick="filterCategory('all')"처럼 과목 코드 없이 인자 1개(카테고리)만 넘깁니다.
    // 그 HTML을 건드리지 않기 위해, 인자 1개로 호출되면 과목 코드를 window.SUBJECT_CODE에서
    // 추론하고, 인자 2개(새 통합 뷰에서 생성하는 호출)로 오면 그대로 (code, category)로 받습니다.
    const code = categoryMaybe !== undefined ? codeOrCategory : (window.SUBJECT_CODE || DashboardCtx.active);
    const category = categoryMaybe !== undefined ? categoryMaybe : codeOrCategory;
    DashboardCtx.active = code;
    const ctx = dctx();
    // 1) 필터 버튼 액티브 토글 (통합 뷰에서는 이 과목 섹션 안의 버튼만 토글)
    ctx.container.querySelectorAll('.filter-btn').forEach(btn => {
        btn.classList.remove('active');
        const btnTxt = btn.innerText.trim();
        if (btnTxt === category || (category === 'all' && btnTxt === '전체 대단원') || (category === '전체' && btnTxt === '전체')) {
            btn.classList.add('active');
        }
    });

    // 2) 필터링된 아코디언 재렌더링
    renderDashboard(code, category);
}

/**
 * 7. 아코디언 메인 목록 통합 렌더러
 */
function renderDashboard(code, filter = 'all') {
    DashboardCtx.active = code;
    const ctx = dctx();
    const container = $id('accordionContainer') || $id('accordion-container');
    if (!container || !ctx.dashboardData) return;

    container.innerHTML = '';
    const isOfficial = (window.DASHBOARD_TYPE === 'official');

    // 필터 조건 처리 ('all' 또는 '전체'는 모든 카테고리)
    const filteredData = ctx.dashboardData.filter(item => {
        if (filter === 'all' || filter === '전체') return true;
        return item.category === filter;
    });

    // 필터링된 카운트 헤더 동기화
    const countBadge = $id('topic-count-badge');
    if (countBadge) {
        countBadge.textContent = filteredData.length;
    }

    filteredData.forEach((item, index) => {
        // [버그 해결] 빈출순 데이터 등 global_idx가 누락된 데이터셋에서도 고유한 DOM ID를 가질 수 있도록
        // 루프 인덱스를 활용해 global_idx 값을 보장합니다.
        // DB의 global_idx가 NULL이 아니라 빈 문자열('')로 저장된 경우도 있어, 빈 문자열도 "누락"으로 취급해야 합니다.
        // 그렇지 않으면 모든 항목의 id가 "item-"으로 동일해져 getElementById가 항상 첫 항목만 반환합니다.
        if (item.global_idx === undefined || item.global_idx === null || item.global_idx === '') {
            item.global_idx = index;
        }
        const globalIdx = item.global_idx;
        const totalCount = item.count;
        const yearsStr = item.years && item.years.length > 0 ? item.years.join(', ') : '없음';

        const accordion = document.createElement('div');
        accordion.className = 'accordion-item';
        accordion.dataset.category = item.category;
        // [설계 의도] item-/viewer-body-/edit-btn- 이 3개 id는 범위에서 제외한 리치 에디터
        // 코드(onEditBtnClick/startEditQuestion 등)가 과목 코드 없이 그대로 참조합니다.
        // 그 코드를 건드리지 않기 위해 이 3개만 예외적으로 과목 코드 접미사 없이 유지하고,
        // 대신 이 파일의 새(리팩터링된) 코드 쪽에서 ctx.container로 스코프를 좁혀 조회합니다.
        accordion.id = `item-${globalIdx}`;

        // 연도별 기출 선택 버튼 생성
        let yearButtonsHtml = '';
        if (item.questions) {
            item.questions.forEach(q => {
                yearButtonsHtml += `
                    <button class="year-btn q-btn-${q.year}-${q.num}" id="btn-${code}-${globalIdx}-${q.year}-${q.num}" onclick="showQuestion('${code}', '${globalIdx}', ${q.year}, ${q.num}, this)">
                        ${q.year}년 <span class="num-label">${q.num}번</span>
                    </button>
                `;
            });
        }

        // 공식범위순 vs 빈출순 메타 정보 레이아웃 차별화
        let metaGridHtml = '';
        let rankBadgeText = '';

        if (isOfficial) {
            rankBadgeText = item.concept.split('.')[0]; // 예: "1-a"
            metaGridHtml = `
                <div class="meta-label">핵심 요약</div>
                <div class="meta-value">${item.core_concept}</div>
                <div class="meta-label">기출 연도</div>
                <div class="meta-value accent">${yearsStr}</div>
            `;
        } else {
            rankBadgeText = `RANK ${String(globalIdx + 1).padStart(2, '0')}`;
            metaGridHtml = `
                <div class="meta-label">출제 범위</div>
                <div class="meta-value accent">${item.scope}</div>
                <div class="meta-label">핵심 개념</div>
                <div class="meta-value" style="font-weight: 500; color: #ffffff;">${item.core_concept}</div>
                <div class="meta-label">출제 특징</div>
                <div class="meta-value">${item.features}</div>
                <div class="meta-label">기출 연도</div>
                <div class="meta-value">${yearsStr}년</div>
            `;
        }

        // 퀴즈 푼 이력 뱃지 구성 (정답률에 따른 다이나믹 네온 스타일 적용)
        const qStat = ctx.quizStats && ctx.quizStats[item.concept];
        let quizStatBadgeHtml = '';
        if (qStat && qStat.attempt_count > 0) {
            const glowColor = qStat.avg_score >= 80 ? 'rgba(16, 185, 129, 0.15)' : (qStat.avg_score >= 50 ? 'rgba(245, 158, 11, 0.15)' : 'rgba(239, 68, 68, 0.15)');
            const textColor = qStat.avg_score >= 80 ? 'var(--success)' : (qStat.avg_score >= 50 ? '#f59e0b' : '#ef4444');
            quizStatBadgeHtml = `
                <span class="quiz-stat-badge" style="background: ${glowColor}; color: ${textColor}; border: 1px solid ${textColor}40; padding: 0.25rem 0.5rem; border-radius: 4px; font-size: 0.75rem; font-weight: 700; white-space: nowrap;">
                    📝 ${qStat.attempt_count}회 (${qStat.avg_score}%)
                </span>
            `;
        }

        // 세부 아코디언 마크업 구조 결합
        accordion.innerHTML = `
            <button class="accordion-trigger" onclick="toggleAccordion('${code}', '${globalIdx}')">
                <div class="card-header-row">
                    <div class="card-title-group">
                        <span class="rank-badge">${rankBadgeText}</span>
                        <span class="concept-title">${item.concept}</span>
                        <span class="category-tag">${item.category}</span>
                        ${quizStatBadgeHtml}
                    </div>
                    <div style="display: flex; align-items: center; gap: 0.8rem;">
                        <span class="freq-count-badge">기출 ${totalCount}회</span>
                        <span class="arrow">▼</span>
                    </div>
                </div>
                <div class="card-meta-grid">
                    ${metaGridHtml}
                </div>
            </button>
            <div class="accordion-content">
                <div class="accordion-inner">
                    ${isOfficial ? `
                    <div>
                        <h4 class="section-title">출제 범위 및 핵심 특징</h4>
                        <p style="font-size: 0.9rem; color: var(--text-secondary); margin-top: 0.4rem; line-height: 1.6;">
                            <strong>세부 범위:</strong> ${item.scope}<br>
                            <strong>핵심 특징:</strong> ${item.features}
                        </p>
                    </div>
                    ` : ''}
                    <div>
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 1rem; margin-bottom: 0.4rem;">
                            <h4 class="section-title" style="margin: 0;">출제 문항 일람 (선택 시 아래에 표시)</h4>
                        </div>
                        <div class="year-grid" style="margin-top: 0.6rem;">
                            ${yearButtonsHtml}
                        </div>
                    </div>

                    <div class="inline-question-viewer hidden" id="viewer-${code}-${globalIdx}">
                        <div class="viewer-header" style="display: flex; justify-content: space-between; align-items: center;">
                            <span class="viewer-title" id="viewer-title-${code}-${globalIdx}"></span>
                            <div style="display: flex; align-items: center; gap: 0.5rem;">
                                <button class="viewer-edit-btn" id="edit-btn-${globalIdx}" onclick="onEditBtnClick('${globalIdx}', event)" style="background: rgba(139, 92, 246, 0.15); border: 1px solid rgba(139, 92, 246, 0.35); color: #ffffff; padding: 0.3rem 0.6rem; border-radius: 4px; font-size: 0.75rem; cursor: pointer; display: none; align-items: center; gap: 0.2rem; transition: all 0.2s; outline: none; font-family: inherit;">✏️ 수정</button>
                                <button class="viewer-close-btn" onclick="closeViewer('${code}', '${globalIdx}', event)">닫기 ✕</button>
                            </div>
                        </div>
                        <div class="viewer-body" id="viewer-body-${globalIdx}"></div>

                        <div class="viewer-image-wrapper" id="viewer-img-wrap-${code}-${globalIdx}">
                            <div onclick="toggleQuestionImageWrap('${code}', '${globalIdx}')" style="font-size: 0.8rem; color: var(--text-muted); margin-bottom: 0.6rem; font-weight: 700; cursor: pointer; user-select: none; display: inline-flex; align-items: center; gap: 0.3rem;">
                                <span id="viewer-img-toggle-icon-${code}-${globalIdx}">▶</span> 시험지 원본 이미지 (다이어그램 및 수식 확인용)
                            </div>
                            <div id="viewer-img-content-${code}-${globalIdx}" style="display: none;">
                                <img class="viewer-img" id="viewer-img-${code}-${globalIdx}" src="" alt="크롭 문제지 영역" onerror="hideImageContainer('${code}', '${globalIdx}')">
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        `;
        container.appendChild(accordion);
    });

    // 카테고리 필터를 바꿔도 기존에 입력해 둔 지문 검색어로 다시 필터링합니다.
    applyAccordionSearchFilter(code);
}

/**
 * 7-B. 지문(문제 본문) 검색 - 각 과목 페이지가 <script src="exam_db/{과목}_db.js">로 이미
 * 로드해 둔 전역 examDatabase({"연도_번호": "본문 텍스트"})를 그대로 재사용하므로 별도 API 호출이 없습니다.
 */
function injectQuestionSearchBox(code) {
    DashboardCtx.active = code;
    if ($id('qsearch-box')) return;

    const container = $id('accordionContainer') || $id('accordion-container');
    if (!container) return;

    const box = document.createElement('div');
    box.id = `qsearch-box-${code}`;
    box.className = 'qsearch-box';
    box.innerHTML = `
        <div class="qsearch-top-row">
            <div class="qsearch-input-row">
                <span class="qsearch-icon">🔍</span>
                <input type="text" id="qsearch-input-${code}" class="qsearch-input" placeholder="지문(문제 본문) 검색" autocomplete="off"
                    oninput="handleQuestionSearchInput('${code}', this.value)">
            </div>
            <button type="button" class="qsearch-rolling-btn" onclick="startGlobalRolling('${code}', event)">🔄 전체 문제 롤링 시작</button>
        </div>
        <div class="qsearch-results" id="qsearch-results-${code}" style="display: none;"></div>
    `;

    const filterSection = dctx().container.querySelector('.filter-section');
    if (filterSection) {
        filterSection.parentNode.insertBefore(box, filterSection);
    } else {
        container.parentNode.insertBefore(box, container);
    }

    document.addEventListener('click', (e) => {
        if (!box.contains(e.target)) {
            const resultsEl = document.getElementById(`qsearch-results-${code}`);
            if (resultsEl) resultsEl.style.display = 'none';
        }
    });
}

let qsearchDebounceTimer = null;
function handleQuestionSearchInput(code, value) {
    clearTimeout(qsearchDebounceTimer);
    qsearchDebounceTimer = setTimeout(() => runQuestionSearch(code, value), 150);
}

function qsearchEscapeHtml(str) {
    return str.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function runQuestionSearch(code, rawQuery) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const resultsEl = $id('qsearch-results');
    if (!resultsEl) return;

    const query = searchCollapseWhitespace(rawQuery);
    ctx.QSearchState.query = query;

    if (!query) {
        resultsEl.style.display = 'none';
        resultsEl.innerHTML = '';
        applyAccordionSearchFilter(code);
        return;
    }

    const db = ctx.examDatabase || (typeof examDatabase !== 'undefined' ? examDatabase : window.examDatabase);
    if (!db) {
        resultsEl.innerHTML = '<div class="qsearch-no-results">검색 가능한 지문 데이터가 없습니다.</div>';
        resultsEl.style.display = 'block';
        return;
    }

    const lowerQuery = query.toLowerCase();
    const strippedQuery = searchStripWhitespace(query).toLowerCase();
    const matches = [];
    for (const key in db) {
        const text = db[key];
        if (typeof text === 'string' && searchStripWhitespace(text).toLowerCase().includes(strippedQuery)) {
            matches.push({ key, text });
        }
    }

    matches.sort((a, b) => {
        const [ay, an] = a.key.split('_').map(Number);
        const [by, bn] = b.key.split('_').map(Number);
        return (by - ay) || (an - bn);
    });

    if (matches.length === 0) {
        resultsEl.innerHTML = '<div class="qsearch-no-results">검색 결과가 없습니다.</div>';
        resultsEl.style.display = 'block';
        applyAccordionSearchFilter(code);
        return;
    }

    const MAX_RESULTS = 30;
    const shown = matches.slice(0, MAX_RESULTS);
    let html = shown.map(({ key, text }) => {
        const [year, num] = key.split('_');
        const collapsedText = searchCollapseWhitespace(text);
        let idx = collapsedText.toLowerCase().indexOf(lowerQuery);
        if (idx === -1) idx = 0; // 공백 차이로만 일치한 경우, 문항 시작부터 스니펫을 보여줍니다.
        const snippetStart = Math.max(0, idx - 15);
        const rawSnippet = collapsedText.slice(snippetStart, idx + lowerQuery.length + 40);
        const snippet = qsearchEscapeHtml((snippetStart > 0 ? '…' : '') + rawSnippet);
        return `
            <div class="qsearch-result-item" onclick="jumpToSearchedQuestion('${code}', ${year}, ${num})">
                <span class="qsearch-result-tag">${year}년 ${num}번</span>
                <span class="qsearch-result-snippet">${snippet}</span>
            </div>
        `;
    }).join('');

    if (matches.length > MAX_RESULTS) {
        html += `<div class="qsearch-more-note">외 ${matches.length - MAX_RESULTS}건 더 있습니다. 검색어를 구체화해 보세요.</div>`;
    }

    resultsEl.innerHTML = html;
    resultsEl.style.display = 'block';
    applyAccordionSearchFilter(code);
}

/**
 * [설계 의도] 지문 검색어와 일치하는 기출문제가 하나라도 있는 중단원 카드만 아코디언 목록에 남기고
 * 나머지는 숨깁니다. 카테고리(대단원) 필터와 동시에 걸려도 되도록 renderDashboard() 끝에서도 호출됩니다.
 */
function applyAccordionSearchFilter(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const container = $id('accordionContainer') || $id('accordion-container');
    if (!container) return;

    const items = container.querySelectorAll('.accordion-item');
    const query = ctx.QSearchState.query;
    let emptyMsg = $id('qsearch-empty-msg');

    if (!query) {
        items.forEach(el => { el.style.display = ''; });
        if (emptyMsg) emptyMsg.style.display = 'none';
        return;
    }

    const db = ctx.examDatabase || (typeof examDatabase !== 'undefined' ? examDatabase : window.examDatabase);
    const strippedQuery = searchStripWhitespace(query).toLowerCase();
    const matchedGlobalIdx = new Set();

    if (db) {
        (ctx.dashboardData || []).forEach(item => {
            const hasMatch = (item.questions || []).some(q => {
                const text = db[`${q.year}_${q.num}`];
                return typeof text === 'string' && searchStripWhitespace(text).toLowerCase().includes(strippedQuery);
            });
            if (hasMatch) matchedGlobalIdx.add(String(item.global_idx));
        });
    }

    let visibleCount = 0;
    items.forEach(el => {
        const idx = el.id.replace(`item-`, '');
        const show = matchedGlobalIdx.has(idx);
        el.style.display = show ? '' : 'none';
        if (show) visibleCount++;
    });

    if (visibleCount === 0) {
        if (!emptyMsg) {
            emptyMsg = document.createElement('div');
            emptyMsg.id = `qsearch-empty-msg-${code}`;
            emptyMsg.className = 'qsearch-no-results';
            container.appendChild(emptyMsg);
        }
        emptyMsg.textContent = '검색어와 일치하는 기출문제가 있는 중단원이 없습니다.';
        emptyMsg.style.display = 'block';
    } else if (emptyMsg) {
        emptyMsg.style.display = 'none';
    }
}

function jumpToSearchedQuestion(code, year, num) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const resultsEl = $id('qsearch-results');
    if (resultsEl) resultsEl.style.display = 'none';

    const target = (ctx.dashboardData || []).find(item =>
        (item.questions || []).some(q => q.year === year && q.num === num)
    );
    if (!target) {
        alert('이 문항은 현재 공식 중단원 매핑에 포함되어 있지 않아 바로 이동할 수 없습니다.');
        return;
    }

    const globalIdx = target.global_idx;
    let item = ctx.container.querySelector(`#item-${globalIdx}`);
    if (!item && typeof filterCategory === 'function') {
        filterCategory(code, 'all');
        item = ctx.container.querySelector(`#item-${globalIdx}`);
    }
    if (!item) return;

    if (!item.classList.contains('active')) {
        toggleAccordion(code, String(globalIdx));
    }
    item.scrollIntoView({ behavior: 'smooth', block: 'start' });

    setTimeout(() => {
        const btn = document.getElementById(`btn-${code}-${globalIdx}-${year}-${num}`);
        showQuestion(code, String(globalIdx), year, num, btn);
    }, 350);
}

/**
 * 8. 아코디언 토글 제어 (대표 문제 자동 노출 탑재)
 */
function toggleAccordion(code, idx) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const item = ctx.container.querySelector(`#item-${idx}`);
    if (!item) return;

    const content = item.querySelector('.accordion-content');
    const isActive = item.classList.contains('active');

    // 2) 현재 아코디언 활성화 처리
    if (!isActive) {
        item.classList.add('active');

        // 대표 문제가 존재할 경우 대표 문제를 기본적으로 자동 노출
        const targetData = (ctx.dashboardData || []).find(d => String(d.global_idx) === String(idx));
        if (targetData && targetData.rep_question) {
            const activeBtn = item.querySelector(`.q-btn-${targetData.rep_year}-${targetData.rep_num}`) ||
                document.getElementById(`btn-${code}-${idx}-${targetData.rep_year}-${targetData.rep_num}`);
            showQuestion(code, idx, targetData.rep_year, targetData.rep_num, activeBtn);
        }

        content.style.maxHeight = content.scrollHeight + 1000 + 'px'; // 여유 마진 추가
    } else {
        // [잠재 리스크 보완] 일괄 닫기 로직이 주석처리 됨에 따라,
        // 이미 열려 있는 아코디언을 사용자가 다시 클릭했을 때 정상적으로 닫힐 수 있도록 예외 처리합니다.
        item.classList.remove('active');
        if (content) content.style.maxHeight = null;
    }
}

/**
 * 9. 개별 기출문항 클릭 시 상세 문제지 및 이미지 로드
 */
function showQuestion(code, idx, year, num, btnElement, isRollingTransition) {
    DashboardCtx.active = code;
    const ctx = dctx();
    if (!isRollingTransition) {
        // [설계 의도] 사용자가 아코디언에서 직접 수동으로 문항 단추를 클릭한 경우,
        // 기존 전체 롤링 세션 상태를 로컬 중단원 세션으로 전환될 수 있도록 플래그를 리셋합니다.
        if (ctx.rollingSession) {
            ctx.rollingSession.isGlobal = false;
            ctx.rollingSession.globalIdx = parseInt(idx);
        }
    }

    // 1) 연도별 클릭 버튼 액티브 스타일 교체
    const item = ctx.container.querySelector(`#item-${idx}`);
    if (item) {
        item.querySelectorAll('.year-btn').forEach(btn => btn.classList.remove('active-btn'));
    }
    if (btnElement) {
        btnElement.classList.add('active-btn');
    } else {
        const backupBtn = document.getElementById(`btn-${code}-${idx}-${year}-${num}`);
        if (backupBtn) backupBtn.classList.add('active-btn');
    }

    const key = `${year}_${num}`;
    const viewer = document.getElementById(`viewer-${code}-${idx}`);
    if (!viewer) return;

    // [설계 의도] 문항이 화면에 열린 시점을 풀이 소요시간 측정의 시작점으로 기록합니다.
    // 옵션 토글/재렌더링(renderLoadedQuestion) 시에는 갱신되지 않고, 문항을 새로 여는 이 시점에만 리셋됩니다.
    ctx.questionStartTimes[key] = Date.now();

    viewer.classList.remove('hidden');

    // 2) 타이틀 및 수정 버튼 상태 갱신
    const title = document.getElementById(`viewer-title-${code}-${idx}`);
    if (title) {
        title.innerText = `[상세 기출] ${year}년도 ${num}번 문항`;
    }

    // 수정 버튼 노출 및 데이터 매핑
    const editBtn = ctx.container.querySelector(`#edit-btn-${idx}`);
    if (editBtn) {
        editBtn.style.display = 'inline-flex';
        editBtn.dataset.qId = key;
        editBtn.innerText = "✏️ 수정"; // 편집 폼 상태에서 닫거나 전환 시 텍스트 리셋
    }

    const body = ctx.container.querySelector(`#viewer-body-${idx}`);
    if (body) {
        body.innerHTML = '<div style="color: var(--text-secondary); font-size: 0.9rem;">데이터베이스에서 문항 정보를 조회하는 중...</div>';
    }

    // 3) API 서버로부터 기출문제 본문 온디맨드 로딩
    fetch(`/api/question?id=${key}`)
        .then(response => {
            if (!response.ok) throw new Error("HTTP error " + response.status);
            return response.json();
        })
        .then(data => {
            DashboardCtx.active = code;
            // 보기 셔플용 인덱스 배열 생성 및 저장
            if (data && data.options && data.options.length > 0) {
                const indices = Array.from({ length: data.options.length }, (_, i) => i);
                data.shuffledIndices = shuffleArray(indices);
            }
            // 인스턴스 캐시에 저장
            ctx.loadedQuestions[key] = data;
            renderLoadedQuestion(code, idx, key);
        })
        .catch(error => {
            DashboardCtx.active = code;
            console.warn(`[경고] API를 통한 문제(${key}) 로드 실패. 로컬 폴백 시도.`, error);
            // 로컬 폴백
            let questionBody = "지문 정보를 읽어올 수 없습니다. API 서버 상태를 확인해 주세요.";
            const fallbackDb = ctx.examDatabase || (typeof examDatabase !== 'undefined' ? examDatabase : window.examDatabase);
            if (fallbackDb) {
                questionBody = fallbackDb[key] || questionBody;
            }

            // 로컬 폴백 시에도 간이 파싱 수행 및 캐싱
            const qAndO = splitQuestionAndOptionsFallback(questionBody);
            let shuffledIndices = null;
            if (qAndO.options && qAndO.options.length > 0) {
                const indices = Array.from({ length: qAndO.options.length }, (_, i) => i);
                shuffledIndices = shuffleArray(indices);
            }
            ctx.loadedQuestions[key] = {
                id: key,
                question: qAndO.question,
                options: qAndO.options,
                answer: qAndO.answer,
                explanation: null,
                shuffledIndices: shuffledIndices
            };

            renderLoadedQuestion(code, idx, key);
        });

    // 4) 원본 크롭 이미지 주소 바인딩 (여러 확장자를 순차 시도)
    bindQuestionImage(code, idx, key);
}

/**
 * [설계 의도] 캐싱된 문제 데이터를 상세 뷰어 영역에 보기 좋게 렌더링합니다.
 * 동시에 사용자가 클릭 가능한 보기 버튼과 답안 제출 및 채점 패널을 렌더링합니다.
 */
/**
 * 한국어 형식으로 일시를 포맷팅합니다.
 * 예시: 26년 6월 19일 3시 / 26년 6월 19일 3시 30분
 */
function formatKoreanDate(dateStr) {
    if (!dateStr) return '';
    let standardized = dateStr;
    // SQLite의 'YYYY-MM-DD HH:MM:SS' UTC 형식을 JS가 올바르게 UTC로 인식하도록 'Z' 보정
    if (!dateStr.includes('T') && dateStr.includes(' ')) {
        standardized = dateStr.replace(' ', 'T') + 'Z';
    } else if (!dateStr.endsWith('Z') && dateStr.includes('T')) {
        standardized = dateStr + 'Z';
    }
    const d = new Date(standardized);
    if (isNaN(d.getTime())) return dateStr;
    const yy = String(d.getFullYear()).slice(-2);
    const mm = d.getMonth() + 1;
    const dd = d.getDate();
    const hh = d.getHours();
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    const min = d.getMinutes();
    const minStr = min > 0 ? ` ${min}분` : '';
    return `${yy}년 ${mm}월 ${dd}일 ${h12}시${minStr}`;
}

/**
 * [설계 의도] 문항 중요도(상/중/하/예외)를 색상이 구분된 뱃지 HTML로 반환합니다.
 * review.js도 이 전역 함수를 그대로 재사용합니다(dashboard_common.js가 먼저 로드되므로).
 */
function getImportanceBadgeHtml(importance) {
    const d = importance || '중';
    const colors = {
        '상': { bg: 'rgba(239, 68, 68, 0.15)', border: 'rgba(239, 68, 68, 0.4)', color: '#f87171' },
        '중': { bg: 'rgba(251, 191, 36, 0.15)', border: 'rgba(251, 191, 36, 0.4)', color: '#fbbf24' },
        '하': { bg: 'rgba(52, 211, 153, 0.15)', border: 'rgba(52, 211, 153, 0.4)', color: '#34d399' },
        '예외': { bg: 'rgba(148, 163, 184, 0.15)', border: 'rgba(148, 163, 184, 0.4)', color: '#94a3b8' }
    };
    const c = colors[d] || colors['중'];
    return `<span class="importance-badge" style="background: ${c.bg}; border: 1px solid ${c.border}; color: ${c.color}; padding: 0.15rem 0.4rem; border-radius: 4px; font-size: 0.72rem; font-weight: 800; margin-right: 0.5rem; display: inline-block; vertical-align: middle;">중요도 ${d}</span>`;
}

/**
 * [설계 의도] 캐싱된 문제 데이터를 상세 뷰어 영역에 보기 좋게 렌더링합니다.
 * 동시에 사용자가 클릭 가능한 보기 버튼과 답안 제출 및 채점 패널을 렌더링합니다.
 */
function renderLoadedQuestion(code, idx, qId) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const data = ctx.loadedQuestions[qId];
    if (!data) return;

    const body = ctx.container.querySelector(`#viewer-body-${idx}`);
    if (!body) return;

    // 다음 문제 이동 버튼 준비 (랜덤 롤링 세션 기반)
    let nextQuestionButtonHtml = '';

    // 세션 조회 및 검증
    let session = ctx.rollingSession;
    let isSessionValid = false;

    if (session && session.isActive) {
        if (session.isGlobal) {
            // 글로벌 세션인 경우: 현재 문제(qId)가 글로벌 세션에 존재하는지만 체크
            isSessionValid = session.questions.some(sq => sq.qId === qId);
        } else {
            // 로컬 중단원 세션인 경우: 현재 중단원(idx)과 세션의 중단원이 일치하며,
            // 현재 중단원의 문제 목록 크기가 세션 문제 목록 크기와 동일하고, 문제 구성이 일치하는지 체크
            const localQsList = getConceptQuestionsList(code, idx);
            isSessionValid = (String(session.globalIdx) === String(idx)) &&
                (session.questions.length === localQsList.length) &&
                (session.questions.every(sq => localQsList.some(aq => aq.qId === sq.qId)));
        }
    }

    if (!isSessionValid) {
        // 기존 세션이 없거나 유효하지 않다면 새로 세션 개시
        // 아코디언에서 직접 개별 문항을 클릭해 진입한 상황이므로 강제로 "로컬 중단원 롤링 세션"으로 초기화합니다.
        const localQsList = getConceptQuestionsList(code, idx);
        if (localQsList.length > 0) {
            const otherQs = localQsList.filter(q => q.qId !== qId);
            const shuffledOthers = weightedShuffle(code, otherQs);
            const currentQ = localQsList.find(q => q.qId === qId);

            const newQs = [];
            if (currentQ) newQs.push(currentQ);
            newQs.push(...shuffledOthers);

            ctx.rollingSession = {
                isActive: true,
                questions: newQs,
                currentIndex: currentQ ? 0 : -1,
                isGlobal: false,
                globalIdx: parseInt(idx)
            };
            session = ctx.rollingSession;
        }
    } else {
        // 세션이 유효하다면 인덱스만 동기화
        const foundIdx = session.questions.findIndex(q => q.qId === qId);
        if (foundIdx > -1) {
            session.currentIndex = foundIdx;
        }
    }

    // 세션 인덱스를 바탕으로 다음 롤링 문제 버튼 생성
    if (session && session.isActive && session.currentIndex > -1) {
        if (session.currentIndex < session.questions.length - 1) {
            const nextQ = session.questions[session.currentIndex + 1];
            nextQuestionButtonHtml = `
                    <button onclick="moveToNextRollingQuestion('${code}', '${nextQ.globalIdx}', ${nextQ.year}, ${nextQ.num}, event)" style="background: var(--accent-gradient); border: none; color: #ffffff; padding: 0.35rem 0.8rem; border-radius: 4px; font-size: 0.75rem; font-weight: 700; cursor: pointer; transition: all 0.2s; font-family: inherit; display: inline-flex; align-items: center; gap: 0.2rem;" onmouseover="this.style.opacity='0.9'" onmouseout="this.style.opacity='1'">다음 문제 ➡️</button>
                `;
        } else {
            // 롤링 세션의 모든 문제를 다 푼 경우 새롭게 랜덤 롤링 시작
            if (session.questions.length > 1) {
                nextQuestionButtonHtml = `
                        <button onclick="restartRollingSession('${code}', event)" style="background: rgba(139, 92, 246, 0.2); border: 1px solid rgba(139, 92, 246, 0.4); color: #ffffff; padding: 0.35rem 0.8rem; border-radius: 4px; font-size: 0.75rem; font-weight: 700; cursor: pointer; transition: all 0.2s; font-family: inherit; display: inline-flex; align-items: center; gap: 0.2rem;" onmouseover="this.style.background='rgba(139, 92, 246, 0.3)'" onmouseout="this.style.background='rgba(139, 92, 246, 0.2)'">새 롤링 시작 🔄</button>
                    `;
            }
        }
    }

    // 질문 본문 렌더링 (신규 기출 뱃지 + 중요도 뱃지 추가)
    const isNewTrend = (data.is_new_trend === 1) || (window.NEW_TREND_MAPPING && window.NEW_TREND_MAPPING[qId] === 1);
    const newTrendBadge = isNewTrend ? `<span class="new-trend-badge" style="background: linear-gradient(135deg, #ec4899 0%, #db2777 100%); color: #ffffff; padding: 0.15rem 0.4rem; border-radius: 4px; font-size: 0.72rem; font-weight: 800; margin-right: 0.5rem; display: inline-block; vertical-align: middle; box-shadow: 0 2px 4px rgba(236, 72, 153, 0.3);">✨ 신규 기출</span>` : '';
    const importanceBadge = getImportanceBadgeHtml(data.importance);
    let htmlContent = `<div class="question-text" style="font-size: 0.95rem; line-height: 1.6; color: var(--text-primary); margin-bottom: 1rem; white-space: pre-wrap;">${newTrendBadge}${importanceBadge}${data.question}</div>`;

    // 이 문항의 풀이 완료(제출) 이력이 인스턴스 버퍼에 있는지 확인
    const submittedResult = ctx.quizSubmittedResults && ctx.quizSubmittedResults[qId];
    const isSubmitted = !!submittedResult;

    // 보기 리스트 렌더링
    if (data.options && data.options.length > 0) {
        htmlContent += `<div class="inline-options-container" style="display: flex; flex-direction: column; gap: 0.6rem; margin-bottom: 1.2rem;">`;

        const numSymbols = ["①", "②", "③", "④", "⑤"];
        ctx.currentDraftAnswers[qId] = ctx.currentDraftAnswers[qId] || [];
        const currentDraft = ctx.currentDraftAnswers[qId];

        // 셔플된 인덱스 배열 또는 순차 기본 배열을 이용
        const indices = data.shuffledIndices || Array.from({ length: data.options.length }, (_, i) => i);

        indices.forEach((oIdx, displayIdx) => {
            const opt = data.options[oIdx];
            const sym = numSymbols[displayIdx] || `${displayIdx + 1}`;
            const optNum = oIdx + 1;

            // 클래스 빌드 (선택 상태 및 제출 후 채점 결과 오버레이)
            let optClass = "inline-opt-btn";

            if (isSubmitted) {
                // 제출 완료 후 피드백 클래스
                const isCorrectOpt = Array.isArray(data.answer) ? data.answer.includes(optNum) : parseInt(data.answer) === optNum;
                const isUserSelected = submittedResult.userAnswer.includes(optNum);

                if (isCorrectOpt) {
                    optClass += " opt-correct"; // 실제 정답 (녹색 테두리)
                } else if (isUserSelected) {
                    optClass += " opt-wrong"; // 내가 고른 오답 (붉은 테두리)
                } else {
                    optClass += " opt-disabled"; // 미선택 및 비활성
                }
            } else {
                // 대기 중 선택 클래스
                const isSelected = currentDraft.includes(optNum);
                if (isSelected) optClass += " selected";
            }

            const clickHandler = isSubmitted ? '' : `onclick="handleInlineOptionClick('${code}', '${idx}', '${qId}', ${optNum}, event, this)"`;

            htmlContent += `
                <button class="${optClass}" ${clickHandler} style="width: 100%; outline: none; font-family: inherit; text-align: left;">
                    <span class="inline-opt-num">${sym}</span>
                    <span class="inline-opt-text">${opt}</span>
                </button>
            `;
        });
        htmlContent += `</div>`;
    }

    // 해당 문항의 모든 풀이 이력을 일반 퀴즈(quizFullHistoryList: 롤링 퀴즈+오답 복습)와
    // 연도별 모의고사(yearlyExamQuestionLogs) 양쪽에서 함께 모아 최신순으로 정렬합니다.
    const combinedHistoryLogs = [
        ...(ctx.quizFullHistoryList || []),
        ...(ctx.yearlyExamQuestionLogs || [])
    ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    const questionLogs = combinedHistoryLogs.filter(log => {
        if (!log.details) return false;
        // 신규 포맷
        if (log.details.q_id === qId) return true;
        // 구 포맷
        if (log.details.correct && log.details.correct.includes(qId)) return true;
        if (log.details.wrong && log.details.wrong.includes(qId)) return true;
        return false;
    });

    let historyHtml = '';
    if (questionLogs.length > 0) {
        historyHtml += `
            <div class="quiz-history-timeline-section" style="margin-top: 1.2rem; border-top: 1px solid rgba(255,255,255,0.06); padding-top: 0.8rem;">
                <div style="font-size: 0.8rem; color: var(--text-secondary); margin-bottom: 0.6rem; font-weight: 700; display: flex; align-items: center; gap: 0.3rem;">
                    ⏱️ 나의 풀이 이력
                </div>
                <ul class="timeline-list" style="list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 0.4rem;">
        `;
        const numSymbols = ["①", "②", "③", "④", "⑤"];
        questionLogs.forEach((log, logIdx) => {
            let text = '';
            const dateFormatted = formatKoreanDate(log.created_at);
            const isCorrect = log.details && (log.details.is_correct !== undefined ? log.details.is_correct : (log.details.correct && log.details.correct.includes(qId)));

            let itemColor, itemIcon;
            if (isSubmitted) {
                const resultText = isCorrect ? '맞음' : '틀림';
                const resultColor = isCorrect ? 'var(--success)' : '#ef4444';
                const resultIcon = isCorrect ? '✓' : '✕';
                itemColor = resultColor;
                itemIcon = resultIcon;

                if (log.details && log.details.user_choice) {
                    const choiceStr = log.details.user_choice.map(num => numSymbols[num - 1] || num).join(', ');
                    text = `${dateFormatted}에 ${choiceStr}번을 선택해서 <span style="color: ${resultColor}; font-weight: bold;">${resultText}</span>`;
                } else {
                    text = `${dateFormatted}에 답안을 제출해서 <span style="color: ${resultColor}; font-weight: bold;">${resultText}</span>`;
                }
            } else {
                itemColor = 'rgba(255,255,255,0.25)'; // 미제출 시 중립 컬러
                itemIcon = '⏱️';
                text = `${dateFormatted}에 풀었음`;
            }

            const displayStyle = logIdx >= 4 ? 'display: none !important;' : 'display: flex;';
            const extraClass = logIdx >= 4 ? `hidden-history-item-${code}-${qId}` : '';

            historyHtml += `
                <li class="${extraClass}" style="font-size: 0.8rem; color: var(--text-secondary); ${displayStyle} align-items: center; gap: 0.4rem; background: rgba(255,255,255,0.02); padding: 0.4rem 0.6rem; border-radius: 4px; border-left: 2px solid ${itemColor};">
                    <span style="color: ${itemColor}; font-weight: bold; font-size: 0.75rem;">[${itemIcon}]</span>
                    <span>${text}</span>
                </li>
            `;
        });

        if (questionLogs.length > 4) {
            historyHtml += `
                </ul>
                <div style="display: flex; justify-content: center; margin-top: 0.5rem;">
                    <button class="history-more-btn" onclick="toggleMoreHistory('${code}', '${qId}', this)" style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.12); color: var(--text-secondary); padding: 0.25rem 0.6rem; border-radius: 4px; font-size: 0.72rem; cursor: pointer; transition: all 0.2s; outline: none; font-family: inherit;">🔍 이력 더보기</button>
                </div>
            </div>
            `;
        } else {
            historyHtml += `
                </ul>
            </div>
            `;
        }
    }

    // 답안 제출 및 피드백 패널
    if (isSubmitted) {
        // 정답 피드백 렌더링 (정답일 때는 배너 미노출, 오답일 때만 노출)
        const statusClass = submittedResult.isCorrect ? 'correct' : 'wrong';

        if (!submittedResult.isCorrect) {
            htmlContent += `
                <div class="inline-quiz-feedback ${statusClass}">
                    ✕ 오답입니다. (정답: ${submittedResult.cAnsStr})
                </div>
            `;
        }

        htmlContent += `
            <div class="explanation-toggle-container" style="margin-top: 0.7rem;">
                <button class="explanation-toggle-btn" onclick="toggleExplanationCollapse(this)" style="background: rgba(139, 92, 246, 0.15); border: 1px solid rgba(139, 92, 246, 0.3); color: #c084fc; padding: 0.35rem 0.8rem; border-radius: 6px; font-size: 0.76rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 0.3rem; outline: none; transition: all 0.2s;">
                    <span>💡 해설보기</span>
                </button>
                <div class="inline-explanation-box" style="display: none; margin-top: 0.5rem;">
                    <strong>💡 정답 해설:</strong><br>${data.explanation || '등록된 해설이 없습니다.'}
                    <div class="ai-explain-section" style="margin-top: 0.6rem; padding-top: 0.6rem; border-top: 1px dashed rgba(139, 92, 246, 0.18);">
                        <button class="ai-explain-btn" id="ai-explain-trigger-${code}-${qId}" onclick="viewAiExplanation('${code}', '${qId}', 'ai-explain-box-${code}-${qId}')" style="background: none; border: none; color: #a78bfa; font-size: 0.72rem; font-weight: 700; cursor: pointer; padding: 0; font-family: inherit;">${data.ai_explanation ? '📖 AI 해설 보기' : '✨ AI 해설 생성'}</button>
                        <div id="ai-explain-box-${code}-${qId}" class="ai-explain-box" style="margin-top: 0.4rem;"></div>
                    </div>
                </div>
            </div>
            ${historyHtml}
            <div style="display: flex; gap: 0.5rem; justify-content: flex-end; margin-top: 0.8rem;">
                <button onclick="retryInlineQuestion('${code}', '${idx}', '${qId}', event)" style="background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.15); color: var(--text-secondary); padding: 0.35rem 0.8rem; border-radius: 4px; font-size: 0.75rem; cursor: pointer; transition: all 0.2s; font-family: inherit;">다시 풀기</button>
                ${nextQuestionButtonHtml}
            </div>
        `;
    } else {
        // 미제출 상태 제출 버튼
        htmlContent += `
            ${historyHtml}
            <div style="display: flex; justify-content: flex-end; margin-top: 0.2rem;">
                <button onclick="submitInlineAnswer('${code}', '${idx}', '${qId}', event)" class="inline-quiz-submit-btn">
                    💾 답안 제출
                </button>
            </div>
        `;
    }

    body.innerHTML = htmlContent;

    // 편집 버튼 텍스트 리셋
    const editBtn = ctx.container.querySelector(`#edit-btn-${idx}`);
    if (editBtn) editBtn.innerText = "✏️ 수정";

    updateAccordionContentHeight(ctx.container.querySelector(`#item-${idx}`));
}

/**
 * 9-A-0. 보기 텍스트를 드래그 선택 중일 때는 답안 토글을 막아 복사를 우선합니다.
 */
function handleInlineOptionClick(code, idx, qId, optNum, event, buttonEl) {
    if (event) event.stopPropagation();

    const sel = (window.getSelection && window.getSelection()) ? window.getSelection() : null;
    const hasSelection = !!(sel && !sel.isCollapsed && sel.toString && sel.toString().trim().length > 0);
    const clickedTextNode = !!(event && event.target && event.target.closest && event.target.closest('.inline-opt-text'));

    // 보기 텍스트 영역에서 실제 드래그 선택이 발생한 경우에만 토글을 차단합니다.
    if (hasSelection && clickedTextNode && buttonEl && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const selectionInsideButton = buttonEl.contains(range.startContainer) || buttonEl.contains(range.endContainer);
        if (selectionInsideButton) {
            return;
        }
    }

    // 이전 선택 범위를 정리해 다음 클릭이 안정적으로 동작하도록 합니다.
    if (sel && sel.removeAllRanges) sel.removeAllRanges();

    toggleInlineAnswer(code, idx, qId, optNum, event);
}

/**
 * 9-A. 인라인 문제 풀이에서 보기 선택을 토글합니다. (단일 선택 방식)
 */
function toggleInlineAnswer(code, idx, qId, optNum, event) {
    if (event) event.stopPropagation();
    DashboardCtx.active = code;
    const ctx = dctx();

    ctx.currentDraftAnswers[qId] = ctx.currentDraftAnswers[qId] || [];
    const currentDraft = ctx.currentDraftAnswers[qId];

    const valIdx = currentDraft.indexOf(optNum);
    if (valIdx > -1) {
        currentDraft.splice(valIdx, 1);
    } else {
        // 단일 선택 적용을 위해 배열을 비우고 하나만 담습니다.
        currentDraft.length = 0;
        currentDraft.push(optNum);
    }

    renderLoadedQuestion(code, idx, qId);
}

/**
 * 9-B. 인라인 퀴즈 답안을 채점하고 백엔드 + LocalStorage에 전송 저장합니다.
 */
function submitInlineAnswer(code, idx, qId, event) {
    if (event) event.stopPropagation();
    DashboardCtx.active = code;
    const ctx = dctx();

    const uAns = ctx.currentDraftAnswers[qId] || [];
    if (uAns.length === 0) {
        alert("답안을 선택해 주세요!");
        return;
    }

    const data = ctx.loadedQuestions[qId];
    if (!data) return;

    // 정답 계산
    let cAns = [];
    if (data.answer) {
        if (Array.isArray(data.answer)) {
            cAns = data.answer.sort();
        } else {
            cAns = [parseInt(data.answer)].sort();
        }
    }

    // 채점: 답안이 여러개인 경우는 여러개 중에 1개만 선택해도 답으로 인정해 줍니다.
    let isCorrect = false;
    if (uAns.length > 0) {
        if (cAns.length > 1) {
            isCorrect = uAns.some(ans => cAns.includes(ans));
        } else {
            isCorrect = JSON.stringify(uAns.sort()) === JSON.stringify(cAns);
        }
    }
    const numSymbols = ["①", "②", "③", "④", "⑤"];
    const cAnsStr = cAns.map(num => {
        const displayIdx = data.shuffledIndices ? data.shuffledIndices.indexOf(num - 1) : (num - 1);
        return numSymbols[displayIdx] || (displayIdx + 1);
    }).join(', ');

    // 제출 버퍼에 결과 기록
    ctx.quizSubmittedResults[qId] = {
        isCorrect: isCorrect,
        userAnswer: uAns,
        cAnsStr: cAnsStr
    };

    // 이 문항의 개념(concept) 탐색
    const subject = code || window.SUBJECT_CODE || "DB";
    const matchedConcept = (ctx.dashboardData || []).find(d => {
        const key = qId.split('_'); // [year, num]
        return d.questions && d.questions.some(q => String(q.year) === String(key[0]) && String(q.num) === String(key[1]));
    });
    const conceptName = matchedConcept ? matchedConcept.concept : '기타';

    // 문항이 열린 시점부터 제출 시점까지의 풀이 소요시간(초)
    const startTs = ctx.questionStartTimes && ctx.questionStartTimes[qId];
    const elapsedTime = startTs ? Math.max(0, Math.round((Date.now() - startTs) / 1000)) : null;

    // 이력 포맷 상세화 적용: details에 q_id, user_choice, correct_answer, is_correct, elapsed_time 적재
    const payload = {
        subject: subject,
        concept: conceptName,
        total_questions: 1,
        correct_count: isCorrect ? 1 : 0,
        wrong_count: isCorrect ? 0 : 1,
        details: {
            q_id: qId,
            user_choice: uAns,
            correct_answer: cAns,
            is_correct: isCorrect,
            elapsed_time: elapsedTime
        }
    };

    // 로컬스토리지 백업 저장 (서버 초기화 리스크 방지)
    try {
        const localHistoryStr = localStorage.getItem('jolly_carson_quiz_history');
        const localHistory = localHistoryStr ? JSON.parse(localHistoryStr) : [];
        const localPayload = {
            created_at: new Date().toISOString(),
            subject: subject,
            concept: conceptName,
            total_questions: 1,
            correct_count: isCorrect ? 1 : 0,
            wrong_count: isCorrect ? 0 : 1,
            details: {
                q_id: qId,
                user_choice: uAns,
                correct_answer: cAns,
                is_correct: isCorrect,
                elapsed_time: elapsedTime
            }
        };
        localHistory.push(localPayload);
        localStorage.setItem('jolly_carson_quiz_history', JSON.stringify(localHistory));
    } catch (e) {
        console.warn("[로컬스토리지 백업 실패]", e);
    }

    // 백엔드 API 제출 및 통계 실시간 비동기 리프레시
    fetch('/api/quiz/submit', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
    })
        .then(() => {
            return loadQuizStatsAndMerge(code);
        })
        .then(() => {
            DashboardCtx.active = code;
            renderLoadedQuestion(code, idx, qId);
            if (isCorrect) {
                if (typeof gamOnCorrectAnswer === 'function') {
                    gamOnCorrectAnswer(code, idx, qId);
                }
            } else {
                ctx.gamState.todaySolved = (ctx.gamState.todaySolved || 0) + 1;
                gamUpdateExpUI(code);
                if (typeof gamTriggerPetIncorrectMessage === 'function') {
                    gamTriggerPetIncorrectMessage(code);
                }
                if (typeof gamApplyPetAnimation === 'function') {
                    gamApplyPetAnimation(code, 'incorrect');
                }
            }
        })
        .catch(err => {
            DashboardCtx.active = code;
            console.error(err);
            renderLoadedQuestion(code, idx, qId);
            if (isCorrect) {
                if (typeof gamOnCorrectAnswer === 'function') {
                    gamOnCorrectAnswer(code, idx, qId);
                }
            } else {
                ctx.gamState.todaySolved = (ctx.gamState.todaySolved || 0) + 1;
                gamUpdateExpUI(code);
                if (typeof gamTriggerPetIncorrectMessage === 'function') {
                    gamTriggerPetIncorrectMessage(code);
                }
                if (typeof gamApplyPetAnimation === 'function') {
                    gamApplyPetAnimation(code, 'incorrect');
                }
            }
        });
}

/**
 * 9-C. 문제를 다시 풀기 위해 캐시를 클리어하고 상태를 리셋합니다.
 */
function retryInlineQuestion(code, idx, qId, event) {
    if (event) event.stopPropagation();
    DashboardCtx.active = code;
    const ctx = dctx();

    if (ctx.quizSubmittedResults) {
        delete ctx.quizSubmittedResults[qId];
    }
    if (ctx.currentDraftAnswers) {
        ctx.currentDraftAnswers[qId] = [];
    }

    // 다시 풀기 시 보기를 새로운 순서로 재셔플
    const data = ctx.loadedQuestions[qId];
    if (data && data.options && data.options.length > 0) {
        const indices = Array.from({ length: data.options.length }, (_, i) => i);
        data.shuffledIndices = shuffleArray(indices);
    }

    renderLoadedQuestion(code, idx, qId);
}

/**
 * [설계 의도] 수정 버튼 클릭 시 폼 제출 또는 편집 상태 전환을 관리합니다.
 */
function onEditBtnClick(idx, event) {
    if (event) event.stopPropagation();
    const editBtn = document.getElementById(`edit-btn-${idx}`);
    if (!editBtn) return;

    const qId = editBtn.dataset.qId;
    if (!qId) return;

    // 만약 현재 렌더링 영역이 편집 중인지 확인
    const body = document.getElementById(`viewer-body-${idx}`);
    const isEditing = body && body.querySelector('.edit-form-container') !== null;

    if (isEditing) {
        // 이미 수정 중인 상태에서 버튼을 다시 클릭하면 취소 처리
        cancelEditQuestion(idx, qId);
    } else {
        // 수정 모드 시작
        startEditQuestion(idx, qId);
    }
}

/**
 * [설계 의도] 질문/해설은 원래 순수 텍스트(개행만 포함)로 저장되어 있었으나, 리치 에디터 도입 이후에는
 * 이미지가 포함된 HTML로 저장됩니다. 편집창에 처음 표시할 때 기존 순수 텍스트는 HTML로 안전하게
 * 이스케이프하고 개행을 &lt;br&gt;로 치환하며, 이미 HTML(이미지 포함)로 저장된 값은 그대로 통과시킵니다.
 */
function toEditableHtml(raw) {
    if (!raw) return '';
    const looksLikeHtml = /<[a-z][\s\S]*>/i.test(raw);
    if (looksLikeHtml) return raw;

    const escaped = raw
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    return escaped.replace(/\n/g, '<br>');
}

/**
 * [설계 의도] 리치 에디터(contenteditable)에 붙여넣을 때, 클립보드에 이미지가 포함되어 있으면
 * base64 데이터 URL의 &lt;img&gt; 태그로 본문에 삽입하고, 이미지가 없으면 서식이 제거된 순수 텍스트만
 * 삽입합니다. 외부 문서(워드 등)의 스타일이 그대로 섞여 들어오는 것을 막기 위한 조치입니다.
 */
function handleRichEditorPaste(event) {
    event.preventDefault();
    const editorEl = event.currentTarget;
    const clipboardData = event.clipboardData;
    const items = clipboardData ? clipboardData.items : null;

    if (items) {
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
                const file = item.getAsFile();
                if (!file) continue;

                const reader = new FileReader();
                reader.onload = () => {
                    const inserted = insertHtmlAtCursor(`<img src="${reader.result}" style="max-width: 100%; border-radius: 4px; margin: 0.4rem 0; display: block;">`);
                    if (inserted) makeImageResizable(inserted);
                    refreshAccordionHeightFor(editorEl);
                };
                reader.readAsDataURL(file);
                return;
            }
        }
    }

    const text = clipboardData ? clipboardData.getData('text/plain') : '';
    if (text) insertTextAtCursor(text);
    refreshAccordionHeightFor(editorEl);
}

/**
 * [설계 의도] contenteditable 안의 실제 텍스트 노드만 골라냅니다(이미지·줄바꿈 태그 등 마크업은
 * 절대 건드리지 않기 위함). 서버에는 이 텍스트 노드들의 내용만 순수 문자열로 보내 띄어쓰기 교정을
 * 받고, 돌아온 결과를 같은 순서로 다시 textContent에 대입하므로 HTML 구조가 깨질 위험이 없습니다.
 */
function getEditableTextNodes(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) {
        if (node.textContent && node.textContent.trim().length > 0) {
            nodes.push(node);
        }
    }
    return nodes;
}

/**
 * [설계 의도] 편집창의 "🔤 지문·보기 띄어쓰기" 버튼 핸들러. 질문 본문(텍스트 노드 단위)과
 * 보기 입력창들의 값을 모아 서버의 Kiwi 기반 자동 띄어쓰기 API에 한 번에 보내고,
 * 돌아온 결과를 같은 위치에 그대로 반영합니다. 완벽한 맞춤법 교정이 목적이 아니라
 * "읽기 불편하지 않은 수준"으로만 보정하는 보조 기능입니다.
 */
async function autoSpaceQuestionAndOptions(idx) {
    const questionEl = document.getElementById(`edit-q-text-${idx}`);
    if (!questionEl) return;
    const optionInputs = Array.from(document.querySelectorAll(`.edit-opt-input-${idx}`));

    const textNodes = getEditableTextNodes(questionEl);
    const questionTexts = textNodes.map(n => n.textContent);
    const optionTexts = optionInputs.map(inp => inp.value);
    const allTexts = questionTexts.concat(optionTexts);

    if (!allTexts.some(t => t && t.trim())) return;

    const btn = document.getElementById(`autospace-btn-${idx}`);
    const originalLabel = btn ? btn.textContent : '';
    if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ 처리 중...';
    }

    try {
        const res = await fetch('/api/text/auto-space', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ texts: allTexts })
        });
        const data = await res.json();
        if (!data || !data.success) {
            alert((data && data.error) || '띄어쓰기 교정에 실패했습니다.');
            return;
        }

        const spaced = data.texts;
        textNodes.forEach((node, i) => { node.textContent = spaced[i]; });
        optionInputs.forEach((inp, i) => { inp.value = spaced[questionTexts.length + i]; });
        refreshAccordionHeightFor(questionEl);
    } catch (err) {
        console.error('띄어쓰기 교정 요청 실패', err);
        alert('띄어쓰기 교정 요청 중 오류가 발생했습니다.');
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = originalLabel;
        }
    }
}

/**
 * [설계 의도] 브라우저 네이티브 CSS `resize` 속성은 이미지 모서리의 아주 작은(몇 픽셀) 영역에서만
 * 커서가 바뀌고 아무 시각적 표시도 없어서, 실제로 사용자가 정확한 지점을 못 찾아 "커서가 안 바뀐다"는
 * 문제를 겪었습니다(edit-q-text 등에서 실측 확인). 그래서 이미지를 감싸는 wrapper에 눈에 보이는
 * 보라색 손잡이(핸들)를 직접 그려 넣고, 드래그로 가로폭을 조절하는 로직을 자체 구현합니다.
 * 세로는 비율 유지를 위해 auto로 둡니다. 이 wrapper/핸들은 편집 중에만 존재하는 임시 UI이며,
 * 저장 시(getRichEditorValue)에는 다시 벗겨내 순수 <img> 태그만 DB에 남도록 처리합니다.
 */
function makeImageResizable(img) {
    if (!img || !img.parentElement || img.parentElement.classList.contains('img-resize-wrap')) return;

    const wrap = document.createElement('span');
    wrap.className = 'img-resize-wrap';
    wrap.contentEditable = 'false';
    wrap.style.position = 'relative';
    wrap.style.display = 'inline-block';
    wrap.style.maxWidth = '100%';
    wrap.style.lineHeight = '0';

    img.parentNode.insertBefore(wrap, img);
    wrap.appendChild(img);
    img.style.resize = 'none';
    img.style.overflow = 'visible';

    const handle = document.createElement('span');
    handle.className = 'img-resize-handle';
    handle.title = '드래그해서 이미지 크기 조절';
    handle.style.position = 'absolute';
    handle.style.right = '2px';
    handle.style.bottom = '2px';
    handle.style.width = '22px';
    handle.style.height = '22px';
    handle.style.borderRadius = '5px';
    handle.style.background = 'rgba(139, 92, 246, 0.9)';
    handle.style.border = '2px solid #ffffff';
    handle.style.boxShadow = '0 1px 4px rgba(0,0,0,0.4)';
    handle.style.cursor = 'nwse-resize';
    handle.style.touchAction = 'none'; // 모바일에서 드래그 중 페이지 스크롤/줌과 충돌하지 않도록 함
    handle.style.zIndex = '5';
    wrap.appendChild(handle);

    // [설계 의도] 마우스(mousedown/mousemove/mouseup)와 터치(touchstart/touchmove/touchend)는
    // 서로 다른 이벤트 체계라서, 모바일에서는 mousedown만 등록해 두면 아예 반응하지 않습니다.
    // 두 입력 방식이 같은 리사이즈 로직(startResize)을 공유하도록 처리합니다.
    function startResize(clientX) {
        const startWidth = img.getBoundingClientRect().width;
        return function (currentX) {
            const newWidth = Math.max(40, Math.round(startWidth + (currentX - clientX)));
            img.style.width = newWidth + 'px';
            img.style.height = 'auto';
        };
    }

    handle.addEventListener('mousedown', function (e) {
        e.preventDefault();
        e.stopPropagation();
        const applyResize = startResize(e.clientX);

        function onMove(moveEvt) {
            applyResize(moveEvt.clientX);
        }
        function onUp() {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
        }
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    });

    handle.addEventListener('touchstart', function (e) {
        e.preventDefault();
        e.stopPropagation();
        const touch = e.touches[0];
        if (!touch) return;
        const applyResize = startResize(touch.clientX);

        function onTouchMove(moveEvt) {
            moveEvt.preventDefault();
            const t = moveEvt.touches[0];
            if (t) applyResize(t.clientX);
        }
        function onTouchEnd() {
            document.removeEventListener('touchmove', onTouchMove);
            document.removeEventListener('touchend', onTouchEnd);
            document.removeEventListener('touchcancel', onTouchEnd);
        }
        document.addEventListener('touchmove', onTouchMove, { passive: false });
        document.addEventListener('touchend', onTouchEnd);
        document.addEventListener('touchcancel', onTouchEnd);
    }, { passive: false });
}

function enableRichEditorImageResize(idx) {
    [`edit-q-text-${idx}`, `edit-q-explanation-${idx}`].forEach(elId => {
        const el = document.getElementById(elId);
        if (!el) return;
        el.querySelectorAll('img').forEach(img => makeImageResizable(img));
    });
}

/**
 * [설계 의도] 리치 에디터에 이미지를 붙여넣거나 타이핑으로 내용이 길어지면, 아코디언이 열릴 때
 * 미리 계산해 둔 max-height를 초과해 내용이 잘릴 수 있으므로 매 변경 시점에 다시 계산합니다.
 */
function refreshAccordionHeightFor(editorEl) {
    const item = editorEl.closest('[id^="item-"]');
    if (item) updateAccordionContentHeight(item);
}

/**
 * [설계 의도] 현재 커서(선택 영역) 위치에 HTML 조각(주로 붙여넣은 이미지)을 삽입하고,
 * 삽입된 내용 바로 뒤로 커서를 이동시켜 연속 입력이 자연스럽게 이어지도록 합니다.
 */
function insertHtmlAtCursor(html) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;

    const range = sel.getRangeAt(0);
    range.deleteContents();
    const fragment = range.createContextualFragment(html);
    const lastNode = fragment.lastChild;
    range.insertNode(fragment);

    if (lastNode) {
        range.setStartAfter(lastNode);
        range.setEndAfter(lastNode);
        sel.removeAllRanges();
        sel.addRange(range);
    }
    return lastNode;
}

/**
 * [설계 의도] 현재 커서 위치에 서식 없는 순수 텍스트 노드를 삽입합니다.
 */
function insertTextAtCursor(text) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;

    const range = sel.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(text);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.setEndAfter(textNode);
    sel.removeAllRanges();
    sel.addRange(range);
}

/**
 * [설계 의도] 상세 뷰어 영역을 인라인 편집이 가능한 리치 에디터(질문/해설) 및 input 폼으로 교체합니다.
 */
function startEditQuestion(idx, qId) {
    const data = window.loadedQuestions[qId];
    if (!data) return;

    const body = document.getElementById(`viewer-body-${idx}`);
    if (!body) return;

    let htmlContent = `
        <div class="edit-form-container" style="display: flex; flex-direction: column; gap: 1rem; padding: 0.5rem 0;">
            <div>
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.4rem;">
                    <label style="font-size: 0.85rem; color: #a78bfa; font-weight: bold;">❓ 질문 본문 수정</label>
                    <button type="button" id="autospace-btn-${idx}" onclick="autoSpaceQuestionAndOptions('${idx}')" title="지문과 보기의 띄어쓰기를 자동으로 교정합니다" style="background: rgba(139, 92, 246, 0.15); border: 1px solid rgba(139, 92, 246, 0.35); color: #ffffff; padding: 0.3rem 0.6rem; border-radius: 4px; font-size: 0.75rem; cursor: pointer; font-family: inherit;">🔤 띄어쓰기</button>
                </div>
                <div id="edit-q-text-${idx}" class="rich-editor" contenteditable="true" onpaste="handleRichEditorPaste(event)" oninput="refreshAccordionHeightFor(this)" style="width: 100%; min-height: 120px; max-height: 420px; overflow-y: auto; background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(139, 92, 246, 0.3); color: #ffffff; padding: 0.6rem; border-radius: 6px; font-size: 0.9rem; line-height: 1.5; outline: none; white-space: pre-wrap;">${toEditableHtml(data.question)}</div>
                <div style="font-size: 0.72rem; color: var(--text-muted); margin-top: 0.3rem;">텍스트와 이미지를 함께 붙여넣을 수 있습니다 (Ctrl+V)</div>
            </div>
            <div>
                <label style="font-size: 0.85rem; color: #a78bfa; font-weight: bold; display: block; margin-bottom: 0.6rem;">📋 보기(선택지) 수정</label>
                <div style="display: flex; flex-direction: column; gap: 0.5rem;">
    `;

    const numSymbols = ["①", "②", "③", "④", "⑤"];
    const options = data.options && data.options.length > 0 ? data.options : ["", "", "", ""];

    options.forEach((opt, oIdx) => {
        const sym = numSymbols[oIdx] || `${oIdx + 1}.`;
        // input 내의 쌍따옴표 이스케이프 처리
        const escapedOpt = opt.replace(/"/g, '&quot;');
        htmlContent += `
            <div style="display: flex; align-items: center; gap: 0.6rem;">
                <span style="color: #8b5cf6; font-weight: bold; font-size: 0.95rem; width: 20px; flex-shrink: 0; text-align: center;">${sym}</span>
                <input type="text" class="edit-opt-input-${idx}" value="${escapedOpt}" style="flex-grow: 1; background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(139, 92, 246, 0.2); color: #ffffff; padding: 0.5rem; border-radius: 4px; font-size: 0.85rem; outline: none; font-family: inherit;" />
            </div>
        `;
    });

    htmlContent += `
                </div>
            </div>
            <div style="display: flex; flex-direction: column; gap: 0.5rem;">
                <label style="font-size: 0.85rem; color: #a78bfa; font-weight: bold; display: block; margin-bottom: 0.2rem;">🔑 정답 수정 (복수 선택 가능)</label>
                <div id="edit-q-answer-${idx}" style="display: flex; gap: 1rem; flex-wrap: wrap; padding: 0.5rem; background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(139, 92, 246, 0.2); border-radius: 4px;">
                    ${[1, 2, 3, 4].map(n => {
        const sym = ["①", "②", "③", "④"][n - 1];
        const ansArr = Array.isArray(data.answer) ? data.answer : [];
        const checked = ansArr.includes(n) ? 'checked' : '';
        return `<label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; font-size: 0.9rem; color: #ffffff;">
                            <input type="checkbox" class="edit-answer-chk-${idx}" value="${n}" ${checked} style="accent-color: #8b5cf6; width: 16px; height: 16px; cursor: pointer;" />
                            ${sym}번
                        </label>`;
    }).join('')}
                </div>
            </div>
            <div>
                <label style="font-size: 0.85rem; color: #a78bfa; font-weight: bold; display: block; margin-bottom: 0.4rem;">🎯 중요도 수정</label>
                <select id="edit-q-importance-${idx}" style="background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(139, 92, 246, 0.3); color: #ffffff; padding: 0.5rem 0.7rem; border-radius: 6px; font-size: 0.85rem; outline: none; font-family: inherit;">
                    ${['상', '중', '하', '예외'].map(d => `<option value="${d}" ${(data.importance || '중') === d ? 'selected' : ''}>${d}</option>`).join('')}
                </select>
            </div>
            <div>
                <label style="font-size: 0.85rem; color: #a78bfa; font-weight: bold; display: block; margin-bottom: 0.4rem;">📝 해설 수정</label>
                <div id="edit-q-explanation-${idx}" class="rich-editor" contenteditable="true" onpaste="handleRichEditorPaste(event)" oninput="refreshAccordionHeightFor(this)" onmouseup="refreshAccordionHeightFor(this)" style="width: 100%; min-height: 150px; max-height: 800px; overflow-y: auto; resize: vertical; background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(139, 92, 246, 0.3); color: #ffffff; padding: 0.6rem; border-radius: 6px; font-size: 0.9rem; line-height: 1.5; outline: none; white-space: pre-wrap;">${toEditableHtml(data.explanation || '')}</div>
                <div style="font-size: 0.72rem; color: var(--text-muted); margin-top: 0.3rem;">텍스트와 이미지를 함께 붙여넣을 수 있습니다 (Ctrl+V)</div>
            </div>
            <div>
                <label style="font-size: 0.85rem; color: #a78bfa; font-weight: bold; display: block; margin-bottom: 0.6rem;">🖼️ 시험지 원본 이미지 수정</label>
                <div style="display: flex; align-items: flex-start; gap: 1rem; flex-wrap: wrap;">
                    <div id="edit-img-preview-wrap-${idx}" style="min-width: 120px; min-height: 90px; display: flex; align-items: center; justify-content: center;">
                        <img id="edit-img-preview-${idx}" src="" alt="현재 이미지" style="max-width: 220px; max-height: 160px; border-radius: 6px; border: 1px solid rgba(139, 92, 246, 0.3); display: none;" onerror="onEditImagePreviewError('${idx}')">
                        <div id="edit-img-empty-${idx}" style="font-size: 0.8rem; color: var(--text-muted);">등록된 이미지가 없습니다.</div>
                    </div>
                    <div style="display: flex; flex-direction: column; gap: 0.5rem;">
                        <input type="file" accept="image/png" id="edit-img-file-${idx}" onchange="onEditImageFileSelected('${idx}', event)" style="font-size: 0.8rem; color: #ffffff; max-width: 220px;">
                        <span style="font-size: 0.7rem; color: var(--text-muted);">PNG 파일만 지원됩니다</span>
                        <label style="display: flex; align-items: center; gap: 0.4rem; font-size: 0.8rem; color: var(--text-secondary); cursor: pointer;">
                            <input type="checkbox" id="edit-img-remove-${idx}" onchange="onEditImageRemoveToggled('${idx}')" style="accent-color: #8b5cf6; width: 14px; height: 14px; cursor: pointer;">
                            이미지 삭제
                        </label>
                    </div>
                </div>
            </div>
            <div style="display: flex; gap: 0.6rem; justify-content: flex-end; margin-top: 0.5rem;">
                <button onclick="saveEditQuestion('${idx}', '${qId}', event)" style="background: #8b5cf6; border: none; color: #ffffff; padding: 0.4rem 1rem; border-radius: 4px; font-size: 0.85rem; font-weight: bold; cursor: pointer; transition: all 0.2s;">💾 저장</button>
                <button onclick="cancelEditQuestion('${idx}', '${qId}', event)" style="background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.15); color: var(--text-secondary); padding: 0.4rem 1rem; border-radius: 4px; font-size: 0.85rem; cursor: pointer; font-family: inherit;">취소</button>
            </div>
        </div>
    `;

    body.innerHTML = htmlContent;
    initEditImagePreview(idx, qId);
    enableRichEditorImageResize(idx);

    const editBtn = document.getElementById(`edit-btn-${idx}`);
    if (editBtn) editBtn.innerText = "✕ 취소";

    updateAccordionContentHeight(document.getElementById(`item-${idx}`));
}

/**
 * [설계 의도] 수정 폼이 열릴 때 현재 등록된 이미지를 미리보기에 표시하고,
 * 이번 편집 세션에서의 이미지 변경 상태(신규 첨부/삭제 여부)를 초기화합니다.
 */
function initEditImagePreview(idx, qId) {
    window.pendingImageEdits = window.pendingImageEdits || {};
    window.pendingImageEdits[idx] = { dataUrl: null, remove: false };

    const img = document.getElementById(`edit-img-preview-${idx}`);
    const empty = document.getElementById(`edit-img-empty-${idx}`);
    if (!img) return;

    img.dataset.qId = qId;
    img.style.display = 'block';
    if (empty) empty.style.display = 'none';
    img.src = `/reports/images/${qId}.png?t=${Date.now()}`;
}

/**
 * [설계 의도] 수정 폼의 이미지 미리보기 로드가 실패하면(등록된 이미지 없음) 안내 문구를 대신 표시합니다.
 */
function onEditImagePreviewError(idx) {
    const img = document.getElementById(`edit-img-preview-${idx}`);
    const empty = document.getElementById(`edit-img-empty-${idx}`);
    if (img) img.style.display = 'none';
    if (empty) empty.style.display = 'block';
}

/**
 * [설계 의도] 사용자가 새 이미지 파일을 선택하면 base64 데이터 URL로 읽어 저장 시점까지 보관하고,
 * 미리보기를 즉시 새 이미지로 교체합니다. "삭제" 체크는 새 첨부가 우선하므로 해제합니다.
 */
function onEditImageFileSelected(idx, event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;

    if (file.type !== 'image/png') {
        alert("PNG 형식의 이미지 파일만 첨부할 수 있습니다.");
        event.target.value = '';
        return;
    }

    const reader = new FileReader();
    reader.onload = () => {
        window.pendingImageEdits = window.pendingImageEdits || {};
        window.pendingImageEdits[idx] = { dataUrl: reader.result, remove: false };

        const removeChk = document.getElementById(`edit-img-remove-${idx}`);
        if (removeChk) removeChk.checked = false;

        const img = document.getElementById(`edit-img-preview-${idx}`);
        const empty = document.getElementById(`edit-img-empty-${idx}`);
        if (img) {
            img.onerror = null;
            img.src = reader.result;
            img.style.display = 'block';
        }
        if (empty) empty.style.display = 'none';
    };
    reader.readAsDataURL(file);
}

/**
 * [설계 의도] "이미지 삭제" 체크박스 상태에 따라 저장 시 이미지 제거 여부를 결정하고,
 * 체크 해제 시에는 서버에 남아있는 기존 이미지를 다시 미리보기로 복원합니다.
 */
function onEditImageRemoveToggled(idx) {
    const removeChk = document.getElementById(`edit-img-remove-${idx}`);
    const isRemove = removeChk ? removeChk.checked : false;

    window.pendingImageEdits = window.pendingImageEdits || {};
    const state = window.pendingImageEdits[idx] || { dataUrl: null, remove: false };
    state.remove = isRemove;
    if (isRemove) state.dataUrl = null;
    window.pendingImageEdits[idx] = state;

    const fileInput = document.getElementById(`edit-img-file-${idx}`);
    if (fileInput) fileInput.value = '';

    const img = document.getElementById(`edit-img-preview-${idx}`);
    const empty = document.getElementById(`edit-img-empty-${idx}`);
    if (!img) return;

    if (isRemove) {
        img.style.display = 'none';
        if (empty) empty.style.display = 'block';
    } else {
        img.onerror = () => onEditImagePreviewError(idx);
        img.style.display = 'block';
        if (empty) empty.style.display = 'none';
        img.src = `/reports/images/${img.dataset.qId}.png?t=${Date.now()}`;
    }
}

/**
 * [설계 의도] Chrome은 contenteditable에서 줄을 합치거나 지울 때, 편집창의 글자색(흰색 등)을
 * <span style="color: rgb(255, 255, 255)">처럼 글자에 직접 박아 넣습니다. 이 서식이 저장되면
 * 라이트 테마에서 흰 배경에 흰 글씨가 되므로, 편집 중과 저장할 때 글자색·배경색·글꼴 서식을 지웁니다.
 * (굵게·밑줄 등 의미 있는 서식과 이미지 크기는 그대로 둡니다.)
 */
function stripRichEditorInlineStyles(root) {
    if (!root || !root.querySelectorAll) return;
    const STRIP = ['color', 'background-color', 'background', 'font-family', 'font-size', 'line-height', 'letter-spacing', 'caret-color'];
    root.querySelectorAll('[style]').forEach(node => {
        if (node.tagName === 'IMG' || node.closest('.img-resize-wrap')) return;
        STRIP.forEach(prop => node.style.removeProperty(prop));
        if (!node.getAttribute('style').trim()) node.removeAttribute('style');
    });
    root.querySelectorAll('font[color]').forEach(node => node.removeAttribute('color'));
}
if (!window.__richEditorStyleGuard) {
    window.__richEditorStyleGuard = true;
    document.addEventListener('input', (e) => {
        const editor = e.target && e.target.closest ? e.target.closest('.rich-editor') : null;
        if (editor) stripRichEditorInlineStyles(editor);
    });
}

/**
 * [설계 의도] 브라우저는 contenteditable 영역의 내용을 모두 지워도 빈 &lt;br&gt;을 남기는 경우가 있어,
 * 실제 텍스트나 이미지가 전혀 없으면 빈 문자열로 정규화해 해설 유무 판별(`data.explanation ?`) 등이
 * 잘못된 콘텐츠(줄바꿈만 있는 해설 상자 노출 등)를 만들지 않도록 합니다.
 */
function getRichEditorValue(elId) {
    const el = document.getElementById(elId);
    if (!el) return '';

    const hasImage = el.querySelector('img') !== null;
    const hasText = el.textContent.trim().length > 0;
    if (!hasImage && !hasText) return '';

    // [설계 의도] makeImageResizable()이 편집 중에만 씌운 리사이즈 핸들(wrapper span)은
    // DB에 저장되는 HTML에 남으면 안 되므로(읽기 전용 화면에 불필요한 핸들이 노출됨),
    // 복제본에서 wrapper를 벗겨내고 순수 <img>만 남긴 뒤 저장용 HTML을 만듭니다.
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.img-resize-wrap').forEach(wrap => {
        const img = wrap.querySelector('img');
        if (img) {
            img.style.resize = '';
            img.style.overflow = '';
            wrap.replaceWith(img);
        }
    });
    stripRichEditorInlineStyles(clone);
    return clone.innerHTML;
}

/**
 * [설계 의도] 수정한 질문, 보기, 정답, 해설을 수집하여 백엔드 API에 POST 요청을 보내 저장하고 화면을 갱신합니다.
 */
function saveEditQuestion(idx, qId, event) {
    if (event) event.stopPropagation();

    const qTextVal = getRichEditorValue(`edit-q-text-${idx}`);
    const optInputs = document.querySelectorAll(`.edit-opt-input-${idx}`);
    const optionsVal = [];
    optInputs.forEach(input => {
        optionsVal.push(input.value);
    });

    // 복수 정답 체크박스에서 선택된 값 수집
    const answerCheckboxes = document.querySelectorAll(`.edit-answer-chk-${idx}:checked`);
    const answerArr = Array.from(answerCheckboxes).map(chk => parseInt(chk.value));
    const explanationVal = getRichEditorValue(`edit-q-explanation-${idx}`);
    const importanceSelect = document.getElementById(`edit-q-importance-${idx}`);
    const importanceVal = importanceSelect ? importanceSelect.value : '중';

    const updateData = {
        id: qId,
        question: qTextVal,
        options: optionsVal,
        answer: answerArr,
        explanation: explanationVal,
        importance: importanceVal
    };

    const imageState = (window.pendingImageEdits && window.pendingImageEdits[idx]) || { dataUrl: null, remove: false };

    fetch('/api/question/update', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(updateData)
    })
        .then(response => {
            if (!response.ok) throw new Error("HTTP error " + response.status);
            return response.json();
        })
        .then(res => {
            if (!res.success) {
                alert("저장 실패: " + res.message);
                return Promise.reject(null);
            }

            // 로컬 캐시 데이터 즉시 동기화
            window.loadedQuestions[qId].question = qTextVal;
            window.loadedQuestions[qId].options = optionsVal;
            window.loadedQuestions[qId].answer = answerArr;
            window.loadedQuestions[qId].explanation = explanationVal;
            window.loadedQuestions[qId].importance = importanceVal;

            // 이미지가 새로 첨부되었거나 삭제 요청된 경우에만 별도 업로드 API 호출
            if (imageState.dataUrl) {
                return fetch('/api/question/upload-image', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: qId, image_data: imageState.dataUrl })
                }).then(r => r.json());
            } else if (imageState.remove) {
                return fetch('/api/question/upload-image', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: qId, delete: true })
                }).then(r => r.json());
            }
            return { success: true };
        })
        .then(imgRes => {
            if (imgRes && imgRes.success === false) {
                alert("문제 내용은 저장되었으나 이미지 저장에 실패했습니다: " + imgRes.message);
            } else {
                alert("기출문제가 성공적으로 저장되었습니다.");
            }
            if (window.pendingImageEdits) delete window.pendingImageEdits[idx];
            renderLoadedQuestion(idx, qId);
        })
        .catch(err => {
            if (err !== null) {
                console.error(err);
                alert("서버와 통신 중 오류가 발생하여 저장에 실패했습니다.");
            }
        });
}

/**
 * [설계 의도] 편집을 취소하고 원래 상태로 되돌립니다.
 */
function cancelEditQuestion(idx, qId, event) {
    if (event) event.stopPropagation();
    renderLoadedQuestion(idx, qId);
}

/**
 * 프론트엔드 폴백용 간이 문제/보기 분리 함수
 */
function splitQuestionAndOptionsFallback(bodyText) {
    const splitIndex = bodyText.search(/①|❶/);
    if (splitIndex === -1) {
        return { question: bodyText, options: [] };
    }

    const question = bodyText.substring(0, splitIndex).strip ? bodyText.substring(0, splitIndex).trim() : bodyText.substring(0, splitIndex);
    const optionsText = bodyText.substring(splitIndex);

    // 보기들을 ①, ②, ③, ④ 등의 기호를 기준으로 쪼갭니다.
    const parts = optionsText.split(/①|②|③|④|❶|❷|❸|❹/);
    const options = parts.map(p => p.trim()).filter(p => p.length > 0);

    return { question, options };
}

/**
 * 아코디언이 열려 있는 상태에서 컨텐츠 높이를 동적으로 재조정합니다.
 */
function updateAccordionContentHeight(item) {
    const content = item.querySelector('.accordion-content');
    if (content && item.classList.contains('active')) {
        content.style.maxHeight = content.scrollHeight + 500 + 'px';
    }
}

/**
 * 10. 기출문제 뷰어 이미지 없을 때 컨테이너 가림 처리
 */
/**
 * [설계 의도] images/ 폴더는 "{연도}_{문항번호}.png" 명명 규칙을 따릅니다(yearly_exam.js 등 다른
 * 소비자도 동일 규칙에 고정되어 있으므로 확장자는 png로 통일). 편집 후 즉시 갱신된 이미지가 보이도록
 * 캐시를 우회하는 타임스탬프 쿼리를 붙여 요청합니다.
 */
function bindQuestionImage(code, idx, qId) {
    const imgWrap = document.getElementById(`viewer-img-wrap-${code}-${idx}`);
    const img = document.getElementById(`viewer-img-${code}-${idx}`);
    const content = document.getElementById(`viewer-img-content-${code}-${idx}`);
    const icon = document.getElementById(`viewer-img-toggle-icon-${code}-${idx}`);
    if (!imgWrap || !img) return;

    imgWrap.style.display = 'flex';
    // [설계 의도] 같은 뷰어 슬롯에서 다른 문항으로 전환될 때 이전 문항에서 펼쳐뒀던 상태가
    // 그대로 남아있지 않도록, 새 이미지를 불러올 때마다 기본값인 "접힘"으로 초기화합니다.
    if (content) content.style.display = 'none';
    if (icon) icon.textContent = '▶';
    img.src = `/reports/images/${qId}.png?t=${Date.now()}`;
}

function hideImageContainer(code, idx) {
    const imgWrap = document.getElementById(`viewer-img-wrap-${code}-${idx}`);
    if (imgWrap) {
        imgWrap.style.display = 'none';
    }
}

/**
 * [설계 의도] 시험지 원본 이미지는 기본으로 접혀 있다가, 사용자가 다이어그램/수식 확인이
 * 필요할 때만 직접 펼쳐 보도록 합니다. .viewer-img에는 display:block !important 규칙이
 * 걸려 있어 img 자체의 인라인 style로는 숨길 수 없으므로, 감싸는 컨테이너를 토글합니다.
 * 펼친 뒤에는 아코디언의 max-height도 함께 갱신해 이미지가 잘리지 않게 합니다.
 */
function toggleQuestionImageWrap(code, idx) {
    const content = document.getElementById(`viewer-img-content-${code}-${idx}`);
    const icon = document.getElementById(`viewer-img-toggle-icon-${code}-${idx}`);
    if (!content || !icon) return;

    const isHidden = content.style.display === 'none';
    content.style.display = isHidden ? 'block' : 'none';
    icon.textContent = isHidden ? '▼' : '▶';

    const accordionItem = content.closest('.accordion-item');
    if (accordionItem) updateAccordionContentHeight(accordionItem);
}

/**
 * 11. 기출 상세 뷰어 영역 숨기기
 */
function closeViewer(code, idx, event) {
    if (event) event.stopPropagation();
    DashboardCtx.active = code;
    const ctx = dctx();

    const viewer = document.getElementById(`viewer-${code}-${idx}`);
    if (viewer) viewer.classList.add('hidden');

    const item = ctx.container.querySelector(`#item-${idx}`);
    if (item) {
        item.querySelectorAll('.year-btn').forEach(btn => btn.classList.remove('active-btn'));

        // 아코디언 컨텐트 스크롤 높이 재조정
        const content = item.querySelector('.accordion-content');
        if (content) {
            content.style.maxHeight = content.scrollHeight + 'px';
        }
    }
}

// 닫기 래퍼 호환용
function closeInlineViewer(code, idx, event) {
    closeViewer(code, idx, event);
}

/**
 * 12. 세부 토픽 목록 팝업 모달 열기
 */
window.openTopicListModal = function (code) {
    DashboardCtx.active = code || window.SUBJECT_CODE || DashboardCtx.active;
    const ctx = dctx();
    const modal = document.getElementById('topic-modal');
    const listEl = document.getElementById('modal-topic-list');
    if (!modal || !listEl || !ctx.dashboardData) return;

    listEl.innerHTML = '';

    ctx.dashboardData.forEach((item) => {
        const li = document.createElement('li');
        li.className = 'modal-topic-item';
        li.style.cursor = 'pointer';

        // 클릭 시 모달을 닫고 해당 아코디언으로 강제 스크롤 포커스 이동
        li.onclick = () => {
            closeTopicModal();

            // 필터링 적용 중 타겟 카테고리가 달라 가려져 있는 상태라면 필터를 강제 해제
            // (통합 뷰에서는 이 과목 섹션 안의 필터 버튼만 봐야 다른 과목의 활성 필터에 영향받지 않습니다)
            const activeFilterBtn = ctx.container.querySelector('.filter-btn.active');
            const activeFilter = activeFilterBtn ? activeFilterBtn.innerText.trim() : '전체';
            if (activeFilter !== '전체 대단원' && activeFilter !== '전체' && item.category !== activeFilter) {
                filterCategory(code, 'all');
            }

            setTimeout(() => {
                const itemEl = ctx.container.querySelector(`#item-${item.global_idx}`);
                if (itemEl) {
                    const trigger = itemEl.querySelector('.accordion-trigger');
                    const content = itemEl.querySelector('.accordion-content');
                    if (content && (!content.style.maxHeight || content.style.maxHeight === '0px')) {
                        if (trigger) trigger.click();
                    }
                    itemEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
            }, 200);
        };

        const countSuffix = window.DASHBOARD_TYPE === 'official' ? '개 문항 매핑' : '회 출제';
        li.innerHTML = `
            <span class="modal-topic-name">${item.concept}</span>
            <span class="modal-topic-count">${item.count}${countSuffix}</span>
        `;
        listEl.appendChild(li);
    });

    modal.style.display = 'flex';
    setTimeout(() => {
        modal.classList.add('show');
    }, 10);
};

/**
 * 13. 팝업 모달 닫기
 */
window.closeTopicModal = function (event) {
    const modal = document.getElementById('topic-modal');
    if (!modal) return;
    modal.classList.remove('show');
    setTimeout(() => {
        modal.style.display = 'none';
    }, 250);
};

// [삭제됨] 정답 및 테스트 이력 팝업 모달과 관련 로직은 사용자 요청에 의해 삭제되었습니다.


/**
 * ==========================================================================
 * 🎮 게이미피케이션 (EXP/Level 시스템 및 보물상자 이펙트)
 * ==========================================================================
 */

/**
 * GAM-1. 게이미피케이션 EXP/Level 시스템을 초기화합니다.
 */
function initGamification(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    ctx.gamState = {
        totalExp: 0,
        level: 1,
        expInLevel: 0,
        todaySolved: 0 // [설계 의도] 오늘 전 과목 총 푼 문제 수를 누적 관리하여 일일 학습 목표를 연동합니다.
    };

    // UI 주입
    gamInjectExpCard(code);
    gamInjectLevelUpOverlay(code);

    // [설계 의도]
    // 과목별로 분리된 경험치 시스템을 실현하기 위해, 과목 대시보드의 식별자(ctx.code)를
    // 기반으로 해당 과목의 경험치 정보만 골라서 API 요청을 보냅니다.
    const apiUrl = ctx.code ? `/api/quiz/total-exp?subject=${ctx.code}` : '/api/quiz/total-exp';

    // API 조회하여 EXP 데이터 업데이트 (오직 서버 데이터베이스(DB) 기준 일관성 유지)
    fetch(apiUrl)
        .then(res => res.ok ? res.json() : { total_exp: 0, level: 1, exp_in_level: 0, today_solved: 0 })
        .then(data => {
            DashboardCtx.active = code;
            const finalTotalExp = data.total_exp || 0;
            ctx.gamState.totalExp = finalTotalExp;
            ctx.gamState.level = Math.floor(finalTotalExp / 10) + 1;
            ctx.gamState.expInLevel = finalTotalExp % 10;
            ctx.gamState.todaySolved = data.today_solved || 0;
            gamUpdateExpUI(code);
        })
        .catch(err => {
            DashboardCtx.active = code;
            console.warn("[경고] 게이미피케이션 데이터 로드 실패. 기본값으로 구동합니다.", err);
            ctx.gamState.totalExp = 0;
            ctx.gamState.level = 1;
            ctx.gamState.expInLevel = 0;
            ctx.gamState.todaySolved = 0;
            gamUpdateExpUI(code);
        });
}

/**
 * GAM-2. EXP/Level 카드 UI를 생성하여 상단에 주입합니다. (포켓몬 응원 펫 연동)
 */
function gamInjectExpCard(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    // 이미 존재하면 스킵
    if ($id('gam-exp-card')) return;

    // 전역 설정에서 펫 목록 및 기본값 로드
    const petKeys = (window.APP_CONFIG && window.APP_CONFIG.PET_KEYS) || ['pikachu', 'charmander', 'squirtle', 'bulbasaur', 'growlithe', 'rotom', 'sirfetchd', 'metagross'];
    const defaultPet = gamGetDefaultPetForSubject(ctx.code);

    const petStorageKey = ctx.code ? `gam_selected_pet_${ctx.code}` : 'gam_selected_pet';
    let currentPetKey = localStorage.getItem(petStorageKey) || defaultPet;
    if (!petKeys.includes(currentPetKey)) currentPetKey = defaultPet;

    const activePet = gamGetPetProfile(currentPetKey);

    const card = document.createElement('div');
    card.id = `gam-exp-card-${code}`;
    card.className = 'gamification-exp-card';
    card.innerHTML = `
        <div class="gam-pet-widget" style="display: flex; align-items: center; cursor: pointer; position: relative; margin-right: 0.5rem;" onclick="gamCyclePet('${code}')" title="클릭 시 포켓몬 캐릭터 교체">
            <div class="gam-pet-avatar-wrapper" style="width: 54px; height: 54px; border-radius: 50%; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12); display: flex; align-items: center; justify-content: center; overflow: hidden; position: relative; transition: all 0.2s;">
                <img id="gam-pet-img-${code}" src="${activePet.src}" alt="${activePet.name}" style="width: 85%; height: 85%; object-fit: contain; transform: scale(1.1); transition: transform 0.2s;" />
            </div>
        </div>
        <div class="gam-level-badge" style="margin-left: auto;">
            <span class="gam-lv-label">LV</span>
            <span class="gam-lv-num" id="gam-lv-value-${code}">1</span>
        </div>
        <div class="gam-exp-wrapper">
            <div class="gam-exp-header">
                <span class="gam-exp-title">${ctx.name ? `🛡️ ${ctx.name} 경험치 (EXP)` : "🛡️ 수험생 경험치 (EXP)"}</span>
                <span class="gam-exp-value" id="gam-exp-text-${code}">0 / 10 EXP</span>
            </div>
            <div class="gam-exp-bar-bg">
                <div class="gam-exp-bar-fill" id="gam-exp-fill-${code}" style="width: 0%;"></div>
            </div>
            <!-- [설계 의도] 하루 학습 목표 150문항 게이지 바를 상단 카드 영역에 신설하여 결핍감과 완결 욕구를 자극합니다. -->
            <div class="gam-exp-header" style="margin-top: 0.6rem;">
                <span class="gam-exp-title" style="color: var(--text-secondary); font-size: 0.68rem; font-weight: 500;">🎯 일일 학습 목표 (150문항)</span>
                <span class="gam-exp-value" id="gam-goal-text-${code}" style="color: var(--text-secondary); font-size: 0.68rem; font-weight: 600;">0 / 150개</span>
            </div>
            <div class="gam-exp-bar-bg" style="height: 5px; background: rgba(255,255,255,0.04);">
                <div class="gam-exp-bar-fill" id="gam-goal-fill-${code}" style="width: 0%; background: linear-gradient(135deg, #10b981 0%, #059669 100%);"></div>
            </div>
        </div>
    `;

    // 이 과목 섹션 자신의 header 직후에 삽입 (통합 뷰에서는 과목마다 자기 섹션의 header여야 함)
    const header = ctx.container.querySelector('header') || document.querySelector('header');
    if (header) {
        header.parentNode.insertBefore(card, header.nextSibling);
    }
}

/**
 * GAM-3. 레벨업 전체화면 오버레이 DOM을 body에 주입합니다.
 */
function gamInjectLevelUpOverlay() {
    if (document.getElementById('gam-levelup-overlay')) return;

    const overlay = document.createElement('div');
    overlay.id = 'gam-levelup-overlay';
    overlay.className = 'hidden';
    overlay.innerHTML = `
        <div class="gam-beam"></div>
        <div class="gam-levelup-box">
            <h2 class="gam-levelup-title">LEVEL UP!</h2>
            <div class="gam-levelup-sub">새로운 경지에 도달했습니다!</div>
            <div class="gam-levelup-badge" id="gam-levelup-text">LV. 2</div>
        </div>
    `;
    document.body.appendChild(overlay);
}

/**
 * GAM-4. EXP UI 요소들을 현재 상태값으로 갱신합니다.
 */
function gamUpdateExpUI(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const { totalExp, level, expInLevel, todaySolved } = ctx.gamState;
    const expPercent = (expInLevel / 10) * 100;
    const nextLevelExp = level * 10;

    const lvValue = $id('gam-lv-value');
    const expText = $id('gam-exp-text');
    const expFill = $id('gam-exp-fill');

    if (lvValue) lvValue.textContent = level;
    if (expText) expText.textContent = `${totalExp} / ${nextLevelExp} EXP`;
    if (expFill) expFill.style.width = `${expPercent}%`;

    // 일일 학습 목표량 설정값 읽기 (폴백 기본값 150)
    const dailyGoal = (window.APP_CONFIG && window.APP_CONFIG.DAILY_STUDY_GOAL) || 150;

    // 일일 학습 목표 게이지 바 동적 업데이트
    const goalText = $id('gam-goal-text');
    const goalFill = $id('gam-goal-fill');

    const solvedVal = todaySolved || 0;
    const goalPercent = Math.min((solvedVal / dailyGoal) * 100, 100);

    if (goalText) goalText.textContent = `${solvedVal} / ${dailyGoal}개`;
    if (goalFill) {
        goalFill.style.width = `${goalPercent}%`;
        // 일일 목표를 100% 초과 달성했을 때 게이지 바에 화려한 골드 네온 그라데이션과 그림자를 줍니다.
        if (solvedVal >= dailyGoal) {
            goalFill.style.background = 'linear-gradient(135deg, #fbbf24 0%, #d97706 100%)';
            goalFill.style.boxShadow = '0 0 10px rgba(251, 191, 36, 0.7)';
        } else {
            goalFill.style.background = 'linear-gradient(135deg, #10b981 0%, #059669 100%)';
            goalFill.style.boxShadow = 'none';
        }
    }

    // 오늘 푼 문항 수에 맞게 펫 말풍선 멘트와 비주얼(스케일, 아우라) 갱신
    gamUpdatePetMessageByProgress(code, solvedVal);
}

// 펫 캐릭터들의 풀이 단계별 독려 메시지 정의 (0개 / 1~49개 / 50~99개 / 100~149개 / 150개 이상)
const PROGRESS_PET_MESSAGES = {
    'pikachu': [
        '오늘 학습을 시작해볼까요? 백만볼트 에너지를 충전 중이에요! ⚡',
        '피카! 첫 발걸음을 뗐군요! 가볍게 스파크를 튀기며 나아가봐요! ⚡',
        '삐까삐까! 벌써 이만큼 풀었네요! 몸에 전기 에너지가 넘치기 시작해요! ⚡',
        '대단해요! 조금만 더 하면 목표 달성이에요! 볼 전기 주머니가 번쩍번쩍! ⚡',
        '피카츄~!! 150문항 돌파 완료! 정말 짜릿한 하루네요! 최고의 수험생! 🏆⚡'
    ],
    'charmander': [
        '아직 불꽃이 작아요! 문제를 풀면서 열정의 불꽃을 키워볼까요? 🔥',
        '좋은 시작이에요! 꼬리의 불꽃이 조금씩 타오르고 있어요! 🔥',
        '화력이 올라옵니다! 집중해서 정답률도 같이 태워봐요! 🔥',
        '목표가 코앞이에요! 마지막 열정을 불태워 돌파해봐요! 🔥',
        '우와! 150문항 완성! 거대한 화염처럼 타오르는 합격의 기운! 🏆🔥'
    ],
    'squirtle': [
        '아직 등껍질 속에서 쉬고 있나요? 이제 물대포 장전하고 시작해요! 💦',
        '가볍게 첨벙첨벙 시작! 차근차근 등껍질처럼 견고한 실력을 쌓아봐요! 💦',
        '좋은 페이스예요! 꼬부기와 함께 파도 타듯 부드럽게 나아가요! 💦',
        '목표 달성까지 진짜 조금 남았어요! 마지막 물대포 슛! 💦',
        '축하해요! 150문항 돌파! 오답은 시원하게 파도로 다 쓸어버렸어요! 🏆🌊'
    ],
    'bulbasaur': [
        '아직 씨앗 상태네요. 문제를 풀어서 싹을 틔워볼까요? 🌱',
        '조금씩 줄기가 뻗어나가고 있어요! 아주 좋은 흐름이에요! 🌱',
        '꽃봉오리가 맺히기 시작했어요! 매일매일 자라나는 실력! 🌱',
        '목표가 머지않았어요! 마지막 넝쿨채찍으로 확 당겨볼까요? 🌱',
        '이상해씨~! 활짝 만개한 실력! 150문항 달성을 축하해요! 🏆🌸'
    ],
    'growlithe': [
        '보안 검사를 시작합니다! 오늘 풀이량 0건 감지, 어서 보초를 서볼까요? 🚨',
        '보안 순찰 개시! 한 문제 한 문제 꼼꼼히 검토하며 전진합시다! 🚨',
        '경계 구역 50% 통과! 오답 침입자 차단율이 점점 높아지고 있습니다! 🚨',
        '목표선 도달 임박! 침입자 및 오답 철저 봉쇄를 위해 힘내세요! 🚨',
        '완벽한 철통 보안 달성! 150문항 돌파로 완벽한 방어망이 구축되었습니다! 🏆🛡️'
    ],
    'rotom': [
        '시스템 대기 중... 로토무 폼 체인지를 위해 기기를 활성화해주세요! ⚙️',
        '부팅 시작! 데이터 분석 및 시스템 아키텍처 설계를 개시합니다! ⚙️',
        '성능 최적화 50% 완료! 하드웨어 연산 속도가 최고치에 도달 중입니다! ⚙️',
        '오버클럭 작동! 시스템 처리 한계 돌파를 위해 마지막 스퍼트! ⚙️',
        '초고속 연산 완료! 150문항 목표를 돌파하여 최고 효율을 달성했습니다! 🏆⚡'
    ],
    'sirfetchd': [
        '아직 대파 검을 뽑지 않았군요. 공정한 감리와 관리를 위해 집총합시다! ⚖️',
        '기사로서 첫 발을 내딛습니다! 사업 계획대로 차근차근 전진하겠습니다! ⚖️',
        '계약 의무 이행률 50% 돌파! 리스크 없는 완벽한 사업 관리가 진행 중입니다! ⚖️',
        '목표 완수가 눈앞입니다! 대파 창을 굳건히 쥐고 돌격합시다! ⚖️',
        '사업 대성공! 150문항 이정표를 정복하여 위대한 기사 작위를 수여받았습니다! 🏆⚔️'
    ],
    'metagross': [
        '데이터베이스 대기 중... 메타그로스의 인덱스 연산을 시작하세요! 🧠',
        '트랜잭션 가동! 일관성 있는 분석을 위해 데이터 검사를 시작합니다! 🧠',
        '연산 처리율 50% 돌파! 인덱스 튜닝이 아주 잘 되어가고 있군요! 🧠',
        '디스크 쓰기 작업 거의 완료! 목표 150문항 커밋이 코앞입니다! 🧠',
        '커밋 완료! 150문항 이정표를 완벽히 유지하며 트랜잭션이 성공적으로 완수되었습니다! 🏆🧠'
    ]
};

/**
 * 오늘 푼 문제 수(solvedVal)에 따라 펫의 말풍선 대사 및 이미지 스케일/필터 오라 효과를 업데이트합니다.
 */
function gamUpdatePetMessageByProgress(code, solvedVal) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const petStorageKey = ctx.code ? `gam_selected_pet_${ctx.code}` : 'gam_selected_pet';
    let defaultPet = 'pikachu';
    if (ctx.code === 'SC') defaultPet = 'growlithe';
    else if (ctx.code === 'DB') defaultPet = 'squirtle';
    else if (ctx.code === 'PM') defaultPet = 'sirfetchd';
    else if (ctx.code === 'SA') defaultPet = 'rotom';
    const currentPetKey = localStorage.getItem(petStorageKey) || defaultPet;

    // 일일 학습 목표량 설정값 읽기 (폴백 기본값 150)
    const dailyGoal = (window.APP_CONFIG && window.APP_CONFIG.DAILY_STUDY_GOAL) || 150;

    // 단계 산정 (목표 비례 동적 5단계 분기: 0% / ~33% / ~66% / ~99% / 100% 이상)
    let step = 0;
    if (solvedVal === 0) {
        step = 0;
    } else if (solvedVal < dailyGoal * 0.33) {
        step = 1;
    } else if (solvedVal < dailyGoal * 0.66) {
        step = 2;
    } else if (solvedVal < dailyGoal) {
        step = 3;
    } else {
        step = 4;
    }

    const msgs = PROGRESS_PET_MESSAGES[currentPetKey] || PROGRESS_PET_MESSAGES['pikachu'];
    const currentMsg = msgs[step];

    // 정답/오답으로 인한 특별 피드백 메시지 타이머가 없는 경우에만 일상 멘트를 대입합니다.
    if (!ctx.gamPetBubbleTimeout) {
        const bubble = $id('gam-pet-bubble-text');
        const runnerBubble = $id('gam-runner-pet-bubble-text');
        if (bubble) bubble.textContent = currentMsg;
        if (runnerBubble) runnerBubble.textContent = currentMsg;
    }

    // 펫 아바타 스케일 및 오라(Drop shadow) 실시간 변경
    const img = $id('gam-pet-img');
    const runnerImg = $id('gam-runner-pet-img');
    const wrapper = ctx.container.querySelector('.gam-pet-avatar-wrapper');

    [img, runnerImg].forEach(petImg => {
        if (!petImg) return;

        let scale = 1.1;
        let filterEffect = 'none';

        if (step === 0) {
            scale = 1.0;
            filterEffect = 'none';
        } else if (step === 1) {
            scale = 1.05;
            filterEffect = 'none';
        } else if (step === 2) {
            scale = 1.1;
            filterEffect = 'drop-shadow(0 0 5px rgba(139, 92, 246, 0.45))'; // 연보라빛 아우라
        } else if (step === 3) {
            scale = 1.15;
            filterEffect = 'drop-shadow(0 0 9px rgba(139, 92, 246, 0.75))'; // 강한 보라빛 아우라
        } else if (step === 4) {
            scale = 1.25;
            filterEffect = 'drop-shadow(0 0 12px rgba(251, 191, 36, 0.9))'; // 찬란한 황금빛 아우라
            petImg.classList.add('gam-pet-bounce-loop'); // 상시 바운스 루프 활성화
        }

        if (step < 4) {
            petImg.classList.remove('gam-pet-bounce-loop');
        }

        // 수동 교체 애니메이션 진행 중일 때(spin) transform을 강제 덮어쓰면 애니메이션이 씹힐 수 있으므로 클래스로 분리되게끔 처리
        if (!petImg.classList.contains('gam-pet-spin')) {
            petImg.style.transform = `scale(${scale})`;
        }
        petImg.style.filter = filterEffect;
    });

    // 아바타 원형 컨테이너의 테두리도 150개 이상 달성 시 골드로 하이라이팅
    if (wrapper) {
        if (step === 4) {
            wrapper.style.borderColor = 'rgba(251, 191, 36, 0.6)';
            wrapper.style.background = 'rgba(251, 191, 36, 0.08)';
            wrapper.style.boxShadow = '0 0 8px rgba(251, 191, 36, 0.3)';
        } else {
            wrapper.style.borderColor = 'rgba(255,255,255,0.12)';
            wrapper.style.background = 'rgba(255,255,255,0.06)';
            wrapper.style.boxShadow = 'none';
        }
    }
}

/**
 * GAM-5. 정답 제출 시 호출되는 메인 게이미피케이션 핸들러
 * - EXP +1, 보물상자 + 보석 파티클, EXP 플로팅 뱃지, 레벨업 체크
 */
function gamOnCorrectAnswer(code, idx, qId) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const prevLevel = ctx.gamState.level;

    // EXP 및 오늘 푼 문제 수 증가
    ctx.gamState.totalExp += 1;
    ctx.gamState.level = Math.floor(ctx.gamState.totalExp / 10) + 1;
    ctx.gamState.expInLevel = ctx.gamState.totalExp % 10;
    ctx.gamState.todaySolved = (ctx.gamState.todaySolved || 0) + 1;

    // 연속 정답 콤보 누적
    ctx.gamComboCount = (ctx.gamComboCount || 0) + 1;
    let isComboTriggered = false;
    if (ctx.gamComboCount >= 4) {
        isComboTriggered = true;
    }

    // UI 갱신 (경험치 바 및 오늘의 학습 목표 150문항 진척도 등)
    gamUpdateExpUI(code);

    // 5콤보 달성 또는 10콤보 이상 연속 정답 시 특별 축하 이펙트 구동, 그 외에는 일반 칭찬 멘트
    if (isComboTriggered) {
        gamTriggerCombo5Effect(code, ctx.gamComboCount);
    } else {
        gamTriggerPetCorrectMessage(code);
        gamApplyPetAnimation(code, 'correct');
    }

    // EXP +1 플로팅 뱃지 (퍼펙트 이펙트 집중을 위해 비활성화)
    // gamTriggerExpFloat();

    // 보물 상자 + 보석 파티클 (인라인 뷰어 내부에 삽입)
    gamTriggerTreasureChest(code, idx, qId);

    // 인라인 뷰어 글로우 효과
    const itemEl = ctx.container.querySelector(`#item-${idx}`);
    const viewer = itemEl ? itemEl.querySelector('.inline-question-viewer') : null;
    if (viewer) {
        viewer.classList.add('gam-correct-glow');
        setTimeout(() => viewer.classList.remove('gam-correct-glow'), 700);
    }

    // 레벨업 체크
    if (ctx.gamState.level > prevLevel) {
        setTimeout(() => gamTriggerLevelUp(code, ctx.gamState.level), 900);
    }
}

/**
 * GAM-5-B. 펫 캐릭터를 클릭했을 때 다음 캐릭터로 교체합니다.
 */
window.gamCyclePet = function (code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const petKeys = (window.APP_CONFIG && window.APP_CONFIG.PET_KEYS) || ['pikachu', 'charmander', 'squirtle', 'bulbasaur', 'growlithe', 'rotom', 'sirfetchd', 'metagross'];
    const petStorageKey = ctx.code ? `gam_selected_pet_${ctx.code}` : 'gam_selected_pet';
    const defaultPet = gamGetDefaultPetForSubject(ctx.code);

    let currentPetKey = localStorage.getItem(petStorageKey) || defaultPet;
    let nextIdx = (petKeys.indexOf(currentPetKey) + 1) % petKeys.length;
    let nextPetKey = petKeys[nextIdx];
    localStorage.setItem(petStorageKey, nextPetKey);

    const pet = gamGetPetProfile(nextPetKey);
    const img = $id('gam-pet-img');
    const runnerImg = $id('gam-runner-pet-img');

    if (img) {
        img.src = pet.src;
        img.alt = pet.name;
    }
    if (runnerImg) {
        runnerImg.src = pet.src;
        runnerImg.alt = pet.name;
    }

    // 교체 시 360도 스핀 애니메이션 적용
    gamApplyPetAnimation(code, 'spin');

    // 펫 대사 및 비주얼 상태 즉시 업데이트 (오늘 푼 문제 수 비례)
    gamUpdatePetMessageByProgress(code, ctx.gamState.todaySolved);
};

/**
 * GAM-5-C. 정답 시 펫의 특별 칭찬 메시지를 말풍선에 띄웁니다.
 */
function gamTriggerPetCorrectMessage(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const PET_CORRECT_MESSAGES = {
        'pikachu': [
            '정답이에요! 짜릿한 백만볼트급 활약! ⚡',
            '합격을 향해 한 걸음 더 전진! 삐까삐까! ⚡',
            '최고의 감리사가 될 상이로군요! 삐까! 🌟'
        ],
        'charmander': [
            '정답입니다! 파이리의 불꽃 열정! 🔥',
            '뜨겁게 타오르는 실력! 멋져요! 🔥',
            '이 기세라면 고득점 합격 확정! 🔥'
        ],
        'squirtle': [
            '대단해요! 정답을 거침없이 명중! 💦',
            '정답 행진! 시원한 물대포 슛! 💦',
            '거북이처럼 우직하고 견고한 실력! 🐢'
        ],
        'bulbasaur': [
            '정답! 탄탄한 기본기가 빛을 발해요! 🌱',
            '넝쿨처럼 쑥쑥 뻗어나가는 성적! 🌿',
            '이상해씨가 봐도 너무 똑똑해요! 🍃'
        ],
        'growlithe': [
            '정답 판정! 보안 위협 요소를 제거했습니다! 🚨',
            '완벽한 해독! 침입 오답 격퇴 완료! 🚨',
            '정답을 확보하여 보안 등급이 상향되었습니다! 🚨'
        ],
        'rotom': [
            '정답 확인! 연산 오류 없음, 시스템 고성능 가동 중! ⚙️',
            '아키텍처 설계 합격! 완벽한 데이터 처리 구조입니다! ⚙️',
            '로토무~! 성능 튜닝이 아주 잘 되었어요! ⚡'
        ],
        'sirfetchd': [
            '정답입니다! 기사로서 한치의 부끄러움 없는 명쾌한 판단! ⚖️',
            '감리 통과! 프로젝트 리스크가 성공적으로 해결되었습니다! ⚖️',
            '대파 검이 번쩍였습니다! 정답 적중! ⚔️'
        ],
        'metagross': [
            '정답입니다! 인덱스 스캔 속도 최고치 달성! 🧠',
            '쿼리 실행 계획 완벽! 한치의 오차도 없는 정답입니다! 🧠',
            '메타그로스의 4개 뇌가 감탄한 명쾌한 해답이네요! ⚡'
        ]
    };

    const petStorageKey = ctx.code ? `gam_selected_pet_${ctx.code}` : 'gam_selected_pet';
    const defaultPet = gamGetDefaultPetForSubject(ctx.code);
    const currentPetKey = localStorage.getItem(petStorageKey) || defaultPet;
    const msgs = PET_CORRECT_MESSAGES[currentPetKey] || ['정답입니다! 🎉'];
    const randomMsg = msgs[Math.floor(Math.random() * msgs.length)];

    const bubble = $id('gam-pet-bubble-text');
    const runnerBubble = $id('gam-runner-pet-bubble-text');

    if (bubble) bubble.textContent = randomMsg;
    if (runnerBubble) runnerBubble.textContent = randomMsg;

    // 이전 복귀 타이머 제거
    if (ctx.gamPetBubbleTimeout) {
        clearTimeout(ctx.gamPetBubbleTimeout);
    }

    // 설정된 노출 시간(기본값 4초) 후 오늘 풀이량 비례 상태 메시지로 자동 복귀
    const bubbleDuration = (window.APP_CONFIG && window.APP_CONFIG.PET_BUBBLE_DURATION) || 4000;
    ctx.gamPetBubbleTimeout = setTimeout(() => {
        ctx.gamPetBubbleTimeout = null;
        gamUpdatePetMessageByProgress(code, ctx.gamState.todaySolved);
    }, bubbleDuration);
}

/**
 * GAM-5-D. 오답 시 펫의 특별 격려 메시지를 말풍선에 띄웁니다.
 */
function gamTriggerPetIncorrectMessage(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    // 오답 시 연속 콤보 초기화
    ctx.gamComboCount = 0;

    const PET_INCORRECT_MESSAGES = {
        'pikachu': [
            '앗! 틀렸지만 괜찮아요! 다음 번엔 백만볼트 파워로 정답 조준! ⚡',
            '피카... 조금 아쉽네요! 삐까츄와 함께 다시 한 번 복습해봐요! ⚡',
            '괜찮아요, 피카츄도 처음엔 전기를 잘 다루지 못했답니다! 힘내세요! 🌱'
        ],
        'charmander': [
            '앗, 오답이라니! 하지만 제 불꽃은 꺼지지 않았어요! 다시 도전해요! 🔥',
            '뜨거운 열정으로 오답을 다 태워버려요! 파이팅! 🔥',
            '실패는 성공의 어머니! 다음 문제는 꼭 맞출 수 있을 거예요! 🔥'
        ],
        'squirtle': [
            '이런! 오답이네요. 하지만 시원하게 물대포 한 번 쏘고 다시 해봐요! 💦',
            '꼬북... 아쉽지만 실망하긴 일러요! 거북이처럼 우직하게 정진! 🐢',
            '괜찮아요! 물 흐르듯 유연하게 다음 문제로 나아가 볼까요? 💦'
        ],
        'bulbasaur': [
            '아쉬워요! 하지만 단단한 씨앗이 싹을 틔우듯 차근차근 배워가면 돼요! 🌱',
            '이상해씨 덩굴채찍으로 오답을 확 걷어내요! 🌿',
            '괜찮아요! 한 걸음씩 자라나는 거니까요. 이상해! 씨앗! 🍃'
        ],
        'growlithe': [
            '보안 침해 경고! 오답 위협이 감지되었으니 정밀 재검토가 필요합니다! 🚨',
            '경계 태세 강화! 취약점이 발견되었습니다, 다시 꼼꼼히 확인합시다! 🚨',
            '괜찮습니다! 가디 보안관이 오답 침입 흔적을 추적하여 격려해 드립니다! 🐾'
        ],
        'rotom': [
            '예외 발생! 연산 에러가 발생했습니다. 디버깅 모드로 진입하세요! ⚙️',
            '시스템 장애 감지! 로그 분석 결과 오답입니다. 아키텍처를 재점검하세요! ⚙️',
            '성능 저하 경보! 하지만 웜 부팅 후 다시 실행하면 성공할 것입니다! ⚡'
        ],
        'sirfetchd': [
            '감리 지적 사항 발생! 계약 법령을 다시 대조해 볼 필요가 있습니다! ⚖️',
            '기사로서의 일시적 후퇴일 뿐! 대파 방패로 오답을 막고 다시 싸웁시다! ⚔️',
            '리스크가 현실화되었습니다! 하지만 시정 조치를 취하면 프로젝트는 성공합니다! ⚖️'
        ],
        'metagross': [
            '롤백 발생! 트랜잭션 오류가 감지되었습니다. 쿼리를 재확인하세요! 🧠',
            '일시적인 커밋 실패! 하지만 격리 수준을 조정하고 다시 풀면 맞출 수 있습니다! 🧠',
            '괜찮습니다! 데드락이 발생했으나 메타그로스가 정상 해제했으니 재도전합시다! ⚡'
        ]
    };

    const petStorageKey = ctx.code ? `gam_selected_pet_${ctx.code}` : 'gam_selected_pet';
    const defaultPet = gamGetDefaultPetForSubject(ctx.code);
    const currentPetKey = localStorage.getItem(petStorageKey) || defaultPet;
    const msgs = PET_INCORRECT_MESSAGES[currentPetKey] || ['괜찮아요! 다시 한 번 검토해봅시다! 💪'];
    const randomMsg = msgs[Math.floor(Math.random() * msgs.length)];

    const bubble = $id('gam-pet-bubble-text');
    const runnerBubble = $id('gam-runner-pet-bubble-text');

    if (bubble) bubble.textContent = randomMsg;
    if (runnerBubble) runnerBubble.textContent = randomMsg;

    // 이전 복귀 타이머 제거
    if (ctx.gamPetBubbleTimeout) {
        clearTimeout(ctx.gamPetBubbleTimeout);
    }

    // 설정된 노출 시간(기본값 4초) 후 오늘 풀이량 비례 상태 메시지로 자동 복귀
    const bubbleDuration = (window.APP_CONFIG && window.APP_CONFIG.PET_BUBBLE_DURATION) || 4000;
    ctx.gamPetBubbleTimeout = setTimeout(() => {
        ctx.gamPetBubbleTimeout = null;
        gamUpdatePetMessageByProgress(code, ctx.gamState.todaySolved);
    }, bubbleDuration);
}

/**
 * GAM-5-E. 펫 이미지에 특정 애니메이션 효과(bounce, shake, spin)를 적용합니다.
 */
function gamApplyPetAnimation(code, type) {
    DashboardCtx.active = code;
    const mainImg = $id('gam-pet-img');
    const runnerImg = $id('gam-runner-pet-img');

    const classNameMap = {
        'correct': 'gam-pet-bounce',
        'incorrect': 'gam-pet-shake',
        'spin': 'gam-pet-spin'
    };

    const targetClass = classNameMap[type];
    if (!targetClass) return;

    [mainImg, runnerImg].forEach(img => {
        if (!img) return;

        // 기존 클래스 제거
        img.classList.remove('gam-pet-bounce', 'gam-pet-shake', 'gam-pet-spin');

        // 리플로우 강제 유발로 애니메이션 리셋
        void img.offsetWidth;

        img.classList.add(targetClass);

        const onAnimationEnd = () => {
            img.classList.remove(targetClass);
            img.removeEventListener('animationend', onAnimationEnd);
        };
        img.addEventListener('animationend', onAnimationEnd);
    });
}

/**
 * GAM-6. EXP +1 플로팅 뱃지를 화면 중앙에 표시합니다.
 */
function gamTriggerExpFloat() {
    const badge = document.createElement('div');
    badge.className = 'gam-exp-float';
    badge.textContent = `⚡ EXP +1 (${window.gamState.totalExp})`;
    document.body.appendChild(badge);

    setTimeout(() => {
        if (badge.parentNode) badge.parentNode.removeChild(badge);
    }, 1600);
}

/**
 * GAM-7. 보물 상자 팝업 + 보석 파티클을 인라인 뷰어의 피드백 영역에 삽입합니다.
 */
function gamTriggerTreasureChest(code, idx, qId) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const body = ctx.container.querySelector(`#viewer-body-${idx}`);
    if (!body) return;

    // 기존 보물 상자가 있다면 제거
    const existing = body.querySelector('.gam-treasure-container');
    if (existing) existing.remove();

    const container = document.createElement('div');
    container.className = 'gam-treasure-container';

    // 보물 상자 이미지
    const img = document.createElement('img');
    img.src = '/reports/images_game/gems_overflowing.png';
    img.alt = '보물 상자 오픈!';
    img.className = 'gam-treasure-img';
    container.appendChild(img);

    // 메시지 텍스트
    const msg = document.createElement('div');
    msg.className = 'gam-treasure-msg';
    msg.innerHTML = `💎 보물 상자를 획득했습니다!<br>경험치 <span class="gam-exp-badge">EXP +1</span> 누적: ${ctx.gamState.totalExp}`;
    container.appendChild(msg);

    // 보석 파티클 생성 (10개)
    const gemEmojis = ['💎', '✨', '🌟', '💰', '⭐', '🏆'];
    for (let i = 0; i < 10; i++) {
        const particle = document.createElement('span');
        particle.className = 'gam-gem-particle';
        particle.textContent = gemEmojis[i % gemEmojis.length];

        const angle = (i / 10) * 360;
        const distance = 50 + Math.random() * 70;
        const tx = Math.cos(angle * Math.PI / 180) * distance;
        const ty = Math.sin(angle * Math.PI / 180) * distance;
        const rot = Math.random() * 720 - 360;

        particle.style.setProperty('--tx', `${tx}px`);
        particle.style.setProperty('--ty', `${ty}px`);
        particle.style.setProperty('--rot', `${rot}deg`);
        particle.style.animationDelay = `${i * 0.05}s`;

        container.appendChild(particle);
    }

    // 피드백 블록 뒤에 삽입
    const feedbackBlock = body.querySelector('.inline-quiz-feedback');
    if (feedbackBlock) {
        feedbackBlock.parentNode.insertBefore(container, feedbackBlock.nextSibling);
    } else {
        body.appendChild(container);
    }
}

/**
 * GAM-7-B. 보물 상자 팝업 + 보석 파티클을 지정된 부모 엘리먼트에 동적으로 주입합니다. (오답노트 복습 뷰어 연동)
 */
function gamSpawnTreasureChest(parentEl, insertBeforeSelector) {
    if (!parentEl) return;

    // 기존 보물 상자가 있다면 제거
    const existing = parentEl.querySelector('.gam-treasure-container');
    if (existing) existing.remove();

    const container = document.createElement('div');
    container.className = 'gam-treasure-container';

    // 보물 상자 이미지
    const img = document.createElement('img');
    img.src = '/reports/images_game/gems_overflowing.png';
    img.alt = '보물 상자 오픈!';
    img.className = 'gam-treasure-img';
    container.appendChild(img);

    // 메시지 텍스트
    const msg = document.createElement('div');
    msg.className = 'gam-treasure-msg';
    msg.innerHTML = `💎 보물 상자를 획득했습니다!<br>경험치 <span class="gam-exp-badge">EXP +1</span> 누적: ${window.gamState.totalExp}`;
    container.appendChild(msg);

    // 보석 파티클 생성 (10개)
    const gemEmojis = ['💎', '✨', '🌟', '💰', '⭐', '🏆'];
    for (let i = 0; i < 10; i++) {
        const particle = document.createElement('span');
        particle.className = 'gam-gem-particle';
        particle.textContent = gemEmojis[i % gemEmojis.length];

        const angle = (i / 10) * 360;
        const distance = 50 + Math.random() * 70;
        const tx = Math.cos(angle * Math.PI / 180) * distance;
        const ty = Math.sin(angle * Math.PI / 180) * distance;
        const rot = Math.random() * 720 - 360;

        particle.style.setProperty('--tx', `${tx}px`);
        particle.style.setProperty('--ty', `${ty}px`);
        particle.style.setProperty('--rot', `${rot}deg`);
        particle.style.animationDelay = `${i * 0.05}s`;

        container.appendChild(particle);
    }

    const target = insertBeforeSelector ? parentEl.querySelector(insertBeforeSelector) : null;
    if (target) {
        target.parentNode.insertBefore(container, target);
    } else {
        parentEl.appendChild(container);
    }
}

/**
 * GAM-8. 레벨업 전체화면 오버레이 이펙트를 구동합니다.
 */
function gamTriggerLevelUp(code, newLevel) {
    const overlay = document.getElementById('gam-levelup-overlay');
    if (!overlay) return;

    // ... 레벨 텍스트 업데이트
    const badge = document.getElementById('gam-levelup-text');
    if (badge) badge.textContent = `LV. ${newLevel}`;

    overlay.classList.remove('hidden');

    // 파티클 폭발
    const emojis = ['🌟', '✨', '💎', '⭐', '🏅', '🎖️', '💫', '🔥'];
    for (let i = 0; i < 20; i++) {
        const p = document.createElement('span');
        p.className = 'gam-levelup-particle';
        p.textContent = emojis[i % emojis.length];
        p.style.fontSize = `${1.1 + Math.random() * 1.1}rem`;
        p.style.left = `${45 + Math.random() * 10}%`;
        p.style.top = `${45 + Math.random() * 10}%`;

        const angle = (i / 20) * 360;
        const dist = 140 + Math.random() * 240;
        const tx = Math.cos(angle * Math.PI / 180) * dist;
        const ty = Math.sin(angle * Math.PI / 180) * dist;

        p.style.setProperty('--tx', `${tx}px`);
        p.style.setProperty('--ty', `${ty}px`);
        p.style.animationDelay = `${i * 0.06}s`;

        document.body.appendChild(p);

        setTimeout(() => {
            if (p.parentNode) p.parentNode.removeChild(p);
        }, 2500);
    }

    // 3.5초 후 자동 숨김
    setTimeout(() => {
        overlay.classList.add('hidden');
    }, 3500);
}

/**
 * ==========================================================================
 * 🔄 문제 롤링 및 순회 제어 시스템
 * ==========================================================================
 */

/**
 * 13-A. 특정 중단원(concept)에 매핑된 전체 기출문제 목록을 수집합니다.
 */
function getConceptQuestionsList(code, globalIdx) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const list = [];
    if (!ctx.dashboardData) return list;
    const targetData = ctx.dashboardData.find(d => String(d.global_idx) === String(globalIdx));
    if (targetData && targetData.questions) {
        targetData.questions.forEach(q => {
            list.push({
                globalIdx: parseInt(globalIdx),
                year: q.year,
                num: q.num,
                qId: `${q.year}_${q.num}`,
                concept: targetData.concept
            });
        });
    }
    return list;
}

/**
 * 14. 현재 화면에 표시된 (필터가 적용된) 전체 질문 목록을 순서대로 수집합니다.
 */
function getActiveQuestionsList(code) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const list = [];
    const container = $id('accordionContainer') || $id('accordion-container');
    if (!container || !ctx.dashboardData) return list;

    const items = container.querySelectorAll('.accordion-item');
    items.forEach(item => {
        const globalIdx = parseInt(item.id.replace('item-', ''));
        const targetData = ctx.dashboardData.find(d => String(d.global_idx) === String(globalIdx));
        if (targetData && targetData.questions) {
            targetData.questions.forEach(q => {
                list.push({
                    globalIdx: globalIdx,
                    year: q.year,
                    num: q.num,
                    qId: `${q.year}_${q.num}`,
                    concept: targetData.concept
                });
            });
        }
    });
    return list;
}

/**
 * 15. 다음 롤링 타겟 문제로 이동합니다. (아코디언 제어 및 질문 상세 로드)
 */
function moveToNextRollingQuestion(code, nextGlobalIdx, nextYear, nextNum, event) {
    if (event) event.stopPropagation();
    DashboardCtx.active = code;
    const ctx = dctx();

    const container = $id('accordionContainer') || $id('accordion-container');
    if (!container) return;

    // 다른 열린 아코디언 및 뷰어는 깔끔한 전환을 위해 일괄 초기화
    container.querySelectorAll('.accordion-item').forEach(item => {
        const itemIdx = item.id.replace('item-', '');
        if (String(itemIdx) !== String(nextGlobalIdx)) {
            item.classList.remove('active');
            const content = item.querySelector('.accordion-content');
            if (content) content.style.maxHeight = null;
            const viewer = item.querySelector(`.inline-question-viewer`);
            if (viewer) viewer.classList.add('hidden');
        }
    });

    const nextItem = ctx.container.querySelector(`#item-${nextGlobalIdx}`);
    if (nextItem) {
        nextItem.classList.add('active');
        const content = nextItem.querySelector('.accordion-content');
        if (content) {
            content.style.maxHeight = '2000px'; // 임시 여유값
        }

        // 포커스 이동
        nextItem.scrollIntoView({ behavior: 'smooth', block: 'center' });

        setTimeout(() => {
            const nextBtn = nextItem.querySelector(`.q-btn-${nextYear}-${nextNum}`) ||
                document.getElementById(`btn-${code}-${nextGlobalIdx}-${nextYear}-${nextNum}`);
            showQuestion(code, nextGlobalIdx, nextYear, nextNum, nextBtn, true); // 롤링 전환 플래그 true 전달
        }, 300);
    }
}

/**
 * 16. 전체 문제 롤링 시작 (활성 문항 전체를 랜덤하게 섞어 세션을 시작합니다)
 */
function startGlobalRolling(code, event) {
    if (event) event.stopPropagation();
    DashboardCtx.active = code;
    const ctx = dctx();

    const activeQsList = getActiveQuestionsList(code);
    if (activeQsList.length === 0) {
        alert("롤링을 시작할 문항이 없습니다. 필터 조건을 확인해주세요!");
        return;
    }

    // 전체 활성 문제를 가중치 기반으로 셔플하여 롤링 세션 개시
    const shuffledQs = weightedShuffle(code, activeQsList);
    ctx.rollingSession = {
        isActive: true,
        questions: shuffledQs,
        currentIndex: 0,
        isGlobal: true // 전체 문제 롤링 상태가 유지되도록 플래그를 추가합니다.
    };

    const firstQ = shuffledQs[0];
    moveToNextRollingQuestion(code, firstQ.globalIdx, firstQ.year, firstQ.num);
}

/**
 * 17. 롤링 세션이 한 바퀴 다 끝났을 때 세션을 재셔플하여 롤링을 재시작합니다.
 */
function restartRollingSession(code, event) {
    if (event) event.stopPropagation();
    DashboardCtx.active = code;
    const ctx = dctx();

    const session = ctx.rollingSession;
    if (session && session.isActive && !session.isGlobal && session.globalIdx !== undefined) {
        // 로컬 중단원 세션 재시작
        const localQsList = getConceptQuestionsList(code, session.globalIdx);
        if (localQsList.length > 0) {
            const shuffledQs = weightedShuffle(code, localQsList);
            ctx.rollingSession = {
                isActive: true,
                questions: shuffledQs,
                currentIndex: 0,
                isGlobal: false,
                globalIdx: session.globalIdx
            };
            const firstQ = shuffledQs[0];
            moveToNextRollingQuestion(code, firstQ.globalIdx, firstQ.year, firstQ.num);
            return;
        }
    }

    // 기본은 전체 롤링 재시작
    startGlobalRolling(code);
}

/**
 * 🔄 현재 사용자의 레벨에 따라 진화된 포켓몬 펫 키를 반환합니다.
 */
function gamGetEvolvedPetKey(code, defaultPetKey) {
    const ctx = DashboardCtx.instances[code];
    const level = (ctx && ctx.gamState && ctx.gamState.level) || 1;

    if (defaultPetKey === 'charmander') {
        if (level >= 31) return 'megacharizard';
        if (level >= 21) return 'charizard';
        if (level >= 11) return 'charmeleon';
        return 'charmander';
    }
    if (defaultPetKey === 'farfetchd') {
        if (level >= 16) return 'sirfetchd';
        return 'farfetchd';
    }
    if (defaultPetKey === 'growlithe') {
        if (level >= 16) return 'arcanine';
        return 'growlithe';
    }
    return defaultPetKey;
}

/**
 * GAM-X. 5연속 정답(5콤보) 달성 시 특별 이펙트와 캐릭터 축하 연출을 구동합니다.
 */
function gamTriggerCombo5Effect(code, comboCount) {
    DashboardCtx.active = code;
    const ctx = dctx();
    const count = comboCount || ctx.gamComboCount || 5;

    // 기존에 존재하는 콤보 이펙트 오버레이가 있다면 즉시 제거하여 1가지만 남김
    const existingOverlay = document.querySelector('.gam-combo5-overlay');
    if (existingOverlay) {
        existingOverlay.remove();
    }

    // 1. 마우스 및 터치 위치에 단 하나의 멋진 콤보 텍스트 뱃지만 플로팅 생성
    const comboEl = document.createElement('div');
    comboEl.className = 'gam-combo5-overlay';

    // 마우스 위치 기준으로 fixed 좌표 및 중심 정렬 지정
    const mouseX = window.gamLastMouseX || (window.innerWidth / 2);
    const mouseY = window.gamLastMouseY || (window.innerHeight / 2);
    comboEl.style.left = `${mouseX}px`;
    comboEl.style.top = `${mouseY}px`;
    comboEl.style.transform = 'translate(-50%, -50%)';
    comboEl.style.pointerEvents = 'none'; // 클릭 이벤트 차단 없음 방지

    comboEl.innerHTML = `
        <div class="gam-combo5-shockwave"></div>
        <div class="gam-perfect-combo-container">
            <span class="gam-perfect-text">PERFECT</span>
            <span class="gam-combo-cross">x</span>
            <div class="gam-combo-num-wrapper">
                <svg class="gam-combo-starburst-svg" viewBox="0 0 100 100">
                    <polygon points="50,5 57,35 88,12 67,43 98,50 67,57 88,88 57,65 50,95 43,65 12,88 33,57 2,50 33,43 12,12 43,35" fill="rgba(255, 64, 129, 0.45)" stroke="#ff4081" stroke-width="4" />
                </svg>
                <span class="gam-combo-num">${count}</span>
            </div>
        </div>
    `;

    document.body.appendChild(comboEl);

    // 1-A. 타격 파티클 폭발 이펙트 생성 (게임 타격감 연출)
    const particleCount = 15;
    for (let i = 0; i < particleCount; i++) {
        const particle = document.createElement('div');
        particle.className = 'gam-combo-particle';

        // 마우스 시작 위치 지정
        particle.style.left = `${mouseX}px`;
        particle.style.top = `${mouseY}px`;

        // 무작위 폭발 각도와 흩어질 거리(픽셀) 연산
        const angle = Math.random() * Math.PI * 2;
        const velocity = 40 + Math.random() * 120;
        const tx = Math.cos(angle) * velocity;
        const ty = Math.sin(angle) * velocity;

        // CSS 변수로 최종 오프셋 값 전달
        particle.style.setProperty('--tx', `${tx}px`);
        particle.style.setProperty('--ty', `${ty}px`);

        // 입자의 무작위 크기 세팅
        const size = 4 + Math.random() * 6;
        particle.style.width = `${size}px`;
        particle.style.height = `${size}px`;

        document.body.appendChild(particle);

        // 0.8초 후 파티클 DOM 노드 자동 소멸
        setTimeout(() => {
            particle.remove();
        }, 800);
    }

    // 2. 펫 캐릭터 특별 축하 모션 (360도 회전 바운스)
    gamApplyPetAnimation(code, 'spin');

    // 3. 말풍선에 5콤보 달성 특별 축하 대사 주입
    const defaultPetKey = gamGetDefaultPetForSubject(ctx.code);
    const activePetKey = gamGetEvolvedPetKey(code, defaultPetKey);

    const COMBO5_MESSAGES = {
        'charmander': `🔥 와! 벌써 ${count}연속 정답! 파이리의 불꽃 콤보로 기세를 올리고 있어요! 🔥`,
        'charmeleon': `🔥 트랜잭션 ${count}회 연속 커밋 성공! 리자드의 뜨거운 불꽃 콤보 어택! 🔥`,
        'charizard': `🐉🔥 하늘을 날아오르는 ${count}연속 정답! 리자몽의 화염방사가 완벽한 정답 길을 엽니다! 🏆`,
        'megacharizard': `⚡🏆 한계를 돌파한 ${count}콤보! 메가리자몽의 전율하는 불꽃이 데이터베이스를 압도합니다! 🐉🔥`,
        'pikachu': `⚡ 삐까삐까! 연속 ${count}번 정답! 피카츄의 전기 콤보로 오답들을 완전 방전시켰어요! ⚡`,
        'growlithe': `🚨 연속 ${count}회 보안 위협 차단 성공! 가디 보안관의 완벽한 정답 순찰 라인 확보! 🚨`,
        'arcanine': `🚨🔥 전설의 ${count}연속 보안 점검 완료! 윈디의 질풍 같은 속도로 오답들을 완벽 소각! 🏆🚨`,
        'farfetchd': `⚔️ 대파를 휘두르며 연속 ${count}회 명중! 파오리의 예리한 검술로 PM 일정을 완전 제어! ⚖️`,
        'sirfetchd': `⚔️ 기사도의 영광! ${count}콤보 달성! 창파나이트의 빛나는 대파 창으로 완벽 감리 수행! 🏆⚖️`,
        'rotom': `⚙️ 로토무 콤보 분석 가동! 연속 ${count}회 연산 에러율 0%! 최적의 아키텍처 아웃풋! ⚡`,
        'squirtle': `🌊 시원하게 터지는 ${count}연속 정답 물대포! 꼬부기와 함께 이대로 합격까지 서핑해요! 💦`,
        'bulbasaur': `🌱 ${count}연속 정답 씨앗이 만개했습니다! 이상해씨가 준비한 합격 꽃다발을 받아주세요! 🌸`,
        'metagross': `🧠 4개의 뇌가 완벽 동기화된 ${count}콤보! 메타그로스의 계산대로 합격을 선점합니다! ⚡`
    };

    const comboMsg = COMBO5_MESSAGES[activePetKey] || `🌟 대단해요! ${count}연속 정답 돌파! 합격의 기운이 가득합니다! 🌟`;

    const bubble = $id('gam-pet-bubble-text');
    const runnerBubble = $id('gam-runner-pet-bubble-text');

    if (bubble) bubble.textContent = comboMsg;
    if (runnerBubble) runnerBubble.textContent = comboMsg;

    // 말풍선 대사가 4초 동안 노출되도록 복귀 타이머 연장
    if (ctx.gamPetBubbleTimeout) {
        clearTimeout(ctx.gamPetBubbleTimeout);
    }
    ctx.gamPetBubbleTimeout = setTimeout(() => {
        ctx.gamPetBubbleTimeout = null;
        gamUpdatePetMessageByProgress(code, ctx.gamState.todaySolved);
    }, 4000);

    // 4. 1.5초 후 콤보 오버레이 제거 시작, 0.5초 간 페이드아웃 적용 (총 2.0초)
    setTimeout(() => {
        comboEl.classList.add('fade-out');
        setTimeout(() => {
            comboEl.remove();
        }, 500);
    }, 1500);
}

// 전역 마우스 및 터치 위치 추적 리스너 등록
window.gamLastMouseX = window.innerWidth / 2;
window.gamLastMouseY = window.innerHeight / 2;

const updateGamMouseCoords = (e) => {
    if (e.touches && e.touches.length > 0) {
        window.gamLastMouseX = e.touches[0].clientX;
        window.gamLastMouseY = e.touches[0].clientY;
    } else {
        window.gamLastMouseX = e.clientX;
        window.gamLastMouseY = e.clientY;
    }
};

document.addEventListener('mousemove', updateGamMouseCoords, { capture: true, passive: true });
document.addEventListener('click', updateGamMouseCoords, { capture: true, passive: true });
document.addEventListener('touchstart', updateGamMouseCoords, { capture: true, passive: true });

// 나의 풀이 이력 더보기/접기 토글 함수
window.toggleMoreHistory = function (code, qId, btnElement) {
    const hiddenItems = document.querySelectorAll(`.hidden-history-item-${code}-${qId}`);
    if (hiddenItems.length > 0) {
        const isHidden = hiddenItems[0].style.getPropertyValue('display') === 'none' || hiddenItems[0].style.display === 'none';
        hiddenItems.forEach(el => {
            if (isHidden) {
                el.style.setProperty('display', 'flex', 'important');
            } else {
                el.style.setProperty('display', 'none', 'important');
            }
        });
        btnElement.innerText = isHidden ? '접기 ↩️' : '🔍 이력 더보기';

        // 아코디언 높이 동적 재계산
        const accordionItem = btnElement.closest('.accordion-item');
        if (accordionItem && typeof updateAccordionContentHeight === 'function') {
            updateAccordionContentHeight(accordionItem);
        }
    }
};

/**
 * 해설 영역 접기/펼치기 토글 전역 헬퍼 함수
 */
window.toggleExplanationCollapse = function (btn) {
    const box = btn.nextElementSibling;
    if (!box) return;
    const isHidden = box.style.display === 'none';
    if (isHidden) {
        box.style.display = 'block';
        btn.querySelector('span').textContent = '💡 해설접기';
        btn.style.background = 'rgba(239, 68, 68, 0.12)';
        btn.style.borderColor = 'rgba(239, 68, 68, 0.25)';
        btn.style.color = '#fca5a5';
    } else {
        box.style.display = 'none';
        btn.querySelector('span').textContent = '💡 해설보기';
        btn.style.background = 'rgba(139, 92, 246, 0.15)';
        btn.style.borderColor = 'rgba(139, 92, 246, 0.3)';
        btn.style.color = '#c084fc';
    }

    // 부모 아코디언이 있을 경우 아코디언 높이 동적 조정
    const accordionItem = btn.closest('.accordion-item');
    if (accordionItem && typeof updateAccordionContentHeight === 'function') {
        updateAccordionContentHeight(accordionItem);
    }
};

/**
 * [설계 의도] Gemini/Groq 등 여러 AI 프로바이더를 순차 폴백하며 호출하는 동안 실제
 * 연결 재시도 상황을 흉내 낸 진행 로그를 보여줍니다. 응답 도착 후에는 이 시뮬레이션
 * 로그를 제거하고 서버가 실제로 겪은 연동 로그(logs)로 교체합니다. yearly_exam.js와
 * 동일한 연출로, 대시보드/오답복습 화면에서도 같은 사용자 경험을 제공합니다.
 */
function startProgressiveLogSimulation(container, targetId) {
    const simulatedLogs = [
        "Gemini API Key #1 호출 시도 중... (시도 1/1)",
        "[Warning] Gemini API Key #1 429 Too Many Requests 감지.",
        "-> 백업 API Key #2로 즉시 전환하여 재시도합니다.",
        "Gemini API Key #2 호출 시도 중... (시도 1/1)",
        "[Warning] Gemini API Key #2 예외 발생: The read operation timed out",
        "[Warning] 모든 Gemini API Key 제한 또는 지연 감지. Hugging Face Llama-3 3차 폴백 가동합니다...",
        "Hugging Face Llama-3 3차 폴백 호출 시작...",
        "-> 대안 추론 엔진 보안 우회 헤더를 전송합니다.",
        "Hugging Face 백업 호출 통신 유지 중..."
    ];

    const simBox = document.createElement('div');
    simBox.id = targetId;
    simBox.style.cssText = 'background: #0f172a; color: #38bdf8; font-family: monospace, Courier; font-size: 0.64rem; padding: 0.5rem; border-radius: 6px; border: 1px solid #334155; margin-top: 0.4rem; white-space: pre-line; text-align: left; max-height: 140px; overflow-y: auto; line-height: 1.4; box-shadow: inset 0 2px 4px rgba(0,0,0,0.5);';
    container.appendChild(simBox);

    let idx = 0;
    const interval = setInterval(() => {
        if (idx < simulatedLogs.length) {
            const line = simulatedLogs[idx];
            let html = line;
            if (line.includes('[Warning]')) {
                html = `<span style="color: #f59e0b; font-weight: 600;">${line}</span>`;
            } else if (line.includes('가동합니다') || line.includes('성공')) {
                html = `<span style="color: #ec4899; font-weight: 600;">${line}</span>`;
            }
            simBox.innerHTML += (simBox.innerHTML ? '\n' : '') + html;
            simBox.scrollTop = simBox.scrollHeight;
            idx++;
        }
    }, 450);

    return interval;
}

/**
 * [설계 의도] 이미 로드되어 있는 AI 해설(캐시)을 네트워크 호출 없이 즉시 박스에 그려주는 공통 렌더러.
 * fetchAiExplanation의 성공 응답 렌더링과, viewAiExplanation의 로컬 캐시 즉시 표시 양쪽에서 공유합니다.
 */
function renderAiExplanationSuccess(code, qId, boxId, explanation, model, logsText) {
    const box = document.getElementById(boxId);
    if (!box) return;
    const aiModel = model || "알 수 없음";

    box.innerHTML = `
        <div style="font-weight: 700; color: #f472b6; font-size: 0.74rem; display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; flex-wrap: wrap; margin-bottom: 0.3rem;">
            <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
                <span>✨ AI 해설</span>
                <span style="background: rgba(139, 92, 246, 0.15); color: #c084fc; border: 1px solid rgba(139, 92, 246, 0.3); padding: 0.05rem 0.3rem; border-radius: 4px; font-size: 0.62rem; font-weight: normal;">🤖 ${aiModel}</span>
            </div>
            <button onclick="fetchAiExplanation('${code}', '${qId}', '${boxId}', true)" style="background: none; border: none; color: #a78bfa; font-size: 0.62rem; cursor: pointer; padding: 0; font-family: inherit; font-weight: bold;">🔄 해설 갱신</button>
        </div>
        <p style="color: var(--text-secondary); font-size: 0.78rem; line-height: 1.55; white-space: pre-wrap; margin: 0.35rem 0 0;">${explanation}</p>
        <div style="margin-top: 0.5rem; text-align: left;">
            <details style="border: 1px solid rgba(148,163,184,0.12); border-radius: 6px; background: rgba(15,23,42,0.15);">
                <summary style="font-size: 0.65rem; color: #94a3b8; cursor: pointer; padding: 0.25rem 0.5rem; font-weight: 600; outline: none; user-select: none;">📋 AI 연동 상세 실시간 로그 보기</summary>
                <div style="background: #0f172a; color: #38bdf8; font-family: monospace, Courier; font-size: 0.65rem; padding: 0.5rem; border-radius: 0 0 6px 6px; border-top: 1px solid rgba(148,163,184,0.1); white-space: pre-line; text-align: left; max-height: 120px; overflow-y: auto; line-height: 1.4;">${logsText || "로그 정보가 없습니다."}</div>
            </details>
        </div>
    `;
    const triggerBtn = document.getElementById(`ai-explain-trigger-${code}-${qId}`);
    if (triggerBtn) triggerBtn.textContent = '📖 AI 해설 보기';
}

/**
 * [설계 의도] window.loadedQuestions에 이미 ai_explanation이 캐시되어 있다면 네트워크 호출 없이
 * 즉시 박스에 표시합니다. 캐시가 없으면 아무것도 하지 않고 false를 반환하여, 호출부가 "생성"까지
 * 자동으로 트리거할지 여부를 스스로 결정하게 합니다. 해설 영역을 펼치는 즉시 자동 표시하는 용도로도 재사용됩니다.
 */
window.revealCachedAiExplanation = function (code, qId, boxId) {
    const ctx = DashboardCtx.instances[code];
    const cached = ctx && ctx.loadedQuestions ? ctx.loadedQuestions[qId] : null;
    if (cached && cached.ai_explanation) {
        renderAiExplanationSuccess(
            code, qId, boxId, cached.ai_explanation,
            cached.ai_explanation_model || "알 수 없음 (이전 캐시)",
            "데이터베이스에 저장된 AI 해설을 즉시 불러왔습니다."
        );
        return true;
    }
    return false;
};

/**
 * [설계 의도] "AI 해설 보기/생성" 버튼 클릭 시 호출되는 진입점.
 * 캐시가 있으면 즉시 표시하고, 없는 경우에만 fetchAiExplanation을 통해 서버(및 Gemini)를 호출해 새로 생성합니다.
 */
window.viewAiExplanation = function (code, qId, boxId) {
    if (window.revealCachedAiExplanation(code, qId, boxId)) return;
    fetchAiExplanation(code, qId, boxId, false);
};

/**
 * [설계 의도] Gemini AI를 호출해 문항의 해설을 생성/갱신하는 전역 헬퍼 함수.
 * 기존 수동 해설(explanation)은 그대로 두고, ai_explanation 캐시 컬럼만 갈아끼웁니다.
 * forceRefresh=true(해설 갱신)일 때는 API 비용 발생을 사용자에게 확인받습니다.
 * yearly_exam.js의 구현과 동일하게 AI 모델 배지 및 실시간 연동 로그 패널을 포함합니다.
 */
window.fetchAiExplanation = async function (code, qId, boxId, forceRefresh) {
    const ctx = DashboardCtx.instances[code];
    const box = document.getElementById(boxId);
    if (!box) return;

    if (forceRefresh && !confirm("기존 AI 해설을 지우고 새로 생성하시겠습니까?\n(약 3~5초 소요)")) {
        return;
    }

    box.innerHTML = `
        <div style="font-size: 0.72rem; color: #a78bfa; display: flex; align-items: center; gap: 0.3rem;">
            <svg style="width: 12px; height: 12px; animation: spin 1s linear infinite; flex-shrink: 0;" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="10" stroke="#a78bfa" stroke-width="4" stroke-dasharray="31.4" stroke-linecap="round" fill="none"></circle>
            </svg>
            <span>AI 해설 엔진 가동 및 통신 연결 중...</span>
            <style>@keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }</style>
        </div>
    `;

    // 실시간 진행 모사 로그 가동
    const simInterval = startProgressiveLogSimulation(box, `sim-logs-explain-${code}-${qId}`);

    try {
        const url = `/api/question/ai-explain?id=${encodeURIComponent(qId)}${forceRefresh ? '&nocache=true' : ''}`;
        const response = await fetch(url);
        const data = await response.json();

        if (simInterval) clearInterval(simInterval);
        const simBox = document.getElementById(`sim-logs-explain-${code}-${qId}`);
        if (simBox) simBox.remove();

        if (data.success && data.ai_explanation) {
            const logsText = (data.logs && data.logs.length > 0) ? data.logs.join("\n") : "로그 정보가 없습니다.";
            renderAiExplanationSuccess(code, qId, boxId, data.ai_explanation, data.ai_model, logsText);
            // 최신 캐시를 로컬 저장소에도 반영해, 이후 즉시 보기가 최신 상태를 사용하도록 합니다.
            if (ctx && ctx.loadedQuestions && ctx.loadedQuestions[qId]) {
                ctx.loadedQuestions[qId].ai_explanation = data.ai_explanation;
                ctx.loadedQuestions[qId].ai_explanation_model = data.ai_model;
            }
        } else {
            const logsText = (data.logs && data.logs.length > 0) ? data.logs.join("\n") : "로그 정보가 없습니다.";
            box.innerHTML = `
                <div style="font-size: 0.72rem; color: #f87171; font-weight: bold; margin-bottom: 0.2rem;">⚠️ AI 해설 생성 실패: ${data.error || '알 수 없는 오류'}</div>
                <div style="margin-top: 0.3rem;">
                    <details open style="border: 1px solid rgba(248,113,113,0.15); border-radius: 6px; background: rgba(15,23,42,0.15);">
                        <summary style="font-size: 0.65rem; color: #f87171; cursor: pointer; padding: 0.25rem 0.5rem; font-weight: 600;">📋 상세 통신 실패 로그</summary>
                        <div style="background: #0f172a; color: #f87171; font-family: monospace, Courier; font-size: 0.65rem; padding: 0.5rem; border-radius: 0 0 6px 6px; border-top: 1px solid rgba(248,113,113,0.1); white-space: pre-line; text-align: left; max-height: 120px; overflow-y: auto; line-height: 1.4;">${logsText}</div>
                    </details>
                </div>
            `;
        }
    } catch (e) {
        if (simInterval) clearInterval(simInterval);
        const simBox = document.getElementById(`sim-logs-explain-${code}-${qId}`);
        if (simBox) simBox.remove();
        box.innerHTML = `<div style="font-size: 0.72rem; color: #f87171;">⚠️ 네트워크 오류로 AI 해설을 불러오지 못했습니다.</div>`;
        console.error("AI 해설 로드 오류:", e);
    }
};
