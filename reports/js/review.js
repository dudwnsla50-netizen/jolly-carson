/**
 * ==========================================================================
 * [Jolly-Carson 오답 복습 스케줄러 코어 스크립트 - review.js]
 * - 주요 기능: 서버의 망각곡선 기반 SRS(srs_review_state) 스케줄에 따라 "오늘 복습할 문항"만 선별
 *             플래시카드 렌더링 및 실시간 채점 제출 연동 (제출 시 서버가 다음 복습 간격을 재계산)
 * ==========================================================================
 */

// 서버 SRS_INTERVAL_DAYS(server.py)와 동일한 간격 값. item.stage는 "현재 이 문항이 통과한
// 단계"를 뜻하며, next_review_at은 이미 (마지막 복습 시각 + SRS_INTERVAL_DAYS[stage])로
// 예약돼 있으므로 stage 값 그대로 몇 일 간격 대기열인지 구분하는 라벨로 재사용할 수 있습니다.
const SRS_INTERVAL_DAYS = [1, 3, 7, 14, 30];

// 전역 상태 관리 객체 (State Machine)
const ReviewState = {
    dueQuestionsMap: {},       // 과목별 "오늘 복습 대상" 문항 ID 배열 {'DB': [...], 'SE': [...]}
    upcomingCountMap: {},      // 과목별 "아직 복습 시기가 안 된" 대기중 문항 개수 {'DB': 3, ...}
    upcomingListMap: {},       // 과목별 대기중 문항 원본 목록(stage 등 포함) {'DB': [...], ...}
    questionsData: {},         // 현재 진행 과목의 전체 문항 본문 캐시
    sessionQIds: [],           // 이번 복습 세션에서 풀 문항 ID 리스트
    sessionQuizzes: [],        // 이번 복습 세션에 필터링된 문제 객체 목록
    currentIdx: 0,             // 현재 진행 중인 카드 인덱스
    userSelections: {},        // 이번 세션에서 사용자가 선택한 답 캐시
    isSubmitted: {},           // 각 카드별 제출 완료 여부
    isRevealedException: {},   // 중요도 '예외' 문항을 채점 없이 "중요도예외" 버튼으로 정답만 확인한 카드 {q_id: true}
    questionStartTimes: {}     // 카드별 풀이 시작 시각(ms) - 최초 렌더 시 1회만 기록되어 소요시간 측정에 사용
};

// 과목 코드와 명칭 매핑
const SUBJECT_NAMES = {
    'DB': '데이터베이스',
    'SE': '소프트웨어공학',
    'PM': '사업관리',
    'SA': '시스템구조',
    'SC': '보안'
};

const SUBJECT_DESCS = {
    'DB': '정규화, SQL, 트랜잭션, 데이터 거버넌스 등',
    'SE': '개발 방법론, 품질보증, 비용산정, 테스팅 기법 등',
    'PM': 'PMBOK 기반 범위/일정/원가 관리 및 계산 문제 등',
    'SA': '네트워크, 클라우드, 가상화, 시스템 인프라 아키텍처 등',
    'SC': '암호학, 네트워크 보안, CSAP, ISMS-P 등'
};

// 페이지 로드 시 초기화 구동
document.addEventListener('DOMContentLoaded', () => {
    // 지문 위 펜 필기 (../js/pen_sketch.js) - 연도별 모의고사와 같은 기능. 임시 저장소는 모의고사와 섞이지 않게 따로 씁니다.
    // 동그라미 버튼이 상단 메뉴(홈으로 등)를 가리지 않도록 헤더 아래로 비켜 둡니다.
    // 필기는 서버에도 저장해 복습을 다시 시작하거나 PC·다른 기기에서 열어도 남습니다.
    if (window.PenSketch) {
        PenSketch.initPad({
            areaId: 'sketch-area',
            dbName: 'jc_review_sketch',
            remote: '/api/result-sketches',
            inlineClear: true,
            avoidTopEl: '.header'
        });
    }
    initWrongAnswers();
});

/**
 * 1. 망각곡선 기반 복습 스케줄러(SRS)에서 과목별 "오늘 복습 대상" 문항을 조회합니다.
 * [설계 의도] 예전에는 quiz_history 전체를 훑어 "최신 시도가 오답인 문항"을 전부 모아 보여줬지만,
 * 이제는 서버가 관리하는 next_review_at 스케줄에 따라 "오늘 복습할 때가 된 문항"만 노출합니다.
 * 아직 복습 시기가 안 된 문항은 upcomingCountMap으로 별도 집계해 대기중임을 알려줍니다.
 */
function initWrongAnswers() {
    const subjects = ['DB', 'SE', 'PM', 'SA', 'SC'];

    // [설계 의도] 과목별로 5번 따로 호출하던 것을 subject=all 배치 모드 1회 호출로 합쳐
    // 초기 로딩 시 원격 Postgres 왕복 지연이 누적되는 문제를 줄입니다.
    fetch('/api/srs/due?subject=all')
        .then(res => res.ok ? res.json() : {})
        .catch(() => ({}))
        .then(bySubject => {
            ReviewState.dueQuestionsMap = { 'DB': [], 'SE': [], 'PM': [], 'SA': [], 'SC': [] };
            ReviewState.upcomingCountMap = { 'DB': 0, 'SE': 0, 'PM': 0, 'SA': 0, 'SC': 0 };
            ReviewState.upcomingListMap = { 'DB': [], 'SE': [], 'PM': [], 'SA': [], 'SC': [] };

            subjects.forEach(sub => {
                const data = (bySubject && bySubject[sub]) || { due: [], upcoming: [] };
                const dueList = data.due || [];
                const upcomingList = data.upcoming || [];
                ReviewState.dueQuestionsMap[sub] = dueList.map(item => item.q_id);
                ReviewState.upcomingCountMap[sub] = upcomingList.length;
                ReviewState.upcomingListMap[sub] = upcomingList;
            });

            renderReviewDashboard();
        })
        .catch(err => {
            console.error("복습 스케줄 초기화 오류", err);
            renderReviewDashboard();
        });
}

/**
 * 대기중(upcoming) 문항 목록을 stage(=몇 일 간격 대기열인지)별로 묶어 개수를 셉니다.
 * 예: [{stage:0}, {stage:0}, {stage:2}] -> "1일 3 · 3일 2" 형태의 표시용 문자열을 만드는 데 사용합니다.
 */
function buildStageBreakdown(upcomingList) {
    const counts = new Array(SRS_INTERVAL_DAYS.length).fill(0);
    (upcomingList || []).forEach(item => {
        const stage = item.stage;
        if (typeof stage === 'number' && stage >= 0 && stage < counts.length) {
            counts[stage]++;
        }
    });
    return counts
        .map((cnt, stage) => ({ days: SRS_INTERVAL_DAYS[stage], cnt }))
        .filter(entry => entry.cnt > 0);
}

/**
 * 대기중(upcoming) 문항 전체(5과목 합산) 원본 목록을 만듭니다. 정렬은 화면 상태
 * (UpcomingDetailState)에 따라 별도로 적용합니다.
 */
function buildUpcomingDetailRows() {
    const subjects = ['DB', 'SE', 'PM', 'SA', 'SC'];
    const rows = [];
    subjects.forEach(sub => {
        (ReviewState.upcomingListMap[sub] || []).forEach(item => {
            rows.push(Object.assign({ subject: sub }, item));
        });
    });
    return rows;
}

function formatUpcomingDate(iso) {
    try {
        const d = new Date(iso);
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${d.getFullYear()}-${mm}-${dd}`;
    } catch (e) {
        return '-';
    }
}

// "대기중인 복습 상세" 화면의 정렬/필터 상태. 기본값은 다음 복습일이 가까운 순(오름차순)이며,
// 필터는 각 Set에 "표시할 값"만 담아두고(초기값 = 전체 포함), 값이 5개 미만이면 일부만 선택된
// 것으로 간주해 필터 아이콘을 활성 상태로 표시합니다.
const UpcomingDetailState = {
    sortKey: 'next_review_at',
    sortOrder: 'asc',
    filters: {
        subject: new Set(['DB', 'SE', 'PM', 'SA', 'SC']),
        stage: new Set([0, 1, 2, 3, 4]),
    },
};

function applyUpcomingFilters(rows) {
    const f = UpcomingDetailState.filters;
    return rows.filter(r => f.subject.has(r.subject) && f.stage.has(r.stage));
}

/**
 * q_id("연도_문항번호")를 연도->문항번호 순으로 비교 가능한 숫자로 변환합니다.
 * 문자열 그대로 비교하면 "2020_10"이 "2020_2"보다 사전식으로 앞에 와버리는 문제를 피합니다.
 */
function upcomingQIdSortValue(qId) {
    const [year, num] = String(qId).split('_').map(Number);
    return (year || 0) * 1000 + (num || 0);
}

function sortUpcomingRows(rows) {
    const key = UpcomingDetailState.sortKey;
    const dir = UpcomingDetailState.sortOrder === 'asc' ? 1 : -1;

    return rows.slice().sort((a, b) => {
        let av, bv;
        if (key === 'q_id') {
            av = upcomingQIdSortValue(a.q_id);
            bv = upcomingQIdSortValue(b.q_id);
        } else if (key === 'next_review_at') {
            av = new Date(a.next_review_at).getTime();
            bv = new Date(b.next_review_at).getTime();
        } else {
            av = a[key];
            bv = b[key];
        }
        if (av === bv) return 0;
        return av < bv ? -1 * dir : 1 * dir;
    });
}

function renderUpcomingDetailTbody() {
    const tbody = document.getElementById('upcoming-detail-tbody');
    if (!tbody) return;

    const rows = sortUpcomingRows(applyUpcomingFilters(buildUpcomingDetailRows()));
    if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:2rem; color:var(--text-secondary);">필터 조건에 해당하는 대기중인 복습 문항이 없습니다.</td></tr>`;
        return;
    }

    tbody.innerHTML = rows.map((r, idx) => {
        const [year, num] = String(r.q_id).split('_');
        const days = SRS_INTERVAL_DAYS[r.stage];
        return `
            <tr onclick="showUpcomingQuestionDetail('${r.q_id}')" title="클릭하면 문항 내용을 확인할 수 있습니다">
                <td class="col-rownum">${idx + 1}</td>
                <td><span class="upcoming-subject-badge">${SUBJECT_NAMES[r.subject] || r.subject}</span></td>
                <td>${year}년 ${num}번</td>
                <td>${days}일 후</td>
                <td>${formatUpcomingDate(r.next_review_at)}</td>
                <td>${r.wrong_streak}회</td>
            </tr>
        `;
    }).join('');
}

/**
 * 대기중인 복습 상세 목록에서 문항 행을 클릭하면, 실제 지문/보기/정답/해설을 팝업으로 보여줍니다.
 * 풀이 세션(플래시카드)과 달리 채점 없이 "이 문항이 뭐였는지" 확인만 하는 용도입니다.
 */
window.showUpcomingQuestionDetail = function (qId) {
    const modal = document.getElementById('upcoming-question-modal');
    const body = document.getElementById('upcoming-question-body');
    if (!modal || !body) return;

    body.innerHTML = `<div style="text-align:center; padding:2rem; color:var(--text-secondary);">불러오는 중...</div>`;
    modal.style.display = 'flex';
    setTimeout(() => modal.classList.add('show'), 10);

    fetch(`/api/questions?ids=${encodeURIComponent(qId)}`)
        .then(res => res.ok ? res.json() : {})
        .then(data => {
            const q = data[qId];
            if (!q) {
                body.innerHTML = `<div style="text-align:center; padding:2rem; color:var(--text-secondary);">문항 정보를 불러올 수 없습니다.</div>`;
                return;
            }

            const answerSet = new Set((q.answer || []).map(Number));
            const optionsHtml = (q.options || []).map((opt, idx) => {
                const optNum = idx + 1;
                const isCorrect = answerSet.has(optNum);
                return `
                    <div style="display:flex; gap:0.5rem; align-items:flex-start; padding:0.5rem 0.6rem; border-radius:6px; margin-bottom:0.35rem; background:${isCorrect ? 'rgba(16,185,129,0.08)' : 'transparent'}; border:1px solid ${isCorrect ? 'rgba(16,185,129,0.3)' : 'rgba(255,255,255,0.05)'};">
                        <span style="font-weight:700; color:${isCorrect ? 'var(--success)' : 'var(--text-secondary)'};">${optNum}${isCorrect ? ' ✓' : ''}</span>
                        <span style="color:var(--text-primary); white-space:pre-wrap;">${opt}</span>
                    </div>
                `;
            }).join('');

            const [year, num] = String(qId).split('_');
            body.innerHTML = `
                <div style="font-size:0.78rem; color:var(--text-secondary); margin-bottom:0.6rem;">${year}년 ${num}번</div>
                <div style="font-size:0.92rem; color:var(--text-primary); line-height:1.5; margin-bottom:1rem; white-space:pre-wrap;">${q.question}</div>
                <div style="margin-bottom:1rem;">${optionsHtml}</div>
                <div style="background:rgba(139,92,246,0.04); border:1px solid rgba(139,92,246,0.1); border-radius:8px; padding:0.7rem 0.8rem; font-size:0.82rem; line-height:1.5; color:var(--text-secondary); white-space:pre-wrap;">
                    <strong style="color:var(--text-primary);">해설</strong><br>${q.explanation || '등록된 해설이 없습니다.'}
                </div>
            `;
        })
        .catch(() => {
            body.innerHTML = `<div style="text-align:center; padding:2rem; color:var(--text-secondary);">문항 정보를 불러오는 중 오류가 발생했습니다.</div>`;
        });
};

window.closeUpcomingQuestionModal = function (event) {
    if (event && event.target && event.target.id !== 'upcoming-question-modal') return;
    const modal = document.getElementById('upcoming-question-modal');
    if (!modal) return;
    modal.classList.remove('show');
    setTimeout(() => { modal.style.display = 'none'; }, 250);
};

let upcomingDetailSortHeadersBound = false;
function bindUpcomingDetailSortHeaders() {
    if (upcomingDetailSortHeadersBound) return;
    const thRow = document.getElementById('upcoming-detail-th-row');
    if (!thRow) return;

    thRow.querySelectorAll('th[data-sort-key]').forEach(th => {
        th.addEventListener('click', () => {
            const key = th.getAttribute('data-sort-key');
            if (!key) return;

            if (UpcomingDetailState.sortKey === key) {
                UpcomingDetailState.sortOrder = (UpcomingDetailState.sortOrder === 'asc') ? 'desc' : 'asc';
            } else {
                UpcomingDetailState.sortKey = key;
                UpcomingDetailState.sortOrder = 'asc';
            }

            thRow.querySelectorAll('th[data-sort-key]').forEach(t => {
                const span = t.querySelector('.sort-icon');
                if (!span) return;
                span.textContent = (t.getAttribute('data-sort-key') === UpcomingDetailState.sortKey)
                    ? (UpcomingDetailState.sortOrder === 'desc' ? ' ▼' : ' ▲')
                    : '';
            });

            renderUpcomingDetailTbody();
        });
    });
    upcomingDetailSortHeadersBound = true;
}

/**
 * 과목/복습 간격 헤더의 필터 드롭다운(체크박스 목록)을 채우고 이벤트를 바인딩합니다.
 * [설계 의도] 값의 종류가 5개로 고정된 두 열(과목, 복습 간격)만 필터 대상으로 삼았습니다.
 * 체크박스 목록은 SUBJECT_NAMES/SRS_INTERVAL_DAYS를 기준으로 매번 동일하게 생성되므로
 * HTML에 값을 직접 하드코딩하지 않고 여기서 한 번만 만듭니다.
 */
let upcomingDetailFiltersBound = false;
function bindUpcomingDetailFilters() {
    if (upcomingDetailFiltersBound) return;

    const filterConfigs = [
        {
            key: 'subject',
            values: ['DB', 'SE', 'PM', 'SA', 'SC'].map(code => ({ value: code, label: SUBJECT_NAMES[code] })),
        },
        {
            key: 'stage',
            values: SRS_INTERVAL_DAYS.map((days, stage) => ({ value: stage, label: `${days}일 후` })),
        },
    ];

    filterConfigs.forEach(({ key, values }) => {
        const dropdown = document.getElementById(`filter-dropdown-${key}`);
        if (!dropdown) return;

        dropdown.innerHTML = `
            <div class="col-filter-actions">
                <button type="button" data-action="all">전체</button>
                <button type="button" data-action="none">해제</button>
            </div>
            ${values.map(v => `
                <label><input type="checkbox" data-filter-key="${key}" data-filter-value="${v.value}" checked> ${v.label}</label>
            `).join('')}
        `;

        dropdown.addEventListener('click', (e) => e.stopPropagation());

        dropdown.addEventListener('change', (e) => {
            const input = e.target;
            if (input.type !== 'checkbox') return;
            const rawValue = input.getAttribute('data-filter-value');
            const value = key === 'stage' ? Number(rawValue) : rawValue;
            if (input.checked) {
                UpcomingDetailState.filters[key].add(value);
            } else {
                UpcomingDetailState.filters[key].delete(value);
            }
            updateUpcomingFilterToggleState(key);
            renderUpcomingDetailTbody();
        });

        dropdown.querySelectorAll('.col-filter-actions button').forEach(btn => {
            btn.addEventListener('click', () => {
                const selectAll = btn.getAttribute('data-action') === 'all';
                const checkboxes = dropdown.querySelectorAll('input[type="checkbox"]');
                UpcomingDetailState.filters[key].clear();
                checkboxes.forEach(cb => {
                    cb.checked = selectAll;
                    if (selectAll) {
                        const v = key === 'stage' ? Number(cb.getAttribute('data-filter-value')) : cb.getAttribute('data-filter-value');
                        UpcomingDetailState.filters[key].add(v);
                    }
                });
                updateUpcomingFilterToggleState(key);
                renderUpcomingDetailTbody();
            });
        });
    });

    // 필터 아이콘 클릭 -> 해당 드롭다운만 토글 (다른 드롭다운은 닫음). th의 정렬 클릭으로는 전파하지 않음.
    document.querySelectorAll('.col-filter-toggle').forEach(toggle => {
        toggle.addEventListener('click', (e) => {
            e.stopPropagation();
            const key = toggle.getAttribute('data-filter-key');
            const dropdown = document.getElementById(`filter-dropdown-${key}`);
            if (!dropdown) return;
            const willOpen = !dropdown.classList.contains('open');
            document.querySelectorAll('.col-filter-dropdown').forEach(d => d.classList.remove('open'));
            if (willOpen) dropdown.classList.add('open');
        });
    });

    // 드롭다운 바깥을 클릭하면 열려 있는 드롭다운을 닫음
    document.addEventListener('click', () => {
        document.querySelectorAll('.col-filter-dropdown').forEach(d => d.classList.remove('open'));
    });

    upcomingDetailFiltersBound = true;
}

function updateUpcomingFilterToggleState(key) {
    const totalCount = key === 'subject' ? 5 : SRS_INTERVAL_DAYS.length;
    const toggle = document.querySelector(`.col-filter-toggle[data-filter-key="${key}"]`);
    if (!toggle) return;
    toggle.classList.toggle('active', UpcomingDetailState.filters[key].size < totalCount);
}

/**
 * "대기중인 복습" 요약 수치를 클릭하면 5과목 전체의 대기중 문항을 별도 화면(목록)으로 보여줍니다.
 */
window.showUpcomingDetailView = function () {
    switchView('upcoming-detail-view');
    bindUpcomingDetailSortHeaders();
    bindUpcomingDetailFilters();
    renderUpcomingDetailTbody();
    if (window.lucide) lucide.createIcons();
};

/**
 * 2. 메인 대시보드 및 통계 렌더링
 * [설계 의도] 카드에는 "오늘 복습 N개"(due)만 강조해 표시하고, 아직 복습 시기가 안 된 문항은
 * "대기중 M개"로 별도 노출해 사용자가 전체 백로그와 오늘 할 일을 구분할 수 있게 합니다.
 * 대기중 문항은 추가로 몇 일 간격(stage) 대기열에 몇 개씩 쌓여있는지도 함께 보여줍니다.
 */
function renderReviewDashboard() {
    const container = document.getElementById('subject-grid-container');
    if (!container) return;

    container.innerHTML = '';

    let totalDue = 0;
    let totalUpcoming = 0;

    const subjects = ['DB', 'SE', 'PM', 'SA', 'SC'];

    subjects.forEach(sub => {
        const dueList = ReviewState.dueQuestionsMap[sub] || [];
        const count = dueList.length;
        const upcomingCount = ReviewState.upcomingCountMap[sub] || 0;
        totalDue += count;
        totalUpcoming += upcomingCount;

        const card = document.createElement('div');
        card.className = 'review-subject-card';

        const countClass = count === 0 ? 'wrong-count-badge zero' : 'wrong-count-badge';
        const countLabel = count === 0 ? '완료 ✓' : `오늘 ${count}개`;
        const isBtnDisabled = count === 0 ? 'disabled' : '';
        const descText = upcomingCount > 0
            ? `${SUBJECT_DESCS[sub]} (대기중 ${upcomingCount}개)`
            : SUBJECT_DESCS[sub];

        const stageBreakdown = buildStageBreakdown(ReviewState.upcomingListMap[sub]);
        const stageBreakdownHtml = stageBreakdown.length > 0
            ? `<p class="card-stage-breakdown">${stageBreakdown.map(e => `${e.days}일 후 <strong>${e.cnt}</strong>개`).join(' &middot; ')}</p>`
            : '';

        card.innerHTML = `
            <div class="card-top-row">
                <span class="sub-title">${SUBJECT_NAMES[sub]}</span>
                <span class="${countClass}">${countLabel}</span>
            </div>
            <p class="card-desc">${descText}</p>
            ${stageBreakdownHtml}
            <button class="start-btn" onclick="startReview('${sub}')" ${isBtnDisabled}>
                <i data-lucide="play"></i> 복습 시작
            </button>
        `;
        container.appendChild(card);
    });

    // 상단 종합 스탯 업데이트
    document.getElementById('stats-total-wrong').textContent = `${totalDue}개`;
    const upcomingStatEl = document.getElementById('stats-total-upcoming');
    if (upcomingStatEl) upcomingStatEl.textContent = `${totalUpcoming}개`;

    // 아이콘 리프레시
    if (window.lucide) {
        lucide.createIcons();
    }
}

/**
 * 3. 오답 복습 세션 구동
 */
function startReview(subject) {
    const dueQIds = ReviewState.dueQuestionsMap[subject] || [];
    if (dueQIds.length === 0) {
        alert("이 과목은 오늘 복습할 문항이 없습니다!");
        return;
    }

    ReviewState.sessionQIds = dueQIds;
    ReviewState.currentIdx = 0;
    ReviewState.userSelections = {};
    ReviewState.isSubmitted = {};

    // 로딩 인디케이터 연출
    document.getElementById('runner-subject-title').textContent = SUBJECT_NAMES[subject];
    document.getElementById('runner-progress-text').textContent = '문항 로딩 중...';
    document.getElementById('card-question-text').textContent = '서버로부터 정밀 기출문제 팩을 다운로드하고 있습니다. 잠시만 기다려 주세요...';
    document.getElementById('card-options-container').innerHTML = '';
    document.getElementById('card-feedback-box').classList.add('hidden');

    switchView('card-view');

    // 1) 이번 세션에 실제로 풀 "오늘 복습 대상" 문항만 배치 조회 및 2) 단원 매핑 팩 동시 비동기 로딩 (Promise.all)
    // [설계 의도] 예전에는 subject=로 그 과목의 전체 기출문제(수백 개, 문항당 리치 에디터 이미지가
    // 포함된 경우 수백 KB)를 통째로 받아왔는데, 실제로 이번 세션에서 쓰는 건 오늘 복습 대상인
    // dueQIds(보통 수십~백여 개) 뿐이었습니다. ids= 배치 조회(다른 화면에서도 이미 쓰는 경로)로
    // 바꿔 불필요한 다운로드 용량과 지연을 줄입니다.
    const questionsPromise = fetch(`/api/questions?ids=${encodeURIComponent(dueQIds.join(','))}`)
        .then(res => {
            if (!res.ok) throw new Error("문제를 가져오지 못했습니다.");
            return res.json();
        });

    const dashboardPromise = fetch(`/api/dashboard?subject=${subject}&type=official`)
        .then(res => res.ok ? res.json() : [])
        .catch(() => []);

    Promise.all([questionsPromise, dashboardPromise])
        .then(([qData, dData]) => {
            ReviewState.questionsData = qData;
            window.dashboardData = dData; // 단원 매핑 데이터 전역 활성화

            // 이번 세션에 풀 문제들만 매핑 및 보기 셔플
            ReviewState.sessionQuizzes = ReviewState.sessionQIds.map(qId => {
                const quiz = qData[qId];
                if (quiz && quiz.options && quiz.options.length > 0) {
                    const indices = Array.from({ length: quiz.options.length }, (_, i) => i);
                    if (typeof shuffleArray === 'function') {
                        quiz.shuffledIndices = shuffleArray(indices);
                    } else {
                        // shuffleArray 폴백 구현
                        const arr = [...indices];
                        for (let i = arr.length - 1; i > 0; i--) {
                            const j = Math.floor(Math.random() * (i + 1));
                            [arr[i], arr[j]] = [arr[j], arr[i]];
                        }
                        quiz.shuffledIndices = arr;
                    }
                }
                return quiz;
            }).filter(q => q !== undefined);

            // AI 해설 즉시 보기(viewAiExplanation)가 캐시를 조회할 수 있도록 전역 저장소에도 등록합니다.
            window.loadedQuestions = window.loadedQuestions || {};
            ReviewState.sessionQuizzes.forEach(quiz => {
                window.loadedQuestions[quiz.id] = quiz;
            });

            if (ReviewState.sessionQuizzes.length === 0) {
                alert("해당 문제 본문 데이터를 찾을 수 없습니다.");
                backToDashboard();
                return;
            }

            // 첫 카드 렌더링
            renderCard(0);
        })
        .catch(err => {
            alert(err.message);
            backToDashboard();
        });
}

/**
 * 4. 현재 플래시카드 화면 렌더러
 */
function renderCard(idx) {
    ReviewState.currentIdx = idx;
    const quiz = ReviewState.sessionQuizzes[idx];
    if (!quiz) return;

    // [설계 의도] 카드가 최초로 화면에 뜬 시점만 소요시간 측정 시작점으로 기록합니다.
    // selectOption 등에 의한 재렌더링에서는 덮어쓰지 않아 "펼친 순간 ~ 제출 순간"이 그대로 유지됩니다.
    if (!ReviewState.questionStartTimes[quiz.id]) {
        ReviewState.questionStartTimes[quiz.id] = Date.now();
    }

    const total = ReviewState.sessionQuizzes.length;

    // 네비게이션 진척도 업데이트
    document.getElementById('runner-progress-text').textContent = `카드 ${idx + 1} / ${total}`;
    const progressPercent = ((idx + 1) / total) * 100;
    document.getElementById('runner-progress-fill').style.width = `${progressPercent}%`;

    // 메타 정보
    const [year, num] = quiz.id.split('_');
    document.getElementById('card-q-id').textContent = `${year}년도 ${SUBJECT_NAMES[quiz.subject || 'DB']} ${num}번 문항`;

    // concept 매핑 (만약 존재하면)
    let conceptTag = "공통 범위";
    if (window.dashboardData) {
        const matched = window.dashboardData.find(d => d.questions && d.questions.some(q => String(q.year) === String(year) && String(q.num) === String(num)));
        if (matched) conceptTag = matched.concept.split('.')[0] + '. ' + matched.concept.split('.').slice(1).join('.');
    }
    document.getElementById('card-concept-tag').textContent = conceptTag;
    document.getElementById('card-importance-tag').innerHTML = getImportanceBadgeHtml(quiz.importance);

    // 다음 해 출제 확률 칩(공식 개념·세부 주제) - 카드가 같은 문항으로 다시 그려질 때(보기 선택 등)는 펼침 상태를 유지하기 위해 새로 그리지 않습니다.
    const forecastChip = document.getElementById('card-forecast-chip');
    if (typeof ConceptForecast !== 'undefined' && forecastChip && forecastChip.dataset.cfKey !== quiz.id) {
        ConceptForecast.render(forecastChip, document.getElementById('card-forecast-detail'), year, num);
    }

    // 본문 주입 (리치 에디터로 저장된 이미지 포함 HTML을 그대로 렌더링)
    document.getElementById('card-question-text').innerHTML = quiz.question;

    // 보기 옵션 렌더링
    const optionsContainer = document.getElementById('card-options-container');
    optionsContainer.innerHTML = '';

    const numSymbols = ["①", "②", "③", "④", "⑤"];
    const isSubmitted = !!ReviewState.isSubmitted[quiz.id];
    const isRevealedException = !!ReviewState.isRevealedException[quiz.id];
    const selectedOpt = ReviewState.userSelections[quiz.id];

    // [설계 의도] 중요도 '예외' 문항은 채점 대상이 아니므로 "중요도예외" 버튼으로 정답을
    // 먼저 보여주되, 일반 제출처럼 보기를 잠그지는 않습니다. 정답을 확인한 뒤에도 보기를
    // 계속 눌러보며 자기 자신의 선택이 맞았는지 직접 체크할 수 있게 둡니다.
    const exceptionBtn = document.getElementById('exception-reveal-btn');
    if (exceptionBtn) {
        const showExceptionBtn = quiz.importance === '예외' && !isSubmitted && !isRevealedException;
        exceptionBtn.classList.toggle('hidden', !showExceptionBtn);
        exceptionBtn.onclick = () => revealExceptionAnswer(quiz.id);
    }

    // 실제 정답 리스트 파싱
    let cAns = [];
    if (quiz.answer) {
        if (Array.isArray(quiz.answer)) {
            cAns = quiz.answer;
        } else {
            cAns = [parseInt(quiz.answer)];
        }
    }

    const indices = quiz.shuffledIndices || Array.from({ length: quiz.options.length }, (_, i) => i);

    indices.forEach((oIdx, displayIdx) => {
        const optText = quiz.options[oIdx];
        const optNum = oIdx + 1;
        const sym = numSymbols[displayIdx] || `${optNum}`;
        const button = document.createElement('button');
        button.className = 'card-opt-btn';

        button.innerHTML = `
            <span class="card-opt-num">${sym}</span>
            <span class="card-opt-text">${optText}</span>
        `;

        if (isSubmitted) {
            button.disabled = true;
            // 채점 상태 오버레이 클래스 부여
            const isCorrectOpt = cAns.includes(optNum);
            const isUserChoice = (selectedOpt === optNum);

            if (isCorrectOpt) {
                button.classList.add('correct-ans');
            } else if (isUserChoice) {
                button.classList.add('wrong-ans');
            } else {
                button.classList.add('disabled-ans');
            }
        } else if (isRevealedException) {
            // [설계 의도] 정답은 항상 초록으로 표시해 두고, 보기는 계속 클릭 가능하게 둡니다.
            // 사용자가 다른 보기를 눌러보면 그 보기에 정오 표시가 곧바로 반영되어, 제출 없이도
            // "내가 골랐으면 맞았을지" 직접 체크해볼 수 있습니다.
            const isCorrectOpt = cAns.includes(optNum);
            if (isCorrectOpt) {
                button.classList.add('correct-ans');
            } else if (selectedOpt === optNum) {
                button.classList.add('wrong-ans');
            }
            button.addEventListener('click', (event) => handleCardOptionClick(event, button, quiz.id, optNum));
        } else {
            // [설계 의도] 클릭 즉시 채점하지 않고 선택만 표시합니다. 실제 채점은 "답안 제출" 버튼을 눌러야 진행됩니다.
            if (selectedOpt === optNum) {
                button.classList.add('selected');
            }
            button.addEventListener('click', (event) => handleCardOptionClick(event, button, quiz.id, optNum));
        }

        optionsContainer.appendChild(button);
    });

    // 이 문항의 펜 필기를 지문·보기 위에 다시 그립니다(문항 id 기준으로 카드를 오가도, 다음 복습 때도 유지).
    // 서버 키는 학습상세분석의 "이력id_문항번호"와 겹치지 않게 rv_ 를 붙입니다.
    if (window.PenSketch) PenSketch.showQuestion(quiz, indices, `rv_${quiz.id}`);

    // 답안 제출 버튼 상태 갱신: 제출 전엔 선택된 보기가 있어야만 활성화, 제출 후엔(혹은 중요도예외
    // 확인 후에는) 숨김 - 예외 확인 모드는 제출이라는 개념 자체가 없으므로 버튼이 필요 없습니다.
    const submitBtn = document.getElementById('btn-submit-answer');
    if (submitBtn) {
        if (isSubmitted || isRevealedException) {
            submitBtn.classList.add('hidden');
        } else {
            submitBtn.classList.remove('hidden');
            submitBtn.disabled = (selectedOpt === undefined || selectedOpt === null);
        }
    }

    // 피드백 박스 노출 분기 제어
    const feedbackBox = document.getElementById('card-feedback-box');

    if (isSubmitted || isRevealedException) {
        const isUserCorrect = cAns.includes(selectedOpt);
        const banner = document.getElementById('card-feedback-banner');
        const ansStr = cAns.map(n => {
            const displayIdx = quiz.shuffledIndices ? quiz.shuffledIndices.indexOf(n - 1) : (n - 1);
            return numSymbols[displayIdx] || (displayIdx + 1);
        }).join(', ');

        if (isRevealedException) {
            // 중요도 '예외' 문항을 버튼으로 바로 확인한 경우: 맞고 틀림을 채점하지 않고
            // 중립적인 안내 문구로 정답만 알려줍니다.
            banner.className = 'feedback-banner exception';
            banner.innerHTML = `<i data-lucide="info"></i> 중요도 예외 문항입니다. (정답: ${ansStr})`;
        } else if (isUserCorrect) {
            banner.className = 'feedback-banner correct';
            banner.innerHTML = '<i data-lucide="check-circle"></i> 정답입니다!';
        } else {
            banner.className = 'feedback-banner wrong';
            banner.innerHTML = `<i data-lucide="x-circle"></i> 오답입니다. (정답: ${ansStr})`;
        }

        // 해설 박스 기재
        const explanationBox = document.getElementById('card-explanation-box');
        explanationBox.innerHTML = `
            <div class="explanation-toggle-container">
                <button class="explanation-toggle-btn" onclick="toggleExplanationCollapse(this, '${quiz.id}')" style="background: rgba(139, 92, 246, 0.15); border: 1px solid rgba(139, 92, 246, 0.3); color: #c084fc; padding: 0.35rem 0.8rem; border-radius: 6px; font-size: 0.76rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 0.3rem; outline: none;">
                    <span>💡 해설보기</span>
                </button>
                <div class="explanation-text-box" style="display: none; margin-top: 0.6rem; font-size: 0.82rem; line-height: 1.5; color: var(--text-secondary); white-space: pre-wrap;">
                    <strong>💡 정답 해설:</strong><br>${quiz.explanation || "등록된 추가 상세 해설이 없습니다."}
                    <div class="ai-explain-section" style="margin-top: 0.6rem; padding-top: 0.6rem; border-top: 1px dashed rgba(139, 92, 246, 0.18); white-space: normal;">
                        <button class="ai-explain-btn" id="ai-explain-trigger-${quiz.id}" onclick="viewAiExplanation('${quiz.id}', 'ai-explain-box-${quiz.id}')" style="background: none; border: none; color: #a78bfa; font-size: 0.72rem; font-weight: 700; cursor: pointer; padding: 0; font-family: inherit;">${quiz.ai_explanation ? '📖 AI 해설 보기' : '✨ AI 해설 생성'}</button>
                        <div id="ai-explain-box-${quiz.id}" class="ai-explain-box" style="margin-top: 0.4rem;"></div>
                    </div>
                </div>
            </div>
        `;

        feedbackBox.classList.remove('hidden');
    } else {
        feedbackBox.classList.add('hidden');
    }

    // 컨트롤 버튼 활성화 상태 갱신
    document.getElementById('btn-prev').disabled = (idx === 0);

    // 제출(또는 중요도예외 확인) 전에는 다음 카드 이동을 원천 차단하여 순차 풀이 강제
    const nextBtn = document.getElementById('btn-next');
    nextBtn.disabled = !(isSubmitted || isRevealedException);

    // 아이콘 새로고침
    if (window.lucide) {
        lucide.createIcons();
    }
}

/* ==========================================================================
   문제 수정 (대시보드의 리치 에디터 + 이미지 업로드 기능을 동일하게 재사용)
   [설계 의도] dashboard_common.js에 정의된 공용 헬퍼(toEditableHtml, handleRichEditorPaste,
   getRichEditorValue, initEditImagePreview 등)는 idx로 element id를 구성할 뿐 아코디언 구조에
   의존하지 않으므로, 고정 idx('review')로 그대로 재사용해 대시보드와 완전히 동일한 편집 동작을
   보장합니다. 다만 저장/취소 후 되돌아갈 화면은 아코디언 렌더러가 아닌 review.js 자신의
   renderCard()이므로, startEditQuestion/saveEditQuestion 자체는 재사용하지 않고 이 전용 버전을 둡니다.
   ========================================================================== */
const REVIEW_EDIT_IDX = 'review';

function onEditReviewBtnClick(event) {
    if (event) event.stopPropagation();
    const isEditing = document.getElementById('card-edit-form-container') !== null;
    if (isEditing) {
        cancelEditReviewQuestion();
    } else {
        startEditReviewQuestion();
    }
}

function startEditReviewQuestion() {
    const quiz = ReviewState.sessionQuizzes[ReviewState.currentIdx];
    if (!quiz) return;

    const idx = REVIEW_EDIT_IDX;
    const qId = quiz.id;
    const data = quiz;

    // 편집 중에는 문제 풀이 UI(보기/제출/피드백)를 숨기고 편집 폼만 노출합니다.
    document.getElementById('card-question-section').classList.add('hidden');
    document.getElementById('card-options-container').classList.add('hidden');
    const submitRow = document.getElementById('answer-submit-row');
    if (submitRow) submitRow.classList.add('hidden');
    document.getElementById('card-feedback-box').classList.add('hidden');

    let htmlContent = `
        <div class="edit-form-container" id="card-edit-form-container" style="display: flex; flex-direction: column; gap: 1rem; padding: 0.5rem 0;">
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
        const escapedOpt = (opt || '').replace(/"/g, '&quot;');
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
                <div style="display: flex; gap: 1rem; flex-wrap: wrap; padding: 0.5rem; background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(139, 92, 246, 0.2); border-radius: 4px;">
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
                <button onclick="saveEditReviewQuestion(event)" style="background: #8b5cf6; border: none; color: #ffffff; padding: 0.4rem 1rem; border-radius: 4px; font-size: 0.85rem; font-weight: bold; cursor: pointer;">💾 저장</button>
                <button onclick="cancelEditReviewQuestion(event)" style="background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.15); color: var(--text-secondary); padding: 0.4rem 1rem; border-radius: 4px; font-size: 0.85rem; cursor: pointer; font-family: inherit;">취소</button>
            </div>
        </div>
    `;

    const editContainer = document.getElementById('card-edit-container');
    editContainer.innerHTML = htmlContent;
    editContainer.classList.remove('hidden');

    initEditImagePreview(idx, qId);
    // dashboard_common.js의 공용 헬퍼 재사용 - 이 기능이 생기기 전에 저장된 이미지도
    // 편집창을 열 때 리사이즈 핸들이 붙도록 업그레이드합니다.
    if (typeof enableRichEditorImageResize === 'function') enableRichEditorImageResize(idx);

    const editBtn = document.getElementById('edit-question-btn');
    if (editBtn) editBtn.innerText = '✕ 취소';
}

/**
 * [설계 의도] 수정한 질문/보기/정답/해설/이미지를 대시보드와 동일한 API(/api/question/update,
 * /api/question/upload-image)로 저장하고, 현재 세션에 로드된 문제 객체를 즉시 동기화합니다.
 */
function saveEditReviewQuestion(event) {
    if (event) event.stopPropagation();

    const quiz = ReviewState.sessionQuizzes[ReviewState.currentIdx];
    if (!quiz) return;

    const idx = REVIEW_EDIT_IDX;
    const qId = quiz.id;

    const qTextVal = getRichEditorValue(`edit-q-text-${idx}`);
    const optInputs = document.querySelectorAll(`.edit-opt-input-${idx}`);
    const optionsVal = [];
    optInputs.forEach(input => optionsVal.push(input.value));

    const answerCheckboxes = document.querySelectorAll(`.edit-answer-chk-${idx}:checked`);
    const answerArr = Array.from(answerCheckboxes).map(chk => parseInt(chk.value));
    const explanationVal = getRichEditorValue(`edit-q-explanation-${idx}`);
    const importanceSelect = document.getElementById(`edit-q-importance-${idx}`);
    const importanceVal = importanceSelect ? importanceSelect.value : '중';

    const updateData = { id: qId, question: qTextVal, options: optionsVal, answer: answerArr, explanation: explanationVal, importance: importanceVal };
    const imageState = (window.pendingImageEdits && window.pendingImageEdits[idx]) || { dataUrl: null, remove: false };

    fetch('/api/question/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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

            // 현재 세션에 로드된 문제 객체(캐시 포함, 동일 참조)를 즉시 동기화
            quiz.question = qTextVal;
            quiz.options = optionsVal;
            quiz.answer = answerArr;
            quiz.explanation = explanationVal;
            quiz.importance = importanceVal;
            document.getElementById('card-importance-tag').innerHTML = getImportanceBadgeHtml(importanceVal);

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
                alert("문제가 성공적으로 저장되었습니다.");
            }
            if (window.pendingImageEdits) delete window.pendingImageEdits[idx];
            closeEditReviewQuestion();
        })
        .catch(err => {
            if (err !== null) {
                console.error(err);
                alert("서버와 통신 중 오류가 발생하여 저장에 실패했습니다.");
            }
        });
}

function cancelEditReviewQuestion(event) {
    if (event) event.stopPropagation();
    if (window.pendingImageEdits) delete window.pendingImageEdits[REVIEW_EDIT_IDX];
    closeEditReviewQuestion();
}

/**
 * [설계 의도] 편집 폼을 정리하고 문제 풀이 UI(보기/제출/피드백)를 원래 상태로 복원합니다.
 */
function closeEditReviewQuestion() {
    const editContainer = document.getElementById('card-edit-container');
    if (editContainer) {
        editContainer.innerHTML = '';
        editContainer.classList.add('hidden');
    }

    document.getElementById('card-question-section').classList.remove('hidden');
    document.getElementById('card-options-container').classList.remove('hidden');
    const submitRow = document.getElementById('answer-submit-row');
    if (submitRow) submitRow.classList.remove('hidden');

    const editBtn = document.getElementById('edit-question-btn');
    if (editBtn) editBtn.innerText = '✏️ 수정';

    renderCard(ReviewState.currentIdx);
}

/**
 * [설계 의도] 보기 텍스트를 드래그해 복사하려는 시도가 클릭으로 이어졌을 때,
 * 정답 선택이 함께 토글되어버리는 것을 막습니다(메인 인라인 퀴즈의 handleInlineOptionClick과 동일한 패턴).
 * 실제로 카드 안에서 텍스트가 드래그 선택된 경우에만 토글을 건너뜁니다.
 */
function handleCardOptionClick(event, buttonEl, qId, optNum) {
    const sel = (window.getSelection && window.getSelection()) ? window.getSelection() : null;
    const hasSelection = !!(sel && !sel.isCollapsed && sel.toString && sel.toString().trim().length > 0);
    const clickedTextNode = !!(event && event.target && event.target.closest && event.target.closest('.card-opt-text, .card-opt-num'));

    if (hasSelection && clickedTextNode && buttonEl && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const selectionInsideButton = buttonEl.contains(range.startContainer) || buttonEl.contains(range.endContainer);
        if (selectionInsideButton) {
            return;
        }
    }

    if (sel && sel.removeAllRanges) sel.removeAllRanges();
    selectOption(qId, optNum);
}

/**
 * [설계 의도] 보기를 클릭하면 채점 없이 선택 상태만 기록하고 카드를 다시 그려 하이라이트와
 * "답안 제출" 버튼 활성화 상태를 갱신합니다. 실제 채점은 submitCurrentAnswer()에서 이뤄집니다.
 */
function selectOption(qId, optNum) {
    if (ReviewState.isSubmitted[qId]) return;
    ReviewState.userSelections[qId] = optNum;
    renderCard(ReviewState.currentIdx);
}

/**
 * [설계 의도] 중요도 '예외' 문항은 정상적인 채점 대상이 아니므로, 보기를 고르고 "답안 제출"을
 * 누르는 일반 흐름 대신 이 버튼 하나로 채점 없이 정답만 바로 확인합니다. submitAnswer()와
 * 달리 /api/quiz/submit을 호출하지 않으므로 이력(quiz_history)에 남지 않고 SRS 복습 간격도
 * 바뀌지 않습니다 — 단지 "정답 확인"일 뿐 "풀이 시도"로 취급하지 않기 위함입니다.
 */
function revealExceptionAnswer(qId) {
    if (ReviewState.isSubmitted[qId] || ReviewState.isRevealedException[qId]) return;
    ReviewState.isRevealedException[qId] = true;
    renderCard(ReviewState.currentIdx);
}

/**
 * [설계 의도] "답안 제출" 버튼 클릭 시, 현재 카드에서 선택해 둔 보기를 가져와 실제 채점을 진행합니다.
 */
function submitCurrentAnswer() {
    const quiz = ReviewState.sessionQuizzes[ReviewState.currentIdx];
    if (!quiz) return;

    const selectedOpt = ReviewState.userSelections[quiz.id];
    if (selectedOpt === undefined || selectedOpt === null) return;

    submitAnswer(quiz.id, selectedOpt);
}

/**
 * 5. 카드 답안 선택 제출 및 채점
 */
function submitAnswer(qId, selectedOption) {
    const quiz = ReviewState.sessionQuizzes[ReviewState.currentIdx];
    if (!quiz) return;

    // 상태 적재
    ReviewState.userSelections[qId] = selectedOption;
    ReviewState.isSubmitted[qId] = true;

    // 정답 리스트 파싱
    let cAns = [];
    if (quiz.answer) {
        if (Array.isArray(quiz.answer)) {
            cAns = quiz.answer;
        } else {
            cAns = [parseInt(quiz.answer)];
        }
    }

    // 채점 규칙 적용: 다중 정답 시 하나만 맞아도 정답 인정
    const isCorrect = cAns.includes(selectedOption);

    // 백엔드 제출 데이터 payload 생성
    const subject = (quiz.subject || 'DB').toUpperCase();

    // 이 기출 문항이 포함된 대표 concept 탐색
    let conceptName = "기타";
    if (window.dashboardData) {
        const [year, num] = qId.split('_');
        const matched = window.dashboardData.find(d => d.questions && d.questions.some(q => String(q.year) === String(year) && String(q.num) === String(num)));
        if (matched) conceptName = matched.concept;
    }

    // 카드가 열린 시점부터 제출 시점까지의 풀이 소요시간(초)
    const startTs = ReviewState.questionStartTimes[qId];
    const elapsedTime = startTs ? Math.max(0, Math.round((Date.now() - startTs) / 1000)) : null;

    const payload = {
        subject: subject,
        concept: conceptName,
        total_questions: 1,
        correct_count: isCorrect ? 1 : 0,
        wrong_count: isCorrect ? 0 : 1,
        details: {
            q_id: qId,
            user_choice: [selectedOption],
            correct_answer: cAns,
            is_correct: isCorrect,
            elapsed_time: elapsedTime
        }
    };

    // 백엔드 API 비동기 발송 (응답의 srs 필드로 다음 복습 일정을 안내)
    fetch('/api/quiz/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })
        .then(res => res.ok ? res.json() : null)
        .then(resData => {
            if (resData && resData.srs) renderSrsFeedback(qId, resData.srs);
        })
        .catch(err => console.error("백엔드 이력 전송 실패", err));

    // 화면 즉시 리렌더링
    renderCard(ReviewState.currentIdx);
}

/**
 * [설계 의도] 서버가 계산한 다음 복습 일정(간격/마스터 여부)을 해설 영역 하단에 안내 문구로 덧붙입니다.
 * 응답이 도착하기 전에 사용자가 다른 카드로 넘어갔을 수 있으므로, 현재 카드가 여전히 해당 문항인지 확인 후 덧붙입니다.
 */
function renderSrsFeedback(qId, srsInfo) {
    const currentQuiz = ReviewState.sessionQuizzes[ReviewState.currentIdx];
    if (!currentQuiz || currentQuiz.id !== qId) return;

    const explanationBox = document.getElementById('card-explanation-box');
    if (!explanationBox) return;

    const existingNote = explanationBox.querySelector('.srs-schedule-note');
    if (existingNote) existingNote.remove();

    const note = document.createElement('div');
    note.className = 'srs-schedule-note';
    note.textContent = srsInfo.mastered
        ? '🎉 이 문항은 복습 완료(마스터) 처리되어 더 이상 큐에 나타나지 않습니다!'
        : `🗓️ 다음 복습: ${srsInfo.interval_days}일 후`;
    explanationBox.appendChild(note);
}

/**
 * 6. 플래시카드 네비게이션 컨트롤러
 */
function prevCard() {
    if (ReviewState.currentIdx > 0) {
        renderCard(ReviewState.currentIdx - 1);
    }
}

function nextCard() {
    const total = ReviewState.sessionQuizzes.length;
    if (ReviewState.currentIdx < total - 1) {
        renderCard(ReviewState.currentIdx + 1);
    } else {
        // 마지막 카드 완료 시 자동 종료 및 목록으로 복귀 피드백
        alert("이번 과목의 오늘 복습 대상을 모두 학습했습니다!");
        backToDashboard();
    }
}

/**
 * 7. 뷰 전환 및 목록 복귀
 */
function backToDashboard() {
    switchView('dashboard-view');
    // 복귀 시 스케줄을 실시간 재조회하여 오늘 복습 대상 개수를 동기화
    initWrongAnswers();
}

function switchView(viewId) {
    document.querySelectorAll('.view-panel').forEach(panel => {
        panel.classList.remove('active');
    });
    const target = document.getElementById(viewId);
    if (target) {
        target.classList.add('active');
    }
    // 펜 필기 동그라미 버튼은 문제를 푸는 카드 화면에서만 보여줍니다.
    document.body.classList.toggle('pen-sketch-off', viewId !== 'card-view');
}

/**
 * 해설 영역 접기/펼치기 토글 헬퍼 함수.
 * [설계 의도] 해설을 펼치는 순간, 캐시된 AI 해설이 있다면 네트워크 호출 없이 함께 즉시 펼쳐줍니다
 * (yearly_exam.js의 "ai해설 즉각 펼치기"와 동일한 동작을 오답노트에도 적용).
 */
window.toggleExplanationCollapse = function (btn, qId) {
    const box = btn.nextElementSibling;
    if (!box) return;
    const isHidden = box.style.display === 'none';
    if (isHidden) {
        box.style.display = 'block';
        btn.querySelector('span').textContent = '💡 해설접기';
        btn.style.background = 'rgba(239, 68, 68, 0.12)';
        btn.style.borderColor = 'rgba(239, 68, 68, 0.25)';
        btn.style.color = '#fca5a5';
        if (qId && typeof window.revealCachedAiExplanation === 'function') {
            window.revealCachedAiExplanation(qId, `ai-explain-box-${qId}`);
        }
    } else {
        box.style.display = 'none';
        btn.querySelector('span').textContent = '💡 해설보기';
        btn.style.background = 'rgba(139, 92, 246, 0.15)';
        btn.style.borderColor = 'rgba(139, 92, 246, 0.3)';
        btn.style.color = '#c084fc';
    }
};
