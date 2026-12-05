/* 수납·미수금 화면 v2 — receivables.js 뒤에 로드된다.
 *
 * 목적: 검색·필터·카테고리 전환을 서버 재호출 없이 즉시 처리한다.
 *  - 최초 1회 /api/receivables/light-list 로 회원 기본정보 + 수납 요약 전체를 받아 메모리에 보관
 *  - 검색/필터는 전체 목록(페이지 아님)에서 클라이언트 처리, 가상 스크롤로 렌더링
 *  - 회원 클릭 시 해당 회원 원장만 조회(동일 회원·연도는 캐시, 쓰기 시 캐시 무효화)
 *  - 다른 직원의 입력은 /light-stamp 폴링으로 감지해 백그라운드 갱신
 *  - 개인정보는 localStorage/sessionStorage 에 저장하지 않는다(메모리 전용)
 * receivables.js 의 상세/수납/연락/문자/일괄수납/폐업처리 함수는 그대로 재사용한다.
 */
const LEGACY_YEAR = 2026;            // 기준원장이 존재하는 연도(업무 용어). 조회 연도 기본값과는 무관.
const ROW_H = 44, OVERSCAN = 10, COLS = 11, POLL_MS = 20000;
const rv = {
  all: [], byId: new Map(), list: [], idx: new Map(), cat: 'all', work: null,
  year: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 4) * 1,
  currentYear: null, stamp: null, asOf: '', monthPaid: 0, todayPaid: 0,
  lightP: null, lightQueued: false, detailSeq: 0, epoch: 0, cache: new Map(), saving: false, raf: 0,
};
window.rvPerf = { light_fetch_ms: null, light_rows: 0, filter_ms: [], detail_ms: [], search_ms: [] };
window.rvPerfReport = () => {
  const avg = a => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length * 10) / 10 : null;
  const p = window.rvPerf;
  const out = { 목록_최초조회_ms: p.light_fetch_ms, 목록_건수: p.light_rows, 검색필터_평균_ms: avg(p.filter_ms), 검색필터_최대_ms: Math.max(0, ...p.filter_ms), 상세조회_평균_ms: avg(p.detail_ms), 상세조회_최대_ms: Math.max(0, ...p.detail_ms), 상세조회_횟수: p.detail_ms.length };
  console.table(out); return out;
};

/* ───────── API: 동일 GET 중복 요청 병합 + 쓰기 시 캐시 무효화 ───────── */
const _inflight = new Map();
async function api(url, opt = {}) {
  const method = (opt.method || 'GET').toUpperCase();
  const run = async () => {
    const headers = { ...(opt.headers || {}) };
    if (token()) headers.Authorization = `Bearer ${token()}`;
    if (opt.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const r = await fetch(url, { cache: 'no-store', ...opt, headers });
    if (r.status === 401) { authExpired(); throw new Error('로그인이 필요합니다.'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.detail || '요청을 처리하지 못했습니다.');
    return data;
  };
  if (method === 'GET' && !opt.signal) {
    if (_inflight.has(url)) return _inflight.get(url);
    const p = run().finally(() => _inflight.delete(url));
    _inflight.set(url, p);
    return p;
  }
  if (method !== 'GET' && /^\/api\/(receivables|members|closures)/.test(url)) {
    rv.epoch++; rv.cache.clear();            // 쓰기 시작 시 이미 받아 둔 원장 무효화
    try { return await run(); } finally { rv.epoch++; rv.cache.clear(); }
  }
  return run();
}

/* ───────── 목록(경량) 로딩 ───────── */
const normText = s => String(s || '').toLowerCase().replace(/[\s\-().·,]/g, '');
const normVeh = s => normText(s).replace(/강원/g, '').replace(/호$/, '');
function buildIndex(m) {
  const phones = String(m.mobile || '') + ' ' + String(m.phone || '');
  const digits = phones.replace(/\D/g, '');
  const name = normText(m.name), veh = normVeh(m.vehicle_number);
  return [name, veh, normText(m.vehicle_number), normText(m.management_number), digits,
    normText(m.closure_management_number), normText(m.transferee), normText(m.transfer_region), normText(m.region),
    name + veh, veh + name].join('\u0001');
}
const _collator = new Intl.Collator('ko');
function sortAll() {
  rv.all.sort((a, b) => (Number(b.balance || 0) - Number(a.balance || 0)) || _collator.compare(a.name || '', b.name || '') || _collator.compare(a.vehicle_number || '', b.vehicle_number || ''));
  rv.dirtySort = false;
}
function setItems(items) {
  rv.all = items; sortAll(); rv.byId = new Map(); rv.idx = new Map();
  for (const m of items) { rv.byId.set(m.member_id, m); rv.idx.set(m.member_id, buildIndex(m)); }
}
async function loadLight(force = false) {
  if (rv.lightP) { if (force) rv.lightQueued = true; return rv.lightP; }
  const t0 = performance.now();
  rv.lightP = (async () => {
    try {
      const d = await api('/api/receivables/light-list');
      window.rvPerf.light_fetch_ms = Math.round(performance.now() - t0);
      window.rvPerf.light_rows = (d.items || []).length;
      setItems(d.items || []);
      rv.stamp = d.stamp; rv.asOf = d.as_of || ''; rv.monthPaid = d.month_paid || 0; rv.todayPaid = d.today_paid || 0;
      rv.currentYear = d.current_year || rv.year;
      if (!rv.yearInit) { rv.year = rv.currentYear; rv.yearInit = true; fillYearSelect(); }   // 최초 1회: 현재 연도를 기본 선택
      fillRegions(d.regions || []);
      renderSummary(); applyFilters();
      refreshOpenDetailIfStale();
    } finally {
      rv.lightP = null;
      if (rv.lightQueued) { rv.lightQueued = false; loadLight(false).catch(() => {}); }
    }
  })();
  return rv.lightP;
}
// receivables.js 의 쓰기 함수들이 호출하는 이름 — 전체 재조회를 기다리지 않고 백그라운드로 갱신한다.
async function loadMembers() { loadLight(true).catch(() => {}); }
async function loadSummary() { renderSummary(); }
function fillRegions(regions) {
  const sel = $('#regionFilter'), cur = sel.value;
  sel.innerHTML = '<option value="">전체 지역</option>' + regions.map(r => `<option>${esc(r)}</option>`).join('');
  sel.value = regions.includes(cur) ? cur : '';
}

/* ───────── 요약 / 업무관리 카드 ───────── */
function renderSummary() {
  let arrears = 0, arrearsN = 0, prepaid = 0, prepaidN = 0, pending = 0, closed = 0, info = 0;
  for (const m of rv.all) {
    if (!m.active) { closed++; continue; }
    const b = Number(m.balance || 0);
    if (b > 0) { arrears += b; arrearsN++; } else if (b < 0) { prepaid += -b; prepaidN++; }
    if (m.billing_state === '부과대기') pending++;
    if ((m.info_reasons || []).length) info++;
  }
  const set = (id, v) => { const el = $('#' + id); if (el) el.textContent = v; };
  set('sumArrears', fmt(arrears)); set('sumArrearsCnt', `${arrearsN.toLocaleString()}명`);
  set('sumPrepaid', fmt(prepaid)); set('sumPrepaidCnt', `${prepaidN.toLocaleString()}명`);
  set('sumMonth', fmt(rv.monthPaid)); set('sumToday', `오늘 ${fmt(rv.todayPaid)}`);
  set('sumAsOf', rv.asOf ? `(${rv.asOf.slice(5).replace('-', '.')}. 기준)` : '');
  set('workPending', `${pending.toLocaleString()}명`); set('workClosed', `${closed.toLocaleString()}명`); set('workInfo', `${info.toLocaleString()}명`);
  const g = rv.all.filter(m => m.active && isGiroPreferred(m)).length;
  set('giroCount', g ? ` (${g.toLocaleString()})` : '');
}

/* ───────── 필터(전체 목록 기준, 클라이언트) ───────── */
function matchCat(m) {
  if (rv.cat === 'all') return true;
  // 70세 이상 감면 계정은 협회 회원 계정이므로 '협회비' 구분에 포함한다(부과액 계산은 그대로).
  if (rv.cat === 'assoc') return m.account_type === '협회비' || m.account_type === '70세';
  return m.account_type === '관리비';
}
function applyFilters() {
  if (rv.dirtySort) sortAll();
  const t0 = performance.now();
  const q = $('#searchInput').value.trim();
  const tokens = q ? q.split(/\s+/).map(normText).filter(Boolean) : [];
  const region = $('#regionFilter').value, bill = $('#billingFilter').value, contact = $('#contactFilter').value;
  const giro = $('#giroFilter').checked;
  const out = [];
  for (const m of rv.all) {
    if (rv.work === 'closed') { if (m.active) continue; }
    else if (!m.active) continue;
    if (rv.work === 'pending' && m.billing_state !== '부과대기') continue;
    if (rv.work === 'info' && !(m.info_reasons || []).length) continue;
    if (!matchCat(m)) continue;
    if (region && m.region !== region) continue;
    const b = Number(m.balance || 0);
    if (bill === 'arrears' && !(b > 0)) continue;
    if (bill === 'settled' && b !== 0) continue;
    if (bill === 'prepaid' && !(b < 0)) continue;
    if (contact) { const cs = m.contact_status || '미연락'; if (cs !== contact) continue; }
    if (giro && !isGiroPreferred(m)) continue;
    if (tokens.length) { const ix = rv.idx.get(m.member_id); if (!tokens.every(t => ix.includes(t))) continue; }
    out.push(m);
  }
  rv.list = out;
  const dt = performance.now() - t0;
  (q ? window.rvPerf.search_ms : window.rvPerf.filter_ms).push(Math.round(dt * 10) / 10);
  window.rvPerf.filter_ms.length > 200 && window.rvPerf.filter_ms.shift();
  const titles = { pending: '신규부과대기', closed: '폐업미수금관리', info: '정보확인' };
  $('#listTitle').textContent = titles[rv.work] || '수납 대상 회원';
  $('#memberCount').textContent = `${out.length.toLocaleString()}명`;
  $('#workClear').classList.toggle('hidden', !rv.work);
  $$('.rv-work-card').forEach(c => c.classList.toggle('active', c.dataset.work === rv.work));
  $('#listMeta').textContent = rv.all.length ? `전체 ${rv.all.length.toLocaleString()}명 중 ${out.length.toLocaleString()}명 표시` : '';
  const sc = $('#memberScroll'); if (sc) sc.scrollTop = 0;
  renderMembers();
}
function scheduleFilter() { if (rv.raf) return; rv.raf = requestAnimationFrame(() => { rv.raf = 0; applyFilters(); }); }

/* ───────── 목록 렌더링(가상 스크롤) ───────── */
function renderMemberHeader() {
  $('#memberHead').innerHTML = '<tr><th class="col-member">회원</th><th>차량번호</th><th>구분</th><th>지역</th><th>핸드폰</th>' +
    '<th class="num" title="전년도 말 미수금 이월액(2026년은 기준원장의 2025년 이월금)">이월미수금</th><th class="num">현재 미수금</th><th class="num">선납금</th><th>최근 입금일</th><th>상태</th><th>관리</th></tr>';
}
const numCell = n => n ? Number(n).toLocaleString('ko-KR') : '<span class="dim">-</span>';
function rowHtml(m) {
  const b = Number(m.balance || 0);
  const phoneRaw = m.mobile || m.phone || '';
  const sms = primaryPhone(phoneRaw) ? `<button type="button" class="row-sms-btn" data-sms-id="${m.member_id}">문자</button>` : '';
  const sub = rv.work === 'info' ? (m.info_reasons || []).join(' · ') : (rv.work === 'closed' ? [m.closure_management_number, m.closure_type].filter(Boolean).join(' · ') : (m.management_number || ''));
  const manage = m.active ? `<button type="button" class="row-action-btn" data-act="close" data-id="${m.member_id}">폐업·양도</button>` : '<span class="closed-mini">처리완료</span>';
  const carry = m.carryover == null ? '<span class="dim">-</span>' : (Number(m.carryover) === 0 ? '<span class="dim">0</span>' : Number(m.carryover).toLocaleString('ko-KR'));
  return `<tr data-id="${m.member_id}" class="${m.member_id === state.selected ? 'selected' : ''}" style="height:${ROW_H}px">` +
    `<td class="col-member"><div class="member-main">${esc(m.name)}${isGiroPreferred(m) ? '<span class="giro-badge">지로</span>' : ''}</div><div class="member-sub">${esc(sub)}</div></td>` +
    `<td><span class="vehicle-text">${esc(m.vehicle_number || '-')}</span></td>` +
    `<td><span class="${acctClass(m.account_type)}">${esc(m.account_type)}</span></td>` +
    `<td>${esc(m.region || '-')}</td><td class="col-phone">${phoneLineHtml(phoneRaw, sms)}</td>` +
    `<td class="num">${carry}</td><td class="num ${b > 0 ? 'arrears-money' : ''}">${b > 0 ? b.toLocaleString('ko-KR') : '<span class="dim">-</span>'}</td>` +
    `<td class="num ${b < 0 ? 'prepaid-money' : ''}">${b < 0 ? (-b).toLocaleString('ko-KR') : '<span class="dim">-</span>'}</td>` +
    `<td>${esc(m.last_payment_date ? m.last_payment_date.slice(2) : '') || '<span class="dim">-</span>'}</td>` +
    `<td><span class="${billClass(m.billing_state || '')}">${esc(m.billing_state || '')}</span></td><td class="manage-cell">${manage}</td></tr>`;
}
function renderMembers() {
  const wrap = $('#memberScroll'), tb = $('#memberRows');
  if (!wrap || !tb) return;
  renderMemberHeader();
  const total = rv.list.length;
  if (!total) { tb.innerHTML = `<tr><td colspan="${COLS}" class="empty-row">${rv.all.length ? '조건에 맞는 회원이 없습니다.' : '불러오는 중…'}</td></tr>`; return; }
  const headH = (wrap.querySelector('thead')?.offsetHeight) || 0;
  const st = Math.max(0, wrap.scrollTop - headH), h = wrap.clientHeight || 640;
  const start = Math.max(0, Math.floor(st / ROW_H) - OVERSCAN), end = Math.min(total, Math.ceil((st + h) / ROW_H) + OVERSCAN);
  let html = start ? `<tr class="rv-spacer" style="height:${start * ROW_H}px"><td colspan="${COLS}"></td></tr>` : '';
  for (let i = start; i < end; i++) html += rowHtml(rv.list[i]);
  if (end < total) html += `<tr class="rv-spacer" style="height:${(total - end) * ROW_H}px"><td colspan="${COLS}"></td></tr>`;
  tb.innerHTML = html;
}

/* ───────── 상세(원장) — 캐시 + 순서 보장 ───────── */
function yearOptions() { const cy = Math.max(rv.currentYear || rv.year, LEGACY_YEAR); const ys = []; for (let y = cy; y >= LEGACY_YEAR; y--) ys.push(y); return ys; }
function fillYearSelect() {
  const ys = yearOptions(), sel = $('#ledgerYear'); if (!sel) return;
  sel.innerHTML = ys.map(y => `<option value="${y}">${y}년${y === ys[0] ? ' (현재)' : ''}</option>`).join('');
  if (!ys.includes(rv.year)) rv.year = ys[0];
  sel.value = String(rv.year);
}
async function fetchDetail(id, closureId, year) {
  const t0 = performance.now();
  const extra = closureId ? `&closure_id=${encodeURIComponent(closureId)}` : '';
  const jobs = [api(`/api/receivables/members/${id}?year=${year}${extra}`)];
  if (year === LEGACY_YEAR) jobs.push(api(`/api/receivables/reconcile-20261008/ledger/${id}`).catch(() => null));
  const [d, o] = await Promise.all(jobs);
  const row = rv.byId.get(id);
  if (o && Array.isArray(o.monthly)) {
    d.monthly = o.monthly.slice().sort((a, b) => Number(a.month) - Number(b.month));
  }
  if (o && o.current_balance != null && d.member) d.member.balance = Number(o.current_balance);
  else if (row && d.member) d.member.balance = Number(row.balance || 0);   // 기준원장 외 연도: 목록의 현재 잔액 사용
  window.rvPerf.detail_ms.push(Math.round(performance.now() - t0));
  return d;
}
function patchRowFromDetail(d) {
  const row = rv.byId.get(d.member.member_id);
  if (!row || d.member.balance == null) return;
  const b = Number(d.member.balance);
  if (row.balance !== b) {
    row.balance = b; rv.dirtySort = true;
    if (row.active) row.billing_state = row.billing_state === '부과대기' ? '부과대기' : (b > 0 ? '미수' : b < 0 ? '선납' : '완납');
    renderSummary(); scheduleFilter();
  }
}
function showDetail(d) {
  const keep = ['paymentDate', 'paymentAmount', 'paymentMemo', 'contactDate', 'contactMemo'].map(id => [id, $('#' + id)?.value]);
  const same = state.detail?.member?.member_id === d.member.member_id;
  state.detail = d; syncWorkspaceDetailState(); renderDetail(d);
  if (same) keep.forEach(([id, v]) => { const el = $('#' + id); if (el && v !== undefined) el.value = v; });   // 백그라운드 갱신 시 입력 중인 값 보존
}
async function selectMember(id, closureId = null) {
  const seq = ++rv.detailSeq;
  state.selected = id; state.selectedClosure = closureId;
  renderMembers();
  const key = `${id}|${closureId || ''}|${rv.year}`;
  const hit = rv.cache.get(key);
  if (hit) {
    showDetail(hit.d);
    if (hit.stamp === rv.stamp) return;       // 최신 → 네트워크 없이 즉시 표시
  }
  const ep = rv.epoch, year = rv.year;
  try {
    const d = await fetchDetail(id, closureId, year);
    if (seq !== rv.detailSeq || year !== rv.year) return;    // 더 최근 선택/연도에 덮어쓰이지 않게 폐기
    if (ep === rv.epoch) { rv.cache.set(key, { d, stamp: rv.stamp }); if (rv.cache.size > 80) rv.cache.delete(rv.cache.keys().next().value); }
    patchRowFromDetail(d);
    showDetail(d);
    if (!hit) { const dc = $('#detailContent'); if (dc) dc.scrollTop = 0; }
  } catch (e) { if (!hit) toast(e.message || '회원 상세정보를 불러오지 못했습니다.'); }
}
function refreshOpenDetailIfStale() {
  if (!state.selected) return;
  const key = `${state.selected}|${state.selectedClosure || ''}|${rv.year}`;
  const hit = rv.cache.get(key);
  if (!hit || hit.stamp !== rv.stamp) selectMember(state.selected, state.selectedClosure);
}
function clearDetail(resetSelection = true) {
  if (resetSelection) { state.selected = null; state.selectedClosure = null; }
  rv.detailSeq++; state.detail = null; syncWorkspaceDetailState();
  $('#emptyState').classList.remove('hidden'); $('#detailContent').classList.add('hidden');
  renderMembers();
}
// 상세 머리말(연도별 제목/설명) — 기존 renderDetail 뒤에 덧붙인다.
const _renderDetailV1 = renderDetail;
renderDetail = function (d) {
  _renderDetailV1(d);
  const y = rv.year;
  $('#ledgerTitle').textContent = `${y}년 월별 장부`;
  $('#ledgerNote').textContent = y === LEGACY_YEAR ? '8월까지 기준원장 + 이후 프로그램 수납·부과' : '전년도 말 잔액 이월 + 프로그램 부과·수납(미래 월 미부과분은 합산하지 않음)';
  const co = $('#ledgerCarryover');
  if (co && y !== LEGACY_YEAR) co.textContent = '';
};

/* ───────── 입금 저장(중복 실행 방지) ───────── */
async function savePayment() {
  if (rv.saving) return;
  if (!state.selected) return toast('회원을 먼저 선택해주세요.');
  const amount = Number($('#paymentAmount').value || 0);
  if (amount <= 0) return toast('입금액을 입력해주세요.');
  const btn = $('#savePaymentBtn'); rv.saving = true; btn.disabled = true;
  const t0 = performance.now(), id = state.selected, date = $('#paymentDate').value;
  try {
    await api(`/api/receivables/members/${id}/payments`, { method: 'POST', body: JSON.stringify({ payment_date: date, amount, method: $('#paymentMethod').value, memo: $('#paymentMemo').value }) });
    if (date.slice(0, 7) === (rv.asOf || '').slice(0, 7)) rv.monthPaid += amount;
    if (date === rv.asOf) rv.todayPaid += amount;
    toast('입금이 저장되었습니다.');
    $('#paymentAmount').value = ''; $('#paymentMemo').value = '';
    await selectMember(id, state.selectedClosure);         // 해당 회원 원장만 즉시 갱신 + 목록 행/요약 부분 갱신
    loadLight(true).catch(() => {});                       // 다른 직원 변경 반영은 백그라운드
    window.rvPerf.last_payment_roundtrip_ms = Math.round(performance.now() - t0);
  } finally { rv.saving = false; btn.disabled = false; }
}

/* ───────── 엑셀 다운로드 파라미터(현재 필터 반영) ───────── */
function currentExportParams() {
  const bill = rv.work === 'pending' ? 'pending' : $('#billingFilter').value;
  return new URLSearchParams({
    view: 'payment', scope: rv.work === 'closed' ? 'closed' : 'active', closure_mode: 'current', arrears_only: 'false',
    q: $('#searchInput').value.trim(), region: $('#regionFilter').value,
    account_type: rv.cat === 'assoc' ? '협회비' : rv.cat === 'mgmt' ? '관리비' : '',
    contact_status: $('#contactFilter').value, contacted_only: 'false', billing_status: bill,
  });
}

/* ───────── 이벤트 / 초기화 ───────── */
let perfLoaded = false;
function bindV2() {
  $('#searchInput').oninput = scheduleFilter;
  ['regionFilter', 'billingFilter', 'contactFilter', 'giroFilter'].forEach(id => { $('#' + id).onchange = scheduleFilter; });
  $$('.rv-cat').forEach(b => b.onclick = () => { $$('.rv-cat').forEach(x => x.classList.toggle('active', x === b)); rv.cat = b.dataset.cat; scheduleFilter(); });
  $$('.rv-work-card').forEach(c => c.onclick = () => { rv.work = rv.work === c.dataset.work ? null : c.dataset.work; clearDetail(); applyFilters(); });
  $('#workClear').onclick = () => { rv.work = null; applyFilters(); };
  const wrap = $('#memberScroll');
  wrap.addEventListener('scroll', () => { if (rv.raf) return; rv.raf = requestAnimationFrame(() => { rv.raf = 0; renderMembers(); }); }, { passive: true });
  $('#memberRows').addEventListener('click', e => {
    const sms = e.target.closest('[data-sms-id]'), act = e.target.closest('[data-act="close"]'), tr = e.target.closest('tr[data-id]');
    if (sms) { e.stopPropagation(); const m = rv.byId.get(Number(sms.dataset.smsId)); if (m) openSmsComposer(m); return; }
    if (act) { e.stopPropagation(); const m = rv.byId.get(Number(act.dataset.id)); if (m) openMemberAction(m).catch(err => toast(err.message)); return; }
    if (tr) selectMember(Number(tr.dataset.id));
  });
  $('#ledgerYear').onchange = ev => { rv.year = Number(ev.target.value); if (state.selected) selectMember(state.selected, state.selectedClosure); };
  $$('#subBar [data-menu]').forEach(b => b.onclick = () => {
    $$('#subBar [data-menu]').forEach(x => x.classList.toggle('active', x === b));
    $('#menuPayment').classList.toggle('hidden', b.dataset.menu !== 'payment');
    $('#menuOther').classList.toggle('hidden', b.dataset.menu !== 'other');
    $('#menuIncome').classList.toggle('hidden', b.dataset.menu !== 'income');
  });
  $('#rvPerf').addEventListener('toggle', async e => {           // 월별 성과는 처음 열 때만 조회(최초 로딩에서 제외)
    if (!e.target.open || perfLoaded) return; perfLoaded = true;
    try { renderMonthlyAnalysis(await api('/api/receivables/monthly-analysis')); } catch (err) { perfLoaded = false; toast(err.message); }
  });
  const sb = $('#syncBtn'); if (sb && (localStorage.getItem('userRole') || '') !== 'admin') sb.style.display = 'none';
}

let pollTimer = null, polling = false;
async function pollStamp() {
  if (document.hidden || polling || rv.lightP) return;
  polling = true;
  try { const s = await api('/api/receivables/light-stamp'); if (rv.stamp && s.stamp !== rv.stamp) loadLight(false).catch(() => {}); } catch (e) { /* 일시 오류는 무시 */ }
  finally { polling = false; }
}
function startPolling() {
  clearInterval(pollTimer); pollTimer = setInterval(pollStamp, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollStamp(); });
}

async function init() {
  if (!token()) { authExpired(); return; }
  const who = localStorage.getItem('userFullName') || localStorage.getItem('userName') || '';
  const hu = $('#hUser'); if (hu) hu.textContent = who;
  renderMemberHeader(); fillYearSelect();
  try {
    await Promise.all([loadGiroFlags(), loadLight(false)]);
    fillYearSelect(); renderSummary(); applyFilters();
    $('#paymentDate').value = today(); $('#contactDate').value = today();
    startPolling();
  } catch (e) { if (!/로그인/.test(e.message)) toast(e.message); }
}
bind(); bindV2(); init();
