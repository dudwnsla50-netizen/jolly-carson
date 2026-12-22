/**
 * [설계 의도] 문항의 공식 출제기준 개념이 다음 해 시험에 나올 확률을 칩으로 보여주는 공용 모듈.
 * 오답복습(review.js)과 모의고사(yearly_exam.js)가 함께 씁니다.
 *
 * - 확률 계산은 서버(/api/analytics/concept-forecast)가 개념 단위로 한 번에 해서 내려주고,
 *   이 모듈은 페이지당 한 번만 받아 캐시합니다. 문항을 넘길 때마다 요청하지 않습니다.
 * - 한 문항이 여러 개념에 걸치면 칩에는 가장 높은 확률을 보여주고, 개념별 수치는 상세 패널에 나눠 보여줍니다.
 *   서로 독립이 아닌 개념 확률을 곱해 "문항 전체 확률"을 만들면 근거 없는 숫자가 되기 때문입니다.
 * - 모바일에는 hover 툴팁이 없으므로 칩을 탭해 상세 패널을 펼치고 접는 방식으로 동작합니다.
 */
const ConceptForecast = (() => {
    let loadPromise = null;

    function load() {
        if (!loadPromise) {
            loadPromise = fetch('/api/analytics/concept-forecast')
                .then(res => (res.ok ? res.json() : null))
                .catch(err => {
                    console.warn('[경고] 개념 출제 예측 데이터를 불러오지 못했습니다:', err);
                    return null;
                });
        }
        return loadPromise;
    }

    function escapeHtml(text) {
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    // 80% 이상은 거의 매년 나오는 개념, 50% 미만은 출제가 드문 개념으로 구분합니다.
    function levelClass(prob) {
        if (prob >= 80) return 'cf-level-high';
        if (prob >= 50) return 'cf-level-mid';
        return 'cf-level-low';
    }

    function clear(chipHost, detailHost) {
        chipHost.innerHTML = '';
        chipHost.style.display = 'none';
        detailHost.innerHTML = '';
        detailHost.hidden = true;
    }

    function buildDetailHtml(targetYearShort, items) {
        const rows = items.map(item => `
            <div class="cf-row">
                <span class="cf-row-name">${escapeHtml(item.concept)}</span>
                <span class="cf-row-stats"><b class="${levelClass(item.prob)}">${item.prob}%</b> · ${item.total_years}년 중 ${item.years_hit}회 출제 · 연 ${item.avg_per_year}문항</span>
            </div>
        `).join('');
        return `
            <div class="cf-detail-title">${targetYearShort}년 출제 확률 (최근 기출 가중 추정)</div>
            ${rows}
        `;
    }

    /**
     * chipHost: 칩이 들어갈 인라인 요소, detailHost: 칩 아래 전체 폭으로 펼쳐질 블록 요소.
     * 문항을 빠르게 넘기면 응답이 늦게 도착할 수 있어, 요청 시점의 문항 키와 현재 키가 다르면 그리지 않습니다.
     */
    async function render(chipHost, detailHost, year, questionNum) {
        if (!chipHost || !detailHost) return;
        const qKey = `${year}_${questionNum}`;
        chipHost.dataset.cfKey = qKey;
        clear(chipHost, detailHost);

        const data = await load();
        if (chipHost.dataset.cfKey !== qKey) return;
        if (!data || !data.target_year || !data.question_map) return;

        const conceptNames = data.question_map[qKey] || [];
        const items = conceptNames
            .map(name => (data.concepts[name] ? { concept: name, ...data.concepts[name] } : null))
            .filter(Boolean)
            .sort((a, b) => b.prob - a.prob);
        if (items.length === 0) return;

        const targetYearShort = String(data.target_year).slice(-2);
        const top = items[0];
        const moreLabel = items.length > 1 ? ` 외 ${items.length - 1}` : '';

        chipHost.innerHTML = `
            <button type="button" class="cf-chip" aria-expanded="false" title="이 문항 개념이 ${data.target_year}년 시험에 출제될 확률 (탭하면 개념별 상세)">
                📈 ${targetYearShort}년 출제 <b class="${levelClass(top.prob)}">${top.prob}%</b>${moreLabel}<span class="cf-caret">▼</span>
            </button>
        `;
        chipHost.style.display = '';
        detailHost.innerHTML = buildDetailHtml(targetYearShort, items);

        const chipBtn = chipHost.querySelector('.cf-chip');
        chipBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            const willOpen = detailHost.hidden;
            detailHost.hidden = !willOpen;
            chipBtn.setAttribute('aria-expanded', String(willOpen));
        });
    }

    return { load, render };
})();
