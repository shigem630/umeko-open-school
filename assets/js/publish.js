// ===== GITHUB SETTINGS =====
const GH_CONFIG_KEY = 'umeko_os_gh_config';

function getGitHubConfig() {
  try {
    const raw = localStorage.getItem(GH_CONFIG_KEY);
    return raw ? JSON.parse(raw) : { owner: '', repo: '', branch: 'main', token: '' };
  } catch { return { owner: '', repo: '', branch: 'main', token: '' }; }
}

function saveGitHubConfig() {
  if (!requireAdmin()) return;
  const owner = (document.getElementById('gh-owner')?.value || '').trim();
  const repo  = (document.getElementById('gh-repo')?.value  || '').trim();
  const tokenEl = document.getElementById('gh-token');
  const rawToken = (tokenEl?.value || '').trim();
  const saved = getGitHubConfig();
  const token = rawToken || saved.token;

  // 必須項目チェック
  if (!owner) { showToast('GitHubユーザー名を入力してください。（例: shigem630）', 'error'); return; }
  if (!repo)  { showToast('リポジトリ名を入力してください。（例: umeko-open-school）', 'error'); return; }
  if (!token) { showToast('Personal Access Tokenを入力してください。', 'error'); return; }

  localStorage.setItem(GH_CONFIG_KEY, JSON.stringify({ owner, repo, branch: 'main', token }));

  if (tokenEl) {
    tokenEl.value = '';
    tokenEl.placeholder = token ? '（設定済み — 変更する場合のみ入力）' : 'ghp_xxxxxxxxxxxx';
  }
  showToast(`GitHub設定を保存しました（${owner}/${repo}）。`, 'success');
}

// ===== BUILD EXPORT DATA =====
// 公開する slots は今年度分のみ。過去の年度のデータは入試データと一緒に暗号化して共有する（exam.js の buildSharedExamPayload）
function buildExportData() {
  const slots = {};
  allSlots(CURRENT_YEAR).forEach(({ slot }) => {
    const data = safeGet('data_' + slot.id);
    if (data) slots[slot.id] = stripStaffOnlyFields(data);  // 塾名・受験の気持ちなどは暗号化データの方で共有
  });
  const config = getConfig();
  return {
    version: APP_VERSION,
    exportedAt: new Date().toISOString(),
    slots,
    annotations: getAnnotations(),
    approvedComments: getApprovedComments(),
    postSurveys: buildPublicPostSurveys(),  // Formsの事後アンケート（集計＋公開にした自由記述だけ）
    goals: config.goals,
    newVisitorGoal: config.newVisitorGoal || 320
  };
}

// ===== 複数PC対応: GitHub公開データの取り込み =====
// data.json の内容を localStorage に書き込み、どのPCでも最新の公開状態から作業できるようにする
function importPublishedIntoLocal(data) {
  if (!data) return;
  if (data.slots) {
    for (const slotId in data.slots) {
      saveEventData(slotId, data.slots[slotId]);
    }
  }
  if (data.annotations)       saveAnnotations(data.annotations);
  if (data.approvedComments)  saveApprovedComments(data.approvedComments);
  if (data.postSurveys)       safeSet('post_surveys_published', data.postSurveys);
  if (data.examShared)        safeSet('exam_shared', data.examShared);  // 暗号化済みの入試データ（閲覧用パスワードで復号）
  const config = getConfig();
  if (data.goals)          config.goals = { ...config.goals, ...data.goals };
  if (data.newVisitorGoal) config.newVisitorGoal = data.newVisitorGoal;
  saveConfig(config);
  if (data.exportedAt) safeSet('last_synced_at', data.exportedAt);
}

// 公開用の生徒用パスワードの鍵。この端末に無ければ、教職員向けの共有データ → 入力 の順に用意する
// confirmNew: 新しく入力してもらうとき2回入力して確かめる（公開時。打ち間違えると生徒が開けなくなるため）
async function ensureStudentKey({ confirmNew = false, publishedLocked = null } = {}) {
  let key = getStoredStudentKey();
  if (key) return key;
  if (typeof _sharedExamData !== 'undefined' && _sharedExamData && _sharedExamData.studentKey) {
    storeStudentKey(_sharedExamData.studentKey);
    return _sharedExamData.studentKey;
  }
  const pw = prompt('生徒用パスワード（生徒ページを開くときに生徒が入力するもの）を入力してください。\n（この端末では初回のみ）');
  if (!pw || !pw.trim()) return null;
  key = await deriveStudentKey(pw);
  if (publishedLocked) {
    // すでに公開中のデータが開けるか確かめる（打ち間違い防止）
    if (!(await decryptForStudents(publishedLocked, key))) {
      if (!confirm('公開中のデータとパスワードが一致しません。\nこのまま新しいパスワードで公開すると、生徒には新しいパスワードを伝え直す必要があります。続けますか？')) return null;
    }
  } else if (confirmNew) {
    const again = prompt('確認のため、もう一度同じ生徒用パスワードを入力してください。');
    if (again == null || again.trim() !== pw.trim()) { showToast('パスワードが一致しませんでした。公開を中止しました。', 'error'); return null; }
  }
  storeStudentKey(key);
  return key;
}

// 公開用：申込者のデータを生徒用パスワードで暗号化した data.json の形にする。鍵が用意できなければ null
async function buildSealedExportData(payload) {
  let publishedLocked = null;
  try {
    const res = await fetch('./data.json?_=' + Date.now(), { cache: 'no-store' });
    if (res.ok) publishedLocked = (await res.json()).locked || null;
  } catch (_) {}
  const key = await ensureStudentKey({ confirmNew: true, publishedLocked });
  if (!key) return null;
  return sealPublishedData(payload, key);
}

// 教員ページを開いたとき、公開中の data.json がローカルより新しければ取り込む
// 戻り値: 取り込んだら true（別PCの更新を反映した場合など）
async function syncFromGitHubIfNewer() {
  try {
    const res = await fetch('./data.json?_=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return false;
    let data = await res.json();
    const localSynced  = safeGet('last_synced_at') || '';
    const hasLocalData = allSlots(CURRENT_YEAR).some(({ slot }) => safeGet('data_' + slot.id));
    // ローカルにデータが無い、または公開データの方が新しい場合のみ取り込む
    // （ローカルの未公開の編集を上書きしないための条件）
    if (!hasLocalData || (data.exportedAt && data.exportedAt > localSynced)) {
      if (data.locked) {
        // 教職員用の暗号化データを先に取り込み、そこに入っている生徒用の鍵を使えるようにする
        if (data.examShared) { safeSet('exam_shared', data.examShared); await loadSharedExamRecords(); }
        const opened = await openPublishedData(data, await ensureStudentKey({ publishedLocked: data.locked }));
        if (!opened) { showToast('生徒用パスワードが違うため、公開データを読み込めませんでした。', 'error'); return false; }
        data = opened;
      }
      importPublishedIntoLocal(data);
      return true;
    }
  } catch (_) {
    // オフライン・data.json未公開などは無視してローカルデータで継続
  }
  return false;
}

// ===== DOWNLOAD data.json =====
async function downloadPublishData() {
  if (!requireAdmin()) return;
  const payload = buildExportData();
  const exam = await buildSharedExamPayload();
  if (exam.shared) payload.examShared = exam.shared;
  if (!Object.keys(payload.slots).length) {
    showToast('エクスポートするデータがありません。先にCSVをアップロードしてください。', 'error');
    return;
  }
  const sealed = await buildSealedExportData(payload);
  if (!sealed) return;
  const json = JSON.stringify(sealed, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'data.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast('data.json をダウンロードしました。', 'success');
}

// UTF-8 文字列を Base64 に変換（GitHub API 用）
function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

// ===== PUBLISH TO GITHUB =====
async function publishToGitHub() {
  if (!requireAdmin()) return;
  // 入力欄の現在値を優先し、なければ保存済み設定を使う
  const ownerInput = (document.getElementById('gh-owner')?.value || '').trim();
  const repoInput  = (document.getElementById('gh-repo')?.value  || '').trim();
  const tokenInput = (document.getElementById('gh-token')?.value || '').trim();
  const saved      = getGitHubConfig();

  const owner = ownerInput || saved.owner;
  const repo  = repoInput  || saved.repo;
  const token = tokenInput || saved.token; // トークン欄は非表示のため saved から補完

  if (!owner || !repo) {
    showToast('「⚡ GitHub 自動公開」の欄を開いて、ユーザー名・リポジトリ名を入力し「設定を保存」を押してください。', 'error');
    // 設定欄を開いて強調
    const details = document.querySelector('details');
    if (details) { details.open = true; details.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    return;
  }
  if (!token) {
    showToast('Personal Access Tokenを入力して「設定を保存」を押してください。', 'error');
    const details = document.querySelector('details');
    if (details) { details.open = true; details.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    return;
  }

  // 入力値を自動保存（次回から入力不要に）
  localStorage.setItem(GH_CONFIG_KEY, JSON.stringify({ owner, repo, branch: 'main', token }));
  const tokenEl = document.getElementById('gh-token');
  if (tokenEl && tokenInput) {
    tokenEl.value = '';
    tokenEl.placeholder = '（設定済み — 変更する場合のみ入力）';
  }

  const payload = buildExportData();
  if (!Object.keys(payload.slots).length) {
    showToast('公開するデータがありません。先にCSVをアップロードしてください。', 'error');
    return;
  }
  const exam = await buildSharedExamPayload();
  if (exam.shared) payload.examShared = exam.shared;
  // 申込者のデータは生徒用パスワードで暗号化してから置く（data.json は誰でも取得できるため）
  const sealed = await buildSealedExportData(payload);
  if (!sealed) { showToast('生徒用パスワードが用意できないため、公開を中止しました。', 'error'); return; }

  const btn = document.getElementById('gh-publish-btn');
  if (btn) { btn.disabled = true; btn.textContent = '公開中…'; }

  const json    = JSON.stringify(sealed, null, 2);
  const content = utf8ToBase64(json);
  const branch  = 'main';
  const apiBase = `https://api.github.com/repos/${owner}/${repo}`;
  const filePath = 'data.json';
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28'
  };

  try {
    // ファイルが既に存在する場合は今の版（SHA）が必要。ブラウザが1分ほど古い応答を使い回すと
    // 続けて公開したときに「does not match」で失敗するため、毎回取り直し、食い違ったら1回だけやり直す
    const putOnce = async () => {
      let sha = null;
      const getRes = await fetch(`${apiBase}/contents/${filePath}?ref=${encodeURIComponent(branch)}&_=${Date.now()}`, { headers, cache: 'no-store' });
      if (getRes.ok) sha = (await getRes.json()).sha;
      const body = {
        message: `データ更新 ${new Date().toLocaleDateString('ja-JP')}`,
        content,
        branch,
        ...(sha ? { sha } : {})
      };
      return fetch(`${apiBase}/contents/${filePath}`, { method: 'PUT', headers, body: JSON.stringify(body) });
    };
    let putRes = await putOnce();
    if (putRes.status === 409) putRes = await putOnce();

    if (putRes.ok) {
      // このPCが公開した内容を「同期済み」として記録し、次回開いたとき自分の公開を再取込しないようにする
      if (payload.exportedAt) safeSet('last_synced_at', payload.exportedAt);
      if (payload.examShared) safeSet('exam_shared', payload.examShared);
      showToast(`GitHubに公開しました。約30秒後に生徒用ページに反映されます。${exam.note}`, 'success');
    } else {
      const err = await putRes.json();
      showToast(`公開失敗: ${err.message || '不明なエラー'}`, 'error');
    }
  } catch (e) {
    showToast(`公開に失敗しました: ${e.message}`, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🚀 GitHubに公開'; }
  }
}

// ===== INIT (teacher page: restore saved settings) =====
function initPublishUI() {
  const cfg = getGitHubConfig();
  const ownerEl = document.getElementById('gh-owner');
  const repoEl  = document.getElementById('gh-repo');
  const tokenEl = document.getElementById('gh-token');
  if (ownerEl) ownerEl.value = cfg.owner;
  if (repoEl)  repoEl.value  = cfg.repo;
  if (tokenEl) tokenEl.placeholder = cfg.token
    ? '（設定済み — 変更する場合のみ入力）'
    : 'ghp_xxxxxxxxxxxx';

  // 設定が不完全な場合は <details> を自動で開き、未入力欄を赤枠で示す
  const configIncomplete = !cfg.owner || !cfg.repo || !cfg.token;
  const details = document.querySelector('details');
  if (configIncomplete && details) {
    details.open = true;
    if (ownerEl && !cfg.owner) ownerEl.style.outline = '2px solid #C00';
    if (repoEl  && !cfg.repo)  repoEl.style.outline  = '2px solid #C00';
    if (tokenEl && !cfg.token) tokenEl.style.outline  = '2px solid #C00';
  }
}
