pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.js';

const STORAGE_INDEX_KEY = 'genka:index';
const STORAGE_PROJECT_PREFIX = 'genka:project:';

let currentProject = null;
let pendingParseResult = null; // インポートプレビュー中のデータ
let reimportTargetKoban = null; // 既存工番への再取込の場合にセット

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function yen(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '';
  const v = Number(n);
  // マイナスは「-」ではなく「▲」で表記する（例: ▲1,234）
  return v < 0 ? '▲' + Math.abs(v).toLocaleString('ja-JP') : v.toLocaleString('ja-JP');
}

// yen()の結果に¥記号を付ける。マイナスの場合は「¥▲1,234」ではなく「▲¥1,234」に
// なるよう、▲を¥記号より前に出す。
function yenMark(n) {
  const s = yen(n);
  if (!s) return s;
  return s.startsWith('▲') ? '▲¥' + s.slice(1) : '¥' + s;
}

// 金額入力欄の文字列を数値にする。先頭の ▲ / △ / - / −（全角含む）はマイナスとして扱う。
// 数字が1つも無ければ null を返す。
function parseMoneyText(s) {
  const t = String(s ?? '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  const digits = t.replace(/[^0-9]/g, '');
  if (digits === '') return null;
  const n = Number(digits);
  return /^\s*[▲△\-－−]/.test(t) && n !== 0 ? -n : n;
}

// 粗利率表示: 小数点第2位以下は切り捨て、小数点第1位までを%で表示する
function formatRate(rate) {
  if (rate === null || rate === undefined || Number.isNaN(rate)) return '-';
  const truncated = Math.floor(rate * 10) / 10;
  return truncated.toFixed(1) + '%';
}

function todayIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ---------------- 検印欄（デート印） ----------------
const STAMP_SLOT_COUNT = 6;
const STAMP_TITLES = ['', '副長', '課長', '工事長', '支店長', '部長', '本部長', '取締役', '常務', '本店長'];
const STAMP_TITLE_COLOR = {
  '': 'black', '副長': 'black', '課長': 'black',
  '工事長': 'red', '支店長': 'red', '部長': 'red', '本部長': 'red', '取締役': 'red', '常務': 'red', '本店長': 'red',
};
// 入力欄の表示専用ラベル（出力側の判子欄は従来通りラベルなし）
// 上段(欄1〜3)=担当者/確認1/確認2、下段(欄4〜6)=確認3/確認4/承認
const STAMP_SLOT_LABELS = ['担当者', '確認1', '確認2', '確認3', '確認4', '承認'];

function newStampSlot() { return { name: '', title: '', date: '' }; }

function ensureStampSlots() {
  const prev = Array.isArray(currentProject.stampSlots) ? currentProject.stampSlots : [];
  currentProject.stampSlots = Array.from({ length: STAMP_SLOT_COUNT }, (_, i) => prev[i] || newStampSlot());
}

// ---- 検印フロー（押印の順番ロック） ----
// stage: 次に入力できる欄のインデックス(0=担当者, 1〜4=確認, 5=承認, 6=すべて完了)。
// stage未満の欄は「押印済み・編集不可」、stageより大きい欄は「未解放・編集不可」。
// skipped: 承認へ早めに進んだ際、使わなかった確認欄のインデックス一覧（空欄のまま固定）。
// ログイン機構がないため「本人以外は物理的に押せない」までは強制できないが、通常の画面操作では
// 直前の欄を保存しない限り次の欄が入力できないようにする（うっかり順番間違い防止が目的）。
function ensureStampFlow() {
  if (currentProject.stampFlow && typeof currentProject.stampFlow.stage === 'number') return;
  // 旧データ（フロー導入前に自由入力されていたもの）からの簡易移行:
  // 先頭から連続して入力済みの欄までを「押印済み」とみなす。
  const slots = currentProject.stampSlots;
  let stage = 0;
  while (stage < STAMP_SLOT_COUNT && (slots[stage]?.name || '').trim()) stage++;
  currentProject.stampFlow = { stage, skipped: [] };
}

function stampSlotState(i) {
  const flow = currentProject.stampFlow;
  if (flow.skipped.includes(i)) return 'skipped';
  if (i < flow.stage) return 'done';
  if (i === flow.stage) return 'active';
  return 'locked';
}

// 指定した段より前で、直近の「実際に使われた（スキップされていない）」段のインデックスを返す。無ければ-1。
function prevRealStage(stage) {
  const flow = currentProject.stampFlow;
  for (let i = stage - 1; i >= 0; i--) {
    if (!flow.skipped.includes(i)) return i;
  }
  return -1;
}

async function advanceStampFlow(action) {
  const flow = currentProject.stampFlow;
  const submitterName = (currentProject.stampSlots[flow.stage]?.name || '').trim();
  const isSubmit = action === 'toConfirm' || action === 'addConfirm' || action === 'toApproval';

  if (isSubmit) {
    // 提出系（確認者へ提出／承認者へ提出）: ローカル側は提出前の内容のまま据え置き、
    // 書き出すファイルだけ次の段へ進んだ状態にする。提出後はこのアプリを閉じ、
    // 再度開いた場合は提出前の状態（自分の入力内容はそのまま）が表示されるようにする。
    const exported = JSON.parse(JSON.stringify(currentProject));
    const exportedFlow = exported.stampFlow;
    if (action === 'toConfirm') {
      exportedFlow.stage = 1;
    } else if (action === 'addConfirm') {
      exportedFlow.stage = Math.min(exportedFlow.stage + 1, 4);
    } else if (action === 'toApproval') {
      for (let i = exportedFlow.stage + 1; i <= 4; i++) if (!exportedFlow.skipped.includes(i)) exportedFlow.skipped.push(i);
      exportedFlow.stage = 5;
    }
    saveProject(currentProject);
    await exportProjectToFile(exported, submitterName);
    $('#saveStatus').textContent = '保存しました。Teams/メールで次の方へ送付してください。このアプリを閉じます（' + new Date().toLocaleTimeString('ja-JP') + '）';
    closeAppWindow();
    return;
  }

  if (action === 'finish') {
    flow.stage = 6;
  } else if (action === 'reject') {
    const p = prevRealStage(flow.stage);
    if (p < 0) return; // 担当者より前には戻せない
    // 差し戻し先・差し戻し元とも押印データはクリアして再入力を求める
    if (flow.stage < STAMP_SLOT_COUNT) currentProject.stampSlots[flow.stage] = newStampSlot();
    currentProject.stampSlots[p] = newStampSlot();
    flow.skipped = flow.skipped.filter((i) => i < p);
    flow.stage = p;
  }
  saveProject(currentProject);
  renderStampInputs();
  renderStampBoxes();
  // 差し戻し・完了も、次の方（または記録用）へTeams/メールで渡すためのファイル保存を伴う
  await exportProjectToFile(currentProject, submitterName);
  $('#saveStatus').textContent = '保存しました。Teams/メールで次の方へ送付してください（' + new Date().toLocaleTimeString('ja-JP') + '）';
}

function refreshStampAdvanceButtons() {
  const flow = currentProject.stampFlow;
  const activeName = (currentProject.stampSlots[flow.stage]?.name || '').trim();
  $$('#stampFlowActions button').forEach((btn) => {
    if (btn.id === 'stampRejectBtn') return; // 差し戻しは自分の欄が未入力でも常に押せる
    if (btn.id === 'stampAddConfirmBtn') btn.disabled = !activeName || flow.stage >= 4;
    else btn.disabled = !activeName;
  });
}

function rejectButtonHtml(stage) {
  const p = prevRealStage(stage);
  if (p < 0) return '';
  return `<button type="button" class="btn danger" id="stampRejectBtn">差し戻す（${STAMP_SLOT_LABELS[p]}へ）</button>`;
}

function renderStampFlowActions() {
  const area = $('#stampFlowActions');
  if (!area) return;
  const flow = currentProject.stampFlow;
  const stage = flow.stage;
  const activeName = (currentProject.stampSlots[stage]?.name || '').trim();

  if (stage >= STAMP_SLOT_COUNT) {
    area.innerHTML = `${rejectButtonHtml(STAMP_SLOT_COUNT)}<p class="stamp-flow-done">✓ すべての検印が完了しました</p>`;
    $('#stampRejectBtn')?.addEventListener('click', () => advanceStampFlow('reject'));
    return;
  }
  if (stage === 0) {
    area.innerHTML = `<button type="button" class="btn" id="stampAdvanceBtn" ${activeName ? '' : 'disabled'}>確認者へ提出</button>`;
    $('#stampAdvanceBtn').addEventListener('click', () => advanceStampFlow('toConfirm'));
    return;
  }
  if (stage >= 1 && stage <= 4) {
    const canAddMore = stage < 4;
    area.innerHTML = `
      ${rejectButtonHtml(stage)}
      <button type="button" class="btn" id="stampAddConfirmBtn" ${activeName && canAddMore ? '' : 'disabled'}>確認者へ提出</button>
      <button type="button" class="btn primary" id="stampToApprovalBtn" ${activeName ? '' : 'disabled'}>承認者へ提出</button>`;
    $('#stampAddConfirmBtn').addEventListener('click', () => advanceStampFlow('addConfirm'));
    $('#stampToApprovalBtn').addEventListener('click', () => advanceStampFlow('toApproval'));
    $('#stampRejectBtn')?.addEventListener('click', () => advanceStampFlow('reject'));
    return;
  }
  if (stage === 5) {
    area.innerHTML = `
      ${rejectButtonHtml(stage)}
      <button type="button" class="btn primary" id="stampFinishBtn" ${activeName ? '' : 'disabled'}>承認欄を保存して完了</button>`;
    $('#stampFinishBtn').addEventListener('click', () => advanceStampFlow('finish'));
    $('#stampRejectBtn')?.addEventListener('click', () => advanceStampFlow('reject'));
  }
}

// 役職なし: 苗字を1文字ずつ上下に自動分割。役職あり: 上段に苗字、下段に役職。
function stampNameOptions(sei, title) {
  return title ? { nameTop: sei, nameBottom: title } : { name: sei };
}

function buildStampDataUrl(slot) {
  const sei = (slot.name || '').trim();
  if (!sei) return null;
  const title = slot.title || '';
  const color = STAMP_TITLE_COLOR[title] || 'black';
  const radius = 120;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = radius * 2 + 8;
  const ctx = canvas.getContext('2d');
  DateStamp.draw(ctx, canvas.width / 2, canvas.height / 2, {
    ...stampNameOptions(sei, title),
    date: slot.date || todayIso(),
    dateFormat: 'yy-slash',
    color,
    radius,
  });
  return canvas.toDataURL('image/png');
}

// 判子欄は左から右に並ぶが、欄1が一番右・欄6が一番左になるよう対応させる
function renderStampBoxes() {
  const cells = $$('.stamp-boxes .stamp-cell');
  cells.forEach((cell, i) => {
    const slot = currentProject.stampSlots[STAMP_SLOT_COUNT - 1 - i] || newStampSlot();
    const dataUrl = buildStampDataUrl(slot);
    cell.innerHTML = dataUrl ? `<img class="stamp-img" src="${dataUrl}" alt="">` : '';
  });
}

const STAMP_STATE_BADGE = {
  done: '<span class="stamp-state-badge done">押印済み</span>',
  locked: '<span class="stamp-state-badge locked">🔒未解放</span>',
  skipped: '<span class="stamp-state-badge skipped">未使用</span>',
  active: '',
};

function renderStampInputs() {
  ensureStampSlots();
  ensureStampFlow();
  const grid = $('#stampInputGrid');
  grid.innerHTML = currentProject.stampSlots.map((slot, i) => {
    const state = stampSlotState(i);
    const disabled = state !== 'active';
    return `
    <div class="stamp-input-row state-${state}">
      <span class="stamp-input-idx">${STAMP_SLOT_LABELS[i]}${STAMP_STATE_BADGE[state]}</span>
      <input type="text" class="stamp-name-input" data-idx="${i}" maxlength="10" placeholder="苗字" value="${escapeHtml(slot.name || '')}" ${disabled ? 'disabled' : ''}>
      <select class="stamp-title-select" data-idx="${i}" ${disabled ? 'disabled' : ''}>
        ${STAMP_TITLES.map((t) => `<option value="${t}" ${slot.title === t ? 'selected' : ''}>${t || '（なし）'}</option>`).join('')}
      </select>
      <input type="date" class="stamp-date-input" data-idx="${i}" value="${slot.date || ''}" ${disabled ? 'disabled' : ''}>
    </div>`;
  }).join('');

  $$('.stamp-name-input', grid).forEach((input) => {
    input.addEventListener('input', () => {
      currentProject.stampSlots[Number(input.dataset.idx)].name = input.value;
      renderStampBoxes();
      refreshStampAdvanceButtons();
      scheduleAutosave();
    });
  });
  $$('.stamp-title-select', grid).forEach((sel) => {
    sel.addEventListener('change', () => {
      currentProject.stampSlots[Number(sel.dataset.idx)].title = sel.value;
      renderStampBoxes();
      scheduleAutosave();
    });
  });
  $$('.stamp-date-input', grid).forEach((input) => {
    input.addEventListener('input', () => {
      currentProject.stampSlots[Number(input.dataset.idx)].date = input.value;
      renderStampBoxes();
      scheduleAutosave();
    });
  });

  renderStampFlowActions();
}

// ---------------- localStorage 永続化 ----------------
function loadIndex() {
  try { return JSON.parse(localStorage.getItem(STORAGE_INDEX_KEY)) || []; }
  catch { return []; }
}
function saveIndex(list) {
  localStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify(list));
}
function loadProject(koban) {
  try { return JSON.parse(localStorage.getItem(STORAGE_PROJECT_PREFIX + koban)); }
  catch { return null; }
}
function saveProject(project) {
  project.updatedAt = new Date().toISOString();
  localStorage.setItem(STORAGE_PROJECT_PREFIX + project.koban, JSON.stringify(project));
  const idx = loadIndex();
  const existing = idx.findIndex((p) => p.koban === project.koban);
  const entry = { koban: project.koban, kenmei: project.kenmei, tokuisaki: project.tokuisaki, updatedAt: project.updatedAt };
  if (existing >= 0) idx[existing] = entry; else idx.push(entry);
  saveIndex(idx);
  renderProjectSelect();
}

function renderProjectSelect() {
  const sel = $('#projectSelect');
  const idx = loadIndex().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  sel.innerHTML = '<option value="">-- 保存済みの工番を選択 --</option>' +
    idx.map((p) => `<option value="${p.koban}">${p.koban} ${p.kenmei || ''}</option>`).join('');
}

// ---------------- 工番の削除 ----------------
function formatUpdatedAt(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function refreshDeleteSelectedButton() {
  const checked = $$('.dp-checkbox:checked', $('#deleteProjectList'));
  $('#deleteSelectedBtn').disabled = checked.length === 0;
}

function renderDeleteProjectList() {
  const listEl = $('#deleteProjectList');
  const idx = loadIndex().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  if (!idx.length) {
    listEl.innerHTML = '<p class="delete-project-empty">保存済みの工番はありません。</p>';
    $('#deleteSelectedBtn').disabled = true;
    return;
  }
  listEl.innerHTML = idx.map((p) => `
    <label class="delete-project-row">
      <input type="checkbox" class="dp-checkbox" value="${escapeHtml(p.koban)}">
      <span class="dp-koban">${escapeHtml(p.koban)}</span>
      <span class="dp-kenmei">${escapeHtml(p.kenmei || '')}</span>
      <span class="dp-tokuisaki">${escapeHtml(p.tokuisaki || '')}</span>
      <span class="dp-updated">${formatUpdatedAt(p.updatedAt)}</span>
    </label>`).join('');
  $$('.dp-checkbox', listEl).forEach((cb) => cb.addEventListener('change', refreshDeleteSelectedButton));
  refreshDeleteSelectedButton();
}

function openDeletePanel() {
  $('#importPanel').hidden = true;
  $('#mainView').hidden = true;
  $('#ippanzaiPanel').hidden = true;
  $('#deletePanel').hidden = false;
  $('#deleteStatus').textContent = '';
  renderDeleteProjectList();
}

function closeDeletePanel() {
  $('#deletePanel').hidden = true;
  if (currentProject) showMainView();
  else $('#importPanel').hidden = false;
}

$('#manageProjectsBtn').addEventListener('click', openDeletePanel);
$('#deletePanelCloseBtn').addEventListener('click', closeDeletePanel);
$('#deleteSelectAllBtn').addEventListener('click', () => {
  $$('.dp-checkbox', $('#deleteProjectList')).forEach((cb) => { cb.checked = true; });
  refreshDeleteSelectedButton();
});
$('#deleteSelectNoneBtn').addEventListener('click', () => {
  $$('.dp-checkbox', $('#deleteProjectList')).forEach((cb) => { cb.checked = false; });
  refreshDeleteSelectedButton();
});
$('#deleteSelectedBtn').addEventListener('click', () => {
  const checked = $$('.dp-checkbox:checked', $('#deleteProjectList')).map((cb) => cb.value);
  if (!checked.length) return;
  const ok = confirm(`${checked.length}件の工番を削除します（${checked.join(', ')}）。\nこの操作は元に戻せません。よろしいですか？`);
  if (!ok) return;
  checked.forEach((koban) => localStorage.removeItem(STORAGE_PROJECT_PREFIX + koban));
  saveIndex(loadIndex().filter((p) => !checked.includes(p.koban)));
  renderProjectSelect();
  if (currentProject && checked.includes(currentProject.koban)) currentProject = null;
  renderDeleteProjectList();
  $('#deleteStatus').textContent = `${checked.length}件削除しました。`;
  $('#deleteStatus').className = 'status ok';
});

// ---------------- タブ切り替え ----------------
$$('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    $$('.tab-content').forEach((c) => { c.hidden = c.dataset.tabContent !== btn.dataset.tab; });
  });
});

// GitHub Pages等、サーバー(server.js)を伴わない静的ホスティングでは
// /api/fetch-pdf が存在しない（404）ため、その場合は「URLから読み込む」タブを隠す。
// ローカルで npm start した場合は 400（urlパラメータ必須のエラー）が返るため区別できる。
(async () => {
  let available = false;
  try {
    const res = await fetch('api/fetch-pdf');
    available = res.status !== 404;
  } catch {
    available = false;
  }
  if (!available) {
    $('.tab-btn[data-tab="url"]').hidden = true;
    $('.tab-content[data-tab-content="url"]').remove();
    const fileTabBtn = $('.tab-btn[data-tab="file"]');
    fileTabBtn.classList.add('active');
    $('.tab-content[data-tab-content="file"]').hidden = false;
  }
})();

// 取込ファイルがExcel（OBIC7のテンプレート出力）かPDFかを判定して、対応するパーサーで解析し、
// [{ sheetName, result }] の配列で返す（PDFは1件、Excelは原価計算書のシートの数だけ）。
// resultはどちらも同じ形（meta/footer/sections/rawLines/sourceHeader）。
async function parseImportSheets(arrayBuffer, name) {
  if (GenkaXlsxParser.isXlsx(arrayBuffer, name)) return GenkaXlsxParser.parseXlsxSheets(arrayBuffer);
  return [{ sheetName: null, result: await GenkaPdfParser.parsePdf(arrayBuffer) }];
}
const IMPORT_FILE_RE = /\.(pdf|xlsx)$/i;
const itemCountOf = (result) => result.sections.reduce((s, sec) => s + sec.items.length, 0);

// 取込プレビューを経ずに1件（1ファイルまたは1シート）を保存する。フォルダ一括取込・複数シート取込で共通。
// 既存工番と一致した場合は、常に前回データ（追加工事契約金額・追加工事予算・今後の支出予定・
// 備考欄）を引き継ぐ（1件ごとの確認は行わない）。
function saveBatchResult(result, sourceInfo) {
  const itemCount = itemCountOf(result);
  const koban = result.meta.koban;
  if (!koban) return { ok: false, message: '工番を検出できませんでした' };
  if (itemCount === 0) return { ok: false, message: '項目データを検出できませんでした' };

  const previousProject = loadProject(koban);
  const previousItemState = {};
  if (previousProject) {
    previousProject.sections.forEach((sec) => sec.items.forEach((it) => {
      previousItemState[it.code] = { yoteiShishutsu: it.yoteiShishutsu, tsuikaKoji: it.tsuikaKoji, dekidaka: it.dekidaka, memo: it.memo };
    }));
  }
  const hasPreviousItemState = Object.keys(previousItemState).length > 0;
  const carriedOverNotice = { yotei: hasPreviousItemState, tsuika: hasPreviousItemState };

  const project = {
    koban,
    tokuisaki: result.meta.tokuisaki,
    kenmei: result.meta.kenmei,
    koki: result.meta.koki,
    kanseiKeijougetsu: result.meta.kanseiKeijougetsu,
    tantou: result.meta.tantou,
    han: result.meta.han,
    keiyakuKingaku: result.footer.keiyakuKingaku ?? null,
    nyukinGaku: result.footer.nyukinGaku ?? null,
    tsuikaKoujiKeiyaku: previousProject?.tsuikaKoujiKeiyaku ?? null,
    dekidakaYosou: !!previousProject?.dekidakaYosou,
    stampSlots: previousProject?.stampSlots ?? null,
    stampFlow: previousProject?.stampFlow ?? null,
    carriedOverNotice,
    sections: result.sections.map((sec) => ({
      label: sec.label,
      items: sec.items.map((it) => ({
        ...it,
        yoteiShishutsu: previousItemState[it.code]?.yoteiShishutsu ?? it.yoteiShishutsuFromPdf ?? 0,
        tsuikaKoji: previousItemState[it.code]?.tsuikaKoji ?? 0,
        dekidaka: previousItemState[it.code]?.dekidaka ?? 0,
        memo: previousItemState[it.code]?.memo ?? '',
      })),
    })),
    sourceInfo,
    sourceHeader: result.sourceHeader,
    headerNote: result.headerNote || '',
  };

  saveProject(project);
  if (currentProject && currentProject.koban === koban) currentProject = project;
  return { ok: true, koban, carried: hasPreviousItemState, itemCount };
}

// 一括取込の結果（[{ label, ok, koban, itemCount, carried, message }]）を進捗欄と一覧に表示する
function renderBatchResults(progressEl, listEl, results) {
  const successCount = results.filter((r) => r.ok).length;
  const failCount = results.length - successCount;
  progressEl.hidden = false;
  progressEl.textContent = `完了: ${results.length}件中 ${successCount}件を取込みました${failCount ? `（${failCount}件失敗）` : ''}。`;
  progressEl.className = 'status' + (failCount ? ' error' : ' ok');
  listEl.hidden = false;
  listEl.innerHTML = results.map((r) => `
    <li class="${r.ok ? 'ok' : 'error'}">
      ${r.ok ? '✓' : '✗'} ${escapeHtml(r.label)}${r.ok ? `（工番 ${escapeHtml(r.koban)}、${r.itemCount}件${r.carried ? '・既存データを引き継ぎ' : ''}）` : `：${escapeHtml(r.message)}`}
    </li>`).join('');
}

// ---------------- インポート: ファイル ----------------
$('#fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  setStatus(`読み込み中: ${file.name} ...`);
  try {
    const buf = await file.arrayBuffer();
    await runParse(buf, { type: 'file', name: file.name });
  } catch (err) {
    setStatus('ファイルの解析に失敗しました: ' + err.message, true);
  }
});

// ---------------- インポート: URL ----------------
$('#urlFetchBtn').addEventListener('click', async () => {
  const url = $('#urlInput').value.trim();
  if (!url) { setStatus('URLを入力してください', true); return; }
  setStatus('URLから取得中...');
  try {
    const res = await fetch('api/fetch-pdf?url=' + encodeURIComponent(url));
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    const buf = await res.arrayBuffer();
    await runParse(buf, { type: 'url', name: url });
  } catch (err) {
    setStatus('取得に失敗しました: ' + err.message, true);
  }
});

// ---------------- インポート: フォルダ一括取込 ----------------
$('#folderPickBtn').addEventListener('click', () => { $('#folderInput').click(); });
$('#folderInput').addEventListener('change', async (e) => {
  // input.filesはinput.valueのリセットに連動して空になるライブ参照のため、
  // 配列へ変換して中身を確定させてからvalueをリセットする（順序を間違えると
  // 常に0件になる）。
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  const progressEl = $('#folderImportProgress');
  if (!files.length) {
    // OneDriveの「このデバイス上に空き容量を増やす」等でファイルが「オンラインのみ」に
    // なっていると、ブラウザのフォルダ選択でファイルが1件も検出できないことがある。
    progressEl.hidden = false;
    progressEl.textContent = 'フォルダからファイルを検出できませんでした。OneDrive等のクラウド同期フォルダの場合、対象ファイルが「オンラインのみ」（未ダウンロード）になっていないかご確認ください（右クリック→「常にこのデバイスに保持する」）。';
    progressEl.className = 'status error';
    return;
  }
  try {
    await processFolderImport(files);
  } catch (err) {
    progressEl.hidden = false;
    progressEl.textContent = '一括取込中にエラーが発生しました: ' + err.message;
    progressEl.className = 'status error';
  }
});

async function processFolderImport(fileList) {
  // Excelは開いている間に作られるロック用の一時ファイル（~$で始まる）を除外する
  const pdfFiles = Array.from(fileList).filter((f) => IMPORT_FILE_RE.test(f.name) && !f.name.startsWith('~$'));
  const progressEl = $('#folderImportProgress');
  const listEl = $('#folderImportResultList');
  progressEl.hidden = false;
  listEl.hidden = false;
  listEl.innerHTML = '';

  if (!pdfFiles.length) {
    progressEl.textContent = 'フォルダ内にPDF・Excelファイルが見つかりませんでした。';
    progressEl.className = 'status error';
    return;
  }

  // フォルダ一括取込では、複数シートのExcelはすべてのシート（工番）を取り込む
  const results = [];
  for (let i = 0; i < pdfFiles.length; i++) {
    const file = pdfFiles[i];
    progressEl.textContent = `取込中... (${i + 1}/${pdfFiles.length}) ${file.name}`;
    progressEl.className = 'status';
    try {
      const buf = await file.arrayBuffer();
      const sheets = await parseImportSheets(buf, file.name);
      sheets.forEach(({ sheetName, result }) => {
        const multi = sheets.length > 1;
        const sourceInfo = { type: 'folder', name: file.name, ...(multi ? { sheet: sheetName } : {}) };
        results.push({ label: multi ? `${file.name}［シート ${sheetName}］` : file.name, ...saveBatchResult(result, sourceInfo) });
      });
    } catch (err) {
      results.push({ label: file.name, ok: false, message: err.message });
    }
  }
  renderBatchResults(progressEl, listEl, results);
}

// ---------------- インポート: 複数シートのExcel ----------------
// 原価計算書のシートが2つ以上あるExcelは、取り込むシート（工番）を選んでまとめて取り込む
// （フォルダ一括取込と同じく取込プレビューは無し）。
let pendingSheets = null; // { sheets: [{ sheetName, result }], sourceInfo }

function hideSheetSelect() {
  pendingSheets = null;
  $('#sheetSelectArea').hidden = true;
  $('#sheetImportProgress').hidden = true;
  $('#sheetImportResultList').hidden = true;
}

function refreshSheetImportButton() {
  const n = $$('.sheet-checkbox:checked', $('#sheetSelectList')).length;
  $('#sheetImportBtn').disabled = n === 0 || !pendingSheets;
  $('#sheetImportBtn').textContent = pendingSheets ? `選択したシートを取り込む（${n}件）` : '取込済み';
  $('#sheetSelectAllBtn').disabled = !pendingSheets;
  $('#sheetSelectNoneBtn').disabled = !pendingSheets;
  $('#sheetCancelBtn').textContent = pendingSheets ? 'キャンセル' : '閉じる';
}

function renderSheetSelect(sheets, sourceInfo) {
  pendingSheets = { sheets, sourceInfo };
  $('#previewArea').hidden = true;
  const kobanCount = {};
  sheets.forEach(({ result }) => {
    const k = result.meta.koban;
    if (k) kobanCount[k] = (kobanCount[k] || 0) + 1;
  });
  $('#sheetSelectList').innerHTML = sheets.map(({ sheetName, result }, i) => {
    const m = result.meta;
    const n = itemCountOf(result);
    const problem = !m.koban ? '工番を検出できません' : (n === 0 ? '項目がありません' : '');
    const notes = [];
    if (m.koban && m.koban !== sheetName) notes.push(`シート名: ${sheetName}`);
    if (m.koban && kobanCount[m.koban] > 1) notes.push('同じ工番のシートが複数あります（後のシートで上書き）');
    if (m.koban && loadProject(m.koban)) notes.push('保存済みの工番（入力内容を引き継いで更新）');
    return `
    <label class="delete-project-row sheet-row${problem ? ' is-disabled' : ''}">
      <input type="checkbox" class="sheet-checkbox" value="${i}" ${problem ? 'disabled' : ''}>
      <span class="dp-koban">${escapeHtml(m.koban || sheetName)}</span>
      <span class="dp-kenmei">${escapeHtml(m.kenmei || '')}${notes.length ? `<span class="sheet-note">${escapeHtml(notes.join('／'))}</span>` : ''}</span>
      <span class="dp-tokuisaki">${escapeHtml(m.tokuisaki || '')}</span>
      <span class="dp-tantou">${m.tantou ? `担当：${escapeHtml(m.tantou)}` : ''}</span>
      <span class="dp-updated">${escapeHtml(problem || `${n}項目`)}</span>
    </label>`;
  }).join('');
  $$('.sheet-checkbox', $('#sheetSelectList')).forEach((cb) => cb.addEventListener('change', refreshSheetImportButton));
  $('#sheetImportProgress').hidden = true;
  $('#sheetImportResultList').hidden = true;
  $('#sheetSelectArea').hidden = false;
  refreshSheetImportButton();
  setStatus(`このExcelには原価計算書のシートが${sheets.length}件あります。取り込むシートを選んでください。`);
}

$('#sheetSelectAllBtn').addEventListener('click', () => {
  $$('.sheet-checkbox:not(:disabled)', $('#sheetSelectList')).forEach((cb) => { cb.checked = true; });
  refreshSheetImportButton();
});
$('#sheetSelectNoneBtn').addEventListener('click', () => {
  $$('.sheet-checkbox', $('#sheetSelectList')).forEach((cb) => { cb.checked = false; });
  refreshSheetImportButton();
});
$('#sheetCancelBtn').addEventListener('click', () => {
  hideSheetSelect();
  $('#fileInput').value = '';
  setStatus('');
});
$('#sheetImportBtn').addEventListener('click', () => {
  if (!pendingSheets) return;
  const { sheets, sourceInfo } = pendingSheets;
  const indexes = $$('.sheet-checkbox:checked', $('#sheetSelectList')).map((cb) => Number(cb.value));
  if (!indexes.length) return;
  const results = indexes.map((i) => {
    const { sheetName, result } = sheets[i];
    return { label: `シート ${sheetName}`, ...saveBatchResult(result, { ...sourceInfo, sheet: sheetName }) };
  });
  // 取込後は同じ内容を二重に取り込まないよう、選択を締め切る（結果一覧は残す）
  pendingSheets = null;
  $$('.sheet-checkbox', $('#sheetSelectList')).forEach((cb) => { cb.disabled = true; });
  refreshSheetImportButton();
  $('#fileInput').value = '';
  renderBatchResults($('#sheetImportProgress'), $('#sheetImportResultList'), results);
  setStatus('取込が完了しました。上部の「工番を開く」から取り込んだ工番を開けます。');
  $('#sheetImportProgress').scrollIntoView({ behavior: 'smooth', block: 'center' });
});

function setStatus(msg, isError = false) {
  const el = $('#importStatus');
  el.textContent = msg;
  el.className = 'status' + (isError ? ' error' : '');
}

async function runParse(arrayBuffer, sourceInfo) {
  hideSheetSelect();
  const sheets = await parseImportSheets(arrayBuffer, sourceInfo.name);
  let target = sheets[0];
  if (sheets.length > 1) {
    if (!reimportTargetKoban) {
      renderSheetSelect(sheets, sourceInfo);
      return;
    }
    // 工番への再取込では、再取込先と同じ工番のシートだけを取り込む
    target = sheets.find((s) => s.result.meta.koban === reimportTargetKoban);
    if (!target) {
      setStatus(`このExcelには工番「${reimportTargetKoban}」のシートがありません（シート: ${sheets.map((s) => s.sheetName).join('、')}）。`, true);
      return;
    }
    sourceInfo = { ...sourceInfo, sheet: target.sheetName };
  }
  const result = target.result;
  const itemCount = itemCountOf(result);
  if (itemCount === 0) {
    setStatus('項目データを検出できませんでした。PDF・Excelの形式をご確認ください。', true);
    return;
  }
  pendingParseResult = { ...result, sourceInfo };
  setStatus(`解析完了: ${itemCount}件の項目を検出しました。内容を確認してください。`, false);
  renderPreview(pendingParseResult);
}

function renderPreview(result) {
  const area = $('#previewArea');
  area.hidden = false;

  const metaFields = [
    ['koban', '工番'], ['tokuisaki', '得意先名'], ['kenmei', '件名'],
    ['koki', '工期'], ['kanseiKeijougetsu', '完成計上月'], ['tantou', '工事担当'], ['han', '工事班'],
  ];
  $('#metaEditGrid').innerHTML = metaFields.map(([key, label]) => `
    <label>${label}
      <input type="text" data-meta="${key}" value="${escapeHtml(result.meta[key] || '')}">
    </label>`).join('') + `
    <label>契約金額
      <input type="number" data-meta="keiyakuKingaku" value="${result.footer.keiyakuKingaku ?? ''}">
    </label>
    <label>入金額
      <input type="number" data-meta="nyukinGaku" value="${result.footer.nyukinGaku ?? ''}">
    </label>`;

  const itemCount = result.sections.reduce((s, sec) => s + sec.items.length, 0);
  const hasPdfYotei = result.sections.some((sec) => sec.items.some((it) => it.yoteiShishutsuFromPdf));
  $('#previewSummary').textContent =
    `区分数: ${result.sections.length} / 項目数: ${itemCount} 件` +
    (hasPdfYotei ? '（このPDFには「今後の支出予定」列が含まれています。初期値として取り込みます）' : '') +
    (reimportTargetKoban ? `（工番「${reimportTargetKoban}」への再取込）` : '');

  $('#reimportCarryOverYoteiRow').hidden = !reimportTargetKoban;
  $('#reimportCarryOverTsuikaRow').hidden = !reimportTargetKoban;

  $('#rawLinesView').textContent = result.rawLines.join('\n');
}

$('#cancelImportBtn').addEventListener('click', () => {
  pendingParseResult = null;
  reimportTargetKoban = null;
  $('#previewArea').hidden = true;
  $('#reimportCarryOverYoteiRow').hidden = true;
  $('#reimportCarryOverTsuikaRow').hidden = true;
  setStatus('');
});

$('#commitImportBtn').addEventListener('click', () => {
  if (!pendingParseResult) return;
  const metaOverrides = {};
  $$('#metaEditGrid [data-meta]').forEach((input) => {
    metaOverrides[input.dataset.meta] = input.type === 'number'
      ? (input.value === '' ? null : Number(input.value))
      : input.value;
  });

  const koban = metaOverrides.koban || pendingParseResult.meta.koban || `未設定-${Date.now()}`;

  if (reimportTargetKoban && koban !== reimportTargetKoban) {
    setStatus(`工番が一致しないため取込を中断しました（再取込先: 「${reimportTargetKoban}」／取込ファイルの工番: 「${koban}」）。別の工番のファイルを読み込んでいないか確認してください。`, true);
    return;
  }

  // 引継ぎするかどうかはユーザーが選択（再取込時のみ表示される2つのチェックボックス）。
  // 新規取込（reimportTargetKobanなし）の場合は引き継ぐ元データが無いため常にfalse扱い。
  const carryOverYotei = !!reimportTargetKoban && ($('#reimportCarryOverYoteiCheckbox')?.checked ?? true);
  const carryOverTsuika = !!reimportTargetKoban && ($('#reimportCarryOverTsuikaCheckbox')?.checked ?? true);

  let previousItemState = {};
  let previousProject = null;
  if (reimportTargetKoban) {
    const prev = loadProject(reimportTargetKoban);
    if (prev) {
      previousProject = prev;
      prev.sections.forEach((sec) => sec.items.forEach((it) => {
        previousItemState[it.code] = { yoteiShishutsu: it.yoteiShishutsu, tsuikaKoji: it.tsuikaKoji, dekidaka: it.dekidaka, memo: it.memo };
      }));
    }
  }
  const hasPreviousItemState = Object.keys(previousItemState).length > 0;
  const carriedOverNotice = {
    yotei: carryOverYotei && hasPreviousItemState,
    tsuika: carryOverTsuika && hasPreviousItemState,
  };

  const project = {
    koban,
    tokuisaki: metaOverrides.tokuisaki,
    kenmei: metaOverrides.kenmei,
    koki: metaOverrides.koki,
    kanseiKeijougetsu: metaOverrides.kanseiKeijougetsu,
    tantou: metaOverrides.tantou,
    han: metaOverrides.han,
    keiyakuKingaku: metaOverrides.keiyakuKingaku,
    nyukinGaku: metaOverrides.nyukinGaku,
    tsuikaKoujiKeiyaku: carryOverTsuika ? (previousProject?.tsuikaKoujiKeiyaku ?? null) : null,
    dekidakaYosou: !!previousProject?.dekidakaYosou,
    stampSlots: previousProject?.stampSlots ?? null,
    stampFlow: previousProject?.stampFlow ?? null,
    carriedOverNotice,
    sections: pendingParseResult.sections.map((sec) => ({
      label: sec.label,
      items: sec.items.map((it) => ({
        ...it,
        // 優先順位: 同工番への再取込時の既存入力（引継ぎを選んだ場合のみ） > PDFに既に記録されている支出予定値 > 0
        yoteiShishutsu: carryOverYotei ? (previousItemState[it.code]?.yoteiShishutsu ?? it.yoteiShishutsuFromPdf ?? 0) : (it.yoteiShishutsuFromPdf ?? 0),
        tsuikaKoji: carryOverTsuika ? (previousItemState[it.code]?.tsuikaKoji ?? 0) : 0,
        // 出来高予定は「今後の支出予定・備考欄」と一緒に引き継ぐ
        dekidaka: carryOverYotei ? (previousItemState[it.code]?.dekidaka ?? 0) : 0,
        memo: carryOverYotei ? (previousItemState[it.code]?.memo ?? '') : '',
      })),
    })),
    sourceInfo: pendingParseResult.sourceInfo,
    sourceHeader: pendingParseResult.sourceHeader,
    headerNote: pendingParseResult.headerNote || '',
  };

  saveProject(project);
  currentProject = project;
  pendingParseResult = null;
  reimportTargetKoban = null;
  $('#previewArea').hidden = true;
  $('#reimportCarryOverYoteiRow').hidden = true;
  $('#reimportCarryOverTsuikaRow').hidden = true;
  $('#fileInput').value = '';
  $('#urlInput').value = '';
  setStatus('取り込みました。');
  showMainView();
});

// ---------------- 工番の選択・新規読込 ----------------
$('#projectSelect').addEventListener('change', (e) => {
  const koban = e.target.value;
  if (!koban) return;
  const project = loadProject(koban);
  if (project) {
    currentProject = project;
    showMainView();
  }
});

$('#newImportBtn').addEventListener('click', () => {
  reimportTargetKoban = null;
  hideSheetSelect();
  $('#mainView').hidden = true;
  $('#deletePanel').hidden = true;
  $('#ippanzaiPanel').hidden = true;
  $('#importPanel').hidden = false;
  $('#importPanel').scrollIntoView({ behavior: 'smooth' });
});

$('#reimportBtn').addEventListener('click', () => {
  reimportTargetKoban = currentProject.koban;
  hideSheetSelect();
  $('#deletePanel').hidden = true;
  $('#importPanel').hidden = false;
  $('#importPanel').scrollIntoView({ behavior: 'smooth' });
  setStatus(`工番「${reimportTargetKoban}」に新しいPDF・Excelを取り込みます。`);
});

$('#carriedOverDismissBtn').addEventListener('click', () => {
  currentProject.carriedOverNotice = false;
  $('#carriedOverNotice').hidden = true;
  scheduleAutosave();
});

// 印刷ヘッダー右上の引用元（2026-12-23）: Excelから取り込んだ工番は読み込んだExcelのファイル名を出す
// （複数シートのExcelはシート名も添える）。PDFなどは従来どおり帳票の見出し（sourceHeader）。
// ファイル名は取込時から sourceInfo.name に保存されているので、以前に取り込んだ工番にも反映される。
function sourceCiteText(p) {
  const info = p?.sourceInfo;
  if (info?.name && /\.xlsx$/i.test(info.name)) {
    return info.sheet ? `${info.name}［${info.sheet}］` : info.name;
  }
  return p?.sourceHeader || '';
}
function sourceCiteSpan(p) {
  const text = sourceCiteText(p);
  return text ? `<span class="doc-meta-source">引用元：「${escapeHtml(text)}」より</span>` : '';
}

// ---------------- メイン表示 ----------------
function showMainView() {
  $('#importPanel').hidden = true;
  $('#deletePanel').hidden = true;
  $('#ippanzaiPanel').hidden = true;
  $('#mainView').hidden = false;
  renderMainView();
}

function calcItem(it) {
  const yotei = Number(it.yoteiShishutsu) || 0;
  const tsuika = Number(it.tsuikaKoji) || 0;
  const yosanZangaku = Number(it.yosanZangaku) || 0;
  const genka = Number(it.genka) || 0;
  const jikkou = Number(it.jikkou) || 0;
  // 差引後残額 = (予算残額＋追加工事予算) － 今後の支出予定
  // 使用率 = (原価合計＋今後の支出予定) ÷ (実行合計＋追加工事予算)
  // 分母が0の場合、分子も0なら未使用扱い(0)、分子が正なら予算ゼロに対する支出があるとみなし
  // 100%超過（赤字）扱いにする。
  const usageDenom = jikkou + tsuika;
  const usageNumer = genka + yotei;
  const usageRatio = usageDenom !== 0 ? usageNumer / usageDenom : (usageNumer > 0 ? Infinity : 0);
  return { ...it, sabikigo: (yosanZangaku + tsuika) - yotei, usageRatio };
}

// 使用率に応じた行の色分けクラス。100%超過(赤字)を優先し、90%以上なら青字。
function usageRowClass(usageRatio) {
  if (usageRatio > 1) return 'usage-over';
  if (usageRatio >= 0.9) return 'usage-high';
  return '';
}

// 工事進行基準（2026-12-22）: 契約金額が10億円以上の件名は「出来高予想」チェックを表示し、
// チェックが入ると追加工事予算と今後の支出予定の間に「3/31迄の出来高予定」列を出す。
// 出来高予定は記入欄のみで、差引後残額・使用率・粗利率の計算には使わない。
const DEKIDAKA_THRESHOLD = 1000000000;
function isDekidakaEligible(p) {
  return (Number(p?.keiyakuKingaku) || 0) >= DEKIDAKA_THRESHOLD;
}
function isDekidakaShown(p) {
  return isDekidakaEligible(p) && !!p?.dekidakaYosou;
}

function sumSection(items) {
  const keys = ['jikkou', 'genka', 'shiharai', 'miharai', 'yosanZangaku', 'tsuikaKoji', 'dekidaka', 'yoteiShishutsu', 'sabikigo'];
  const totals = {};
  keys.forEach((k) => { totals[k] = 0; });
  items.forEach((it) => keys.forEach((k) => { totals[k] += Number(it[k]) || 0; }));
  return totals;
}

// carriedOverNotice: 分割前(旧データ)は真偽値、分割後は {yotei, tsuika} のオブジェクト。
// 旧データ(true)は両方引き継いだものとして扱う(後方互換)。
function carriedOverNoticeFlags(project) {
  const notice = project.carriedOverNotice;
  if (!notice) return { yotei: false, tsuika: false };
  if (notice === true) return { yotei: true, tsuika: true };
  return { yotei: !!notice.yotei, tsuika: !!notice.tsuika };
}

function carriedOverNoticeText(flags) {
  if (flags.yotei && flags.tsuika) {
    return '⚠ 前回のデータから今後の支出予定・備考欄、追加工事契約金額・追加工事予算を引き継ぎました。内容を見直してください。';
  }
  if (flags.yotei) {
    return '⚠ 前回のデータから今後の支出予定・備考欄を引き継ぎました。内容を見直してください。';
  }
  if (flags.tsuika) {
    return '⚠ 前回のデータから追加工事契約金額・追加工事予算を引き継ぎました。内容を見直してください。';
  }
  return '';
}

function renderMainView() {
  const p = currentProject;

  const carriedOverFlags = carriedOverNoticeFlags(p);
  const carriedOverAny = carriedOverFlags.yotei || carriedOverFlags.tsuika;
  $('#carriedOverNotice').hidden = !carriedOverAny;
  if (carriedOverAny) $('#carriedOverNoticeText').textContent = carriedOverNoticeText(carriedOverFlags);

  $('#projectMetaForm').innerHTML = [
    ['koban', '工番'], ['kenmei', '件名'], ['tokuisaki', '得意先名'],
    ['koki', '工期'], ['tantou', '工事担当'], ['han', '工事班'],
  ].map(([key, label]) => `
    <label>${label}
      <input type="text" data-proj="${key}" value="${escapeHtml(p[key] || '')}">
    </label>`).join('') + `
    <label><span class="label-text">契約金額</span>
      <input type="text" inputmode="numeric" class="money-input" data-proj="keiyakuKingaku" value="${p.keiyakuKingaku != null ? yen(p.keiyakuKingaku) : ''}">
    </label>
    <label><span class="label-text">予定追加工事契約金額 <span class="hint-inline">(任意入力)</span></span>
      <input type="text" inputmode="numeric" class="money-input" data-proj="tsuikaKoujiKeiyaku" value="${p.tsuikaKoujiKeiyaku != null ? yen(p.tsuikaKoujiKeiyaku) : ''}">
    </label>
    <label class="dekidaka-toggle no-print" id="dekidakaToggle" ${isDekidakaEligible(p) ? '' : 'hidden'}>
      <input type="checkbox" id="dekidakaCheckbox" ${p.dekidakaYosou ? 'checked' : ''}>
      <span title="契約金額10億円以上の件名は工事進行基準のため、3/31迄の出来高予定を入力します">出来高予想 <span class="hint-inline">(工事進行基準)</span></span>
    </label>`;

  $$('#projectMetaForm input[data-proj]:not(.money-input)').forEach((input) => {
    input.addEventListener('input', () => {
      currentProject[input.dataset.proj] = input.value;
      scheduleAutosave();
    });
  });
  $$('#projectMetaForm input.money-input').forEach((input) => {
    const key = input.dataset.proj;
    input.addEventListener('input', () => {
      const shownBefore = isDekidakaShown(currentProject);
      currentProject[key] = parseMoneyText(input.value);
      if (key === 'keiyakuKingaku') {
        $('#dekidakaToggle').hidden = !isDekidakaEligible(currentProject);
      }
      // 契約金額が10億円をまたいで出来高予定列の表示が変わるときは表を作り直す
      if (isDekidakaShown(currentProject) !== shownBefore) renderItemTable();
      else renderTotalsAndSummary();
      scheduleAutosave();
    });
    input.addEventListener('blur', () => {
      input.value = currentProject[key] != null ? yen(currentProject[key]) : '';
    });
    input.addEventListener('focus', () => {
      input.select();
    });
  });
  $('#dekidakaCheckbox').addEventListener('change', (e) => {
    currentProject.dekidakaYosou = e.target.checked;
    renderItemTable();
    scheduleAutosave();
  });

  renderItemTable();
  renderStampInputs();
  renderStampBoxes();
}

// 項目一覧の表（見出し・各区分・小計）と合計欄を作る。出来高予定列の有無で列構成が変わる。
function renderItemTable() {
  const p = currentProject;
  const dk = isDekidakaShown(p);
  const colCount = dk ? 11 : 10;
  // 出来高予定列を出すときは備考欄を狭めて幅を確保する（17% → 8%）
  const colWidths = dk
    ? [14, 9, 9, 7, 7, 9, 9, 9, 10, 9, 8]
    : [14, 9, 9, 7, 7, 9, 9, 10, 9, 17];

  const metaLine = [
    `工番: ${escapeHtml(p.koban || '')}`,
    `件名: ${escapeHtml(p.kenmei || '')}`,
    `得意先名: ${escapeHtml(p.tokuisaki || '')}`,
    `工期: ${escapeHtml(p.koki || '')}`,
    `工事担当: ${escapeHtml(p.tantou || '')}`,
    `工事班: ${escapeHtml(p.han || '')}`,
  ].join('　　');
  // 取込Excelの右上の注記（例:「2月完成」）は、印刷ヘッダー右上の引用元の左にバッジで表示する
  const sourceCiteHtml = `<span class="doc-meta-right">` +
    (p.headerNote ? `<span class="doc-head-note">${escapeHtml(p.headerNote)}</span>` : '') +
    sourceCiteSpan(p) +
    `</span>`;

  // 全区分をひとつの表にまとめ、theadに「タイトル＋工番等＋列見出し」を入れる。
  // theadはページをまたぐたびにブラウザが自動的に繰り返し表示するため、
  // ひとつの表である限りページ単位で1回だけヘッダーが再現される
  // （区分ごとに表を分けると、1ページに複数区分が乗った場合にヘッダーが
  // 区分の数だけ重複表示されてしまうため、単一の表に統合している）。
  const container = $('#sectionsContainer');
  container.innerHTML = `
    <table class="item-table" id="mainItemTable">
      <colgroup>
        ${colWidths.map((w) => `<col style="width:${w}%">`).join('')}
      </colgroup>
      <thead>
        <tr class="doc-title-row"><th colspan="${colCount}">＊＊ 原　価　計　算　表 ＊＊</th></tr>
        <tr class="doc-meta-row"><th colspan="${colCount}"><div class="doc-meta-row-inner"><span class="doc-meta-left">${metaLine}</span>${sourceCiteHtml}</div></th></tr>
        <tr class="legend-row"><th colspan="${colCount}">凡例：使用率90％以上の項目は<span class="legend-blue">青字</span>、100％を超えた項目は<span class="legend-red">赤字</span>で表示しています。</th></tr>
        <tr class="col-header-row">
          <th class="name-col">項目名</th>
          <th>実行合計</th><th>原価合計</th><th>支払額</th><th>未払額</th>
          <th>予算残額</th><th class="col-tsuika">追加工事予算</th>${dk ? '<th class="col-yotei col-dekidaka">3/31迄の<br>出来高予定</th>' : ''}<th class="col-yotei">今後の支出予定</th><th>差引後残額</th><th>備考</th>
        </tr>
      </thead>
    </table>`;
  container.classList.toggle('has-dekidaka', dk);

  renderSections();
  renderTotalsAndSummary();
}

function renderSections() {
  const table = $('#mainItemTable');
  const colCount = isDekidakaShown(currentProject) ? 11 : 10;
  $$('tbody', table).forEach((tb) => tb.remove());
  currentProject.sections.forEach((sec, secIdx) => {
    const tbody = document.createElement('tbody');
    tbody.dataset.section = String(secIdx);
    tbody.innerHTML = `<tr class="section-title-row"><td colspan="${colCount}">${escapeHtml(sec.label)}</td></tr>`;
    table.appendChild(tbody);
    renderSectionRows(secIdx);
  });
}

function newCustomItem() {
  return {
    code: '', name: '', jikkou: 0, genka: 0, shiharai: 0, miharai: 0, yosanZangaku: 0,
    tsuikaKoji: 0, dekidaka: 0, yoteiShishutsu: 0, memo: '', isCustom: true,
  };
}

function numCellHtml(it, field, editable, colClass = '') {
  if (editable) {
    return `<td class="${colClass}"><input type="text" inputmode="numeric" class="num-input" data-field="${field}" value="${yen(it[field] ?? 0)}"></td>`;
  }
  return `<td class="${colClass}">${yen(it[field] ?? 0)}</td>`;
}

function renderSectionRows(secIdx) {
  const sec = currentProject.sections[secIdx];
  const tbody = $(`#mainItemTable tbody[data-section="${secIdx}"]`);
  const titleRow = tbody.querySelector('.section-title-row');
  const dk = isDekidakaShown(currentProject);
  const colCount = dk ? 11 : 10;
  const dekidakaCell = (it) => dk
    ? `<td class="col-yotei col-dekidaka"><input type="text" inputmode="numeric" class="num-input" data-field="dekidaka" value="${yen(it.dekidaka ?? 0)}"></td>`
    : '';
  $$('tr:not(.section-title-row)', tbody).forEach((tr) => tr.remove());

  const itemRowsHtml = sec.items.map((it, itemIdx) => {
    const calced = calcItem(it);
    const nameCell = it.isCustom
      ? `<td class="name-cell">
          <div class="row-actions no-print">
            <button type="button" class="row-del-btn" data-item="${itemIdx}" title="この行を削除">×</button>
          </div>
          <input type="text" class="custom-name-input" data-item="${itemIdx}" placeholder="項目名を入力" value="${escapeHtml(it.name || '')}">
        </td>`
      : `<td class="name-cell">
          <span class="row-name-text">${escapeHtml(it.code)} ${escapeHtml(it.name)}</span>
        </td>`;

    return `<tr data-item="${itemIdx}" class="${it.isCustom ? 'custom-row' : ''} ${usageRowClass(calced.usageRatio)}">
      ${nameCell}
      ${numCellHtml(it, 'jikkou', it.isCustom)}
      ${numCellHtml(it, 'genka', it.isCustom)}
      ${numCellHtml(it, 'shiharai', it.isCustom)}
      ${numCellHtml(it, 'miharai', it.isCustom)}
      ${numCellHtml(it, 'yosanZangaku', it.isCustom)}
      <td class="col-tsuika"><input type="text" inputmode="numeric" class="num-input" data-field="tsuikaKoji" value="${yen(it.tsuikaKoji ?? 0)}"></td>
      ${dekidakaCell(it)}
      <td class="col-yotei"><input type="text" inputmode="numeric" class="num-input" data-field="yoteiShishutsu" value="${yen(it.yoteiShishutsu ?? 0)}"></td>
      <td class="sabikigo-cell ${calced.sabikigo < 0 ? 'neg' : ''}">${yen(calced.sabikigo)}</td>
      <td><input type="text" class="memo-input" data-item="${itemIdx}" value="${escapeHtml(it.memo || '')}"></td>
    </tr>`;
  }).join('');
  const addRowHtml = `<tr class="add-row-tr no-print"><td colspan="${colCount}">
    <div class="add-row-cell">
      <button type="button" class="btn-add-section-row" data-section="${secIdx}">＋ 項目を追加</button>
      <span class="add-row-hint">（追加工事予算で項目が増える場合、ここをクリックして項目を追加してください）</span>
    </div>
  </td></tr>`;
  titleRow.insertAdjacentHTML('afterend', itemRowsHtml + addRowHtml + '<tr class="subtotal-row"><td class="name-cell">(小計)</td><td colspan="' + (colCount - 1) + '"></td></tr>');

  $$('input.num-input', tbody).forEach((input) => {
    const row = input.closest('tr');
    const itemIdx = Number(row.dataset.item);
    const field = input.dataset.field;
    input.addEventListener('input', () => {
      const numeric = parseMoneyText(input.value) ?? 0;
      sec.items[itemIdx][field] = numeric;
      const calced = calcItem(sec.items[itemIdx]);
      const cell = row.querySelector('.sabikigo-cell');
      cell.textContent = yen(calced.sabikigo);
      cell.classList.toggle('neg', calced.sabikigo < 0);
      row.classList.remove('usage-high', 'usage-over');
      const usageClass = usageRowClass(calced.usageRatio);
      if (usageClass) row.classList.add(usageClass);
      renderSectionFooter(secIdx);
      renderTotalsAndSummary();
      scheduleAutosave();
    });
    input.addEventListener('blur', () => {
      input.value = yen(sec.items[itemIdx][field] ?? 0);
    });
    input.addEventListener('focus', () => {
      input.select();
    });
  });
  $$('input.memo-input', tbody).forEach((input) => {
    const itemIdx = Number(input.closest('tr').dataset.item);
    input.addEventListener('input', () => {
      sec.items[itemIdx].memo = input.value;
      scheduleAutosave();
    });
  });
  $$('input.custom-name-input', tbody).forEach((input) => {
    const itemIdx = Number(input.closest('tr').dataset.item);
    input.addEventListener('input', () => {
      sec.items[itemIdx].name = input.value;
      scheduleAutosave();
    });
  });
  $$('button.row-del-btn', tbody).forEach((btn) => {
    btn.addEventListener('click', () => {
      const itemIdx = Number(btn.dataset.item);
      sec.items.splice(itemIdx, 1);
      renderSectionRows(secIdx);
      renderTotalsAndSummary();
      scheduleAutosave();
    });
  });
  const addSectionBtn = tbody.querySelector('.btn-add-section-row');
  if (addSectionBtn) {
    addSectionBtn.addEventListener('click', () => {
      sec.items.push(newCustomItem());
      renderSectionRows(secIdx);
      renderTotalsAndSummary();
      scheduleAutosave();
    });
  }

  renderSectionFooter(secIdx);
}

function renderSectionFooter(secIdx) {
  const sec = currentProject.sections[secIdx];
  const totals = sumSection(sec.items.map(calcItem));
  const tbody = $(`#mainItemTable tbody[data-section="${secIdx}"]`);
  const subtotalRow = tbody.querySelector('.subtotal-row');
  // 小計の金額は括弧で囲む（2026-12-18、例: (1,000,000)・(▲1,000,000)）
  const paren = (n) => `(${yen(n)})`;
  subtotalRow.innerHTML = `
    <td class="name-cell">(小計)</td>
    <td>${paren(totals.jikkou)}</td>
    <td>${paren(totals.genka)}</td>
    <td>${paren(totals.shiharai)}</td>
    <td>${paren(totals.miharai)}</td>
    <td>${paren(totals.yosanZangaku)}</td>
    <td class="col-tsuika">${paren(totals.tsuikaKoji)}</td>
    ${isDekidakaShown(currentProject) ? `<td class="col-yotei col-dekidaka">${paren(totals.dekidaka)}</td>` : ''}
    <td class="col-yotei">${paren(totals.yoteiShishutsu)}</td>
    <td class="${totals.sabikigo < 0 ? 'neg' : ''}">${paren(totals.sabikigo)}</td>
    <td></td>`;
}

function renderTotalsAndSummary() {
  const p = currentProject;
  const allItems = p.sections.flatMap((s) => s.items.map(calcItem));
  const grand = sumSection(allItems);
  const saishuuGenka = grand.genka + grand.yoteiShishutsu; // 最終原価(①＋②)
  const dk = isDekidakaShown(p);

  // 列ごとに合計を表示（項目一覧の各列と対応する合計値の表）
  // 出来高予想のチェックがあるときは「支払額③」「3/31迄の出来高予定④」の列も出す（2026-12-25）
  $('#grandTotalTable').innerHTML = `
    <tr class="totals-header-row">
      <td class="label" rowspan="2">合計</td>
      <td>実行合計</td>
      <td>原価合計(①)</td>
      ${dk ? '<td class="col-shiharai">支払額③</td>' : ''}
      <td>予算残額</td>
      <td class="col-tsuika">追加工事予算</td>
      ${dk ? '<td class="col-yotei col-dekidaka">3/31迄の出来高予定④</td>' : ''}
      <td class="col-yotei">今後の支出予定(②)</td>
      <td>最終原価(①＋②)</td>
      <td>差引後残額</td>
    </tr>
    <tr class="totals-value-row">
      <td>${yen(grand.jikkou)}</td>
      <td>${yen(grand.genka)}</td>
      ${dk ? `<td class="col-shiharai">${yen(grand.shiharai)}</td>` : ''}
      <td>${yen(grand.yosanZangaku)}</td>
      <td class="col-tsuika">${yen(grand.tsuikaKoji)}</td>
      ${dk ? `<td class="col-yotei col-dekidaka">${yen(grand.dekidaka)}</td>` : ''}
      <td class="col-yotei">${yen(grand.yoteiShishutsu)}</td>
      <td>${yen(saishuuGenka)}</td>
      <td class="${grand.sabikigo < 0 ? 'neg' : ''}">${yen(grand.sabikigo)}</td>
    </tr>`;

  const keiyaku = Number(p.keiyakuKingaku) || 0;
  const tsuikaKeiyaku = Number(p.tsuikaKoujiKeiyaku) || 0;
  // 実行粗利率 = (契約金額－実行合計) ÷ 契約金額
  const jikkouArariRate = keiyaku ? ((keiyaku - grand.jikkou) / keiyaku) * 100 : null;
  // 追加工事粗利率 = (追加工事契約予定金額－追加工事実行金額) ÷ 追加工事契約予定金額
  const tsuikaArariRate = tsuikaKeiyaku ? ((tsuikaKeiyaku - grand.tsuikaKoji) / tsuikaKeiyaku) * 100 : null;
  // 最終粗利率 = (契約金額＋追加工事契約予定金額－最終原価) ÷ (契約金額＋追加工事契約予定金額)
  const saishuuBase = keiyaku + tsuikaKeiyaku;
  const saishuuArariRate = saishuuBase ? ((saishuuBase - saishuuGenka) / saishuuBase) * 100 : null;

  // 契約金額・実行合計・実行粗利率の3列グリッドの直下に、予定追加工事契約金額・
  // 追加工事実行金額・追加工事粗利率を対になるよう並べる。最終原価・最終粗利率は
  // 別グループとして右側に配置する。
  const pairCards = [
    ['契約金額', yenMark(keiyaku)],
    ['実行合計', yenMark(grand.jikkou)],
    ['実行粗利率', formatRate(jikkouArariRate)],
    ['予定追加工事契約金額', yenMark(tsuikaKeiyaku)],
    ['追加工事実行金額', yenMark(grand.tsuikaKoji)],
    ['追加工事粗利率', formatRate(tsuikaArariRate)],
  ];
  // 3/31迄の出来高予定(③＋④) = 支払額③ ＋ 3/31迄の出来高予定④（2026-12-25）
  // 出来高率 = 3/31迄の出来高予定(③＋④) ÷ 最終原価(①＋②) × 100（出来高予定列を出しているときだけ、最終原価の左に表示）
  const dekidakaTotal = grand.shiharai + grand.dekidaka;
  const dekidakaRate = saishuuGenka ? (dekidakaTotal / saishuuGenka) * 100 : null;
  const dekidakaCards = dk ? [
    ['3/31迄の出来高予定(③＋④)', yenMark(dekidakaTotal), 'dekidaka-card'],
    ['出来高率', formatRate(dekidakaRate), 'dekidaka-card'],
  ] : [];
  const finalCards = [
    ...dekidakaCards,
    ['最終原価(①＋②)', yenMark(saishuuGenka)],
    ['最終粗利率', formatRate(saishuuArariRate)],
  ];
  const cardHtml = ([label, value, cls = '']) => `
    <div class="summary-card ${cls}"><div class="label">${label}</div><div class="value">${value}</div></div>`;
  $('#summaryCards').innerHTML = `
    <div class="summary-pair-grid">${pairCards.map(cardHtml).join('')}</div>
    <div class="summary-final-group">${finalCards.map(cardHtml).join('')}</div>`;
  $('#summaryCards').classList.toggle('has-dekidaka', dk);

  // B_一般資材の予算残額マイナス項目があれば一般材警告書ボタンを表示する（ippanzai-keikoku.js側で定義）
  if (typeof updateIppanzaiWarningButton === 'function') updateIppanzaiWarningButton();
}

// ---------------- 保存（自動保存 + 手動保存） ----------------
let autosaveTimer = null;
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  $('#saveStatus').textContent = '編集中...';
  autosaveTimer = setTimeout(() => {
    saveProject(currentProject);
    $('#saveStatus').textContent = '自動保存しました（' + new Date().toLocaleTimeString('ja-JP') + '）';
  }, 800);
}
$('#saveBtn').addEventListener('click', async () => {
  saveProject(currentProject);
  // 途中経過を任意の場所へファイル保存できるようにする（Teams/メール送付にも使える）
  await exportProjectToFile();
  $('#saveStatus').textContent = '保存しました。Teams/メールで送付する場合はこのファイルを添付してください（' + new Date().toLocaleTimeString('ja-JP') + '）';
});

// ---------------- 印刷 ----------------
$('#printBtn').addEventListener('click', () => window.print());

// ---------------- CSV出力 ----------------
$('#csvBtn').addEventListener('click', () => {
  const p = currentProject;
  const dk = isDekidakaShown(p);
  const rows = [['区分', 'コード', '項目名', '実行合計', '原価合計', '支払額', '未払額', '予算残額', '追加工事予算', ...(dk ? ['3/31迄の出来高予定'] : []), '今後の支出予定', '差引後残額', '備考']];
  p.sections.forEach((sec) => {
    sec.items.forEach((it) => {
      const c = calcItem(it);
      rows.push([sec.label, it.code, it.name, it.jikkou, it.genka, it.shiharai, it.miharai, it.yosanZangaku, it.tsuikaKoji, ...(dk ? [it.dekidaka || 0] : []), it.yoteiShishutsu, c.sabikigo, it.memo || '']);
    });
  });
  const csv = '﻿' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `原価計算書_${p.koban}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
});

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------- ファイル保存/読み込み（Teams/メール送付での検印フロー用） ----------------
// サーバー・共有ストレージを使わず、工番ごとのプロジェクトデータ全体をファイルに書き出し、
// Teams/メール添付で次の担当者へ渡す運用に対応する。受け取った側は「ファイルを開く」
// （対応ブラウザ・インストール済みPWAならファイルのダブルクリック）で読み込める。
function sanitizeFilename(name) {
  return String(name ?? '').replace(/[\\/:*?"<>|]/g, '_');
}

// 保存ファイルの拡張子（2026-12-08）: 原価計算書専用の .ygen にする（中身は今までどおりJSON）。
// .json のままだと、インストールしたアプリがほかのJSONにも関連付いてしまい、
// Windowsの既定のアプリにもならずダブルクリックで開けないため（見積書アプリの .yquo と同じやり方）。
// 以前の .json もこれまでどおり開ける。一般材警告書の保存ファイルも同じ拡張子。
const GENKA_EXT = '.ygen';
const GENKA_MIME = 'application/x-yudensha-genka';
const GENKA_SAVE_TYPES = [{ description: '原価計算書データ', accept: { [GENKA_MIME]: [GENKA_EXT] } }];

function isGenkaFileName(name) {
  return /\.(ygen|json)$/i.test(name || '');
}

// ファイル名規則: 工番_原価計算書_日付_苗字.ygen （苗字は提出者本人の欄が空欄なら空欄のまま）
function buildExportFilename(project, submitterName) {
  const koban = sanitizeFilename(project.koban || '');
  const date = todayIso();
  const name = sanitizeFilename((submitterName || '').trim());
  return `${koban}_原価計算書_${date}_${name}${GENKA_EXT}`;
}

function closeAppWindow() {
  window.close();
  // window.close()はスクリプトから開いたタブ以外では多くのブラウザが無視するため、
  // 閉じられなかった場合は手動で閉じるよう案内する。
  setTimeout(() => {
    if (!window.closed) {
      const el = $('#saveStatus');
      if (el) el.textContent += '（自動で閉じられない場合は、このタブを手動で閉じてください）';
    }
  }, 300);
}

async function exportProjectToFile(project = currentProject, submitterName = null) {
  const p = project;
  const name = submitterName != null ? submitterName : (p.stampSlots?.[p.stampFlow?.stage]?.name || '');
  const filename = buildExportFilename(p, name);
  const blob = new Blob([JSON.stringify(p, null, 2)], { type: GENKA_MIME });

  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: GENKA_SAVE_TYPES,
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      $('#saveStatus').textContent = `ファイルに保存しました（${filename}）`;
      return;
    } catch (err) {
      if (err.name === 'AbortError') return; // ユーザーがキャンセル
      // 未対応/失敗時は下のフォールバックへ
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
  $('#saveStatus').textContent = `ファイルに保存しました（${filename}）`;
}

// 原価計算書データを開く共通の処理（「ファイルを開く」・ドロップ・ダブルクリック起動）
async function openProjectFromFile(file) {
  if (!file) return;
  if (!isGenkaFileName(file.name)) {
    alert(`開けるのは原価計算書のデータ（${GENKA_EXT} / 以前の .json）だけです。\n「${file.name}」は開けません。\nPDF・Excelは「PDF・Excelを読み込む」から取り込んでください。`);
    return;
  }
  try {
    const text = await file.text();
    const project = JSON.parse(text);
    if (!project || typeof project !== 'object' || !project.koban || !Array.isArray(project.sections)) {
      throw new Error('原価計算書のデータファイルではないようです');
    }
    // このPCに同じ工番のデータがあるときは、置き換わることを確認する
    if (loadProject(project.koban)
      && !confirm(`「${file.name}」を開きます。\nこのPCに保存されている工番「${project.koban}」のデータは、このファイルの内容に置き換わります。よろしいですか？`)) {
      return;
    }
    currentProject = project;
    saveProject(currentProject);
    $('#importPanel').hidden = true;
    showMainView();
    $('#saveStatus').textContent = `ファイルから開きました（${file.name}）`;
  } catch (err) {
    alert('ファイルを開けませんでした: ' + err.message);
  }
}

$('#openFileBtn').addEventListener('click', () => { $('#openFileInput').click(); });
$('#openFileInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) openProjectFromFile(file);
});

// PWAとしてインストールされている場合、ファイル(.ygen)のダブルクリックから
// このアプリが直接起動し、launchQueueでファイルを受け取れる（関連付けは manifest.json の file_handlers）。
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (launchParams) => {
    if (!launchParams.files || !launchParams.files.length) return;
    try {
      const file = await launchParams.files[0].getFile();
      await openProjectFromFile(file);
    } catch (err) {
      alert('ファイルを開けませんでした: ' + err.message);
    }
  });
}

// 画面のどこにでも原価計算書データをドロップして開けるようにする（2026-12-08）
(function setupFileDrop() {
  const overlay = $('#dropOverlay');
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  const hide = () => { depth = 0; overlay.hidden = true; };
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    overlay.hidden = false;
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.hidden = true;
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // ブラウザがファイルを開いて画面が切り替わるのを防ぐ
    hide();
    const files = Array.from(e.dataTransfer.files || []);
    if (!files.length) return;
    if (files.length > 1) {
      alert('ドロップできるのは原価計算書のデータ1つだけです。');
      return;
    }
    openProjectFromFile(files[0]);
  });
})();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* PWA非対応環境では無視 */ });
}

// ---------------- 初期化 ----------------
renderProjectSelect();
