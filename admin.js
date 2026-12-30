/* LGSE secure admin workspace — Firebase Auth + Realtime Database + server-side SMS */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const config = window.LGSE_FIREBASE_CONFIG;
  const statusBox = $('globalStatus');
  let app, auth, db, currentAdmin = null, currentMember = null;
  let members = [], memberByKey = new Map(), admins = [];
  let nextMemberSequence = 0;
  let secondaryApp = null;
  let smsPreviewResolver = null;
  const BOX_COUNT = 51;
  const WEEK_SECONDS = 604800;
  const REGISTRATION_FEE = 10;
  const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const monthLabel = (value) => value.charAt(0).toUpperCase() + value.slice(1);
  const SMS_FUNCTION_URL = window.LGSE_SMS_FUNCTION_URL || '';

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const int = (value, fallback = 0) => { const n = Number.parseInt(value, 10); return Number.isFinite(n) ? n : fallback; };
  const money = (value) => 'GH₵ ' + (Number(value) || 0).toLocaleString('en-GH');
  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0,2).map(part => part[0] || '').join('').toUpperCase();
  const marksArray = (value) => Array.isArray(value) ? value.filter(Boolean) : (value && typeof value === 'object' ? Object.keys(value).sort((a,b) => Number(a)-Number(b)).map(key => value[key]).filter(Boolean) : []);
  const totalBoxes = (m) => (m.marks || []).reduce((sum, mark) => sum + Math.max(1, int(mark.count, 1)), 0);
  const totalSaved = (m) => (m.marks || []).reduce((sum, mark) => sum + (Number(mark.paid) || 0), 0);
  const normalizePhone = (raw) => {
    let phone = String(raw || '').replace(/[\s().-]/g, '');
    if (/^0\d{9}$/.test(phone)) phone = '+233' + phone.slice(1);
    else if (/^233\d{9}$/.test(phone)) phone = '+' + phone;
    else if (/^\+233\d{9}$/.test(phone)) return phone;
    return /^\+233\d{9}$/.test(phone) ? phone : '';
  };

  function setFeedback(id, message, kind = 'ok') {
    const node = $(id); if (!node) return;
    node.textContent = message; node.classList.remove('hidden','error','warn');
    if (kind === 'error') node.classList.add('error');
    if (kind === 'warn') node.classList.add('warn');
  }
  function clearFeedback(id) { const node = $(id); if (node) node.classList.add('hidden'); }
  function globalMessage(message, kind = 'info') {
    statusBox.textContent = message; statusBox.classList.remove('hidden');
    statusBox.style.borderColor = kind === 'error' ? 'rgba(214,87,87,.35)' : '';
    statusBox.style.color = kind === 'error' ? '#ffc1bd' : '';
    window.scrollTo({top:0, behavior:'smooth'});
  }
  function hideGlobalMessage() { statusBox.classList.add('hidden'); }
  function showPage(name) {
    document.querySelectorAll('.admin-page').forEach(page => page.classList.toggle('hidden', page.id !== 'page-' + name));
    document.querySelectorAll('.admin-nav button').forEach(button => button.classList.toggle('active', button.dataset.page === name));
    hideGlobalMessage();
    window.scrollTo({top:0, behavior:'smooth'});
    if (name === 'sms') { updateSmsRecipientCount(); loadSmsHistory(); }
    if (name === 'admins') loadAdmins();
    if (name === 'collectors') renderCollectorsReport();
  }
  function mapMember(key, raw) {
    const record = raw && typeof raw === 'object' ? raw : {};
    return { ...record, firebaseKey: String(key), id: String(record.id || key), name: String(record.name || ''), phone: String(record.phone || ''), cycle: String(record.cycle || 'january').toLowerCase(), weekly_amount: Math.max(1, int(record.weekly_amount, 5)), marks: marksArray(record.marks) };
  }

  async function ensureFirebase() {
    if (!config || !config.apiKey || config.apiKey === 'YOUR_API_KEY') throw new Error('Firebase web configuration is missing. Check firebase-config.js.');
    app = firebase.apps.length ? firebase.app() : firebase.initializeApp(config);
    auth = firebase.auth(); db = firebase.database();
  }
  async function fetchMemberRecords() {
    const snapshot = await db.ref('members').once('value');
    const raw = snapshot.val();
    const entries = Array.isArray(raw) ? raw.map((value,index) => [String(index),value]) : Object.entries(raw || {});
    members = entries.filter(([,value]) => value && typeof value === 'object').map(([key,value]) => mapMember(key,value));
    members.sort((a,b) => (Number(a.id)-Number(b.id)) || a.name.localeCompare(b.name));
    memberByKey = new Map(members.map(member => [member.firebaseKey, member]));
    const sequenceSnapshot = await db.ref('settings/next_member_id').once('value');
    nextMemberSequence = Math.max(0, int(sequenceSnapshot.val(), 0));
    populateCycleOptions();
    renderOverview(); renderDirectory(); renderRecentMembers(); fillMemberSelects(); updateMemberIdPreview();
    if ($('page-collectors') && !$('collectorFromDate').value && !$('collectorToDate').value) { const today = todayLocalDate(); $('collectorFromDate').value = today; $('collectorToDate').value = today; }
  }
  async function fetchAdminProfile(user) {
    const snapshot = await db.ref('users/' + user.uid).once('value');
    const profile = snapshot.val() || {};
    if (String(profile.role || '').toLowerCase() !== 'admin') {
      await auth.signOut();
      throw new Error('This account is not registered as an LGSE administrator. Ask an existing admin to create your access.');
    }
    return { uid:user.uid, email:user.email || profile.email || '', name:profile.name || user.displayName || user.email || 'Admin', profile };
  }
  async function startWorkspace(user) {
    try {
      currentAdmin = await fetchAdminProfile(user);
      $('authview').classList.add('hidden'); $('adminApp').classList.remove('hidden'); $('sessionPill').classList.remove('hidden');
      $('sessionWho').textContent = currentAdmin.name; $('welcomeName').textContent = currentAdmin.name.split(/\s+/)[0];
      await fetchMemberRecords();
      await loadAdmins();
      showPage('overview');
    } catch (error) {
      $('adminApp').classList.add('hidden'); $('authview').classList.remove('hidden'); $('sessionPill').classList.add('hidden'); $('loginBtn').disabled = false;
      if (auth && auth.currentUser) { try { await auth.signOut(); } catch (_) {} }
      setFeedback('loginMsg', error.message || 'Admin access could not be verified.', 'error');
    }
  }
  async function restoreAuth() {
    try { await ensureFirebase(); }
    catch (error) { setFeedback('loginMsg', error.message, 'error'); $('loginBtn').disabled = true; return; }
    auth.onAuthStateChanged(async user => {
      if (!user) return;
      await startWorkspace(user);
    });
  }

  $('loginForm').addEventListener('submit', async event => {
    event.preventDefault(); clearFeedback('loginMsg'); $('loginBtn').disabled = true;
    try {
      await ensureFirebase();
      await auth.signInWithEmailAndPassword($('loginEmail').value.trim(), $('loginPassword').value);
      // onAuthStateChanged performs the authoritative database role check.
    } catch (error) {
      setFeedback('loginMsg', friendlyAuthError(error), 'error'); $('loginBtn').disabled = false;
    }
  });
  function friendlyAuthError(error) {
    const code = error && error.code;
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') return 'The email or password is incorrect.';
    if (code === 'auth/too-many-requests') return 'Too many attempts. Please wait before trying again.';
    if (code === 'auth/network-request-failed') return 'Network connection failed. Check your internet and try again.';
    if (code === 'auth/email-already-in-use') return 'That email already has a Firebase account.';
    return error && error.message ? error.message : 'Sign-in failed. Please try again.';
  }
  $('logoutBtn').addEventListener('click', async () => {
    if (auth) await auth.signOut();
    currentAdmin = null; currentMember = null; $('adminApp').classList.add('hidden'); $('authview').classList.remove('hidden'); $('sessionPill').classList.add('hidden'); $('loginPassword').value = ''; $('loginBtn').disabled = false; window.scrollTo({top:0,behavior:'smooth'});
  });

  document.querySelectorAll('.admin-nav button').forEach(button => button.addEventListener('click', () => showPage(button.dataset.page)));
  document.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => showPage(button.dataset.go)));
  $('refreshBtn').addEventListener('click', async () => { $('refreshBtn').disabled = true; try { await fetchMemberRecords(); globalMessage('Member data refreshed from Firebase.'); } catch (error) { globalMessage('Could not refresh member data: ' + error.message, 'error'); } finally { $('refreshBtn').disabled = false; } });

  function populateCycleOptions() {
    const cycleFilter = $('cycleFilter');
    const smsAudience = $('smsAudience');
    const newCycle = $('newCycle');
    const currentFilter = cycleFilter.value || 'all';
    const currentAudience = smsAudience.value || 'all';
    const currentNewCycle = newCycle.value || 'december';
    const cycles = [...new Set([...MONTHS, ...members.map(member => member.cycle).filter(Boolean)])];
    const options = cycles.map(cycle => ({ value:cycle, label:monthLabel(cycle) }));
    cycleFilter.innerHTML = '<option value="all">All cycles</option>' + options.map(item => '<option value="' + esc(item.value) + '">' + esc(item.label) + ' cycle</option>').join('');
    smsAudience.innerHTML = '<option value="all">All members with a valid phone</option>' + options.map(item => '<option value="' + esc(item.value) + '">' + esc(item.label) + ' cycle members</option>').join('') + '<option value="single">One member</option>';
    newCycle.innerHTML = options.map(item => '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>').join('');
    cycleFilter.value = cycles.includes(currentFilter) ? currentFilter : 'all';
    smsAudience.value = currentAudience === 'single' || currentAudience === 'all' || cycles.includes(currentAudience) ? currentAudience : 'all';
    newCycle.value = cycles.includes(currentNewCycle) ? currentNewCycle : 'december';
  }

  function renderOverview() {
    $('metricMembers').textContent = members.length.toLocaleString();
    $('metricSavings').textContent = money(members.reduce((sum,m) => sum + totalSaved(m), 0));
    $('metricBoxes').textContent = members.reduce((sum,m) => sum + totalBoxes(m), 0).toLocaleString();
    $('smsStatusLabel').textContent = SMS_FUNCTION_URL ? 'Connected' : 'Setup required';
  }
  function renderRecentMembers() {
    const container = $('recentMembers'); container.innerHTML = '';
    const recent = members.slice().reverse().slice(0,5);
    if (!recent.length) { container.innerHTML = '<span class="muted-note">No member records yet.</span>'; return; }
    for (const member of recent) {
      const row = document.createElement('div'); row.className = 'recent-item';
      row.innerHTML = '<span class="mini-avatar">' + esc(initials(member.name)) + '</span><span><b>' + esc(member.name) + '</b><small>ID ' + esc(member.id) + ' · ' + esc(member.cycle) + ' cycle</small></span>';
      container.appendChild(row);
    }
  }
  function renderDirectory() {
    const idQuery = ($('memberIdFilter').value || '').trim().toLowerCase();
    const nameQuery = ($('memberNameFilter').value || '').trim().toLowerCase();
    const phoneQueryRaw = ($('memberPhoneFilter').value || '').replace(/[^0-9+]/g, '');
    const phoneQuery = phoneQueryRaw.startsWith('0') ? '233' + phoneQueryRaw.slice(1) : phoneQueryRaw.replace(/^\+/, '');
    const cycle = $('cycleFilter').value;
    const matches = members.filter(member => {
      // ID search is exact by design: entering 12 returns member ID 12,
      // not IDs 12, 112, 120, etc. Name and phone remain partial matches.
      const idMatch = !idQuery || String(member.id || '').trim().toLowerCase() === idQuery;
      const nameMatch = !nameQuery || String(member.name || '').toLowerCase().includes(nameQuery);
      const registrationDetails = member.registration_details && typeof member.registration_details === 'object' ? member.registration_details : {};
      const phoneValues = [member.phone, member.whatsapp_number, registrationDetails.whatsapp_number]
        .filter(Boolean)
        .map(value => {
          const digits = String(value).replace(/[^0-9+]/g, '');
          return digits.startsWith('0') ? '233' + digits.slice(1) : digits.replace(/^\+/, '');
        });
      const phoneMatch = !phoneQuery || phoneValues.some(value => value.includes(phoneQuery));
      return idMatch && nameMatch && phoneMatch && (cycle === 'all' || member.cycle === cycle);
    });
    $('memberDirectory').innerHTML = '';
    $('memberCountLabel').textContent = matches.length + ' member' + (matches.length === 1 ? '' : 's');
    $('memberEmpty').classList.toggle('hidden', matches.length !== 0);
    for (const member of matches) {
      const card = document.createElement('button'); card.type = 'button'; card.className = 'member-card';
      card.innerHTML = '<span class="mini-avatar">' + esc(initials(member.name)) + '</span><span class="member-card-info"><b>' + esc(member.name) + '</b><small>ID ' + esc(member.id) + ' · ' + esc(member.phone || 'No phone') + '</small></span><span class="member-total">' + esc(money(totalSaved(member))) + '<small>' + totalBoxes(member) + ' boxes</small></span>';
      card.addEventListener('click', () => openMember(member)); $('memberDirectory').appendChild(card);
    }
  }
  ['memberIdFilter','memberNameFilter','memberPhoneFilter'].forEach(id => $(id).addEventListener('input', renderDirectory));
  $('cycleFilter').addEventListener('change', renderDirectory);

  function openMember(member) {
    currentMember = member;
    $('detailTitle').textContent = member.name;
    lgseRenderSheet(member);
    $('detailUndoBtn').disabled = marksArray(member.marks).length === 0;
    const remaining = Math.max(0, BOX_COUNT - totalBoxes(member));
    $('markWeeks').value = remaining > 0 ? '1' : '0';
    $('markWeeks').max = String(remaining);
    $('markWeeks').disabled = remaining <= 0;
    $('saveMarkBtn').disabled = remaining <= 0;
    $('markDate').value = '';
    $('markMomoAmount').value = '0';
    $('markSmsAction').value = 'none';
    updateMarkSummary();
    clearFeedback('markFormMsg');
    showPage('detail');
  }
  $('detailSmsBtn').addEventListener('click', () => {
    if (!currentMember) return;
    $('smsAudience').value = 'single'; fillMemberSelects(); $('smsSingleMember').value = currentMember.firebaseKey; updateSmsRecipientCount(); showPage('sms');
  });

  $('detailUndoBtn').addEventListener('click', undoLastContribution);
  $('detailEditBtn').addEventListener('click', openEditMemberDialog);
  $('cancelEditMemberBtn').addEventListener('click', () => $('editMemberDialog').close());
  $('editMemberForm').addEventListener('submit', saveEditedMember);
  attachDateInputFormatting($('editMemberRegistrationDate'));

  function selectedMemberSnapshot() {
    if (!currentMember) throw new Error('Select a member first.');
    return currentMember;
  }

  async function transactMemberSafely(member, updater, actionLabel) {
    const memberId = String(member.id || '').trim();
    const ref = await getCanonicalMemberRef(member);
    const preflight = await ref.once('value');
    if (!preflight.exists()) throw new Error('The member record could not be found in Firebase. Refresh the record and try again.');
    const value = preflight.val();
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) {
      throw new Error('Firebase returned an incomplete member record. No changes were made.');
    }
    const seed = JSON.parse(JSON.stringify(value));
    if (seed.id && String(seed.id) !== memberId) throw new Error('The Firebase record does not match this member ID. No changes were made.');
    if (!seed.id) seed.id = memberId;
    let callbackCount = 0;
    let abortReason = '';
    const result = await ref.transaction(record => {
      callbackCount += 1;
      let working = record;
      if (!working || typeof working !== 'object' || Array.isArray(working) || Object.keys(working).length === 0) {
        if (callbackCount !== 1) {
          abortReason = 'The member record changed during the save. Refresh and try again.';
          return;
        }
        working = JSON.parse(JSON.stringify(seed));
      }
      if (String(working.id || memberId) !== memberId) {
        abortReason = 'The member ID no longer matches this Firebase record. No changes were made.';
        return;
      }
      working.id = memberId;
      const updated = updater(working);
      if (!updated) return;
      working.last_updated = Math.floor(Date.now() / 1000);
      working.updated_by = currentAdmin ? currentAdmin.name : 'Admin';
      working.version = Math.max(0, int(working.version, 0)) + 1;
      return working;
    }, undefined, false);
    if (!result.committed) throw new Error(abortReason || actionLabel + ' was not committed. Refresh the record and try again.');
    await fetchMemberRecords();
    const refreshed = members.find(item => item.id === memberId);
    if (!refreshed) throw new Error(actionLabel + ' was saved, but the member could not be reloaded. Refresh the page.');
    currentMember = refreshed;
    openMember(refreshed);
    return refreshed;
  }

  async function undoLastContribution() {
    try {
      const member = selectedMemberSnapshot();
      const existing = marksArray(member.marks);
      if (!existing.length) throw new Error('There is no contribution marking to undo.');
      const last = existing[existing.length - 1] || {};
      const confirmText = 'Undo the last marking for ' + member.name + '?\n\n' + int(last.count, 1) + ' box(es) · ' + money(last.paid) + '.\n\nThis will remove the latest payment entry. No SMS will be sent.';
      if (!window.confirm(confirmText)) return;
      $('detailUndoBtn').disabled = true;
      let removed = null;
      const updated = await transactMemberSafely(member, record => {
        const marks = marksArray(record.marks);
        if (!marks.length) return undefined;
        removed = marks.pop();
        record.marks = marks;
        record.total_contribution = marks.reduce((sum, mark) => sum + (Number(mark.paid) || 0), 0);
        record.next_symbol = getNextContributionSymbol(marks, Math.floor(Date.now() / 1000));
        if (!marks.length && record.registration_details && Number(record.registration_details.first_contribution_received || 0) > 0) {
          record.registration_details.first_contribution_received = 0;
        }
        return record;
      }, 'Undo contribution');
      const amount = removed ? Number(removed.paid) || 0 : 0;
      setFeedback('markFormMsg', 'Last contribution marking was undone for ' + updated.name + '. ' + int(removed && removed.count, 1) + ' box(es), ' + money(amount) + ' removed. No SMS was sent.', 'warn');
      $('detailUndoBtn').disabled = marksArray(updated.marks).length === 0;
    } catch (error) {
      setFeedback('markFormMsg', error.message || 'Could not undo the contribution.', 'error');
      $('detailUndoBtn').disabled = !currentMember || marksArray(currentMember.marks).length === 0;
    }
  }

  function openEditMemberDialog() {
    try {
      const member = selectedMemberSnapshot();
      $('editMemberId').value = member.id;
      $('editMemberName').value = member.name || '';
      $('editMemberPhone').value = member.phone || '';
      const details = member.registration_details && typeof member.registration_details === 'object' ? member.registration_details : {};
      $('editMemberWhatsapp').value = details.whatsapp_number || '';
      $('editMemberWeekly').value = String(Math.max(5, int(member.weekly_amount, 5)));
      const cycle = String(member.cycle || 'december').toLowerCase();
      $('editMemberCycle').innerHTML = MONTHS.map(month => '<option value="' + esc(month) + '">' + esc(monthLabel(month)) + '</option>').join('');
      $('editMemberCycle').value = MONTHS.includes(cycle) ? cycle : 'december';
      const registrationDate = String(details.registration_date || (member.registration_official && member.registration_official.approval_date) || '');
      $('editMemberRegistrationDate').value = formatDateForDisplay(registrationDate) || formatDateForDisplay(todayLocalDate());
      clearFeedback('editMemberMsg');
      $('editMemberDialog').showModal();
    } catch (error) {
      globalMessage(error.message || 'Could not open member editor.', 'error');
    }
  }

  async function saveEditedMember(event) {
    event.preventDefault();
    const saveButton = $('saveEditedMemberBtn');
    clearFeedback('editMemberMsg');
    saveButton.disabled = true;
    try {
      const member = selectedMemberSnapshot();
      const name = $('editMemberName').value.trim();
      const phoneRaw = $('editMemberPhone').value.trim();
      const whatsappRaw = $('editMemberWhatsapp').value.trim();
      const phone = phoneRaw ? normalizePhone(phoneRaw) : '';
      const whatsapp = whatsappRaw ? normalizePhone(whatsappRaw) : '';
      const weekly = int($('editMemberWeekly').value);
      const cycle = $('editMemberCycle').value;
      const registrationDateInput = $('editMemberRegistrationDate').value.trim();
      const registrationDate = parseDisplayDateToISO(registrationDateInput);
      if (name.length < 2) throw new Error('Enter the member’s full name.');
      if (phoneRaw && !phone) throw new Error('Enter a valid Ghana phone number or leave it empty.');
      if (whatsappRaw && !whatsapp) throw new Error('Enter a valid Ghana WhatsApp number or leave it empty.');
      if (weekly < 5) throw new Error('Weekly contribution must be at least GH₵5.');
      if (!MONTHS.includes(cycle)) throw new Error('Choose a valid contribution cycle.');
      if (!registrationDate) throw new Error('Enter registration date as DD/MM/YYYY.');
      if (registrationDate > todayLocalDate()) throw new Error('Registration date cannot be later than today.');
      const oldDetails = member.registration_details && typeof member.registration_details === 'object' ? member.registration_details : {};
      const oldDate = parseDisplayDateToISO(String(oldDetails.registration_date || (member.registration_official && member.registration_official.approval_date) || ''));
      const newDateTimestamp = dateStringToUnixMidday(registrationDate);
      const oldDateDay = oldDate ? Math.floor(dateStringToUnixMidday(oldDate) / 86400) : -1;
      const updated = await transactMemberSafely(member, record => {
        record.name = name;
        record.phone = phone;
        record.cycle = cycle;
        record.weekly_amount = weekly;
        const details = record.registration_details && typeof record.registration_details === 'object' ? record.registration_details : {};
        const firstContribution = Math.max(0, Number(details.first_contribution_received) || 0);
        details.registration_date = registrationDate;
        details.whatsapp_number = whatsapp;
        record.registration_details = details;
        const official = record.registration_official && typeof record.registration_official === 'object' ? record.registration_official : {};
        official.approval_date = registrationDate;
        record.registration_official = official;
        const marks = marksArray(record.marks);
        if (oldDateDay >= 0 && firstContribution > 0 && marks.length) {
          const firstTimestamp = int(marks[0].timestamp, 0);
          if (Math.floor(firstTimestamp / 86400) === oldDateDay) {
            marks[0] = { ...marks[0], timestamp: newDateTimestamp };
            record.marks = marks;
          }
        }
        return record;
      }, 'Member update');
      $('editMemberDialog').close();
      setFeedback('markFormMsg', 'Member ' + updated.name + ' was updated successfully. Registration date: ' + formatDateForDisplay(registrationDate) + '. No SMS was sent.', 'ok');
    } catch (error) {
      setFeedback('editMemberMsg', error.message || 'Could not update member.', 'error');
    } finally {
      saveButton.disabled = false;
    }
  }


  function updateMemberIdPreview() {
    const highest = members.reduce((max,member) => Math.max(max, int(member.id,0)),0);
    const fromSequence = nextMemberSequence > 0 ? nextMemberSequence - 1 : 0;
    $('newMemberId').value = String(Math.max(highest + 1, fromSequence));
  }
  function todayLocalDate() {
    const now = new Date();
    return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  }
  function isValidDateString(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
    const date = new Date(value + 'T12:00:00');
    return Number.isFinite(date.getTime()) &&
      date.getFullYear() === Number(value.slice(0, 4)) &&
      date.getMonth() + 1 === Number(value.slice(5, 7)) &&
      date.getDate() === Number(value.slice(8, 10));
  }
  function formatDateForDisplay(isoDate) {
    if (!isValidDateString(isoDate)) return '';
    return isoDate.slice(8, 10) + '/' + isoDate.slice(5, 7) + '/' + isoDate.slice(0, 4);
  }
  function parseDisplayDateToISO(value) {
    const input = String(value || '').trim();
    if (!input) return '';
    // Accept strict DD/MM/YYYY for the website; also accept ISO pasted from a record.
    let day, month, year;
    const dmy = input.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dmy) {
      day = Number(dmy[1]); month = Number(dmy[2]); year = Number(dmy[3]);
    } else {
      const iso = input.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!iso) return '';
      year = Number(iso[1]); month = Number(iso[2]); day = Number(iso[3]);
    }
    const normalized = String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    return isValidDateString(normalized) ? normalized : '';
  }
  function attachDateInputFormatting(input) {
    if (!input) return;
    input.addEventListener('input', () => {
      const raw = input.value.trim();
      // Leave a pasted ISO date untouched; otherwise rebuild the DMY mask
      // from digits on every keystroke so both slashes appear automatically.
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return;
      const digits = raw.replace(/\D/g, '').slice(0, 8);
      if (digits.length > 4) input.value = digits.slice(0, 2) + '/' + digits.slice(2, 4) + '/' + digits.slice(4);
      else if (digits.length > 2) input.value = digits.slice(0, 2) + '/' + digits.slice(2);
      else input.value = digits;
    });
  }
  function dateStringToUnixMidday(value) {
    if (!isValidDateString(value)) return 0;
    return Math.floor(new Date(value + 'T12:00:00').getTime() / 1000);
  }
  function currentCycleWeek(cycle) {
    if (typeof lgseCurrentWeekFor === 'function') return lgseCurrentWeekFor({ cycle: String(cycle || 'december').toLowerCase() });
    return 1;
  }
  function getNextContributionSymbol(marks, timestamp) {
    if (!Array.isArray(marks) || marks.length === 0) return '#';
    const last = marks[marks.length - 1] || {};
    const lastTimestamp = int(last.timestamp, timestamp);
    let lastSymbol = String(last.symbol || '#');
    if (lastSymbol !== '#' && lastSymbol !== '✓') lastSymbol = '#';
    if (Math.floor(timestamp / WEEK_SECONDS) === Math.floor(lastTimestamp / WEEK_SECONDS)) return lastSymbol;
    return lastSymbol === '#' ? '✓' : '#';
  }
  function isLateBeforeContribution(cycle, existingMarks) {
    const markedBefore = (existingMarks || []).reduce((sum, mark) => sum + Math.max(1, int(mark.count, 1)), 0);
    return currentCycleWeek(cycle) - markedBefore >= 6;
  }
  function resetRegistrationForm() {
    $('memberForm').reset();
    $('newWeeklyAmount').value = '5';
    $('newRegistrationFee').value = String(REGISTRATION_FEE);
    $('newRegistrationDate').value = formatDateForDisplay(todayLocalDate());
    $('newFirstContribution').value = '0';
    $('newCycle').value = 'december';
    $('newRegistrationSmsAction').value = 'none';
    $('newMemberPhone').disabled = false;
    $('skipMemberPhoneBtn').dataset.skipped = 'false';
    $('skipMemberPhoneBtn').textContent = 'Skip phone number';
    $('skipMemberPhoneBtn').setAttribute('aria-pressed', 'false');
    updateFirstContributionHint();
  }
  function updateFirstContributionHint() {
    const weekly = Math.max(5, int($('newWeeklyAmount').value, 5));
    const amount = Math.max(0, int($('newFirstContribution').value, 0));
    const valid = amount === 0 || amount % weekly === 0;
    const boxes = valid ? amount / weekly : 0;
    const hint = $('firstContributionHint');
    hint.textContent = valid
      ? (amount === 0 ? 'No first mark will be added. Enter an exact multiple of GH₵' + weekly + ' to mark the first contribution.' : amount.toLocaleString('en-GH') + ' will mark ' + boxes + ' box(es) on the registration date.')
      : 'Invalid amount. Enter GH₵0 or a multiple of GH₵' + weekly + '.';
    hint.classList.toggle('field-error-text', !valid);
  }
  $('newRegistrationDate').value = formatDateForDisplay(todayLocalDate());
  attachDateInputFormatting($('newRegistrationDate'));
  attachDateInputFormatting($('markDate'));
  $('skipMemberPhoneBtn').addEventListener('click', () => {
    const phone = $('newMemberPhone');
    const skipping = $('skipMemberPhoneBtn').dataset.skipped !== 'true';
    if (skipping) phone.value = '';
    phone.disabled = skipping;
    $('skipMemberPhoneBtn').dataset.skipped = skipping ? 'true' : 'false';
    $('skipMemberPhoneBtn').textContent = skipping ? 'Add phone number' : 'Skip phone number';
    $('skipMemberPhoneBtn').setAttribute('aria-pressed', skipping ? 'true' : 'false');
  });
  $('newWeeklyAmount').addEventListener('input', updateFirstContributionHint);
  $('newFirstContribution').addEventListener('input', updateFirstContributionHint);

  $('memberForm').addEventListener('submit', async event => {
    event.preventDefault(); clearFeedback('memberFormMsg'); $('createMemberBtn').disabled = true;
    try {
      const name = $('newMemberName').value.trim();
      const phoneSkipped = $('skipMemberPhoneBtn').dataset.skipped === 'true';
      const phoneRaw = $('newMemberPhone').value.trim();
      const whatsappRaw = $('newMemberWhatsapp').value.trim();
      const phone = phoneSkipped ? '' : normalizePhone(phoneRaw);
      const whatsapp = whatsappRaw ? normalizePhone(whatsappRaw) : '';
      const weekly = int($('newWeeklyAmount').value);
      const registrationDateInput = $('newRegistrationDate').value;
      const registrationDate = parseDisplayDateToISO(registrationDateInput);
      const firstContribution = Math.max(0, int($('newFirstContribution').value, 0));
      const smsAction = $('newRegistrationSmsAction').value;

      if (name.length < 2) throw new Error('Enter the member’s full name.');
      if (!registrationDate) throw new Error('Enter the registration date as DD/MM/YYYY, for example 30/12/2026.');
      if (registrationDate > todayLocalDate()) throw new Error('Registration date cannot be later than today.');
      if (!phoneSkipped && !phone) throw new Error('Enter a valid Ghana phone number or use Skip phone number.');
      if (whatsappRaw && !whatsapp) throw new Error('Enter a valid Ghana WhatsApp number or leave it empty.');
      if (weekly < 5) throw new Error('The weekly contribution must be at least GH₵5, as in the LGSE app.');
      if (firstContribution > 0 && firstContribution % weekly !== 0) throw new Error('First contribution must be GH₵0 or an exact multiple of the agreed weekly contribution (GH₵' + weekly + ').');
      if (firstContribution / weekly > BOX_COUNT) throw new Error('The first contribution cannot mark more than 51 boxes.');

      const highest = members.reduce((max,member) => Math.max(max, int(member.id,0)),0);
      const sequenceRef = db.ref('settings/next_member_id');
      const sequenceResult = await sequenceRef.transaction(current => Math.max(int(current, highest + 1), highest + 1) + 1);
      if (!sequenceResult.committed) throw new Error('Could not allocate a new member ID. Refresh and try again.');
      const nextId = Number(sequenceResult.snapshot.val()) - 1;
      nextMemberSequence = Number(sequenceResult.snapshot.val());

      const now = Math.floor(Date.now() / 1000);
      const registrationTimestamp = dateStringToUnixMidday(registrationDate);
      const firstMarks = [];
      if (firstContribution > 0) {
        const firstCount = firstContribution / weekly;
        firstMarks.push({
          timestamp: registrationTimestamp,
          count: firstCount,
          weekly_amount: weekly,
          paid: firstContribution,
          momo_amount: 0,
          cash_amount: firstContribution,
          late: isLateBeforeContribution($('newCycle').value, []),
          symbol: '#',
          actor_name: currentAdmin.name
        });
      }
      const registrationDetails = {
        registration_date: registrationDate,
        registration_number: String(nextId),
        registration_fee_amount: REGISTRATION_FEE,
        registration_fee_received: $('newRegistrationFeeReceived').checked,
        first_contribution_received: firstContribution,
        whatsapp_number: whatsapp,
        registration_status: 'approved'
      };
      const newRef = db.ref('members/' + String(nextId));
      const existingIdSnapshot = await newRef.once('value');
      if (existingIdSnapshot.exists()) throw new Error('Member ID ' + nextId + ' already exists in Firebase. Refresh the member list and try again.');
      const record = {
        id: String(nextId),
        name,
        phone,
        cycle: $('newCycle').value,
        weekly_amount: weekly,
        total_contribution: firstContribution,
        marks: firstMarks,
        next_symbol: firstMarks.length ? firstMarks[0].symbol : '#',
        registration_details: registrationDetails,
        registration_official: {
          staff_name: currentAdmin.name,
          registration_approved_by: currentAdmin.name,
          approval_date: registrationDate,
          approved: true
        },
        version: 1,
        last_updated: now,
        updated_by: currentAdmin.name
      };
      await newRef.set(record);
      await fetchMemberRecords();
      resetRegistrationForm();

      let completion = 'Member ' + name + ' was registered successfully. Assigned member ID: ' + nextId + '.';
      let feedbackKind = 'ok';
      if (smsAction === 'none') {
        completion += ' No SMS was sent (Do not send SMS selected).';
      } else if (!phone) {
        completion += ' SMS was skipped because no phone number was provided.';
      } else {
        const welcomeMessage = 'Dear ' + name + ', welcome to Liberty Gad Susu Enterprise. Your member ID is ' + nextId + '. Your agreed weekly contribution is GHS ' + weekly + '. Registration date: ' + formatDateForDisplay(registrationDate) + '. Thank you.';
        try {
          const outcome = await runSmsAction(smsAction, phone, welcomeMessage, 'Member registration');
          if (outcome === 'cancelled') completion += ' SMS preview was cancelled; no SMS was sent.';
          else completion += outcome === 'sent' ? ' The registration SMS request was accepted.' : ' SMS was not sent.';
        } catch (smsError) {
          completion += ' The member was saved, but the SMS request failed: ' + smsError.message;
          feedbackKind = 'warn';
        }
      }
      setFeedback('memberFormMsg', completion, feedbackKind);
      $('memberFormMsg').scrollIntoView({behavior:'smooth',block:'nearest'});
    } catch (error) {
      setFeedback('memberFormMsg', error.message || 'Could not register member.', 'error');
    } finally {
      $('createMemberBtn').disabled = false;
      updateMemberIdPreview();
    }
  });

  // The Godot app stores member records at /members/{member.id}. Older
  // website registrations used Firebase push keys. Move those records to the
  // canonical ID path before editing so the app and website update one record.
  function stableRecordValue(value) {
    if (Array.isArray(value)) return '[' + value.map(stableRecordValue).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableRecordValue(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
  }

  async function getCanonicalMemberRef(member) {
    const memberId = String(member.id || '').trim();
    const currentKey = String(member.firebaseKey || '').trim();
    if (!memberId) throw new Error('This member has no valid member ID. Refresh the record.');
    if (!currentKey) throw new Error('This member has no Firebase record key. Refresh the member list.');

    const canonicalRef = db.ref('members/' + memberId);
    if (currentKey === memberId) {
      const canonicalSnapshot = await canonicalRef.once('value');
      if (!canonicalSnapshot.exists()) throw new Error('Member ID ' + memberId + ' was not found in Firebase. Refresh the member list.');
      return canonicalRef;
    }

    const oldRef = db.ref('members/' + currentKey);
    const oldSnapshot = await oldRef.once('value');
    if (!oldSnapshot.exists()) throw new Error('The selected member record is no longer at its loaded Firebase path. Refresh the member list.');
    const oldRecord = oldSnapshot.val();
    if (!oldRecord || String(oldRecord.id || '') !== memberId) {
      throw new Error('The selected Firebase record does not match member ID ' + memberId + '. No changes were made.');
    }

    const canonicalSnapshot = await canonicalRef.once('value');
    let canonicalRecord = null;
    let recordToKeep = oldRecord;
    if (canonicalSnapshot.exists()) {
      canonicalRecord = canonicalSnapshot.val() || {};
      if (String(canonicalRecord.id || '') !== memberId || String(canonicalRecord.name || '').trim().toLowerCase() !== String(oldRecord.name || '').trim().toLowerCase()) {
        throw new Error('A different record already exists at member ID ' + memberId + '. No contribution was recorded; an administrator must reconcile the duplicate first.');
      }

      // If app and website have already touched this member, reconcile only
      // when one mark history is an exact prefix of the other. Divergent
      // histories are never combined automatically because that could
      // double-count or lose a payment.
      const oldMarks = marksArray(oldRecord.marks);
      const canonicalMarks = marksArray(canonicalRecord.marks);
      const sameMark = (a, b) => stableRecordValue(a) === stableRecordValue(b);
      const prefix = (shorter, longer) => shorter.length <= longer.length && shorter.every((mark, index) => sameMark(mark, longer[index]));
      if (!prefix(oldMarks, canonicalMarks) && !prefix(canonicalMarks, oldMarks)) {
        throw new Error('This member has two different payment histories in Firebase. No contribution was recorded. Please ask for a record reconciliation before continuing.');
      }
      const canonicalIsNewer = Number(canonicalRecord.last_updated || 0) >= Number(oldRecord.last_updated || 0);
      recordToKeep = { ...(canonicalIsNewer ? oldRecord : canonicalRecord), ...(canonicalIsNewer ? canonicalRecord : oldRecord) };
      recordToKeep.marks = canonicalMarks.length >= oldMarks.length ? canonicalMarks : oldMarks;
      recordToKeep.total_contribution = recordToKeep.marks.reduce((sum, mark) => sum + (Number(mark.paid) || 0), 0);
      if (recordToKeep.marks.length) recordToKeep.next_symbol = recordToKeep.marks[recordToKeep.marks.length - 1].symbol || '#';
    }

    if (!canonicalSnapshot.exists() || stableRecordValue(recordToKeep) !== stableRecordValue(canonicalRecord)) {
      await canonicalRef.set(recordToKeep);
    }
    const verifySnapshot = await canonicalRef.once('value');
    if (!verifySnapshot.exists() || String((verifySnapshot.val() || {}).id || '') !== memberId) {
      throw new Error('Could not verify the member record migration. The original record has been left untouched.');
    }
    await oldRef.remove();
    member.firebaseKey = memberId;
    memberByKey.delete(currentKey);
    memberByKey.set(memberId, member);
    return canonicalRef;
  }


  function updateMarkSummary() {
    if (!currentMember) return;
    const weekly = Math.max(5, int(currentMember.weekly_amount, 5));
    const weeks = Math.max(0, int($('markWeeks').value));
    const remaining = Math.max(0, BOX_COUNT - totalBoxes(currentMember));
    const safeWeeks = Math.min(weeks, remaining);
    const amount = safeWeeks * weekly;
    const momo = Math.max(0, Number($('markMomoAmount').value) || 0);
    const cash = Math.max(0, amount - Math.min(momo, amount));
    const late = isLateBeforeContribution(currentMember.cycle, currentMember.marks || []);
    $('markAmount').textContent = money(amount);
    $('markMomoAmount').max = String(amount);
    $('markCashAmount').textContent = money(cash);
    $('markSummary').textContent = 'Weekly contribution: ' + money(weekly) + ' · ' + safeWeeks + ' box(es) · full amount to receive: ' + money(amount) + ' · MoMo: ' + money(momo) + ' · physical cash: ' + money(cash) + ' · ' + remaining + ' boxes currently remaining. ' + (late ? 'This payment will be marked LATE by the app rule (6+ weeks behind).' : 'This payment will not be marked late by the app rule.');
  }
  $('markWeeks').addEventListener('input', updateMarkSummary);
  $('markMomoAmount').addEventListener('input', updateMarkSummary);
  $('markDate').addEventListener('change', updateMarkSummary);
  $('markForm').addEventListener('submit', async event => {
    event.preventDefault(); clearFeedback('markFormMsg'); $('saveMarkBtn').disabled = true;
    const smsAction = $('markSmsAction').value;
    try {
      if (!currentMember) throw new Error('Select a member first.');
      const weeks = int($('markWeeks').value);
      const momoAmountInput = Number($('markMomoAmount').value) || 0;
      const weekly = Math.max(5, int(currentMember.weekly_amount, 5));
      const remaining = Math.max(0, BOX_COUNT - totalBoxes(currentMember));
      if (remaining <= 0) throw new Error('All 51 contribution boxes are already marked for this member.');
      if (weeks < 1 || weeks > remaining) throw new Error('Choose between 1 and ' + remaining + ' remaining box(es).');
      if (!Number.isFinite(momoAmountInput) || momoAmountInput < 0) throw new Error('Enter a valid MoMo amount.');
      const expectedFullAmount = weeks * weekly;
      if (momoAmountInput > expectedFullAmount) throw new Error('MoMo received cannot be greater than the full amount to receive (' + money(expectedFullAmount) + ').');
      const dateInput = $('markDate').value.trim();
      const dateText = dateInput ? parseDisplayDateToISO(dateInput) : '';
      if (dateInput && !dateText) throw new Error('Enter the payment date as DD/MM/YYYY, for example 30/12/2026.');
      if (dateText && dateText > todayLocalDate()) throw new Error('The payment date cannot be later than today.');
      const markTimestamp = dateText ? dateStringToUnixMidday(dateText) : Math.floor(Date.now() / 1000);
      const now = Math.floor(Date.now() / 1000);
      const ref = await getCanonicalMemberRef(currentMember);
      const beforeSnapshot = await ref.once('value');
      if (!beforeSnapshot.exists()) throw new Error('The member record could not be found in Firebase. Refresh and select the member again.');

      // Firebase may call a transaction updater with null on its first local
      // pass even when the record exists on the server but is not yet cached.
      // We have just read and verified this exact member path above, so use
      // that snapshot only as the first-attempt seed. Firebase will compare
      // the server version; if it differs, it retries the callback with the
      // latest server value. A later null is treated as a genuine conflict.
      const memberIdForSave = String(currentMember.id || '').trim();
      const preflightValue = beforeSnapshot.val();
      if (!memberIdForSave || !preflightValue || typeof preflightValue !== 'object' || Array.isArray(preflightValue) || Object.keys(preflightValue).length === 0) {
        throw new Error('Firebase could not provide a complete member record. Refresh the member list and open this member again.');
      }
      const preflightRecord = JSON.parse(JSON.stringify(preflightValue));
      if (preflightRecord.id && String(preflightRecord.id) !== memberIdForSave) {
        throw new Error('The Firebase record at this member ID belongs to a different member. No contribution was recorded.');
      }
      if (!preflightRecord.id) preflightRecord.id = memberIdForSave;

      let transactionCalls = 0;
      let overflow = false;
      let abortReason = '';
      let actualPaid = weeks * weekly;
      let actualMomo = momoAmountInput;
      let actualCash = Math.max(0, actualPaid - actualMomo);
      const result = await ref.transaction(record => {
        transactionCalls += 1;
        let workingRecord = record;
        const emptyTransactionValue = !workingRecord || typeof workingRecord !== 'object' || Array.isArray(workingRecord) || Object.keys(workingRecord).length === 0;
        if (emptyTransactionValue) {
          if (transactionCalls !== 1) {
            abortReason = 'The member record changed while Firebase was saving. No contribution was recorded; refresh the member and try again.';
            return;
          }
          workingRecord = JSON.parse(JSON.stringify(preflightRecord));
          console.info('[LGSE] Transaction local cache was empty; using the verified member snapshot for the initial attempt.', { memberId: memberIdForSave });
        }

        const storedId = String(workingRecord.id || memberIdForSave);
        if (storedId !== memberIdForSave) {
          abortReason = 'The selected member ID no longer matches the Firebase record. No contribution was recorded; refresh the record.';
          return;
        }
        workingRecord.id = memberIdForSave;
        const marks = marksArray(workingRecord.marks);
        const markedBefore = marks.reduce((sum,mark) => sum + Math.max(1,int(mark.count,1)),0);
        if (markedBefore + weeks > BOX_COUNT) { overflow = true; abortReason = 'This payment would exceed the 51 contribution boxes for the current sheet.'; return; }
        const recordWeekly = Math.max(5, int(workingRecord.weekly_amount, weekly));
        actualPaid = weeks * recordWeekly;
        if (actualMomo > actualPaid) { abortReason = 'MoMo received cannot exceed the full contribution amount from the current member record (' + actualPaid + ').'; return; }
        actualCash = actualPaid - actualMomo;
        const symbol = getNextContributionSymbol(marks, markTimestamp);
        const late = currentCycleWeek(workingRecord.cycle || currentMember.cycle) - markedBefore >= 6;
        marks.push({
          timestamp: markTimestamp,
          count: weeks,
          weekly_amount: recordWeekly,
          paid: actualPaid,
          momo_amount: actualMomo,
          cash_amount: actualCash,
          late,
          symbol,
          actor_name: currentAdmin.name
        });
        workingRecord.marks = marks;
        workingRecord.total_contribution = marks.reduce((sum, mark) => sum + (Number(mark.paid) || 0), 0);
        workingRecord.next_symbol = symbol;
        workingRecord.last_updated = now;
        workingRecord.updated_by = currentAdmin.name;
        workingRecord.version = Math.max(0, int(workingRecord.version, 0)) + 1;
        return workingRecord;
      }, undefined, false);
      if (!result.committed) throw new Error(overflow ? abortReason : (abortReason || 'Firebase did not commit the contribution. Check your connection and administrator write permission, then refresh the record and try again.'));

      const memberKey = currentMember.firebaseKey;
      await fetchMemberRecords();
      currentMember = memberByKey.get(memberKey);
      if (!currentMember) throw new Error('The payment was saved, but the member could not be reloaded. Refresh the page.');
      lgseRenderSheet(currentMember);
      $('markWeeks').value = totalBoxes(currentMember) < BOX_COUNT ? '1' : '0';
      $('markWeeks').max = String(Math.max(0, BOX_COUNT - totalBoxes(currentMember)));
      $('markWeeks').disabled = totalBoxes(currentMember) >= BOX_COUNT;
      $('saveMarkBtn').disabled = totalBoxes(currentMember) >= BOX_COUNT;
      $('markDate').value = '';
      $('markMomoAmount').value = '0';
      $('markSmsAction').value = 'none';
      updateMarkSummary();

      let completion = 'Contribution saved for ' + currentMember.name + '. ' + weeks + ' box(es) marked for ' + money(actualPaid) + '. MoMo: ' + money(actualMomo) + '; physical cash: ' + money(actualCash) + '.';
      let feedbackKind = 'ok';
      const phone = normalizePhone(currentMember.phone);
      if (smsAction === 'none') {
        completion += ' No SMS was sent (Do not send SMS selected).';
      } else if (!phone) {
        completion += ' SMS was skipped because this member has no valid Ghana phone number.';
      } else {
        const message = buildContributionSms(currentMember, weeks, actualPaid);
        try {
          const outcome = await runSmsAction(smsAction, phone, message, 'Contribution payment confirmation');
          if (outcome === 'cancelled') completion += ' SMS preview was cancelled; no SMS was sent. The contribution remains recorded.';
          else completion += outcome === 'sent' ? ' The contribution SMS request was accepted.' : ' SMS was not sent.';
        } catch (smsError) {
          completion += ' The contribution was saved, but the SMS request failed: ' + smsError.message;
          feedbackKind = 'warn';
        }
      }
      setFeedback('markFormMsg', completion, feedbackKind);
    } catch (error) {
      setFeedback('markFormMsg', error.message || 'Could not save contribution.', 'error');
    } finally {
      $('saveMarkBtn').disabled = currentMember ? totalBoxes(currentMember) >= BOX_COUNT : false;
    }
  });

  function buildContributionSms(member, count, amount) {
    const totalBoxesAfter = totalBoxes(member);
    const totalSavingsAfter = totalSaved(member);
    const expectedTotal = Math.max(5, int(member.weekly_amount, 5)) * BOX_COUNT;
    const currentWeek = currentCycleWeek(member.cycle);
    const weeksBehind = Math.max(0, currentWeek - totalBoxesAfter);
    return 'Hi ' + member.name + ', GHS ' + Number(amount || count * member.weekly_amount).toLocaleString('en-GH') + ' received. Savings: GHS ' + totalSavingsAfter.toLocaleString('en-GH') + '/' + expectedTotal.toLocaleString('en-GH') + '. Wk ' + totalBoxesAfter + '/' + currentWeek + ', ' + weeksBehind + ' behind. Thanks!';
  }
  function finishSmsPreview(send) {
    if (!smsPreviewResolver) return;
    const resolve = smsPreviewResolver;
    smsPreviewResolver = null;
    const message = $('smsPreviewBody').value.trim();
    if ($('smsPreviewDialog').open) $('smsPreviewDialog').close();
    resolve(send && message ? { send: true, message } : null);
  }
  function openSmsPreview(phone, message, title) {
    const dialog = $('smsPreviewDialog');
    if (!dialog || typeof dialog.showModal !== 'function') {
      const send = window.confirm((title || 'SMS preview') + '\nTo: ' + phone + '\n\n' + message + '\n\nSend this message?');
      return Promise.resolve(send ? { send: true, message } : null);
    }
    $('smsPreviewTitle').textContent = title || 'Preview SMS';
    $('smsPreviewRecipient').textContent = phone;
    $('smsPreviewBody').value = message;
    return new Promise(resolve => {
      smsPreviewResolver = resolve;
      dialog.showModal();
      $('smsPreviewBody').focus();
    });
  }
  $('cancelSmsPreview').addEventListener('click', () => finishSmsPreview(false));
  $('confirmSmsPreview').addEventListener('click', () => finishSmsPreview(true));
  $('smsPreviewDialog').addEventListener('cancel', event => {
    event.preventDefault();
    finishSmsPreview(false);
  });
  async function sendSmsRequest(recipients, message) {
    if (!SMS_FUNCTION_URL) throw new Error('The secure SMS Worker URL is not configured in firebase-config.js.');
    if (!auth || !auth.currentUser) throw new Error('Your administrator session has expired. Sign in again.');
    const token = await auth.currentUser.getIdToken(true);
    const response = await fetch(SMS_FUNCTION_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body: JSON.stringify({ recipients, message })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) throw new Error(data.message || 'SMS request failed. HTTP ' + response.status + '.');
    return data;
  }
  async function runSmsAction(action, phone, message, title) {
    if (action === 'none') return 'skipped';
    const normalized = normalizePhone(phone);
    if (!normalized) return 'skipped';
    let finalMessage = message;
    if (action === 'preview') {
      const choice = await openSmsPreview(normalized, message, title);
      if (!choice) return 'cancelled';
      finalMessage = choice.message;
    }
    const response = await sendSmsRequest([normalized], finalMessage);
    return response.success ? 'sent' : 'failed';
  }

  function fillMemberSelects() {
    const select = $('smsSingleMember'); const oldValue = select.value; select.innerHTML = '';
    const valid = members.filter(member => normalizePhone(member.phone));
    for (const member of valid) {
      const option = document.createElement('option'); option.value = member.firebaseKey; option.textContent = member.name + ' · ID ' + member.id + ' · ' + member.phone; select.appendChild(option);
    }
    if (valid.some(member => member.firebaseKey === oldValue)) select.value = oldValue;
    else if (currentMember && valid.some(member => member.firebaseKey === currentMember.firebaseKey)) select.value = currentMember.firebaseKey;
    updateSmsRecipientCount();
  }
  function getSmsRecipients() {
    const audience = $('smsAudience').value;
    if (audience === 'single') {
      const member = memberByKey.get($('smsSingleMember').value);
      return member && normalizePhone(member.phone) ? [normalizePhone(member.phone)] : [];
    }
    return [...new Set(members.filter(member => audience === 'all' || member.cycle === audience).map(member => normalizePhone(member.phone)).filter(Boolean))];
  }
  function updateSmsRecipientCount() {
    const single = $('smsAudience').value === 'single'; $('smsSingleWrap').classList.toggle('hidden',!single);
    $('smsRecipientCount').textContent = getSmsRecipients().length.toLocaleString();
  }
  $('smsAudience').addEventListener('change', updateSmsRecipientCount); $('smsSingleMember').addEventListener('change', updateSmsRecipientCount);
  $('smsMessage').addEventListener('input', () => $('smsCharCount').textContent = $('smsMessage').value.length + ' / 1000');
  document.querySelectorAll('[data-template]').forEach(button => button.addEventListener('click', () => {
    const templates = {
      reminder:'Dear member, this is a friendly reminder to keep your LGSE weekly contribution up to date. For assistance, please contact the office. Thank you.',
      notice:'Dear LGSE member, we have an important update to share with you. [Add your notice here]. Thank you for being part of Liberty Gad Susu Enterprise.',
      advance:'Dear member, your Member Advance update is ready. Please contact the LGSE office for details about your approved amount and agreed payment arrangement. Thank you.'
    };
    $('smsMessage').value = templates[button.dataset.template] || ''; $('smsCharCount').textContent = $('smsMessage').value.length + ' / 1000';
  }));
  $('smsForm').addEventListener('submit', async event => {
    event.preventDefault(); clearFeedback('smsFormMsg'); $('sendSmsBtn').disabled = true;
    try {
      const recipients = getSmsRecipients(); const message = $('smsMessage').value.trim();
      if (!recipients.length) throw new Error('There are no eligible members with a valid Ghana phone number in this recipient group.');
      if (recipients.length > 100) throw new Error('This message has more than 100 unique recipients. Send to one cycle at a time.');
      if (!message) throw new Error('Write a message before sending.');
      if (!$('smsConfirm').checked) throw new Error('Confirm that you have checked the recipients and message.');
      const confirmed = window.confirm('Send this SMS to ' + recipients.length + ' recipient(s)? Arkesel charges may apply.');
      if (!confirmed) return;
      const data = await sendSmsRequest(recipients, message);
      setFeedback('smsFormMsg', 'SMS request accepted by Arkesel for ' + (data.recipientCount || recipients.length) + ' recipient(s).' + (data.sandbox ? ' Sandbox test mode is ON; no live handset delivery is expected.' : ' Check the Arkesel delivery report for final delivery status.'));
      $('smsConfirm').checked = false; await loadSmsHistory();
    } catch (error) { setFeedback('smsFormMsg', error.message || 'Could not send SMS.', 'error'); }
    finally { $('sendSmsBtn').disabled = false; }
  });
  async function loadSmsHistory() {
    const node = $('smsHistory');
    try {
      const snap = await db.ref('sms_logs').orderByChild('created_at').limitToLast(8).once('value');
      const entries = Object.values(snap.val() || {}).reverse(); node.innerHTML = '';
      if (!entries.length) { node.innerHTML = '<span class="muted-note">No SMS activity recorded yet.</span>'; return; }
      for (const entry of entries) {
        const row = document.createElement('div'); row.className = 'sms-history-item';
        const date = entry.created_at ? new Date(entry.created_at).toLocaleString('en-GB') : 'Recent';
        row.innerHTML = '<span><b>' + esc(entry.recipient_count || 0) + ' recipients</b><small>' + esc(date) + ' · ' + esc(entry.sender || 'LGSE') + '</small></span><span>' + esc(entry.status || 'Submitted') + '</span>';
        node.appendChild(row);
      }
    } catch (_) { node.innerHTML = '<span class="muted-note">SMS history will appear after the SMS function is configured.</span>'; }
  }


  // Collectors report: all marks are grouped by their recorded collector.
  // Legacy marks without channel fields are treated as physical cash in full.
  function markDateISO(mark) {
    const raw = mark && (mark.timestamp ?? mark.mark_timestamp ?? mark.paid_at ?? mark.date);
    if (raw == null || raw === '') return '';
    if (typeof raw === 'number' || /^\d+$/.test(String(raw))) {
      let n = Number(raw); if (n > 100000000000) n /= 1000;
      const d = new Date(n * 1000);
      if (!Number.isFinite(d.getTime())) return '';
      return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
    }
    const text = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0,10);
    const display = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    return display ? display[3] + '-' + display[2].padStart(2,'0') + '-' + display[1].padStart(2,'0') : '';
  }
  function markCollectorName(mark) {
    return String(mark.actor_name || mark.collector_name || mark.recorded_by || mark.collected_by || mark.marked_by || 'Unattributed').trim() || 'Unattributed';
  }
  function renderCollectorsReport() {
    if (!$('collectorReportBody')) return;
    const from = $('collectorFromDate').value || '';
    const to = $('collectorToDate').value || '';
    const chosenCollector = $('collectorNameFilter').value || 'all';
    const groups = new Map();
    let grand = { full:0, momo:0, cash:0, boxes:0 };
    for (const member of members) {
      for (const mark of marksArray(member.marks)) {
        const date = markDateISO(mark);
        if (from && (!date || date < from)) continue;
        if (to && (!date || date > to)) continue;
        const collector = markCollectorName(mark);
        if (chosenCollector !== 'all' && collector !== chosenCollector) continue;
        const full = Math.max(0, Number(mark.paid) || 0);
        const momo = Math.max(0, Number(mark.momo_amount) || 0);
        const cash = mark.cash_amount == null ? Math.max(0, full - momo) : Math.max(0, Number(mark.cash_amount) || 0);
        const boxes = Math.max(1, int(mark.count, 1));
        if (!groups.has(collector)) groups.set(collector, { name:collector, members:new Set(), full:0, momo:0, cash:0, boxes:0, marks:0 });
        const group = groups.get(collector);
        group.members.add(String(member.id || member.firebaseKey));
        group.full += full; group.momo += momo; group.cash += cash; group.boxes += boxes; group.marks += 1;
        grand.full += full; grand.momo += momo; grand.cash += cash; grand.boxes += boxes;
      }
    }
    const allCollectors = new Set();
    members.forEach(member => marksArray(member.marks).forEach(mark => allCollectors.add(markCollectorName(mark))));
    const select = $('collectorNameFilter');
    const previous = select.value || 'all';
    select.innerHTML = '<option value="all">All collectors</option>' + [...allCollectors].sort((a,b) => a.localeCompare(b)).map(name => '<option value="' + esc(name) + '">' + esc(name) + '</option>').join('');
    select.value = allCollectors.has(previous) ? previous : 'all';
    const rows = [...groups.values()].sort((a,b) => b.full - a.full);
    $('collectorTotalReceived').textContent = money(grand.full);
    $('collectorTotalMomo').textContent = money(grand.momo);
    $('collectorTotalCash').textContent = money(grand.cash);
    $('collectorTotalBoxes').textContent = grand.boxes.toLocaleString();
    const body = $('collectorReportBody'); body.innerHTML = '';
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="6">No collection records match these filters.</td></tr>';
    } else {
      for (const row of rows) {
        const tr = document.createElement('tr');
        tr.innerHTML = '<td><b>' + esc(row.name) + '</b><small>' + row.marks + ' payment mark(s)</small></td><td>' + row.members.size + '</td><td>' + row.boxes + '</td><td class="c-gold">' + esc(money(row.full)) + '</td><td>' + esc(money(row.momo)) + '</td><td>' + esc(money(row.cash)) + '</td>';
        body.appendChild(tr);
      }
    }
    $('collectorReportMessage').textContent = 'Report includes only contribution marks within the selected date range. Older records without MoMo data are counted as physical cash; no historical MoMo amount has been guessed.';
  }
  $('applyCollectorReportBtn').addEventListener('click', renderCollectorsReport);
  $('refreshCollectorsBtn').addEventListener('click', async () => {
    $('refreshCollectorsBtn').disabled = true;
    try { await fetchMemberRecords(); renderCollectorsReport(); }
    catch (error) { $('collectorReportMessage').textContent = 'Could not refresh report: ' + error.message; }
    finally { $('refreshCollectorsBtn').disabled = false; }
  });
  $('collectorNameFilter').addEventListener('change', renderCollectorsReport);

  async function loadAdmins() {
    try {
      const snap = await db.ref('users').once('value'); const raw = snap.val() || {};
      admins = Object.entries(raw).filter(([,profile]) => profile && String(profile.role || '').toLowerCase() === 'admin').map(([uid,profile]) => ({uid,...profile}));
      $('metricAdmins').textContent = admins.length.toLocaleString(); renderAdminList();
    } catch (error) { $('adminList').textContent = 'Could not load admin list: ' + error.message; }
  }
  function renderAdminList() {
    const node = $('adminList'); if (!node) return; node.innerHTML = '';
    if (!admins.length) { node.innerHTML = '<span class="muted-note">No administrator profiles were returned.</span>'; return; }
    for (const admin of admins) {
      const row = document.createElement('div'); row.className = 'admin-list-item';
      row.innerHTML = '<span class="mini-avatar">' + esc(initials(admin.name || admin.email)) + '</span><span><b>' + esc(admin.name || 'LGSE administrator') + '</b><small>' + esc(admin.email || 'Email not listed') + '</small></span><span class="role-tag">ADMIN</span>';
      node.appendChild(row);
    }
    $('metricAdmins').textContent = admins.length.toLocaleString();
  }
  $('adminForm').addEventListener('submit', async event => {
    event.preventDefault(); clearFeedback('adminFormMsg'); $('createAdminBtn').disabled = true;
    let newUser = null; let provisionAuth = null;
    try {
      const name = $('newAdminName').value.trim(); const email = $('newAdminEmail').value.trim().toLowerCase();
      const password = $('newAdminPassword').value; const confirm = $('newAdminPassword2').value;
      if (name.length < 2) throw new Error('Enter the staff member’s full name.');
      if (password.length < 8) throw new Error('Use a password with at least 8 characters.');
      if (password !== confirm) throw new Error('The two passwords do not match.');
      if (!secondaryApp) secondaryApp = firebase.apps.find(existing => existing.name === 'LGSEAdminProvisioner') || firebase.initializeApp(config,'LGSEAdminProvisioner');
      provisionAuth = secondaryApp.auth();
      const credential = await provisionAuth.createUserWithEmailAndPassword(email,password); newUser = credential.user;
      try { await newUser.updateProfile({displayName:name}); } catch (_) {}
      await db.ref('users/' + newUser.uid).set({name,email,role:'admin',created_at:Date.now(),created_by:currentAdmin.uid,created_by_name:currentAdmin.name,status:'active'});
      await provisionAuth.signOut();
      $('adminForm').reset(); await loadAdmins();
      setFeedback('adminFormMsg', 'Admin account created for ' + name + '. The staff member can now sign in with their email and password.');
    } catch (error) {
      if (newUser && provisionAuth) { try { await newUser.delete(); } catch (_) { /* an orphaned unprivileged Auth account remains; explain below */ } }
      setFeedback('adminFormMsg', friendlyAuthError(error), 'error');
    } finally { $('createAdminBtn').disabled = false; }
  });

  restoreAuth();
})();
