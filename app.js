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
      gasUrl: cloudOverride.gasUrl || CFG.gasUrl || '',
      firebase: cloudOverride.firebase || CFG.firebase || null
    };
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

  function evaluateDeviceCompatibility(device, crop) {
    const isNft = device.type === 'nft';
    const suit = isNft ? crop.nft_suitability : crop.aeroponic_suitability;
    const hLimit = device.height_limit_cm;

    let heightStatus = 'ok';
    let heightText = `草丈 ${crop.height_cm_min}〜${crop.height_cm_max}cm（ライト高 ${hLimit}cm に対して余裕あり）`;
    if (crop.height_cm_min > hLimit) {
      heightStatus = 'danger';
      heightText = `草丈 ${crop.height_cm_min}〜${crop.height_cm_max}cm がライト高 ${hLimit}cm を超えます（早採り・摘芯または2〜3段目NFT推奨）`;
    } else if (crop.height_cm_max > hLimit) {
      heightStatus = 'warn';
      heightText = `最大草丈 ${crop.height_cm_max}cm がライト高 ${hLimit}cm に近いため、早採り・摘芯で ${hLimit - 2}cm 以内に管理すると安心です`;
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

  function calculateSchedule(crop, baseDate, dateType) {
    const daysSeedling = crop.days_seedling || 0;
    const daysGrowAvg = Math.round((crop.days_transplant_to_harvest_min + crop.days_transplant_to_harvest_max) / 2);
    const transplantDate = dateType === 'transplant' ? baseDate : addDays(baseDate, daysSeedling);
    const sowDate = dateType === 'transplant' ? addDays(baseDate, -daysSeedling) : baseDate;
    const seedlingStart = addDays(sowDate, Math.min(4, Math.max(2, Math.floor(daysSeedling / 4))));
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
    if (today < batch.transplantDate) {
      return { key: 'seedling', label: '育苗中', badgeClass: 'badge-info', detail: `定植まであと ${diffDays(today, batch.transplantDate)}日` };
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
      nutrientLogs: []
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
      ]
    };
  }

  function normalizeState(parsed) {
    if (!Array.isArray(parsed.devices) || parsed.devices.length === 0) parsed.devices = JSON.parse(JSON.stringify(DEFAULT_DEVICES));
    if (!Array.isArray(parsed.customCrops)) parsed.customCrops = [];
    if (!Array.isArray(parsed.batches)) parsed.batches = [];
    if (!Array.isArray(parsed.harvestHistory)) parsed.harvestHistory = [];
    if (!Array.isArray(parsed.nutrientLogs)) parsed.nutrientLogs = [];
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
      nutrientLogs: state.nutrientLogs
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
          nutrientLogs: state.nutrientLogs
        }, profile.name || 'メンバー');
      }
      scheduleGasAutoSave();
    }
  }

  let state = loadState();
  let currentProposal = null;
  let dbFilter = 'all';
  let scheduleGrowerFilter = 'all';
  let selectedSymptom = 'tipburn';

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
    document.getElementById('homeUserGreeting').textContent = profile.name ? `${ac.schoolName} ・ ${profile.name}` : ac.schoolName;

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

    // Today tasks
    const tasks = [];
    for (const b of state.batches) {
      const crop = getCropById(b.cropId);
      const dev = getDeviceById(b.deviceId);
      if (!crop || !dev) continue;
      const dTrans = diffDays(today, b.transplantDate);
      const dHarv = diffDays(today, b.harvestDate);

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
      if (dTrans >= -1 && dTrans <= 5) {
        tasks.push({
          priority: 2,
          badge: dTrans <= 0 ? '定植時期' : `あと${dTrans}日`,
          badgeClass: 'badge-info',
          title: `${crop.name}（${b.holes.length}株）の定植チェック`,
          sub: `${b.grower} ・ ${crop.transplant_timing}`,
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
                    ${dev.short_name}（${b.holes.length}株） ・ 収穫予定 ${formatJP(b.harvestDate)}（${stage.detail}）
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
            out += `<button class="hole-cell${cupClass} occupied" data-hole-r="${r}" data-hole-c="${c}" style="background:${occ.batch.color};" title="${label}: ${crop ? crop.name : ''}（${occ.batch.grower}）">${crop ? crop.name.slice(0, 1) : '●'}</button>`;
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

    const devBatches = state.batches.filter(b => b.deviceId === dev.id);
    let legendHtml = `<span class="legend-item"><span class="legend-dot" style="background:#fff;"></span>空き穴</span>`;
    if (proposedSet.size > 0) {
      legendHtml += `<span class="legend-item"><span class="legend-dot" style="background:#EAF4ED; border:2px dashed var(--brand);"></span>最適配置プレビュー（${proposedSet.size}株）</span>`;
    }
    for (const b of devBatches) {
      const crop = getCropById(b.cropId);
      if (crop) legendHtml += `<span class="legend-item"><span class="legend-dot" style="background:${b.color};"></span>${crop.name}（${b.grower}・${b.holes.length}株）</span>`;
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
          const hMark = evalRes.heightStatus === 'ok' ? '高さOK' : '早採り/摘芯';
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

    currentProposal = {
      deviceId: dev.id,
      cropId: crop.id,
      grower,
      compat: evaluateDeviceCompatibility(dev, crop),
      tankCompat: evaluateTankCompatibility(dev.id, crop),
      placement: computeOptimalPlacement(
        dev, crop, mode, desiredQty,
        isNaN(customPlant) ? null : customPlant,
        isNaN(customRow) ? null : customRow
      ),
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
    const { cropId, compat, tankCompat, placement, sched } = currentProposal;
    const crop = getCropById(cropId);
    const dev = getDeviceById(state.activeDeviceId);

    let boxClass = 'proposal-box';
    if (compat.heightStatus === 'danger' || tankCompat.status === 'danger') boxClass += ' danger';
    else if (compat.heightStatus === 'warn' || tankCompat.status === 'warn') boxClass += ' warn';

    const estWeightTotal = placement.holes.length * avgWeightG(crop);
    const holeLabelsPreview = placement.holes.slice(0, 14).map(h => holeCoordLabel(h.row, h.col)).join(', ') +
      (placement.holes.length > 14 ? ` …他${placement.holes.length - 14}穴` : '');
    const avgGrow = Math.round((crop.days_transplant_to_harvest_min + crop.days_transplant_to_harvest_max) / 2);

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

        <div class="check-list">
          <div class="check-row"><span class="badge ${compat.heightStatus === 'ok' ? 'badge-ok' : 'badge-warn'}">高さ</span><span>${compat.heightText}</span></div>
          <div class="check-row"><span class="badge badge-ok">株間×条間</span><span>
            設定：<strong>株間(横) ${placement.targetPlantSpacingCm}cm × 条間(縦) ${placement.targetRowSpacingCm}cm</strong>
            （横${Math.max(0, placement.colSkip - 1)}穴飛ばし・縦${Math.max(0, placement.rowSkip - 1)}行飛ばし目安）<br>
            実配置：同列株間 <strong>${placement.actualPlantSpacingCm ?? '-'}cm</strong> ／ 列間条間 <strong>${placement.actualRowSpacingCm ?? '-'}cm</strong> ／ 最短斜め <strong>${placement.actualMinDistCm ?? '-'}cm</strong><br>
            対象穴：${holeLabelsPreview || '空きなし'}
          </span></div>
          <div class="check-row"><span class="badge ${tankCompat.status === 'ok' ? 'badge-ok' : tankCompat.status === 'warn' ? 'badge-warn' : 'badge-danger'}">タンク</span><span>${tankCompat.text}</span></div>
          <div class="check-row"><span class="badge badge-info">日程計算</span><span>
            播種 <strong>${formatJP(sched.sowDate)}</strong> ＋ 育苗${crop.days_seedling}日 → 定植 <strong>${formatJP(sched.transplantDate)}</strong> ＋ 生育${crop.days_transplant_to_harvest_min}〜${crop.days_transplant_to_harvest_max}日（中央値${avgGrow}日） → 収穫予定 <strong>${formatJP(sched.harvestDate)}</strong>（幅：${formatJP(sched.harvestDateMin)}〜${formatJP(sched.harvestDateMax)}／見込約${estWeightTotal.toLocaleString()}g）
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
          const calHarvUrl = buildGoogleCalendarUrl(`【収穫】${crop.name}（${b.holes.length}株・${b.grower}）`, b.harvestDate, `装置：${dev.name}\n担当：${b.grower}`);
          const calTransUrl = buildGoogleCalendarUrl(`【定植】${crop.name}（${b.holes.length}株・${b.grower}）`, b.transplantDate, `装置：${dev.name}\n担当：${b.grower}`);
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
                <div class="detail-cell"><span>播種日</span><strong>${formatJP(b.sowDate)}</strong></div>
                <div class="detail-cell"><span>育苗期</span><strong>${formatJP(b.seedlingStart)}〜</strong></div>
                <div class="detail-cell"><span>定植日</span><strong>${formatJP(b.transplantDate)}</strong></div>
                <div class="detail-cell"><span>収穫予定</span><strong style="color:var(--brand);">${formatJP(b.harvestDate)}</strong></div>
              </div>
              <div style="display:flex; flex-wrap:wrap; gap:6px;">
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
            <div><span>株間×条間</span><strong>${rec.plantSpacingCm}×${rec.rowSpacingCm}</strong></div>
            <div><span>播種→収穫</span><strong>約${totalAvg}日</strong></div>
            <div><span>適正EC</span><strong>${c.ec_growth_ms}</strong></div>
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
            ${ev.heightStatus === 'ok' ? '高さOK' : '早採り・摘芯で管理'}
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
        ${c.isCustom ? `<button class="btn btn-danger-soft btn-block" data-delete-custom-crop="${c.id}">この追加品種を削除</button>` : ''}
      </div>
    `);
  }

  // ---------- Render: ADVICE & NUTRIENT CHECK + LOGS ----------
  const SYMPTOMS = [
    { id: 'tipburn', title: '葉先が茶色く枯れた', sub: 'チップバーン・縁枯れ' },
    { id: 'leggy', title: 'ひょろひょろ徒長した', sub: '茎が間延び・倒れやすい' },
    { id: 'yellow', title: '葉が黄色くなってきた', sub: 'クロロシス・下葉黄化' },
    { id: 'height', title: 'LEDに葉が当たりそう', sub: '高さ22/25cmの限界対策' },
    { id: 'bolting', title: 'とう立ち・花芽が出た', sub: '茎立ち・苦味発生' },
    { id: 'root', title: '水温が高い／根が茶色い', sub: '根腐れ・酸素不足のサイン' },
    { id: 'germ', title: '発芽しない・揃わない', sub: '播種・育苗期のつまずき' },
    { id: 'harvest_now', title: '今のステージでやること', sub: '播種〜収穫の標準ガイド' }
  ];

  function populateAdviceSelectors() {
    const all = getAllCrops();
    document.getElementById('adviceCountBadge').textContent = `実用${all.length}品目対応`;
    const sel = document.getElementById('adviceCropSelect');
    const prev = sel.value;
    const activeIds = [...new Set(state.batches.map(b => b.cropId))].filter(id => !!getCropById(id));
    let html = '';
    if (activeIds.length) {
      html += `<optgroup label="現在学校で栽培中">${activeIds.map(id => `<option value="${id}">[栽培中] ${getCropById(id).name}</option>`).join('')}</optgroup>`;
    }
    html += `<optgroup label="水耕栽培可能品目（厳選${all.length}種）">${all.map(c => `<option value="${c.id}">${c.name}</option>`).join('')}</optgroup>`;
    sel.innerHTML = html;
    if (prev && getCropById(prev)) sel.value = prev;

    const devSel = document.getElementById('checkDeviceSelect');
    const prevDev = devSel.value;
    devSel.innerHTML = getDevices().map(d => `<option value="${d.id}">${d.name}（${d.tank_name}）</option>`).join('');
    if (prevDev && getDevices().some(d => d.id === prevDev)) devSel.value = prevDev;
  }

  function renderSymptomGrid() {
    document.getElementById('symptomGrid').innerHTML = SYMPTOMS.map(s => `
      <button class="symptom-btn ${selectedSymptom === s.id ? 'active' : ''}" data-symptom="${s.id}">
        ${s.title}<small>${s.sub}</small>
      </button>
    `).join('');
    renderAdviceOutput();
  }

  function renderAdviceOutput() {
    const c = getCropById(document.getElementById('adviceCropSelect').value || BASE_CROPS[0].id);
    if (!c) return;
    let heading = '', steps = [];
    if (selectedSymptom === 'tipburn') {
      heading = `${c.name} の葉先枯れ（チップバーン）対策`;
      steps = [
        `サーキュレーターで葉の表面にやさしい風を当て、蒸散（カルシウム輸送）を促してください。`,
        `養液ECが適正範囲（${c.ec_growth_ms} mS/cm）より高ければ真水を足して薄めます。`,
        `LED照射時間・光量を確認してください（推奨 ${c.light_ppfd} PPFD / ${c.light_hours}h）。`
      ];
    } else if (selectedSymptom === 'leggy') {
      heading = `${c.name} の徒長対策`;
      steps = [
        `光量不足や株間過密が原因です。推奨光量（${c.light_ppfd} PPFD）と株間（${c.spacing_cm_min}〜${c.spacing_cm_max}cm）を確保してください。`,
        `室温 ${c.temp_growth_c}℃・水温 ${c.water_temp_c}℃ を目安に涼しく保ちます。`,
        `育苗期は発芽直後から光を当て、ECは薄め（${c.ec_seedling_ms} mS/cm）から始めます。`
      ];
    } else if (selectedSymptom === 'yellow') {
      heading = `${c.name} の葉の黄化対策`;
      steps = [
        `pHが適正範囲（${c.ph_range}）から外れると鉄・マグネシウム欠乏で黄化します。`,
        `ECが適正（${c.ec_growth_ms} mS/cm）を下回っていれば液肥を追加、古い養液は全交換します。`,
        `下葉の黄化は光不足・蒸れのサイン。古葉を根元から清潔なハサミで取り除きましょう。`
      ];
    } else if (selectedSymptom === 'height') {
      heading = `${c.name} がライト（22cm / 25cm）に近づいたときの対策`;
      steps = [
        `LED接触による葉焼けを防ぐため、ライトから3〜5cm以上の隙間を保ってください。`,
        `${c.harvest_type === 'かきとり長期収穫' || c.harvest_type === '多回刈り取り' ? '先端を摘芯・刈り取りすると高さを抑えながら脇芽で収穫量が増えます。' : '少し早めに若採り収穫すると柔らかく美味しく出荷できます。'}`,
        `1段目（22cm）には草丈20cm以下の品種、2〜3段目（25cm）にはやや背のある葉菜を振り分けると効率的です。`
      ];
    } else if (selectedSymptom === 'bolting') {
      heading = `${c.name} のとう立ち・花芽対策`;
      steps = [
        `日長特性は「${c.photoperiod_type}」。高温（目安限界 ${c.temp_max_limit_c}℃）と長日が引き金になります。`,
        `室温 ${c.temp_growth_c}℃・水温 ${c.water_temp_c}℃ に保ち、花芽が出た葉菜は苦くなる前に早採りします。`,
        `バジル等のハーブは花穂を即摘み取ることで収穫を継続できます。`
      ];
    } else if (selectedSymptom === 'root') {
      heading = `${c.name} の高水温・根傷み対策`;
      steps = [
        `適正水温は ${c.water_temp_c}℃ です。25℃超で根腐れリスクが急増します。`,
        `タンク遮光・断熱を行い、噴霧式はノズル目詰まりやタイマー間隔も点検してください。`,
        `ぬめり・悪臭があれば養液を全交換し、傷んだ根を軽く除いて薄め養液（EC ${c.ec_seedling_ms}）で立て直します。`
      ];
    } else if (selectedSymptom === 'germ') {
      heading = `${c.name} の発芽トラブル対策`;
      steps = [
        `発芽適温は ${c.temp_germination_c}℃（約${c.days_germination}日）。レタス類は25℃以上で休眠するため涼しく管理してください。`,
        `種子光特性は「${c.seed_light_type}」です。${c.seed_light_type === '好光性' ? '浅い位置で光を当てます。' : c.seed_light_type === '嫌光性' ? '発芽までしっかり遮光します。' : '乾燥を防いで管理します。'}`,
        `スポンジが乾かない水位にしつつ、種が完全水没して酸欠にならないよう調整してください。`
      ];
    } else {
      heading = `${c.name} のステージ別「今やること」ガイド`;
      steps = [
        `【播種】${c.stage_advice.sowing}`,
        `【育苗】${c.stage_advice.seedling}`,
        `【定植後】${c.stage_advice.growing}`,
        `【収穫】${c.stage_advice.harvest}`
      ];
    }

    document.getElementById('adviceOutput').innerHTML = `
      <div class="proposal-box" style="margin-top:4px;">
        <div style="font-weight:700; font-size:14px; color:var(--brand); margin-bottom:8px;">${heading}</div>
        <ol style="margin:0; padding-left:18px; display:flex; flex-direction:column; gap:6px; font-size:12.5px;">${steps.map(s => `<li>${s}</li>`).join('')}</ol>
        <div class="divider"></div>
        <div class="muted-text" style="font-size:12px;"><strong>注意点：</strong>${c.common_issues}<br><strong>コツ：</strong>${c.cultivation_tips}</div>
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
        <div class="field"><label>基準日</label><select class="select" id="singleHoleDateType"><option value="sow">播種日</option><option value="transplant">定植日</option></select></div>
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
        <div class="detail-cell"><span>播種日</span><strong>${formatFullJP(b.sowDate)}</strong></div>
        <div class="detail-cell"><span>育苗期</span><strong>${formatFullJP(b.seedlingStart)}〜</strong></div>
        <div class="detail-cell"><span>定植日</span><strong>${formatFullJP(b.transplantDate)}</strong></div>
        <div class="detail-cell"><span>収穫予定日</span><strong style="color:var(--brand);">${formatFullJP(b.harvestDate)}</strong></div>
        <div class="detail-cell"><span>見込収量</span><strong>約${estG.toLocaleString()}g（${b.holes.length}株）</strong></div>
        <div class="detail-cell"><span>適正EC / pH</span><strong>${crop.ec_growth_ms} / ${crop.ph_range}</strong></div>
      </div>
      <div class="proposal-box" style="margin:10px 0;">
        <div style="font-size:12px; font-weight:700; color:var(--brand); margin-bottom:4px;">今のステージのアドバイス</div>
        <div style="font-size:12.5px;">${crop.stage_advice[stage.key] || crop.stage_advice.growing}</div>
      </div>
      <div class="muted-text" style="font-size:12px; margin-bottom:12px;"><strong>配置穴：</strong>${b.holes.map(h => holeCoordLabel(h.row, h.col)).join(', ')}</div>
      <div style="display:flex; flex-direction:column; gap:8px;">
        <button class="btn btn-primary btn-block" data-harvest-batch="${b.id}">このバッチ全${b.holes.length}株を収穫完了・次サイクルへ</button>
        ${focusHole && b.holes.length > 1 ? `<button class="btn btn-soft btn-block" id="removeSingleHoleBtn">この1穴（${holeCoordLabel(focusHole.row, focusHole.col)}）だけ収穫して空ける</button>` : ''}
        <div style="display:flex; gap:8px;">
          <button class="btn btn-secondary btn-block" data-open-crop-from-modal="${crop.id}">作物図鑑</button>
          <button class="btn btn-danger-soft btn-block" data-delete-batch="${b.id}">削除</button>
        </div>
      </div>
    `);

    document.getElementById('removeSingleHoleBtn')?.addEventListener('click', () => {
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
          <div class="detail-cell"><span>次回 播種日</span><strong>${formatJP(nextSched.sowDate)}</strong></div>
          <div class="detail-cell"><span>次回 育苗開始</span><strong>${formatJP(nextSched.seedlingStart)}</strong></div>
          <div class="detail-cell"><span>次回 定植予定</span><strong>${formatJP(nextSched.transplantDate)}</strong></div>
          <div class="detail-cell"><span>次回 収穫予定</span><strong style="color:var(--brand);">${formatJP(nextSched.harvestDate)}</strong></div>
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

    openModal('SETTINGS & CLOUD SYNC', '設定・クラウド同期・本番管理', `
      <div class="card card-muted" style="padding:12px; margin-bottom:12px;">
        <div style="font-weight:700; font-size:13px; margin-bottom:8px;">1. あなたの名前 ＆ 学校の合言葉（PIN）</div>
        <div class="form-grid">
          <div class="field"><label>あなたの名前</label><input class="input" id="setMyName" value="${profile.name || ''}" placeholder="例：佐藤さん"></div>
          <div class="field"><label>合言葉PIN（空＝なし）</label><input class="input" id="setPin" value="${ac.accessPin || ''}" placeholder="例：2026"></div>
          <div class="field full"><label>学校・農園名</label><input class="input" id="setSchoolName" value="${ac.schoolName || ''}"></div>
        </div>
        <button class="btn btn-primary btn-sm" style="margin-top:8px;" id="saveBasicSettingsBtn">基本設定を保存</button>
      </div>

      <div class="card card-muted" style="padding:12px; margin-bottom:12px;">
        <div style="font-weight:700; font-size:13px; margin-bottom:4px;">2. Googleスプレッドシート共有＆カレンダー自動連携（一番簡単・無料）</div>
        <p class="muted-text" style="margin:0 0 8px; font-size:11.5px;">GASのウェブアプリURLを貼るだけで、<strong>全員でのデータ共有・スプレッドシート自動記録・カレンダー登録</strong>がすべて動きます。</p>
        <input class="input" id="gasUrlInput" type="url" value="${ac.gasUrl || ''}" placeholder="https://script.google.com/macros/s/.../exec">
        <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:8px;">
          <button class="btn btn-primary btn-sm" id="saveGasUrlBtn">GAS URLを保存・接続</button>
          <button class="btn btn-soft btn-sm" id="downloadConfigJsBtn">GitHub公開用 config.js を書き出す</button>
          <button class="btn btn-secondary btn-sm" id="showGasFromSettingsBtn">GASコードを見る</button>
        </div>
      </div>

      <details class="card card-muted" style="padding:12px; margin-bottom:12px;">
        <summary style="font-weight:700; font-size:12.5px; cursor:pointer; color:var(--ink-muted);">3. （上級者・任意）Firebase リアルタイム同期設定</summary>
        <p class="muted-text" style="margin:8px 0; font-size:11.5px;">スプレッドシート共有だけでも十分使えます。1秒未満の同時更新が必要な場合のみ設定してください。</p>
        <textarea class="textarea" id="setFirebaseText" placeholder='const firebaseConfig = {\n  apiKey: "...",\n  projectId: "..."\n};'>${fbPretty}</textarea>
        <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:8px;">
          <button class="btn btn-secondary btn-sm" id="connectFirebaseBtn">Firebaseに接続</button>
        </div>
      </details>

      <div class="card card-muted" style="padding:12px; margin-bottom:0;">
        <div style="font-weight:700; font-size:13px; margin-bottom:8px;">4. データ初期化・バックアップ</div>
        <div style="display:flex; flex-direction:column; gap:7px;">
          <button class="btn btn-primary btn-sm btn-block" id="startEmptyProdBtn">サンプルを消して空の状態から本番スタート</button>
          <div style="display:flex; gap:6px;">
            <button class="btn btn-soft btn-sm btn-block" id="backupJsonBtn">JSONバックアップ保存</button>
            <button class="btn btn-secondary btn-sm btn-block" id="restoreJsonBtn">バックアップ復元</button>
          </div>
          <button class="btn btn-secondary btn-sm btn-block" id="restoreSampleBtn">体験用サンプルデータに戻す</button>
        </div>
      </div>
    `);

    document.getElementById('saveBasicSettingsBtn').addEventListener('click', () => {
      const nm = document.getElementById('setMyName').value.trim();
      const pin = document.getElementById('setPin').value.trim();
      const sName = document.getElementById('setSchoolName').value.trim() || '水耕栽培ラボ';
      if (nm) {
        profile.name = nm;
        document.getElementById('layoutGrowerInput').value = nm;
      }
      profile.pinVerified = pin || true;
      saveProfile(profile);
      cloudOverride.accessPin = pin;
      cloudOverride.schoolName = sName;
      saveCloudOverride(cloudOverride);
      renderHome();
      showToast('基本設定を保存しました');
    });

    document.getElementById('connectFirebaseBtn').addEventListener('click', async () => {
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

    document.getElementById('downloadConfigJsBtn').addEventListener('click', () => {
      const raw = document.getElementById('setFirebaseText').value.trim();
      const parsedFb = raw ? window.SuikoCloud?.parseFirebaseConfigInput(raw) : getActiveConfig().firebase;
      const cfgObj = {
        schoolName: document.getElementById('setSchoolName').value.trim() || '水耕栽培ラボ',
        labId: getActiveConfig().labId || 'school-main-rack',
        accessPin: document.getElementById('setPin').value.trim(),
        gasUrl: document.getElementById('gasUrlInput').value.trim(),
        firebase: parsedFb || null
      };
      const fileText = `// SUIKO 本番公開用 config.js（appフォルダ内の config.js をこのファイルで上書きしてください）\nwindow.SUIKO_CONFIG = ${JSON.stringify(cfgObj, null, 2)};\n`;
      downloadTextFile('config.js', fileText, 'application/javascript;charset=utf-8');
      showToast('公開用 config.js を書き出しました！appフォルダに上書きして公開してください');
    });

    document.getElementById('saveGasUrlBtn').addEventListener('click', async () => {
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

    document.getElementById('showGasFromSettingsBtn').addEventListener('click', openGasCodeModal);

    document.getElementById('startEmptyProdBtn').addEventListener('click', () => {
      const keepDevs = state.devices;
      const keepCustom = state.customCrops;
      state = createEmptyProductionState();
      state.devices = keepDevs;
      state.customCrops = keepCustom;
      currentProposal = null;
      saveState(); closeModal(); renderAll();
      showToast('空の状態にしました！本番の栽培記録をスタートできます');
    });

    document.getElementById('restoreSampleBtn').addEventListener('click', () => {
      state = createSampleState();
      currentProposal = null;
      saveState(); closeModal(); renderAll();
      showToast('3段ラックのサンプルデータに戻しました');
    });

    document.getElementById('backupJsonBtn').addEventListener('click', () => {
      downloadTextFile(`suiko_backup_${todayISO()}.json`, JSON.stringify(state, null, 2), 'application/json;charset=utf-8');
      showToast('バックアップJSONを保存しました');
    });

    document.getElementById('restoreJsonBtn').addEventListener('click', () => {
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
    const headers = ['装置・段', 'タンク系統', '担当者', '作物名', '株数', '見込収量(g)', '配置穴一覧', '播種日', '育苗開始目安', '定植予定日', '収穫予定日', '現在ステージ', '適正EC', '適正pH', '生育適温'];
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
    document.getElementById('homeAddDeviceBtn').addEventListener('click', () => openDeviceEditorModal(null));
    document.getElementById('addDeviceBtn').addEventListener('click', () => openDeviceEditorModal(null));
    document.getElementById('editDeviceBtn').addEventListener('click', () => openDeviceEditorModal(getDeviceById(state.activeDeviceId)));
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
      state.batches = state.batches.filter(b => b.deviceId !== state.activeDeviceId);
      currentProposal = null; saveState(); renderAll();
      showToast('選択中の段を空にしました');
    });

    document.getElementById('dbSearchInput').addEventListener('input', renderCropGrid);
    document.getElementById('adviceCropSelect').addEventListener('change', renderAdviceOutput);
    document.getElementById('runNutrientCheckBtn').addEventListener('click', () => runNutrientCheck(false));
    document.getElementById('saveNutrientLogBtn').addEventListener('click', () => runNutrientCheck(true));

    document.getElementById('exportSheetsCsvBtn').addEventListener('click', exportSheetsCSV);
    document.getElementById('exportIcsBtn').addEventListener('click', exportAllIcs);
    document.getElementById('openGasModalBtn').addEventListener('click', openGasCodeModal);
    document.getElementById('syncGasNowBtn').addEventListener('click', syncToGasNow);

    document.addEventListener('click', (e) => {
      const gotoBtn = e.target.closest('[data-goto]');
      if (gotoBtn) { switchTab(gotoBtn.dataset.goto); return; }

      const jumpDev = e.target.closest('[data-jump-device]');
      if (jumpDev) {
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
      if (e.target.id === 'cancelProposalBtn') { currentProposal = null; renderPanelMap(); renderProposalResult(); return; }

      const tryModalCrop = e.target.closest('[data-try-crop-modal]');
      if (tryModalCrop) {
        closeModal(); switchTab('layout');
        document.getElementById('cropSearchInput').value = '';
        populateLayoutCropSelect('', tryModalCrop.dataset.tryCropModal);
        runOptimalProposal(); return;
      }

      const openBatchBtn = e.target.closest('[data-open-batch]');
      if (openBatchBtn) { openBatchModal(openBatchBtn.dataset.openBatch); return; }

      const harvBtn = e.target.closest('[data-harvest-batch]');
      if (harvBtn) { completeHarvestBatch(harvBtn.dataset.harvestBatch); return; }

      const delBtn = e.target.closest('[data-delete-batch]');
      if (delBtn) {
        state.batches = state.batches.filter(b => b.id !== delBtn.dataset.deleteBatch);
        saveState(); closeModal(); renderAll(); showToast('登録を削除しました'); return;
      }

      const delCustom = e.target.closest('[data-delete-custom-crop]');
      if (delCustom) {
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
      if (symBtn) { selectedSymptom = symBtn.dataset.symptom; renderSymptomGrid(); return; }
    });
  }

  initEvents();
  checkGate();
  renderAll();
  runNutrientCheck(false);
  initCloudSync();
})();
