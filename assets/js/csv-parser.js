function parseCSVFile(file, slotId, onSuccess, onError) {
  // Phase 7-1: derive event year from EVENTS config so date parsing survives year-boundary uploads
  const found = findEventBySlot(slotId);
  const eventYear = found ? new Date(found.event.date).getFullYear() : new Date().getFullYear();

  const reader = new FileReader();

  reader.onload = (e) => {
    try {
      const buf = e.target.result;
      const bom = new Uint8Array(buf).slice(0, 3);
      const isUtf8Bom = bom[0] === 0xEF && bom[1] === 0xBB && bom[2] === 0xBF;
      const encoding = isUtf8Bom ? 'utf-8' : 'shift-jis';
      const text = new TextDecoder(encoding, { fatal: false }).decode(buf);

      Papa.parse(text, {
        header: true,
        skipEmptyLines: true,
        complete: (result) => {
          if (result.errors && result.errors.length > 0) {
            const serious = result.errors.filter(e => e.type !== 'Quotes');
            if (serious.length > 0) {
              onError('CSVの読み込みに失敗しました。ファイルの形式を確認してください。');
              return;
            }
          }

          if (!result.data || result.data.length === 0) {
            onError('CSVにデータが含まれていません。');
            return;
          }

          // 音楽科CSVと普通科CSVの取り違えを防ぐ（専攻・楽器名の列の有無で判定）
          const headers = result.meta && result.meta.fields ? result.meta.fields : [];
          const isMusicCsv = headers.some(h => h.startsWith('専攻') || h.includes('楽器名'));
          const isMusicSlot = /_music$/.test(slotId);
          if (isMusicSlot && !isMusicCsv) {
            onError('音楽科のCSVではないようです（「専攻、楽器名」の列がありません）。ファイルをご確認ください。');
            return;
          }
          if (!isMusicSlot && isMusicCsv) {
            onError('音楽科のCSVです。「音楽科CSV」の欄にアップロードしてください。');
            return;
          }

          const rows = result.data
            .map(row => normalizeRow(row, eventYear))
            .filter(r => r !== null);

          if (rows.length === 0) {
            onError('有効なデータ行が見つかりませんでした。');
            return;
          }

          const data = {
            imported_at: new Date().toISOString(),
            count: rows.length,
            rows: rows
          };

          onSuccess(data);
        },
        error: (err) => {
          onError('ファイルの解析中にエラーが発生しました: ' + err.message);
        }
      });
    } catch (err) {
      onError('ファイルの読み込みに失敗しました。別のファイルをお試しください。');
    }
  };

  reader.onerror = () => {
    onError('ファイルを開くことができませんでした。');
  };

  reader.readAsArrayBuffer(file);
}

// Phase 7-1: accept year parameter so uploads across New Year work correctly
function normalizeRow(raw, year = new Date().getFullYear()) {
  const row = {};

  // Map Japanese column headers to internal keys.
  // CSV_COLUMN_MAP には同一の internalKey に複数の jpKey が登録されている場合がある
  // （例: 中学校 と 小学校 がともに school にマップ）。
  // その場合、対象列が存在するCSVの値を使い、存在しない列の空文字で上書きしない。
  for (const [jpKey, internalKey] of Object.entries(CSV_COLUMN_MAP)) {
    const val = raw[jpKey];
    if (val !== undefined) {
      const trimmed = val.trim();
      // 既にセット済みの非空値は空文字で上書きしない（重複マッピング対策）
      if (row[internalKey] === undefined || trimmed !== '') {
        row[internalKey] = trimmed;
      }
    } else if (!(internalKey in row)) {
      // 対象列がこのCSVに存在しない → まだ未設定なら空文字で初期化
      row[internalKey] = '';
    }
  }

  // ===== フォールバック: 制服試着・個別相談 列のキーワード検出 =====
  // BLENDのアンケート文言は回ごとに変わる（「個人相談/個別相談」、読点の有無、
  // 「希望しますか？」/「申込上限に達したため終了…」など）。CSV_COLUMN_MAP の
  // 完全一致に失敗しても、キーワードで該当列を拾えるようにする。
  if (!row.wants_uniform) {
    for (const [k, v] of Object.entries(raw)) {
      if (k.includes('試着') && (k.includes('希望') || k.includes('終了') || k.includes('上限'))) {
        row.wants_uniform = (v || '').trim();
        break;
      }
    }
  }
  if (!row.wants_consultation) {
    for (const [k, v] of Object.entries(raw)) {
      // 「相談内容をご入力ください」の自由記述欄は対象外（希望可否の列だけ拾う）
      if ((k.includes('相談') || k.includes('面談')) && !k.includes('入力') && !k.includes('内容') && !k.includes('聞きたい') &&
          (k.includes('希望しますか') || k.includes('終了') || k.includes('上限') || /面談.*の希望/.test(k))) {
        row.wants_consultation = (v || '').trim();
        break;
      }
    }
  }

  // 申込上限に達して受付を終了したか（BLENDで質問文が「…上限に達したため終了しました」に変わる）。
  // 終了後の申込者は「キャンセル待ちする／しない」を選ぶ。終了前の回答は 1（はい）/ 2（いいえ）の数字で残る
  const closedCol = test => Object.keys(raw).some(k => test(k) && (k.includes('終了') || k.includes('上限')));
  row.uniform_closed = closedCol(k => k.includes('試着')) ? '1' : '';
  row.consult_closed = closedCol(k => (k.includes('面談') || k.includes('相談')) && !k.includes('聞きたい') && !k.includes('内容')) ? '1' : '';

  // ===== 申込時アンケート（11月の説明会〜）：列名のキーワードで検出 =====
  const findCol = test => Object.keys(raw).find(test);
  const colVal = k => (k && raw[k] != null ? String(raw[k]).trim() : '');
  const pick = (field, test) => { if (!row[field]) { const k = findCol(test); if (k) row[field] = colVal(k); } };
  pick('parent_topics', k => k.includes('保護者') && k.includes('聞きたい') && k.includes('選'));
  pick('child_topics',  k => (k.includes('聞いてみたい') || (k.includes('本人') && k.includes('聞きたい'))) && k.includes('選'));
  pick('teacher_consult_topics', k => k.includes('面談で相談したい'));
  pick('form_filler',   k => k.includes('入力している方'));
  pick('exam_stance',   k => k.includes('受験について') && (k.includes('気持ち') || k.includes('現時点')));
  pick('other_schools', k => k.includes('検討中の学校'));
  pick('other_schools_note', k => k.includes('「その他」を選んだ'));
  // 事後アンケート（11/28〜の追加質問）
  pick('child_feeling',      k => k.includes('お子様ご本人') && k.includes('気持ち'));
  pick('helpful_programs',   k => k.includes('特に参考になった'));
  pick('remaining_concerns', k => k.includes('知りたい・不安'));
  pick('improvement',        k => k.includes('改善してほしい'));
  pick('cram_school',   k => k.includes('通っている塾'));
  pick('satisfaction',  k => k.includes('総合的な満足度'));
  pick('student_run_feedback', k => k.includes('生徒が全権'));
  pick('exam_intent',   k => k.includes('受験（入学）の意欲'));
  pick('free_comment',  k => k.includes('メッセージ」を自由に'));
  // 個別面談で聞きたいこと：個人的な相談を含むため文章は保存せず、分類（タグ）だけ残す
  const interviewCol = findCol(k => k.includes('面談で聞きたい') || (k.includes('相談') && k.includes('聞きたい')));
  if (interviewCol) {
    const text = colVal(interviewCol).normalize('NFKC');
    const tags = INTERVIEW_TOPIC_RULES.filter(([, re]) => re.test(text)).map(([name]) => name);
    if (!text) row.interview_tags = '';
    else if (tags.length) row.interview_tags = tags.join('/');
    else if (/^(なし|特になし|ない|無し|特に無し)|特にな|わからない|分からない/.test(text)) row.interview_tags = '特になし';
    else row.interview_tags = 'その他';
  }

  // 音楽科CSV: 専攻・楽器名（「※管楽器は…」「※管楽器・弦楽器は…」など注記が回ごとに違う）
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('専攻') || k.includes('楽器名')) {
      row.music_major = (v || '').trim();
      break;
    }
  }

  // Parse applied_at date from "M月D日 H時mm分" format using the event year
  row.applied_at = parseAppliedDate(row.applied_at_raw, year);
  delete row.applied_at_raw;

  // Extract prefecture from address (before address is deleted below)
  row.prefecture = extractPrefecture(row.address || '');

  // Remove personal info fields — never stored in localStorage
  for (const field of PERSONAL_INFO_FIELDS) {
    delete row[field];
  }

  // Skip rows with no application number
  if (!row.app_no && !row.blend_id) return null;

  return row;
}

// Phase 7-1: accepts explicit year; falls back to current year if not provided
function parseAppliedDate(raw, year) {
  if (!raw) return null;
  const y = year || new Date().getFullYear();

  // Format: "5月15日 13時43分"
  const jpMatch = raw.match(/(\d+)月(\d+)日/);
  if (jpMatch) {
    const month = parseInt(jpMatch[1], 10);
    const day   = parseInt(jpMatch[2], 10);
    return `${y}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
  }

  // Format: ISO or slash-separated (already contains year)
  const isoMatch = raw.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    const [,iy,m,d] = isoMatch;
    return `${iy}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
  }

  return null;
}

function extractPrefecture(address) {
  const match = address.match(/^(東京都|北海道|(?:京都|大阪)府|.{2,3}県)/);
  return match ? match[1] : (address.slice(0, 3) || '不明');
}
