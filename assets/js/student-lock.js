// ===== 生徒用パスワードによる data.json の暗号化 =====
// data.json はインターネット上の誰でも取得できるため、申込者のデータ（学校・学年・性別・申込日・ID・感想など）は
// 「生徒用パスワード」から作った鍵で暗号化して置く。生徒ページはパスワードを入れたときだけ復号して表示する。
// パスワードそのものも、パスワードを確かめるための値も data.json・プログラムには置かない（復号できるかで確かめる）。
//   data.json = { version, exportedAt, locked: { v, iv, data }, examShared }  ※examShared は教職員用（別の鍵で暗号化済み）

const STUDENT_LOCK_SALT = 'umeko-open-school/student-lock/v1';  // 変えると公開済みのデータが読めなくなる
const STUDENT_KEY_STORE = 'umeko_os_student_key';               // この端末に保存する鍵（パスワードは保存しない）

function _slB64(bytes) {
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
function _slBytes(b64) {
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

// 生徒用パスワード → 鍵（Base64）。総当たりされにくいよう PBKDF2 を 25万回
async function deriveStudentKey(password) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(String(password).trim()), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(STUDENT_LOCK_SALT), iterations: 250000, hash: 'SHA-256' }, base, 256);
  return _slB64(new Uint8Array(bits));
}

async function _slAesKey(keyB64) {
  return crypto.subtle.importKey('raw', _slBytes(keyB64), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptForStudents(obj, keyB64) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await _slAesKey(keyB64),
    new TextEncoder().encode(JSON.stringify(obj)));
  return { v: 1, iv: _slB64(iv), data: _slB64(new Uint8Array(cipher)) };
}

// 復号できなければ null（パスワード違い）
async function decryptForStudents(locked, keyB64) {
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: _slBytes(locked.iv) },
      await _slAesKey(keyB64), _slBytes(locked.data));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch (_) {
    return null;
  }
}

function getStoredStudentKey() {
  try { return localStorage.getItem(STUDENT_KEY_STORE) || null; } catch (_) { return null; }
}
function storeStudentKey(keyB64) {
  try { localStorage.setItem(STUDENT_KEY_STORE, keyB64); } catch (_) {}
}

// data.json の中身を表示用の形に戻す（暗号化されていない古い形式はそのまま）。鍵が無い・違うときは null
async function openPublishedData(data, keyB64) {
  if (!data || !data.locked) return data;
  if (!keyB64) return null;
  const inner = await decryptForStudents(data.locked, keyB64);
  if (!inner) return null;
  return { ...inner, version: data.version, exportedAt: data.exportedAt, examShared: data.examShared };
}

// 公開用：申込者のデータを暗号化した data.json の形にする
async function sealPublishedData(payload, keyB64) {
  const { version, exportedAt, examShared, ...inner } = payload;
  const out = { version, exportedAt, locked: await encryptForStudents(inner, keyB64) };
  if (examShared) out.examShared = examShared;
  return out;
}
