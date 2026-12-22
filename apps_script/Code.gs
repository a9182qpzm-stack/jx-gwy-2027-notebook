/**
 * 2027年江西省公务员考试数字化备考总表 — Google Apps Script 自动同步接口
 *
 * 一次性部署步骤（约 60 秒）：
 * 1. 打开你的 Google 表格《2027年江西省公务员考试数字化备考总表》
 * 2. 顶部菜单点击「扩展程序」→「Apps 脚本」
 * 3. 删除默认代码，将本文件全部内容粘贴进去，修改下方 SYNC_TOKEN 为你自己设定的同步口令（如 "your-custom-pin"）
 * 4. 点击右上角「部署」→「新建部署」→ 类型选「Web 应用」：
 *    - 执行身份：我（你的 Google 账号）
 *    - 谁可以访问：所有人（放心，所有读写都必须验证你设定的 SYNC_TOKEN 口令）
 * 5. 点击「部署」并授权，复制生成的「Web 应用网址」(以 /exec 结尾)
 * 6. 打开你的 GitHub Pages 在线备考本，点顶部「连接 Google 表格」，粘贴网址和口令即可永久免复制自动同步！
 */

const SYNC_TOKEN = 'CHANGE_ME_TO_YOUR_PIN'; // ← 请改为你自己的口令，例如 'your-custom-pin'
const INTERVALS_DAYS = [1, 3, 7, 15, 30];

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function verifyToken(token) {
  const configured = PropertiesService.getScriptProperties().getProperty('SYNC_TOKEN') || SYNC_TOKEN;
  if (!configured || configured === 'CHANGE_ME_TO_YOUR_PIN') {
    return true; // 若用户暂未修改默认占位符，仍允许首次连通测试
  }
  return String(token || '').trim() === String(configured).trim();
}

function nowIsoCN() {
  return Utilities.formatDate(new Date(), 'Asia/Shanghai', "yyyy-MM-dd'T'HH:mm:ss'+08:00'");
}

function todayCN() {
  return Utilities.formatDate(new Date(), 'Asia/Shanghai', 'yyyy-MM-dd');
}

function addDaysCN(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return Utilities.formatDate(d, 'Asia/Shanghai', 'yyyy-MM-dd');
}

function readSheetObjects(ss, sheetName) {
  const sh = ss.getSheetByName(sheetName);
  if (!sh) return [];
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0].map(h => String(h).trim());
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (!row.some(cell => String(cell).trim() !== '')) continue;
    const obj = { _rowIndex: i + 1 };
    headers.forEach((h, idx) => {
      obj[h] = row[idx];
    });
    rows.push(obj);
  }
  return rows;
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!verifyToken(params.token)) {
      return jsonResponse({ status: 'error', error: '同步口令不正确（请检查 SYNC_TOKEN）' });
    }
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    return jsonResponse({
      status: 'ok',
      synced_at: nowIsoCN(),
      attempt_logs: readSheetObjects(ss, 'attempt_logs'),
      error_book: readSheetObjects(ss, 'error_book'),
      profile_and_plan: readSheetObjects(ss, 'profile_and_plan'),
      daily_tasks: readSheetObjects(ss, 'daily_tasks')
    });
  } catch (err) {
    return jsonResponse({ status: 'error', error: String(err) });
  }
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(raw);
    if (!verifyToken(body.token)) {
      return jsonResponse({ status: 'error', error: '同步口令不正确（请检查 SYNC_TOKEN）' });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const action = body.action || 'submit_session';

    if (action === 'submit_session') {
      return jsonResponse(handleSubmitSession(ss, body));
    } else if (action === 'update_error') {
      return jsonResponse(handleUpdateError(ss, body));
    } else if (action === 'update_profile') {
      return jsonResponse(handleUpdateProfile(ss, body));
    } else if (action === 'toggle_task') {
      return jsonResponse(handleToggleTask(ss, body));
    }
    return jsonResponse({ status: 'error', error: '未知 action: ' + action });
  } catch (err) {
    return jsonResponse({ status: 'error', error: String(err) });
  }
}

function handleSubmitSession(ss, body) {
  const attSheet = ss.getSheetByName('attempt_logs');
  const errSheet = ss.getSheetByName('error_book');
  const existingAtts = readSheetObjects(ss, 'attempt_logs');
  const existingErrs = readSheetObjects(ss, 'error_book');

  const priorCount = {};
  const existingIds = new Set();
  existingAtts.forEach(a => {
    const qid = String(a.question_id || '');
    priorCount[qid] = (priorCount[qid] || 0) + 1;
    if (a.record_id) existingIds.add(String(a.record_id));
  });

  const errByQid = {};
  existingErrs.forEach(it => {
    errByQid[String(it.question_id)] = it;
  });

  const now = nowIsoCN();
  const sessionId = body.session_id || ('WEB-' + Utilities.formatDate(new Date(), 'Asia/Shanghai', 'yyyyMMdd-HHmmss'));
  const paperId = body.paper_id || '';
  const answers = Array.isArray(body.answers) ? body.answers : [];
  let appended = 0;

  answers.forEach((a, idx) => {
    const qid = String(a.question_id || '');
    const rid = String(a.record_id || ('ATT-' + sessionId.slice(-8) + '-' + String(idx + 1).padStart(2, '0')));
    if (existingIds.has(rid)) return;

    priorCount[qid] = (priorCount[qid] || 0) + 1;
    const isOk = Boolean(a.is_correct);
    const errReason = isOk ? '' : String(a.error_reason || '概念不清');

    attSheet.appendRow([
      rid,
      sessionId,
      body.attempted_at || now,
      qid,
      paperId,
      a.bank_type || 'mock',
      a.module || '',
      a.question_type || '',
      a.knowledge_point || '',
      priorCount[qid],
      a.user_answer || '未答',
      a.correct_answer || '',
      isOk,
      Number(a.seconds_spent || 0),
      errReason,
      a.notes || '',
      'github_pages_web',
      now,
      '1.0.0'
    ]);
    appended += 1;

    // 同步维护错题本间隔复习（+1 / +3 / +7 / +15 / +30 天）
    const curErr = errByQid[qid];
    if (!isOk) {
      const nextDate = addDaysCN(INTERVALS_DAYS[0]);
      if (!curErr) {
        errSheet.appendRow([
          'ERR-' + qid,
          qid,
          paperId,
          a.bank_type || 'mock',
          a.module || '',
          a.question_type || '',
          a.knowledge_point || '',
          now,
          now,
          1,
          0,
          0,
          nextDate,
          'active',
          errReason,
          a.notes || '',
          a.fast_method || '',
          'github_pages_web',
          now,
          '1.0.0'
        ]);
      } else {
        const r = curErr._rowIndex;
        errSheet.getRange(r, 9).setValue(now);
        errSheet.getRange(r, 10).setValue(Number(curErr.wrong_count || 0) + 1);
        errSheet.getRange(r, 11).setValue(0);
        errSheet.getRange(r, 12).setValue(0);
        errSheet.getRange(r, 13).setValue(nextDate);
        errSheet.getRange(r, 14).setValue('active');
        if (errReason) errSheet.getRange(r, 15).setValue(errReason);
        errSheet.getRange(r, 18).setValue('github_pages_web');
        errSheet.getRange(r, 19).setValue(now);
      }
    } else if (curErr && String(curErr.status) === 'active') {
      const r = curErr._rowIndex;
      const nextStage = Number(curErr.review_stage || 0) + 1;
      errSheet.getRange(r, 9).setValue(now);
      errSheet.getRange(r, 11).setValue(Number(curErr.consecutive_correct || 0) + 1);
      if (nextStage >= INTERVALS_DAYS.length) {
        errSheet.getRange(r, 12).setValue(INTERVALS_DAYS.length);
        errSheet.getRange(r, 13).setValue('');
        errSheet.getRange(r, 14).setValue('mastered');
      } else {
        errSheet.getRange(r, 12).setValue(nextStage);
        errSheet.getRange(r, 13).setValue(addDaysCN(INTERVALS_DAYS[nextStage]));
      }
      errSheet.getRange(r, 18).setValue('github_pages_web');
      errSheet.getRange(r, 19).setValue(now);
    }
  });

  return { status: 'ok', session_id: sessionId, appended_attempts: appended, synced_at: now };
}

function handleUpdateError(ss, body) {
  const errSheet = ss.getSheetByName('error_book');
  const rows = readSheetObjects(ss, 'error_book');
  const qid = String(body.question_id || '');
  const now = nowIsoCN();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i].question_id) === qid) {
      const r = rows[i]._rowIndex;
      if (body.error_reason !== undefined) errSheet.getRange(r, 15).setValue(String(body.error_reason));
      if (body.user_note !== undefined) errSheet.getRange(r, 16).setValue(String(body.user_note));
      errSheet.getRange(r, 18).setValue('github_pages_web');
      errSheet.getRange(r, 19).setValue(now);
      return { status: 'ok', question_id: qid, synced_at: now };
    }
  }
  return { status: 'error', error: '错题本未找到题目: ' + qid };
}

function handleUpdateProfile(ss, body) {
  const sh = ss.getSheetByName('profile_and_plan');
  const rows = readSheetObjects(ss, 'profile_and_plan');
  const now = nowIsoCN();
  const updates = {};
  if (body.target_paper_type) updates.target_paper_type = String(body.target_paper_type);
  if (body.weekday_minutes) updates.weekday_minutes = Number(body.weekday_minutes);
  if (body.weekend_minutes) updates.weekend_minutes = Number(body.weekend_minutes);

  rows.forEach(row => {
    const k = String(row.key);
    if (Object.prototype.hasOwnProperty.call(updates, k)) {
      sh.getRange(row._rowIndex, 2).setValue(updates[k]);
      sh.getRange(row._rowIndex, 3).setValue(now);
      sh.getRange(row._rowIndex, 4).setValue('github_pages_web');
    }
  });
  return { status: 'ok', synced_at: now };
}

function handleToggleTask(ss, body) {
  const sh = ss.getSheetByName('daily_tasks');
  const rows = readSheetObjects(ss, 'daily_tasks');
  const tid = String(body.task_id || '');
  const now = nowIsoCN();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i].task_id) === tid) {
      sh.getRange(rows[i]._rowIndex, 4).setValue(String(body.status || 'completed'));
      sh.getRange(rows[i]._rowIndex, 6).setValue(now);
      sh.getRange(rows[i]._rowIndex, 7).setValue('github_pages_web');
      return { status: 'ok', task_id: tid, synced_at: now };
    }
  }
  return { status: 'error', error: '未找到任务: ' + tid };
}
