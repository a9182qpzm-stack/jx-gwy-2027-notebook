(function () {
  const STATE_KEY = 'jx_gwy_2027_pages_state_v1';
  const CLOUD_KEY = 'jx_gwy_2027_cloud_cfg_v1';
  const INTERVALS = [1, 3, 7, 15, 30];

  let CATALOG = null;
  let VAULT = null;
  let papers = [];
  let activeTab = 'practice';
  let caScope = 'all';
  let activePaperId = '';
  let timerRunning = false;
  let startedOnce = false;
  let lastTick = null;

  let cloudCfg = { url: '', token: '' };
  let cloudConnected = false;

  // Persistent state (real GitHub Pages origin localStorage + cloud Google Sheets sync)
  let state = {
    drafts: {},          // { [paperId]: { currentIndex, totalMs, perQMs, answers, flags, gradedRecord } }
    attempts: [],        // merged cloud + local attempts
    errorBook: {},       // { [qid]: item }
    profile: { target_paper_type: '待确认（省市综合管理 / 县乡基层综合管理 / 行政执法）', weekday_minutes: 90, weekend_minutes: 240 },
    dailyTasks: []
  };

  function loadLocal() {
    try {
      const c = JSON.parse(localStorage.getItem(CLOUD_KEY) || 'null');
      if (c && c.url) cloudCfg = c;
    } catch (_e) {}
    try {
      const s = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
      if (s && typeof s === 'object') {
        state = Object.assign(state, s);
      }
    } catch (_e) {}
  }

  function saveLocal() {
    try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (_e) {}
  }

  function saveCloudCfg() {
    try { localStorage.setItem(CLOUD_KEY, JSON.stringify(cloudCfg)); } catch (_e) {}
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmtTime(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
  }

  function todayStr() {
    const cn = new Date(Date.now() + 8 * 3600 * 1000);
    return `${cn.getUTCFullYear()}-${String(cn.getUTCMonth() + 1).padStart(2, '0')}-${String(cn.getUTCDate()).padStart(2, '0')}`;
  }

  function addDays(days) {
    const cn = new Date(Date.now() + (8 + days * 24) * 3600 * 1000);
    return `${cn.getUTCFullYear()}-${String(cn.getUTCMonth() + 1).padStart(2, '0')}-${String(cn.getUTCDate()).padStart(2, '0')}`;
  }

  function normalizeSheetDate(val) {
    if (!val) return '';
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const cn = new Date(d.getTime() + 8 * 3600 * 1000);
      return `${cn.getUTCFullYear()}-${String(cn.getUTCMonth() + 1).padStart(2, '0')}-${String(cn.getUTCDate()).padStart(2, '0')}`;
    }
    return s.slice(0, 10);
  }

  function decodeVault() {
    if (VAULT) return VAULT;
    if (!CATALOG || !CATALOG.grading_vault_b64) return {};
    const bin = atob(CATALOG.grading_vault_b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    VAULT = JSON.parse(new TextDecoder('utf-8').decode(bytes));
    return VAULT;
  }

  function rebuildPaperList() {
    const basePapers = (CATALOG && CATALOG.papers) ? CATALOG.papers.slice() : [];
    const qLookup = {};
    basePapers.forEach(p => p.questions.forEach(q => { qLookup[q.question_id] = q; }));

    const today = todayStr();
    const dueQs = [];
    Object.values(state.errorBook || {}).forEach(it => {
      if (it.status === 'active' && it.next_review_date && String(it.next_review_date) <= today && qLookup[it.question_id]) {
        dueQs.push(Object.assign({}, qLookup[it.question_id], { order: dueQs.length + 1 }));
      }
    });

    papers = basePapers.slice();
    if (dueQs.length) {
      papers.unshift({
        paper_id: 'ERR-REVIEW-' + today.replace(/-/g, ''),
        title: `今日到期错题间隔复习卷（${today}）`,
        bank_type: 'mixed',
        source_note: '按艾宾浩斯周期自动抽取今日到期错题，交卷即刻自动批改并升级间隔阶段。',
        recommended_time_minutes: Math.max(3, Math.round(dueQs.reduce((s, q) => s + (q.target_seconds || 60), 0) / 60)),
        total_questions: dueQs.length,
        questions: dueQs
      });
    }

    if (!activePaperId || !papers.some(p => p.paper_id === activePaperId)) {
      activePaperId = papers.length ? papers[0].paper_id : '';
    }
  }

  function getPaper() {
    return papers.find(p => p.paper_id === activePaperId) || papers[0] || null;
  }

  function getDraft(paper) {
    if (!paper) return null;
    if (!state.drafts[paper.paper_id]) {
      state.drafts[paper.paper_id] = {
        currentIndex: 0,
        totalMs: 0,
        perQMs: {},
        answers: {},
        flags: {},
        gradedRecord: null
      };
    }
    const st = state.drafts[paper.paper_id];
    paper.questions.forEach(q => {
      if (typeof st.perQMs[q.question_id] !== 'number') st.perQMs[q.question_id] = 0;
    });
    if (st.currentIndex >= paper.questions.length) st.currentIndex = 0;
    return st;
  }

  function flushClock() {
    if (!timerRunning || lastTick === null) return;
    const now = performance.now();
    const dt = Math.max(0, now - lastTick);
    lastTick = now;
    const paper = getPaper();
    const st = getDraft(paper);
    if (!paper || !st || st.gradedRecord) return;
    st.totalMs += dt;
    const q = paper.questions[st.currentIndex];
    if (q) st.perQMs[q.question_id] = (st.perQMs[q.question_id] || 0) + dt;
  }

  function startClock() {
    const paper = getPaper();
    const st = getDraft(paper);
    if (!paper || !st || st.gradedRecord) return;
    timerRunning = true;
    startedOnce = true;
    lastTick = performance.now();
    renderPauseGuard();
    renderTimers();
  }

  function pauseClock() {
    flushClock();
    timerRunning = false;
    lastTick = null;
    saveLocal();
    renderPauseGuard();
    renderTimers();
  }

  function renderPauseGuard() {
    const paper = getPaper();
    const st = getDraft(paper);
    const paused = startedOnce && !timerRunning && st && !st.gradedRecord && st.totalMs > 0;
    document.getElementById('pause-guard').classList.toggle('hidden', !paused);
    document.getElementById('practice-workspace').classList.toggle('blurred', Boolean(paused));
  }

  // Cloud Google Apps Script API calls (CORS-safe text/plain POST)
  async function syncFromCloud(silent) {
    if (!cloudCfg.url) return false;
    const badge = document.getElementById('cloud-status-badge');
    badge.textContent = '↻ 正在同步 Google 表格...';
    badge.className = 'badge badge-warn';
    try {
      const sep = cloudCfg.url.includes('?') ? '&' : '?';
      const url = `${cloudCfg.url}${sep}action=bootstrap&token=${encodeURIComponent(cloudCfg.token || '')}&_ts=${Date.now()}`;
      const res = await fetch(url, { method: 'GET' });
      const data = await res.json();
      if (data.status !== 'ok') throw new Error(data.error || '云端校验失败');

      cloudConnected = true;
      // Merge attempts
      const attMap = {};
      (state.attempts || []).forEach(a => { if (a.record_id) attMap[a.record_id] = a; });
      (data.attempt_logs || []).forEach(r => {
        if (!r.record_id) return;
        const ok = String(r.is_correct).toLowerCase() === 'true' || r.is_correct === true;
        attMap[r.record_id] = {
          record_id: String(r.record_id),
          session_id: String(r.session_id || ''),
          attempted_at: String(r.attempted_at || ''),
          question_id: String(r.question_id || ''),
          paper_id: String(r.paper_id || ''),
          bank_type: String(r.bank_type || 'mock'),
          module: String(r.module || ''),
          question_type: String(r.question_type || ''),
          knowledge_point: String(r.knowledge_point || ''),
          attempt_no: Number(r.attempt_no || 1),
          user_answer: String(r.user_answer || ''),
          correct_answer: String(r.correct_answer || ''),
          is_correct: ok,
          seconds_spent: Number(r.seconds_spent || 0),
          error_reason: String(r.error_reason || ''),
          notes: String(r.notes || '')
        };
      });
      state.attempts = Object.values(attMap);

      // Merge error book
      const eb = {};
      (data.error_book || []).forEach(r => {
        if (!r.question_id) return;
        eb[r.question_id] = {
          question_id: String(r.question_id),
          paper_id: String(r.paper_id || ''),
          module: String(r.module || ''),
          question_type: String(r.question_type || ''),
          knowledge_point: String(r.knowledge_point || ''),
          wrong_count: Number(r.wrong_count || 1),
          review_stage: Number(r.review_stage || 0),
          next_review_date: normalizeSheetDate(r.next_review_date),
          status: String(r.status || 'active'),
          error_reason: String(r.error_reasons || '').split(';').filter(Boolean).pop() || '概念不清',
          user_note: String(r.user_note || ''),
          fast_method: String(r.fast_method || '')
        };
      });
      state.errorBook = eb;

      // Profile & tasks
      (data.profile_and_plan || []).forEach(r => {
        if (r.key === 'target_paper_type') state.profile.target_paper_type = String(r.value || '');
        if (r.key === 'weekday_minutes') state.profile.weekday_minutes = Number(r.value || 90);
        if (r.key === 'weekend_minutes') state.profile.weekend_minutes = Number(r.value || 240);
      });
      if (Array.isArray(data.daily_tasks) && data.daily_tasks.length) {
        state.dailyTasks = data.daily_tasks.map(t => ({
          task_id: String(t.task_id),
          title: String(t.title),
          subject: String(t.subject || ''),
          status: String(t.status || 'pending'),
          estimated_minutes: Number(t.estimated_minutes || 15)
        }));
      }

      // Rebuild dynamic paper list first, then hydrate completed papers from cloud attempts
      rebuildPaperList();
      hydrateCompletedPapersFromAttempts();
      saveLocal();

      badge.textContent = '● 已直连个人 Google 表格（自动同步）';
      badge.className = 'badge badge-live';
      document.getElementById('btn-sync-now').classList.remove('hidden');
      renderAll();
      if (!silent) showToast(`云端同步成功：已加载 ${state.attempts.length} 条作答与 ${Object.keys(state.errorBook).length} 条错题`);
      return true;
    } catch (err) {
      cloudConnected = false;
      badge.textContent = '⚠ 云端连接异常（暂用本地保存）';
      badge.className = 'badge badge-err';
      if (!silent) showToast('Google 表格连接失败：' + err.message);
      return false;
    }
  }

  async function postToCloud(payload) {
    if (!cloudCfg.url) return { status: 'local_only' };
    try {
      const res = await fetch(cloudCfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(Object.assign({}, payload, { token: cloudCfg.token || '' }))
      });
      return await res.json();
    } catch (err) {
      return { status: 'error', error: String(err) };
    }
  }

  function hydrateCompletedPapersFromAttempts() {
    const vault = decodeVault();
    const byPaperSess = {};
    (state.attempts || []).forEach(a => {
      if (!a.paper_id || !a.session_id) return;
      if (!byPaperSess[a.paper_id]) byPaperSess[a.paper_id] = {};
      if (!byPaperSess[a.paper_id][a.session_id]) byPaperSess[a.paper_id][a.session_id] = [];
      byPaperSess[a.paper_id][a.session_id].push(a);
    });

    Object.entries(byPaperSess).forEach(([pid, sessMap]) => {
      const latestSid = Object.keys(sessMap).sort().pop();
      const recs = sessMap[latestSid];
      const existing = state.drafts[pid];
      if (existing && existing.retaking) return;

      if (pid.startsWith('ERR-REVIEW-')) {
        const livePaper = papers.find(p => p.paper_id === pid);
        const recIds = new Set(recs.map(r => r.question_id));
        if (livePaper && !livePaper.questions.every(q => recIds.has(q.question_id))) {
          if (existing && existing.gradedRecord) delete state.drafts[pid];
          return;
        }
      }

      const answers = {};
      const perQMs = {};
      let correct = 0;
      let totalSec = 0;
      const details = recs.map(r => {
        const v = vault[r.question_id] || {};
        const eb = state.errorBook[r.question_id] || {};
        answers[r.question_id] = r.user_answer === '未答' ? '' : r.user_answer;
        perQMs[r.question_id] = Math.round((r.seconds_spent || 0) * 1000);
        if (r.is_correct) correct += 1;
        totalSec += Number(r.seconds_spent || 0);
        return {
          question_id: r.question_id,
          user_answer: r.user_answer,
          correct_answer: r.correct_answer || v.answer || '',
          is_correct: Boolean(r.is_correct),
          seconds_spent: Number(r.seconds_spent || 0),
          knowledge_point: r.knowledge_point || v.knowledge_point || '',
          explanation: v.explanation || '',
          fast_method: v.fast_method || '',
          error_reason: eb.error_reason || r.error_reason || '',
          user_note: eb.user_note || r.notes || '',
          next_review_date: r.is_correct ? null : (eb.next_review_date || '')
        };
      });

      state.drafts[pid] = {
        currentIndex: 0,
        totalMs: Math.round(totalSec * 1000),
        perQMs: perQMs,
        answers: answers,
        flags: {},
        retaking: false,
        gradedRecord: {
          session_id: latestSid,
          synced_to_cloud: true,
          total_questions: details.length,
          correct_count: correct,
          accuracy: Number((correct / Math.max(1, details.length)).toFixed(4)),
          total_seconds: Math.round(totalSec),
          avg_seconds: Number((totalSec / Math.max(1, details.length)).toFixed(1)),
          details: details
        }
      };
    });
  }

  function renderTimers() {
    const paper = getPaper();
    const st = getDraft(paper);
    if (!paper || !st) return;

    document.getElementById('global-timer').textContent = fmtTime(st.totalMs);
    document.getElementById('global-limit').textContent = '/ ' + String(paper.recommended_time_minutes || 10).padStart(2, '0') + ':00';

    const tBtn = document.getElementById('btn-toggle-timer');
    if (st.gradedRecord) {
      tBtn.textContent = '已批改';
      tBtn.disabled = true;
    } else {
      tBtn.disabled = false;
      tBtn.textContent = timerRunning ? '暂停计时' : (st.totalMs > 0 ? '继续计时' : '开始计时');
    }

    const q = paper.questions[st.currentIndex];
    if (q) {
      const qMs = st.perQMs[q.question_id] || 0;
      const qSec = Math.floor(qMs / 1000);
      document.getElementById('q-timer-val').textContent = fmtTime(qMs);
      document.getElementById('q-target-val').textContent = q.target_seconds || 60;
      document.getElementById('q-timer-pill').className = 'badge mono tabular ' + (qSec > (q.target_seconds || 60) ? 'badge-err' : '');
    }

    const byMod = {};
    paper.questions.forEach(item => {
      if (!byMod[item.module]) byMod[item.module] = { name: item.module_name || item.module, total: 0, ans: 0, ms: 0, target: 0 };
      byMod[item.module].total += 1;
      if (st.answers[item.question_id]) byMod[item.module].ans += 1;
      byMod[item.module].ms += (st.perQMs[item.question_id] || 0);
      byMod[item.module].target += (item.target_seconds || 60);
    });

    document.getElementById('module-speed-bars').innerHTML = Object.values(byMod).map(m => {
      const sec = Math.round(m.ms / 1000);
      const pct = Math.min(100, Math.round((sec / Math.max(1, m.target)) * 100));
      const over = sec > m.target;
      return `
        <div>
          <div class="toolbar-strip tabular">
            <span>${esc(m.name)} (${m.ans}/${m.total})</span>
            <span style="${over ? 'color:var(--err);font-weight:700;' : 'color:var(--text-secondary);'}">${sec}s / 建议${m.target}s</span>
          </div>
          <div class="progress-track" style="margin-top:4px;height:5px;">
            <div class="progress-fill" style="width:${pct}%;background:${over ? 'var(--err)' : 'var(--brand)'}"></div>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderPaperSelect() {
    const sel = document.getElementById('paper-select');
    sel.innerHTML = papers.map(p => {
      const st = state.drafts[p.paper_id];
      const g = st && st.gradedRecord;
      const prefix = g
        ? `[已批改 ${(g.accuracy * 100).toFixed(0)}% · ${fmtTime(g.total_seconds * 1000)}]`
        : (p.bank_type === 'mixed' ? '[今日到期错题]' : (p.bank_type === 'real' ? '[历年真题]' : '[模拟练习]'));
      return `<option value="${esc(p.paper_id)}" ${p.paper_id === activePaperId ? 'selected' : ''}>${esc(prefix + ' ' + p.title + ' (' + p.total_questions + '题)')}</option>`;
    }).join('');
  }

  function renderPractice() {
    const paper = getPaper();
    if (!paper) return;
    const st = getDraft(paper);
    const q = paper.questions[st.currentIndex];
    if (!q) return;

    renderPauseGuard();
    const g = st.gradedRecord;
    const gradeMap = {};
    if (g && Array.isArray(g.details)) g.details.forEach(d => { gradeMap[d.question_id] = d; });

    const bankBadge = document.getElementById('paper-bank-badge');
    bankBadge.textContent = g ? `已批改 ${(g.accuracy * 100).toFixed(1)}%` : (paper.bank_type === 'real' ? '历年真题' : '原创模拟题（非真题）');
    bankBadge.className = 'badge ' + (g ? 'badge-live' : '');
    document.getElementById('paper-note').textContent = paper.source_note || '';

    const ansCount = paper.questions.filter(i => Boolean(st.answers[i.question_id])).length;
    document.getElementById('answered-counter').textContent = `已答 ${ansCount} / ${paper.questions.length}`;
    document.getElementById('answer-progress-fill').style.width = Math.round((ansCount / Math.max(1, paper.questions.length)) * 100) + '%';

    document.getElementById('btn-submit-paper').classList.toggle('hidden', Boolean(g));
    document.getElementById('btn-reset-draft').classList.toggle('hidden', Boolean(g));
    document.getElementById('btn-retake').classList.toggle('hidden', !g);

    const banner = document.getElementById('graded-banner');
    if (g) {
      banner.classList.remove('hidden');
      document.getElementById('graded-headline').textContent =
        `自动批改完成：答对 ${g.correct_count} / ${g.total_questions} 题（正确率 ${(g.accuracy * 100).toFixed(1)}%）`;
      document.getElementById('graded-subline').textContent =
        `批次 ${g.session_id} · 点右侧绿/红题号查看每题解析、速解，并可直接修改错因与笔记。`;
      const sp = document.getElementById('graded-sync-pill');
      sp.textContent = g.synced_to_cloud ? '✓ 已自动写入 Google 表格' : '已保存至本机浏览器（绑定表格后自动上云）';
      sp.className = 'badge ' + (g.synced_to_cloud ? 'badge-live' : 'badge-warn');
      document.getElementById('graded-kpis').innerHTML = [
        { k: '本次正确率', v: (g.accuracy * 100).toFixed(1) + '%' },
        { k: '整卷总用时', v: fmtTime(g.total_seconds * 1000) + ` (${g.total_seconds}s)` },
        { k: '平均单题耗时', v: g.avg_seconds + ' 秒/题' },
        { k: '产生错题数', v: (g.total_questions - g.correct_count) + ' 题' }
      ].map(x => `<div style="padding:10px 12px;border-radius:var(--radius-md);background:var(--bg-subtle);"><div style="font-size:0.76rem;color:var(--text-secondary);">${esc(x.k)}</div><div class="kpi-val tabular" style="font-size:1.05rem;">${esc(x.v)}</div></div>`).join('');
    } else {
      banner.classList.add('hidden');
    }

    document.getElementById('q-number-badge').textContent = `第 ${st.currentIndex + 1} / ${paper.questions.length} 题`;
    document.getElementById('q-module-badge').textContent = q.module_name || q.module;
    document.getElementById('q-type-text').textContent = q.question_type || '';

    const flagged = Boolean(st.flags[q.question_id]);
    const flagBtn = document.getElementById('btn-flag-q');
    flagBtn.textContent = flagged ? '★ 已标纠结' : '☆ 标记纠结';
    flagBtn.className = 'btn btn-sm ' + (flagged ? 'badge-warn' : '');

    const matWrap = document.getElementById('q-material-wrap');
    if (q.material) {
      matWrap.classList.remove('hidden');
      document.getElementById('q-material-content').textContent = q.material;
    } else {
      matWrap.classList.add('hidden');
    }

    document.getElementById('q-stem-content').textContent = q.stem;

    const chosen = st.answers[q.question_id] || '';
    const qGrade = gradeMap[q.question_id];

    document.getElementById('q-options-wrap').innerHTML = Object.entries(q.options || {}).map(([key, text]) => {
      let cls = 'opt-item';
      if (qGrade) {
        if (key === qGrade.correct_answer) cls += ' graded-correct';
        else if (key === chosen && !qGrade.is_correct) cls += ' graded-wrong';
      } else if (chosen === key) {
        cls += ' selected';
      }
      return `<button type="button" data-opt="${esc(key)}" ${g ? 'disabled' : ''} class="${cls}"><span class="opt-key mono">${esc(key)}</span><span>${esc(text)}</span></button>`;
    }).join('');

    document.querySelectorAll('#q-options-wrap [data-opt]').forEach(btn => {
      btn.addEventListener('click', () => chooseOption(btn.getAttribute('data-opt')));
    });

    const revBox = document.getElementById('q-inline-review');
    if (qGrade) {
      revBox.classList.remove('hidden');
      const taxonomy = (CATALOG && CATALOG.error_taxonomy) || [];
      const ebCur = state.errorBook[q.question_id] || {};
      const curReason = ebCur.error_reason || qGrade.error_reason || '概念不清';
      const curNote = ebCur.user_note || qGrade.user_note || '';
      revBox.innerHTML = `
        <div class="toolbar-strip">
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
            <span class="badge ${qGrade.is_correct ? 'badge-live' : 'badge-err'}">${qGrade.is_correct ? '✓ 回答正确' : '✗ 回答错误'}</span>
            <span style="font-size:0.86rem;">你的答案：<strong class="mono">${esc(qGrade.user_answer || '未答')}</strong> ｜ 正确答案：<strong class="mono" style="color:var(--ok);">${esc(qGrade.correct_answer)}</strong></span>
            <span style="font-size:0.8rem;color:var(--text-secondary);" class="tabular">耗时 ${qGrade.seconds_spent}s</span>
          </div>
          ${qGrade.next_review_date ? `<span class="badge badge-warn">下次复测：${esc(qGrade.next_review_date)}</span>` : ''}
        </div>
        <div style="font-size:0.88rem;"><strong>考点：</strong>${esc(qGrade.knowledge_point)}</div>
        <div style="font-size:0.88rem;line-height:1.65;"><strong>解析：</strong>${esc(qGrade.explanation)}</div>
        ${qGrade.fast_method ? `<div style="font-size:0.86rem;padding:9px 12px;border-radius:var(--radius-sm);background:var(--bg-surface);border:1px solid var(--border-subtle);"><strong>⚡ 考场实战速解：</strong>${esc(qGrade.fast_method)}</div>` : ''}
        ${!qGrade.is_correct ? `
          <div style="padding-top:8px;border-top:1px solid var(--border-subtle);display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
            <label style="font-size:0.8rem;font-weight:600;">直接改错因：</label>
            <select id="inline-err-reason" class="select" style="padding:5px 8px;font-size:0.82rem;">
              ${taxonomy.map(r => `<option value="${esc(r)}" ${r === curReason ? 'selected' : ''}>${esc(r)}</option>`).join('')}
            </select>
            <input id="inline-err-note" type="text" class="input" value="${esc(curNote)}" placeholder="写下复盘笔记..." style="flex:1;min-width:180px;padding:5px 10px;font-size:0.82rem;" />
            <button id="btn-save-inline-err" type="button" class="btn btn-primary btn-sm">保存并同步</button>
          </div>
        ` : ''}
      `;
      const saveBtn = document.getElementById('btn-save-inline-err');
      if (saveBtn) {
        saveBtn.addEventListener('click', () => {
          saveErrorEdit(q.question_id, document.getElementById('inline-err-reason').value, document.getElementById('inline-err-note').value);
        });
      }
    } else {
      revBox.classList.add('hidden');
    }

    document.getElementById('answer-sheet').innerHTML = paper.questions.map((item, idx) => {
      const ans = st.answers[item.question_id] || '';
      const qg = gradeMap[item.question_id];
      const sec = Math.floor((st.perQMs[item.question_id] || 0) / 1000);
      let cls = 'sheet-cell tabular';
      if (qg) cls += qg.is_correct ? ' graded-ok' : ' graded-err';
      else if (ans) cls += ' answered';
      if (idx === st.currentIndex) cls += ' current';
      return `<button type="button" data-jump="${idx}" class="${cls}"><div class="mono" style="font-size:0.78rem;font-weight:700;">${idx + 1}${ans ? '·' + esc(ans) : ''}</div><div class="mono" style="font-size:0.7rem;opacity:0.82;">${sec}s</div>${st.flags[item.question_id] ? '<span class="sheet-dot" style="background:var(--warn)"></span>' : ''}</button>`;
    }).join('');

    document.querySelectorAll('#answer-sheet [data-jump]').forEach(b => {
      b.addEventListener('click', () => jumpTo(Number(b.getAttribute('data-jump'))));
    });

    document.getElementById('btn-prev-question').disabled = st.currentIndex === 0;
    document.getElementById('btn-next-question').textContent =
      st.currentIndex === paper.questions.length - 1 ? (g ? '已到末题' : '末题 · 交卷并批改') : '下一题 →';

    renderTimers();
  }

  function jumpTo(idx) {
    const paper = getPaper();
    const st = getDraft(paper);
    if (!paper || !st || idx < 0 || idx >= paper.questions.length) return;
    flushClock();
    st.currentIndex = idx;
    saveLocal();
    renderPractice();
  }

  function chooseOption(key) {
    const paper = getPaper();
    const st = getDraft(paper);
    if (!paper || !st || st.gradedRecord) return;
    if (!timerRunning) startClock();
    else flushClock();
    const q = paper.questions[st.currentIndex];
    if (st.answers[q.question_id] === key) delete st.answers[q.question_id];
    else st.answers[q.question_id] = key;
    saveLocal();
    renderPractice();
  }

  async function submitPaper() {
    const paper = getPaper();
    if (!paper) return;
    flushClock();
    pauseClock();
    const st = getDraft(paper);
    const vault = decodeVault();
    const nowIso = new Date().toISOString();
    const sessionId = 'GP-' + paper.paper_id + '-' + nowIso.slice(0, 19).replace(/[-:T]/g, '');

    let correct = 0;
    let totalSec = 0;
    const details = [];
    const cloudAnswers = [];

    paper.questions.forEach((q, idx) => {
      const v = vault[q.question_id] || {};
      const ua = String(st.answers[q.question_id] || '').trim().toUpperCase();
      const ca = String(v.answer || '').trim().toUpperCase();
      const isOk = Boolean(ua) && ua === ca;
      const sec = Math.max(1, Math.round((st.perQMs[q.question_id] || 0) / 1000));
      totalSec += sec;
      if (isOk) correct += 1;
      const reason = isOk ? '' : (sec > (q.target_seconds || 60) * 1.35 ? '时间不足' : '概念不清');
      const rid = 'ATT-' + sessionId.slice(-8) + '-' + String(idx + 1).padStart(2, '0');

      const recObj = {
        record_id: rid,
        session_id: sessionId,
        attempted_at: nowIso,
        question_id: q.question_id,
        paper_id: paper.paper_id,
        bank_type: q.bank_type,
        module: q.module,
        question_type: q.question_type,
        knowledge_point: v.knowledge_point || '',
        attempt_no: (state.attempts || []).filter(a => a.question_id === q.question_id).length + 1,
        user_answer: ua || '未答',
        correct_answer: ca,
        is_correct: isOk,
        seconds_spent: sec,
        error_reason: reason,
        notes: st.flags[q.question_id] ? '标记纠结' : '',
        fast_method: v.fast_method || ''
      };
      state.attempts.push(recObj);
      cloudAnswers.push(recObj);

      // Update local error book immediately
      const curErr = state.errorBook[q.question_id];
      let nextReview = null;
      if (!isOk) {
        nextReview = addDays(INTERVALS[0]);
        state.errorBook[q.question_id] = {
          question_id: q.question_id,
          paper_id: paper.paper_id,
          module: q.module,
          question_type: q.question_type,
          knowledge_point: v.knowledge_point || '',
          wrong_count: (curErr ? Number(curErr.wrong_count || 0) : 0) + 1,
          review_stage: 0,
          next_review_date: nextReview,
          status: 'active',
          error_reason: reason,
          user_note: (curErr && curErr.user_note) || '',
          fast_method: v.fast_method || ''
        };
      } else if (curErr && curErr.status === 'active') {
        const nextStage = Number(curErr.review_stage || 0) + 1;
        curErr.review_stage = nextStage;
        if (nextStage >= INTERVALS.length) {
          curErr.status = 'mastered';
          curErr.next_review_date = '';
        } else {
          curErr.next_review_date = addDays(INTERVALS[nextStage]);
        }
      }

      details.push({
        question_id: q.question_id,
        user_answer: ua || '未答',
        correct_answer: ca,
        is_correct: isOk,
        seconds_spent: sec,
        knowledge_point: v.knowledge_point || '',
        explanation: v.explanation || '',
        fast_method: v.fast_method || '',
        error_reason: reason,
        user_note: (state.errorBook[q.question_id] && state.errorBook[q.question_id].user_note) || '',
        next_review_date: nextReview
      });
    });

    st.gradedRecord = {
      session_id: sessionId,
      synced_to_cloud: false,
      total_questions: details.length,
      correct_count: correct,
      accuracy: Number((correct / Math.max(1, details.length)).toFixed(4)),
      total_seconds: totalSec,
      avg_seconds: Number((totalSec / Math.max(1, details.length)).toFixed(1)),
      details: details
    };
    saveLocal();
    renderAll();

    // Auto-push to Google Sheets if connected
    if (cloudCfg.url) {
      showToast('已批改！正在自动同步写入你的 Google 表格...');
      const resp = await postToCloud({
        action: 'submit_session',
        session_id: sessionId,
        paper_id: paper.paper_id,
        attempted_at: nowIso,
        answers: cloudAnswers
      });
      if (resp && resp.status === 'ok') {
        st.gradedRecord.synced_to_cloud = true;
        saveLocal();
        renderAll();
        showToast('✓ 已自动写入 Google 表格！Antigravity 和 ChatGPT 现在可直接读取');
      } else {
        showToast('已在本机批改保存，但云端同步失败：' + (resp && resp.error || '网络错误'));
      }
    } else {
      showToast(`自动批改完成：${correct}/${details.length}（已本地保存，点右上角连接 Google 表格可自动上云）`);
    }
  }

  async function saveErrorEdit(qid, reason, note) {
    if (state.errorBook[qid]) {
      state.errorBook[qid].error_reason = reason;
      state.errorBook[qid].user_note = note;
    }
    saveLocal();
    renderErrorBook();
    if (cloudCfg.url) {
      const resp = await postToCloud({ action: 'update_error', question_id: qid, error_reason: reason, user_note: note });
      if (resp && resp.status === 'ok') showToast('✓ 错因与笔记已自动写入 Google 表格');
      else showToast('已本地保存，云端同步失败：' + (resp && resp.error || ''));
    } else {
      showToast('✓ 已保存至本机浏览器（绑定 Google 表格后自动上云）');
    }
  }

  function renderErrorBook() {
    const items = Object.values(state.errorBook || {});
    const active = items.filter(i => i.status === 'active');
    const taxonomy = (CATALOG && CATALOG.error_taxonomy) || [];
    document.getElementById('error-count-badge').textContent = `${active.length} 道活跃错题`;
    const box = document.getElementById('error-items-container');
    if (!items.length) {
      box.innerHTML = `<div class="card" style="color:var(--text-secondary);font-size:0.88rem;">当前错题本为空。连接你的 Google 表格后，之前保存的 3 道诊断错题会自动加载到这里。</div>`;
      return;
    }
    box.innerHTML = items.map(it => `
      <div class="card" style="display:flex;flex-direction:column;gap:10px;">
        <div class="toolbar-strip">
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
            <span class="badge badge-brand mono">${esc(it.question_id)}</span>
            <strong>${esc(it.knowledge_point)}</strong>
            <span class="badge">${esc(it.question_type)}</span>
          </div>
          <div style="font-size:0.8rem;" class="tabular">
            下次复习：<strong>${esc(it.next_review_date || '已掌握')}</strong> · 阶段 S${it.review_stage || 0} · 错 ${it.wrong_count || 1} 次
          </div>
        </div>
        ${it.fast_method ? `<div style="font-size:0.84rem;color:var(--text-secondary);">⚡ 考场速解：${esc(it.fast_method)}</div>` : ''}
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding-top:8px;border-top:1px solid var(--border-subtle);">
          <select data-eb-sel="${esc(it.question_id)}" class="select" style="padding:5px 8px;font-size:0.82rem;">
            ${taxonomy.map(r => `<option value="${esc(r)}" ${r === it.error_reason ? 'selected' : ''}>${esc(r)}</option>`).join('')}
          </select>
          <input data-eb-note="${esc(it.question_id)}" type="text" class="input" value="${esc(it.user_note || '')}" placeholder="输入复盘笔记..." style="flex:1;min-width:180px;padding:5px 10px;font-size:0.82rem;" />
          <button type="button" data-eb-save="${esc(it.question_id)}" class="btn btn-primary btn-sm">保存并同步</button>
        </div>
      </div>
    `).join('');

    box.querySelectorAll('[data-eb-save]').forEach(btn => {
      btn.addEventListener('click', () => {
        const qid = btn.getAttribute('data-eb-save');
        saveErrorEdit(qid, box.querySelector(`[data-eb-sel="${qid}"]`).value, box.querySelector(`[data-eb-note="${qid}"]`).value);
      });
    });
  }

  function renderAnalytics() {
    const mods = {};
    ((CATALOG && CATALOG.modules) || []).forEach(m => {
      mods[m.id] = { name: m.name, attempts: 0, correct: 0, sec: 0, target: m.target_seconds_per_q };
    });
    let total = 0, ok = 0, secSum = 0;
    (state.attempts || []).forEach(a => {
      total += 1;
      if (a.is_correct) ok += 1;
      secSum += Number(a.seconds_spent || 0);
      if (mods[a.module]) {
        mods[a.module].attempts += 1;
        if (a.is_correct) mods[a.module].correct += 1;
        mods[a.module].sec += Number(a.seconds_spent || 0);
      }
    });

    document.getElementById('analytics-kpis').innerHTML = [
      { k: '累计作答题次', v: `${total} 题` },
      { k: '综合正确率', v: total ? ((ok / total) * 100).toFixed(1) + '%' : '--' },
      { k: '平均单题耗时', v: total ? (secSum / total).toFixed(1) + ' 秒/题' : '--' },
      { k: '活跃错题数', v: Object.values(state.errorBook || {}).filter(i => i.status === 'active').length + ' 题' }
    ].map(x => `<div class="card"><div style="font-size:0.78rem;color:var(--text-secondary);">${esc(x.k)}</div><div class="kpi-val tabular">${esc(x.v)}</div></div>`).join('');

    document.getElementById('analytics-tbody').innerHTML = Object.values(mods).map(m => {
      const avg = m.attempts ? (m.sec / m.attempts).toFixed(1) : null;
      const over = avg && Number(avg) > m.target;
      return `
        <tr>
          <td><strong>${esc(m.name)}</strong></td>
          <td style="text-align:right;">${m.attempts}</td>
          <td style="text-align:right;">${m.correct}</td>
          <td style="text-align:right;">${m.attempts ? ((m.correct / m.attempts) * 100).toFixed(1) + '%' : '--'}</td>
          <td style="text-align:right;${over ? 'color:var(--err);font-weight:700;' : ''}">${avg ? avg + 's' : '--'}</td>
          <td style="text-align:right;color:var(--text-muted);">≤ ${m.target}s</td>
        </tr>
      `;
    }).join('');
  }

  function renderAffairs() {
    document.querySelectorAll('.ca-scope-btn').forEach(b => b.classList.toggle('btn-primary', b.getAttribute('data-scope') === caScope));
    const items = ((CATALOG && CATALOG.current_affairs) || []).filter(c => caScope === 'all' || c.scope === caScope);
    document.getElementById('affairs-container').innerHTML = items.map(c => `
      <details class="card">
        <summary style="cursor:pointer;font-weight:700;display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;">
          <span><span class="badge ${c.scope === 'jiangxi' ? 'badge-brand' : ''}" style="margin-right:6px;">${c.scope === 'jiangxi' ? '江西时政' : '全国时政'}</span>${esc(c.title)}</span>
          <span style="font-size:0.78rem;color:var(--text-muted);font-weight:400;" class="tabular">发布：${esc(c.publish_date)}</span>
        </summary>
        <div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border-subtle);white-space:pre-line;font-size:0.88rem;">${esc(c.markdown)}</div>
      </details>
    `).join('');
  }

  function renderPlan() {
    document.getElementById('prof-paper-type').value = state.profile.target_paper_type || '待确认（省市综合管理 / 县乡基层综合管理 / 行政执法）';
    document.getElementById('prof-weekday-min').value = state.profile.weekday_minutes || 90;
    document.getElementById('prof-weekend-min').value = state.profile.weekend_minutes || 240;

    const tasks = state.dailyTasks || [];
    document.getElementById('today-tasks-list').innerHTML = tasks.length
      ? tasks.map(t => {
          const done = t.status === 'completed';
          return `<label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:var(--radius-md);background:var(--bg-subtle);cursor:pointer;">
            <span style="display:flex;align-items:center;gap:10px;"><input type="checkbox" data-task-cb="${esc(t.task_id)}" ${done ? 'checked' : ''} /><span style="${done ? 'text-decoration:line-through;color:var(--text-muted);' : 'font-weight:500;'}">${esc(t.title)}</span></span>
            <span class="badge tabular">~${t.estimated_minutes} min</span>
          </label>`;
        }).join('')
      : '<div style="font-size:0.84rem;color:var(--text-muted);">绑定 Google 表格后自动拉取你的每日待办清单。</div>';

    document.querySelectorAll('[data-task-cb]').forEach(cb => {
      cb.addEventListener('change', async () => {
        const tid = cb.getAttribute('data-task-cb');
        const stVal = cb.checked ? 'completed' : 'pending';
        const item = (state.dailyTasks || []).find(t => t.task_id === tid);
        if (item) item.status = stVal;
        saveLocal();
        renderPlan();
        if (cloudCfg.url) {
          await postToCloud({ action: 'toggle_task', task_id: tid, status: stVal });
          showToast('✓ 待办状态已自动同步至 Google 表格');
        }
      });
    });

    document.getElementById('phases-grid').innerHTML = ((CATALOG && CATALOG.phases) || []).map(p => `
      <div style="padding:12px;border-radius:var(--radius-md);background:var(--bg-subtle);border:1px solid var(--border-subtle);">
        <div style="font-weight:700;font-size:0.9rem;">${esc(p.name)}</div>
        <div style="font-size:0.78rem;color:var(--text-muted);margin:3px 0 8px;">${esc(p.estimated_window)}</div>
        <ul style="margin:0;padding-left:18px;font-size:0.82rem;">${(p.goals || []).map(g => `<li>${esc(g)}</li>`).join('')}</ul>
      </div>
    `).join('');
  }

  function renderAll() {
    renderPaperSelect();
    renderPractice();
    renderErrorBook();
    renderAnalytics();
    renderAffairs();
    renderPlan();
  }

  function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.getAttribute('data-tab') === tab));
    ['practice', 'errors', 'analytics', 'affairs', 'plan'].forEach(id => {
      document.getElementById('panel-' + id).classList.toggle('hidden', id !== tab);
    });
  }

  // Event listeners
  document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => switchTab(b.getAttribute('data-tab'))));
  document.getElementById('btn-toggle-timer').addEventListener('click', () => timerRunning ? pauseClock() : startClock());
  document.getElementById('btn-resume-guard').addEventListener('click', () => {
    const st = getDraft(getPaper());
    if (st && st.gradedRecord) { renderPauseGuard(); return; }
    startClock();
  });
  document.getElementById('paper-select').addEventListener('change', (e) => {
    pauseClock();
    activePaperId = e.target.value;
    startedOnce = false;
    renderPractice();
  });
  document.getElementById('btn-prev-question').addEventListener('click', () => {
    const st = getDraft(getPaper());
    if (st && st.currentIndex > 0) jumpTo(st.currentIndex - 1);
  });
  document.getElementById('btn-next-question').addEventListener('click', () => {
    const paper = getPaper();
    const st = getDraft(paper);
    if (!paper || !st) return;
    if (st.currentIndex < paper.questions.length - 1) jumpTo(st.currentIndex + 1);
    else if (!st.gradedRecord) submitPaper();
  });
  document.getElementById('btn-flag-q').addEventListener('click', () => {
    const paper = getPaper();
    const st = getDraft(paper);
    if (!paper || !st || st.gradedRecord) return;
    const q = paper.questions[st.currentIndex];
    st.flags[q.question_id] = !st.flags[q.question_id];
    saveLocal();
    renderPractice();
  });
  document.getElementById('btn-submit-paper').addEventListener('click', submitPaper);
  document.getElementById('btn-reset-draft').addEventListener('click', () => {
    const paper = getPaper();
    if (!paper) return;
    pauseClock();
    delete state.drafts[paper.paper_id];
    saveLocal();
    renderPractice();
  });
  document.getElementById('btn-retake').addEventListener('click', () => {
    const paper = getPaper();
    if (!paper) return;
    state.drafts[paper.paper_id] = { currentIndex: 0, totalMs: 0, perQMs: {}, answers: {}, flags: {}, retaking: true, gradedRecord: null };
    startedOnce = false;
    saveLocal();
    renderAll();
    startClock();
  });

  document.getElementById('btn-open-cloud-config').addEventListener('click', () => {
    const drawer = document.getElementById('cloud-config-drawer');
    drawer.classList.toggle('hidden');
    document.getElementById('input-gas-url').value = cloudCfg.url || '';
    document.getElementById('input-gas-token').value = cloudCfg.token || '';
  });

  document.getElementById('btn-save-cloud-config').addEventListener('click', async () => {
    const url = document.getElementById('input-gas-url').value.trim();
    const token = document.getElementById('input-gas-token').value.trim();
    const msg = document.getElementById('cloud-config-msg');
    if (!url.startsWith('https://script.google.com/')) {
      msg.textContent = '请输入有效的 Google Apps Script Web 应用网址（以 https://script.google.com/ 开头）';
      return;
    }
    cloudCfg = { url, token };
    saveCloudCfg();
    msg.textContent = '正在测试连接并拉取云端数据...';
    const ok = await syncFromCloud(false);
    if (ok) {
      msg.textContent = '✓ 连接成功！以后每次交卷、改错因、改笔记都会自动同步到你的 Google 表格。';
      setTimeout(() => document.getElementById('cloud-config-drawer').classList.add('hidden'), 1500);
    } else {
      msg.textContent = '连接失败，请确认 Apps Script 部署权限已设为「所有人」且口令一致。';
    }
  });

  document.getElementById('btn-sync-now').addEventListener('click', () => syncFromCloud(false));
  document.querySelectorAll('.ca-scope-btn').forEach(b => b.addEventListener('click', () => { caScope = b.getAttribute('data-scope'); renderAffairs(); }));

  document.getElementById('btn-save-profile').addEventListener('click', async () => {
    state.profile.target_paper_type = document.getElementById('prof-paper-type').value;
    state.profile.weekday_minutes = Number(document.getElementById('prof-weekday-min').value || 90);
    state.profile.weekend_minutes = Number(document.getElementById('prof-weekend-min').value || 240);
    saveLocal();
    if (cloudCfg.url) {
      const resp = await postToCloud(Object.assign({ action: 'update_profile' }, state.profile));
      if (resp && resp.status === 'ok') showToast('✓ 考生画像已自动写入 Google 表格');
    } else {
      showToast('✓ 画像已本地保存');
    }
  });

  window.addEventListener('keydown', (e) => {
    if (activeTab !== 'practice') return;
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag)) return;
    const k = e.key.toUpperCase();
    if (['A', 'B', 'C', 'D'].includes(k)) { e.preventDefault(); chooseOption(k); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); document.getElementById('btn-next-question').click(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); document.getElementById('btn-prev-question').click(); }
    else if (k === 'F') { e.preventDefault(); document.getElementById('btn-flag-q').click(); }
  });

  setInterval(() => { if (timerRunning) { flushClock(); renderTimers(); } }, 250);
  setInterval(() => { if (timerRunning) saveLocal(); }, 4000);

  // Boot
  (async function init() {
    loadLocal();
    const res = await fetch('./data/catalog.json?v=20261222181921', { cache: 'no-store' });
    CATALOG = await res.json();
    rebuildPaperList();
    renderAll();
    if (cloudCfg.url) {
      await syncFromCloud(true);
    }
  })();
})();
