/**
 * [설계 의도] 문항이 다음 해 시험에 나올 가능성을 두 단위로 나란히 보여주는 공용 모듈.
 * 오답복습(review.js)과 모의고사(yearly_exam.js)가 함께 씁니다.
 *
 *  - 개념 칩: 공식 출제기준 개념(예: "2-c. 네트워크/시스템 보안 공격") 기준. 범위가 넓어 대체로 높게 나옵니다.
 *    한 문항이 여러 개념에 걸치면 가장 높은 확률을 칩에 보이고, 개념별 수치는 상세에 나눠 보여줍니다.
 *    서로 독립이 아닌 개념 확률을 곱해 "문항 전체 확률"을 만들면 근거 없는 숫자가 되기 때문입니다.
 *  - 주제 칩: 기출을 세부 출제 주제(예: "리눅스/유닉스 시스템 보안")로 분류한 data/question_topics.json 기준.
 *    "이런 유형의 문제가 또 나올까"에 더 가까운 숫자입니다. 문항당 주제는 하나입니다.
 *
 * 확률 계산은 서버가 단위별로 한 번에 해서 내려주고(/api/analytics/concept-forecast, /topic-forecast),
 * 이 모듈은 페이지당 한 번씩만 받아 캐시합니다. 모바일에는 hover 툴팁이 없으므로 칩을 탭해 상세를 펼치고 접습니다.
 * 두 칩은 각자 자기 상세 블록만 여닫고, 둘 다 접히면 상세 패널 자체를 숨깁니다.
 */
const ConceptForecast = (() => {
    const loadPromises = {};

    function fetchOnce(url) {
        if (!loadPromises[url]) {
            loadPromises[url] = fetch(url)
                .then(res => (res.ok ? res.json() : null))
                .catch(err => {
                    console.warn(`[경고] 출제 예측 데이터를 불러오지 못했습니다 (${url}):`, err);
                    return null;
                });
        }
        return loadPromises[url];
    }

    function load() {
        return Promise.all([
            fetchOnce('/api/analytics/concept-forecast'),
            fetchOnce('/api/analytics/topic-forecast'),
        ]);
    }

    function escapeHtml(text) {
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    // 80% 이상은 거의 매년 나오는 범위, 50% 미만은 출제가 드문 범위로 구분합니다.
    function levelClass(prob) {
        if (prob >= 80) return 'cf-level-high';
        if (prob >= 50) return 'cf-level-mid';
        return 'cf-level-low';
    }

    // 출제된 연도를 2자리로 나열해 "언제 나왔는지"를 한눈에 보이게 합니다. (예: 18·19·20·22·24)
    function formatYears(years) {
        if (!years || years.length === 0) return '출제 기록 없음';
        return years.map(y => String(y).slice(-2)).join('·');
    }

    function chipHtml(kind, label, prob, suffix, title) {
        return `<button type="button" class="cf-chip" data-cf="${kind}" aria-expanded="false" title="${escapeHtml(title)}">`
            + `${label} <b class="${levelClass(prob)}">${prob}%</b>${suffix}<span class="cf-caret">▼</span></button>`;
    }

    /** 개념 단위: 문항에 연결된 공식 개념 목록(확률 높은 순). 없으면 null */
    function buildConceptPart(data, qKey, yy) {
        if (!data || !data.target_year || !data.question_map || !data.concepts) return null;
        const items = (data.question_map[qKey] || [])
            .map(name => (data.concepts[name] ? { concept: name, ...data.concepts[name] } : null))
            .filter(Boolean)
            .sort((a, b) => b.prob - a.prob);
        if (items.length === 0) return null;

        const more = items.length > 1 ? ` 외 ${items.length - 1}` : '';
        const rows = items.map(item => `
            <div class="cf-row">
                <span class="cf-row-name">${escapeHtml(item.concept)}</span>
                <span class="cf-row-stats"><b class="${levelClass(item.prob)}">${item.prob}%</b> · ${item.total_years}년 중 ${item.years_hit}회 출제 · 연 ${item.avg_per_year}문항</span>
            </div>`).join('');
        return {
            chip: chipHtml('concept', `${yy}년 개념`, items[0].prob, more, `이 문항의 공식 출제기준 개념이 ${data.target_year}년 시험에 출제될 확률 (탭하면 개념별 상세)`),
            detail: `<div class="cf-detail-title">공식 개념 · ${yy}년 출제 확률 (최근 기출 가중 추정)</div>${rows}`,
        };
    }

    /** 세부 주제 단위: 문항의 세부 출제 주제 하나. 없으면 null */
    function buildTopicPart(data, qKey, yy) {
        if (!data || !data.target_year || !data.question_map || !data.topics) return null;
        const topic = data.topics[data.question_map[qKey]];
        if (!topic) return null;

        return {
            chip: chipHtml('topic', `${yy}년 주제`, topic.prob, '', `세부 주제 "${topic.name}"가 ${data.target_year}년 시험에 출제될 확률 (탭하면 상세)`),
            detail: `
                <div class="cf-detail-title">세부 주제 · ${yy}년 출제 확률 (최근 기출 가중 추정)</div>
                <div class="cf-row">
                    <span class="cf-row-name">${escapeHtml(topic.name)}</span>
                    <span class="cf-row-stats"><b class="${levelClass(topic.prob)}">${topic.prob}%</b> · ${topic.total_years}년 중 ${topic.years.length}회 출제 · ${topic.question_count}문항</span>
                </div>
                <div class="cf-row-sub">출제 연도: ${formatYears(topic.years)}</div>
                <div class="cf-row-sub">${escapeHtml(topic.scope || '')}</div>`,
        };
    }

    function clear(chipHost, detailHost) {
        chipHost.innerHTML = '';
        chipHost.style.display = 'none';
        detailHost.innerHTML = '';
        detailHost.hidden = true;
    }

    /**
     * chipHost: 칩들이 들어갈 인라인 요소, detailHost: 칩 아래 전체 폭으로 펼쳐질 블록 요소.
     * 문항을 빠르게 넘기면 응답이 늦게 도착할 수 있어, 요청 시점의 문항 키와 현재 키가 다르면 그리지 않습니다.
     */
    async function render(chipHost, detailHost, year, questionNum) {
        if (!chipHost || !detailHost) return;
        const qKey = `${year}_${questionNum}`;
        chipHost.dataset.cfKey = qKey;
        clear(chipHost, detailHost);

        const [conceptData, topicData] = await load();
        if (chipHost.dataset.cfKey !== qKey) return;

        const targetYear = (conceptData && conceptData.target_year) || (topicData && topicData.target_year);
        if (!targetYear) return;
        const yy = String(targetYear).slice(-2);

        const parts = { concept: buildConceptPart(conceptData, qKey, yy), topic: buildTopicPart(topicData, qKey, yy) };
        const kinds = Object.keys(parts).filter(k => parts[k]);
        if (kinds.length === 0) return;

        chipHost.innerHTML = kinds.map(k => parts[k].chip).join('');
        chipHost.style.display = '';
        detailHost.innerHTML = kinds.map(k => `<div class="cf-section" data-cf="${k}" hidden>${parts[k].detail}</div>`).join('');

        chipHost.querySelectorAll('.cf-chip').forEach(chipBtn => {
            chipBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                const section = detailHost.querySelector(`.cf-section[data-cf="${chipBtn.dataset.cf}"]`);
                const willOpen = section.hidden;
                section.hidden = !willOpen;
                chipBtn.setAttribute('aria-expanded', String(willOpen));
                detailHost.hidden = !detailHost.querySelector('.cf-section:not([hidden])');
            });
        });
    }

    return { load, render };
})();
