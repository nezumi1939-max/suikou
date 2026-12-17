(function () {
  'use strict';

  const CFG = window.SUIKO_CONFIG || {};
  const DATA = window.SUIKO_DATA;
  const BASE_CROPS = DATA.cropsPayload.crops;
  const DEFAULT_DEVICES = DATA.devicesPayload.devices;

  const STORAGE_KEY = 'suiko_prod_state_v4';
  const PROFILE_KEY = 'suiko_user_profile_v1';
  const LOCAL_CLOUD_KEY = 'suiko_cloud_override_v1';

  const BATCH_COLORS = [
    '#2B4C3B', '#4A7C59', '#6B8E5E', '#3A6B7C',
    '#8B5E4B', '#7B6D8D', '#9B6B43', '#496A5C', '#5C7A67'
  ];

  // Register PWA Service Worker when served over HTTPS/localhost
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // ---------- User Profile & Cloud Config ----------
  function loadProfile() {
    try {
      const p = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null');
      if (p && p.name) return p;
    } catch (e) {}
    return { name: '', pinVerified: false };
  }

  function saveProfile(p) {
    try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch (e) {}
  }

  function loadCloudOverride() {
    try {
      const c = JSON.parse(localStorage.getItem(LOCAL_CLOUD_KEY) || 'null');
      if (c && typeof c === 'object') return c;
    } catch (e) {}
    return {};
  }

  function saveCloudOverride(c) {
    try { localStorage.setItem(LOCAL_CLOUD_KEY, JSON.stringify(c)); } catch (e) {}
  }

  let profile = loadProfile();
  let cloudOverride = loadCloudOverride();

  function getActiveConfig() {
    return {
      schoolName: cloudOverride.schoolName || CFG.schoolName || '水耕栽培ラボ',
      labId: cloudOverride.labId || CFG.labId || 'school-main-rack',
      accessPin: (cloudOverride.accessPin !== undefined ? cloudOverride.accessPin : (CFG.accessPin || '')),
      adminPin: (cloudOverride.adminPin !== undefined && cloudOverride.adminPin !== '' ? cloudOverride.adminPin : (CFG.adminPin || '9999')),
      gasUrl: cloudOverride.gasUrl || CFG.gasUrl || '',
      firebase: cloudOverride.firebase || CFG.firebase || null
    };
  }

  function isAdminUser() {
    return !!profile.isAdmin;
  }

  function canModifyBatch(batch) {
    if (!batch) return false;
    if (isAdminUser()) return true;
    const myName = (profile.name || '').trim();
    const owner = (batch.grower || '').trim();
    return !!(myName && owner && myName === owner);
  }

  function requireAdmin(actionLabel = 'この操作') {
    if (isAdminUser()) return true;
    showToast(`${actionLabel}は管理者（先生）のみ可能です。「設定」から解除してください`);
    return false;
  }

  // ---------- Dynamic Accessors ----------
  function getAllCrops() {
    return [...(state.customCrops || []), ...BASE_CROPS];
  }

  function getCropById(id) {
    return getAllCrops().find(c => c.id === id) || null;
  }

  function getDevices() {
    return state.devices && state.devices.length ? state.devices : DEFAULT_DEVICES;
  }

  function getDeviceById(id) {
    return getDevices().find(d => d.id === id) || getDevices()[0];
  }

  // ---------- Date & Number Utilities ----------
  function formatDateISO(d) {
    const dt = new Date(d);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function formatJP(iso) {
    if (!iso) return '-';
    const [, m, d] = iso.split('-').map(Number);
    return `${m}月${d}日`;
  }

  function formatFullJP(iso) {
    if (!iso) return '-';
    const [y, m, d] = iso.split('-').map(Number);
    return `${y}/${m}/${d}`;
  }

  function addDays(iso, days) {
    const dt = new Date(iso + 'T00:00:00');
    dt.setDate(dt.getDate() + Math.round(days));
    return formatDateISO(dt);
  }

  function diffDays(isoA, isoB) {
    const a = new Date(isoA + 'T00:00:00');
    const b = new Date(isoB + 'T00:00:00');
    return Math.round((b - a) / 86400000);
  }

  function todayISO() {
    return formatDateISO(new Date());
  }

  function parseRange(str) {
    if (!str) return [0, 0];
    const m = String(str).match(/(\d+(?:\.\d+)?)\s*[-〜~]\s*(\d+(?:\.\d+)?)/);
    if (m) return [parseFloat(m[1]), parseFloat(m[2])];
    const n = parseFloat(str);
    return isNaN(n) ? [0, 0] : [n, n];
  }

  function avgWeightG(crop) {
    if (!crop) return 120;
    const [a, b] = parseRange(crop.harvest_weight_g);
    if (a === 0 && b === 0) return 120;
    return Math.round((a + b) / 2);
  }

  function recomputeDevicePitch(dev) {
    const rows = Math.max(1, Number(dev.rows) || 1);
    const cols = Math.max(1, Number(dev.cols) || 1);
    const w = Math.max(10, Number(dev.width_cm) || 87);
    const d = Math.max(10, Number(dev.depth_cm) || 29.8);
    const mx = dev.margin_x_cm != null ? Number(dev.margin_x_cm) : Math.min(4, w * 0.05);
    const my = dev.margin_y_cm != null ? Number(dev.margin_y_cm) : Math.min(7.5, d * 0.12);
    const px = cols > 1 ? Math.round(((w - 2 * mx) / (cols - 1)) * 100) / 100 : w;
    const py = rows > 1 ? Math.round(((d - 2 * my) / (rows - 1)) * 100) / 100 : d;
    return { ...dev, rows, cols, total_holes: rows * cols, width_cm: w, depth_cm: d, margin_x_cm: mx, margin_y_cm: my, pitch_x_cm: px, pitch_y_cm: py };
  }

  // ---------- Geometry & Placement Engine ----------
  function holeCoordLabel(row, col) {
    return `${String.fromCharCode(65 + row)}${col + 1}`;
  }

  function holePositionCm(device, row, col) {
    return { x: device.margin_x_cm + col * device.pitch_x_cm, y: device.margin_y_cm + row * device.pitch_y_cm };
  }

  function distanceCm(device, h1, h2) {
    const p1 = holePositionCm(device, h1.row, h1.col);
    const p2 = holePositionCm(device, h2.row, h2.col);
    return Math.hypot(p1.x - p2.x, p1.y - p2.y);
  }

  function isPinchableHerb(crop) {
    return !!(crop && crop.family === 'シソ科');
  }

  function evaluateDeviceCompatibility(device, crop) {
    const isNft = device.type === 'nft';
    const suit = isNft ? crop.nft_suitability : crop.aeroponic_suitability;
    const hLimit = device.height_limit_cm;
    const heightTip = isPinchableHerb(crop) ? '早採り・摘芯' : '早採り・若採り収穫';

    let heightStatus = 'ok';
    let heightText = `草丈 ${crop.height_cm_min}〜${crop.height_cm_max}cm（ライト高 ${hLimit}cm に対して余裕あり）`;
    if (crop.height_cm_min > hLimit) {
      heightStatus = 'danger';
      heightText = `草丈 ${crop.height_cm_min}〜${crop.height_cm_max}cm がライト高 ${hLimit}cm を超えます（${heightTip}または2〜3段目NFT推奨）`;
    } else if (crop.height_cm_max > hLimit) {
      heightStatus = 'warn';
      heightText = `最大草丈 ${crop.height_cm_max}cm がライト高 ${hLimit}cm に近いため、${heightTip}で ${hLimit - 2}cm 以内に管理すると安心です`;
    }

    let suitStatus = (suit === '◎' || suit === '○') ? 'ok' : (suit === '△' ? 'warn' : 'danger');
    let score = (suit === '◎' ? 50 : suit === '○' ? 35 : suit === '△' ? 10 : -50) +
                (heightStatus === 'ok' ? 40 : heightStatus === 'warn' ? 20 : -40);
    return { suit, suitStatus, heightStatus, heightText, score };
  }

  function evaluateTankCompatibility(deviceId, crop) {
    const dev = getDeviceById(deviceId);
    const sameTankDeviceIds = getDevices()
      .filter(d => (d.tank_id && dev.tank_id) ? d.tank_id === dev.tank_id : d.id === dev.id)
      .map(d => d.id);
    const existingBatches = state.batches.filter(b => sameTankDeviceIds.includes(b.deviceId) && b.holes.length > 0);
    if (existingBatches.length === 0) {
      return { status: 'ok', text: `${dev.tank_name} は現在空のため問題なく開始できます（${crop.tank_group}）` };
    }

    const existingGroups = [...new Set(existingBatches.map(b => getCropById(b.cropId)?.tank_group).filter(Boolean))];
    if (crop.tank_group === 'G6_単独タンク推奨' || existingGroups.includes('G6_単独タンク推奨')) {
      return { status: 'danger', text: `単独タンク管理が必要な品目が含まれるため、別系統（例：NFT系統A/Bの空き側）での栽培をおすすめします。` };
    }
    if (existingGroups.every(g => g === crop.tank_group)) {
      return { status: 'ok', text: `相性◎：${dev.tank_name} の既存作物と同じ養液グループ（${crop.tank_group}）のため混植OKです。` };
    }
    const leafSet = ['G1_葉菜標準', 'G2_葉菜高pH', 'G4_高温ハーブ葉菜', 'G7_マイクログリーン'];
    if (existingGroups.every(g => leafSet.includes(g)) && leafSet.includes(crop.tank_group)) {
      return { status: 'warn', text: `条件付き混植OK：${dev.tank_name}（${existingGroups.join('・')}）と近いグループです。EC 1.3〜1.6 / pH 6.0〜6.3 に歩み寄るか、もう一方のNFT系統に分けるとさらに理想です。` };
    }
    return { status: 'warn', text: `別系統推奨：${dev.tank_name}（${existingGroups.join('・')}）と適正EC/pHが異なるため、別系統タンク（2段目/3段目の切り替え）がおすすめです。` };
  }

  // ---------- Japanese Fuzzy Search (Hiragana / Katakana / Kanji / Synonyms) ----------
  const SEARCH_ALIASES = [
    ['ほうれんそう', 'ほうれん草', '法蓮草', '菠薐草', 'スピナッチ'],
    ['こまつな', '小松菜'],
    ['みずな', '水菜', '京水菜', '京みずな'],
    ['みつば', '三つ葉', '三葉', '糸三つ葉'],
    ['しゅんぎく', '春菊', '菊菜'],
    ['ちんげんさい', '青梗菜', 'チンゲン菜'],
    ['わさびな', 'わさび菜', '山葵菜', 'ワサビリーフ', 'からし菜', 'マスタード'],
    ['いちご', '苺', 'ストロベリー'],
    ['らでぃっしゅ', '二十日大根', 'はつかだいこん', '赤丸'],
    ['しろな', '大阪しろな', '白菜'],
    ['みぶな', '壬生菜'],
    ['せり', '芹', '根せり', '水せり'],
    ['しそ', '紫蘇', '大葉', 'おおば', '芽じそ', 'むらめ'],
    ['ぱくちー', '香菜', 'コリアンダー', 'シャンツァイ'],
    ['ばじる', 'メボウキ', 'バジル'],
    ['たーさい', '搨菜', 'タアサイ'],
    ['はだいこん', '葉大根', '大根葉'],
    ['はにんじん', '葉人参', '葉にんじん', '人参葉'],
    ['とうみょう', '豆苗', 'えんどう豆', 'エンドウ'],
    ['かいわれ', '貝割れ', 'かいわれ大根'],
    ['れたす', '萵苣', 'チシャ', 'ちしゃ', 'サラダ菜', 'サニー', 'フリル', 'バタビア', 'ロメイン'],
    ['とまと', '蕃茄', 'ミニトマト', 'マイクロトマト', 'レジナ'],
    ['にんにく', '大蒜', 'ガーリック', '発芽にんにく'],
    ['おかひじき', '陸鹿尾菜'],
    ['さんとうさい', '山東菜', 'べか菜'],
    ['ゆきな', '雪菜', '仙台雪菜'],
    ['るっこら', 'ロケット', 'セルバチコ'],
    ['くれそん', 'オランダガラシ'],
    ['ぱせり', 'パセリ', 'オランダゼリ'],
    ['ちゃーびる', 'セルフィーユ'],
    ['ちゃいぶ', '西洋あさつき', 'あさつき'],
    ['すーぷせろり', 'キンサイ', '葉セロリ', 'セロリ'],
    ['びおら', 'パンジー', 'エディブルフラワー', '食用花']
  ];

  function normalizeJa(str) {
    if (!str) return '';
    return String(str)
      .normalize('NFKC')
      .toLowerCase()
      // Convert Katakana (ァ-ヶ) to Hiragana (ぁ-ゖ)
      .replace(/[\u30a1-\u30f6]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60))
      .replace(/[\s・／/（）()「」\-ー_]/g, '');
  }

  const NORMALIZED_ALIAS_GROUPS = SEARCH_ALIASES.map(group => group.map(normalizeJa));

  function buildCropSearchText(crop) {
    if (crop._searchIndex) return crop._searchIndex;
    const base = normalizeJa([
      crop.name, crop.kana, crop.category, crop.sub_type,
      crop.official_class, crop.family, crop.seed_maker_examples,
      crop.cultivation_tips
    ].join(' '));
    let extra = '';
    for (const grp of NORMALIZED_ALIAS_GROUPS) {
      if (grp.some(term => term && base.includes(term))) {
        extra += ' ' + grp.join(' ');
      }
    }
    crop._searchIndex = base + extra;
    return crop._searchIndex;
  }

  function matchesCropSearch(crop, rawQuery) {
    if (!rawQuery || !rawQuery.trim()) return true;
    const tokens = rawQuery.trim().split(/\s+/).map(normalizeJa).filter(Boolean);
    if (!tokens.length) return true;
    const idx = buildCropSearchText(crop);
    return tokens.every(tok => idx.includes(tok));
  }

  function getRecommendedSpacing(crop, mode = 'standard') {
    const pMin = crop.spacing_cm_min || 10;
    const pMax = crop.spacing_cm_max || pMin;
    // Plant spacing (株間: horizontal along row) & Row spacing (条間: vertical between rows)
    if (mode === 'dense') {
      return {
        plantSpacingCm: pMin,
        rowSpacingCm: Math.max(pMin, Math.round((pMin + 1) * 10) / 10)
      };
    }
    const stdPlant = Math.round(((pMin + pMax) / 2) * 10) / 10;
    const stdRow = Math.round((Math.max(stdPlant, Math.min(pMax + 2, stdPlant + 2))) * 10) / 10;
    return { plantSpacingCm: stdPlant, rowSpacingCm: stdRow };
  }

  function computeOptimalPlacement(device, crop, mode, desiredQty, customPlantCm = null, customRowCm = null) {
    const occupiedMap = getOccupiedHoleMap(device.id);
    const occupiedList = Object.values(occupiedMap).map(item => {
      const oc = getCropById(item.batch.cropId);
      const sp = oc ? getRecommendedSpacing(oc, 'dense') : { plantSpacingCm: 12, rowSpacingCm: 12 };
      return { row: item.row, col: item.col, plantSpacingCm: sp.plantSpacingCm, rowSpacingCm: sp.rowSpacingCm };
    });

    const rec = getRecommendedSpacing(crop, mode === 'dense' ? 'dense' : 'standard');
    const targetPlantCm = (customPlantCm && customPlantCm > 0) ? customPlantCm : rec.plantSpacingCm;
    const targetRowCm = (customRowCm && customRowCm > 0) ? customRowCm : rec.rowSpacingCm;

    const allEmpty = [];
    for (let r = 0; r < device.rows; r++) {
      for (let c = 0; c < device.cols; c++) {
        if (!occupiedMap[`${r}-${c}`]) allEmpty.push({ row: r, col: c });
      }
    }

    function hasClearance(h1, h2, sx, sy) {
      const p1 = holePositionCm(device, h1.row, h1.col);
      const p2 = holePositionCm(device, h2.row, h2.col);
      const dx = Math.abs(p1.x - p2.x);
      const dy = Math.abs(p1.y - p2.y);
      const effX = Math.max(1, sx - 0.4);
      const effY = Math.max(1, sy - 0.4);
      // Elliptic clearance: horizontal >= 株間, vertical >= 条間, staggered smoothly accounts for both!
      return ((dx * dx) / (effX * effX) + (dy * dy) / (effY * effY)) >= 0.98;
    }

    function canPlace(cand, placed) {
      for (const occ of occupiedList) {
        const reqX = (targetPlantCm + occ.plantSpacingCm) / 2;
        const reqY = (targetRowCm + occ.rowSpacingCm) / 2;
        if (!hasClearance(cand, occ, reqX, reqY)) return false;
      }
      for (const p of placed) {
        if (!hasClearance(cand, p, targetPlantCm, targetRowCm)) return false;
      }
      return true;
    }

    const strategies = [
      () => {
        const placed = [];
        const ord = [...allEmpty].sort((a, b) => ((a.row + a.col) % 2) - ((b.row + b.col) % 2) || a.row - b.row || a.col - b.col);
        for (const h of ord) if (canPlace(h, placed)) placed.push(h);
        return { name: '千鳥配置（株間×条間 最適互い違い）', holes: placed };
      },
      () => {
        const placed = [];
        const ord = [...allEmpty].sort((a, b) => ((a.row + a.col + 1) % 2) - ((b.row + b.col + 1) % 2) || a.row - b.row || a.col - b.col);
        for (const h of ord) if (canPlace(h, placed)) placed.push(h);
        return { name: '千鳥配置（逆位相）', holes: placed };
      },
      () => {
        const placed = [];
        const ord = [...allEmpty].sort((a, b) => a.col - b.col || a.row - b.row);
        for (const h of ord) if (canPlace(h, placed)) placed.push(h);
        return { name: '列優先・均等配置', holes: placed };
      },
      () => {
        const placed = [];
        for (const h of allEmpty) if (canPlace(h, placed)) placed.push(h);
        return { name: '格子配置（株間×条間 整列）', holes: placed };
      }
    ];

    let best = { name: '千鳥配置', holes: [] };
    for (const fn of strategies) {
      const res = fn();
      if (res.holes.length > best.holes.length) best = res;
    }

    let finalHoles = best.holes;
    if (desiredQty && desiredQty > 0 && desiredQty < finalHoles.length) {
      finalHoles = [...finalHoles].sort((a, b) => a.col - b.col || a.row - b.row).slice(0, desiredQty);
    }

    let actualMinDist = null, actualMinDx = null, actualMinDy = null;
    for (let i = 0; i < finalHoles.length; i++) {
      for (let j = i + 1; j < finalHoles.length; j++) {
        const p1 = holePositionCm(device, finalHoles[i].row, finalHoles[i].col);
        const p2 = holePositionCm(device, finalHoles[j].row, finalHoles[j].col);
        const dx = Math.abs(p1.x - p2.x);
        const dy = Math.abs(p1.y - p2.y);
        const d = Math.hypot(dx, dy);
        if (actualMinDist === null || d < actualMinDist) actualMinDist = d;
        if (dy < 0.5 && dx > 0.5 && (actualMinDx === null || dx < actualMinDx)) actualMinDx = dx;
        if (dx < 0.5 && dy > 0.5 && (actualMinDy === null || dy < actualMinDy)) actualMinDy = dy;
      }
    }

    const colSkip = Math.max(1, Math.ceil((targetPlantCm - 0.4) / Math.max(1, device.pitch_x_cm)));
    const rowSkip = Math.max(1, Math.ceil((targetRowCm - 0.4) / Math.max(1, device.pitch_y_cm)));

    return {
      strategyName: best.name,
      holes: finalHoles,
      maxPossible: best.holes.length,
      targetPlantSpacingCm: targetPlantCm,
      targetRowSpacingCm: targetRowCm,
      actualMinDistCm: actualMinDist ? Math.round(actualMinDist * 10) / 10 : null,
      actualPlantSpacingCm: actualMinDx ? Math.round(actualMinDx * 10) / 10 : null,
      actualRowSpacingCm: actualMinDy ? Math.round(actualMinDy * 10) / 10 : null,
      colSkip,
      rowSkip
    };
  }

  function computeEmptyMaxCount(device, crop) {
    const rec = getRecommendedSpacing(crop, 'standard');
    const effX = Math.max(1, rec.plantSpacingCm - 0.4);
    const effY = Math.max(1, rec.rowSpacingCm - 0.4);
    const all = [];
    for (let r = 0; r < device.rows; r++) {
      for (let c = 0; c < device.cols; c++) all.push({ row: r, col: c });
    }
    const ordered = [...all].sort((a, b) => ((a.row + a.col) % 2) - ((b.row + b.col) % 2) || a.row - b.row || a.col - b.col);
    const placed = [];
    for (const h of ordered) {
      const p1 = holePositionCm(device, h.row, h.col);
      const ok = placed.every(q => {
        const p2 = holePositionCm(device, q.row, q.col);
        const dx = Math.abs(p1.x - p2.x), dy = Math.abs(p1.y - p2.y);
        return ((dx * dx) / (effX * effX) + (dy * dy) / (effY * effY)) >= 0.98;
      });
      if (ok) placed.push(h);
    }
    return placed.length;
  }

  // 育苗移植（播種箱 → 深さのある育苗箱へ移し替え）の日数目安：
  // ウレタン底から主根・側根が出て、子葉の間から本葉が顔を出す（本葉0.5〜1枚期）タイミング
  function getNurseryTransplantDays(crop) {
    const daysSeedling = crop?.days_seedling || 0;
    if (daysSeedling <= 0) return 0; // マイクログリーン等の直まき品目
    const [germMin, germMax] = parseRange(crop.days_germination);
    const germAvg = germMax > 0 ? (germMin + germMax) / 2 : 3;
    const fam = crop.family || '';
    let afterGerm = 6.5; // キク科（レタス類）等：発芽約3日 + 6.5日 ≒ 約10日
    if (fam.includes('アブラナ科')) afterGerm = 4.5; // 小松菜・水菜等：初期生育が早い（約7〜8日）
    else if (fam.includes('ヒユ科')) afterGerm = 4.5; // ほうれん草等：直根が早く伸びる（約10日）
    else if (fam.includes('シソ科')) afterGerm = 6.5; // バジル等（約11〜12日）
    else if (fam.includes('セリ科')) afterGerm = 5.5; // パクチー・パセリ等（約14〜16日）
    else if (fam.includes('ナス科')) afterGerm = 7.5; // 矮性ミニトマト等（約13〜14日）
    const est = Math.round(germAvg + afterGerm);
    const minDays = Math.min(daysSeedling - 3, Math.max(5, Math.round(daysSeedling * 0.45)));
    const maxDays = Math.max(minDays, Math.min(daysSeedling - 3, Math.round(daysSeedling * 0.7)));
    return Math.max(minDays, Math.min(maxDays, est));
  }

  function calculateSchedule(crop, baseDate, dateType) {
    const daysSeedling = crop.days_seedling || 0;
    const daysNursery = getNurseryTransplantDays(crop);
    const daysGrowAvg = Math.round((crop.days_transplant_to_harvest_min + crop.days_transplant_to_harvest_max) / 2);
    const transplantDate = dateType === 'transplant' ? baseDate : addDays(baseDate, daysSeedling);
    const sowDate = dateType === 'transplant' ? addDays(baseDate, -daysSeedling) : baseDate;
    const seedlingStart = daysNursery > 0 ? addDays(sowDate, daysNursery) : sowDate;
    return {
      sowDate,
      seedlingStart,
      transplantDate,
      harvestDate: addDays(transplantDate, daysGrowAvg),
      harvestDateMin: addDays(transplantDate, crop.days_transplant_to_harvest_min),
      harvestDateMax: addDays(transplantDate, crop.days_transplant_to_harvest_max)
    };
  }

  function getBatchStage(batch) {
    const today = todayISO();
    if (batch.seedlingStart && batch.seedlingStart !== batch.sowDate && today < batch.seedlingStart) {
      return { key: 'sowing', label: '播種箱（発芽中）', badgeClass: 'badge-info', detail: `育苗移植まであと ${diffDays(today, batch.seedlingStart)}日` };
    }
    if (today < batch.transplantDate) {
      return { key: 'seedling', label: '育苗箱（移植済）', badgeClass: 'badge-info', detail: `定植まであと ${diffDays(today, batch.transplantDate)}日` };
    }
    const daysToHarv = diffDays(today, batch.harvestDate);
    if (daysToHarv <= 0) {
      return { key: 'harvest', label: '収穫適期', badgeClass: 'badge-warn', detail: daysToHarv === 0 ? '今日が収穫予定日' : `予定から ${Math.abs(daysToHarv)}日経過` };
    }
    if (daysToHarv <= 5) {
      return { key: 'harvest', label: 'まもなく収穫', badgeClass: 'badge-ok', detail: `収穫まであと ${daysToHarv}日` };
    }
    return { key: 'growing', label: '定植・生育中', badgeClass: 'badge-ok', detail: `収穫まであと ${daysToHarv}日` };
  }

  // ---------- State Management (Local + Cloud Firestore Sync) ----------
  function createEmptyProductionState() {
    return {
      activeDeviceId: 'tier1_aero',
      devices: JSON.parse(JSON.stringify(DEFAULT_DEVICES)),
      customCrops: [],
      batches: [],
      harvestHistory: [],
      nutrientLogs: [],
      quantLogs: []
    };
  }

  function createSampleState() {
    const today = todayISO();
    const cRed = BASE_CROPS.find(c => c.id === 'lettuce_handsome_red') || BASE_CROPS[0];
    const cWasabi = BASE_CROPS.find(c => c.id === 'leaf_wasabina') || BASE_CROPS[0];
    const cChingen = BASE_CROPS.find(c => c.id === 'tokutei_chingensai') || BASE_CROPS[0];
    const cFrill = BASE_CROPS.find(c => c.id === 'lettuce_frill_ice') || BASE_CROPS[0];

    return {
      activeDeviceId: 'tier2_nft_a',
      devices: JSON.parse(JSON.stringify(DEFAULT_DEVICES)),
      customCrops: [],
      batches: [
        {
          id: 'batch_tier2_red',
          deviceId: 'tier2_nft_a',
          cropId: cRed.id,
          grower: '佐藤さん',
          color: '#8B4A52',
          ...calculateSchedule(cRed, addDays(today, -22), 'transplant'),
          holes: [
            { row: 0, col: 0 }, { row: 0, col: 2 }, { row: 0, col: 4 }, { row: 0, col: 6 }, { row: 0, col: 8 }, { row: 0, col: 10 },
            { row: 1, col: 1 }, { row: 1, col: 3 }, { row: 1, col: 5 }, { row: 1, col: 7 }, { row: 1, col: 9 },
            { row: 2, col: 0 }, { row: 2, col: 2 }, { row: 2, col: 4 }, { row: 2, col: 6 }, { row: 2, col: 8 }, { row: 2, col: 10 },
            { row: 3, col: 1 }, { row: 3, col: 3 }, { row: 3, col: 5 }, { row: 3, col: 7 }, { row: 3, col: 9 }
          ]
        },
        {
          id: 'batch_tier3_frill',
          deviceId: 'tier3_nft_b',
          cropId: cFrill.id,
          grower: '高橋さん',
          color: BATCH_COLORS[0],
          ...calculateSchedule(cFrill, addDays(today, -14), 'transplant'),
          holes: [
            { row: 0, col: 0 }, { row: 0, col: 2 }, { row: 0, col: 4 }, { row: 0, col: 6 }, { row: 0, col: 8 }, { row: 0, col: 10 },
            { row: 1, col: 1 }, { row: 1, col: 3 }, { row: 1, col: 5 }, { row: 1, col: 7 }, { row: 1, col: 9 }
          ]
        },
        {
          id: 'batch_tier1_wasabi',
          deviceId: 'tier1_aero',
          cropId: cWasabi.id,
          grower: '鈴木さん',
          color: BATCH_COLORS[1],
          ...calculateSchedule(cWasabi, addDays(today, -15), 'transplant'),
          holes: [
            { row: 0, col: 0 }, { row: 0, col: 3 }, { row: 0, col: 6 },
            { row: 3, col: 1 }, { row: 3, col: 4 }, { row: 3, col: 7 },
            { row: 6, col: 0 }, { row: 6, col: 3 }, { row: 6, col: 6 }
          ]
        },
        {
          id: 'batch_tier1_chingen',
          deviceId: 'tier1_aero',
          cropId: cChingen.id,
          grower: '田中さん',
          color: BATCH_COLORS[3],
          ...calculateSchedule(cChingen, addDays(today, -12), 'transplant'),
          holes: [
            { row: 0, col: 10 }, { row: 0, col: 13 }, { row: 0, col: 15 },
            { row: 3, col: 9 }, { row: 3, col: 12 }, { row: 3, col: 14 },
            { row: 6, col: 10 }, { row: 6, col: 13 }, { row: 6, col: 15 }
          ]
        }
      ],
      harvestHistory: [],
      nutrientLogs: [
        {
          id: 'nl_sample_1',
          date: today,
          time: '09:15',
          deviceId: 'tier2_nft_a',
          deviceName: '2段目｜NFT 系統A（奥22＋手前22）',
          tankName: 'NFT 左のタンク（系統A）',
          ec: 1.5,
          ph: 6.0,
          waterTemp: 19.5,
          status: '良好',
          by: '佐藤さん'
        }
      ],
      quantLogs: []
    };
  }

  function normalizeState(parsed) {
    if (!Array.isArray(parsed.devices) || parsed.devices.length === 0) parsed.devices = JSON.parse(JSON.stringify(DEFAULT_DEVICES));
    if (!Array.isArray(parsed.customCrops)) parsed.customCrops = [];
    if (!Array.isArray(parsed.batches)) parsed.batches = [];
    if (!Array.isArray(parsed.harvestHistory)) parsed.harvestHistory = [];
    if (!Array.isArray(parsed.nutrientLogs)) parsed.nutrientLogs = [];
    if (!Array.isArray(parsed.quantLogs)) parsed.quantLogs = [];
    const validIds = new Set([...parsed.customCrops.map(c => c.id), ...BASE_CROPS.map(c => c.id)]);
    parsed.batches = parsed.batches.filter(b => validIds.has(b.cropId));
    return parsed;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return normalizeState(JSON.parse(raw));
    } catch (e) {}
    return createSampleState();
  }

  let gasPushTimer = null;

  function buildGasPayload(syncCalendar = true) {
    const ac = getActiveConfig();
    const stateCore = {
      devices: state.devices,
      customCrops: state.customCrops,
      batches: state.batches,
      harvestHistory: state.harvestHistory,
      nutrientLogs: state.nutrientLogs,
      quantLogs: state.quantLogs || []
    };
    return {
      syncedAt: new Date().toISOString(),
      schoolName: ac.schoolName,
      updatedBy: profile.name || 'メンバー',
      syncCalendar,
      stateJson: JSON.stringify(stateCore),
      batches: state.batches.map(b => {
        const c = getCropById(b.cropId), d = getDeviceById(b.deviceId);
        if (!c || !d) return null;
        return {
          deviceName: d.name, tankName: d.tank_name, grower: b.grower, cropName: c.name,
          count: b.holes.length, estWeightG: b.holes.length * avgWeightG(c),
          holes: b.holes.map(h => holeCoordLabel(h.row, h.col)).join(' '),
          sowDate: b.sowDate, transplantDate: b.transplantDate, harvestDate: b.harvestDate
        };
      }).filter(Boolean),
      harvestHistory: state.harvestHistory || [],
      nutrientLogs: state.nutrientLogs || []
    };
  }

  function scheduleGasAutoSave() {
    const ac = getActiveConfig();
    if (!ac.gasUrl || !ac.gasUrl.startsWith('http')) return;
    clearTimeout(gasPushTimer);
    gasPushTimer = setTimeout(async () => {
      try {
        await fetch(ac.gasUrl, {
          method: 'POST', mode: 'no-cors',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(buildGasPayload(true))
        });
        if (!window.SuikoCloud?.isConnected()) {
          updateSyncPill('live', 'シート共有中');
        }
      } catch (e) {}
    }, 1000);
  }

  async function pullFromGas(showNotify = false) {
    const ac = getActiveConfig();
    if (!ac.gasUrl || !ac.gasUrl.startsWith('http')) return false;
    if (!window.SuikoCloud?.isConnected()) updateSyncPill('connecting', 'シート読込中…');
    try {
      const res = await fetch(ac.gasUrl + (ac.gasUrl.includes('?') ? '&' : '?') + 't=' + Date.now());
      const data = await res.json();
      if (data && data.ok) {
        if (data.hasData && data.stateJson) {
          const parsed = JSON.parse(data.stateJson);
          const keepActive = state.activeDeviceId;
          state = normalizeState({ ...parsed, activeDeviceId: keepActive });
          saveState(true);
          renderAll();
        }
        if (!window.SuikoCloud?.isConnected()) updateSyncPill('live', 'シート共有中');
        if (showNotify) showToast(data.hasData ? `最新データを読み込みました（更新：${data.updatedBy || 'メンバー'}）` : 'スプレッドシートに接続済みです');
        return true;
      }
    } catch (err) {
      console.warn('GAS pull error:', err);
      if (!window.SuikoCloud?.isConnected()) updateSyncPill('error', 'シート読込エラー');
    }
    return false;
  }

  function saveState(skipCloudPush = false) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {}
    if (!skipCloudPush) {
      if (window.SuikoCloud?.isConnected()) {
        window.SuikoCloud.pushState({
          devices: state.devices,
          customCrops: state.customCrops,
          batches: state.batches,
          harvestHistory: state.harvestHistory,
          nutrientLogs: state.nutrientLogs,
          quantLogs: state.quantLogs || []
        }, profile.name || 'メンバー');
      }
      scheduleGasAutoSave();
    }
  }

  let state = loadState();
  let currentProposal = null;
  let highlightedBatchId = null;
  let rackViewMode = '3d';
  let rack3dRot = { x: -18, y: -24 };
  let dbFilter = 'all';
  let scheduleGrowerFilter = 'all';
  let adviceCategory = 'zone_new_leaf';
  let selectedSymptom = 'def_ca';

  function getOccupiedHoleMap(deviceId) {
    const map = {};
    for (const batch of state.batches) {
      if (batch.deviceId !== deviceId) continue;
      for (const h of batch.holes) map[`${h.row}-${h.col}`] = { row: h.row, col: h.col, batch };
    }
    return map;
  }

  // ---------- Cloud Connection ----------
  function updateSyncPill(status, label) {
    const pill = document.getElementById('syncStatusPill');
    const lbl = document.getElementById('syncStatusLabel');
    pill.className = 'sync-pill ' + (status === 'live' ? 'live' : status === 'error' ? 'error' : '');
    lbl.textContent = label;
  }

  async function initCloudSync() {
    const ac = getActiveConfig();
    if (ac.firebase && window.SuikoCloud) {
      await window.SuikoCloud.connect(
        ac.firebase,
        ac.labId,
        (remoteState, updatedBy) => {
          const keepActive = state.activeDeviceId;
          state = normalizeState({ ...remoteState, activeDeviceId: keepActive });
          saveState(true);
          renderAll();
          if (updatedBy) showToast(`${updatedBy} の更新をリアルタイム反映しました`);
        },
        (status, label) => updateSyncPill(status, label)
      );
      return;
    }
    if (ac.gasUrl && ac.gasUrl.startsWith('http')) {
      await pullFromGas(false);
      return;
    }
    updateSyncPill('local', 'ローカル保存');
  }

  // ---------- Welcome / School PIN Gate ----------
  function checkGate() {
    const ac = getActiveConfig();
    const needPin = !!(ac.accessPin && ac.accessPin.trim());
    const okName = !!(profile.name && profile.name.trim());
    const okPin = !needPin || (profile.pinVerified === ac.accessPin);

    document.getElementById('gateSchoolSub').textContent = ac.schoolName;
    document.getElementById('gatePinField').style.display = needPin ? 'flex' : 'none';
    document.getElementById('gateNameInput').value = profile.name || '';

    if (!okName || !okPin) {
      document.getElementById('gateOverlay').classList.add('open');
    } else {
      document.getElementById('gateOverlay').classList.remove('open');
    }
  }

  // ---------- Toast & Modal ----------
  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function openModal(eyebrow, title, bodyHtml) {
    document.getElementById('modalEyebrow').textContent = eyebrow;
    document.getElementById('modalTitle').textContent = title;
    document.getElementById('modalBody').innerHTML = bodyHtml;
    document.getElementById('modalBackdrop').classList.add('open');
  }

  function closeModal() {
    document.getElementById('modalBackdrop').classList.remove('open');
  }

  function switchTab(tabId) {
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    document.getElementById(`tab-${tabId}`)?.classList.add('active');
    document.querySelector(`.nav-btn[data-tab="${tabId}"]`)?.classList.add('active');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ---------- Render: HOME ----------
  function renderHome() {
    const ac = getActiveConfig();
    document.getElementById('brandTitleText').textContent = 'SUIKO';
    const adminTag = isAdminUser() ? '（管理者）' : '';
    document.getElementById('homeUserGreeting').textContent = profile.name ? `${ac.schoolName} ・ ${profile.name}${adminTag}` : `${ac.schoolName}${adminTag}`;

    const devices = getDevices();
    const totalHolesAll = devices.reduce((s, d) => s + d.total_holes, 0);
    const plantedHolesAll = state.batches.reduce((s, b) => s + b.holes.length, 0);
    const emptyHolesAll = Math.max(0, totalHolesAll - plantedHolesAll);

    const today = todayISO();
    const soonBatches = state.batches.filter(b => diffDays(today, b.harvestDate) <= 14);
    const soonPlants = soonBatches.reduce((s, b) => s + b.holes.length, 0);
    const soonGrams = soonBatches.reduce((s, b) => s + b.holes.length * avgWeightG(getCropById(b.cropId)), 0);

    document.getElementById('homeSubLabel').textContent = `3段ラック（全${totalHolesAll}穴）・実用栽培品目 ${getAllCrops().length}種`;

    document.getElementById('homeKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">栽培中</div>
        <div class="kpi-value">${plantedHolesAll}<span class="kpi-unit">株</span></div>
        <div class="kpi-meta">${state.batches.length}バッチ稼働</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">現在の空き穴</div>
        <div class="kpi-value">${emptyHolesAll}<span class="kpi-unit">穴</span></div>
        <div class="kpi-meta">全${totalHolesAll}穴中</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">14日以内の収穫</div>
        <div class="kpi-value">${soonPlants}<span class="kpi-unit">株</span></div>
        <div class="kpi-meta">約${(soonGrams / 1000).toFixed(1)}kg見込</div>
      </div>
    `;

    // 3-Tier Visual Rack (Top = 3段目 → Bottom = 1段目)
    const sortedTiers = [...devices].sort((a, b) => (b.tier || 0) - (a.tier || 0));
    document.getElementById('homeRackTower').innerHTML = sortedTiers.map(d => {
      const occ = Object.keys(getOccupiedHoleMap(d.id)).length;
      const pct = Math.round((occ / Math.max(1, d.total_holes)) * 100);
      const devBatches = state.batches.filter(b => b.deviceId === d.id);
      const cropNames = [...new Set(devBatches.map(b => getCropById(b.cropId)?.name).filter(Boolean))];
      return `
        <div class="rack-tier ${d.type === 'aeroponic' ? 'aero' : ''}" data-jump-device="${d.id}">
          <div class="rack-tier-head">
            <div>
              <div class="rack-tier-tag">${d.tier_label || ''} ・ ${d.tank_name}</div>
              <div style="font-weight:700; font-size:13.5px; margin-top:1px;">${d.name}</div>
            </div>
            <span class="badge ${occ > 0 ? 'badge-ok' : 'badge-neutral'}">${occ} / ${d.total_holes}穴</span>
          </div>
          <div class="muted-text" style="font-size:11.5px; margin-top:4px;">
            ${d.width_cm}×${d.depth_cm}cm ・ 高${d.height_limit_cm}cm ・
            ${cropNames.length ? `栽培中：${cropNames.slice(0, 2).join('、')}${cropNames.length > 2 ? ' ほか' : ''}` : '現在空き（タップして配置）'}
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%; background:${d.type === 'aeroponic' ? '#3A6B7C' : 'var(--brand)'};"></div></div>
        </div>
      `;
    }).join('');

    // Toggle 3D / 2D view cleanly
    const wrap3d = document.getElementById('homeRack3dWrap');
    const tower2d = document.getElementById('homeRackTower');
    if (wrap3d && tower2d) {
      wrap3d.style.display = rackViewMode === '3d' ? 'block' : 'none';
      tower2d.style.display = rackViewMode === '2d' ? 'flex' : 'none';
    }
    document.querySelectorAll('[data-rack-view]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.rackView === rackViewMode);
    });
    renderRack3d(sortedTiers, today);

    // Today tasks
    const tasks = [];
    for (const b of state.batches) {
      const crop = getCropById(b.cropId);
      const dev = getDeviceById(b.deviceId);
      if (!crop || !dev) continue;
      const dNursery = b.seedlingStart && b.seedlingStart !== b.sowDate ? diffDays(today, b.seedlingStart) : null;
      const dTrans = diffDays(today, b.transplantDate);
      const dHarv = diffDays(today, b.harvestDate);

      if (dNursery !== null && dNursery >= -1 && dNursery <= 5) {
        tasks.push({
          priority: dNursery <= 0 ? 1 : 2,
          badge: dNursery <= 0 ? '育苗移植の時期' : `移植あと${dNursery}日`,
          badgeClass: 'badge-info',
          title: `【育苗移植】${crop.name}（${b.holes.length}株）を播種箱→育苗箱へ`,
          sub: `${b.grower} ・ 播種 ${formatJP(b.sowDate)} → 育苗移植 ${formatJP(b.seedlingStart)}（ウレタン底から主根・側根が出て本葉が覗いたら育苗箱へ）`,
          batchId: b.id
        });
      }
      if (dHarv <= 7) {
        tasks.push({
          priority: dHarv <= 0 ? 1 : 2,
          badge: dHarv <= 0 ? '収穫適期' : `あと${dHarv}日`,
          badgeClass: dHarv <= 0 ? 'badge-warn' : 'badge-ok',
          title: `${crop.name}（${b.holes.length}株）の収穫`,
          sub: `${b.grower} ・ ${dev.short_name} ・ 見込 約${(b.holes.length * avgWeightG(crop)).toLocaleString()}g`,
          batchId: b.id
        });
      }
      if (dTrans >= -2 && dTrans <= 7) {
        tasks.push({
          priority: dTrans <= 0 ? 1 : 2,
          badge: dTrans <= 0 ? '定植適期' : `定植あと${dTrans}日`,
          badgeClass: 'badge-info',
          title: `【定植】${crop.name}（${b.holes.length}株）を${dev.short_name}へ`,
          sub: `${b.grower} ・ 育苗箱→パネルへ定植 ${formatJP(b.transplantDate)}（目安：${crop.transplant_timing}）`,
          batchId: b.id
        });
      }
    }
    tasks.sort((a, b) => a.priority - b.priority);
    document.getElementById('todayTaskCount').textContent = `${tasks.length}件`;
    document.getElementById('todayTasksList').innerHTML = tasks.length
      ? tasks.map(t => `
          <div class="row-card clickable" data-open-batch="${t.batchId}">
            <div>
              <div style="font-weight:700; font-size:13.5px;">${t.title}</div>
              <div class="muted-text" style="font-size:12px;">${t.sub}</div>
            </div>
            <span class="badge ${t.badgeClass}">${t.badge}</span>
          </div>
        `).join('')
      : `<div class="empty-state">直近の急ぎタスクはありません。養液点検や次の作付け計画にご活用ください。</div>`;

    document.getElementById('homeGrowersList').innerHTML = state.batches.length
      ? state.batches.map(b => {
          const crop = getCropById(b.cropId);
          const dev = getDeviceById(b.deviceId);
          if (!crop || !dev) return '';
          const stage = getBatchStage(b);
          const totalSpan = Math.max(1, diffDays(b.sowDate, b.harvestDate));
          const elapsed = Math.max(0, Math.min(totalSpan, diffDays(b.sowDate, today)));
          const pct = Math.round((elapsed / totalSpan) * 100);
          return `
            <div class="row-card clickable" data-open-batch="${b.id}" style="display:block;">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
                <div>
                  <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                    <span class="legend-dot" style="background:${b.color};"></span>
                    <strong style="font-size:13.5px;">${b.grower}</strong>
                    <span class="muted-text">が</span>
                    <strong style="font-size:13.5px; color:var(--brand);">${crop.name}</strong>
                  </div>
                  <div class="muted-text" style="font-size:12px; margin-top:2px;">
                    ${dev.short_name}（${b.holes.length}株） ・ 播種 ${formatJP(b.sowDate)} → <strong style="color:${stage.key === 'sowing' ? '#2B6380' : 'inherit'};">育苗移植 ${formatJP(b.seedlingStart)}</strong> → <strong style="color:${stage.key === 'seedling' ? 'var(--brand)' : 'inherit'};">定植 ${formatJP(b.transplantDate)}</strong> → 収穫 ${formatJP(b.harvestDate)}（${stage.detail}）
                  </div>
                </div>
                <span class="badge ${stage.badgeClass}">${stage.label}</span>
              </div>
              <div class="progress-track"><div class="progress-fill" style="width:${pct}%; background:${b.color};"></div></div>
            </div>
          `;
        }).join('')
      : `<div class="empty-state">まだ登録された作物がありません。「最適配置」タブから配置してみましょう。</div>`;
  }

  // ---------- Render: 3D INTERACTIVE RACK ----------
  function applyRack3dTransform() {
    const scene = document.getElementById('rack3dScene');
    if (scene) {
      scene.style.transform = `rotateX(${rack3dRot.x}deg) rotateY(${rack3dRot.y}deg)`;
    }
  }

  function renderRack3d(sortedTiers, today) {
    const scene = document.getElementById('rack3dScene');
    const legendEl = document.getElementById('rack3dLegend');
    if (!scene) return;

    const postsHtml = `
      <div class="rack3d-post" style="left:0; transform:translateZ(64px);"></div>
      <div class="rack3d-post" style="right:0; transform:translateZ(64px);"></div>
      <div class="rack3d-post" style="left:0; transform:translateZ(-64px);"></div>
      <div class="rack3d-post" style="right:0; transform:translateZ(-64px);"></div>
    `;

    const tiersHtml = sortedTiers.slice(0, 4).map((d, idx) => {
      const topY = 12 + idx * 72;
      const occMap = getOccupiedHoleMap(d.id);
      const occCount = Object.keys(occMap).length;
      const trayClass = d.type === 'aeroponic' ? 'aero' : 'nft';
      let holesHtml = '';
      for (let r = 0; r < d.rows; r++) {
        for (let c = 0; c < d.cols; c++) {
          const occ = occMap[`${r}-${c}`];
          if (occ) {
            const crop = getCropById(occ.batch.cropId);
            const totalSpan = Math.max(1, diffDays(occ.batch.sowDate, occ.batch.harvestDate));
            const elapsed = Math.max(0, Math.min(totalSpan, diffDays(occ.batch.sowDate, today)));
            const prog = Math.max(0.25, elapsed / totalSpan);
            const estCm = crop ? Math.min(d.height_limit_cm, Math.round(crop.height_cm_max * prog)) : 12;
            const pxH = Math.max(9, Math.min(34, Math.round((estCm / Math.max(18, d.height_limit_cm)) * 34)));
            holesHtml += `<div class="rack3d-hole"><div class="rack3d-plant" style="height:${pxH}px; background:${occ.batch.color};"></div></div>`;
          } else {
            holesHtml += `<div class="rack3d-hole"></div>`;
          }
        }
      }
      return `
        <div class="rack3d-tier" data-jump-device="${d.id}" style="top:${topY}px;">
          <div class="rack3d-led" style="transform:translateY(-22px) translateZ(0px);"></div>
          <div class="rack3d-tray ${trayClass}" style="grid-template-columns:repeat(${d.cols}, 1fr); grid-template-rows:repeat(${d.rows}, 1fr);">${holesHtml}</div>
          <div class="rack3d-label">${d.short_name}<small>${occCount}/${d.total_holes}穴・LED高${d.height_limit_cm}cm</small></div>
        </div>
      `;
    }).join('');

    scene.innerHTML = postsHtml + tiersHtml;
    applyRack3dTransform();

    if (legendEl) {
      legendEl.innerHTML = sortedTiers.map(d => {
        const occ = Object.keys(getOccupiedHoleMap(d.id)).length;
        return `<button type="button" class="quick-hit-btn" data-jump-device="${d.id}">${d.short_name}（${occ}/${d.total_holes}穴・高${d.height_limit_cm}cm）</button>`;
      }).join('');
    }
  }

  // ---------- Render: LAYOUT SIMULATOR ----------
  function renderDeviceSwitcher() {
    const devices = getDevices();
    if (!devices.some(d => d.id === state.activeDeviceId)) state.activeDeviceId = devices[0].id;
    const sw = document.getElementById('deviceSwitcher');
    sw.style.gridTemplateColumns = `repeat(${Math.min(3, devices.length)}, 1fr)`;
    sw.innerHTML = devices.map(d => {
      const occ = Object.keys(getOccupiedHoleMap(d.id)).length;
      return `
        <button class="segment-btn ${state.activeDeviceId === d.id ? 'active' : ''}" data-select-device="${d.id}">
          <span class="segment-title">${d.short_name}</span>
          <span class="segment-spec">${d.total_holes}穴・高${d.height_limit_cm}cm・空${d.total_holes - occ}</span>
        </button>
      `;
    }).join('');
  }

  function renderPanelMap() {
    const dev = getDeviceById(state.activeDeviceId);
    const occMap = getOccupiedHoleMap(dev.id);
    const occCount = Object.keys(occMap).length;
    const proposedSet = new Set(
      (currentProposal && currentProposal.deviceId === dev.id)
        ? currentProposal.placement.holes.map(h => `${h.row}-${h.col}`)
        : []
    );

    document.getElementById('activeDeviceTitle').textContent = dev.name;
    document.getElementById('activeDeviceSpecs').innerHTML = `
      <span class="spec-chip">系統 <strong>${dev.tank_name}</strong></span>
      <span class="spec-chip">寸法 <strong>${dev.width_cm} × ${dev.depth_cm}cm</strong></span>
      <span class="spec-chip">穴数 <strong>縦${dev.rows} × 横${dev.cols}（${dev.total_holes}穴）</strong></span>
      <span class="spec-chip">ピッチ <strong>約${dev.pitch_x_cm} × ${dev.pitch_y_cm}cm</strong></span>
      <span class="spec-chip">ライト高 <strong>${dev.height_limit_cm}cm</strong></span>
      <span class="spec-chip">空き <strong>${dev.total_holes - occCount} / ${dev.total_holes}</strong></span>
    `;

    const devBatches = state.batches.filter(b => b.deviceId === dev.id);
    if (highlightedBatchId && !devBatches.some(b => b.id === highlightedBatchId)) {
      highlightedBatchId = null;
    }

    function renderHoleRows(rStart, rEnd) {
      let out = '';
      const isNft = dev.type === 'nft';
      const cupClass = isNft ? ' nft-cup' : '';
      for (let r = rStart; r < rEnd; r++) {
        for (let c = 0; c < dev.cols; c++) {
          const key = `${r}-${c}`;
          const occ = occMap[key];
          const isProp = proposedSet.has(key);
          const label = holeCoordLabel(r, c);
          if (occ) {
            const crop = getCropById(occ.batch.cropId);
            const hlClass = highlightedBatchId
              ? (occ.batch.id === highlightedBatchId ? ' highlighted' : ' dimmed')
              : '';
            out += `<button class="hole-cell${cupClass} occupied${hlClass}" data-hole-r="${r}" data-hole-c="${c}" style="background:${occ.batch.color};" title="${label}: ${crop ? crop.name : ''}（${occ.batch.grower}）">${crop ? crop.name.slice(0, 1) : '●'}</button>`;
          } else if (isProp) {
            out += `<button class="hole-cell${cupClass} proposed" data-hole-r="${r}" data-hole-c="${c}" title="${label}: 最適配置の提案位置"></button>`;
          } else {
            out += `<button class="hole-cell${cupClass}" data-hole-r="${r}" data-hole-c="${c}" title="${label}: 空き穴（タップで1穴登録）">${dev.rows <= 4 ? label : ''}</button>`;
          }
        }
      }
      return out;
    }

    let boardInner = '';
    if (dev.type === 'nft' && dev.rows === 4) {
      boardInner = `
        <div style="display:flex; flex-direction:column; gap:8px;">
          <div class="nft-channel-box">
            <div class="nft-channel-label"><span>奥パネル（A〜B行・22穴）</span><span>87 × 29.8cm</span></div>
            <div class="hole-grid nft-grid" style="grid-template-columns: repeat(${dev.cols}, minmax(0, 1fr));">${renderHoleRows(0, 2)}</div>
          </div>
          <div class="nft-channel-box">
            <div class="nft-channel-label"><span>手前パネル（C〜D行・22穴）</span><span>87 × 29.8cm</span></div>
            <div class="hole-grid nft-grid" style="grid-template-columns: repeat(${dev.cols}, minmax(0, 1fr));">${renderHoleRows(2, 4)}</div>
          </div>
        </div>
      `;
    } else {
      const gridClass = dev.type === 'nft' ? 'hole-grid nft-grid' : 'hole-grid';
      boardInner = `<div class="${gridClass}" style="grid-template-columns: repeat(${dev.cols}, minmax(0, 1fr));">${renderHoleRows(0, dev.rows)}</div>`;
    }

    document.getElementById('panelBoard').innerHTML = `
      <div class="panel-board-header">
        <span>← 横幅 ${dev.width_cm}cm（1〜${dev.cols}列） →</span>
        <span>LED高 ${dev.height_limit_cm}cm</span>
      </div>
      ${boardInner}
      <div class="panel-board-header" style="margin-top:8px; margin-bottom:0;">
        <span>奥行き ${dev.depth_cm}cm（A〜${String.fromCharCode(64 + dev.rows)}行）</span>
        <span>空き穴タップで1穴登録／栽培中タップで詳細</span>
      </div>
    `;

    let legendHtml = `<span class="legend-item"><span class="legend-dot" style="background:#fff;"></span>空き穴</span>`;
    if (proposedSet.size > 0) {
      legendHtml += `<span class="legend-item"><span class="legend-dot" style="background:#EAF4ED; border:2px dashed var(--brand);"></span>最適配置プレビュー（${proposedSet.size}株）</span>`;
    }
    if (devBatches.length > 0) {
      legendHtml += `<span class="muted-text" style="font-size:11px; align-self:center;">タップで位置を強調：</span>`;
      for (const b of devBatches) {
        const crop = getCropById(b.cropId);
        if (!crop) continue;
        const isActive = highlightedBatchId === b.id;
        legendHtml += `<button type="button" class="legend-pill ${isActive ? 'active' : ''}" data-highlight-batch="${b.id}"><span class="legend-dot" style="background:${b.color}; border-color:${isActive ? '#fff' : 'rgba(0,0,0,0.15)'};"></span>${b.grower}・${crop.name}（${b.holes.length}株）</button>`;
      }
    }
    document.getElementById('mapLegend').innerHTML = legendHtml;
  }

  function syncLayoutSpacingHints() {
    const crop = getCropById(document.getElementById('layoutCropSelect').value);
    const mode = document.getElementById('layoutModeSelect').value;
    const pIn = document.getElementById('layoutPlantSpacingInput');
    const rIn = document.getElementById('layoutRowSpacingInput');
    if (!crop || !pIn || !rIn) return;

    const rec = getRecommendedSpacing(crop, mode === 'dense' ? 'dense' : 'standard');
    document.getElementById('layoutPlantSpacingHint').textContent = `目安 ${rec.plantSpacingCm}cm`;
    document.getElementById('layoutRowSpacingHint').textContent = `目安 ${rec.rowSpacingCm}cm`;
    if (mode !== 'custom') {
      pIn.value = '';
      rIn.value = '';
      pIn.placeholder = `自動 (${rec.plantSpacingCm}cm)`;
      rIn.placeholder = `自動 (${rec.rowSpacingCm}cm)`;
    } else {
      if (!pIn.value) pIn.value = rec.plantSpacingCm;
      if (!rIn.value) rIn.value = rec.rowSpacingCm;
    }
  }

  function populateLayoutCropSelect(searchText = '', preserveCropId = null) {
    const dev = getDeviceById(state.activeDeviceId);
    const sel = document.getElementById('layoutCropSelect');
    const prev = preserveCropId || sel.value || 'lettuce_frill_ice';
    const q = searchText.trim();

    document.getElementById('layoutSearchClearBtn')?.classList.toggle('visible', q.length > 0);

    const scored = getAllCrops()
      .map(c => ({ crop: c, evalRes: evaluateDeviceCompatibility(dev, c) }))
      .filter(({ crop, evalRes }) => {
        if (evalRes.suitStatus !== 'ok') return false;
        return matchesCropSearch(crop, q);
      })
      .sort((a, b) => b.evalRes.score - a.evalRes.score || (a.crop.kana || a.crop.name).localeCompare(b.crop.kana || b.crop.name, 'ja'));

    document.getElementById('compatibleCountBadge').textContent = q
      ? `検索ヒット ${scored.length}品目`
      : `この段で栽培可 ${scored.length}品目`;

    sel.innerHTML = scored.length
      ? scored.map(({ crop, evalRes }) => {
          const hMark = evalRes.heightStatus === 'ok' ? '高さOK' : (isPinchableHerb(crop) ? '早採り/摘芯' : '早採り推奨');
          const rec = getRecommendedSpacing(crop, 'standard');
          return `<option value="${crop.id}">[${evalRes.suit}・${hMark}] ${crop.name}（株間${rec.plantSpacingCm}×条間${rec.rowSpacingCm}cm / 丈${crop.height_cm_min}-${crop.height_cm_max}cm）</option>`;
        }).join('')
      : `<option value="">一致する作物が見つかりませんでした</option>`;

    if (scored.some(x => x.crop.id === prev)) sel.value = prev;

    // Show clickable quick hits when searching
    const hitsEl = document.getElementById('layoutQuickHits');
    if (hitsEl) {
      if (q && scored.length > 0) {
        hitsEl.innerHTML = scored.slice(0, 6).map(({ crop }) => `
          <button type="button" class="quick-hit-btn ${sel.value === crop.id ? 'active' : ''}" data-pick-layout-crop="${crop.id}">${crop.name}</button>
        `).join('');
      } else {
        hitsEl.innerHTML = '';
      }
    }
    syncLayoutSpacingHints();
  }

  function runOptimalProposal() {
    const dev = getDeviceById(state.activeDeviceId);
    const cropId = document.getElementById('layoutCropSelect').value;
    const crop = getCropById(cropId);
    if (!crop) return;

    const mode = document.getElementById('layoutModeSelect').value;
    const qtyRaw = parseInt(document.getElementById('layoutQtyInput').value, 10);
    const desiredQty = isNaN(qtyRaw) ? null : qtyRaw;
    const customPlant = parseFloat(document.getElementById('layoutPlantSpacingInput').value);
    const customRow = parseFloat(document.getElementById('layoutRowSpacingInput').value);
    const grower = (document.getElementById('layoutGrowerInput').value || profile.name || '担当者未設定').trim();
    const dateType = document.getElementById('layoutDateType').value;
    const baseDate = document.getElementById('layoutBaseDate').value || todayISO();

    const placement = computeOptimalPlacement(
      dev, crop, mode, desiredQty,
      isNaN(customPlant) ? null : customPlant,
      isNaN(customRow) ? null : customRow
    );

    // Shortage Smart Solver（「20株植えたいのに18株しか入らない」解決プラン）
    let shortagePlans = null;
    if (desiredQty && desiredQty > placement.holes.length) {
      const shortage = desiredQty - placement.holes.length;
      // Plan A: Distribute remaining plants to other compatible tiers
      const otherDevs = getDevices()
        .filter(d => d.id !== dev.id)
        .map(d => ({ dev: d, ev: evaluateDeviceCompatibility(d, crop) }))
        .filter(x => x.ev.suitStatus === 'ok')
        .sort((a, b) => b.ev.score - a.ev.score);
      let rem = shortage;
      const splitAlloc = [];
      for (const item of otherDevs) {
        if (rem <= 0) break;
        const pOther = computeOptimalPlacement(
          item.dev, crop, mode, rem,
          isNaN(customPlant) ? null : customPlant,
          isNaN(customRow) ? null : customRow
        );
        if (pOther.holes.length > 0) {
          splitAlloc.push({ deviceId: item.dev.id, deviceShort: item.dev.short_name, holes: pOther.holes });
          rem -= pOther.holes.length;
        }
      }
      const splitTotal = placement.holes.length + splitAlloc.reduce((s, x) => s + x.holes.length, 0);

      // Plan B: Slightly tighten spacing on current tier so desiredQty fits on ONE tier
      let tightPlan = null;
      const minAllowPlant = Math.max(4, Math.round((crop.spacing_cm_min || 10) * 0.72));
      const minAllowRow = Math.max(4, Math.round((crop.spacing_cm_min || 10) * 0.72));
      for (let scale = 0.94; scale >= 0.65; scale -= 0.04) {
        const tryP = Math.max(minAllowPlant, Math.round(placement.targetPlantSpacingCm * scale));
        const tryR = Math.max(minAllowRow, Math.round(placement.targetRowSpacingCm * scale));
        if (tryP === placement.targetPlantSpacingCm && tryR === placement.targetRowSpacingCm) continue;
        const test = computeOptimalPlacement(dev, crop, 'custom', desiredQty, tryP, tryR);
        if (test.holes.length >= desiredQty) {
          tightPlan = { plantCm: tryP, rowCm: tryR, count: test.holes.length };
          break;
        }
      }

      shortagePlans = { desiredQty, shortage, splitAlloc, splitTotal, tightPlan };
    }

    currentProposal = {
      deviceId: dev.id,
      cropId: crop.id,
      grower,
      desiredQty,
      compat: evaluateDeviceCompatibility(dev, crop),
      tankCompat: evaluateTankCompatibility(dev.id, crop),
      placement,
      shortagePlans,
      sched: calculateSchedule(crop, baseDate, dateType)
    };
    renderPanelMap();
    renderProposalResult();
  }

  function renderProposalResult() {
    const area = document.getElementById('proposalResultArea');
    if (!currentProposal || currentProposal.deviceId !== state.activeDeviceId) {
      area.innerHTML = '';
      return;
    }
    const { cropId, compat, tankCompat, placement, sched, shortagePlans } = currentProposal;
    const crop = getCropById(cropId);
    const dev = getDeviceById(state.activeDeviceId);

    let boxClass = 'proposal-box';
    if (compat.heightStatus === 'danger' || tankCompat.status === 'danger') boxClass += ' danger';
    else if (compat.heightStatus === 'warn' || tankCompat.status === 'warn' || shortagePlans) boxClass += ' warn';

    const estWeightTotal = placement.holes.length * avgWeightG(crop);
    const holeLabelsPreview = placement.holes.slice(0, 14).map(h => holeCoordLabel(h.row, h.col)).join(', ') +
      (placement.holes.length > 14 ? ` …他${placement.holes.length - 14}穴` : '');
    const avgGrow = Math.round((crop.days_transplant_to_harvest_min + crop.days_transplant_to_harvest_max) / 2);

    let shortageHtml = '';
    if (shortagePlans) {
      const { desiredQty, shortage, splitAlloc, splitTotal, tightPlan } = shortagePlans;
      shortageHtml = `
        <div class="shortage-box">
          <div style="font-weight:700; color:#8F4A14;">
            希望 ${desiredQty}株 に対して、この段では <strong>あと ${shortage}株 入りません</strong>（現在の空き配置上限：${placement.holes.length}株）
          </div>
          ${splitAlloc.length > 0 ? `
            <div class="shortage-plan">
              <div style="font-weight:700; font-size:12px; color:var(--brand);">解決案A：他の段の空き穴に残り${splitTotal - placement.holes.length}株を分散配置（合計 ${splitTotal}株${splitTotal >= desiredQty ? 'で目標達成！' : ''}）</div>
              <div class="muted-text" style="font-size:11.5px; margin:3px 0 6px;">
                ${dev.short_name}（${placement.holes.length}株） ＋ ${splitAlloc.map(s => `${s.deviceShort}（${s.holes.length}株）`).join(' ＋ ')}
              </div>
              <button type="button" class="btn btn-primary btn-sm" id="applySplitProposalBtn">この複数段配置（計${splitTotal}株）をまとめて登録</button>
            </div>
          ` : ''}
          ${tightPlan ? `
            <div class="shortage-plan">
              <div style="font-weight:700; font-size:12px; color:var(--brand);">解決案B：株間を少し詰めて「${dev.short_name}だけ」で ${tightPlan.count}株 収める</div>
              <div class="muted-text" style="font-size:11.5px; margin:3px 0 6px;">
                株間 ${tightPlan.plantCm}cm × 条間 ${tightPlan.rowCm}cm に微調整すれば1段に収まります（※やや密植のため早採り意識）。
              </div>
              <button type="button" class="btn btn-soft btn-sm" id="applyTighterSpacingBtn" data-tight-p="${tightPlan.plantCm}" data-tight-r="${tightPlan.rowCm}">株間${tightPlan.plantCm}×条間${tightPlan.rowCm}cm で${tightPlan.count}株プレビュー</button>
            </div>
          ` : `
            <div class="muted-text" style="font-size:11.5px; margin-top:6px;">※この段の物理的な空き穴だけでは希望${desiredQty}株に届かないため、他段への分散または既存株の収穫後に配置してください。</div>
          `}
        </div>
      `;
    }

    area.innerHTML = `
      <div class="${boxClass}">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <div>
            <div style="font-size:12px; font-weight:600; color:var(--brand);">提案結果：${placement.strategyName}</div>
            <div style="font-size:17px; font-weight:700; margin-top:2px;">
              ${crop.name} — <strong>${placement.holes.length}株</strong> 配置可能
              <span style="font-size:12px; font-weight:500; color:var(--ink-muted);">（空き領域最大 ${placement.maxPossible}株）</span>
            </div>
          </div>
          <span class="badge ${compat.heightStatus === 'ok' ? 'badge-ok' : 'badge-warn'}">${dev.short_name} 適性 ${compat.suit}</span>
        </div>

        ${shortageHtml}

        <div class="check-list">
          <div class="check-row"><span class="badge ${compat.heightStatus === 'ok' ? 'badge-ok' : 'badge-warn'}">高さ</span><span>${compat.heightText}</span></div>
          <div class="check-row"><span class="badge badge-ok">株間×条間</span><span>
            設定：<strong>株間(横) ${placement.targetPlantSpacingCm}cm × 条間(縦) ${placement.targetRowSpacingCm}cm</strong>
            （横${Math.max(0, placement.colSkip - 1)}穴飛ばし・縦${Math.max(0, placement.rowSkip - 1)}行飛ばし目安）<br>
            実配置：同列株間 <strong>${placement.actualPlantSpacingCm ?? '-'}cm</strong> ／ 列間条間 <strong>${placement.actualRowSpacingCm ?? '-'}cm</strong> ／ 最短斜め <strong>${placement.actualMinDistCm ?? '-'}cm</strong><br>
            対象穴：${holeLabelsPreview || '空きなし'}
          </span></div>
          <div class="check-row"><span class="badge ${tankCompat.status === 'ok' ? 'badge-ok' : tankCompat.status === 'warn' ? 'badge-warn' : 'badge-danger'}">タンク</span><span>${tankCompat.text}</span></div>
          <div class="check-row"><span class="badge badge-info">4工程スケジュール</span><span>
            ①播種 <strong>${formatJP(sched.sowDate)}</strong> → ②<strong style="color:#2B6380;">育苗移植 ${formatJP(sched.seedlingStart)}</strong>（播種から約${getNurseryTransplantDays(crop)}日・ウレタンから主根/側根が出て本葉が覗き始めたら育苗箱へ）<br>
            → ③<strong style="color:var(--brand);">定植 ${formatJP(sched.transplantDate)}</strong>（播種から${crop.days_seedling}日・${crop.transplant_timing}） → ④収穫予定 <strong>${formatJP(sched.harvestDate)}</strong>（幅：${formatJP(sched.harvestDateMin)}〜${formatJP(sched.harvestDateMax)}／見込約${estWeightTotal.toLocaleString()}g）
          </span></div>
        </div>

        <div class="muted-text" style="font-size:12px; margin-bottom:10px;">
          💡 ${crop.seeds_per_hole} ／ 適正EC ${crop.ec_growth_ms} ／ pH ${crop.ph_range} ／ 適温 ${crop.temp_growth_c}℃
        </div>

        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-primary" id="applyProposalBtn" ${placement.holes.length === 0 ? 'disabled' : ''}>この配置（${placement.holes.length}株）を装置に登録</button>
          <button class="btn btn-secondary" id="cancelProposalBtn">プレビュー解除</button>
        </div>
      </div>
    `;
  }

  function applySplitProposal() {
    if (!currentProposal || !currentProposal.shortagePlans) return;
    const { deviceId, cropId, grower, sched, placement, shortagePlans } = currentProposal;
    const baseColor = BATCH_COLORS[state.batches.length % BATCH_COLORS.length];
    const ts = Date.now();
    let totalAdded = 0;
    if (placement.holes.length > 0) {
      state.batches.push({
        id: 'batch_' + ts + '_0', deviceId, cropId, grower, color: baseColor, ...sched, holes: placement.holes
      });
      totalAdded += placement.holes.length;
    }
    shortagePlans.splitAlloc.forEach((al, idx) => {
      state.batches.push({
        id: 'batch_' + ts + '_' + (idx + 1), deviceId: al.deviceId, cropId, grower, color: baseColor, ...sched, holes: al.holes
      });
      totalAdded += al.holes.length;
    });
    saveState();
    const cropName = getCropById(cropId)?.name || '作物';
    currentProposal = null;
    renderAll();
    showToast(`${cropName}（複数段合計 ${totalAdded}株）をまとめて登録しました！`);
  }

  function applyCurrentProposal() {
    if (!currentProposal || currentProposal.placement.holes.length === 0) return;
    const newBatch = {
      id: 'batch_' + Date.now(),
      deviceId: currentProposal.deviceId,
      cropId: currentProposal.cropId,
      grower: currentProposal.grower,
      color: BATCH_COLORS[state.batches.length % BATCH_COLORS.length],
      ...currentProposal.sched,
      holes: currentProposal.placement.holes
    };
    state.batches.push(newBatch);
    saveState();
    const cropName = getCropById(newBatch.cropId)?.name || '作物';
    currentProposal = null;
    renderAll();
    showToast(`${cropName}（${newBatch.holes.length}株）を登録しました`);
  }

  // ---------- Render: SCHEDULE & FORECAST ----------
  function buildGoogleCalendarUrl(title, dateIso, details) {
    const compact = dateIso.replace(/-/g, '');
    const nextCompact = addDays(dateIso, 1).replace(/-/g, '');
    return `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: 'TEMPLATE', text: title, dates: `${compact}/${nextCompact}`, details }).toString()}`;
  }

  function renderSchedule() {
    const today = todayISO();
    const ac = getActiveConfig();
    const sorted = [...state.batches].sort((a, b) => a.harvestDate.localeCompare(b.harvestDate));
    const totalPlants = sorted.reduce((s, b) => s + b.holes.length, 0);
    const totalG = sorted.reduce((s, b) => s + b.holes.length * avgWeightG(getCropById(b.cropId)), 0);
    document.getElementById('forecastTotalBadge').textContent = `計 ${totalPlants}株 / 約${(totalG / 1000).toFixed(1)}kg`;

    const hasGas = !!(ac.gasUrl && ac.gasUrl.startsWith('http'));
    document.getElementById('syncGasNowBtn').style.display = hasGas ? 'inline-flex' : 'none';
    document.getElementById('gasStatusBadge').textContent = hasGas ? 'GAS自動同期ON' : 'CSV・手動連携';
    document.getElementById('gasStatusBadge').className = hasGas ? 'badge badge-ok' : 'badge badge-info';

    document.getElementById('harvestForecastList').innerHTML = sorted.length
      ? sorted.map(b => {
          const crop = getCropById(b.cropId);
          const dev = getDeviceById(b.deviceId);
          if (!crop || !dev) return '';
          const estG = b.holes.length * avgWeightG(crop);
          const daysLeft = diffDays(today, b.harvestDate);
          return `
            <div class="row-card" style="flex-wrap:wrap;">
              <div style="flex:1; min-width:200px;">
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                  <span class="badge ${daysLeft <= 3 ? 'badge-warn' : 'badge-ok'}">${formatJP(b.harvestDate)}頃（${daysLeft <= 0 ? '収穫適期！' : `あと${daysLeft}日`}）</span>
                  <strong>${crop.name}</strong>
                </div>
                <div class="muted-text" style="font-size:12px; margin-top:4px;">
                  収穫見込：<strong>${b.holes.length}株（約${estG.toLocaleString()}g）</strong> ・ 担当：${b.grower} ・ ${dev.short_name}
                </div>
              </div>
              <button class="btn btn-soft btn-sm" data-harvest-batch="${b.id}">収穫完了・次サイクルへ</button>
            </div>
          `;
        }).join('')
      : `<div class="empty-state">収穫予定の作物はまだありません。</div>`;

    const devices = getDevices();
    let totalNowEmpty = 0;
    document.getElementById('emptyHolesList').innerHTML = devices.map(d => {
      const occ = Object.keys(getOccupiedHoleMap(d.id)).length;
      const freeNow = Math.max(0, d.total_holes - occ);
      totalNowEmpty += freeNow;
      const nextOpen = sorted.find(b => b.deviceId === d.id);
      const nextCrop = nextOpen ? getCropById(nextOpen.cropId) : null;
      return `
        <div class="row-card">
          <div>
            <div style="font-weight:700; font-size:13.5px;">${d.name}</div>
            <div class="muted-text" style="font-size:12px;">
              今すぐ空き：<strong>${freeNow}穴</strong> / ${d.total_holes}穴
              ${nextOpen && nextCrop ? ` ・ 次回空き予定：<strong>${formatJP(nextOpen.harvestDate)}</strong> に +${nextOpen.holes.length}穴` : ' ・ 全穴空き'}
            </div>
          </div>
          <button class="btn btn-secondary btn-sm" data-jump-device="${d.id}">配置へ</button>
        </div>
      `;
    }).join('');
    document.getElementById('emptyHolesSummaryBadge').textContent = `現在空き ${totalNowEmpty}穴`;

    const growers = ['all', ...new Set(state.batches.map(b => b.grower))];
    document.getElementById('growerFilterChips').innerHTML = growers.map(g => `
      <button class="filter-chip ${scheduleGrowerFilter === g ? 'active' : ''}" data-schedule-grower="${g}">${g === 'all' ? '全員' : g}</button>
    `).join('');

    const filtered = scheduleGrowerFilter === 'all' ? sorted : sorted.filter(b => b.grower === scheduleGrowerFilter);
    document.getElementById('batchScheduleList').innerHTML = filtered.length
      ? filtered.map(b => {
          const crop = getCropById(b.cropId);
          const dev = getDeviceById(b.deviceId);
          if (!crop || !dev) return '';
          const stage = getBatchStage(b);
          const calNurseryUrl = buildGoogleCalendarUrl(`【育苗移植】${crop.name}（${b.holes.length}株・${b.grower}）`, b.seedlingStart, `播種箱→深さのある育苗箱へ移し替え\n担当：${b.grower}\n播種日：${b.sowDate}`);
          const calHarvUrl = buildGoogleCalendarUrl(`【収穫】${crop.name}（${b.holes.length}株・${b.grower}）`, b.harvestDate, `装置：${dev.name}\n担当：${b.grower}`);
          const calTransUrl = buildGoogleCalendarUrl(`【定植】${crop.name}（${b.holes.length}株・${b.grower}）`, b.transplantDate, `育苗箱→${dev.name}へ定植\n担当：${b.grower}\n目安：${crop.transplant_timing}`);
          const nurseryDays = getNurseryTransplantDays(crop);
          return `
            <div class="row-card" style="display:block;">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                <div style="display:flex; align-items:center; gap:6px;">
                  <span class="legend-dot" style="background:${b.color};"></span>
                  <strong>${crop.name}</strong>
                  <span class="muted-text">(${b.grower}・${dev.short_name}・${b.holes.length}株)</span>
                </div>
                <span class="badge ${stage.badgeClass}">${stage.label}</span>
              </div>
              <div class="detail-grid" style="grid-template-columns:repeat(4,1fr); margin:10px 0 8px;">
                <div class="detail-cell"><span>①播種日</span><strong>${formatJP(b.sowDate)}</strong></div>
                <div class="detail-cell"><span>②育苗移植</span><strong style="color:#2B6380;">${nurseryDays > 0 ? formatJP(b.seedlingStart) : '直まき'}</strong></div>
                <div class="detail-cell"><span>③定植日</span><strong>${formatJP(b.transplantDate)}</strong></div>
                <div class="detail-cell"><span>④収穫予定</span><strong style="color:var(--brand);">${formatJP(b.harvestDate)}</strong></div>
              </div>
              <div class="muted-text" style="font-size:11px; margin-bottom:8px;">
                ${nurseryDays > 0 ? `育苗移植の目安：播種から約${nurseryDays}日後（ウレタン底から主根・側根が出て、子葉の間から本葉が覗き始めた頃） ／ ` : ''}定植の目安：${crop.transplant_timing}
              </div>
              <div style="display:flex; flex-wrap:wrap; gap:6px;">
                ${nurseryDays > 0 ? `<a class="btn btn-secondary btn-sm" href="${calNurseryUrl}" target="_blank" rel="noopener">育苗移植をカレンダー登録</a>` : ''}
                <a class="btn btn-secondary btn-sm" href="${calTransUrl}" target="_blank" rel="noopener">定植をカレンダー登録</a>
                <a class="btn btn-soft btn-sm" href="${calHarvUrl}" target="_blank" rel="noopener">収穫をカレンダー登録</a>
                <button class="btn btn-secondary btn-sm" data-open-batch="${b.id}">詳細</button>
              </div>
            </div>
          `;
        }).join('')
      : `<div class="empty-state">該当する栽培データがありません。</div>`;

    // Harvest history
    const hist = state.harvestHistory || [];
    document.getElementById('harvestHistoryCount').textContent = `${hist.length}件`;
    document.getElementById('harvestHistoryList').innerHTML = hist.length
      ? hist.slice(0, 10).map(h => `
          <div class="row-card">
            <div>
              <div style="font-weight:700; font-size:13px;">${h.cropName}（${h.count}株・約${(h.estWeightG || 0).toLocaleString()}g）</div>
              <div class="muted-text" style="font-size:11.5px;">${formatFullJP(h.date)} ・ ${h.grower} ・ ${h.deviceName}</div>
            </div>
            <span class="badge badge-ok">収穫済</span>
          </div>
        `).join('')
      : `<div class="empty-state">収穫完了を押すと、ここに販売・収量実績が自動記録されます。</div>`;
  }

  // ---------- Render: CROP CATALOG ----------
  function renderDbFilters() {
    const all = getAllCrops();
    const filters = [
      { id: 'all', label: `すべて (${all.length})` },
      { id: 'aero_fit', label: '1段目噴霧22cm◎' },
      { id: 'nft_fit', label: '2-3段目NFT25cm◎' },
      { id: 'lettuce', label: 'レタス品種' },
      { id: 'leaf', label: '定番・西洋・伝統葉菜' },
      { id: 'herb', label: 'ハーブ・食用花' },
      { id: 'mini_fruit_root', label: 'いちご・ミニトマト・ラディッシュ' },
      { id: 'micro', label: 'マイクログリーン' }
    ];
    document.getElementById('dbTitleHeading').textContent = `栽培できる野菜図鑑（${all.length}品目）`;
    document.getElementById('dbFilterChips').innerHTML = filters.map(f => `
      <button class="filter-chip ${dbFilter === f.id ? 'active' : ''}" data-db-filter="${f.id}">${f.label}</button>
    `).join('');
  }

  function renderCropGrid() {
    const all = getAllCrops();
    const rawQ = (document.getElementById('dbSearchInput').value || '').trim();
    const sortBy = document.getElementById('dbSortSelect')?.value || 'recommended';
    document.getElementById('dbSearchClearBtn')?.classList.toggle('visible', rawQ.length > 0);

    const aeroDev = getDevices().find(d => d.type === 'aeroponic') || DEFAULT_DEVICES[0];
    const nftDev = getDevices().find(d => d.type === 'nft') || DEFAULT_DEVICES[1];

    const list = all.filter(c => {
      if (dbFilter === 'aero_fit') {
        const ev = evaluateDeviceCompatibility(aeroDev, c);
        if (ev.suit !== '◎' || ev.heightStatus !== 'ok') return false;
      } else if (dbFilter === 'nft_fit') {
        const ev = evaluateDeviceCompatibility(nftDev, c);
        if (ev.suit !== '◎' || ev.heightStatus !== 'ok') return false;
      } else if (dbFilter === 'lettuce') {
        if (c.category !== 'レタス類（系統・主要品種）') return false;
      } else if (dbFilter === 'leaf') {
        if (!['指定野菜（15品目）', '特定野菜（34品目）', '指定・特定野菜の主要亜種', '伝統野菜・季節葉菜', '葉菜類（西洋・中国・その他）'].includes(c.category) || c.id === 'tokutei_strawberry') return false;
      } else if (dbFilter === 'herb') {
        if (c.category !== 'ハーブ類') return false;
      } else if (dbFilter === 'mini_fruit_root') {
        if (!['tokutei_strawberry', 'fruit_micro_tomato', 'root_radish'].includes(c.id)) return false;
      } else if (dbFilter === 'micro') {
        if (c.category !== 'マイクログリーン・スプラウト') return false;
      }
      return matchesCropSearch(c, rawQ);
    });

    if (sortBy === 'fast') {
      list.sort((a, b) => (a.days_total_min || 999) - (b.days_total_min || 999));
    } else if (sortBy === 'short') {
      list.sort((a, b) => (a.height_cm_max || 999) - (b.height_cm_max || 999));
    } else if (sortBy === 'kana') {
      list.sort((a, b) => (a.kana || a.name).localeCompare(b.kana || b.name, 'ja'));
    }

    document.getElementById('dbResultCount').textContent = `${list.length}件表示 / 全${all.length}品目`;
    if (list.length === 0) {
      document.getElementById('cropCardGrid').innerHTML = `<div class="empty-state" style="grid-column:1/-1;">「${rawQ}」に一致する野菜が見つかりませんでした。別の表記（例：レタス、小松菜、バジル等）を試してみてください。</div>`;
      return;
    }

    document.getElementById('cropCardGrid').innerHTML = list.map(c => {
      const evAero = evaluateDeviceCompatibility(aeroDev, c);
      const evNft = evaluateDeviceCompatibility(nftDev, c);
      const rec = getRecommendedSpacing(c, 'standard');
      const totalAvg = Math.round(((c.days_total_min || 35) + (c.days_total_max || 45)) / 2);
      return `
        <article class="crop-card" data-open-crop="${c.id}">
          <div class="crop-card-header">
            <div>
              <div class="crop-card-cat">${c.category}${c.isCustom ? '（追加品種）' : ''}</div>
              <div class="crop-card-name">${c.name}</div>
              ${c.seed_maker_examples ? `<div class="crop-card-maker">${c.seed_maker_examples}</div>` : ''}
            </div>
          </div>
          <div class="crop-meta-4">
            <div><span>草丈</span><strong>${c.height_cm_min}〜${c.height_cm_max}cm</strong></div>
            <div><span>播種→移植</span><strong>${getNurseryTransplantDays(c) ? `約${getNurseryTransplantDays(c)}日` : '直まき'}</strong></div>
            <div><span>播種→定植</span><strong>${c.days_seedling ? `約${c.days_seedling}日` : '直まき'}</strong></div>
            <div><span>播種→収穫</span><strong>約${totalAvg}日</strong></div>
          </div>
          <div class="crop-card-foot">
            <div class="fit-pills">
              <span class="fit-pill ${evAero.heightStatus === 'ok' ? '' : 'warn'}">噴霧 ${c.aeroponic_suitability}${evAero.heightStatus === 'ok' ? '' : ' 早採'}</span>
              <span class="fit-pill ${evNft.heightStatus === 'ok' ? '' : 'warn'}">NFT ${c.nft_suitability}${evNft.heightStatus === 'ok' ? '' : ' 早採'}</span>
            </div>
            <span>${c.tank_group.split('_')[0]}</span>
          </div>
        </article>
      `;
    }).join('');
  }

  function openCropDetailModal(cropId) {
    const c = getCropById(cropId);
    if (!c) return;
    const fitRows = getDevices().map(d => {
      const ev = evaluateDeviceCompatibility(d, c);
      const maxCnt = computeEmptyMaxCount(d, c);
      return `
        <div style="font-size:12.5px; margin-bottom:4px;">
          <strong>${d.short_name}（高${d.height_limit_cm}cm）：</strong> 適性 <strong>${ev.suit}</strong> ／ 最大約 <strong>${maxCnt}株</strong> ／
          <span style="color:${ev.heightStatus === 'ok' ? 'var(--brand)' : 'var(--accent-warn)'};">
            ${ev.heightStatus === 'ok' ? '高さOK' : (isPinchableHerb(c) ? '早採り・摘芯で管理' : '早採り・若採り推奨')}
          </span>
        </div>
      `;
    }).join('');

    openModal(c.category, c.name, `
      <div style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:10px;">
        <span class="badge badge-neutral">${c.official_class}</span>
        <span class="badge badge-neutral">${c.family}</span>
        <span class="badge badge-info">${c.tank_group}</span>
      </div>
      <div class="card card-muted" style="padding:11px 12px; margin-bottom:12px;">
        <div style="font-size:12px; font-weight:700; margin-bottom:6px;">3段ラックでの適合チェック（標準株間）</div>
        ${fitRows}
      </div>
      <div class="detail-grid">
        <div class="detail-cell"><span>草丈 / 株張り</span><strong>${c.height_cm_min}〜${c.height_cm_max}cm / 約${c.canopy_diameter_cm}cm</strong></div>
        <div class="detail-cell"><span>必要株間</span><strong>${c.spacing_cm_min}〜${c.spacing_cm_max}cm</strong></div>
        <div class="detail-cell"><span>育苗 / 定植〜収穫</span><strong>${c.days_seedling}日 / ${c.days_transplant_to_harvest_min}〜${c.days_transplant_to_harvest_max}日</strong></div>
        <div class="detail-cell"><span>1株収穫目安</span><strong>${c.harvest_weight_g}g（${c.harvest_type}）</strong></div>
        <div class="detail-cell"><span>生育適温 / 適正水温</span><strong>${c.temp_growth_c}℃ / ${c.water_temp_c}℃</strong></div>
        <div class="detail-cell"><span>生育期EC / 適正pH</span><strong>${c.ec_growth_ms} mS/cm / ${c.ph_range}</strong></div>
        <div class="detail-cell"><span>推奨光量 / 照射時間</span><strong>${c.light_ppfd} PPFD / ${c.light_hours}h</strong></div>
        <div class="detail-cell"><span>1穴播種数 / 光特性</span><strong>${c.seeds_per_hole}（${c.seed_light_type}）</strong></div>
      </div>
      <div style="font-size:12.5px; display:flex; flex-direction:column; gap:8px; margin:12px 0;">
        <div><strong>配置・管理メモ：</strong>${c.system_notes}</div>
        <div><strong>育て方のコツ：</strong>${c.cultivation_tips}</div>
        <div><strong>定植タイミング：</strong>${c.transplant_timing}</div>
        <div><strong>収穫サイン：</strong>${c.harvest_sign}</div>
        <div><strong>よくあるトラブル：</strong>${c.common_issues}</div>
        <div><strong>日長・湿度：</strong>${c.photoperiod_type} ／ 湿度 ${c.humidity_pct}%</div>
        <div><strong>保存・日持ち：</strong>${c.storage_and_shelf_life}</div>
        <div><strong>加工・販売ポイント：</strong>${c.nutrition_and_sales_tip}</div>
      </div>
      <div style="display:flex; flex-direction:column; gap:8px;">
        <button class="btn btn-primary btn-block" data-try-crop-modal="${c.id}">この作物で最適配置を試す</button>
        <button class="btn btn-soft btn-block" data-consult-crop-modal="${c.id}">この野菜の病害虫・欠乏症を相談する</button>
        ${c.isCustom ? `<button class="btn btn-danger-soft btn-block" data-delete-custom-crop="${c.id}">この追加品種を削除</button>` : ''}
      </div>
    `);
  }

  // ---------- Render: ADVICE & NUTRIENT CHECK + LOGS ----------
  const ADVICE_CATEGORIES = [
    { id: 'all', label: 'すべて' },
    { id: 'priority', label: 'この野菜で要注意' },
    { id: 'deficiency', label: '欠乏症' },
    { id: 'excess', label: '過剰・EC/pH' },
    { id: 'disease', label: '病害・藻' },
    { id: 'pest', label: '害虫' },
    { id: 'env', label: '環境・装置' }
  ];

  const CAT_LABELS = {
    deficiency: '欠乏症',
    excess: '過剰・養液',
    disease: '病害・藻',
    pest: '害虫',
    env: '環境・装置'
  };

  const HYDROPONIC_PESTICIDE_NOTE = '【農薬・防除に関する確実な注意】水耕栽培（養液栽培）で使用できる農薬は、土耕栽培と登録適用条件が異なります。基本は「物理防除（防虫ネット・粘着トラップ）・環境改善・発病株の早期隔離処分」を優先し、薬剤を使用する場合は必ず農薬ラベルで『養液栽培・水耕』の適用可否と最新基準（農林水産省・都道府県病害虫防除所）を確認してください。';

  // All 32 diagnostic entries strictly verified against MAFF, prefectural pest control offices, agricultural experiment stations, JGHA, and JPPA.
  const DIAGNOSIS_CASES = [
    // ===== 1. 欠乏症 (7種：元素の移動性で「新葉」と「下葉」を明確区別) =====
    {
      id: 'def_ca', cat: 'deficiency', severity: 'warn',
      title: 'カルシウム(Ca)欠乏（チップバーン）',
      sub: '新葉・生長点の葉先や縁が茶色く枯れる',
      part: '新しい葉（上位葉）・生長点・芯',
      keywords: 'カルシウム Ca チップバーン 葉先枯れ 縁枯れ 芯腐れ 尻腐れ 新葉 茶色 褐変 高湿 無風 蒸散不足',
      relevantFamilies: ['キク科', 'アブラナ科', 'アブラナ科他', 'バラ科', 'ナス科'],
      checks: [
        '古い下葉ではなく、中心部の「新しい葉」の先端・縁から茶色〜黒く枯れ込む（カルシウムは植物体内で移動しにくいため新葉に出る）。',
        'レタス・チンゲンサイ・いちご・ミニトマト（果頂部の尻腐れ）で特に起こりやすい。',
        '無風・高湿度・急激な生育・高ECが重なると、養液にCaがあっても葉先まで運ばれず発症する。'
      ],
      mechanism: 'カルシウムは根から吸い上げた水（蒸散流）に乗って新葉へ運ばれます。高湿度・無風で蒸散が止まる、高EC・カリウム過剰・低pH（5.0未満）で根からのCa吸収が阻害される、または光・温度が強すぎて生育速度にCa供給が追いつかないと発症します。',
      actions: (c) => [
        `サーキュレーター等で葉の表面にやさしい気流（風速0.3〜0.5m/s目安）を当て、新葉の蒸散を促す。`,
        `ECを測り、${c.name}の適正範囲（${c.ec_growth_ms} mS/cm）を上回っていれば真水で希釈する。`,
        `pHを確認し、5.0未満に下がっていれば適正範囲（${c.ph_range}）へ戻す。`,
        `室内の相対湿度が高すぎる場合は除湿・換気し、目安（${c.humidity_pct || '55-70'}%）に近づける。`,
        `急成長が原因の場合はLED照射時間・光量（推奨 ${c.light_ppfd} PPFD / ${c.light_hours}h）が強すぎないか確認する。`
      ],
      prevention: '常時ゆるやかな送風を保つこと、古い循環液を定期的に全交換してカリウム過多を防ぐことが最も効果的です。',
      source: '養液栽培研究会・各県農業試験場 生理障害診断基準'
    },
    {
      id: 'def_fe', cat: 'deficiency', severity: 'warn',
      title: '鉄(Fe)欠乏（新葉のクロロシス）',
      sub: '新しい葉の葉脈の間だけ鮮やかに黄化・白化',
      part: '新しい葉（上位葉・生長点付近）',
      keywords: '鉄 Fe クロロシス 新葉 黄色 白い 葉脈間 pH 高い アルカリ pHロック',
      relevantFamilies: ['キク科', 'ヒユ科', 'バラ科', 'シソ科', 'アブラナ科'],
      checks: [
        '下葉は緑のまま、中心部の「新しい葉」から葉脈だけ緑を残して葉脈の間が鮮やかな黄色〜白っぽくなる。',
        'pH計で測ると pH 7.0 以上のアルカリ側に傾いているケースが水耕では圧倒的に多い。'
      ],
      mechanism: '鉄は植物体内で移動しにくい元素のため新葉から症状が出ます。水耕栽培で鉄欠乏が起きる最大の原因は「養液pHの上昇（pH 7.0以上）」により鉄が水に溶けない形へ変化（不溶化・pHロック）し、根が吸えなくなることです。リン過剰や低水温でも吸収が低下します。',
      actions: (c) => [
        `最優先で養液pHを測定し、7.0以上に上がっていればpHダウン剤で${c.name}の適正範囲（${c.ph_range}）へ下げる。`,
        `養液が古い・沈殿が出ている場合は全液交換し、微量要素（キレート鉄等）を含む標準養液を作り直す。`,
        `水温が適正（${c.water_temp_c}℃）より極端に低くないか確認する。`
      ],
      prevention: '週2〜3回のpHチェックを習慣にし、pH 6.5を超え始めたら早めに適正値へ戻すことで防げます。',
      source: '養液栽培研究会・都道府県農業試験場 養液管理指針'
    },
    {
      id: 'def_b', cat: 'deficiency', severity: 'warn',
      title: 'ホウ素(B)欠乏（生長点の萎縮・奇形）',
      sub: '新葉が縮れて奇形・コルク化、根が短く太く褐変',
      part: '生長点・新葉・根の先端',
      keywords: 'ホウ素 B 欠乏 生長点 萎縮 奇形 新葉 縮れ コルク 亀裂 芯止まり 根先 褐変',
      relevantFamilies: ['アブラナ科', 'アブラナ科他', 'セリ科', 'キク科', 'バラ科'],
      checks: [
        '生長点の伸びが止まって萎縮・褐変し、節間が詰まって新葉が厚く縮れたり亀裂・コルク化を起こす。',
        '根の先端も伸長が止まり、短く太くなって茶色く変色する。',
        '水耕栽培では培地による緩衝がないため、微量要素の入れ忘れや高pHで短期間に発症しやすい。'
      ],
      mechanism: 'ホウ素は細胞壁の形成と生長点の分裂に不可欠で、植物体内を移動しにくいため供給が途絶えると直ちに新葉・生長点・根先に障害が出ます。微量要素液（B液等）の配合ミスやpH 7.0以上での吸収低下が主因です。',
      actions: (c) => [
        `液肥のA液・B液（微量要素含む）の調合比率に間違いがないか確認し、正しい比率の新しい養液へ全交換する。`,
        `pHを${c.name}の適正範囲（${c.ph_range}）に調整する（アルカリ側ではホウ素吸収が落ちる）。`,
        `ホウ素は過剰障害との幅が狭いため、単肥を自己判断で大量追加せず、標準配合の完全養液で立て直す。`
      ],
      prevention: '養液作成時にA液・B液を規定どおり計量し、高濃度の原液同士を直接混ぜて沈殿させないことが重要です。',
      source: '農林水産省・農業試験場 微量要素欠乏診断資料'
    },
    {
      id: 'def_n', cat: 'deficiency', severity: 'warn',
      title: '窒素(N)欠乏（下葉全体が均一に黄化）',
      sub: '古い下葉から全体的に薄緑〜黄色になり生育停滞',
      part: '古い葉（下位葉・外葉）から株全体へ',
      keywords: '窒素 N 欠乏 肥料不足 下葉 黄色 淡緑 黄化 育たない 小さい 低EC',
      relevantFamilies: ['キク科', 'アブラナ科', 'ヒユ科', 'セリ科', 'シソ科'],
      checks: [
        '新葉よりも「古い下葉（外葉）」から、葉脈を含めて葉全体が均一に淡い黄緑〜黄色に変わり枯れ上がる。',
        '株全体が小さく生育が鈍い。EC計で測ると基準より明らかに低い。'
      ],
      mechanism: '窒素は植物体内で移動しやすい元素のため、不足すると古い下葉の窒素が分解されて新葉へ優先的に回されます。そのため下葉全体から均一に黄化します。水耕では真水ばかり足して液肥を補充しない低EC状態が主因です。',
      actions: (c) => [
        `養液ECを測定し、${c.name}の生育期適正値（${c.ec_growth_ms} mS/cm）まで液肥原液を少しずつ補充する。`,
        `長期間交換していない養液は特定成分だけ枯渇していることがあるため、2〜4週間経過していれば全液交換する。`,
        `すでに完全に枯れ上がった下葉は灰色かび病の原因になるため、清潔なハサミで取り除く。`
      ],
      prevention: '水位が減って水を足す際に必ずEC計を確認し、作物の生育ステージ（育苗期〜生育期）に合わせてECを維持します。',
      source: '農業試験場・養液栽培標準マニュアル'
    },
    {
      id: 'def_k', cat: 'deficiency', severity: 'warn',
      title: 'カリウム(K)欠乏（下葉の縁焼け）',
      sub: '古い下葉のフチから黄化〜茶色く枯れ込む',
      part: '古い葉（下位葉）の葉縁（ふち）',
      keywords: 'カリウム K カリ 欠乏 下葉 縁焼け フチ 黄色 褐変 枯れ 壊死',
      relevantFamilies: ['ナス科', 'バラ科', 'キク科', 'アブラナ科'],
      checks: [
        '「古い下葉」の周囲（葉のフチ）から黄化し、やがて茶色く枯れ込む（縁焼け）。',
        '新葉の葉先が枯れるカルシウム欠乏（チップバーン）と異なり、下位葉から出るのが確定ポイント。'
      ],
      mechanism: 'カリウムは体内で移動しやすい元素で、光合成産物の転流や水分調整を担います。不足すると古い下葉の葉縁から枯死します。果実肥大期（いちご・ミニトマト）や長期循環で養液のKが先に消耗した際に起こります。',
      actions: (c) => [
        `養液ECと交換履歴を確認し、古い養液なら規定配合の新しい養液へ全交換して適正EC（${c.ec_growth_ms} mS/cm）にする。`,
        `pHが適正（${c.ph_range}）から外れていないか確認する。`,
        `根が傷んで吸水力が落ちていないか（水温 ${c.water_temp_c}℃目安・根の色）も併せて点検する。`
      ],
      prevention: '循環式水耕では成分バランスが徐々に偏るため、定期的な全液交換が最も確実です。',
      source: '農林水産省・各県農業試験場 生理障害診断基準'
    },
    {
      id: 'def_mg', cat: 'deficiency', severity: 'warn',
      title: 'マグネシウム(Mg・苦土)欠乏（下葉の葉脈間黄化）',
      sub: '古い下葉の葉脈は緑のまま、間だけ黄色くなる',
      part: '古い葉（下位葉・中位葉）',
      keywords: 'マグネシウム Mg 苦土 欠乏 下葉 葉脈間 黄化 黄色 網目 酸性 低pH カリウム過剰',
      relevantFamilies: ['アブラナ科', 'ヒユ科', 'ナス科', 'キク科', 'バラ科'],
      checks: [
        '「古い下葉」で、葉脈は緑色のまま葉脈の間だけが黄色くなる（網目状の黄化）。',
        '鉄欠乏は「新葉」に出るのに対し、マグネシウム欠乏は「下葉」から出ることで確実に見分けられる。'
      ],
      mechanism: 'マグネシウムは葉緑素（クロロフィル）の中心元素で体内で移動しやすいため、不足すると下葉から葉緑素が抜けます。水耕では「pH 5.0未満の強酸性」や「古い養液でのカリウム蓄積による拮抗阻害」が主な原因です。',
      actions: (c) => [
        `pHを測定し、5.0未満へ低下していれば${c.name}の適正範囲（${c.ph_range}）へ引き上げる。`,
        `カリウム過剰による拮抗阻害を解消するため、養液を全交換して標準バランス（EC ${c.ec_growth_ms} mS/cm）にリセットする。`,
        `低水温（目安 ${c.water_temp_c}℃以下）が続くと根の吸収力が落ちるため水温も確認する。`
      ],
      prevention: 'pHの低下放置と、液肥の継ぎ足しのみによる長期循環を避けることで確実に予防できます。',
      source: '各県農業試験場・養液栽培研究会 生理障害指針'
    },
    {
      id: 'def_p', cat: 'deficiency', severity: 'warn',
      title: 'リン(P)欠乏（下葉が暗緑〜紫色・生育停滞）',
      sub: '下葉や葉柄が紫がかり、根と株の伸びが止まる',
      part: '古い葉（下位葉）・葉柄・茎・根',
      keywords: 'リン P リン酸 欠乏 紫 暗緑色 葉柄 茎 赤紫 低温 低水温 生育不良',
      relevantFamilies: ['アブラナ科', 'ナス科', 'キク科', 'バラ科'],
      checks: [
        '下葉の光沢が失われて濃い暗緑色になり、葉裏・葉柄・茎が紫色（アントシアニン色）を帯びる。',
        '株全体の生育と根の伸びが明らかに遅い（もともと紫色の品種＝サニーレタス等と混同しないこと）。'
      ],
      mechanism: 'リンはエネルギー代謝と根の伸長に不可欠です。水耕では「水温が15℃を下回る低温」や「pH 7.0以上／5.0未満の極端なpH」でリンの吸収が大きく低下します。',
      actions: (c) => [
        `水温を測定し、${c.name}の適正水温（${c.water_temp_c}℃）を大きく下回っていれば室温・タンク保温を見直す。`,
        `pHを適正範囲（${c.ph_range}）、ECを適正範囲（${c.ec_growth_ms} mS/cm）へ調整する。`,
        `原液混合ミスでリン酸カルシウムの白い沈殿がタンク底に発生していないか確認し、沈殿があれば全液交換する。`
      ],
      prevention: '冬場の低水温対策と、A液・B液を必ず水で希釈しながら順番に投入する調合手順を守ることが大切です。',
      source: '農業試験場 栄養障害診断指針'
    },

    // ===== 2. 過剰施肥・EC/pHトラブル (5種) =====
    {
      id: 'ex_ec', cat: 'excess', severity: 'danger',
      title: '高EC・濃度障害（肥料の濃すぎ・生理的干ばつ）',
      sub: '葉色が異常に濃緑・萎れ・葉先焼け・根の伸長停止',
      part: '株全体・葉先・根',
      keywords: '高EC 濃度障害 肥料過多 過剰施肥 濃い 萎れ しおれ 苦味 葉先焼け 生理的干ばつ 浸透圧',
      relevantFamilies: ['バラ科', 'キク科', 'シソ科', 'アブラナ科', 'マイクログリーン'],
      checks: [
        '水は十分にあるのに葉が萎れ、葉色が異常に濃い暗緑色になる（葉先焼けや強い苦味が出やすい）。',
        '根が茶色く縮れて伸びが止まり、EC計で測ると作物の適正上限を大きく超えている。',
        '特に低ECを好むいちご・ハーブ・育苗中の幼苗で深刻化しやすい。'
      ],
      mechanism: '養液の塩類濃度（EC）が高すぎると、浸透圧の関係で根が水を吸い上げられなくなる「生理的干ばつ」が起きます。夏場に蒸散で水だけ減り液肥が濃縮されることも典型的な原因です。',
      actions: (c) => [
        `直ちに真水（水道水）を加えて希釈し、${c.name}の適正EC（生育期 ${c.ec_growth_ms} ／ 育苗期 ${c.ec_seedling_ms} mS/cm）まで下げる。`,
        `根が傷んで萎れが強い場合は、一時的に薄めの養液（EC ${c.ec_seedling_ms} mS/cm）または真水で半日〜1日養生する。`,
        `同じタンクに繋がる別品目（例：いちご等）と適正ECが合っているか確認する。`
      ],
      prevention: '減水補充はまず真水で行い、EC計で数値を確認してから必要な分だけ液肥を足してください。',
      source: '養液栽培研究会・種苗会社公式養液管理基準'
    },
    {
      id: 'ex_n', cat: 'excess', severity: 'warn',
      title: '窒素(N)過剰（暗緑・軟弱繁茂・病害虫誘発）',
      sub: '葉が異常に濃緑で柔らかく茂りすぎ・つるぼけ',
      part: '株全体・茎葉',
      keywords: '窒素 N 過剰 過多 濃緑 軟弱 茂りすぎ つるぼけ 苦い 軟腐病 うどんこ病 アブラムシ',
      relevantFamilies: ['キク科', 'アブラナ科', 'ナス科', 'バラ科', 'ヒユ科'],
      checks: [
        '葉が不自然な暗緑色で大きく軟弱に茂り、茎が倒れやすい・葉が縮れやすい。',
        'ミニトマトやいちごでは葉ばかり茂って花や実がつきにくくなる（つるぼけ）。',
        '軟腐病・うどんこ病・アブラムシ・チップバーンが同時に増えやすい。'
      ],
      mechanism: '窒素過多により細胞壁が薄く水っぽい軟弱組織になり、耐病性・耐虫性が低下します。また収穫物の硝酸イオン濃度が上がりえぐみ・苦味が増えます。',
      actions: (c) => [
        `ECを測定し、${c.name}の適正値（${c.ec_growth_ms} mS/cm）の下限寄りへ真水で希釈する。`,
        `光量不足が重なると軟弱化が加速するため、推奨光量（${c.light_ppfd} PPFD）と株間（${c.spacing_cm_min}〜${c.spacing_cm_max}cm）を確保する。`,
        `収穫前2〜3日前にECをやや下げて管理すると、葉菜の食味改善・硝酸低減にも有効。`
      ],
      prevention: '育苗期から高ECを与えず、適正ECと十分な光量・株間のバランスを保つことが重要です。',
      source: '農林水産省・各県農業試験場 施肥管理基準'
    },
    {
      id: 'ex_k', cat: 'excess', severity: 'warn',
      title: 'カリウム(K)過剰（Ca・Mg吸収の拮抗阻害）',
      sub: '古い循環液でチップバーンと下葉黄化が同時発生',
      part: '新葉（Ca欠乏誘発）＋下葉（Mg欠乏誘発）',
      keywords: 'カリウム K 過剰 拮抗 チップバーン 苦土欠乏 マグネシウム 古い養液 循環 バランス崩れ',
      relevantFamilies: ['キク科', 'アブラナ科', 'ナス科', 'バラ科'],
      checks: [
        'EC自体は適正なのに、カルシウム欠乏（新葉の葉先枯れ）やマグネシウム欠乏（下葉の葉脈間黄化）が止まらない。',
        '何週間も全液交換せず、原液を継ぎ足し続けている循環タンクで起こりやすい。'
      ],
      mechanism: '植物はカリウムを「ぜいたく吸収」する性質があり、養液中にカリウムが過剰になると、同じプラスイオンであるカルシウム（Ca）やマグネシウム（Mg）の根からの吸収を強く妨げます（イオン拮抗作用）。',
      actions: (c) => [
        `EC調整だけでは成分比率の偏りが直らないため、タンクの養液を一度すべて抜き、規定配合の新しい養液へ全液交換する。`,
        `交換後は${c.name}の適正EC（${c.ec_growth_ms} mS/cm）・適正pH（${c.ph_range}）に合わせる。`
      ],
      prevention: '循環式（NFT・噴霧式）では2〜4週間ごとの定期的な全液交換をスケジュール化すると防げます。',
      source: '養液栽培研究会 養液成分バランス管理指針'
    },
    {
      id: 'ex_b', cat: 'excess', severity: 'warn',
      title: 'ホウ素(B)過剰（下葉の縁枯れ・落下傘葉）',
      sub: '古い下葉の縁が黄化→内巻き（落下傘状）→壊死斑',
      part: '古い葉（下位葉）の葉縁',
      keywords: 'ホウ素 B 過剰 落下傘葉 葉が巻く 内巻き 下葉 縁枯れ 壊死 微量要素入れすぎ',
      relevantFamilies: ['キク科', 'アブラナ科', 'バラ科', 'ナス科', 'セリ科'],
      checks: [
        'ホウ素欠乏（新葉に出る）とは逆に、「古い下葉」の葉縁が黄化して内側に巻き込み（落下傘葉）、やがて褐色の壊死斑になる。',
        '微量要素剤を規定量以上に追加した直後に起こりやすい。'
      ],
      mechanism: 'ホウ素は蒸散流で葉の先端・縁に集積しやすく、適正濃度と過剰障害の境界が非常に狭い微量元素です。過剰になると古い葉の縁から細胞が壊死します。',
      actions: (c) => [
        `直ちにタンクの養液を全量廃棄して洗浄し、規定倍率どおりに調合した新しい養液（EC ${c.ec_growth_ms} mS/cm）へ入れ替える。`,
        `微量要素の単体追加は行わない。`
      ],
      prevention: '液肥原液・微量要素は必ず計量カップやシリンジで正確に計り、目分量で足さないことが鉄則です。',
      source: '農業試験場 微量要素過剰障害診断資料'
    },
    {
      id: 'ph_lock', cat: 'excess', severity: 'danger',
      title: 'pH異常（pHロック：7.0以上または5.0未満）',
      sub: '肥料は入っているのに欠乏症・生育不良が出る',
      part: '新葉（高pH時）または下葉・根（低pH時）',
      keywords: 'pH 異常 pHロック 酸性 アルカリ 7.0 5.0 鉄欠乏 マグネシウム ほうれん草',
      relevantFamilies: ['ヒユ科', 'キク科', 'アブラナ科', 'バラ科', 'シソ科'],
      checks: [
        'pH 7.0以上：鉄・マンガン・ホウ素・リンが不溶化し、新葉が黄色〜白くなる。',
        'pH 5.0未満：根が傷み、カルシウム・マグネシウムの吸収が阻害される。',
        '特にほうれん草等のヒユ科は酸性（pH 6.0未満）に弱く、6.0〜7.0管理が必要。'
      ],
      mechanism: '養液のpHが適正域を外れると、タンクに肥料成分が存在していても化学的沈殿や根の機能低下で吸収できなくなります。また植物の生育に伴いアンモニア態／硝酸態窒素の吸収バランスでpHは自然に変動します。',
      actions: (c) => [
        `pH計で現在値を確認し、${c.name}の適正pH（${c.ph_range}）へ少しずつ調整する（一度に0.5以上急変させない）。`,
        `pHが高いときはpHダウン剤、低いときはpHアップ剤（または水道水希釈・全液交換）で補正する。`,
        `pH計の電極は月に1回程度、標準液で校正すると誤判定を防げる。`
      ],
      prevention: '「養液点検」機能で週2〜3回pHを記録し、変動のクセを把握しておくと安定します。',
      source: '養液栽培研究会・都道府県農業試験場 pH管理基準'
    },

    // ===== 3. 病害・藻類 (7種：水耕で実発生する主要病害) =====
    {
      id: 'dis_pythium', cat: 'disease', severity: 'danger', isPestOrDisease: true,
      title: 'ピシウム根腐病（水耕で最も警戒すべき根の病害）',
      sub: '根が茶〜黒く腐敗・ぬめり、日中に萎れて全株へ拡大',
      part: '根全体・株全体（日中萎れ・下葉黄化）',
      keywords: 'ピシウム 根腐病 根腐れ 根 茶色 黒い ぬめり 萎れ 高水温 25℃ 酸素不足 伝染',
      relevantFamilies: ['キク科', 'ヒユ科', 'アブラナ科', 'シソ科', 'バラ科', 'セリ科'],
      checks: [
        '健康な白い根が褐色〜黒色に変色してぬめり、引っ張ると簡単に皮がむけてちぎれる。',
        '光が当たると日中しおれ、下葉が黄化して急激に生育が止まる。',
        '水温25℃以上・溶存酸素不足で遊走子が養液中を泳ぎ回り、同じタンクの全株へ急速に広がる。'
      ],
      mechanism: '糸状菌様生物（卵菌類 Pythium spp.）が原因です。高水温による根の衰弱と酸素不足で爆発的に増殖し、循環養液を通じて同系統のパネル全体へ感染します。',
      actions: (c) => [
        `発病株は養液へ根片を落とさないよう静かに抜き取り、ビニール袋に密封して処分する。`,
        `水温を測定し、${c.name}の適正水温（${c.water_temp_c}℃、絶対上限25℃未満）まで下げる。`,
        `エアレーション（酸素供給）を強化し、NFTは流量低下がないか・噴霧式はノズル詰まりがないか点検する。`,
        `多発した場合はタンク・配管・パネルをすべて洗浄し、中性次亜塩素酸カルシウム等で適切に消毒後、新しい養液で再開する。`
      ],
      prevention: '水温20℃前後の維持、タンク遮光・断熱、収穫ごとのパネル・カップ洗浄消毒が最大の予防策です。',
      source: '農林水産省・群馬県/愛知県/長崎県 病害虫防除所・農業試験場'
    },
    {
      id: 'dis_botrytis', cat: 'disease', severity: 'danger', isPestOrDisease: true,
      title: '灰色かび病（Botrytis cinerea）',
      sub: '弱った下葉や傷口が水浸状に腐り、灰色の粉状カビが発生',
      part: '下葉・枯れ葉・傷口・株元・花/果実',
      keywords: '灰色かび病 灰色 カビ ほこり ふわふわ 下葉 枯れ葉 多湿 過密 蒸れ',
      relevantFamilies: ['キク科', 'バラ科', 'ナス科', 'アブラナ科', 'シソ科'],
      checks: [
        '黄化した下葉・枯れ葉・チップバーンの傷口から水浸状の褐色病斑が広がり、表面に「灰色の粉（胞子）状のカビ」が密生する。',
        '株間が狭く蒸れている、湿度が高い（80%超）、枯れ葉を放置している環境で多発する。'
      ],
      mechanism: '糸状菌（Botrytis cinerea）は健康な葉より「枯死部・傷口」から侵入して増殖し、大量の胞子を空気中に飛ばして周囲の株へ伝染します。',
      actions: (c) => [
        `カビが出た葉・枯れ葉・発病株を胞子が飛ばないよう静かに袋へ入れて取り除く（作業後は手とハサミを消毒）。`,
        `送風・換気・除湿を行い、室内の湿度を70%以下（${c.name}目安：${c.humidity_pct || '55-70'}%）に下げる。`,
        `過密になっている場合は周囲を間引き・早採り収穫し、株間（${c.spacing_cm_min}〜${c.spacing_cm_max}cm）の風通しを回復させる。`
      ],
      prevention: '枯れた下葉をこまめに取り除くこと、チップバーンを防ぐこと、過密植えを避けることが確実な予防策です。',
      source: '農林水産省・都道府県病害虫防除所 病害虫発生予察資料'
    },
    {
      id: 'dis_downy', cat: 'disease', severity: 'danger', isPestOrDisease: true,
      title: 'べと病（葉表の角ばった黄斑＋葉裏の霜状カビ）',
      sub: '葉脈で区切られた多角形の淡黄斑、葉裏に白〜灰紫のカビ',
      part: '葉表（多角形黄斑）と葉裏（白い霜状カビ）',
      keywords: 'べと病 葉裏 白いカビ 霜状 ビロード 多角形 黄斑 結露 レタス ほうれん草 アブラナ科',
      relevantFamilies: ['キク科', 'ヒユ科', 'アブラナ科', 'アブラナ科他'],
      checks: [
        '葉の表に「葉脈で区切られた角ばった（多角形の）淡黄色〜淡褐色の斑点」が出る。',
        'その真裏（葉裏）を見ると、白〜灰紫色の霜状・ビロード状のカビが生えている（うどんこ病は主に葉表に粉状）。',
        'レタス・ほうれん草・小松菜・チンゲンサイ等で特に重要な病害。'
      ],
      mechanism: '卵菌類（レタスべと病菌・ほうれん草べと病菌等）による病害で、高湿度・結露（葉面濡れ）・種子伝染が主な原因です。胞子が空気中で飛散し急速に拡がります。',
      actions: (c) => [
        `発病した株・葉は胞子が広がる前に速やかにビニール袋で覆って抜き取り処分する。`,
        `結露や水滴が葉につかないよう換気・送風を徹底し、昼夜の急激な温度差を避ける（${c.name}適温：${c.temp_growth_c}℃）。`,
        `作業時の手や器具を介した伝染を防ぐため、病株に触れた後は必ず洗浄・消毒する。`
      ],
      prevention: '信頼できるメーカーの健全種子（抵抗性品種）を選ぶこと、葉を濡らさないこと、湿度70%以下＋通風維持が基本です。',
      source: '日本植物防疫協会・各県病害虫防除所 診断ハンドブック'
    },
    {
      id: 'dis_softrot', cat: 'disease', severity: 'danger', isPestOrDisease: true,
      title: '軟腐病（株元がドロドロに溶け強い悪臭）',
      sub: '傷口から侵入し水浸状に軟化腐敗・独特の強い悪臭',
      part: '株元・地際部・葉柄・結球部',
      keywords: '軟腐病 悪臭 臭い ドロドロ 溶ける 腐敗 細菌 株元 傷 アブラナ科 レタス',
      relevantFamilies: ['アブラナ科', 'アブラナ科他', 'キク科', 'セリ科'],
      checks: [
        '株元や葉柄が水浸状に軟化してドロドロに溶け崩れ、ツンとする「強烈な悪臭」がする（確定サイン）。',
        '害虫の食害痕・作業時の傷・窒素過多（高EC）・高温多湿が引き金になりやすい。'
      ],
      mechanism: '軟腐病菌（Pectobacterium属などの細菌）が傷口や気孔から侵入し、ペクチン分解酵素で植物組織を溶かします。細菌病のためカビ系の殺菌剤は効きません。',
      actions: (c) => [
        `発病株は養液やパネルに汁を落とさないよう即座に袋へ入れて廃棄する。`,
        `発病株に触れたハサミ・ピンセット・手は石けん洗浄およびアルコール等で必ず消毒する（器具伝染が非常に強い）。`,
        `ECが高すぎないか確認し（${c.name}適正 ${c.ec_growth_ms} mS/cm）、窒素過多と高温多湿（適温 ${c.temp_growth_c}℃）を改善する。`
      ],
      prevention: '収穫・手入れ時に株を傷つけない、害虫を防ぐ、高EC・過密を避けることが鉄則です。',
      source: '農林水産省・各県病害虫防除所 細菌病防除指針'
    },
    {
      id: 'dis_powdery', cat: 'disease', severity: 'warn', isPestOrDisease: true,
      title: 'うどんこ病（葉表に小麦粉状の白いカビ）',
      sub: '葉の表を中心に白い粉をまぶしたような斑点が広がる',
      part: '葉の表（進行すると葉裏・茎・葉柄にも）',
      keywords: 'うどんこ病 白い粉 小麦粉 葉表 カビ 通風不足 窒素過多 いちご ハーブ アブラナ科',
      relevantFamilies: ['バラ科', 'アブラナ科', 'ナス科', 'シソ科', 'キク科'],
      checks: [
        '主に「葉の表面」に、小麦粉を薄くまぶしたような円形の白い粉状カビが現れ、次第に葉全体へ広がる。',
        '葉裏に霜状カビが出るべと病とは、白い粉が葉表に出る点で見分けられる。',
        '比較的乾燥気味でも、風通し不良・日照不足・窒素過多が重なると発生しやすい。'
      ],
      mechanism: '糸状菌（うどんこ病菌）が葉の表面に菌糸を伸ばして養分を吸い取り、光合成を阻害します。胞子が風で周囲へ広がります。',
      actions: (c) => [
        `発病初期の葉を胞子が舞わないよう濡れティッシュ等で包みながら早めに摘み取り処分する。`,
        `光量（推奨 ${c.light_ppfd} PPFD）と株間の風通しを確保し、窒素過多（高EC）なら適正EC（${c.ec_growth_ms} mS/cm）へ調整する。`,
        `特定防除資材（重曹系・食酢・食用油脂系など）や登録資材を使う場合は、必ず薬害テストと適用確認を行う。`
      ],
      prevention: '過密栽培と窒素過多を避け、葉が重ならない株間管理と定期的な観察で初期に摘み取ることが最も確実です。',
      source: '農林水産省・都道府県病害虫防除所・タキイ種苗 病害図鑑'
    },
    {
      id: 'dis_anthracnose', cat: 'disease', severity: 'danger', isPestOrDisease: true,
      title: 'いちご炭そ病（葉柄・ランナーの黒褐色くぼみ斑）',
      sub: '葉柄に黒褐色のくぼんだ楕円斑・急激な萎凋枯死',
      part: 'いちごの葉柄・ランナー・クラウン（株元）・葉',
      keywords: '炭そ病 いちご 苺 ランナー 葉柄 黒褐色 くぼみ 萎凋 急死 枯死 水しぶき',
      relevantFamilies: ['バラ科'],
      checks: [
        'いちごの葉柄やランナーに、少しくぼんだ楕円形の黒褐色〜黒色の病斑ができる。',
        '葉に黒褐色の円形小斑点が出たり、元気だった株がクラウン腐敗で突然しおれて枯死する。',
        '高温期（25℃以上）に水しぶき・葉面濡れがあると爆発的に伝染する。'
      ],
      mechanism: '糸状菌（Colletotrichum属）によるいちご最重要病害です。発病部で作られた胞子が水滴の跳ね返りや作業者の手を介して隣接株へ次々と感染します。',
      actions: () => [
        `発病株は治療できないため、周囲への感染拡大を防ぐため速やかに抜き取り密封処分する（隣接株も厳重観察）。`,
        `頭上からの水やり・霧吹き・水しぶきを厳禁にし、葉やクラウンを絶対に濡らさない。`,
        `発病株に触れた手・ハサミは徹底消毒し、室温を20℃前後・湿度70%以下で涼しく通風良く管理する。`
      ],
      prevention: '健全な無病苗の導入、頭上灌水・飛沫の徹底排除、高温多湿の回避が絶対条件です。',
      source: '農林水産省・各県農業試験場 いちご炭そ病防除対策指針'
    },
    {
      id: 'dis_algae', cat: 'disease', severity: 'warn',
      title: '藻類（アオコ・緑藻）の繁殖',
      sub: 'スポンジ・パネル穴・タンク内が緑〜茶色にぬめる',
      part: '培地スポンジ表面・空き穴・タンク内・配管',
      keywords: '藻 藻類 アオコ 緑藻 コケ 緑色 ぬめり 光漏れ 遮光 ノズル詰まり コバエ',
      relevantFamilies: ['キク科', 'アブラナ科', 'ヒユ科', 'セリ科', 'シソ科', 'バラ科', 'ナス科'],
      checks: [
        '養液が触れるスポンジ表面や空き穴のフチ、半透明チューブ・タンク内に緑色〜茶色のぬめりが発生する。',
        '藻類自体は植物の病原菌ではないが、「養液の酸素低下」「噴霧ノズル目詰まり」「クロバネキノコバエの発生源」になる。'
      ],
      mechanism: '水＋液肥（窒素・リン）＋光（LED）の3条件が揃うと藻類は必ず繁殖します。空き穴を塞がずにLEDを点灯すると数日で発生します。',
      actions: () => [
        `使っていない空き穴はすべて遮光キャップ（アルミホイルや遮光カバー等）で確実に塞ぐ。`,
        `タンク・透明ホース・水位計など光が当たる箇所をアルミシートや黒シートで完全遮光する。`,
        `収穫後の空きパネル・カップ・タンクはブラシでしっかり洗い、藻を落としてから次作へ使う。`
      ],
      prevention: '「養液に1ミリも光を当てない」遮光徹底が唯一の根本対策です。',
      source: '養液栽培研究会 施設衛生管理マニュアル'
    },

    // ===== 4. 害虫・食害 (7種：室内・施設水耕で実発生する主要害虫) =====
    {
      id: 'pest_aphid', cat: 'pest', severity: 'warn', isPestOrDisease: true,
      title: 'アブラムシ（新芽・葉裏に群生・ベタつき）',
      sub: '緑〜黒の微小虫が新芽や葉裏にびっしり・葉が縮れる',
      part: '新芽・生長点・葉の裏',
      keywords: 'アブラムシ 虫 新芽 葉裏 群生 縮れ ベタベタ 甘露 すす病 ウイルス 黄色トラップ',
      relevantFamilies: ['アブラナ科', 'アブラナ科他', 'キク科', 'シソ科', 'バラ科', 'ナス科', 'セリ科'],
      checks: [
        '体長1〜3mmほどの緑・黄・黒色の虫が新芽や葉裏に群生して汁を吸う。',
        '葉が内側に縮れ、排泄物（甘露）で葉がベタベタし、黒いかび（すす病）やウイルス病を引き起こす。'
      ],
      mechanism: '羽のある成虫が窓・換気口・衣服に付いて室内へ侵入し、単為生殖（メスだけで出産）で短期間に爆発的に増えます。窒素過多の軟弱な株を特に好みます。',
      actions: (c) => [
        `発見初期は粘着テープでそっと取るか、被害が集中した葉・芽を袋に入れて除去する。`,
        `「黄色粘着トラップ」を作物の生長点と同じ高さに設置し、飛来成虫を早期捕獲・発生監視する。`,
        `換気口・出入口に0.4mm目合いの防虫ネットやシルバーマルチ/反射材を活用して侵入を断つ。`,
        `窒素過多（高EC）を修正し、${c.name}の適正EC（${c.ec_growth_ms} mS/cm）を守る。`
      ],
      prevention: '室内への持ち込み防止（外作業後の着替え・0.4mm防虫ネット・黄色トラップ常設）が最も確実です。',
      source: '農林水産省 IPM（総合的病害虫管理）実践指標・病害虫防除所'
    },
    {
      id: 'pest_mite', cat: 'pest', severity: 'danger', isPestOrDisease: true,
      title: 'ハダニ（葉表の細かい白カスリ・クモの巣状糸）',
      sub: '葉が白くカスリ状に抜け、葉裏に極小の赤い点や細い糸',
      part: '葉裏（寄生）と葉表（白〜黄の細かいカスリ斑）',
      keywords: 'ハダニ ダニ カスリ 白い点 斑点 クモの巣 糸 乾燥 高温 いちご バジル',
      relevantFamilies: ['バラ科', 'シソ科', 'ナス科', 'キク科', 'アブラナ科'],
      checks: [
        '葉表に針で突いたような白〜黄色の細かいカスリ状斑点が無数に出て、葉のツヤが失われる。',
        '葉裏をルーペやスマホ拡大で見ると0.5mmほどの動く点（赤〜淡黄）があり、多発すると極細のクモの巣状の糸を張る。',
        '高温・低湿度（乾燥）環境で特にいちご・バジル・ミニトマト等で急増する。'
      ],
      mechanism: 'クモの仲間（ハダニ類）が葉裏から細胞汁液を吸うため光合成力が急落します。乾燥を好み水に弱い性質があります。',
      actions: (c) => [
        `糸を張るほど多発した葉・株は拡散源になるため、袋で包んで早めに除去する。`,
        `ハダニは水に弱いため、軽症時は葉裏を丁寧に水洗い・拭き取りして物理的に密度を下げる（※いちご等、病害が出やすい株は水滴を残さず送風乾燥させる）。`,
        `室内の過度な乾燥を避け、${c.name}の適正湿度（${c.humidity_pct || '55-70'}%）と適温（${c.temp_growth_c}℃）を保つ。`
      ],
      prevention: '苗の導入時チェック、乾燥しすぎ防止、葉裏の週1回点検による早期発見が最も重要です。',
      source: '農林水産省・各県病害虫防除所 ハダニ防除マニュアル'
    },
    {
      id: 'pest_thrips', cat: 'pest', severity: 'warn', isPestOrDisease: true,
      title: 'アザミウマ／スリップス（銀白色のカスリ傷＋黒い微小糞）',
      sub: '葉や花に銀白色の擦り傷とゴマ粒より小さい黒い糞',
      part: '新葉・葉裏・花・生長点',
      keywords: 'アザミウマ スリップス 銀色 銀白色 カスリ 傷 黒い点 糞 青色トラップ ウイルス',
      relevantFamilies: ['キク科', 'バラ科', 'ナス科', 'シソ科', 'ヒガンバナ科'],
      checks: [
        '体長1〜2mmの細長い微小虫が葉や花を舐めるように加害し、表面が「銀白色のカスリ傷」になる。',
        '傷の周りに「極小の黒い点（糞）」が点在するのがハダニとの決定的な見分けポイント。',
        'トマト黄化えそウイルス（TSWV）などのウイルス病を媒介するため要注意。'
      ],
      mechanism: '微小なため一般的な1mm防虫ネットをすり抜けて侵入します。花や新芽の隙間に隠れるため気づきにくい害虫です。',
      actions: () => [
        `アザミウマが強く誘引される「青色粘着トラップ」を株の近くに設置し、発生監視と捕殺を行う。`,
        `侵入経路の換気口・窓には目合い0.4mm以下の細目防虫ネットを使用する。`,
        `被害が大きい葉や花は速やかに摘み取り、株元のゴミ・枯れ葉を清掃して蛹化場所をなくす。`
      ],
      prevention: '0.4mm細目ネット＋青色粘着トラップ＋外部からの苗持ち込み時検疫がIPMの基本です。',
      source: '農林水産省 IPM実践指標・都道府県病害虫防除所'
    },
    {
      id: 'pest_whitefly', cat: 'pest', severity: 'warn', isPestOrDisease: true,
      title: 'コナジラミ（葉を揺らすと白い小虫がフワフワ飛ぶ）',
      sub: '葉裏に白い1〜2mmの微小成虫・甘露ですす病を誘発',
      part: '葉裏（成虫・幼虫・卵）',
      keywords: 'コナジラミ 白い虫 飛ぶ 葉裏 甘露 すす病 黄色トラップ トマト ハーブ',
      relevantFamilies: ['ナス科', 'シソ科', 'キク科', 'アブラナ科', 'バラ科'],
      checks: [
        '株を軽く揺らすと、体長1〜2mmの真っ白な小さな虫がフワフワと飛び立つ。',
        '葉裏に半透明〜白の扁平な幼虫がびっしり張り付き、甘露ですす病（黒い汚れ）を起こす。'
      ],
      mechanism: 'オンシツコナジラミやタバココナジラミが葉裏から吸汁し、ウイルス病を媒介することもあります。',
      actions: () => [
        `「黄色粘着トラップ」を株のすぐ上に設置し、飛翔する成虫を捕獲する。`,
        `0.4mm防虫ネットで外部からの侵入を遮断し、幼虫が密集した下葉は袋に入れて処分する。`,
        `粘着テープや掃除機の弱吸引（葉を傷めない距離）で成虫密度を物理的に落とす方法も初期に有効。`
      ],
      prevention: '黄色粘着トラップによる早期察知と、外部の園芸植物を栽培室へ持ち込まない衛生管理が鍵です。',
      source: '農林水産省・都道府県病害虫防除所 IPM防除指針'
    },
    {
      id: 'pest_gnat', cat: 'pest', severity: 'warn', isPestOrDisease: true,
      title: 'クロバネキノコバエ（スポンジ周りを飛ぶ黒い小ハエ）',
      sub: '湿ったスポンジや藻の周りを飛ぶ小ハエ・幼虫が根を食害',
      part: 'スポンジ表面・藻の発生部・根・株元',
      keywords: 'クロバネキノコバエ コバエ 小ハエ 黒いハエ 虫 幼虫 スポンジ 藻 根食害',
      relevantFamilies: ['キク科', 'アブラナ科', 'ヒユ科', 'セリ科', 'シソ科', 'バラ科', 'ナス科'],
      checks: [
        '体長2〜3mmの黒く細い小ハエが、湿ったスポンジや藻が生えた穴の周りを飛び回る・歩き回る。',
        '半透明で頭が黒い小さな幼虫（ウジ状）が湿った培地や根・茎を食害し、幼苗の萎れや根腐れを誘発する。'
      ],
      mechanism: '成虫は「湿った培地・藻類・腐敗した有機物」に好んで産卵します。室内水耕で最もよく発生するコバエ類です。',
      actions: () => [
        `最大の発生源である「藻類」を断つため、空き穴の遮光キャップ・タンク完全遮光・藻のついたスポンジ/パネル洗浄を徹底する。`,
        `「黄色粘着トラップ」をパネル面に近い低い位置へ設置して成虫を大量捕殺する。`,
        `枯れ葉・落ちた根くず・床の水たまりを徹底清掃し、産卵場所をゼロにする。`
      ],
      prevention: '「完全遮光で藻を生やさないこと」と「枯れ葉を放置しないこと」で発生を劇的に抑えられます。',
      source: '農林水産省・農業試験場 施設水耕害虫防除資料'
    },
    {
      id: 'pest_leafminer', cat: 'pest', severity: 'warn', isPestOrDisease: true,
      title: 'ハモグリバエ／エカキムシ（葉に白い蛇行線）',
      sub: '葉の内部に絵を描いたような白いクネクネした食害痕',
      part: '葉の内部（表皮の下）',
      keywords: 'ハモグリバエ エカキムシ 絵描き虫 白い線 蛇行 筋 模様 食害 バジル いちご',
      relevantFamilies: ['アブラナ科', 'シソ科', 'キク科', 'セリ科', 'バラ科', 'ナス科'],
      checks: [
        '葉の表面に、白〜淡黄色の「クネクネと蛇行した細い線状の模様」が現れる（確定サイン）。',
        '線の先端をよく見ると、葉肉の中に小さな黄色い幼虫（ウジ）が入っている。'
      ],
      mechanism: '体長2mmほどの小さなハエが葉に産卵し、孵化した幼虫が葉の内部を食べ進みます。食害痕は商品価値を大きく損ないます。',
      actions: () => [
        `幼虫が葉の中にいるうちに、白い線が入った葉を早めに摘み取って密封処分する（または線の先端の幼虫を指で潰す）。`,
        `成虫の侵入と産卵を防ぐため、0.4〜1mm防虫ネットと「黄色粘着トラップ」を設置する。`
      ],
      prevention: '初期の被害葉を放置して室内に羽化させない（次世代を作らせない）ことが最重要ポイントです。',
      source: '農林水産省・都道府県病害虫防除所 害虫図鑑'
    },
    {
      id: 'pest_dbm', cat: 'pest', severity: 'danger', isPestOrDisease: true,
      title: 'コナガ（アブラナ科の葉に窓あき・穴あき食害）',
      sub: '葉裏から透ける窓あき食害→穴あき、生長点食害で芯止まり',
      part: 'アブラナ科の葉裏・生長点（芯）',
      keywords: 'コナガ 青虫 イモムシ 幼虫 穴 穴あき 窓あき 食害 食われた 小松菜 チンゲンサイ 水菜 わさび菜',
      relevantFamilies: ['アブラナ科', 'アブラナ科他'],
      checks: [
        '小松菜・チンゲンサイ・水菜・わさび菜・ルッコラ・ケール等の「アブラナ科」に集中発生。',
        '若齢幼虫が葉裏から表皮だけ残して食べる「窓あき症状」→成長すると葉に穴が開き、生長点（芯）を食べられると芯止まりする。',
        '体長1cmほどの淡緑色の幼虫で、触ると激しくくねって糸を吐きぶら下がる。'
      ],
      mechanism: 'アブラナ科の最重要害虫で、繁殖速度が非常に速く薬剤抵抗性もつきやすいことが公的機関から警告されています。',
      actions: () => [
        `発見したら葉裏・生長点を中心に卵・幼虫・網目状の繭（サナギ）を丁寧に見つけて捕殺し、食害葉を除去する。`,
        `出入口・換気口に1mm以下の防虫ネットを張り、成虫（小さな灰褐色の蛾）の室内侵入を徹底阻止する。`,
        `施設栽培でやむを得ず薬剤を使う場合は、抵抗性対策として同一系統の連用を避け、水耕登録のあるBt菌製剤等の基準を確認する。`
      ],
      prevention: '室内水耕では防虫ネットによる物理遮断と、葉裏の定期チェックによる初期捕殺が最も確実です。',
      source: '農林水産省・各県病害虫防除所 コナガ防除指針'
    },

    // ===== 5. 環境・装置・育て方ガイド (6種) =====
    {
      id: 'env_leggy', cat: 'env', severity: 'warn',
      title: '徒長（ひょろひょろ間延び・倒れやすい）',
      sub: '茎や胚軸が細長く伸びて株が締まらない',
      part: '茎・胚軸（双葉の下）・葉柄',
      keywords: '徒長 ひょろひょろ 間延び 倒れる 細い 光不足 過密 高温 育苗',
      relevantFamilies: ['キク科', 'アブラナ科', 'セリ科', 'シソ科', 'マイクログリーン'],
      checks: [
        '発芽直後の双葉の下（胚軸）や葉柄が細長く伸び、株が横に倒れやすい。',
        'LEDまでの距離が遠すぎる、照射時間が短い、株間が過密で隣と光を奪い合っている、室温が高すぎる場合に発生。'
      ],
      mechanism: '植物は光が足りないと「光を探して上へ伸びる性質（避陰反応）」が働き、高温や過密が加わるとさらに軟弱に徒長します。',
      actions: (c) => [
        `発芽を確認したら遅れずにLEDを当て、${c.name}の推奨光量（${c.light_ppfd} PPFD / ${c.light_hours}h）を確保する。`,
        `育苗トレイはLEDから遠すぎない高さ（目安15〜20cm程度、葉焼けしない距離）に調整する。`,
        `室温 ${c.temp_growth_c}℃・水温 ${c.water_temp_c}℃ の適温帯を守り、株間（${c.spacing_cm_min}〜${c.spacing_cm_max}cm）を確保する。`,
        `育苗期は薄めのEC（${c.ec_seedling_ms} mS/cm）から始め、ゆるやかな送風で茎を丈夫にする。`
      ],
      prevention: '「発芽直後の速やかな点灯」と「最適配置シミュレーターによる株間・条間の確保」で防げます。',
      source: '農業試験場・植物工場育苗標準マニュアル'
    },
    {
      id: 'env_bolting', cat: 'env', severity: 'warn',
      title: 'とう立ち・花芽発生（茎立ち・苦味発生）',
      sub: '中心から花茎が急に伸びる・葉が硬く苦くなる',
      part: '株の中心・花茎・花穂',
      keywords: 'とう立ち 抽苔 花芽 花 茎立ち 苦い 苦味 長日 高温 ほうれん草 レタス バジル',
      relevantFamilies: ['ヒユ科', 'キク科', 'アブラナ科', 'シソ科', 'セリ科'],
      checks: [
        '葉菜の中心から太い茎（花茎）が急に上へ伸び、葉が細長く硬くなり苦味・えぐみが増す。',
        '長日性の作物（ほうれん草・ルッコラ・一部レタス等）はLED照射時間が長すぎると花芽がつきやすい。'
      ],
      mechanism: '作物の日長反応（長日性など）や高温ストレス（適温超え）によって、葉を作る栄養生長から種を作る生殖生長へ切り替わる現象です。',
      actions: (c) => [
        `${c.name}の日長特性は「${c.photoperiod_type}」、生育適温は ${c.temp_growth_c}℃（高温限界目安 ${c.temp_max_limit_c}℃）。室温・水温（${c.water_temp_c}℃）を下げる。`,
        `長日性作物の場合、LED照射時間を12〜14時間程度へ短めに管理すると抽苔を遅らせられる。`,
        `レタス・ほうれん草・小松菜等の葉菜は一度とう立ちすると戻らないため、苦味が強くなる前に早採り収穫する。`,
        `バジル・シソ・ミント等のハーブ類は、出た花穂をこまめに摘芯（摘み取り）すると脇芽が伸びて長期収穫できる。`
      ],
      prevention: '適温管理と、各作物の日長特性（特にほうれん草等の長日性）に合った照射時間設定が有効です。',
      source: '農林水産省・種苗会社 抽苔生理資料'
    },
    {
      id: 'env_height', cat: 'env', severity: 'warn',
      title: 'LED接触・葉焼け（ラック高 22cm / 25cm 限界）',
      sub: '葉先がLEDバーに近づきすぎ・光焼けで白化/褐変',
      part: '株の上部・LEDに近い葉',
      keywords: 'LED ライト 高さ 22cm 25cm 接触 当たる 葉焼け 白化 焦げ ラック',
      relevantFamilies: ['キク科', 'アブラナ科', 'シソ科', 'セリ科', 'ナス科'],
      checks: [
        'LEDバーの直下にある上位葉だけが白っぽく抜けたり茶色く焼ける（下葉は無傷）。',
        '学校のラックは1段目（噴霧式）＝22cm、2〜3段目（NFT）＝25cmが物理上限。'
      ],
      mechanism: 'LEDバーに極端に近づくと局所的な強光（光阻害）とLEDの放射熱で葉緑素が破壊され葉焼けを起こします。',
      actions: (c) => [
        `LEDバーから最低3〜5cm以上の隙間を保つよう管理する（${c.name}の標準草丈：${c.height_cm_min}〜${c.height_cm_max}cm）。`,
        `${isPinchableHerb(c) ? 'バジル・シソ・ミント等のシソ科ハーブは、茎先を摘芯（摘み取り）すると高さを抑えながら脇芽で収穫量が増やせる。' : (c.harvest_type === 'かきとり長期収穫' || c.harvest_type === '多回刈り取り' ? '外葉から順次かきとり・刈り取り収穫することで高さを抑えつつ長く収穫できる（葉物は摘芯しない）。' : '草丈がライトに届く前に少し早めに若採り収穫すると、柔らかく美味しい状態で出荷できる（葉物は摘芯しない）。')}`,
        `次回は草丈20cm以下の品種を1段目（22cm）、やや背のある品種を2〜3段目（25cm）に振り分ける。`
      ],
      prevention: '「最適配置」タブの高さ判定を事前に確認してから植え付ける段を選ぶと確実です。',
      source: '植物工場LED栽培管理基準・学校ラック実測仕様'
    },
    {
      id: 'env_germ', cat: 'env', severity: 'warn',
      title: '発芽しない・発芽が揃わない（休眠・光特性・酸欠）',
      sub: '種をまいて数日経っても芽が出ない・まばら',
      part: '種・スポンジ培地',
      keywords: '発芽 発芽しない 揃わない 種 休眠 好光性 嫌光性 水没 酸欠 育苗 レタス',
      relevantFamilies: ['キク科', 'セリ科', 'ヒユ科', 'シソ科', 'アブラナ科'],
      checks: [
        'レタス類は25℃以上の高温で「高温休眠」し発芽率が急落する。',
        '好光性種子（レタス・バジル等）を深く埋めすぎた、または嫌光性種子（ほうれん草・ネギ等）を遮光せず光に当てた。',
        '種が水に完全水没していると酸素不足で腐って発芽しない。'
      ],
      mechanism: '発芽には「適正温度」「水分」「酸素」「種固有の光条件（好光性／嫌光性）」の4条件がすべて揃う必要があります。',
      actions: (c) => [
        `${c.name}の発芽適温は ${c.temp_germination_c}℃（発芽目安：${c.days_germination}日）。温度が外れていないか確認する。`,
        `光特性は「${c.seed_light_type}」：${c.seed_light_type === '好光性' ? 'スポンジの浅い切り込みに置き、発芽時から光が届くようにする。' : c.seed_light_type === '嫌光性' ? '発芽するまでアルミホイルや遮光カバーで暗く覆う。' : '乾燥を防ぎつつ管理する。'}`,
        `水位はスポンジの底が浸かって全体が湿る程度に留め、種自体は空気に触れて呼吸できる状態にする。`,
        `古い種（開封後高温保存）は発芽率が落ちるため、種袋の有効期限も確認する。`
      ],
      prevention: '夏場のレタスは涼しい場所で発芽させる、1穴播種数（目安：' + '種袋準拠）を守る、水没させないことが鉄則です。',
      source: '農林水産省・種苗会社公式 発芽生理ガイド'
    },
    {
      id: 'env_hardware', cat: 'env', severity: 'danger',
      title: '噴霧ノズル詰まり・NFT水切れ／酸素不足',
      sub: '特定の区画だけ急に萎れる・ポンプ音や流量の異常',
      part: '噴霧ノズル・ポンプ・配管・NFT液流',
      keywords: 'ノズル 詰まり 噴霧 水切れ ポンプ 止まった 酸素 エアレーション 萎れ NFT 装置',
      relevantFamilies: ['キク科', 'アブラナ科', 'ヒユ科', 'セリ科', 'シソ科', 'バラ科', 'ナス科'],
      checks: [
        '1段目の噴霧式で一部の列だけ急に萎れる場合、塩類結晶や藻によるノズル詰まり・タイマー異常が最有力。',
        '2〜3段目のNFTで根が乾く・水が流れていない場合、ポンプ停止・バルブ閉・配管詰まり・タンク減水が原因。'
      ],
      mechanism: '噴霧式は根が空中に露出しているため、噴霧が止まると数十分〜数時間で急速に萎れます。NFTも液膜が止まると急激に乾燥・酸欠になります。',
      actions: (c) => [
        `噴霧式：蓋を少し開けて全ノズルから均一にミストが出ているか目視確認し、詰まったノズルは外して洗浄（フィルターも清掃）。`,
        `NFT：奥・手前チャンネルの両方に養液が途切れず流れているか、タンク水位とポンプ電源・バルブ開度を確認。`,
        `一時的に萎れた株は、送水再開後に直射光（LED）を少し弱めるか薄め養液（EC ${c.ec_seedling_ms} mS/cm）で回復を待つ。`
      ],
      prevention: '毎日の登校・実習開始時に「タンク水位・水流音・噴霧ミスト」の30秒点検を習慣化すると事故を防げます。',
      source: '養液栽培研究会 装置保守管理基準'
    },
    {
      id: 'env_stage_guide', cat: 'env', severity: 'ok',
      title: 'この野菜の標準管理ガイド（播種〜収穫）',
      sub: '今のステージでやるべき基本作業と適正数値',
      part: '全ステージ（播種・育苗・定植・収穫）',
      keywords: '標準 ガイド 育て方 基本 播種 育苗 定植 収穫 コツ 今やること',
      relevantFamilies: [],
      checks: [
        'トラブルが出る前に、今のステージの標準管理（温度・EC・pH・光量・収穫サイン）を確認するためのガイドです。'
      ],
      mechanism: '水耕栽培で安定した品質と収量を得るには、各ステージ（播種→育苗→定植→収穫）ごとの適正値から外さない予防管理が最も確実です。',
      actions: (c) => [
        `【播種（発芽 ${c.days_germination}日）】${c.stage_advice.sowing}（適温 ${c.temp_germination_c}℃・${c.seed_light_type}・${c.seeds_per_hole}）`,
        `【育苗（約${c.days_seedling}日）】${c.stage_advice.seedling}（育苗EC ${c.ec_seedling_ms} mS/cm・定植目安：${c.transplant_timing}）`,
        `【定植・生育（${c.days_transplant_to_harvest_min}〜${c.days_transplant_to_harvest_max}日）】${c.stage_advice.growing}（生育EC ${c.ec_growth_ms}・pH ${c.ph_range}・水温 ${c.water_temp_c}℃）`,
        `【収穫】${c.stage_advice.harvest}（収穫サイン：${c.harvest_sign}／1株目安 ${c.harvest_weight_g}g）`
      ],
      prevention: '日々のEC・pH・水温を下の「今日の養液チェック」で記録しておくと、異常の兆候にすぐ気づけます。',
      source: '農林水産省・都道府県農業試験場・種苗会社公式栽培基準'
    }
  ];

  function isCaseRelevantToCrop(item, crop) {
    if (!crop) return false;
    if (item.id === 'env_stage_guide') return false;
    if (crop.id === 'tokutei_strawberry' && item.id === 'dis_anthracnose') return true;
    if (item.id === 'dis_anthracnose' && crop.family !== 'バラ科') return false;
    if (item.id === 'pest_dbm' && !(crop.family || '').includes('アブラナ科')) return false;
    if (item.relevantFamilies && item.relevantFamilies.some(f => (crop.family || '').includes(f) || (crop.category || '').includes(f))) {
      return true;
    }
    return false;
  }

  function populateAdviceSelectors(query = null, preferredId = null) {
    const all = getAllCrops();
    document.getElementById('adviceCountBadge').textContent = `実用${all.length}品目対応`;

    const searchInput = document.getElementById('adviceCropSearchInput');
    const q = query !== null ? query : (searchInput ? searchInput.value : '');
    document.getElementById('adviceSearchClearBtn')?.classList.toggle('visible', q.trim().length > 0);

    const activeIds = [...new Set(state.batches.map(b => b.cropId))].filter(id => !!getCropById(id));
    const activeRow = document.getElementById('adviceActiveCropsRow');
    if (activeRow) {
      if (activeIds.length) {
        activeRow.innerHTML = `<span class="muted-text" style="font-size:11px; align-self:center; margin-right:2px;">栽培中から1タップ：</span>` +
          activeIds.map(id => {
            const c = getCropById(id);
            return `<button type="button" class="quick-hit-btn" data-pick-advice-crop="${c.id}">${c.name}</button>`;
          }).join('');
      } else {
        activeRow.innerHTML = '';
      }
    }

    const sel = document.getElementById('adviceCropSelect');
    const prev = preferredId || sel.value;
    const filtered = all.filter(c => matchesCropSearch(c, q));
    const filteredActive = activeIds.filter(id => filtered.some(c => c.id === id));

    let html = '';
    if (filteredActive.length) {
      html += `<optgroup label="現在学校で栽培中 (${filteredActive.length})">${filteredActive.map(id => {
        const c = getCropById(id);
        return `<option value="${c.id}">[栽培中] ${c.name}（${c.family}）</option>`;
      }).join('')}</optgroup>`;
    }
    if (filtered.length) {
      html += `<optgroup label="検索該当・登録品目 (${filtered.length}種)">${filtered.map(c => `<option value="${c.id}">${c.name}（${c.family}）</option>`).join('')}</optgroup>`;
    } else {
      html = `<option value="">一致する野菜が見つかりません</option>`;
    }
    sel.innerHTML = html;
    if (prev && filtered.some(c => c.id === prev)) {
      sel.value = prev;
    } else if (filteredActive.length) {
      sel.value = filteredActive[0];
    } else if (filtered.length) {
      sel.value = filtered[0].id;
    }

    const devSel = document.getElementById('checkDeviceSelect');
    const prevDev = devSel.value;
    devSel.innerHTML = getDevices().map(d => `<option value="${d.id}">${d.name}（${d.tank_name}）</option>`).join('');
    if (prevDev && getDevices().some(d => d.id === prevDev)) devSel.value = prevDev;

    const qDevSel = document.getElementById('quantDeviceSelect');
    if (qDevSel) {
      const prevQ = qDevSel.value;
      qDevSel.innerHTML = getDevices().map(d => `<option value="${d.id}">${d.name}（${d.tank_name}）</option>`).join('');
      if (prevQ && getDevices().some(d => d.id === prevQ)) qDevSel.value = prevQ;
    }

    renderAdviceCropSummary();
    renderQuantTankSummary();
  }

  // ---------- Quantitative Nutrient Management (簡易・量的管理法＆次回施肥予測) ----------
  const FERT_PRESETS = {
    oat_a:    { label: 'OATハウス A処方（100倍原液）', nPerMl: 26, g1Per1000mgN: 5.77, g2Per1000mgN: 3.85, unitLabel: 'A・B原液 各' },
    oat_sa:   { label: 'OATハウス SA処方（100倍原液）', nPerMl: 24, g1Per1000mgN: 5.5,  g2Per1000mgN: 4.5,  unitLabel: 'A・B原液 各' },
    hyponica: { label: 'ハイポニカ液肥（500倍標準）',  nPerMl: 50, g1Per1000mgN: null, g2Per1000mgN: null, unitLabel: 'A・B液 各' },
    custom:   { label: 'カスタム液肥',                 nPerMl: 26, g1Per1000mgN: null, g2Per1000mgN: null, unitLabel: '原液' }
  };

  // Verified stage-based nitrogen uptake (mgN / plant / day) grounded in NARO, Chiba Univ., Nagano/Ibaraki Ag. Exp. Stations
  function estimateDailyNPerPlant(crop, progressRatio) {
    if (!crop) return 15;
    const p = Math.max(0, Math.min(1.1, progressRatio));
    if (crop.id === 'fruit_micro_tomato') {
      if (p < 0.3) return 25;
      if (p < 0.65) return 60;
      return 95;
    }
    if (crop.id === 'tokutei_strawberry') {
      return p < 0.35 ? 12 : 24;
    }
    // Leafy greens / lettuces scaled by standard harvest weight (150g reference)
    const wtScale = Math.max(0.25, Math.min(1.5, avgWeightG(crop) / 150));
    let baseN = 18;
    if (p < 0.25) baseN = 8;       // 定植初期（根張り・初期生育）
    else if (p < 0.60) baseN = 20; // 生育中期（葉数増加）
    else if (p < 0.88) baseN = 32; // 肥大盛期（吸肥ピーク）
    else baseN = 18;               // 収穫直前（硝酸低減・仕上げ）
    return Math.round(baseN * wtScale * 10) / 10;
  }

  function getTankBatchesForQuant(devId) {
    const dev = getDeviceById(devId);
    const sameTankIds = getDevices().filter(d => d.tank_id === dev.tank_id).map(d => d.id);
    return state.batches.filter(b => sameTankIds.includes(b.deviceId));
  }

  function renderQuantTankSummary() {
    const devId = document.getElementById('quantDeviceSelect')?.value || getDevices()[0].id;
    const summaryEl = document.getElementById('quantTankSummary');
    if (!summaryEl) return;
    const dev = getDeviceById(devId);
    const batches = getTankBatchesForQuant(devId);
    const totalPlants = batches.reduce((s, b) => s + b.holes.length, 0);
    const today = todayISO();
    let dailyN = 0;
    for (const b of batches) {
      const c = getCropById(b.cropId);
      const span = Math.max(1, diffDays(b.transplantDate, b.harvestDate));
      const el = Math.max(0, diffDays(b.transplantDate, today));
      dailyN += b.holes.length * estimateDailyNPerPlant(c, el / span);
    }
    const prevLog = (state.quantLogs || []).find(l => l.tankId === dev.tank_id);
    summaryEl.innerHTML = `
      <div><span>対象系統</span><strong>${dev.tank_name}</strong></div>
      <div><span>稼働株数</span><strong>${totalPlants}株（${batches.length}バッチ）</strong></div>
      <div><span>推定日別N要求</span><strong>${Math.round(dailyN)} mgN/日</strong></div>
      <div><span>前回記録EC</span><strong>${prevLog ? `${prevLog.ecNow} (${formatJP(prevLog.date)})` : '未記録'}</strong></div>
    `;
  }

  function runQuantitativeCalc(shouldRecord = false) {
    const devId = document.getElementById('quantDeviceSelect')?.value || getDevices()[0].id;
    const dev = getDeviceById(devId);
    const presetKey = document.getElementById('quantFertPreset')?.value || 'oat_a';
    const preset = FERT_PRESETS[presetKey] || FERT_PRESETS.oat_a;
    const customN = parseFloat(document.getElementById('quantCustomNInput')?.value) || 26;
    const nPerMl = presetKey === 'custom' ? Math.max(1, customN) : preset.nPerMl;

    const elapsedDays = Math.max(1, parseInt(document.getElementById('quantDaysInput')?.value, 10) || 3);
    const waterL = Math.max(0, parseFloat(document.getElementById('quantWaterLInput')?.value) || 0);
    const ecNow = Math.max(0, parseFloat(document.getElementById('quantEcNowInput')?.value) || 1.4);
    const nextDays = Math.max(1, parseInt(document.getElementById('quantNextDaysInput')?.value, 10) || 3);

    const batches = getTankBatchesForQuant(devId);
    const totalPlants = batches.reduce((s, b) => s + b.holes.length, 0);
    const today = todayISO();

    // Base daily N demand today & predicted daily N demand at next fertilization (+nextDays)
    let dailyNNow = 0;
    let dailyNNext = 0;
    let optEcMinSum = 0, optEcMaxSum = 0, weightCnt = 0;
    if (batches.length > 0) {
      for (const b of batches) {
        const c = getCropById(b.cropId);
        if (!c) continue;
        const span = Math.max(1, diffDays(b.transplantDate, b.harvestDate));
        const elNow = Math.max(0, diffDays(b.transplantDate, today));
        const elNext = Math.max(0, elNow + nextDays);
        dailyNNow += b.holes.length * estimateDailyNPerPlant(c, elNow / span);
        dailyNNext += b.holes.length * estimateDailyNPerPlant(c, elNext / span);
        const [eMin, eMax] = parseRange(c.ec_growth_ms);
        optEcMinSum += eMin * b.holes.length;
        optEcMaxSum += eMax * b.holes.length;
        weightCnt += b.holes.length;
      }
    } else {
      // Fallback simulation for 10 standard leaf-lettuce plants if tank is empty
      dailyNNow = 10 * 18;
      dailyNNext = 10 * 22;
      optEcMinSum = 1.2; optEcMaxSum = 1.8; weightCnt = 1;
    }

    const optEcMin = optEcMinSum / Math.max(1, weightCnt);
    const optEcMax = optEcMaxSum / Math.max(1, weightCnt);

    // Compare against previous quantitative log for EC trend feedback (ノコギリ歯推移チェック)
    const prevLog = (state.quantLogs || []).find(l => l.tankId === dev.tank_id);
    let ecFactor = 1.0;
    let ecTrendLabel = '標準（初回基準）';
    let ecTrendBadge = 'badge-ok';
    let ecAdvice = '初回計測のため、株数と生育ステージに基づく標準必要窒素量から算出しました。記録を続けると次回からEC推移で自動補正されます。';

    if (ecNow > optEcMax + 0.3 || (prevLog && ecNow - prevLog.ecNow >= 0.25)) {
      ecFactor = 0.80;
      ecTrendLabel = 'EC上昇（養分余剰気味 → -20%補正）';
      ecTrendBadge = 'badge-warn';
      ecAdvice = prevLog
        ? `前回EC ${prevLog.ecNow} → 今回 ${ecNow}（+${(ecNow - prevLog.ecNow).toFixed(2)}）と上昇。作物の吸収より施肥がやや多いため、今回・次回は20%控えめに補正しました。`
        : `現在EC ${ecNow} が適正上限（${optEcMax.toFixed(1)}）より高めのため、塩類蓄積を防ぐ目的で20%控えめに補正しました。`;
    } else if (ecNow < optEcMin - 0.25 || (prevLog && prevLog.ecNow - ecNow >= 0.25)) {
      ecFactor = 1.15;
      ecTrendLabel = 'EC低下（吸収旺盛 → +15%増量補正）';
      ecTrendBadge = 'badge-info';
      ecAdvice = prevLog
        ? `前回EC ${prevLog.ecNow} → 今回 ${ecNow}（-${(prevLog.ecNow - ecNow).toFixed(2)}）と低下。作物の吸肥が非常に活発なため、欠乏を防ぐ目的で+15%増量補正しました。`
        : `現在EC ${ecNow} が適正下限（${optEcMin.toFixed(1)}）より低めのため、+15%増量補正しました。`;
    } else if (prevLog) {
      ecFactor = 1.0;
      ecTrendLabel = '適正なノコギリ歯推移（吸収＝供給）';
      ecTrendBadge = 'badge-ok';
      ecAdvice = `前回EC ${prevLog.ecNow} → 今回 ${ecNow} で安定推移しています。株の吸収量と施肥量がよく噛み合っています。`;
    }

    // Current recommended dose (for elapsedDays of consumption) & Next predicted dose (for nextDays)
    const nowN_mg = Math.round(dailyNNow * elapsedDays * ecFactor);
    const nowMl = Math.round((nowN_mg / nPerMl) * 10) / 10;

    const nextN_mg = Math.round(dailyNNext * nextDays * ecFactor);
    const nextMl = Math.round((nextN_mg / nPerMl) * 10) / 10;
    const nextDate = addDays(today, nextDays);

    const waterPerPlantDayMl = totalPlants > 0 && waterL > 0
      ? Math.round((waterL * 1000) / (totalPlants * elapsedDays))
      : null;

    const powderHtml = (preset.g1Per1000mgN && preset.g2Per1000mgN)
      ? `（粉体換算：1号 <strong>${((nowN_mg / 1000) * preset.g1Per1000mgN).toFixed(1)}g</strong> ＋ 2号 <strong>${((nowN_mg / 1000) * preset.g2Per1000mgN).toFixed(1)}g</strong>）`
      : '';

    const outEl = document.getElementById('quantResultOutput');
    if (outEl) {
      outEl.innerHTML = `
        <div class="proposal-box ${ecFactor < 1 ? 'warn' : ''}">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
            <strong style="font-size:13.5px;">${dev.tank_name} の量的管理 診断＆次回予測</strong>
            <span class="badge ${ecTrendBadge}">${ecTrendLabel}</span>
          </div>
          ${totalPlants === 0 ? `<div class="muted-text" style="font-size:11.5px; margin-bottom:6px;">※この系統に現在登録株がないため、標準レタス10株を仮定した参考値です。</div>` : ''}
          <div class="quant-grid">
            <div class="quant-kpi">
              <span>今回（${elapsedDays}日分）の施肥目安</span>
              <strong>${preset.unitLabel} ${nowMl} mL</strong>
              <small>必要窒素量：約 ${nowN_mg.toLocaleString()} mgN</small>
            </div>
            <div class="quant-kpi">
              <span>次回予測（${formatJP(nextDate)}・${nextDays}日後）</span>
              <strong style="color:#2B6380;">${preset.unitLabel} ${nextMl} mL</strong>
              <small>予測窒素量：約 ${nextN_mg.toLocaleString()} mgN</small>
            </div>
          </div>
          <div style="font-size:12px; display:flex; flex-direction:column; gap:5px;">
            <div><strong>EC推移フィードバック：</strong>${ecAdvice}</div>
            ${waterPerPlantDayMl !== null ? `<div><strong>実測吸水量：</strong>1株あたり <strong>約 ${waterPerPlantDayMl} mL/日</strong>（合計 ${waterL}L ÷ ${totalPlants}株 ÷ ${elapsedDays}日）— 水が減った分はまず真水で補水してから上記原液を投入してください。</div>` : `<div><strong>手順：</strong>減った分の真水をタンクへ補充してから、算出した原液（${preset.unitLabel} ${nowMl}mL）を少しずつ投入してください。</div>`}
            ${powderHtml ? `<div class="muted-text" style="font-size:11.5px;">${powderHtml}</div>` : ''}
          </div>
        </div>
      `;
    }

    if (shouldRecord) {
      state.quantLogs = state.quantLogs || [];
      state.quantLogs.unshift({
        id: 'ql_' + Date.now(),
        date: today,
        deviceId: dev.id,
        tankId: dev.tank_id,
        tankName: dev.tank_name,
        plants: totalPlants,
        elapsedDays,
        waterL,
        ecNow,
        fertLabel: preset.label,
        nowN_mg,
        nowMl,
        nextDate,
        nextN_mg,
        nextMl,
        trend: ecTrendLabel,
        by: profile.name || '担当者'
      });
      state.quantLogs = state.quantLogs.slice(0, 60);
      saveState();
      renderQuantTankSummary();
      renderQuantLogs();
      showToast(`${dev.tank_name} の量的管理施肥と次回予測（${formatJP(nextDate)}）を記録しました`);
    }
  }

  function renderQuantLogs() {
    const logs = state.quantLogs || [];
    const cntEl = document.getElementById('quantLogCount');
    const listEl = document.getElementById('quantLogList');
    if (cntEl) cntEl.textContent = `${logs.length}件`;
    if (!listEl) return;
    listEl.innerHTML = logs.length
      ? logs.slice(0, 10).map(l => `
          <div class="row-card">
            <div>
              <div style="font-weight:700; font-size:13px;">${l.tankName}（${l.plants}株）— 投入 ${l.nowMl}mL（${l.nowN_mg}mgN）</div>
              <div class="muted-text" style="font-size:11.5px;">
                EC <strong>${l.ecNow}</strong> ・ 吸水 <strong>${l.waterL}L</strong>/${l.elapsedDays}日 → 次回予測 <strong>${formatJP(l.nextDate)}：${l.nextMl}mL</strong>
              </div>
              <div class="muted-text" style="font-size:11px;">${formatFullJP(l.date)} ・ ${l.trend} ・ 記録：${l.by}</div>
            </div>
            <span class="badge badge-ok">記録済</span>
          </div>
        `).join('')
      : `<div class="empty-state">「今回の施肥を記録」を押すと、EC推移と次回予測の履歴がたまり予測精度が上がります。</div>`;
  }

  function renderAdviceCropSummary() {
    const c = getCropById(document.getElementById('adviceCropSelect')?.value);
    const bar = document.getElementById('adviceCropSummaryBar');
    if (!bar) return;
    if (!c) { bar.innerHTML = ''; return; }
    bar.innerHTML = `
      <div><span>科・分類</span><strong>${c.family || '-'}</strong></div>
      <div><span>生育期EC / pH</span><strong>${c.ec_growth_ms} / ${c.ph_range}</strong></div>
      <div><span>適温 / 適正水温</span><strong>${c.temp_growth_c}℃ / ${c.water_temp_c}℃</strong></div>
      <div><span>草丈 / 光量</span><strong>〜${c.height_cm_max}cm / ${c.light_ppfd}</strong></div>
    `;
    // Highlight active crop quick chip if selected
    document.querySelectorAll('[data-pick-advice-crop]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.pickAdviceCrop === c.id);
    });
  }

  const ADVICE_ZONES = [
    { id: 'zone_new_leaf', icon: '🌱', title: '新葉・中心', sub: '枯れ・黄化・縮れ' },
    { id: 'zone_old_leaf', icon: '🍂', title: '古い葉・下葉', sub: '黄化・フチ焼け・紫' },
    { id: 'zone_mold_pest', icon: '🔍', title: 'カビ・虫・穴', sub: '白粉・斑点・食害' },
    { id: 'zone_root_water', icon: '💧', title: '根・株元・水', sub: '根腐れ・悪臭・藻' },
    { id: 'zone_growth', icon: '📏', title: '育ち方・発芽', sub: '徒長・花芽・基本' }
  ];

  const SYMPTOM_VISUAL = {
    def_ca:          { zone: 'zone_new_leaf',  icon: '🌱', look: '新葉の先・フチが茶色く枯れた' },
    def_fe:          { zone: 'zone_new_leaf',  icon: '🌱', look: '新葉の“筋だけ緑”で間が黄色〜白い' },
    def_b:           { zone: 'zone_new_leaf',  icon: '🌱', look: '新葉が縮れて奇形・芯の伸びが止まった' },
    env_height:      { zone: 'zone_new_leaf',  icon: '💡', look: 'LED直下の葉だけ白・茶色に焼けた' },
    env_bolting:     { zone: 'zone_new_leaf',  icon: '🌼', look: '中心から太い茎・花芽が急に伸びた' },
    def_n:           { zone: 'zone_old_leaf',  icon: '🍂', look: '下葉が“丸ごと均一”に黄色くなった' },
    def_mg:          { zone: 'zone_old_leaf',  icon: '🍂', look: '下葉の“筋だけ緑”で間が黄色い' },
    def_k:           { zone: 'zone_old_leaf',  icon: '🍂', look: '下葉の“フチだけ”茶色く焼けた' },
    def_p:           { zone: 'zone_old_leaf',  icon: '🍂', look: '下葉や茎が暗緑〜紫色っぽい' },
    ex_b:            { zone: 'zone_old_leaf',  icon: '🍂', look: '下葉のフチが黄色く内側へ巻く' },
    ex_k:            { zone: 'zone_old_leaf',  icon: '🍂', look: 'チップバーンと下葉黄化が同時に続く' },
    dis_powdery:     { zone: 'zone_mold_pest', icon: '🍄', look: '葉の“表”に小麦粉みたいな白い粉' },
    dis_downy:       { zone: 'zone_mold_pest', icon: '🍄', look: '葉表に角ばった黄斑＋葉裏に白いカビ' },
    dis_botrytis:    { zone: 'zone_mold_pest', icon: '🍄', look: '弱った下葉や傷口に灰色のふわふわカビ' },
    dis_anthracnose: { zone: 'zone_mold_pest', icon: '🍓', look: 'いちごの葉柄・ランナーに黒いくぼみ斑' },
    pest_aphid:      { zone: 'zone_mold_pest', icon: '🐛', look: '新芽・葉裏に小さな虫がびっしり・ベタつく' },
    pest_mite:       { zone: 'zone_mold_pest', icon: '🕷️', look: '葉に白いカスリ斑点・極細のクモの糸' },
    pest_thrips:     { zone: 'zone_mold_pest', icon: '🐛', look: '葉や花に銀白色のカスリ傷＋黒い微小な糞' },
    pest_whitefly:   { zone: 'zone_mold_pest', icon: '🦋', look: '葉を揺らすと白い小虫がフワッと飛ぶ' },
    pest_gnat:       { zone: 'zone_mold_pest', icon: '🪰', look: 'スポンジや穴の周りを黒いコバエが飛ぶ' },
    pest_leafminer:  { zone: 'zone_mold_pest', icon: '〰️', look: '葉に絵を描いたような白いクネクネ線' },
    pest_dbm:        { zone: 'zone_mold_pest', icon: '🐛', look: 'アブラナ科の葉に透ける窓・穴あき食害' },
    dis_pythium:     { zone: 'zone_root_water',icon: '💧', look: '根が茶〜黒くぬめり・日中に株が萎れる' },
    dis_softrot:     { zone: 'zone_root_water',icon: '💧', look: '株元がドロドロ溶けて強い悪臭がする' },
    dis_algae:       { zone: 'zone_root_water',icon: '🟢', look: 'スポンジや穴・タンクが緑〜茶色にぬめる' },
    ex_ec:           { zone: 'zone_root_water',icon: '💧', look: '水はあるのに萎れる・葉が濃緑すぎる' },
    ph_lock:         { zone: 'zone_root_water',icon: '🧪', look: '肥料はあるのに欠乏症が出る（pH異常）' },
    env_hardware:    { zone: 'zone_root_water',icon: '⚙️', look: '一部の区画だけ急に萎れる・水や霧が出ない' },
    env_leggy:       { zone: 'zone_growth',    icon: '📏', look: '茎がひょろひょろ間延びして倒れやすい' },
    ex_n:            { zone: 'zone_growth',    icon: '📏', look: '葉が暗緑色で柔らかく茂りすぎる' },
    env_germ:        { zone: 'zone_growth',    icon: '🌰', look: '種をまいたのに発芽しない・揃わない' },
    env_stage_guide: { zone: 'zone_growth',    icon: '📘', look: 'この野菜の基本の育て方（播種〜収穫）' }
  };

  function renderSymptomGrid(shouldScrollToAnswer = false) {
    const c = getCropById(document.getElementById('adviceCropSelect')?.value || BASE_CROPS[0].id);
    const rawSymQ = (document.getElementById('adviceSymptomSearchInput')?.value || '').trim();
    document.getElementById('adviceSymptomClearBtn')?.classList.toggle('visible', rawSymQ.length > 0);
    const tokens = rawSymQ ? rawSymQ.split(/\s+/).map(normalizeJa).filter(Boolean) : [];

    // 5 Big Visual Body-Part Zone Buttons
    const zoneGridEl = document.getElementById('adviceZoneGrid');
    if (zoneGridEl) {
      zoneGridEl.innerHTML = ADVICE_ZONES.map(z => {
        const active = !tokens.length && adviceCategory === z.id;
        return `
          <button type="button" class="zone-btn ${active ? 'active' : ''}" data-advice-cat="${z.id}">
            <span class="zone-btn-icon">${z.icon}</span>
            <span class="zone-btn-title">${z.title}</span>
            <span class="zone-btn-sub">${z.sub}</span>
          </button>
        `;
      }).join('');
    }

    // Secondary filter chips (priority / all / quick categories)
    const priorityCount = DIAGNOSIS_CASES.filter(d => isCaseRelevantToCrop(d, c)).length;
    const catChipsEl = document.getElementById('adviceCategoryChips');
    if (catChipsEl) {
      const extraChips = [
        { id: 'priority', label: `⚠️ ${c ? c.name.slice(0, 8) : 'この野菜'}で要注意 (${priorityCount})` },
        { id: 'all', label: `すべて一覧 (${DIAGNOSIS_CASES.length})` },
        { id: 'deficiency', label: '欠乏症(7)' },
        { id: 'excess', label: '過剰・EC/pH(5)' },
        { id: 'disease', label: '病害・藻(7)' },
        { id: 'pest', label: '害虫(7)' }
      ];
      catChipsEl.innerHTML = extraChips.map(cat =>
        `<button type="button" class="filter-chip ${!tokens.length && adviceCategory === cat.id ? 'active' : ''}" data-advice-cat="${cat.id}">${cat.label}</button>`
      ).join('');
    }

    let list = DIAGNOSIS_CASES.filter(d => {
      const vis = SYMPTOM_VISUAL[d.id] || { zone: 'zone_growth', icon: '•', look: d.title };
      if (tokens.length) {
        const hay = normalizeJa(`${vis.look} ${d.title} ${d.sub} ${d.part} ${d.keywords} ${d.mechanism} ${d.checks.join(' ')}`);
        return tokens.every(tok => hay.includes(tok));
      }
      if (adviceCategory.startsWith('zone_')) return vis.zone === adviceCategory;
      if (adviceCategory === 'priority') return isCaseRelevantToCrop(d, c);
      if (adviceCategory !== 'all') return d.cat === adviceCategory;
      return true;
    });

    if (c) {
      list = [...list].sort((a, b) => (isCaseRelevantToCrop(b, c) ? 1 : 0) - (isCaseRelevantToCrop(a, c) ? 1 : 0));
    }

    const countBadge = document.getElementById('adviceSymptomCountBadge');
    if (countBadge) countBadge.textContent = `${list.length}項目表示`;

    if (list.length && !list.some(d => d.id === selectedSymptom)) {
      selectedSymptom = list[0].id;
    }

    const grid = document.getElementById('symptomGrid');
    if (!list.length) {
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">「${rawSymQ}」に一致する症状が見つかりませんでした。「黄色」「白い」「枯れ」「虫」「根」など短い言葉で試してみてください。</div>`;
      document.getElementById('adviceOutput').innerHTML = '';
      return;
    }

    grid.innerHTML = list.map(d => {
      const vis = SYMPTOM_VISUAL[d.id] || { icon: '•', look: d.title };
      const rel = isCaseRelevantToCrop(d, c);
      return `
        <button type="button" class="symptom-btn ${selectedSymptom === d.id ? 'active' : ''}" data-symptom="${d.id}">
          <div class="symptom-btn-meta">
            <span class="sym-tag ${d.cat}">${CAT_LABELS[d.cat] || ''}</span>
            ${rel ? `<span class="sym-tag priority">この野菜で要注意</span>` : ''}
          </div>
          <span class="symptom-look-title">${vis.icon} ${vis.look}</span>
          <span class="symptom-diag-sub">診断名：${d.title}</span>
        </button>
      `;
    }).join('');

    renderAdviceCropSummary();
    renderAdviceOutput();
    if (shouldScrollToAnswer) {
      document.getElementById('adviceOutput')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function renderAdviceOutput() {
    const c = getCropById(document.getElementById('adviceCropSelect')?.value || BASE_CROPS[0].id);
    const d = DIAGNOSIS_CASES.find(x => x.id === selectedSymptom) || DIAGNOSIS_CASES[0];
    if (!c || !d) return;

    const rel = isCaseRelevantToCrop(d, c);
    const sevClass = d.severity === 'danger' ? 'danger' : d.severity === 'warn' ? 'warn' : '';
    const sevBadge = d.severity === 'danger'
      ? '<span class="badge badge-danger">早急に対処</span>'
      : d.severity === 'warn'
        ? '<span class="badge badge-warn">要確認・調整</span>'
        : '<span class="badge badge-ok">標準ガイド</span>';

    const steps = typeof d.actions === 'function' ? d.actions(c) : d.actions;

    document.getElementById('adviceOutput').innerHTML = `
      <div class="advice-diagnosis-card ${sevClass}">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
          <div>
            <div style="display:flex; gap:5px; flex-wrap:wrap; margin-bottom:5px;">
              <span class="badge badge-neutral">${CAT_LABELS[d.cat]}</span>
              ${sevBadge}
              ${rel ? `<span class="badge badge-warn">${c.name}（${c.family}）で起こりやすい</span>` : ''}
            </div>
            <div style="font-weight:700; font-size:15px; color:var(--ink); line-height:1.35;">
              ${c.name}：${d.title}
            </div>
            <div class="muted-text" style="font-size:11.5px; margin-top:2px;">
              主な発生部位：<strong>${d.part}</strong>
            </div>
          </div>
        </div>

        <div class="advice-section-box">
          <div class="advice-section-title">1. 確実な見分け方チェック</div>
          <ul>${d.checks.map(ch => `<li>${ch}</li>`).join('')}</ul>
        </div>

        <div class="advice-section-box">
          <div class="advice-section-title">2. 発生する確実な原因（メカニズム）</div>
          <div>${d.mechanism}</div>
        </div>

        <div class="advice-section-box">
          <div class="advice-section-title accent">3. ${c.name} の今すぐやる対処手順</div>
          <ol>${steps.map(s => `<li>${s}</li>`).join('')}</ol>
        </div>

        <div class="advice-section-box">
          <div class="advice-section-title">4. 再発を防ぐ予防策 ＆ ${c.name}固有メモ</div>
          <div style="margin-bottom:6px;"><strong>予防：</strong>${d.prevention}</div>
          <div class="muted-text" style="font-size:12px; border-top:1px solid var(--bg-subtle); padding-top:6px;">
            <strong>${c.name}のよくある注意点：</strong>${c.common_issues}<br>
            <strong>栽培のコツ：</strong>${c.cultivation_tips}
          </div>
        </div>

        ${d.isPestOrDisease ? `<div class="advice-legal-note">${HYDROPONIC_PESTICIDE_NOTE}</div>` : ''}
        <div class="advice-source-line">根拠基準：${d.source}</div>
      </div>
    `;
  }

  function runNutrientCheck(shouldRecord = false) {
    const devId = document.getElementById('checkDeviceSelect').value;
    const ec = parseFloat(document.getElementById('checkEcInput').value);
    const ph = parseFloat(document.getElementById('checkPhInput').value);
    const wt = parseFloat(document.getElementById('checkWaterTempInput').value);
    const dev = getDeviceById(devId);
    const devBatches = state.batches.filter(b => b.deviceId === devId);
    const targetCrops = devBatches.length
      ? [...new Set(devBatches.map(b => b.cropId))].map(id => getCropById(id)).filter(Boolean)
      : [BASE_CROPS[0]];

    const ecMins = targetCrops.map(c => parseRange(c.ec_growth_ms)[0]);
    const ecMaxs = targetCrops.map(c => parseRange(c.ec_growth_ms)[1]);
    const phMins = targetCrops.map(c => parseRange(c.ph_range)[0]);
    const phMaxs = targetCrops.map(c => parseRange(c.ph_range)[1]);
    const wtMins = targetCrops.map(c => parseRange(c.water_temp_c)[0]);
    const wtMaxs = targetCrops.map(c => parseRange(c.water_temp_c)[1]);

    let optEcMin = Math.max(...ecMins), optEcMax = Math.min(...ecMaxs);
    if (optEcMin > optEcMax) { optEcMin = Math.round((ecMins.reduce((a, b) => a + b, 0) / ecMins.length) * 10) / 10; optEcMax = Math.round((ecMaxs.reduce((a, b) => a + b, 0) / ecMaxs.length) * 10) / 10; }
    let optPhMin = Math.max(...phMins), optPhMax = Math.min(...phMaxs);
    if (optPhMin > optPhMax) { optPhMin = Math.round((phMins.reduce((a, b) => a + b, 0) / phMins.length) * 10) / 10; optPhMax = Math.round((phMaxs.reduce((a, b) => a + b, 0) / phMaxs.length) * 10) / 10; }
    let optWtMin = Math.max(...wtMins), optWtMax = Math.min(...wtMaxs);
    if (optWtMin > optWtMax) { optWtMin = Math.round(wtMins.reduce((a, b) => a + b, 0) / wtMins.length); optWtMax = Math.round(wtMaxs.reduce((a, b) => a + b, 0) / wtMaxs.length); }

    const checks = [];
    if (ec < optEcMin) checks.push({ st: 'warn', label: 'EC低め', msg: `現在 ${ec}（目安 ${optEcMin}〜${optEcMax}）。液肥原液を少しずつ追加してください。` });
    else if (ec > optEcMax) checks.push({ st: 'danger', label: 'EC高め', msg: `現在 ${ec}（目安 ${optEcMin}〜${optEcMax}）。真水を足して薄めてください。` });
    else checks.push({ st: 'ok', label: 'EC適正', msg: `現在 ${ec} mS/cm（目安 ${optEcMin}〜${optEcMax} で良好）。` });

    if (ph < optPhMin) checks.push({ st: 'warn', label: 'pH酸性寄り', msg: `現在 ${ph}（目安 ${optPhMin}〜${optPhMax}）。pHアップ剤または水道水補充で調整。` });
    else if (ph > optPhMax) checks.push({ st: 'warn', label: 'pHアルカリ寄り', msg: `現在 ${ph}（目安 ${optPhMin}〜${optPhMax}）。pHダウン剤で下げてください。` });
    else checks.push({ st: 'ok', label: 'pH適正', msg: `現在 pH ${ph}（目安 ${optPhMin}〜${optPhMax} で良好）。` });

    if (wt > optWtMax + 2) checks.push({ st: 'danger', label: '水温高め', msg: `現在 ${wt}℃（目安 ${optWtMin}〜${optWtMax}℃）。タンク遮光・冷却を検討してください。` });
    else if (wt < optWtMin - 2) checks.push({ st: 'warn', label: '水温低め', msg: `現在 ${wt}℃（目安 ${optWtMin}〜${optWtMax}℃）。保温を意識してください。` });
    else checks.push({ st: 'ok', label: '水温適正', msg: `現在 ${wt}℃（目安 ${optWtMin}〜${optWtMax}℃ で良好）。` });

    const anyDanger = checks.some(x => x.st === 'danger');
    const anyWarn = checks.some(x => x.st === 'warn');
    const statusText = anyDanger ? '要調整' : anyWarn ? '注意' : '良好';

    document.getElementById('nutrientCheckOutput').innerHTML = `
      <div class="proposal-box ${anyDanger ? 'danger' : anyWarn ? 'warn' : ''}">
        <div style="font-weight:700; font-size:13.5px; margin-bottom:6px;">
          ${dev.short_name}（${dev.tank_name}）の診断：${statusText}
        </div>
        <div class="check-list">
          ${checks.map(ch => `<div class="check-row"><span class="badge ${ch.st === 'ok' ? 'badge-ok' : ch.st === 'warn' ? 'badge-warn' : 'badge-danger'}">${ch.label}</span><span>${ch.msg}</span></div>`).join('')}
        </div>
      </div>
    `;

    if (shouldRecord) {
      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      state.nutrientLogs.unshift({
        id: 'nl_' + Date.now(),
        date: todayISO(),
        time: timeStr,
        deviceId: dev.id,
        deviceName: dev.name,
        tankName: dev.tank_name,
        ec, ph, waterTemp: wt,
        status: statusText,
        by: profile.name || '担当者'
      });
      state.nutrientLogs = state.nutrientLogs.slice(0, 60);
      saveState();
      renderNutrientLogs();
      showToast(`${dev.short_name} の養液点検を記録しました`);
    }
  }

  function renderNutrientLogs() {
    const logs = state.nutrientLogs || [];
    document.getElementById('nutrientLogCount').textContent = `${logs.length}件`;
    document.getElementById('nutrientLogList').innerHTML = logs.length
      ? logs.slice(0, 12).map(l => `
          <div class="row-card">
            <div>
              <div style="font-weight:700; font-size:13px;">${l.tankName || l.deviceName}</div>
              <div class="muted-text" style="font-size:12px;">
                EC <strong>${l.ec}</strong> ・ pH <strong>${l.ph}</strong> ・ 水温 <strong>${l.waterTemp}℃</strong>
              </div>
              <div class="muted-text" style="font-size:11px;">${formatFullJP(l.date)} ${l.time || ''} ・ 記録：${l.by}</div>
            </div>
            <span class="badge ${l.status === '良好' ? 'badge-ok' : l.status === '注意' ? 'badge-warn' : 'badge-danger'}">${l.status}</span>
          </div>
        `).join('')
      : `<div class="empty-state">「診断して記録する」を押すと、ここに日々のEC・pH・水温ログが蓄積されます。</div>`;
  }

  // ---------- Modals: Empty Hole / Batch / Device / Custom Crop / Cloud Settings ----------
  function openEmptyHolePlantModal(row, col) {
    const dev = getDeviceById(state.activeDeviceId);
    const pos = holePositionCm(dev, row, col);
    const viable = getAllCrops().filter(c => evaluateDeviceCompatibility(dev, c).suitStatus === 'ok');

    openModal(`${dev.short_name} ・ 座標 ${holeCoordLabel(row, col)}`, 'この空き穴に1株登録する', `
      <p class="muted-text" style="margin-top:0;">位置：左端約 ${pos.x.toFixed(1)}cm、手前約 ${pos.y.toFixed(1)}cm（ライト高 ${dev.height_limit_cm}cm）</p>
      <div class="form-grid">
        <div class="field full"><label>作物</label>
          <select class="select" id="singleHoleCrop">${viable.map(c => `<option value="${c.id}">${c.name}（〜${c.height_cm_max}cm）</option>`).join('')}</select>
        </div>
        <div class="field"><label>担当者</label><input class="input" id="singleHoleGrower" value="${document.getElementById('layoutGrowerInput').value || profile.name || '担当者'}"></div>
        <div class="field"><label>基準日</label><select class="select" id="singleHoleDateType"><option value="sow">播種日（育苗移植・定植を自動計算）</option><option value="transplant">定植日</option></select></div>
        <div class="field full"><label>日付</label><input class="input" id="singleHoleDate" type="date" value="${todayISO()}"></div>
      </div>
      <button class="btn btn-primary btn-block" style="margin-top:14px;" id="confirmSingleHoleBtn">この穴（${holeCoordLabel(row, col)}）に植える</button>
    `);

    document.getElementById('confirmSingleHoleBtn').addEventListener('click', () => {
      const crop = getCropById(document.getElementById('singleHoleCrop').value);
      const grower = (document.getElementById('singleHoleGrower').value || '担当者').trim();
      const sched = calculateSchedule(crop, document.getElementById('singleHoleDate').value || todayISO(), document.getElementById('singleHoleDateType').value);
      state.batches.push({
        id: 'batch_' + Date.now(), deviceId: dev.id, cropId: crop.id, grower,
        color: BATCH_COLORS[state.batches.length % BATCH_COLORS.length], ...sched, holes: [{ row, col }]
      });
      saveState(); closeModal(); renderAll();
      showToast(`${holeCoordLabel(row, col)} に ${crop.name} を登録しました`);
    });
  }

  function openBatchModal(batchId, focusHole = null) {
    const b = state.batches.find(x => x.id === batchId);
    if (!b) return;
    const crop = getCropById(b.cropId);
    const dev = getDeviceById(b.deviceId);
    if (!crop || !dev) return;
    const stage = getBatchStage(b);
    const estG = b.holes.length * avgWeightG(crop);

    openModal(dev.name, crop.name, `
      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">
        <span class="badge ${stage.badgeClass}">${stage.label}（${stage.detail}）</span>
        <span class="badge badge-neutral">担当：${b.grower}</span>
        <span class="badge badge-neutral">${dev.short_name} ・ ${b.holes.length}株</span>
        ${focusHole ? `<span class="badge badge-info">選択穴：${holeCoordLabel(focusHole.row, focusHole.col)}</span>` : ''}
      </div>
      <div class="detail-grid">
        <div class="detail-cell"><span>①播種日（播種箱）</span><strong>${formatFullJP(b.sowDate)}</strong></div>
        <div class="detail-cell"><span>②育苗移植（育苗箱へ）</span><strong style="color:#2B6380;">${getNurseryTransplantDays(crop) > 0 ? `${formatFullJP(b.seedlingStart)}（播種+${getNurseryTransplantDays(crop)}日）` : '直まき・移植不要'}</strong></div>
        <div class="detail-cell"><span>③定植日（パネルへ）</span><strong>${formatFullJP(b.transplantDate)}（播種+${crop.days_seedling || 0}日）</strong></div>
        <div class="detail-cell"><span>④収穫予定日</span><strong style="color:var(--brand);">${formatFullJP(b.harvestDate)}</strong></div>
        <div class="detail-cell"><span>見込収量</span><strong>約${estG.toLocaleString()}g（${b.holes.length}株）</strong></div>
        <div class="detail-cell"><span>適正EC / pH</span><strong>${crop.ec_growth_ms} / ${crop.ph_range}</strong></div>
      </div>
      <div class="proposal-box" style="margin:10px 0;">
        <div style="font-size:12px; font-weight:700; color:var(--brand); margin-bottom:4px;">今のステージのアドバイス</div>
        <div style="font-size:12.5px;">${crop.stage_advice[stage.key] || crop.stage_advice.growing}</div>
      </div>
      <div class="muted-text" style="font-size:12px; margin-bottom:12px;"><strong>配置穴：</strong>${b.holes.map(h => holeCoordLabel(h.row, h.col)).join(', ')}</div>
      <div style="display:flex; flex-direction:column; gap:8px;">
        <button class="btn btn-soft btn-block" data-locate-batch="${b.id}">パネル上で位置を光らせて見る</button>
        ${canModifyBatch(b) ? `
          <button class="btn btn-primary btn-block" data-harvest-batch="${b.id}">このバッチ全${b.holes.length}株を収穫完了・次サイクルへ</button>
          ${focusHole && b.holes.length > 1 ? `<button class="btn btn-soft btn-block" id="removeSingleHoleBtn">この1穴（${holeCoordLabel(focusHole.row, focusHole.col)}）だけ収穫して空ける</button>` : ''}
          <div style="display:flex; gap:8px;">
            <button class="btn btn-secondary btn-block" data-open-crop-from-modal="${crop.id}">作物図鑑</button>
            <button class="btn btn-danger-soft btn-block" data-delete-batch="${b.id}">削除</button>
          </div>
        ` : `
          <div class="lock-notice">🔒 ${b.grower} さんの栽培データです（収穫完了・削除は本人または管理者のみ操作できます）</div>
          <button class="btn btn-secondary btn-block" data-open-crop-from-modal="${crop.id}">作物図鑑を見る</button>
        `}
      </div>
    `);

    document.getElementById('removeSingleHoleBtn')?.addEventListener('click', () => {
      if (!canModifyBatch(b)) { showToast('本人または管理者のみ操作できます'); return; }
      b.holes = b.holes.filter(h => !(h.row === focusHole.row && h.col === focusHole.col));
      state.harvestHistory.unshift({
        id: 'hh_' + Date.now(), date: todayISO(), cropName: crop.name, count: 1,
        estWeightG: avgWeightG(crop), grower: b.grower, deviceName: dev.name
      });
      if (b.holes.length === 0) state.batches = state.batches.filter(x => x.id !== b.id);
      saveState(); closeModal(); renderAll();
      showToast(`${holeCoordLabel(focusHole.row, focusHole.col)} を収穫記録しました`);
    });
  }

  function completeHarvestBatch(batchId) {
    const idx = state.batches.findIndex(b => b.id === batchId);
    if (idx < 0) return;
    const b = state.batches[idx];
    if (!canModifyBatch(b)) { showToast(`${b.grower} さんの栽培データは本人または管理者のみ収穫完了できます`); return; }
    const crop = getCropById(b.cropId);
    const dev = getDeviceById(b.deviceId);
    const freedCount = b.holes.length;
    const nextSched = calculateSchedule(crop, addDays(todayISO(), 1), 'sow');

    state.harvestHistory.unshift({
      id: 'hh_' + Date.now(),
      date: todayISO(),
      cropName: crop.name,
      count: freedCount,
      estWeightG: freedCount * avgWeightG(crop),
      grower: b.grower,
      deviceName: dev.name
    });
    state.harvestHistory = state.harvestHistory.slice(0, 100);
    state.batches.splice(idx, 1);
    saveState();
    renderAll();

    openModal('HARVEST COMPLETED', '収穫完了 ＆ 次サイクル案内', `
      <p style="margin-top:0; font-size:13.5px;"><strong>${crop.name}（${freedCount}株・${b.grower}）</strong> を収穫実績に記録し、${dev.short_name} の ${freedCount}穴を空けました！</p>
      <div class="proposal-box">
        <div style="font-weight:700; color:var(--brand); margin-bottom:6px;">次のサイクル日程（明日播種する場合）</div>
        <div class="detail-grid">
          <div class="detail-cell"><span>次回 ①播種日</span><strong>${formatJP(nextSched.sowDate)}</strong></div>
          <div class="detail-cell"><span>次回 ②育苗移植</span><strong style="color:#2B6380;">${formatJP(nextSched.seedlingStart)}</strong></div>
          <div class="detail-cell"><span>次回 ③定植予定</span><strong>${formatJP(nextSched.transplantDate)}</strong></div>
          <div class="detail-cell"><span>次回 ④収穫予定</span><strong style="color:var(--brand);">${formatJP(nextSched.harvestDate)}</strong></div>
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:14px;">
        <button class="btn btn-primary btn-block" data-try-crop-modal="${crop.id}">同じ作物で次の配置を組む</button>
        <button class="btn btn-secondary" id="closeAfterHarvestBtn">閉じる</button>
      </div>
    `);
  }

  function openDeviceEditorModal(editDev = null) {
    const isEdit = !!editDev;
    const d = editDev || {
      id: 'dev_' + Date.now(), tier: getDevices().length + 1, tier_label: `${getDevices().length + 1}段目`,
      name: '追加NFTパネル', short_name: 'NFT追加', type: 'nft', rows: 2, cols: 11,
      width_cm: 87, depth_cm: 29.8, height_limit_cm: 25, tank_id: 'tank_nft_a', tank_name: 'NFTタンク 系統A（2段目）'
    };

    openModal('DEVICE SETTINGS', isEdit ? '装置・系統を編集' : '新しい段・装置を追加', `
      ${!isEdit ? `<div style="display:flex; gap:6px; margin-bottom:12px;">
        <button class="btn btn-soft btn-sm" id="presetAeroBtn">噴霧式 8×16（高22cm）</button>
        <button class="btn btn-soft btn-sm" id="presetNftBtn">NFT 2×11（高25cm）</button>
      </div>` : ''}
      <div class="form-grid">
        <div class="field full"><label>装置名</label><input class="input" id="devName" value="${d.name}"></div>
        <div class="field"><label>短縮名</label><input class="input" id="devShort" value="${d.short_name}"></div>
        <div class="field"><label>方式</label>
          <select class="select" id="devType">
            <option value="aeroponic" ${d.type === 'aeroponic' ? 'selected' : ''}>噴霧式</option>
            <option value="nft" ${d.type === 'nft' ? 'selected' : ''}>NFT</option>
          </select>
        </div>
        <div class="field"><label>縦穴数</label><input class="input" id="devRows" type="number" min="1" max="20" value="${d.rows}"></div>
        <div class="field"><label>横穴数</label><input class="input" id="devCols" type="number" min="1" max="30" value="${d.cols}"></div>
        <div class="field"><label>横幅(cm)</label><input class="input" id="devW" type="number" step="0.5" value="${d.width_cm}"></div>
        <div class="field"><label>奥行き(cm)</label><input class="input" id="devD" type="number" step="0.5" value="${d.depth_cm}"></div>
        <div class="field"><label>ライト高(cm)</label><input class="input" id="devH" type="number" step="0.5" value="${d.height_limit_cm}"></div>
        <div class="field"><label>タンク系統名</label><input class="input" id="devTank" value="${d.tank_name || ''}"></div>
      </div>
      <div style="display:flex; flex-direction:column; gap:8px; margin-top:14px;">
        <button class="btn btn-primary btn-block" id="saveDeviceBtn">${isEdit ? '変更を保存' : '追加する'}</button>
        ${isEdit && getDevices().length > 1 ? `<button class="btn btn-danger-soft btn-block" id="deleteDeviceBtn">この装置を削除</button>` : ''}
      </div>
    `);

    document.getElementById('presetAeroBtn')?.addEventListener('click', () => {
      document.getElementById('devName').value = '噴霧式栽培装置（追加）';
      document.getElementById('devShort').value = '噴霧式追加';
      document.getElementById('devType').value = 'aeroponic';
      document.getElementById('devRows').value = 8; document.getElementById('devCols').value = 16;
      document.getElementById('devW').value = 100; document.getElementById('devD').value = 52.5;
      document.getElementById('devH').value = 22; document.getElementById('devTank').value = '噴霧式タンク';
    });
    document.getElementById('presetNftBtn')?.addEventListener('click', () => {
      document.getElementById('devName').value = 'NFT栽培装置（奥22＋手前22）';
      document.getElementById('devShort').value = 'NFT追加';
      document.getElementById('devType').value = 'nft';
      document.getElementById('devRows').value = 4; document.getElementById('devCols').value = 11;
      document.getElementById('devW').value = 87; document.getElementById('devD').value = 60;
      document.getElementById('devH').value = 25; document.getElementById('devTank').value = 'NFT 左のタンク（系統A）';
    });

    document.getElementById('saveDeviceBtn').addEventListener('click', () => {
      const tp = document.getElementById('devType').value;
      const tankName = document.getElementById('devTank').value.trim() || 'タンク';
      const updated = recomputeDevicePitch({
        ...d,
        name: document.getElementById('devName').value.trim() || '栽培装置',
        short_name: document.getElementById('devShort').value.trim() || '装置',
        type: tp,
        rows: Number(document.getElementById('devRows').value),
        cols: Number(document.getElementById('devCols').value),
        width_cm: Number(document.getElementById('devW').value),
        depth_cm: Number(document.getElementById('devD').value),
        height_limit_cm: Number(document.getElementById('devH').value),
        tank_name: tankName,
        tank_id: 'tank_' + tankName,
        margin_x_cm: tp === 'nft' ? 4.0 : 2.5,
        margin_y_cm: tp === 'nft' ? 7.55 : 2.75
      });
      if (isEdit) {
        state.devices = state.devices.map(x => x.id === updated.id ? updated : x);
        state.batches.forEach(b => { if (b.deviceId === updated.id) b.holes = b.holes.filter(h => h.row < updated.rows && h.col < updated.cols); });
        state.batches = state.batches.filter(b => b.holes.length > 0);
      } else {
        state.devices.push(updated);
        state.activeDeviceId = updated.id;
      }
      currentProposal = null; saveState(); closeModal(); renderAll();
      showToast(isEdit ? '装置設定を更新しました' : `${updated.short_name} を追加しました`);
    });

    document.getElementById('deleteDeviceBtn')?.addEventListener('click', () => {
      state.devices = state.devices.filter(x => x.id !== d.id);
      state.batches = state.batches.filter(b => b.deviceId !== d.id);
      state.activeDeviceId = state.devices[0].id;
      currentProposal = null; saveState(); closeModal(); renderAll();
      showToast('装置を削除しました');
    });
  }

  function openAddCustomCropModal() {
    openModal('CUSTOM VARIETY', '学校の種袋・オリジナル品種を追加', `
      <div class="form-grid">
        <div class="field full"><label>品目・品種名（必須）</label><input class="input" id="ccName" placeholder="例：フリルレタス（〇〇種苗）"></div>
        <div class="field"><label>カテゴリ</label>
          <select class="select" id="ccCat">
            <option value="レタス類（系統・主要品種）">レタス類</option>
            <option value="葉菜類（西洋・中国・その他）">葉菜類</option>
            <option value="ハーブ類">ハーブ類</option>
            <option value="マイクログリーン・スプラウト">マイクログリーン</option>
          </select>
        </div>
        <div class="field"><label>タンクグループ</label>
          <select class="select" id="ccTank">
            <option value="G1_葉菜標準">G1 標準葉菜・レタス</option>
            <option value="G2_葉菜高pH">G2 葉菜高pH（ほうれん草等）</option>
            <option value="G4_高温ハーブ葉菜">G4 高温ハーブ</option>
            <option value="G5_低EC高酸素">G5 低EC（いちご・ハーブ）</option>
            <option value="G7_マイクログリーン">G7 マイクログリーン</option>
          </select>
        </div>
        <div class="field"><label>草丈最大(cm)</label><input class="input" id="ccHMax" type="number" value="20"></div>
        <div class="field"><label>必要株間(cm)</label><input class="input" id="ccSpace" type="number" value="15"></div>
        <div class="field"><label>育苗日数(日)</label><input class="input" id="ccSeedDays" type="number" value="18"></div>
        <div class="field"><label>定植〜収穫(日)</label><input class="input" id="ccGrowDays" type="number" value="32"></div>
        <div class="field"><label>適正EC</label><input class="input" id="ccEc" value="1.2-1.8"></div>
        <div class="field"><label>適正pH</label><input class="input" id="ccPh" value="5.5-6.5"></div>
        <div class="field full"><label>栽培メモ</label><input class="input" id="ccTips" placeholder="種袋の特徴やメモ"></div>
      </div>
      <button class="btn btn-primary btn-block" style="margin-top:14px;" id="saveCustomCropBtn">この品種を登録</button>
    `);

    document.getElementById('saveCustomCropBtn').addEventListener('click', () => {
      const name = document.getElementById('ccName').value.trim();
      if (!name) { showToast('品種名を入力してください'); return; }
      const hMax = Math.max(5, Number(document.getElementById('ccHMax').value) || 20);
      const sp = Math.max(3, Number(document.getElementById('ccSpace').value) || 15);
      const sd = Math.max(0, Number(document.getElementById('ccSeedDays').value) || 16);
      const gd = Math.max(5, Number(document.getElementById('ccGrowDays').value) || 30);
      const ec = document.getElementById('ccEc').value.trim() || '1.2-1.8';
      const ph = document.getElementById('ccPh').value.trim() || '5.5-6.5';
      const tips = document.getElementById('ccTips').value.trim() || '学校登録のオリジナル品種';
      state.customCrops.unshift({
        id: 'custom_' + Date.now(), isCustom: true, name, kana: name,
        category: document.getElementById('ccCat').value, sub_type: '学校追加品種', official_class: '学校オリジナル登録',
        family: '-', seed_maker_examples: '学校購入種袋', nft_suitability: '◎', aeroponic_suitability: '◎',
        is_hydroponic_recommended: true, height_cm_min: Math.max(4, hMax - 6), height_cm_max: hMax,
        spacing_cm_min: sp, spacing_cm_max: sp + 4, canopy_diameter_cm: sp + 4, days_germination: '2-5',
        days_seedling: sd, days_transplant_to_harvest_min: Math.max(5, gd - 4), days_transplant_to_harvest_max: gd + 4,
        days_total_min: sd + Math.max(5, gd - 4), days_total_max: sd + gd + 4, harvest_type: '一斉収穫',
        temp_germination_c: '15-22', temp_growth_c: '15-22', water_temp_c: '18-21', ec_seedling_ms: '0.8-1.0',
        ec_growth_ms: ec, ph_range: ph, light_ppfd: '180-250', light_hours: 16, seed_light_type: '好光性',
        system_notes: '学校追加品種。NFT・噴霧式対応。', cultivation_tips: tips, common_issues: 'チップバーン・徒長・高水温に注意',
        stage_advice: { sowing: '15〜22℃で発芽管理。', seedling: `育苗約${sd}日。`, growing: `EC ${ec}・pH ${ph}で管理。`, harvest: `定植後約${gd}日が目安。` },
        tank_group: document.getElementById('ccTank').value, root_type: '浅根', sowing_season: '室内周年',
        seeds_per_hole: '1〜2粒/穴', transplant_timing: `本葉2〜3枚（約${sd}日）`, harvest_weight_g: '100-160',
        harvest_sign: `草丈約${hMax}cm前後で収穫`, temp_min_limit_c: 8, temp_max_limit_c: 28,
        photoperiod_type: '中性', humidity_pct: '55-70', storage_and_shelf_life: '冷蔵5〜10日', nutrition_and_sales_tip: tips
      });
      saveState(); closeModal(); renderAll();
      showToast(`${name} を品種マスターに追加しました`);
    });
  }

  function openShareModal() {
    const ac = getActiveConfig();
    const isWeb = location.protocol === 'https:' || location.protocol === 'http:';
    const shareUrl = isWeb ? location.href.split('#')[0] : '';
    const pinLine = ac.accessPin ? `\n学校の合言葉（PIN）：${ac.accessPin}` : '';
    const inviteText = `【${ac.schoolName} 水耕栽培アプリ SUIKO】\nここから開いて自分の名前を入れるだけで、みんなの栽培状況や最適配置が見られます！\n${shareUrl || '（GitHub PagesのURLをここに貼ってください）'}${pinLine}`;
    const qrSrc = isWeb ? `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(shareUrl)}` : '';

    openModal('SHARE APP', '他の人（生徒・先生）に共有する', `
      ${isWeb ? `
        <div class="qr-box">
          <img src="${qrSrc}" alt="共有QRコード">
          <div class="muted-text" style="font-size:11.5px; margin-top:6px;">スマホのカメラで読み取るとすぐ開けます（印刷してラックに貼るのもおすすめ！）</div>
        </div>
        <div class="field" style="margin-bottom:10px;">
          <label>共有URL</label>
          <input class="input" id="shareUrlInput" readonly value="${shareUrl}">
        </div>
        <div style="display:flex; gap:8px; margin-bottom:12px;">
          <button class="btn btn-primary btn-block" id="copyShareUrlBtn">URLをコピー</button>
          <button class="btn btn-soft btn-block" id="copyInviteMsgBtn">LINE案内文をコピー</button>
        </div>
      ` : `
        <div class="proposal-box warn" style="margin-top:0; margin-bottom:12px;">
          <strong>現在はパソコン内のファイルとして開いています。</strong><br>
          他の人に共有するには、GitHub Pages で発行された <code>https://〜.github.io/〜/</code> のURLをブラウザで開いた状態で、この「共有」ボタンを押してください（QRコードも自動で出ます！）。
        </div>
      `}
      <div class="card card-muted" style="padding:12px; margin-bottom:0; font-size:12.5px;">
        <div style="font-weight:700; margin-bottom:6px;">共有された側の使い方（30秒）</div>
        <ol style="margin:0; padding-left:18px; display:flex; flex-direction:column; gap:4px;">
          <li>送られたURLをスマホで開く（またはQRコードを読み取る）</li>
          <li>最初に自分の名前（例：山田さん）${ac.accessPin ? `と合言葉（${ac.accessPin}）` : ''}を入力する</li>
          <li>Firebaseで全員とリアルタイム同期されるので、そのまま登録・確認OK！</li>
          <li>iPhoneは「共有→ホーム画面に追加」、Androidは「メニュー→アプリをインストール」でアプリ化できます</li>
        </ol>
      </div>
    `);

    document.getElementById('copyShareUrlBtn')?.addEventListener('click', () => {
      navigator.clipboard?.writeText(shareUrl);
      showToast('共有URLをコピーしました！LINE等に貼って送れます');
    });
    document.getElementById('copyInviteMsgBtn')?.addEventListener('click', () => {
      navigator.clipboard?.writeText(inviteText);
      showToast('案内メッセージごとコピーしました！');
    });
  }

  function openSettingsModal() {
    const ac = getActiveConfig();
    const fbPretty = ac.firebase ? JSON.stringify(ac.firebase, null, 2) : '';
    const admin = isAdminUser();

    openModal('SETTINGS & CLOUD SYNC', '設定・管理者ロック・バックアップ', `
      <div class="card card-muted" style="padding:12px; margin-bottom:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <div style="font-weight:700; font-size:13px;">1. あなたの名前（担当者名）</div>
          <span class="badge ${admin ? 'badge-ok' : 'badge-neutral'}">${admin ? '管理者モードON' : '一般メンバー'}</span>
        </div>
        <div class="form-grid">
          <div class="field full"><label>あなたの名前（一致する作物の収穫・削除が可能）</label><input class="input" id="setMyName" value="${profile.name || ''}" placeholder="例：佐藤さん"></div>
          ${admin ? `
            <div class="field"><label>学校の合言葉PIN（空＝なし）</label><input class="input" id="setPin" value="${ac.accessPin || ''}" placeholder="例：2026"></div>
            <div class="field"><label>先生用パスコード</label><input class="input" id="setAdminPin" value="${ac.adminPin || '9999'}" placeholder="例：9999"></div>
            <div class="field full"><label>学校・農園名</label><input class="input" id="setSchoolName" value="${ac.schoolName || ''}"></div>
          ` : ''}
        </div>
        <button class="btn btn-primary btn-sm" style="margin-top:8px;" id="saveBasicSettingsBtn">名前・基本設定を保存</button>
      </div>

      <div class="card card-muted" style="padding:12px; margin-bottom:12px;">
        <div style="font-weight:700; font-size:13px; margin-bottom:6px;">2. 管理者（先生）ロック</div>
        ${admin ? `
          <p class="muted-text" style="margin:0 0 8px; font-size:11.5px;">現在は<strong>管理者モードON</strong>です。他人の作物削除・段の初期化・装置編集ができます。</p>
          <button class="btn btn-secondary btn-sm" id="lockAdminBtn">管理者モードを終了（ロック）</button>
        ` : `
          <p class="muted-text" style="margin:0 0 8px; font-size:11.5px;">他人の作物の削除・装置設定・データ初期化は先生用パスコードでロックされています。</p>
          <div style="display:flex; gap:6px;">
            <input class="input" id="adminUnlockInput" type="password" placeholder="先生用パスコード（初期：9999）" style="flex:1;">
            <button class="btn btn-primary btn-sm" id="unlockAdminBtn">解除</button>
          </div>
        `}
      </div>

      ${admin ? `
        <div class="card card-muted" style="padding:12px; margin-bottom:12px;">
          <div style="font-weight:700; font-size:13px; margin-bottom:4px;">3. Googleスプレッドシート＆カレンダー自動連携（任意）</div>
          <p class="muted-text" style="margin:0 0 8px; font-size:11.5px;">Firebaseで同期中のため必須ではありません。シートにも自動記録したい場合のみGAS URLを貼ります。</p>
          <input class="input" id="gasUrlInput" type="url" value="${ac.gasUrl || ''}" placeholder="https://script.google.com/macros/s/.../exec">
          <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:8px;">
            <button class="btn btn-primary btn-sm" id="saveGasUrlBtn">GAS URLを保存・接続</button>
            <button class="btn btn-soft btn-sm" id="downloadConfigJsBtn">公開用 config.js を書き出す</button>
            <button class="btn btn-secondary btn-sm" id="showGasFromSettingsBtn">GASコードを見る</button>
          </div>
        </div>

        <details class="card card-muted" style="padding:12px; margin-bottom:12px;">
          <summary style="font-weight:700; font-size:12.5px; cursor:pointer; color:var(--ink-muted);">4. Firebase リアルタイム同期設定（設定済み）</summary>
          <p class="muted-text" style="margin:8px 0; font-size:11.5px;">すでに config.js に組み込み済みのため普段は操作不要です。</p>
          <textarea class="textarea" id="setFirebaseText" placeholder='const firebaseConfig = {\n  apiKey: "...",\n  projectId: "..."\n};'>${fbPretty}</textarea>
          <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:8px;">
            <button class="btn btn-secondary btn-sm" id="connectFirebaseBtn">Firebaseに接続</button>
          </div>
        </details>
      ` : ''}

      <div class="card card-muted" style="padding:12px; margin-bottom:0;">
        <div style="font-weight:700; font-size:13px; margin-bottom:8px;">${admin ? '5' : '3'}. バックアップ${admin ? ' ＆ データ初期化（管理者）' : ''}</div>
        <div style="display:flex; flex-direction:column; gap:7px;">
          <div style="display:flex; gap:6px;">
            <button class="btn btn-soft btn-sm btn-block" id="backupJsonBtn">JSONバックアップ保存</button>
            ${admin ? `<button class="btn btn-secondary btn-sm btn-block" id="restoreJsonBtn">バックアップ復元</button>` : ''}
          </div>
          ${admin ? `
            <button class="btn btn-primary btn-sm btn-block" id="startEmptyProdBtn">サンプルを消して空の状態から本番スタート</button>
            <button class="btn btn-secondary btn-sm btn-block" id="restoreSampleBtn">体験用サンプルデータに戻す</button>
          ` : ''}
        </div>
      </div>
    `);

    document.getElementById('saveBasicSettingsBtn').addEventListener('click', () => {
      const nm = document.getElementById('setMyName').value.trim();
      if (nm) {
        profile.name = nm;
        document.getElementById('layoutGrowerInput').value = nm;
      }
      if (isAdminUser()) {
        const pin = document.getElementById('setPin')?.value.trim() || '';
        const admPin = document.getElementById('setAdminPin')?.value.trim() || '9999';
        const sName = document.getElementById('setSchoolName')?.value.trim() || '水耕栽培ラボ';
        profile.pinVerified = pin || true;
        cloudOverride.accessPin = pin;
        cloudOverride.adminPin = admPin;
        cloudOverride.schoolName = sName;
        saveCloudOverride(cloudOverride);
      }
      saveProfile(profile);
      renderHome();
      showToast('設定を保存しました');
    });

    document.getElementById('unlockAdminBtn')?.addEventListener('click', () => {
      const entered = (document.getElementById('adminUnlockInput')?.value || '').trim();
      if (entered === ac.adminPin) {
        profile.isAdmin = true;
        saveProfile(profile);
        renderHome();
        openSettingsModal();
        showToast('管理者（先生）モードを解除しました');
      } else {
        showToast('パスコードが正しくありません');
      }
    });

    document.getElementById('lockAdminBtn')?.addEventListener('click', () => {
      profile.isAdmin = false;
      saveProfile(profile);
      renderHome();
      openSettingsModal();
      showToast('管理者モードをロックしました');
    });

    document.getElementById('connectFirebaseBtn')?.addEventListener('click', async () => {
      if (!requireAdmin('Firebase設定変更')) return;
      const raw = document.getElementById('setFirebaseText').value.trim();
      if (!raw) {
        cloudOverride.firebase = null;
        saveCloudOverride(cloudOverride);
        window.SuikoCloud?.disconnect();
        updateSyncPill('local', 'ローカル保存');
        showToast('ローカル保存モードに切り替えました');
        return;
      }
      const parsed = window.SuikoCloud?.parseFirebaseConfigInput(raw);
      if (!parsed) {
        showToast('apiKey と projectId が見つかりませんでした。Firebase設定全体を確認してください');
        return;
      }
      cloudOverride.firebase = parsed;
      saveCloudOverride(cloudOverride);
      const ok = await initCloudSync();
      if (ok) {
        saveState();
        showToast('Firebaseクラウド同期に接続しました！');
      }
    });

    document.getElementById('downloadConfigJsBtn')?.addEventListener('click', () => {
      const raw = document.getElementById('setFirebaseText')?.value.trim() || '';
      const parsedFb = raw ? window.SuikoCloud?.parseFirebaseConfigInput(raw) : getActiveConfig().firebase;
      const cfgObj = {
        schoolName: document.getElementById('setSchoolName')?.value.trim() || ac.schoolName,
        labId: ac.labId || 'school-main-rack',
        accessPin: document.getElementById('setPin')?.value.trim() ?? ac.accessPin,
        adminPin: document.getElementById('setAdminPin')?.value.trim() || ac.adminPin || '9999',
        gasUrl: document.getElementById('gasUrlInput')?.value.trim() ?? ac.gasUrl,
        firebase: parsedFb || null
      };
      const fileText = `// SUIKO 本番公開用 config.js（01_アプリ本体フォルダ内の config.js をこのファイルで上書きしてください）\nwindow.SUIKO_CONFIG = ${JSON.stringify(cfgObj, null, 2)};\n`;
      downloadTextFile('config.js', fileText, 'application/javascript;charset=utf-8');
      showToast('公開用 config.js を書き出しました！');
    });

    document.getElementById('saveGasUrlBtn')?.addEventListener('click', async () => {
      if (!requireAdmin('GAS連携設定')) return;
      cloudOverride.gasUrl = document.getElementById('gasUrlInput').value.trim();
      saveCloudOverride(cloudOverride);
      renderSchedule();
      if (cloudOverride.gasUrl) {
        const ok = await pullFromGas(true);
        if (ok) scheduleGasAutoSave();
      } else {
        updateSyncPill('local', 'ローカル保存');
        showToast('GAS連携URLを解除しました');
      }
    });

    document.getElementById('showGasFromSettingsBtn')?.addEventListener('click', openGasCodeModal);

    document.getElementById('startEmptyProdBtn')?.addEventListener('click', () => {
      if (!requireAdmin('データの全初期化')) return;
      if (!window.confirm('登録中の栽培データ・収穫ログ・養液ログをすべて消して、空の状態にしますか？（全員の画面に反映されます）')) return;
      const keepDevs = state.devices;
      const keepCustom = state.customCrops;
      state = createEmptyProductionState();
      state.devices = keepDevs;
      state.customCrops = keepCustom;
      currentProposal = null;
      saveState(); closeModal(); renderAll();
      showToast('空の状態にしました！本番の栽培記録をスタートできます');
    });

    document.getElementById('restoreSampleBtn')?.addEventListener('click', () => {
      if (!requireAdmin('サンプルデータ復元')) return;
      if (!window.confirm('現在のデータを上書きしてサンプルデータに戻しますか？（全員の画面に反映されます）')) return;
      state = createSampleState();
      currentProposal = null;
      saveState(); closeModal(); renderAll();
      showToast('3段ラックのサンプルデータに戻しました');
    });

    document.getElementById('backupJsonBtn')?.addEventListener('click', () => {
      downloadTextFile(`suiko_backup_${todayISO()}.json`, JSON.stringify(state, null, 2), 'application/json;charset=utf-8');
      showToast('バックアップJSONを保存しました');
    });

    document.getElementById('restoreJsonBtn')?.addEventListener('click', () => {
      if (!requireAdmin('バックアップ復元')) return;
      document.getElementById('restoreFileInput').click();
    });
  }

  // ---------- Google Sheets CSV / ICS / GAS ----------
  function downloadTextFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function exportSheetsCSV() {
    const headers = ['装置・段', 'タンク系統', '担当者', '作物名', '株数', '見込収量(g)', '配置穴一覧', '播種日', '育苗移植日', '定植予定日', '収穫予定日', '現在ステージ', '適正EC', '適正pH', '生育適温'];
    const esc = v => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = [headers.map(esc).join(',')];
    for (const b of state.batches) {
      const c = getCropById(b.cropId), d = getDeviceById(b.deviceId);
      if (!c || !d) continue;
      rows.push([
        d.name, d.tank_name, b.grower, c.name, b.holes.length, b.holes.length * avgWeightG(c),
        b.holes.map(h => holeCoordLabel(h.row, h.col)).join(' '),
        b.sowDate, b.seedlingStart, b.transplantDate, b.harvestDate,
        getBatchStage(b).label, c.ec_growth_ms, c.ph_range, c.temp_growth_c
      ].map(esc).join(','));
    }
    downloadTextFile(`suiko_cultivation_${todayISO()}.csv`, '\uFEFF' + rows.join('\r\n'), 'text/csv;charset=utf-8');
    showToast('Googleスプレッドシート用CSVを保存しました');
  }

  function exportAllIcs() {
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SUIKO Lab//Hydroponics//JP'];
    for (const b of state.batches) {
      const c = getCropById(b.cropId), d = getDeviceById(b.deviceId);
      if (!c || !d) continue;
      const evs = [
        ...(b.seedlingStart && b.seedlingStart !== b.sowDate ? [{ uid: `${b.id}-nursery@suiko`, dt: b.seedlingStart, summary: `【育苗移植】${c.name}（${b.holes.length}株・${b.grower}）`, desc: `播種箱→育苗箱へ移し替え（${d.name}予定）` }] : []),
        { uid: `${b.id}-trans@suiko`, dt: b.transplantDate, summary: `【定植】${c.name}（${b.holes.length}株・${b.grower}）`, desc: `${d.name}` },
        { uid: `${b.id}-harv@suiko`, dt: b.harvestDate, summary: `【収穫】${c.name}（${b.holes.length}株・${b.grower}）`, desc: `${d.name} / 見込約${b.holes.length * avgWeightG(c)}g` }
      ];
      for (const ev of evs) {
        lines.push('BEGIN:VEVENT', `UID:${ev.uid}`, `DTSTART;VALUE=DATE:${ev.dt.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${addDays(ev.dt, 1).replace(/-/g, '')}`, `SUMMARY:${ev.summary}`, `DESCRIPTION:${ev.desc}`, 'END:VEVENT');
      }
    }
    lines.push('END:VCALENDAR');
    downloadTextFile(`suiko_schedule_${todayISO()}.ics`, lines.join('\r\n'), 'text/calendar;charset=utf-8');
    showToast('カレンダー(.ics)を書き出しました');
  }

  async function syncToGasNow() {
    const ac = getActiveConfig();
    if (!ac.gasUrl) { openSettingsModal(); return; }
    try {
      await fetch(ac.gasUrl, {
        method: 'POST', mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(buildGasPayload(true))
      });
      updateSyncPill('live', 'シート共有中');
      showToast('Googleスプレッドシート＆カレンダーへ同期送信しました！');
    } catch (err) {
      showToast('送信エラー：GAS URLと通信状況を確認してください');
    }
  }

  function openGasCodeModal() {
    const gasCode = `// SUIKO Googleスプレッドシート双方向共有＆カレンダー自動通知（Code.gs）
const DB_SHEET_NAME = '_SUIKO_DB';
const CHUNK_SIZE = 40000;

function doGet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const dbSheet = ss.getSheetByName(DB_SHEET_NAME);
  if (!dbSheet || dbSheet.getLastRow() === 0) {
    return ContentService.createTextOutput(JSON.stringify({ ok: true, hasData: false })).setMimeType(ContentService.MimeType.JSON);
  }
  const values = dbSheet.getRange(1, 1, dbSheet.getLastRow(), 1).getValues();
  return ContentService.createTextOutput(JSON.stringify({
    ok: true,
    hasData: true,
    updatedBy: dbSheet.getRange(1, 2).getValue() || '',
    updatedAt: dbSheet.getRange(1, 3).getValue() || '',
    stateJson: values.map(function(r){ return r[0] || ''; }).join('')
  })).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  const payload = JSON.parse(e.postData.contents);
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const now = new Date();
  if (payload.stateJson) {
    const dbSheet = ss.getSheetByName(DB_SHEET_NAME) || ss.insertSheet(DB_SHEET_NAME);
    dbSheet.clear();
    const text = String(payload.stateJson);
    const rows = [];
    for (var i = 0; i < text.length; i += CHUNK_SIZE) rows.push([text.slice(i, i + CHUNK_SIZE)]);
    if (rows.length > 0) dbSheet.getRange(1, 1, rows.length, 1).setValues(rows);
    dbSheet.getRange(1, 2).setValue(payload.updatedBy || 'メンバー');
    dbSheet.getRange(1, 3).setValue(now.toISOString());
    try { dbSheet.hideSheet(); } catch (err) {}
  }
  const s1 = ss.getSheetByName('栽培中一覧') || ss.insertSheet('栽培中一覧');
  s1.clear();
  s1.appendRow(['更新日時','段・装置','タンク系統','担当者','作物','株数','見込収量(g)','配置穴','播種日','定植日','収穫予定日']);
  const cal = CalendarApp.getDefaultCalendar();
  (payload.batches || []).forEach(function(item) {
    s1.appendRow([now, item.deviceName, item.tankName, item.grower, item.cropName, item.count, item.estWeightG, item.holes, item.sowDate, item.transplantDate, item.harvestDate]);
    addEventOnce_(cal, '【定植】' + item.cropName + '（' + item.grower + '）', item.transplantDate);
    addEventOnce_(cal, '【収穫】' + item.cropName + '（' + item.count + '株・' + item.grower + '）', item.harvestDate);
  });
  const s2 = ss.getSheetByName('収穫実績') || ss.insertSheet('収穫実績');
  s2.clear();
  s2.appendRow(['収穫日','作物','株数','見込収量(g)','担当者','装置']);
  (payload.harvestHistory || []).forEach(function(h) { s2.appendRow([h.date, h.cropName, h.count, h.estWeightG, h.grower, h.deviceName]); });
  const s3 = ss.getSheetByName('養液点検ログ') || ss.insertSheet('養液点検ログ');
  s3.clear();
  s3.appendRow(['日付','時刻','タンク系統','EC','pH','水温(℃)','判定','記録者']);
  (payload.nutrientLogs || []).forEach(function(n) { s3.appendRow([n.date, n.time, n.tankName || n.deviceName, n.ec, n.ph, n.waterTemp, n.status, n.by]); });
  return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(ContentService.MimeType.JSON);
}

function addEventOnce_(cal, title, dateStr) {
  if (!dateStr) return;
  const d = new Date(dateStr + 'T00:00:00');
  if (cal.getEventsForDay(d, { search: title }).length === 0) cal.createAllDayEvent(title, d);
}`;
    openModal('GOOGLE APPS SCRIPT', '3シート＆カレンダー自動同期コード', `
      <p class="muted-text" style="margin-top:0;">スプレッドシートの「拡張機能 → Apps Script」に貼り付けて「ウェブアプリ（アクセス権：全員）」としてデプロイし、URLを「設定」画面へ登録してください。</p>
      <pre class="code-block">${gasCode.replace(/</g, '&lt;')}</pre>
      <div style="display:flex; gap:8px; margin-top:12px;">
        <button class="btn btn-primary btn-block" id="copyGasBtn">GASコードをコピー</button>
        <button class="btn btn-secondary" id="openSettingsFromGasBtn">URL設定へ</button>
      </div>
    `);
    document.getElementById('copyGasBtn').addEventListener('click', () => {
      navigator.clipboard?.writeText(gasCode);
      showToast('GASコードをコピーしました');
    });
    document.getElementById('openSettingsFromGasBtn').addEventListener('click', openSettingsModal);
  }

  // ---------- Master Render ----------
  function renderAll() {
    renderHome();
    renderDeviceSwitcher();
    renderPanelMap();
    populateLayoutCropSelect(document.getElementById('cropSearchInput').value);
    renderProposalResult();
    renderSchedule();
    renderDbFilters();
    renderCropGrid();
    populateAdviceSelectors();
    renderSymptomGrid();
    renderNutrientLogs();
    renderQuantLogs();
    runQuantitativeCalc(false);
  }

  // ---------- Event Wiring ----------
  function initEvents() {
    const now = new Date();
    const w = ['日', '月', '火', '水', '木', '金', '土'][now.getDay()];
    document.getElementById('headerDateLabel').textContent = `${now.getMonth() + 1}月${now.getDate()}日(${w})`;
    document.getElementById('layoutBaseDate').value = todayISO();
    document.getElementById('layoutGrowerInput').value = profile.name || '佐藤さん';

    // Gate Enter
    document.getElementById('gateEnterBtn').addEventListener('click', () => {
      const ac = getActiveConfig();
      const nm = document.getElementById('gateNameInput').value.trim();
      const pinIn = document.getElementById('gatePinInput').value.trim();
      const errEl = document.getElementById('gateErrorMsg');
      if (!nm) { errEl.textContent = 'お名前を入力してください'; errEl.style.display = 'block'; return; }
      if (ac.accessPin && pinIn !== ac.accessPin) { errEl.textContent = '合言葉（PIN）が正しくありません'; errEl.style.display = 'block'; return; }
      errEl.style.display = 'none';
      profile = { name: nm, pinVerified: ac.accessPin || true };
      saveProfile(profile);
      document.getElementById('layoutGrowerInput').value = nm;
      document.getElementById('gateOverlay').classList.remove('open');
      renderHome();
      showToast(`ようこそ、${nm}！`);
    });

    document.querySelectorAll('.nav-btn').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
    document.getElementById('toggleMobileBtn').addEventListener('click', (e) => {
      document.body.classList.toggle('mobile-frame-mode');
      e.currentTarget.classList.toggle('active');
    });

    document.getElementById('openShareBtn').addEventListener('click', openShareModal);
    document.getElementById('openSettingsBtn').addEventListener('click', openSettingsModal);
    document.getElementById('layoutCropSelect').addEventListener('change', syncLayoutSpacingHints);
    document.getElementById('layoutModeSelect').addEventListener('change', syncLayoutSpacingHints);
    document.getElementById('layoutSearchClearBtn').addEventListener('click', () => {
      document.getElementById('cropSearchInput').value = '';
      populateLayoutCropSelect('');
    });
    document.getElementById('dbSearchClearBtn').addEventListener('click', () => {
      document.getElementById('dbSearchInput').value = '';
      renderCropGrid();
    });
    document.getElementById('dbSortSelect').addEventListener('change', renderCropGrid);
    document.getElementById('syncStatusPill').addEventListener('click', () => {
      const ac = getActiveConfig();
      if (ac.gasUrl && !window.SuikoCloud?.isConnected()) {
        pullFromGas(true);
      } else {
        openSettingsModal();
      }
    });
    document.getElementById('homeAddDeviceBtn').addEventListener('click', () => { if (requireAdmin('段・装置の追加')) openDeviceEditorModal(null); });
    document.getElementById('addDeviceBtn').addEventListener('click', () => { if (requireAdmin('段・装置の追加')) openDeviceEditorModal(null); });
    document.getElementById('editDeviceBtn').addEventListener('click', () => { if (requireAdmin('装置設定の変更')) openDeviceEditorModal(getDeviceById(state.activeDeviceId)); });
    document.getElementById('addCustomCropBtn').addEventListener('click', openAddCustomCropModal);

    document.getElementById('restoreFileInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = normalizeState(JSON.parse(String(reader.result)));
          state = parsed;
          saveState(); closeModal(); renderAll();
          showToast('バックアップからデータを復元しました');
        } catch (err) { showToast('ファイル形式が正しくありません'); }
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    document.getElementById('modalCloseBtn').addEventListener('click', closeModal);
    document.getElementById('modalBackdrop').addEventListener('click', (e) => { if (e.target.id === 'modalBackdrop') closeModal(); });
    document.getElementById('cropSearchInput').addEventListener('input', (e) => populateLayoutCropSelect(e.target.value));
    document.getElementById('runProposalBtn').addEventListener('click', runOptimalProposal);
    document.getElementById('clearDeviceBtn').addEventListener('click', () => {
      if (!requireAdmin('この段の全消去')) return;
      const dev = getDeviceById(state.activeDeviceId);
      if (!window.confirm(`「${dev.short_name}」の栽培データをすべて空にしますか？（全員の画面に反映されます）`)) return;
      state.batches = state.batches.filter(b => b.deviceId !== state.activeDeviceId);
      currentProposal = null; highlightedBatchId = null; saveState(); renderAll();
      showToast('選択中の段を空にしました');
    });

    document.getElementById('dbSearchInput').addEventListener('input', renderCropGrid);
    document.getElementById('adviceCropSearchInput').addEventListener('input', (e) => {
      populateAdviceSelectors(e.target.value);
      renderSymptomGrid();
    });
    document.getElementById('adviceSearchClearBtn').addEventListener('click', () => {
      document.getElementById('adviceCropSearchInput').value = '';
      populateAdviceSelectors('');
      renderSymptomGrid();
    });
    document.getElementById('adviceCropSelect').addEventListener('change', renderSymptomGrid);
    document.getElementById('adviceSymptomSearchInput').addEventListener('input', renderSymptomGrid);
    document.getElementById('adviceSymptomClearBtn').addEventListener('click', () => {
      document.getElementById('adviceSymptomSearchInput').value = '';
      renderSymptomGrid();
    });
    document.getElementById('runNutrientCheckBtn').addEventListener('click', () => runNutrientCheck(false));
    document.getElementById('saveNutrientLogBtn').addEventListener('click', () => runNutrientCheck(true));

    // Quantitative Management listeners
    document.getElementById('quantDeviceSelect')?.addEventListener('change', () => {
      renderQuantTankSummary();
      runQuantitativeCalc(false);
    });
    document.getElementById('quantFertPreset')?.addEventListener('change', (e) => {
      const f = document.getElementById('quantCustomNField');
      if (f) f.style.display = e.target.value === 'custom' ? 'flex' : 'none';
      runQuantitativeCalc(false);
    });
    document.getElementById('calcQuantBtn')?.addEventListener('click', () => runQuantitativeCalc(false));
    document.getElementById('saveQuantLogBtn')?.addEventListener('click', () => runQuantitativeCalc(true));

    // 3D Rack pointer drag rotation (mouse + touch)
    let didDrag3d = false;
    const vp3d = document.getElementById('rack3dViewport');
    if (vp3d) {
      let dragging3d = false, startX = 0, startY = 0, baseRx = 0, baseRy = 0;
      vp3d.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.rack3d-label')) return;
        dragging3d = true;
        didDrag3d = false;
        startX = e.clientX; startY = e.clientY;
        baseRx = rack3dRot.x; baseRy = rack3dRot.y;
        document.getElementById('rack3dScene')?.classList.add('dragging');
      });
      window.addEventListener('pointermove', (e) => {
        if (!dragging3d) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.hypot(dx, dy) > 6) didDrag3d = true;
        rack3dRot.y = Math.max(-75, Math.min(75, Math.round(baseRy + dx * 0.45)));
        rack3dRot.x = Math.max(-75, Math.min(15, Math.round(baseRx - dy * 0.35)));
        applyRack3dTransform();
      });
      const stopDrag3d = () => {
        if (!dragging3d) return;
        dragging3d = false;
        document.getElementById('rack3dScene')?.classList.remove('dragging');
        setTimeout(() => { didDrag3d = false; }, 60);
      };
      window.addEventListener('pointerup', stopDrag3d);
      window.addEventListener('pointercancel', stopDrag3d);
    }

    document.getElementById('exportSheetsCsvBtn').addEventListener('click', exportSheetsCSV);
    document.getElementById('exportIcsBtn').addEventListener('click', exportAllIcs);
    document.getElementById('openGasModalBtn').addEventListener('click', openGasCodeModal);
    document.getElementById('syncGasNowBtn').addEventListener('click', syncToGasNow);

    document.addEventListener('click', (e) => {
      const gotoBtn = e.target.closest('[data-goto]');
      if (gotoBtn) { switchTab(gotoBtn.dataset.goto); return; }

      const jumpDev = e.target.closest('[data-jump-device]');
      if (jumpDev) {
        if (didDrag3d && jumpDev.classList.contains('rack3d-tier')) return;
        state.activeDeviceId = jumpDev.dataset.jumpDevice;
        currentProposal = null; saveState(true);
        renderDeviceSwitcher(); renderPanelMap();
        populateLayoutCropSelect(document.getElementById('cropSearchInput').value);
        renderProposalResult(); switchTab('layout'); return;
      }

      const selDev = e.target.closest('[data-select-device]');
      if (selDev) {
        state.activeDeviceId = selDev.dataset.selectDevice;
        currentProposal = null; saveState(true);
        renderDeviceSwitcher(); renderPanelMap();
        populateLayoutCropSelect(document.getElementById('cropSearchInput').value);
        renderProposalResult(); return;
      }

      const holeBtn = e.target.closest('[data-hole-r]');
      if (holeBtn) {
        const r = Number(holeBtn.dataset.holeR), c = Number(holeBtn.dataset.holeC);
        const occ = getOccupiedHoleMap(state.activeDeviceId)[`${r}-${c}`];
        if (occ) openBatchModal(occ.batch.id, { row: r, col: c });
        else openEmptyHolePlantModal(r, c);
        return;
      }

      if (e.target.id === 'applyProposalBtn') { applyCurrentProposal(); return; }
      if (e.target.id === 'applySplitProposalBtn') { applySplitProposal(); return; }
      if (e.target.id === 'applyTighterSpacingBtn') {
        document.getElementById('layoutModeSelect').value = 'custom';
        document.getElementById('layoutPlantSpacingInput').value = e.target.dataset.tightP;
        document.getElementById('layoutRowSpacingInput').value = e.target.dataset.tightR;
        runOptimalProposal();
        return;
      }
      if (e.target.id === 'cancelProposalBtn') { currentProposal = null; renderPanelMap(); renderProposalResult(); return; }

      const rvBtn = e.target.closest('[data-rack-view]');
      if (rvBtn) {
        rackViewMode = rvBtn.dataset.rackView;
        renderHome();
        return;
      }

      const preset3d = e.target.closest('[data-3d-preset]');
      if (preset3d) {
        const p = preset3d.dataset['3dPreset'];
        if (p === 'iso') rack3dRot = { x: -18, y: -24 };
        else if (p === 'front') rack3dRot = { x: 0, y: 0 };
        else if (p === 'top') rack3dRot = { x: -64, y: 0 };
        document.querySelectorAll('[data-3d-preset]').forEach(b => b.classList.toggle('active', b === preset3d));
        applyRack3dTransform();
        return;
      }

      const tryModalCrop = e.target.closest('[data-try-crop-modal]');
      if (tryModalCrop) {
        closeModal(); switchTab('layout');
        document.getElementById('cropSearchInput').value = '';
        populateLayoutCropSelect('', tryModalCrop.dataset.tryCropModal);
        runOptimalProposal(); return;
      }

      const consultModalCrop = e.target.closest('[data-consult-crop-modal]');
      if (consultModalCrop) {
        closeModal(); switchTab('advice');
        document.getElementById('adviceCropSearchInput').value = '';
        adviceCategory = 'priority';
        populateAdviceSelectors('', consultModalCrop.dataset.consultCropModal);
        renderSymptomGrid(); return;
      }

      const openBatchBtn = e.target.closest('[data-open-batch]');
      if (openBatchBtn) { openBatchModal(openBatchBtn.dataset.openBatch); return; }

      const harvBtn = e.target.closest('[data-harvest-batch]');
      if (harvBtn) { completeHarvestBatch(harvBtn.dataset.harvestBatch); return; }

      const delBtn = e.target.closest('[data-delete-batch]');
      if (delBtn) {
        const targetB = state.batches.find(b => b.id === delBtn.dataset.deleteBatch);
        if (!canModifyBatch(targetB)) { showToast('他人の栽培データは本人または管理者のみ削除できます'); return; }
        if (!window.confirm('この栽培バッチの登録を削除しますか？（全員の画面からも消えます）')) return;
        state.batches = state.batches.filter(b => b.id !== delBtn.dataset.deleteBatch);
        if (highlightedBatchId === delBtn.dataset.deleteBatch) highlightedBatchId = null;
        saveState(); closeModal(); renderAll(); showToast('登録を削除しました'); return;
      }

      const hlBatch = e.target.closest('[data-highlight-batch]');
      if (hlBatch) {
        const bid = hlBatch.dataset.highlightBatch;
        highlightedBatchId = (highlightedBatchId === bid) ? null : bid;
        renderPanelMap();
        return;
      }

      const locateBatch = e.target.closest('[data-locate-batch]');
      if (locateBatch) {
        const targetB = state.batches.find(b => b.id === locateBatch.dataset.locateBatch);
        if (targetB) {
          closeModal();
          state.activeDeviceId = targetB.deviceId;
          highlightedBatchId = targetB.id;
          currentProposal = null;
          renderDeviceSwitcher();
          renderPanelMap();
          populateLayoutCropSelect(document.getElementById('cropSearchInput').value);
          renderProposalResult();
          switchTab('layout');
        }
        return;
      }

      const delCustom = e.target.closest('[data-delete-custom-crop]');
      if (delCustom) {
        if (!requireAdmin('追加品種の削除')) return;
        const cid = delCustom.dataset.deleteCustomCrop;
        state.customCrops = state.customCrops.filter(c => c.id !== cid);
        state.batches = state.batches.filter(b => b.cropId !== cid);
        saveState(); closeModal(); renderAll(); showToast('追加品種を削除しました'); return;
      }

      if (e.target.id === 'closeAfterHarvestBtn') { closeModal(); return; }

      const openCropFromModal = e.target.closest('[data-open-crop-from-modal]');
      if (openCropFromModal) { openCropDetailModal(openCropFromModal.dataset.openCropFromModal); return; }

      const cropCard = e.target.closest('[data-open-crop]');
      if (cropCard) { openCropDetailModal(cropCard.dataset.openCrop); return; }

      const dbChip = e.target.closest('[data-db-filter]');
      if (dbChip) { dbFilter = dbChip.dataset.dbFilter; renderDbFilters(); renderCropGrid(); return; }

      const dbKw = e.target.closest('[data-db-kw]');
      if (dbKw) {
        document.getElementById('dbSearchInput').value = dbKw.dataset.dbKw;
        dbFilter = 'all';
        renderDbFilters();
        renderCropGrid();
        return;
      }

      const pickLayout = e.target.closest('[data-pick-layout-crop]');
      if (pickLayout) {
        document.getElementById('layoutCropSelect').value = pickLayout.dataset.pickLayoutCrop;
        syncLayoutSpacingHints();
        runOptimalProposal();
        return;
      }

      const growerChip = e.target.closest('[data-schedule-grower]');
      if (growerChip) { scheduleGrowerFilter = growerChip.dataset.scheduleGrower; renderSchedule(); return; }

      const symBtn = e.target.closest('[data-symptom]');
      if (symBtn) { selectedSymptom = symBtn.dataset.symptom; renderSymptomGrid(true); return; }

      const adviceCatBtn = e.target.closest('[data-advice-cat]');
      if (adviceCatBtn) {
        document.getElementById('adviceSymptomSearchInput').value = '';
        adviceCategory = adviceCatBtn.dataset.adviceCat;
        renderSymptomGrid();
        return;
      }

      const adviceKwBtn = e.target.closest('[data-advice-kw]');
      if (adviceKwBtn) {
        document.getElementById('adviceSymptomSearchInput').value = adviceKwBtn.dataset.adviceKw;
        adviceCategory = 'all';
        renderSymptomGrid();
        return;
      }

      const pickAdviceCrop = e.target.closest('[data-pick-advice-crop]');
      if (pickAdviceCrop) {
        document.getElementById('adviceCropSearchInput').value = '';
        populateAdviceSelectors('', pickAdviceCrop.dataset.pickAdviceCrop);
        renderSymptomGrid();
        return;
      }
    });
  }

  initEvents();
  checkGate();
  renderAll();
  runNutrientCheck(false);
  initCloudSync();
})();
