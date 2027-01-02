/* ============================================================
   LGSE shared sheet logic (used by both member and admin portals)
   Mirrors the Godot ContributionSheet._expand_marks so the 51-box
   table shown on the web matches the collector's app exactly.
   ============================================================ */

/* constants (mirror the Godot app) */
const LGSE_BOX_COUNT = 51;
const LGSE_WEEK_SECONDS = 604800;

/* helpers */
const lgse$ = (id) => document.getElementById(id);
const lgseEsc = (s) => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const lgseGH = (n) => 'GH\u20B5 ' + (Number(n) || 0).toLocaleString();
const lgseFmtDate = (ts) => { const d = new Date(ts * 1000); return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear(); };
const lgseFmtDM = (ts) => { const d = new Date(ts * 1000); return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0'); };
const lgseAltSymbol = (i) => (i % 2 === 0) ? '#' : '\u2713';

/* ---- cycle math, mirroring SusuCycleManager.gd ----
   Each of the twelve month names is a built-in cycle. A saved start-date
   override from Firebase is used when present; otherwise the cycle begins
   on the first Saturday of that month. */
function lgseFirstSaturdayUTC(year, month) {
  for (let day = 1; day <= 8; day++) {
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCDay() === 6) return Math.floor(d.getTime() / 1000);
  }
  return 0;
}
function lgseCycleStart(cycleName, nowSec) {
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const key = String(cycleName || 'january').toLowerCase();
  const month = months.indexOf(key) + 1;
  if (month < 1) return 0;
  const settings = window.LGSE_CYCLE_SETTINGS || {};
  const saved = settings[key];
  if (saved && typeof saved === 'object' && String(saved.status || 'active') !== 'archived' && (saved.builtin_override === true || String(saved.status || 'active') === 'active')) {
    let timestamp = Number(saved.start_timestamp) || 0;
    if (!timestamp && /^\d{4}-\d{2}-\d{2}$/.test(String(saved.start_date || ''))) {
      const p = saved.start_date.split('-').map(Number);
      timestamp = Math.floor(Date.UTC(p[0], p[1] - 1, p[2]) / 1000);
    }
    if (timestamp > 0) return timestamp;
  }
  const year = new Date(nowSec * 1000).getUTCFullYear();
  let start = lgseFirstSaturdayUTC(year, month);
  if (nowSec < start) start = lgseFirstSaturdayUTC(year - 1, month);
  return start;
}
function lgseCycleYear(nowSec) { return new Date(nowSec * 1000).getUTCFullYear(); }
function lgseCurrentWeekFor(m) {
  const now = Math.floor(Date.now() / 1000);
  const start = lgseCycleStart(m.cycle || 'january', now);
  if (!start || now < start) return 0;
  return Math.max(1, Math.min(LGSE_BOX_COUNT, Math.floor((now - start) / LGSE_WEEK_SECONDS) + 1));
}
const lgseWeeksBehind = (m) => Math.max(0, lgseCurrentWeekFor(m) - lgseBoxesMarked(m));

function lgseBoxesFor(m) {
  /* Mirrors ContributionSheet._expand_marks: expand each mark
     (count weeks) into the 51-box table; first empty box from the
     last fill. */
  const boxes = Array.from({length: LGSE_BOX_COUNT}, () => null);
  let cursor = 0;
  for (const mark of (m.marks || [])) {
    const count = Math.max(1, parseInt(mark.count, 10) || 1);
    const hasSymbol = typeof mark.symbol === 'string' && mark.symbol.trim() !== '';
    const fixedSymbol = hasSymbol ? mark.symbol.trim() : null;
    for (let placed = 0; placed < count; placed++) {
      let idx = cursor;
      while (idx < LGSE_BOX_COUNT && boxes[idx]) idx++;
      if (idx >= LGSE_BOX_COUNT) break;
      boxes[idx] = {symbol: fixedSymbol || lgseAltSymbol(idx), mark};
      cursor = idx + 1;
    }
  }
  return boxes;
}
const lgseIsToday = (ts) => { const d = new Date(ts * 1000), n = new Date();
  return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate(); };
const lgseBoxesMarked = (m) => (m.marks || []).reduce((t, mk) => t + Math.max(1, parseInt(mk.count, 10) || 1), 0);
const lgseGrossSaved = (m) => (m.marks || []).reduce((t, mk) => t + (parseInt(mk.paid, 10) || 0), 0);
const lgseFirstBoxAllocation = (m) => {
  const marks = m.marks || [];
  if (!marks.length) return 0;
  const firstWeekly = Math.max(0, parseInt(marks[0].weekly_amount, 10) || parseInt(m.weekly_amount, 10) || 5);
  return Math.min(lgseGrossSaved(m), firstWeekly);
};
const lgseTotalSaved = (m) => Math.max(0, lgseGrossSaved(m) - lgseFirstBoxAllocation(m));
const lgseLastMark = (m) => (m.marks && m.marks.length) ? m.marks[m.marks.length - 1] : null;

/* Render a member's read-only contribution sheet into the DOM.
   Both portals share the same element IDs (#m-name, #s-total, #boxes,
   #histbody, ...) so this one function populates either page.
   The caller is responsible for showing/hiding the #sheet section. */
function lgseRenderSheet(m) {
  const boxes = lgseBoxesFor(m);
  const marked = lgseBoxesMarked(m);
  const saved = lgseTotalSaved(m);
  const target = (parseInt(m.weekly_amount, 10) || 5) * 50;
  const lm = lgseLastMark(m);
  const currentWeek = lgseCurrentWeekFor(m);
  const weekDifference = marked - currentWeek;

  lgse$('m-name').textContent = m.name;
  lgse$('m-cycle').textContent = (m.cycle || 'december').toUpperCase() + ' CYCLE';
  const groupMemberIds = Array.isArray(m.group_member_ids) ? m.group_member_ids : [];
  const allGroupIds = [m.id, ...groupMemberIds].filter(Boolean).join(', ');
  lgse$('m-id').textContent = m.group_id
    ? 'Group ' + m.group_id + ' · Member IDs ' + allGroupIds
    : 'ID ' + m.id;
  lgse$('m-phone').textContent = '\u00B7 ' + (m.phone || '');
  lgse$('wamt').textContent = String(m.weekly_amount);

  lgse$('s-total').textContent = lgseGH(saved);
  lgse$('s-total-sub').textContent = 'After LGSE Box 1 · ' + lgseGH(lgseGrossSaved(m)) + ' gross received';
  lgse$('s-boxes').textContent = marked + ' / ' + LGSE_BOX_COUNT;
  lgse$('s-boxes-sub').textContent = (LGSE_BOX_COUNT - marked) + ' boxes remaining in cycle';
  lgse$('s-target').textContent = lgseGH(target);
  lgse$('s-target-sub').textContent = Math.round((saved / target) * 100) + '% of cycle target reached';
  lgse$('s-last').textContent = lm ? lgseFmtDate(lm.timestamp) : '\u2014';
  lgse$('s-last-sub').textContent = lm ? lgseGH(lm.paid) + (lm.late ? ' \u00B7 paid late' : '') : 'no payments yet';
  const bEl = lgse$('s-behind');
  let positionText = 'Cycle not started';
  let positionClass = 'gold';
  let positionSub = 'Waiting for the first cycle week';
  if (currentWeek > 0) {
    if (weekDifference > 0) {
      positionText = weekDifference + ' week' + (weekDifference === 1 ? '' : 's') + ' ahead';
      positionClass = 'green';
      positionSub = 'Current cycle week ' + currentWeek + ' · ' + marked + ' contribution boxes marked';
    } else if (weekDifference < 0) {
      positionText = Math.abs(weekDifference) + ' week' + (Math.abs(weekDifference) === 1 ? '' : 's') + ' behind';
      positionClass = Math.abs(weekDifference) >= 6 ? 'red' : 'gold';
      positionSub = 'Current cycle week ' + currentWeek + ' · ' + marked + ' contribution boxes marked';
    } else {
      positionText = 'On track';
      positionClass = 'green';
      positionSub = 'Current cycle week ' + currentWeek + ' · contributions match the current week';
    }
  }
  bEl.textContent = positionText;
  bEl.className = 'v ' + positionClass;
  lgse$('s-behind-sub').textContent = positionSub;

  const wrap = lgse$('boxes');
  wrap.innerHTML = '';
  let nextSet = false;
  for (let i = 0; i < LGSE_BOX_COUNT; i++) {
    const info = boxes[i];
    const div = document.createElement('div');
    div.className = 'box';
    if (i === 0) div.classList.add('lgse-share');
    if (info) {
      const late = !!info.mark.late;
      const today = lgseIsToday(info.mark.timestamp);
      div.classList.add(today ? 'today' : late ? 'late' : 'paid');
      div.innerHTML = '<span class="sym">' + lgseEsc(info.symbol) + '</span><span class="d">' + lgseFmtDM(info.mark.timestamp) + '</span>';
      div.title = 'Week ' + (i + 1) + ' \u00B7 ' + lgseFmtDate(info.mark.timestamp) + ' \u00B7 ' + lgseGH(info.mark.paid) + (late ? ' \u00B7 paid late' : '');
    } else {
      div.innerHTML = '<span class="sym">' + (i + 1) + '</span><span class="d">&nbsp;</span>';
      div.title = 'Week ' + (i + 1) + ' \u00B7 not yet marked';
      if (!nextSet) { div.classList.add('next'); nextSet = true; }
    }
    wrap.appendChild(div);
  }

  const tb = lgse$('histbody');
  tb.innerHTML = '';
  let historyMomo = 0, historyCash = 0;
  const marks = (m.marks || []).slice().reverse();
  for (const mk of marks) {
    const fullAmount = Number(mk.paid) || 0;
    const momoAmount = Math.max(0, Number(mk.momo_amount) || 0);
    const cashAmount = mk.cash_amount == null ? Math.max(0, fullAmount - momoAmount) : Math.max(0, Number(mk.cash_amount) || 0);
    historyMomo += momoAmount;
    historyCash += cashAmount;
    const tr = document.createElement('tr');
    const status = lgseIsToday(mk.timestamp) ? '<span class="c-green">Today</span>' :
      mk.late ? '<span class="c-red">Paid late</span>' : '<span style="color:var(--gold2)">Paid</span>';
    tr.innerHTML =
      '<td class="mono">' + lgseFmtDate(mk.timestamp) + '</td>' +
      '<td>' + Math.max(1, mk.count || 1) + '</td>' +
      '<td>' + lgseEsc(mk.symbol || '\u2014') + '</td>' +
      '<td class="c-gold">' + lgseGH(fullAmount) + '</td>' +
      '<td>' + lgseGH(momoAmount) + '</td>' +
      '<td>' + lgseGH(cashAmount) + '</td>' +
      '<td>' + status + '</td>' +
      '<td>' + lgseEsc(mk.actor_name || '\u2014') + '</td>';
    tb.appendChild(tr);
  }
  lgse$('h-total').textContent = lgseGH(saved);
  if (lgse$('h-momo')) lgse$('h-momo').textContent = lgseGH(historyMomo);
  if (lgse$('h-cash')) lgse$('h-cash').textContent = lgseGH(historyCash);
  lgse$('h-count').textContent = marked + ' box' + (marked === 1 ? '' : 'es') + ' marked';
}

/* Build a result-card <li> for the admin search list.
   Returns the element; caller attaches it and wires the click. */
function lgseBuildHit(m, onClick) {
  const li = document.createElement('li');
  li.className = 'hit'; li.tabIndex = 0;
  li.setAttribute('role', 'button');
  li.innerHTML =
    '<span class="avatar">' + lgseEsc(String(m.name || '').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('')) + '</span>' +
    '<span class="who"><span class="n">' + lgseEsc(m.name) + '</span>' +
    '<span class="m">' + lgseEsc(m.cycle) + ' cycle <span class="idhide">\u00B7 ' + lgseEsc(m.id) + ' \u00B7 ' + lgseEsc(m.phone) + '</span></span></span>' +
    '<span class="go" aria-hidden="true">\u203A</span>';
  li.addEventListener('click', onClick);
  li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); } });
  return li;
}

/* Normalize a name for matching: trim, collapse spaces, lowercase,
   strip diacritics. Used by the member login to compare what the
   member types against the recorded name. */
function lgseNormName(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')   /* strip accents */
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}
