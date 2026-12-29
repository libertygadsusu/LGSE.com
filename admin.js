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
    $('smsStatusLabel').textContent = SMS_FUNCTION_URL ? 'Deployment required' : 'Setup required';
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
    const query = ($('memberSearch').value || '').trim().toLowerCase();
    const cycle = $('cycleFilter').value;
    const matches = members.filter(member => {
      const textMatch = [member.name,member.id,member.phone].some(value => String(value || '').toLowerCase().includes(query));
      return textMatch && (cycle === 'all' || member.cycle === cycle);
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
  $('memberSearch').addEventListener('input', renderDirectory); $('cycleFilter').addEventListener('change', renderDirectory);

  function openMember(member) {
    currentMember = member;
    $('detailTitle').textContent = member.name;
    lgseRenderSheet(member);
    $('markWeeks').value = '1'; $('markAmount').value = String(member.weekly_amount); $('markLate').checked = false;
    updateMarkSummary();
    clearFeedback('markFormMsg');
    showPage('detail');
  }
  $('detailSmsBtn').addEventListener('click', () => {
    if (!currentMember) return;
    $('smsAudience').value = 'single'; fillMemberSelects(); $('smsSingleMember').value = currentMember.firebaseKey; updateSmsRecipientCount(); showPage('sms');
  });

  function updateMemberIdPreview() {
    const highest = members.reduce((max,member) => Math.max(max, int(member.id,0)),0);
    const fromSequence = nextMemberSequence > 0 ? nextMemberSequence - 1 : 0;
    $('newMemberId').value = String(Math.max(highest + 1, fromSequence));
  }
  $('memberForm').addEventListener('submit', async event => {
    event.preventDefault(); clearFeedback('memberFormMsg'); $('createMemberBtn').disabled = true;
    try {
      const name = $('newMemberName').value.trim(); const phone = $('newMemberPhone').value.trim(); const weekly = int($('newWeeklyAmount').value);
      if (name.length < 2 || !phone || weekly < 1) throw new Error('Enter a valid name, phone number and weekly contribution.');
      if (!normalizePhone(phone)) throw new Error('Enter a valid Ghana phone number, for example 024 000 0000.');
      const highest = members.reduce((max,member) => Math.max(max, int(member.id,0)),0);
      const sequenceRef = db.ref('settings/next_member_id');
      const sequenceResult = await sequenceRef.transaction(current => Math.max(int(current, highest + 1), highest + 1) + 1);
      if (!sequenceResult.committed) throw new Error('Could not allocate a new member ID. Refresh and try again.');
      const nextId = Number(sequenceResult.snapshot.val()) - 1;
      nextMemberSequence = Number(sequenceResult.snapshot.val());
      const newRef = db.ref('members').push();
      const record = { id:String(nextId), name, phone, cycle:$('newCycle').value, weekly_amount:weekly, marks:[] };
      await newRef.set(record);
      $('memberForm').reset(); $('newWeeklyAmount').value = '5'; $('newCycle').value = 'december';
      await fetchMemberRecords();
      setFeedback('memberFormMsg', 'Member ' + name + ' was registered successfully. Assigned member ID: ' + nextId + '.');
      $('memberFormMsg').scrollIntoView({behavior:'smooth',block:'nearest'});
    } catch (error) { setFeedback('memberFormMsg', error.message || 'Could not register member.', 'error'); }
    finally { $('createMemberBtn').disabled = false; updateMemberIdPreview(); }
  });

  function updateMarkSummary() {
    if (!currentMember) return;
    const weeks = Math.max(0,int($('markWeeks').value)); const amount = Math.max(0,int($('markAmount').value));
    const remaining = Math.max(0,51-totalBoxes(currentMember));
    $('markSummary').textContent = 'Weekly contribution: ' + money(currentMember.weekly_amount) + ' · ' + weeks + ' box(es) · amount received: ' + money(amount) + ' · ' + remaining + ' boxes currently remaining.';
  }
  $('markWeeks').addEventListener('input', () => { if (currentMember) $('markAmount').value = String(Math.max(0,int($('markWeeks').value)) * currentMember.weekly_amount); updateMarkSummary(); });
  $('markAmount').addEventListener('input', updateMarkSummary);
  $('markForm').addEventListener('submit', async event => {
    event.preventDefault(); clearFeedback('markFormMsg'); $('saveMarkBtn').disabled = true;
    try {
      if (!currentMember) throw new Error('Select a member first.');
      const weeks = int($('markWeeks').value), amount = int($('markAmount').value);
      if (weeks < 1 || amount < 1) throw new Error('Enter a valid number of weeks and payment amount.');
      const ref = db.ref('members/' + currentMember.firebaseKey);
      let overflow = false;
      const now = Math.floor(Date.now()/1000);
      const late = $('markLate').checked;
      const actorName = currentAdmin.name;
      const result = await ref.transaction(record => {
        if (!record || typeof record !== 'object') return;
        const marks = marksArray(record.marks);
        const marked = marks.reduce((sum,mark) => sum + Math.max(1,int(mark.count,1)),0);
        if (marked + weeks > 51) { overflow = true; return; }
        const symbol = marked % 2 === 0 ? '#' : '✓';
        marks.push({ timestamp:now, count:weeks, paid:amount, late, symbol, actor_name:actorName });
        record.marks = marks;
        return record;
      }, undefined, false);
      if (!result.committed) throw new Error(overflow ? 'This payment would exceed the 51 contribution boxes for the current sheet.' : 'The contribution could not be saved. Refresh the record and try again.');
      await fetchMemberRecords();
      currentMember = memberByKey.get(currentMember.firebaseKey);
      lgseRenderSheet(currentMember); updateMarkSummary();
      $('markWeeks').value='1'; $('markAmount').value=String(currentMember.weekly_amount); updateMarkSummary();
      setFeedback('markFormMsg', 'Contribution saved for ' + currentMember.name + '. The member record is updated in Firebase.');
    } catch (error) { setFeedback('markFormMsg', error.message || 'Could not save contribution.', 'error'); }
    finally { $('saveMarkBtn').disabled = false; }
  });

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
      if (!SMS_FUNCTION_URL) throw new Error('The secure SMS function URL is not configured in firebase-config.js. Deploy the Firebase function first.');
      const recipients = getSmsRecipients(); const message = $('smsMessage').value.trim();
      if (!recipients.length) throw new Error('There are no eligible members with a valid Ghana phone number in this recipient group.');
      if (recipients.length > 100) throw new Error('This message has more than 100 unique recipients. Send to one cycle at a time.');
      if (!message) throw new Error('Write a message before sending.');
      if (!$('smsConfirm').checked) throw new Error('Confirm that you have checked the recipients and message.');
      const confirmed = window.confirm('Send this SMS to ' + recipients.length + ' recipient(s)? Arkesel charges may apply.');
      if (!confirmed) return;
      const token = await auth.currentUser.getIdToken(true);
      const response = await fetch(SMS_FUNCTION_URL, { method:'POST', headers:{'Content-Type':'application/json','Authorization':'Bearer ' + token}, body:JSON.stringify({recipients,message}), });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(data.message || 'SMS sending failed. HTTP ' + response.status + '.');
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
