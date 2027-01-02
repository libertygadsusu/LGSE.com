/* LGSE secure admin workspace — Firebase Auth + Realtime Database + app-relayed Arkesel SMS */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const config = window.LGSE_FIREBASE_CONFIG;
  const statusBox = $('globalStatus');
  let app, auth, db, currentAdmin = null, currentMember = null;
  let members = [], memberByKey = new Map(), admins = [];
  let selectedAdvanceGuarantorKeys = new Set();
  let registrationSaved = false;
  let cycleSettings = {};
  let nextMemberSequence = 0;
  let secondaryApp = null;
  let smsPreviewResolver = null;
  let actionConfirmResolver = null;
  const BOX_COUNT = 51;
  const WEEK_SECONDS = 604800;
  const REGISTRATION_FEE = 10;
  const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const monthLabel = (value) => value.charAt(0).toUpperCase() + value.slice(1);

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const int = (value, fallback = 0) => { const n = Number.parseInt(value, 10); return Number.isFinite(n) ? n : fallback; };
  const money = (value) => 'GH₵ ' + (Number(value) || 0).toLocaleString('en-GH');
  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0,2).map(part => part[0] || '').join('').toUpperCase();
  const marksArray = (value) => Array.isArray(value) ? value.filter(Boolean) : (value && typeof value === 'object' ? Object.keys(value).sort((a,b) => Number(a)-Number(b)).map(key => value[key]).filter(Boolean) : []);
  const totalBoxes = (m) => (m.marks || []).reduce((sum, mark) => sum + Math.max(1, int(mark.count, 1)), 0);
  const grossSavedFromMarks = (marks) => marksArray(marks).reduce((sum, mark) => sum + (Number(mark.paid) || 0), 0);
  const firstBoxAllocation = (m) => {
    const marks = marksArray(m && m.marks);
    if (!marks.length) return 0;
    const weekly = Math.max(0, int(marks[0].weekly_amount, Math.max(5, int(m && m.weekly_amount, 5))));
    return Math.min(grossSavedFromMarks(marks), weekly);
  };
  const netSavingsFromMarks = (marks, weeklyAmount = 5) => {
    const rows = marksArray(marks);
    const gross = grossSavedFromMarks(rows);
    if (!rows.length) return gross;
    const firstWeekly = Math.max(0, int(rows[0].weekly_amount, Math.max(5, int(weeklyAmount, 5))));
    return Math.max(0, gross - Math.min(gross, firstWeekly));
  };
  const totalSaved = (m) => Math.max(0, grossSavedFromMarks(m && m.marks) - firstBoxAllocation(m));
  let smsRelayState = {};
  let smsRelayListenerAttached = false;
  let smsHistoryListenerAttached = false;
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
  function confirmAction(title, message, confirmLabel = 'Confirm') {
    return new Promise(resolve => {
      if (actionConfirmResolver) {
        const previous = actionConfirmResolver;
        actionConfirmResolver = null;
        if ($('actionConfirmDialog').open) $('actionConfirmDialog').close();
        previous(false);
      }
      actionConfirmResolver = resolve;
      $('actionConfirmTitle').textContent = title || 'Confirm this action';
      $('actionConfirmMessage').textContent = message || 'Please review the details before continuing.';
      $('actionConfirmProceed').textContent = confirmLabel;
      $('actionConfirmDialog').showModal();
    });
  }
  function finishActionConfirmation(accepted) {
    if ($('actionConfirmDialog').open) $('actionConfirmDialog').close();
    const resolve = actionConfirmResolver;
    actionConfirmResolver = null;
    if (resolve) resolve(!!accepted);
  }
  function fillAdminProfileForm() {
    if (!currentAdmin) return;
    $('profileName').value = currentAdmin.name || '';
    $('profileEmail').value = currentAdmin.email || '';
    $('profileCurrentPassword').value = '';
    $('profileNewPassword').value = '';
    $('profileConfirmPassword').value = '';
    clearFeedback('profileFormMsg');
  }
  function showPage(name) {
    document.querySelectorAll('.admin-page').forEach(page => page.classList.toggle('hidden', page.id !== 'page-' + name));
    document.querySelectorAll('.admin-nav button').forEach(button => button.classList.toggle('active', button.dataset.page === name));
    hideGlobalMessage();
    window.scrollTo({top:0, behavior:'smooth'});
    if (name === 'sms') { updateSmsRecipientCount(); loadSmsHistory(); loadSmsBalance(); }
    if (name === 'admins') loadAdmins();
    if (name === 'profile') fillAdminProfileForm();
    if (name === 'collectors') renderCollectorsReport();
    if (name === 'advances') renderAdvancesPage();
  }
  function mapMember(key, raw) {
    const record = raw && typeof raw === 'object' ? raw : {};
    const rawGroupIds = record.group_member_ids;
    const groupMemberIds = Array.isArray(rawGroupIds) ? rawGroupIds : (rawGroupIds && typeof rawGroupIds === 'object' ? Object.values(rawGroupIds) : []);
    return { ...record, firebaseKey: String(key), id: String(record.id || key), group_id: String(record.group_id || ''), group_member_ids: groupMemberIds.map(value => String(value).trim()).filter(Boolean), name: String(record.name || ''), phone: String(record.phone || ''), cycle: String(record.cycle || 'january').toLowerCase(), weekly_amount: Math.max(5, int(record.weekly_amount, 5)), marks: marksArray(record.marks), loans: Array.isArray(record.loans) ? record.loans.filter(Boolean) : (record.loans && typeof record.loans === 'object' ? Object.values(record.loans).filter(Boolean) : []) };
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
    try {
      const cycleSnapshot = await db.ref('settings/custom_cycles').once('value');
      cycleSettings = cycleSnapshot.val() || {};
      window.LGSE_CYCLE_SETTINGS = cycleSettings;
    } catch (error) { console.warn('[LGSE] Cycle settings could not be loaded; using the built-in month start dates.', error); cycleSettings = {}; window.LGSE_CYCLE_SETTINGS = {}; }
    const sequenceSnapshot = await db.ref('settings/next_member_id').once('value');
    nextMemberSequence = Math.max(0, int(sequenceSnapshot.val(), 0));
    populateCycleOptions();
    if ($('cycleManagerDialog').open) {
      const selected = populateCycleManagerMonths($('cycleMonthSelect').value);
      if (selected) renderCycleManager();
    }
    renderOverview(); renderDirectory(); renderRecentMembers(); fillMemberSelects(); updateMemberIdPreview(); renderAdvancesPage();
    if ($('page-collectors') && !$('collectorFromDate').value && !$('collectorToDate').value) { const today = todayDisplay(); $('collectorFromDate').value = today; $('collectorToDate').value = today; }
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
  async function saveAdminProfile(event) {
    event.preventDefault();
    clearFeedback('profileFormMsg');
    const button = $('saveProfileBtn');
    button.disabled = true;
    try {
      const user = auth && auth.currentUser;
      if (!user || !currentAdmin) throw new Error('Your administrator session has expired. Sign in again.');
      const name = $('profileName').value.trim();
      const email = $('profileEmail').value.trim().toLowerCase();
      const currentPassword = $('profileCurrentPassword').value;
      const newPassword = $('profileNewPassword').value;
      const confirmPassword = $('profileConfirmPassword').value;
      if (name.length < 2) throw new Error('Enter your full name.');
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
      if (newPassword && newPassword.length < 8) throw new Error('Use a new password with at least 8 characters.');
      if (newPassword !== confirmPassword) throw new Error('The new passwords do not match.');
      const emailChanged = email !== String(user.email || '').toLowerCase();
      const passwordChanged = !!newPassword;
      if ((emailChanged || passwordChanged) && !currentPassword) throw new Error('Enter your current password to change your email or password.');
      if (emailChanged || passwordChanged) {
        const details = [];
        if (emailChanged) details.push('change your sign-in email to ' + email);
        if (passwordChanged) details.push('change your sign-in password');
        const approved = await confirmAction('Confirm account security changes', 'You are about to ' + details.join(' and ') + '. You will use the updated sign-in details next time. Continue?', 'Save account changes');
        if (!approved) return;
        const credential = firebase.auth.EmailAuthProvider.credential(user.email, currentPassword);
        await user.reauthenticateWithCredential(credential);
      }
      if (passwordChanged) await user.updatePassword(newPassword);
      if (emailChanged) await user.updateEmail(email);
      await user.updateProfile({ displayName: name });
      await db.ref('users/' + user.uid).update({ name, email: user.email || email, updated_at: Date.now() });
      currentAdmin.name = name;
      currentAdmin.email = user.email || email;
      currentAdmin.profile = { ...(currentAdmin.profile || {}), name, email: user.email || email };
      $('sessionWho').textContent = name;
      $('welcomeName').textContent = name.split(/\s+/)[0];
      $('profileEmail').value = currentAdmin.email;
      $('profileCurrentPassword').value = '';
      $('profileNewPassword').value = '';
      $('profileConfirmPassword').value = '';
      setFeedback('profileFormMsg', 'Your administrator profile has been updated successfully.' + (passwordChanged ? ' Your new password is now active.' : ''), 'ok');
      await loadAdmins();
    } catch (error) {
      setFeedback('profileFormMsg', friendlyAuthError(error), 'error');
    } finally {
      button.disabled = false;
    }
  }

  function renderSmsRelayStatus() {
    const statusLabel = $('smsStatusLabel');
    const balanceNode = $('smsCreditBalance');
    const statusNode = $('smsCreditStatus');
    if (!statusLabel || !balanceNode || !statusNode) return;

    const relayStatus = smsRelayState.status || {};
    const lastSeen = Number(relayStatus.last_seen || 0);
    const relayOnline = lastSeen > 0 && Date.now() - lastSeen < 45000;
    statusLabel.textContent = relayOnline ? 'App relay online' : 'Waiting for LGSE app';

    const balance = smsRelayState.arkesel_balance || {};
    const balanceValue = Number(balance.value);
    if (balance.value !== undefined && Number.isFinite(balanceValue) && balanceValue >= 0) {
      balanceNode.textContent = 'GH₵ ' + balanceValue.toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const updatedAt = Number(balance.updated_at || 0);
      statusNode.textContent = (updatedAt ? 'Last checked by LGSE app: ' + new Date(updatedAt).toLocaleString('en-GB') : 'Last balance received from LGSE app') + (relayOnline ? '' : ' · LGSE app currently offline; queued SMS will wait.');
    } else {
      balanceNode.textContent = 'Not available yet';
      statusNode.textContent = relayOnline
        ? 'The app relay is online. The balance will appear after the app checks Arkesel.'
        : 'Open the LGSE app, sign in as admin and keep it online to send queued SMS and refresh the balance.';
    }
  }

  function watchSmsRelay() {
    if (!db || smsRelayListenerAttached) return;
    smsRelayListenerAttached = true;
    db.ref('sms_relay').on('value', snapshot => {
      smsRelayState = snapshot.val() || {};
      renderSmsRelayStatus();
    }, error => {
      console.warn('[LGSE] SMS relay status unavailable:', error);
      const statusLabel = $('smsStatusLabel');
      if (statusLabel) statusLabel.textContent = 'App relay status unavailable';
    });
  }

  function renderSmsHistoryEntries(raw) {
    const node = $('smsHistory');
    if (!node) return;
    const entries = Object.values(raw || {}).sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0)).slice(0, 8);
    node.innerHTML = '';
    if (!entries.length) { node.innerHTML = '<span class="muted-note">No website SMS requests yet.</span>'; return; }
    const labels = { pending: 'Waiting for LGSE app', processing: 'Sending through Arkesel', sent: 'Accepted by Arkesel', failed: 'Failed — check LGSE app' };
    for (const entry of entries) {
      const row = document.createElement('div'); row.className = 'sms-history-item';
      const date = entry.created_at ? new Date(entry.created_at).toLocaleString('en-GB') : 'Recent';
      const phone = String(entry.phone || '');
      const maskedPhone = phone.length > 4 ? '•••• ' + phone.slice(-4) : 'Recipient';
      row.innerHTML = '<span><b>' + esc(maskedPhone) + '</b><small>' + esc(date) + ' · ' + esc(String(entry.message || '').slice(0, 52)) + '</small></span><span>' + esc(labels[String(entry.status || 'pending')] || entry.status || 'Pending') + '</span>';
      node.appendChild(row);
    }
  }

  function watchSmsHistory() {
    if (!db || smsHistoryListenerAttached) return;
    smsHistoryListenerAttached = true;
    db.ref('sms_queue').orderByChild('created_at').limitToLast(8).on('value', snapshot => {
      renderSmsHistoryEntries(snapshot.val() || {});
    }, error => {
      console.warn('[LGSE] SMS queue history unavailable:', error);
      const node = $('smsHistory');
      if (node) node.innerHTML = '<span class="muted-note">Could not load SMS queue. Check Firebase database rules and administrator access.</span>';
    });
  }

  async function startWorkspace(user) {
    try {
      currentAdmin = await fetchAdminProfile(user);
      $('authview').classList.add('hidden'); $('adminApp').classList.remove('hidden'); $('sessionPill').classList.remove('hidden');
      $('sessionWho').textContent = currentAdmin.name; $('welcomeName').textContent = currentAdmin.name.split(/\s+/)[0];
      fillAdminProfileForm();
      await fetchMemberRecords();
      await loadAdmins();
      watchSmsRelay();
      watchSmsHistory();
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
  $('weekCyclesBtn').addEventListener('click', openCycleManager);
  $('actionConfirmCancel').addEventListener('click', () => finishActionConfirmation(false));
  $('actionConfirmProceed').addEventListener('click', () => finishActionConfirmation(true));
  $('actionConfirmDialog').addEventListener('cancel', event => { event.preventDefault(); finishActionConfirmation(false); });
  $('markResultClose').addEventListener('click', () => $('markResultDialog').close());
  $('markResultBackToMembers').addEventListener('click', () => { $('markResultDialog').close(); showPage('members'); });
  $('profileForm').addEventListener('submit', saveAdminProfile);
  $('resetProfileBtn').addEventListener('click', fillAdminProfileForm);
  $('closeCycleManager').addEventListener('click', () => $('cycleManagerDialog').close());
  $('cycleMonthSelect').addEventListener('change', renderCycleManager);
  $('showUnusedCycleMonths').addEventListener('change', () => {
    populateCycleManagerMonths($('cycleMonthSelect').value);
    renderCycleManager();
  });
  $('saveCycleStartDate').addEventListener('click', saveCycleStartDate);
  attachDateInputFormatting($('cycleStartDate'));
  $('newAdvanceBtn').addEventListener('click', () => openAdvanceDialog());
  $('closeAdvanceDialog').addEventListener('click', () => $('advanceDialog').close());
  $('advanceMemberSelect').addEventListener('change', () => {
    const selected = selectedAdvanceMember();
    $('advanceMemberSearch').value = selected ? selected.name + ' · ' + advanceMemberIdentity(selected) : '';
    selectedAdvanceGuarantorKeys.clear(); $('advanceGuarantorSearch').value = ''; renderAdvanceDialog();
  });
  $('advanceMemberSearch').addEventListener('input', () => renderAdvanceMemberSearch($('advanceMemberSearch').value));
  $('advanceMemberSearch').addEventListener('focus', () => {
    const selected = selectedAdvanceMember();
    const selectedLabel = selected ? selected.name + ' · ' + advanceMemberIdentity(selected) : '';
    if ($('advanceMemberSearch').value === selectedLabel) $('advanceMemberSearch').select();
    else renderAdvanceMemberSearch($('advanceMemberSearch').value);
  });
  $('advanceAmount').addEventListener('input', renderAdvanceGuarantors);
  $('advanceGuarantorSearch').addEventListener('input', renderAdvanceGuarantors);
  $('issueAdvanceBtn').addEventListener('click', issueMemberAdvance);
  $('recordAdvanceRepayment').addEventListener('click', recordAdvanceRepayment);
  $('refreshBtn').addEventListener('click', async () => { $('refreshBtn').disabled = true; try { await fetchMemberRecords(); globalMessage('Member data refreshed from Firebase.'); } catch (error) { globalMessage('Could not refresh member data: ' + error.message, 'error'); } finally { $('refreshBtn').disabled = false; } });

  function populateCycleOptions() {
    const cycleFilter = $('cycleFilter');
    const smsAudience = $('smsAudience');
    const newCycle = $('newCycle');
    const currentFilter = cycleFilter.value || 'all';
    const currentAudience = smsAudience.value || 'all';
    const currentNewCycle = newCycle.value || 'december';
    const registeredSet = new Set(members.map(member => String(member.cycle || '').toLowerCase()).filter(Boolean));
    // Keep browsing and SMS filters focused on cycles that actually have members.
    // Registration still offers all twelve months so a new cycle can be started
    // whenever the enterprise begins accepting members in another month.
    const registeredCycles = [
      ...MONTHS.filter(month => registeredSet.has(month)),
      ...[...registeredSet].filter(cycle => !MONTHS.includes(cycle)).sort()
    ];
    const availableCycles = [...new Set([...MONTHS, ...members.map(member => member.cycle).filter(Boolean)])];
    const usedOptions = registeredCycles.map(cycle => ({ value:cycle, label:monthLabel(cycle) }));
    const availableOptions = availableCycles.map(cycle => ({ value:cycle, label:monthLabel(cycle) }));
    cycleFilter.innerHTML = '<option value="all">All cycles</option>' + usedOptions.map(item => '<option value="' + esc(item.value) + '">' + esc(item.label) + ' cycle</option>').join('');
    smsAudience.innerHTML = '<option value="all">All members with a valid phone</option>' + usedOptions.map(item => '<option value="' + esc(item.value) + '">' + esc(item.label) + ' cycle members</option>').join('') + '<option value="single">One member</option>';
    newCycle.innerHTML = availableOptions.map(item => '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>').join('');
    cycleFilter.value = registeredCycles.includes(currentFilter) ? currentFilter : 'all';
    smsAudience.value = currentAudience === 'single' || currentAudience === 'all' || registeredCycles.includes(currentAudience) ? currentAudience : 'all';
    newCycle.value = availableCycles.includes(currentNewCycle) ? currentNewCycle : 'december';
  }

  function renderOverview() {
    $('metricMembers').textContent = members.length.toLocaleString();
    $('metricSavings').textContent = money(members.reduce((sum,m) => sum + totalSaved(m), 0));
    $('metricBoxes').textContent = members.reduce((sum,m) => sum + totalBoxes(m), 0).toLocaleString();
    renderSmsRelayStatus();
  }
  function renderRecentMembers() {
    const container = $('recentMembers'); container.innerHTML = '';
    const recent = members.slice().reverse().slice(0,5);
    if (!recent.length) { container.innerHTML = '<span class="muted-note">No member records yet.</span>'; return; }
    for (const member of recent) {
      const row = document.createElement('div'); row.className = 'recent-item';
      const memberIds = [member.id, ...(member.group_member_ids || [])].join(', ');
      const groupLabel = member.group_id ? 'Group ' + member.group_id + ' · IDs ' + memberIds : 'ID ' + member.id;
      row.innerHTML = '<span class="mini-avatar">' + esc(initials(member.name)) + '</span><span><b>' + esc(member.name) + '</b><small>' + esc(groupLabel) + ' · ' + esc(member.cycle) + ' cycle</small></span>';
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
      const allMemberIds = [String(member.id || ''), ...(member.group_member_ids || []).map(value => String(value)), String(member.group_id || '')].map(value => value.trim().toLowerCase());
      const idMatch = !idQuery || allMemberIds.includes(idQuery);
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
      const memberIds = [member.id, ...(member.group_member_ids || [])].join(', ');
      const identityLine = member.group_id ? 'Group ' + member.group_id + ' · IDs ' + memberIds : 'ID ' + member.id;
      card.innerHTML = '<span class="mini-avatar">' + esc(initials(member.name)) + '</span><span class="member-card-info"><b>' + esc(member.name) + '</b><small>' + esc(identityLine) + ' · ' + esc(member.phone || 'No phone') + '</small></span><span class="member-total">' + esc(money(totalSaved(member))) + '<small>' + totalBoxes(member) + ' boxes</small></span>';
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
    $('markDate').value = todayDisplay();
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
      const loanRows = Array.isArray(working.loans) ? working.loans : (working.loans && typeof working.loans === 'object' ? Object.values(working.loans) : []);
      working.loans = loanRows.filter(Boolean).map(loan => {
        const clean = { ...loan };
        delete clean.interest_weeks;
        delete clean.total_interest_paid;
        return clean;
      });
      working.last_updated = Math.floor(Date.now() / 1000);
      working.updated_by = currentAdmin ? currentAdmin.name : 'Admin';
      working.version = Math.max(0, int(working.version, 0)) + 1;
      return working;
    }, undefined, false);
    if (!result.committed) throw new Error(abortReason || actionLabel + ' was not committed. Refresh the record and try again.');
    await fetchMemberRecords();
    const refreshed = members.find(item => item.firebaseKey === memberId);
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
      if (!await confirmAction('Undo last contribution', confirmText, 'Undo marking')) return;
      $('detailUndoBtn').disabled = true;
      let removed = null;
      const updated = await transactMemberSafely(member, record => {
        const marks = marksArray(record.marks);
        if (!marks.length) return undefined;
        removed = marks.pop();
        record.marks = marks;
        record.total_contribution = netSavingsFromMarks(marks, record.weekly_amount);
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
      const editApproved = await confirmAction('Confirm member profile changes', 'Save these profile changes for ' + member.name + '? New name: ' + name + '. Weekly contribution: ' + money(weekly) + '. Cycle: ' + monthLabel(cycle) + '. Registration date: ' + formatDateForDisplay(registrationDate) + '.', 'Save member changes');
      if (!editApproved) return;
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
    const highest = members.reduce((max,member) => Math.max(max, int(member.id,0), ...(member.group_member_ids || []).map(value => int(value,0))),0);
    const fromSequence = nextMemberSequence > 0 ? nextMemberSequence - 1 : 0;
    $('newMemberId').value = String(Math.max(highest + 1, fromSequence));
    if ($('newGroupCardCheck').checked) $('newGroupId').value = 'GRP-' + $('newMemberId').value;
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
  function formatDateForDisplay(dateValue) {
    // Older records may already contain a DMY string; normalize either
    // accepted representation before formatting so legacy dates stay visible.
    const isoDate = isValidDateString(dateValue) ? String(dateValue) : parseDisplayDateToISO(dateValue);
    if (!isValidDateString(isoDate)) return '';
    return isoDate.slice(8, 10) + '/' + isoDate.slice(5, 7) + '/' + isoDate.slice(0, 4);
  }
  function parseDisplayDateToISO(value) {
    const input = String(value || '').trim();
    if (!input) return '';
    // Accept DD/MM/YYYY, eight digits typed without separators, or ISO pasted from legacy records.
    // Only an eight-character digit string is compact DMY input. Do not
    // strip hyphens first: YYYY-MM-DD legacy values also contain eight digits.
    if (/^\d{8}$/.test(input)) return parseDisplayDateToISO(input.slice(0,2) + '/' + input.slice(2,4) + '/' + input.slice(4));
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
  function todayDisplay() { return formatDateForDisplay(todayLocalDate()); }
  function attachDateInputFormatting(input) {
    if (!input || input.dataset.dmyBound === '1') return;
    input.dataset.dmyBound = '1';
    // Never insert or move separators during typing. That was causing the
    // caret to jump into the month/year when a member edited the day.
    input.addEventListener('input', () => {
      const raw = input.value;
      const caret = input.selectionStart == null ? raw.length : input.selectionStart;
      const safe = raw.replace(/[^0-9/\-]/g, '').slice(0, 10);
      if (safe !== raw) {
        const safeCaret = raw.slice(0, caret).replace(/[^0-9/\-]/g, '').length;
        input.value = safe;
        try { input.setSelectionRange(safeCaret, safeCaret); } catch (_) {}
      }
    });
    const tidy = () => {
      const raw = input.value.trim();
      const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (iso) { input.value = iso[3] + '/' + iso[2] + '/' + iso[1]; return; }
      const digits = raw.replace(/\D/g, '');
      if (digits.length === 8 && !raw.includes('/')) input.value = digits.slice(0,2) + '/' + digits.slice(2,4) + '/' + digits.slice(4,8);
      else {
        const dmy = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (dmy) input.value = dmy[1].padStart(2,'0') + '/' + dmy[2].padStart(2,'0') + '/' + dmy[3];
      }
    };
    input.addEventListener('blur', tidy);
    input.addEventListener('paste', () => window.setTimeout(tidy, 0));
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
  function addGroupMemberIdRow(value = '') {
    const rows = $('groupMemberIdRows');
    const row = document.createElement('div');
    row.className = 'group-member-id-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 32;
    input.autocomplete = 'off';
    input.placeholder = 'Enter another member ID';
    input.value = value;
    input.setAttribute('aria-label', 'Additional member ID');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'admin-quiet compact-action';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => row.remove());
    row.append(input, remove);
    rows.appendChild(row);
    input.focus();
  }
  function getGroupMemberIdsFromForm() {
    return [...$('groupMemberIdRows').querySelectorAll('input')].map(input => input.value.trim());
  }
  function resetRegistrationForm() {
    $('memberForm').reset();
    registrationSaved = false;
    $('newGroupCardFields').classList.add('hidden');
    $('newGroupId').value = '';
    $('groupMemberIdRows').innerHTML = '';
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
    updateMemberIdPreview();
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
  attachDateInputFormatting($('collectorFromDate'));
  attachDateInputFormatting($('collectorToDate'));
  if ($('markDate') && !$('markDate').value) $('markDate').value = todayDisplay();
  if ($('newRegistrationDate') && !$('newRegistrationDate').value) $('newRegistrationDate').value = todayDisplay();
  if ($('collectorFromDate') && !$('collectorFromDate').value) $('collectorFromDate').value = todayDisplay();
  if ($('collectorToDate') && !$('collectorToDate').value) $('collectorToDate').value = todayDisplay();
  $('skipMemberPhoneBtn').addEventListener('click', () => {
    const phone = $('newMemberPhone');
    const skipping = $('skipMemberPhoneBtn').dataset.skipped !== 'true';
    if (skipping) phone.value = '';
    phone.disabled = skipping;
    $('skipMemberPhoneBtn').dataset.skipped = skipping ? 'true' : 'false';
    $('skipMemberPhoneBtn').textContent = skipping ? 'Add phone number' : 'Skip phone number';
    $('skipMemberPhoneBtn').setAttribute('aria-pressed', skipping ? 'true' : 'false');
  });
  $('newGroupCardCheck').addEventListener('change', () => {
    const enabled = $('newGroupCardCheck').checked;
    $('newGroupCardFields').classList.toggle('hidden', !enabled);
    $('newGroupId').value = enabled ? 'GRP-' + $('newMemberId').value : '';
    if (!enabled) $('groupMemberIdRows').innerHTML = '';
  });
  $('addGroupMemberIdBtn').addEventListener('click', () => addGroupMemberIdRow());
  $('registrationResultCreateAnother').addEventListener('click', () => {
    $('registrationResultDialog').close();
    registrationSaved = false;
    resetRegistrationForm();
    $('createMemberBtn').disabled = false;
    $('createMemberBtn').textContent = 'Save member record';
    clearFeedback('memberFormMsg');
    $('newMemberName').focus();
    window.scrollTo({top:0, behavior:'smooth'});
  });
  $('registrationResultClose').addEventListener('click', () => {
    $('registrationResultDialog').close();
    resetRegistrationForm();
    registrationSaved = false;
    showPage('members');
  });
  $('registrationResultDialog').addEventListener('cancel', event => event.preventDefault());
  $('newWeeklyAmount').addEventListener('input', updateFirstContributionHint);
  $('newFirstContribution').addEventListener('input', updateFirstContributionHint);

  $('memberForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (registrationSaved) return;
    clearFeedback('memberFormMsg'); $('createMemberBtn').disabled = true;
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

      const isGroupCard = $('newGroupCardCheck').checked;
      const additionalGroupIds = isGroupCard ? getGroupMemberIdsFromForm() : [];
      if (isGroupCard && additionalGroupIds.length === 0) throw new Error('Add at least one additional ID number, or turn off Group Card.');
      if (isGroupCard && additionalGroupIds.some(value => !value)) throw new Error('Complete every additional ID field or remove the empty row.');
      const idPattern = /^[A-Za-z0-9_-]{1,32}$/;
      const usedIds = new Set(members.flatMap(member => [String(member.id || ''), String(member.group_id || ''), ...(member.group_member_ids || []).map(value => String(value))]).map(value => value.trim().toLowerCase()).filter(Boolean));
      const groupIdSet = new Set();
      for (const groupMemberId of additionalGroupIds) {
        const normalizedId = groupMemberId.toLowerCase();
        if (!idPattern.test(groupMemberId)) throw new Error('Each additional ID must use 1–32 letters, numbers, hyphens or underscores.');
        if (usedIds.has(normalizedId) || groupIdSet.has(normalizedId)) throw new Error('Member ID ' + groupMemberId + ' is already used or has been entered more than once.');
        groupIdSet.add(normalizedId);
      }

      const highest = members.reduce((max,member) => Math.max(max, int(member.id,0), ...(member.group_member_ids || []).map(value => int(value,0))),0);
      const sequenceRef = db.ref('settings/next_member_id');
      const sequenceResult = await sequenceRef.transaction(current => Math.max(int(current, highest + 1), highest + 1) + 1);
      if (!sequenceResult.committed) throw new Error('Could not allocate a new member ID. Refresh and try again.');
      const nextId = Number(sequenceResult.snapshot.val()) - 1;
      nextMemberSequence = Number(sequenceResult.snapshot.val());
      if (groupIdSet.has(String(nextId).toLowerCase())) throw new Error('The new primary ID conflicts with an additional group ID. Remove that duplicate ID and try again.');
      const groupId = isGroupCard ? 'GRP-' + nextId : '';
      if (isGroupCard && (groupIdSet.has(groupId.toLowerCase()) || usedIds.has(groupId.toLowerCase()))) throw new Error('The generated Group ID is already in use or duplicates an entered member ID. Refresh the member list and try again.');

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
        group_id: groupId,
        group_member_ids: additionalGroupIds,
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
        group_id: groupId,
        group_member_ids: additionalGroupIds,
        name,
        phone,
        cycle: $('newCycle').value,
        weekly_amount: weekly,
        total_contribution: netSavingsFromMarks(firstMarks, weekly),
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
      registrationSaved = true;
      let refreshWarning = '';
      try { await fetchMemberRecords(); }
      catch (refreshError) { refreshWarning = ' The record was saved, but the member list could not refresh: ' + refreshError.message; }

      let completion = 'Member ' + name + ' was registered successfully. Assigned member ID: ' + nextId + '.';
      if (isGroupCard) completion += ' Group ID: ' + groupId + '. Linked IDs: ' + [String(nextId), ...additionalGroupIds].join(', ') + '.';
      let feedbackKind = 'ok';
      if (smsAction === 'none') {
        completion += ' No SMS was sent (Do not send SMS selected).';
      } else if (!phone) {
        completion += ' SMS was skipped because no phone number was provided.';
      } else {
        const welcomeMessage = 'Dear ' + name + ', welcome to Liberty Gad Susu Enterprise. Your member ID is ' + nextId + (isGroupCard ? ' (Group ' + groupId + '; linked IDs: ' + [String(nextId), ...additionalGroupIds].join(', ') + ')' : '') + '. Your agreed weekly contribution is GHS ' + weekly + '. Registration date: ' + formatDateForDisplay(registrationDate) + '. Thank you.';
        try {
          const outcome = await runSmsAction(smsAction, phone, welcomeMessage, 'Member registration');
          if (outcome === 'cancelled') completion += ' SMS preview was cancelled; no SMS was sent.';
          else completion += outcome === 'queued' ? ' Registration SMS queued. Keep the LGSE app open and online; it will send through Arkesel.' : ' SMS was not queued.';
        } catch (smsError) {
          completion += ' The member was saved, but the SMS request failed: ' + smsError.message;
          feedbackKind = 'warn';
        }
      }
      completion += refreshWarning;
      setFeedback('memberFormMsg', completion, feedbackKind);
      $('memberFormMsg').scrollIntoView({behavior:'smooth',block:'nearest'});
      $('createMemberBtn').disabled = true;
      $('createMemberBtn').textContent = 'Registration saved';
      $('registrationResultSummary').textContent = completion;
      $('registrationResultDialog').showModal();
    } catch (error) {
      setFeedback('memberFormMsg', error.message || 'Could not register member.', 'error');
    } finally {
      if (!registrationSaved) {
        $('createMemberBtn').disabled = false;
        $('createMemberBtn').textContent = 'Save member record';
        updateMemberIdPreview();
      }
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
      recordToKeep.total_contribution = netSavingsFromMarks(recordToKeep.marks, recordToKeep.weekly_amount);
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
      const markDisplayDate = dateText ? formatDateForDisplay(dateText) : todayDisplay();
      const markConfirmed = await confirmAction(
        'Confirm contribution marking',
        'Member: ' + currentMember.name + ' (ID ' + currentMember.id + ')\nBoxes: ' + weeks + '\nFull contribution: ' + money(expectedFullAmount) + '\nMoMo received: ' + money(momoAmountInput) + '\nPhysical cash: ' + money(expectedFullAmount - momoAmountInput) + '\nPayment date: ' + markDisplayDate + '\n\nSave this contribution to the member record?',
        'Save contribution'
      );
      if (!markConfirmed) return;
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
        workingRecord.total_contribution = netSavingsFromMarks(marks, workingRecord.weekly_amount);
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
      $('markDate').value = todayDisplay();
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
        const message = buildContributionSms(currentMember, weeks, actualPaid, markDisplayDate);
        try {
          const outcome = await runSmsAction(smsAction, phone, message, 'Contribution payment confirmation');
          if (outcome === 'cancelled') completion += ' SMS preview was cancelled; no SMS was sent. The contribution remains recorded.';
          else completion += outcome === 'queued' ? ' Contribution SMS queued. Keep the LGSE app open and online; it will send through Arkesel.' : ' SMS was not queued.';
        } catch (smsError) {
          completion += ' The contribution was saved, but the SMS request failed: ' + smsError.message;
          feedbackKind = 'warn';
        }
      }
      setFeedback('markFormMsg', completion, feedbackKind);
      $('markResultSummary').textContent = completion;
      $('markResultDialog').showModal();
    } catch (error) {
      setFeedback('markFormMsg', error.message || 'Could not save contribution.', 'error');
    } finally {
      $('saveMarkBtn').disabled = currentMember ? totalBoxes(currentMember) >= BOX_COUNT : false;
    }
  });

  function buildContributionSms(member, count, amount, contributionDate) {
    const boxesAfter = totalBoxes(member);
    const savingsAfter = totalSaved(member);
    const currentWeek = currentCycleWeek(member.cycle);
    const difference = boxesAfter - currentWeek;
    let positionText;
    if (currentWeek <= 0) positionText = 'waiting for the cycle to start';
    else if (difference > 0) positionText = difference + ' week' + (difference === 1 ? '' : 's') + ' ahead of the current week ' + currentWeek;
    else if (difference < 0) positionText = Math.abs(difference) + ' week' + (difference === -1 ? '' : 's') + ' behind the current week ' + currentWeek;
    else positionText = 'on track with the current week ' + currentWeek;
    const paidDate = String(contributionDate || todayDisplay());
    return 'Hi ' + member.name + ', you have contributed GH₵ ' + Number(amount || count * member.weekly_amount).toLocaleString('en-GH') + '. Total savings is GH₵ ' + savingsAfter.toLocaleString('en-GH') + '. You are ' + positionText + '. Contribution date: ' + paidDate + '. Thank you!';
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
  async function queueSmsRequest(recipients, message) {
    if (!db || !currentAdmin || !currentAdmin.uid) throw new Error('Sign in again before requesting SMS delivery.');
    const cleanMessage = String(message || '').trim();
    if (!cleanMessage || cleanMessage.length > 1000) throw new Error('SMS message must contain 1 to 1,000 characters.');
    const uniqueRecipients = [...new Set((recipients || []).map(normalizePhone).filter(Boolean))];
    if (!uniqueRecipients.length) throw new Error('There are no valid Ghanaian phone numbers to send to.');
    if (uniqueRecipients.length > 100) throw new Error('Send to no more than 100 recipients per request.');

    const queueRef = db.ref('sms_queue');
    const updates = {};
    for (const phone of uniqueRecipients) {
      const key = queueRef.push().key;
      updates[key] = {
        phone,
        message: cleanMessage,
        status: 'pending',
        created_at: Date.now(),
        created_by_uid: currentAdmin.uid,
        created_by_name: currentAdmin.name || currentAdmin.email || 'LGSE Admin',
        source: 'website',
        attempts: 0
      };
    }
    try {
      await queueRef.update(updates);
    } catch (error) {
      const code = String(error && (error.code || error.message) || '').toLowerCase();
      if (code.includes('permission')) {
        throw new Error('Firebase has not been updated with the SMS queue security rules yet. Run: firebase deploy --only database');
      }
      throw new Error('Could not add SMS to the delivery queue. Check your internet connection and Firebase database rules. ' + (error && error.message ? error.message : ''));
    }
    return { success: true, queued: true, recipientCount: uniqueRecipients.length };
  }

  async function sendSmsRequest(recipients, message) {
    return queueSmsRequest(recipients, message);
  }

  async function loadSmsBalance() {
    const balanceNode = $('smsCreditBalance');
    const statusNode = $('smsCreditStatus');
    if (!balanceNode || !statusNode) return;
    balanceNode.textContent = 'Checking saved balance…';
    statusNode.textContent = 'Reading the latest balance reported by the LGSE app';
    try {
      const snapshot = await db.ref('sms_relay').once('value');
      smsRelayState = snapshot.val() || {};
      renderSmsRelayStatus();
    } catch (error) {
      balanceNode.textContent = 'Unavailable';
      statusNode.textContent = 'Could not read the app-reported balance. ' + (error.message || '');
    }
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
    return response.success ? 'queued' : 'failed';
  }

  function fillMemberSelects() {
    const select = $('smsSingleMember'); const oldValue = select.value; select.innerHTML = '';
    const valid = members.filter(member => normalizePhone(member.phone));
    for (const member of valid) {
      const option = document.createElement('option');
      option.value = member.firebaseKey;
      const identity = member.group_id ? 'Group ' + member.group_id + ' · IDs ' + [member.id, ...(member.group_member_ids || [])].join(', ') : 'ID ' + member.id;
      option.textContent = member.name + ' · ' + identity + ' · ' + member.phone;
      select.appendChild(option);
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
  $('refreshSmsBalanceBtn').addEventListener('click', loadSmsBalance);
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
      const confirmed = await confirmAction('Confirm SMS delivery', 'Send this SMS to ' + recipients.length + ' recipient(s)? Arkesel charges may apply. Please make sure the message and audience are correct.', 'Send SMS');
      if (!confirmed) return;
      const data = await sendSmsRequest(recipients, message);
      setFeedback('smsFormMsg', 'Queued ' + (data.recipientCount || recipients.length) + ' SMS message(s). Keep the LGSE app open and connected to the internet; it will send them through Arkesel automatically.');
      $('smsConfirm').checked = false; await loadSmsHistory();
    } catch (error) { setFeedback('smsFormMsg', error.message || 'Could not send SMS.', 'error'); }
    finally { $('sendSmsBtn').disabled = false; }
  });
  async function loadSmsHistory() {
    const node = $('smsHistory');
    if (!node) return;
    try {
      const snap = await db.ref('sms_queue').orderByChild('created_at').limitToLast(8).once('value');
      renderSmsHistoryEntries(snap.val() || {});
    } catch (_) {
      node.innerHTML = '<span class="muted-note">Could not load SMS queue. Check Firebase database rules and administrator access.</span>';
    }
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
    const fromInput = $('collectorFromDate').value || '';
    const toInput = $('collectorToDate').value || '';
    const from = fromInput ? parseDisplayDateToISO(fromInput) : '';
    const to = toInput ? parseDisplayDateToISO(toInput) : '';
    if (fromInput && !from) { $('collectorReportMessage').textContent = 'Enter the From date as DD/MM/YYYY.'; return; }
    if (toInput && !to) { $('collectorReportMessage').textContent = 'Enter the To date as DD/MM/YYYY.'; return; }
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

  // ---------------------------
  // Shared month / week cycles
  // ---------------------------
  function dateToIsoFromTimestamp(timestamp) {
    if (!timestamp) return '';
    const d = new Date(Number(timestamp) * 1000);
    return [d.getUTCFullYear(), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0')].join('-');
  }
  function dateToDMYFromTimestamp(timestamp) {
    const iso = dateToIsoFromTimestamp(timestamp);
    return iso ? formatDateForDisplay(iso) : '—';
  }
  function isoToUtcTimestamp(iso) {
    if (!isValidDateString(iso)) return 0;
    const [year, month, day] = iso.split('-').map(Number);
    return Math.floor(Date.UTC(year, month - 1, day) / 1000);
  }
  function firstSaturdayUTC(year, monthNumber) {
    for (let day = 1; day <= 7; day++) {
      const date = new Date(Date.UTC(year, monthNumber - 1, day));
      if (date.getUTCDay() === 6) return Math.floor(date.getTime() / 1000);
    }
    return 0;
  }
  function cycleStartForMonth(month, nowSec = Math.floor(Date.now() / 1000)) {
    const stored = cycleSettings && cycleSettings[month];
    if (stored && typeof stored === 'object' && String(stored.status || 'active') !== 'archived' && (stored.builtin_override === true || String(stored.status || 'active') === 'active')) {
      let timestamp = int(stored.start_timestamp, 0);
      if (!timestamp && stored.start_date) timestamp = isoToUtcTimestamp(String(stored.start_date));
      if (timestamp > 0) return timestamp;
    }
    const currentYear = new Date(nowSec * 1000).getUTCFullYear();
    const monthNumber = MONTHS.indexOf(month) + 1;
    if (monthNumber < 1) return 0;
    let start = firstSaturdayUTC(currentYear, monthNumber);
    if (nowSec < start) start = firstSaturdayUTC(currentYear - 1, monthNumber);
    return start;
  }
  function getRegisteredCycleNames() {
    const registered = new Set(members
      .map(member => String(member.cycle || '').trim().toLowerCase())
      .filter(Boolean));
    return [
      ...MONTHS.filter(month => registered.has(month)),
      ...[...registered].filter(cycle => !MONTHS.includes(cycle)).sort((a, b) => a.localeCompare(b))
    ];
  }

  function populateCycleManagerMonths(preferredMonth = '') {
    const select = $('cycleMonthSelect');
    const showAll = $('showUnusedCycleMonths').checked;
    const registeredCycles = getRegisteredCycleNames();
    const options = showAll
      ? [...MONTHS, ...registeredCycles.filter(cycle => !MONTHS.includes(cycle))]
      : registeredCycles;
    const previous = String(preferredMonth || select.value || '').toLowerCase();

    if (!options.length) {
      select.innerHTML = '<option value="">No registered member cycles</option>';
      select.disabled = true;
      $('cycleStartDate').disabled = true;
      $('saveCycleStartDate').disabled = true;
      $('cycleCurrentSummary').textContent = 'No active contribution months are registered yet. Turn on “Show months without registered members” to configure a month before registration.';
      $('cycleWeekGrid').innerHTML = '';
      return '';
    }

    select.disabled = false;
    $('cycleStartDate').disabled = false;
    $('saveCycleStartDate').disabled = false;
    select.innerHTML = options.map(month => {
      const count = members.filter(member => String(member.cycle || '').trim().toLowerCase() === month).length;
      const suffix = count > 0 ? ' · ' + count + ' member' + (count === 1 ? '' : 's') : ' · not in use';
      return '<option value="' + esc(month) + '">' + esc(monthLabel(month) + suffix) + '</option>';
    }).join('');

    const currentMonth = MONTHS[new Date().getMonth()];
    const chosen = options.includes(previous) ? previous
      : (options.includes(currentMonth) ? currentMonth : options[0]);
    select.value = chosen;
    return chosen;
  }

  function openCycleManager() {
    const selected = populateCycleManagerMonths($('cycleMonthSelect').value);
    if (selected) renderCycleManager();
    $('cycleManagerDialog').showModal();
  }
  function renderCycleManager() {
    const month = $('cycleMonthSelect').value || MONTHS[new Date().getMonth()];
    const start = cycleStartForMonth(month);
    const startIso = dateToIsoFromTimestamp(start);
    const now = Math.floor(Date.now() / 1000);
    const currentWeek = now < start ? 0 : Math.max(1, Math.min(51, Math.floor((now - start) / WEEK_SECONDS) + 1));
    $('cycleStartDate').value = formatDateForDisplay(startIso) || todayDisplay();
    const finalDate = start ? dateToDMYFromTimestamp(start + (50 * WEEK_SECONDS)) : '—';
    $('cycleCurrentSummary').innerHTML = '<b>' + esc(monthLabel(month)) + ' cycle</b><span>Starts: ' + esc(formatDateForDisplay(startIso) || 'Not set') + ' · Week 51 ends: ' + esc(finalDate) + '</span><small>' + (currentWeek ? ('Current position: Week ' + currentWeek + ' of 51') : 'This cycle has not started yet.') + '</small>';
    const grid = $('cycleWeekGrid');
    grid.innerHTML = '';
    for (let week = 1; week <= BOX_COUNT; week++) {
      const weekStart = start + ((week - 1) * WEEK_SECONDS);
      const date = dateToDMYFromTimestamp(weekStart);
      const cell = document.createElement('div');
      cell.className = 'cycle-week-cell' + (week < currentWeek ? ' past' : week === currentWeek ? ' current' : ' future');
      cell.innerHTML = '<b>' + week + '</b><small>' + esc(date) + '</small>';
      cell.title = 'Week ' + week + ' starts ' + date;
      grid.appendChild(cell);
    }
    clearFeedback('cycleManagerMsg');
  }
  async function saveCycleStartDate() {
    const month = $('cycleMonthSelect').value;
    const iso = parseDisplayDateToISO($('cycleStartDate').value);
    if (!MONTHS.includes(month)) { setFeedback('cycleManagerMsg', 'Choose a valid month.', 'error'); return; }
    if (!iso) { setFeedback('cycleManagerMsg', 'Enter the cycle start date as DD/MM/YYYY.', 'error'); return; }
    const [year, monthNumber, day] = iso.split('-').map(Number);
    if (new Date(Date.UTC(year, monthNumber - 1, day)).getUTCDay() !== 6) {
      setFeedback('cycleManagerMsg', 'The cycle must begin on a Saturday.', 'error'); return;
    }
    const button = $('saveCycleStartDate');
    button.disabled = true;
    try {
      const now = Math.floor(Date.now() / 1000);
      const startTimestamp = isoToUtcTimestamp(iso);
      const ref = db.ref('settings/custom_cycles');
      const result = await ref.transaction(existing => {
        const data = existing && typeof existing === 'object' ? existing : {};
        const previous = data[month] && typeof data[month] === 'object' ? data[month] : {};
        data[month] = {
          ...previous,
          cycle: month,
          cycle_instance_id: month + '_' + iso.replace(/-/g, ''),
          builtin_override: true,
          start_timestamp: startTimestamp,
          start_date: iso,
          status: 'active',
          created_at: previous.created_at || todayLocalDate(),
          created_timestamp: int(previous.created_timestamp, now),
          updated_at: todayLocalDate(),
          updated_timestamp: now
        };
        return data;
      }, undefined, false);
      if (!result.committed) throw new Error('Firebase did not save the cycle date. Refresh and try again.');
      cycleSettings = result.snapshot.val() || {};
      window.LGSE_CYCLE_SETTINGS = cycleSettings;
      renderCycleManager();
      // Refresh the contribution position if a member detail sheet is open.
      if (currentMember && document.getElementById('page-detail') && !document.getElementById('page-detail').classList.contains('hidden')) lgseRenderSheet(currentMember);
      setFeedback('cycleManagerMsg', monthLabel(month) + ' cycle start date saved as ' + formatDateForDisplay(iso) + '.', 'ok');
    } catch (error) {
      setFeedback('cycleManagerMsg', error.message || 'Could not save cycle date.', 'error');
    } finally { button.disabled = false; }
  }

  // ---------------------------
  // Member advances (same shape as app Loan.to_dict())
  // ---------------------------
  function loanBalance(loan) {
    if (!loan) return 0;
    const amount = Number(loan.amount);
    const remaining = Number(loan.remaining_principal ?? loan.amount ?? 0);
    const totalPaid = Number(loan.total_paid);
    const safeRemaining = Math.max(0, Number.isFinite(remaining) ? remaining : 0);
    // Reconcile stale remaining-principal values against original principal
    // and cumulative principal repayments (interest is excluded from LGSE).
    if (Number.isFinite(amount) && amount >= 0 && Number.isFinite(totalPaid) && totalPaid > 0) {
      return Math.max(0, Math.min(safeRemaining, amount - totalPaid));
    }
    return safeRemaining;
  }
  function activeLoan(loan) { return !!loan && (loan.active !== false) && loanBalance(loan) > 0.01; }
  function loanTotalPaid(loan) { return Math.max(0, Number(loan && loan.total_paid) || 0); }
  function loanSelectionKey(loan, index) { return String(loan && (loan.loan_id || loan.advance_id) || 'legacy-index-' + index); }
  function findLoanIndexByKey(loans, key) {
    const target = String(key || '');
    return (loans || []).findIndex((loan, index) => loanSelectionKey(loan, index) === target);
  }
  function makeAdvanceId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return 'ADV-' + window.crypto.randomUUID();
    return 'ADV-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
    function loanGuarantors(loan) {
    const value = loan && loan.guarantors;
    return Array.isArray(value) ? value.filter(Boolean) : (value && typeof value === 'object' ? Object.values(value).filter(Boolean) : []);
  }
  function loanGuarantorSummary(loan) {
    const guarantors = loanGuarantors(loan);
    return guarantors.length ? guarantors.map(item => String(item.name || 'Member') + ' (ID ' + String(item.id || '—') + ')').join(', ') : 'None — member covered by own expected savings';
  }
  function cycleWeekForTimestamp(timestamp, cycle) {
    const value = int(timestamp, 0);
    if (value <= 0) return 1;
    const start = cycleStartForMonth(String(cycle || 'january').toLowerCase(), value);
    if (!start || value < start) return 0;
    return Math.max(1, Math.min(BOX_COUNT, Math.floor((value - start) / WEEK_SECONDS) + 1));
  }
  function renderAdvancesPage() {
    const body = $('advanceRows');
    if (!body) return;
    body.innerHTML = '';
    const records = [];
    for (const member of members) {
      (member.loans || []).forEach((loan, index) => records.push({ member, loan, index }));
    }
    let issued = 0, outstanding = 0, repaid = 0, activeCount = 0;
    records.forEach(({loan}) => {
      issued += Math.max(0, Number(loan.amount) || 0);
      outstanding += loanBalance(loan);
      repaid += loanTotalPaid(loan);
      if (activeLoan(loan)) activeCount++;
    });
    $('advanceTotalIssued').textContent = money(issued);
    $('advanceOutstanding').textContent = money(outstanding);
    $('advanceRepaid').textContent = money(repaid);
    $('advanceActiveCount').textContent = activeCount.toLocaleString();
    $('advanceRecordCount').textContent = records.length + ' RECORD' + (records.length === 1 ? '' : 'S');
    $('advanceEmpty').classList.toggle('hidden', records.length !== 0);
    records.sort((a,b) => int(b.loan.start_timestamp, 0) - int(a.loan.start_timestamp, 0));
    for (const item of records) {
      const {member, loan, index} = item;
      const isActive = activeLoan(loan);
      const tr = document.createElement('tr');
      const memberIdentity = member.group_id ? 'Group ' + member.group_id + ' · IDs ' + [member.id, ...(member.group_member_ids || [])].join(', ') : 'ID ' + member.id;
      tr.innerHTML = '<td><b>' + esc(member.name) + '</b><small>' + esc(memberIdentity) + '</small></td>' +
        '<td>' + esc(dateToDMYFromTimestamp(int(loan.start_timestamp, 0))) + '</td>' +
        '<td>' + esc(money(loan.amount)) + '</td>' +
        '<td class="advance-guarantor-summary-cell"><small>' + esc(loanGuarantorSummary(loan)) + '</small></td>' +
        '<td>' + esc(money(loanTotalPaid(loan))) + '</td>' +
        '<td class="c-gold"><b>' + esc(money(loanBalance(loan))) + '</b></td>' +
        '<td><span class="advance-status ' + (isActive ? 'active' : 'settled') + '">' + (isActive ? 'Active' : 'Settled') + '</span></td>' +
        '<td><button class="admin-quiet advance-manage-btn" type="button" data-member-key="' + esc(member.firebaseKey) + '" data-loan-index="' + index + '">Manage</button></td>';
      body.appendChild(tr);
    }
    body.querySelectorAll('[data-member-key]').forEach(button => button.addEventListener('click', () => openAdvanceDialog(button.dataset.memberKey, int(button.dataset.loanIndex, -1))));
  }
  function renderAdvanceMemberSearch(query = '') {
    const node = $('advanceMemberPickerResults');
    if (!node) return;
    const term = String(query || '').trim().toLowerCase();
    if (!term) {
      node.innerHTML = '<p class="advance-picker-hint">Start typing a member name, member ID or group ID.</p>';
      return;
    }
    const matches = members.filter(member => (member.name + ' ' + advanceMemberIdentity(member) + ' ' + member.id).toLowerCase().includes(term)).slice(0, 12);
    node.innerHTML = matches.length ? matches.map(member => '<button type="button" class="advance-member-result" data-pick-advance-member="' + esc(member.firebaseKey) + '"><span><b>' + esc(member.name) + '</b><small>' + esc(advanceMemberIdentity(member)) + '</small></span><span class="advance-result-weekly">' + esc(money(member.weekly_amount)) + '<small>weekly</small></span></button>').join('') : '<p class="advance-picker-hint">No members match that search.</p>';
    node.querySelectorAll('[data-pick-advance-member]').forEach(button => button.addEventListener('click', () => chooseAdvanceMember(button.dataset.pickAdvanceMember)));
  }
  function chooseAdvanceMember(memberKey) {
    const chosen = members.find(member => member.firebaseKey === String(memberKey));
    if (!chosen) return;
    $('advanceMemberSelect').value = chosen.firebaseKey;
    $('advanceMemberSearch').value = chosen.name + ' · ' + advanceMemberIdentity(chosen);
    $('advanceMemberPickerResults').innerHTML = '';
    selectedAdvanceGuarantorKeys.clear();
    $('advanceGuarantorSearch').value = '';
    renderAdvanceDialog();
  }
  function openAdvanceDialog(memberKey = '', selectedLoanIndex = -1) {
    selectedAdvanceGuarantorKeys.clear();
    const select = $('advanceMemberSelect');
    select.innerHTML = members.map(member => '<option value="' + esc(member.firebaseKey) + '">' + esc(member.name) + ' · ' + esc(advanceMemberIdentity(member)) + '</option>').join('');
    const chosen = members.find(member => member.firebaseKey === String(memberKey)) || (currentMember ? members.find(member => member.firebaseKey === currentMember.firebaseKey) : null) || members[0];
    if (!chosen) { globalMessage('Register a member before recording an advance.', 'warn'); return; }
    select.value = chosen.firebaseKey;
    $('advanceMemberSearch').value = chosen.name + ' · ' + advanceMemberIdentity(chosen);
    $('advanceMemberPickerResults').innerHTML = '';
    renderAdvanceDialog(selectedLoanIndex);
    $('advanceDialog').showModal();
  }
  function selectedAdvanceMember() {
    return members.find(member => member.firebaseKey === $('advanceMemberSelect').value) || null;
  }
  function expectedAdvanceSavings(member) {
    return Math.max(5, int(member && member.weekly_amount, 5)) * 50;
  }
  function advanceMemberIdentity(member) {
    if (!member) return '';
    const ids = [member.id, ...(member.group_member_ids || [])].map(value => String(value || '').trim()).filter(Boolean);
    return member.group_id ? 'Group ' + member.group_id + ' · IDs ' + ids.join(', ') : 'ID ' + (ids.join(', ') || member.id);
  }
  function selectedAdvanceGuarantors() {
    return [...selectedAdvanceGuarantorKeys].map(key => members.find(item => item.firebaseKey === key)).filter(Boolean).map(other => ({
      id: other.id,
      name: other.name,
      expected: expectedAdvanceSavings(other)
    }));
  }
  function renderAdvanceDialog(preferredLoanIndex = -1) {
    const member = selectedAdvanceMember();
    if (!member) return;
    const ownExpected = expectedAdvanceSavings(member);
    $('advanceMemberInfo').innerHTML = '<b>' + esc(member.name) + '</b><span>' + esc(advanceMemberIdentity(member)) + '</span><span>Weekly contribution: ' + esc(money(member.weekly_amount)) + ' · Expected 50-week member savings: ' + esc(money(ownExpected)) + '</span>';
    const loans = member.loans || [];
    const list = $('advanceLoanList');
    list.innerHTML = loans.length ? loans.map((loan, index) => '<div class="advance-loan-row"><span><b>Advance ' + (index + 1) + '</b><small>Started ' + esc(dateToDMYFromTimestamp(int(loan.start_timestamp, 0))) + ' · ' + (activeLoan(loan) ? 'Active' : 'Settled') + '</small><small>Additional members: ' + esc(loanGuarantorSummary(loan)) + '</small></span><strong>' + esc(money(loanBalance(loan))) + '<small>outstanding</small></strong></div>').join('') : '<p class="muted-note">This member has no previous advances.</p>';
    const activeLoans = loans.map((loan, index) => ({loan,index,key:loanSelectionKey(loan,index)})).filter(({loan}) => activeLoan(loan));
    $('repayLoanSelect').innerHTML = activeLoans.map(({loan,index,key}) => '<option value="' + esc(key) + '">Advance ' + (index + 1) + ' · ' + esc(money(loanBalance(loan))) + ' outstanding</option>').join('');
    const preferred = int(preferredLoanIndex, -1);
    const preferredLoan = activeLoans.find(item => item.index === preferred);
    if (preferredLoan) $('repayLoanSelect').value = preferredLoan.key;
    else if (activeLoans.length) $('repayLoanSelect').value = activeLoans[0].key;
    $('repayLoanSelect').disabled = activeLoans.length === 0;
    $('repayAmount').disabled = activeLoans.length === 0;
    $('recordAdvanceRepayment').disabled = activeLoans.length === 0;
    $('advanceAmount').value = '';
    $('repayAmount').value = '';
    $('advanceGuarantorSearch').value = '';
    clearFeedback('advanceIssueMsg'); clearFeedback('advanceRepayMsg');
    $('advanceDialog').dataset.preferredLoanIndex = String(preferredLoanIndex);
    renderAdvanceGuarantors();
  }
  function updateAdvanceCoverageSummary() {
    const member = selectedAdvanceMember();
    const summary = $('advanceCoverageSummary');
    const issueButton = $('issueAdvanceBtn');
    if (!member || !summary || !issueButton) return;
    const amount = Math.max(0, Number($('advanceAmount').value) || 0);
    const ownExpected = expectedAdvanceSavings(member);
    const shortfall = Math.max(0, amount - ownExpected);
    const guarantors = selectedAdvanceGuarantors();
    const additionalCover = guarantors.reduce((sum, item) => sum + item.expected, 0);
    const remaining = Math.max(0, shortfall - additionalCover);
    const totalCover = ownExpected + additionalCover;
    let statusClass = 'covered';
    let statusText = 'No additional members required. The member’s expected member savings cover this amount.';
    if (amount <= 0) {
      statusClass = 'waiting';
      statusText = 'Enter the advance amount to calculate the required cover.';
    } else if (shortfall > 0 && remaining > 0) {
      statusClass = 'needed';
      statusText = 'Additional cover needed: ' + money(remaining) + '. Select more members to cover the shortfall.';
    } else if (shortfall > 0) {
      statusClass = 'covered';
      statusText = 'Coverage complete. The selected members cover the full shortfall.';
    }
    summary.innerHTML = '<div class="advance-cover-heading"><span>ADVANCE COVER CHECK</span><b class="advance-cover-state ' + statusClass + '">' + (statusClass === 'covered' ? 'Covered' : statusClass === 'needed' ? 'More members needed' : 'Waiting for amount') + '</b></div>' +
      '<div class="advance-cover-stats">' +
      '<div><small>Requested advance</small><b>' + esc(money(amount)) + '</b></div>' +
      '<div><small>Member expected savings</small><b>' + esc(money(ownExpected)) + '</b></div>' +
      '<div><small>Shortfall to cover</small><b>' + esc(money(shortfall)) + '</b></div>' +
      '<div><small>Additional members cover</small><b>' + esc(money(additionalCover)) + '</b></div>' +
      '</div><div class="advance-cover-progress"><div><span>Combined security</span><b>' + esc(money(totalCover)) + ' / ' + esc(money(amount)) + '</b></div><span class="advance-cover-track"><i style="width:' + (amount > 0 ? Math.min(100, totalCover / amount * 100) : 0) + '%"></i></span></div>' +
      '<p class="advance-cover-message ' + statusClass + '">' + esc(statusText) + '</p>';
    issueButton.disabled = !(amount > 0 && remaining <= 0);
    $('advanceGuarantorSearchWrap').classList.toggle('hidden', shortfall <= 0);
  }
  function renderAdvanceGuarantors() {
    const member = selectedAdvanceMember();
    const node = $('advanceGuarantorList');
    const selectedNode = $('advanceSelectedGuarantorList');
    if (!member || !node || !selectedNode) return;
    const amount = Math.max(0, Number($('advanceAmount').value) || 0);
    const ownExpected = expectedAdvanceSavings(member);
    const shortfall = Math.max(0, amount - ownExpected);
    if (shortfall <= 0) {
      selectedAdvanceGuarantorKeys.clear();
      selectedNode.innerHTML = '';
      node.innerHTML = '<p class="muted-note">No additional member is needed for this amount. Additional member selection will appear automatically when the requested advance exceeds ' + esc(money(ownExpected)) + '.</p>';
      updateAdvanceCoverageSummary();
      return;
    }
    const selectedMembers = [...selectedAdvanceGuarantorKeys].map(key => members.find(item => item.firebaseKey === key)).filter(Boolean);
    selectedNode.innerHTML = selectedMembers.length ? '<div class="advance-selected-title">Selected supporting members <span>' + selectedMembers.length + ' selected</span></div>' + selectedMembers.map(other => {
      return '<div class="advance-selected-row"><span><b>' + esc(other.name) + '</b><small>' + esc(advanceMemberIdentity(other)) + ' · ' + esc(money(expectedAdvanceSavings(other))) + ' expected savings</small></span><button type="button" class="advance-remove-guarantor" data-guarantor-key="' + esc(other.firebaseKey) + '" aria-label="Remove ' + esc(other.name) + '">Remove</button></div>';
    }).join('') : '<p class="muted-note">No additional members selected yet.</p>';
    selectedNode.querySelectorAll('[data-guarantor-key]').forEach(button => button.addEventListener('click', () => {
      selectedAdvanceGuarantorKeys.delete(button.dataset.guarantorKey);
      renderAdvanceGuarantors();
    }));

    const query = String($('advanceGuarantorSearch').value || '').trim().toLowerCase();
    const candidates = members.filter(other => {
      if (other.firebaseKey === member.firebaseKey || selectedAdvanceGuarantorKeys.has(other.firebaseKey)) return false;
      const ids = [other.id, other.group_id, ...(other.group_member_ids || [])].map(value => String(value || '').toLowerCase());
      const searchable = [other.name, ...ids].join(' ').toLowerCase();
      return !query || searchable.includes(query);
    });
    if (!candidates.length) {
      node.innerHTML = '<p class="muted-note">No more members match this search. Search using a member name, member ID or group ID, or clear the search to see all available members.</p>';
      updateAdvanceCoverageSummary();
      return;
    }
    node.innerHTML = '<div class="guarantor-heading">Available additional members — select members whose expected 50-week member savings cover the shortfall (' + esc(money(shortfall)) + '). A group card counts as one member record.</div>' + candidates.map(other => {
      const expected = expectedAdvanceSavings(other);
      const identity = advanceMemberIdentity(other);
      return '<label class="advance-guarantor-option"><input type="checkbox" class="advance-guarantor-check" value="' + esc(other.firebaseKey) + '"><span><b>' + esc(other.name) + '</b><small>' + esc(identity) + ' · expected member savings ' + esc(money(expected)) + '</small></span><strong>' + esc(money(expected)) + '</strong></label>';
    }).join('');
    node.querySelectorAll('.advance-guarantor-check').forEach(input => input.addEventListener('change', () => {
      if (input.checked) selectedAdvanceGuarantorKeys.add(input.value);
      else selectedAdvanceGuarantorKeys.delete(input.value);
      renderAdvanceGuarantors();
    }));
    updateAdvanceCoverageSummary();
  }
  async function transactAdvanceRecord(member, updater, actionLabel) {
    const memberId = String(member.id || '').trim();
    const ref = await getCanonicalMemberRef(member);
    const snapshot = await ref.once('value');
    const value = snapshot.val();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The member record could not be loaded. No changes were made.');
    const seed = JSON.parse(JSON.stringify(value));
    if (seed.id && String(seed.id) !== memberId) throw new Error('The selected member does not match this record.');
    if (!seed.id) seed.id = memberId;
    let calls = 0, abortReason = '';
    const result = await ref.transaction(record => {
      calls++;
      let working = record;
      if (!working || typeof working !== 'object' || Array.isArray(working)) {
        if (calls !== 1) { abortReason = 'The record changed while saving. Refresh and retry.'; return; }
        working = JSON.parse(JSON.stringify(seed));
      }
      if (String(working.id || memberId) !== memberId) { abortReason = 'The member ID no longer matches this record.'; return; }
      working.id = memberId;
      const updated = updater(working);
      if (!updated) return;
      const loanRows = Array.isArray(working.loans) ? working.loans : (working.loans && typeof working.loans === 'object' ? Object.values(working.loans) : []);
      working.loans = loanRows.filter(Boolean).map(loan => {
        const clean = { ...loan };
        delete clean.interest_weeks;
        delete clean.total_interest_paid;
        return clean;
      });
      working.last_updated = Math.floor(Date.now() / 1000);
      working.updated_by = currentAdmin ? currentAdmin.name : 'Admin';
      working.version = Math.max(0, int(working.version, 0)) + 1;
      return working;
    }, undefined, false);
    if (!result.committed) throw new Error(abortReason || actionLabel + ' was not saved. Refresh and try again.');
    await fetchMemberRecords();
    const refreshed = members.find(item => item.id === memberId);
    if (!refreshed) throw new Error(actionLabel + ' was saved, but the member could not be reloaded.');
    return refreshed;
  }
  function buildAdvanceSms(member, transaction, amount, outstanding) {
    const date = todayDisplay();
    const paid = money(amount);
    const balance = money(outstanding);
    if (transaction === 'issued') {
      return 'Hi ' + member.name + ', your LGSE Member Advance of ' + paid + ' has been issued. Outstanding principal: ' + balance + '. Date: ' + date + '. Thank you!';
    }
    if (Number(outstanding) <= 0.01) {
      return 'Hi ' + member.name + ', your LGSE Member Advance is fully repaid. Payment received: ' + paid + '. Outstanding principal: GH₵ 0. Date: ' + date + '. Thank you!';
    }
    return 'Hi ' + member.name + ', we have received your LGSE Member Advance principal repayment of ' + paid + '. Remaining principal: ' + balance + '. Date: ' + date + '. Thank you!';
  }
  async function offerAdvanceSms(member, transaction, amount, outstanding) {
    const phone = normalizePhone(member && member.phone);
    if (!phone) return ' SMS not sent: no valid member phone number is recorded.';
    try {
      const result = await runSmsAction('preview', phone, buildAdvanceSms(member, transaction, amount, outstanding), 'Member Advance SMS');
      return result === 'queued' ? ' SMS queued for Arkesel delivery through the LGSE app.' : ' SMS was not queued; the financial record remains saved.';
    } catch (error) {
      return ' SMS could not be sent: ' + (error.message || 'SMS service unavailable') + '. The financial record remains saved.';
    }
  }

  async function issueMemberAdvance() {
    const button = $('issueAdvanceBtn');
    button.disabled = true; clearFeedback('advanceIssueMsg');
    try {
      const member = selectedAdvanceMember();
      if (!member) throw new Error('Choose a member.');
      const amount = Number($('advanceAmount').value);
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter an advance amount greater than zero.');
      const ownExpected = expectedAdvanceSavings(member);
      const shortfall = Math.max(0, amount - ownExpected);
      const guarantors = shortfall > 0 ? selectedAdvanceGuarantors() : [];
      const guarantorSavings = guarantors.reduce((sum, guarantor) => sum + guarantor.expected, 0);
      const remainingShortfall = Math.max(0, shortfall - guarantorSavings);
      if (shortfall > 0 && guarantors.length === 0) throw new Error('This advance is ' + money(shortfall) + ' above the member’s expected savings. Add additional members to cover the shortfall.');
      if (remainingShortfall > 0) throw new Error('The selected additional members leave a shortfall of ' + money(remainingShortfall) + '. Add more members or reduce the advance amount.');
      const guarantorNames = guarantors.length ? ' Additional members: ' + guarantors.map(item => item.name + ' (ID ' + item.id + ')').join(', ') + '. Their expected member savings cover ' + money(guarantorSavings) + ' of the ' + money(shortfall) + ' shortfall.' : '';
      if (!await confirmAction('Confirm member advance', 'Issue ' + money(amount) + ' to ' + member.name + ' (ID ' + member.id + ')? Member expected savings: ' + money(ownExpected) + '. Shortfall: ' + money(shortfall) + '.' + guarantorNames + ' This will create a new outstanding advance record.', 'Issue advance')) return;
      const now = Math.floor(Date.now() / 1000);
      const newLoan = {
        loan_id: makeAdvanceId(),
        amount,
        remaining_principal: amount,
        start_timestamp: now,
        guarantors,
        guarantor_expected_savings: guarantorSavings,
        paid_weeks: [],
        history: [],
        active: true,
        last_payment_date: '',
        today_paid_amount: 0,
        total_paid: 0
      };
      const updated = await transactAdvanceRecord(member, record => {
        const loans = Array.isArray(record.loans) ? record.loans.slice() : (record.loans && typeof record.loans === 'object' ? Object.values(record.loans) : []);
        loans.push(newLoan);
        record.loans = loans;
        return record;
      }, 'Member advance');
      $('advanceMemberSelect').value = updated.firebaseKey;
      renderAdvanceDialog();
      const savedLoan = (updated.loans || [])[ (updated.loans || []).length - 1 ] || {};
      const smsNote = await offerAdvanceSms(updated, 'issued', amount, loanBalance(savedLoan));
      setFeedback('advanceIssueMsg', 'Advance of ' + money(amount) + ' recorded for ' + updated.name + '.' + smsNote, 'ok');
    } catch (error) { setFeedback('advanceIssueMsg', error.message || 'Could not record the advance.', 'error'); }
    finally { updateAdvanceCoverageSummary(); }
  }
  async function recordAdvanceRepayment() {
    const button = $('recordAdvanceRepayment');
    button.disabled = true; clearFeedback('advanceRepayMsg');
    try {
      const member = selectedAdvanceMember();
      if (!member) throw new Error('Choose a member.');
      const selectedLoanKey = String($('repayLoanSelect').value || '');
      const payment = Number($('repayAmount').value);
      const memberLoans = Array.isArray(member.loans) ? member.loans : (member.loans && typeof member.loans === 'object' ? Object.values(member.loans) : []);
      const index = findLoanIndexByKey(memberLoans, selectedLoanKey);
      const loanSource = index >= 0 ? memberLoans[index] : null;
      if (!loanSource || !activeLoan(loanSource)) throw new Error('Choose an active advance. Refresh the member data if the advance list has changed.');
      const outstanding = loanBalance(loanSource);
      if (!Number.isFinite(payment) || payment <= 0) throw new Error('Enter a repayment greater than zero.');
      if (payment > outstanding + 0.000001) throw new Error('Repayment cannot be greater than the outstanding balance of ' + money(outstanding) + '.');
      if (!await confirmAction('Confirm advance repayment', 'Record a repayment of ' + money(payment) + ' from ' + member.name + '? Current outstanding principal: ' + money(outstanding) + '.', 'Record repayment')) return;
      const now = Math.floor(Date.now() / 1000);
      const todayIso = todayLocalDate();
      const updated = await transactAdvanceRecord(member, record => {
        const loans = Array.isArray(record.loans) ? record.loans.slice() : (record.loans && typeof record.loans === 'object' ? Object.values(record.loans) : []);
        const transactionIndex = findLoanIndexByKey(loans, selectedLoanKey);
        const loan = transactionIndex >= 0 ? loans[transactionIndex] : null;
        if (!loan || !activeLoan(loan)) return undefined;
        const currentOutstanding = loanBalance(loan);
        if (payment > currentOutstanding + 0.000001) return undefined;
        if (!loan.loan_id) loan.loan_id = makeAdvanceId();
        if (String(loan.last_payment_date || '') !== todayIso) {
          loan.today_paid_amount = 0;
          loan.last_payment_date = todayIso;
        }
        if (!Array.isArray(loan.history)) loan.history = [];
        loan.history.push({
          remaining_principal: Number(loan.remaining_principal) || 0,
          paid_weeks: Array.isArray(loan.paid_weeks) ? loan.paid_weeks.slice() : [],
          active: loan.active !== false,
          today_paid_amount: Number(loan.today_paid_amount) || 0,
          total_paid: Number(loan.total_paid) || 0
        });
        loan.today_paid_amount = (Number(loan.today_paid_amount) || 0) + payment;
        loan.total_paid = (Number(loan.total_paid) || 0) + payment;
        loan.remaining_principal = Math.max(0, currentOutstanding - payment);
        const targetWeek = Math.max(1, Math.min(51, Math.floor((now - int(loan.start_timestamp, now)) / WEEK_SECONDS)));
        if (!Array.isArray(loan.paid_weeks)) loan.paid_weeks = [];
        if (!loan.paid_weeks.includes(targetWeek)) loan.paid_weeks.push(targetWeek);
        if (loan.remaining_principal <= 0.01) { loan.remaining_principal = 0; loan.active = false; }
        loans[transactionIndex] = loan;
        record.loans = loans;
        return record;
      }, 'Advance repayment');
      $('advanceMemberSelect').value = updated.firebaseKey;
      const updatedLoans = Array.isArray(updated.loans) ? updated.loans : [];
      const updatedLoanIndex = findLoanIndexByKey(updatedLoans, selectedLoanKey);
      const newLoanIndex = updatedLoanIndex >= 0 ? updatedLoanIndex : Math.min(index, Math.max(0, updatedLoans.length - 1));
      renderAdvanceDialog(newLoanIndex);
      const newBalance = loanBalance(updatedLoans[newLoanIndex] || {});
      const smsNote = await offerAdvanceSms(updated, 'repayment', payment, newBalance);
      setFeedback('advanceRepayMsg', 'Repayment of ' + money(payment) + ' recorded. New outstanding principal: ' + money(newBalance) + '.' + smsNote, 'ok');
    } catch (error) { setFeedback('advanceRepayMsg', error.message || 'Could not record repayment.', 'error'); }
    finally { button.disabled = selectedAdvanceMember() ? false : true; }
  }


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
      const createApproved = await confirmAction('Confirm new admin account', 'Create administrator access for ' + name + ' (' + email + ')? This person will be able to sign in to the LGSE admin workspace.', 'Create admin account');
      if (!createApproved) return;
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
