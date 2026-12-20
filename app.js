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
        plantSpacingCm: Math.max(6, Math.round((pMin - 1) * 10) / 10),
        rowSpacingCm: Math.max(6, Math.round((pMin - 1) * 10) / 10)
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
      const sp = oc ? getRecommendedSpacing(oc, 'dense') : { plantSpacingCm: 10, rowSpacingCm: 10 };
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
      const effX = Math.max(0.5, sx - 0.4);
      const effY = Math.max(0.5, sy - 0.4);
      return ((dx * dx) / (effX * effX) + (dy * dy) / (effY * effY)) >= 0.98;
    }

    function solveWithSpacing(sx, sy, respectOccupiedScale = 1.0) {
      function canPlace(cand, placed) {
        if (respectOccupiedScale > 0) {
          for (const occ of occupiedList) {
            const reqX = ((sx + occ.plantSpacingCm) / 2) * respectOccupiedScale;
            const reqY = ((sy + occ.rowSpacingCm) / 2) * respectOccupiedScale;
            if (!hasClearance(cand, occ, reqX, reqY)) return false;
          }
        }
        for (const p of placed) {
          if (!hasClearance(cand, p, sx, sy)) return false;
        }
        return true;
      }

      const strats = [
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

      let bestLocal = { name: '千鳥配置', holes: [] };
      for (const fn of strats) {
        const res = fn();
        if (res.holes.length > bestLocal.holes.length) bestLocal = res;
      }
      return bestLocal;
    }

    // Greedy Max-Min Distance Dispersion: guarantees placing EXACTLY `need` holes as evenly spread as possible
    function pickMaxMinDispersed(need, seedHoles) {
      const targetN = Math.min(need, allEmpty.length);
      const chosen = [];
      const chosenKeys = new Set();
      // Start with evenly distributed subset of seedHoles if available, or farthest from occupied
      for (const h of seedHoles) {
        if (chosen.length >= targetN) break;
        const k = `${h.row}-${h.col}`;
        if (!chosenKeys.has(k)) { chosen.push(h); chosenKeys.add(k); }
      }
      if (chosen.length === 0 && allEmpty.length > 0) {
        // Pick first hole farthest from occupied (or top-left corner)
        let bestFirst = allEmpty[0];
        let bestDist = -1;
        for (const cand of allEmpty) {
          if (occupiedList.length === 0) { bestFirst = cand; break; }
          let minD = Infinity;
          for (const occ of occupiedList) {
            const d = distanceCm(device, cand, occ);
            if (d < minD) minD = d;
          }
          if (minD > bestDist) { bestDist = minD; bestFirst = cand; }
        }
        chosen.push(bestFirst);
        chosenKeys.add(`${bestFirst.row}-${bestFirst.col}`);
      }
      while (chosen.length < targetN) {
        let bestCand = null;
        let bestScore = -1;
        for (const cand of allEmpty) {
          const k = `${cand.row}-${cand.col}`;
          if (chosenKeys.has(k)) continue;
          let minD = Infinity;
          for (const p of chosen) {
            const d = distanceCm(device, cand, p);
            if (d < minD) minD = d;
          }
          for (const occ of occupiedList) {
            const d = distanceCm(device, cand, occ) * 0.92;
            if (d < minD) minD = d;
          }
          // Tie-breaker: prefer staggered parity for better airflow
          const score = minD + (((cand.row + cand.col) % 2 === 0) ? 0.01 : 0);
          if (score > bestScore) { bestScore = score; bestCand = cand; }
        }
        if (!bestCand) break;
        chosen.push(bestCand);
        chosenKeys.add(`${bestCand.row}-${bestCand.col}`);
      }
      return chosen;
    }

    let best = solveWithSpacing(targetPlantCm, targetRowCm, 1.0);
    let finalHoles = best.holes;
    let strategyName = best.name;
    let autoAdjustedForQty = false;
    let effectivePlantCm = targetPlantCm;
    let effectiveRowCm = targetRowCm;

    if (desiredQty && desiredQty > 0) {
      if (desiredQty <= best.holes.length) {
        // Evenly select desiredQty holes across the valid lattice
        finalHoles = pickMaxMinDispersed(desiredQty, []);
        // Keep lattice order if all selected from best.holes is wider
        const latticeSub = [...best.holes].sort((a, b) => a.col - b.col || a.row - b.row);
        const step = latticeSub.length / desiredQty;
        const evenLattice = [];
        const used = new Set();
        for (let i = 0; i < desiredQty; i++) {
          let idx = Math.min(latticeSub.length - 1, Math.floor(i * step));
          while (used.has(idx) && idx < latticeSub.length - 1) idx++;
          used.add(idx);
          evenLattice.push(latticeSub[idx]);
        }
        finalHoles = evenLattice;
      } else if (allEmpty.length > best.holes.length) {
        // GUARANTEE: Automatically find the widest spacing that fits ALL desiredQty (up to allEmpty.length)!
        const goalN = Math.min(desiredQty, allEmpty.length);
        let lo = 0.15, hi = 1.0;
        let bestFit = null;
        for (let iter = 0; iter < 12; iter++) {
          const mid = (lo + hi) / 2;
          const tryP = Math.max(1, targetPlantCm * mid);
          const tryR = Math.max(1, targetRowCm * mid);
          const res = solveWithSpacing(tryP, tryR, Math.min(1.0, mid));
          if (res.holes.length >= goalN) {
            bestFit = { res, sx: tryP, sy: tryR };
            lo = mid;
          } else {
            hi = mid;
          }
        }
        if (bestFit && bestFit.res.holes.length >= goalN) {
          const candHoles = bestFit.res.holes;
          if (candHoles.length > goalN) {
            const sortedCand = [...candHoles].sort((a, b) => a.col - b.col || a.row - b.row);
            const step = sortedCand.length / goalN;
            finalHoles = [];
            const used = new Set();
            for (let i = 0; i < goalN; i++) {
              let idx = Math.min(sortedCand.length - 1, Math.floor(i * step));
              while (used.has(idx) && idx < sortedCand.length - 1) idx++;
              used.add(idx);
              finalHoles.push(sortedCand[idx]);
            }
          } else {
            finalHoles = candHoles;
          }
          effectivePlantCm = Math.round(bestFit.sx * 10) / 10;
          effectiveRowCm = Math.round(bestFit.sy * 10) / 10;
        } else {
          // Exact Max-Min Dispersion fallback guarantees ALL goalN holes are placed evenly!
          finalHoles = pickMaxMinDispersed(goalN, best.holes);
        }
        autoAdjustedForQty = true;
        strategyName = `希望${goalN}株 均等最適配置（最大間隔を自動算出）`;
      }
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

    const colSkip = Math.max(1, Math.ceil((effectivePlantCm - 0.4) / Math.max(1, device.pitch_x_cm)));
    const rowSkip = Math.max(1, Math.ceil((effectiveRowCm - 0.4) / Math.max(1, device.pitch_y_cm)));

    return {
      strategyName,
      holes: finalHoles,
      maxPossible: Math.max(best.holes.length, finalHoles.length),
      emptyTotal: allEmpty.length,
      autoAdjustedForQty,
      standardMaxPossible: best.holes.length,
      targetPlantSpacingCm: targetPlantCm,
      targetRowSpacingCm: targetRowCm,
      actualMinDistCm: actualMinDist ? Math.round(actualMinDist * 10) / 10 : null,
      actualPlantSpacingCm: actualMinDx ? Math.round(actualMinDx * 10) / 10 : null,
      actualRowSpacingCm: actualMinDy ? Math.round(actualMinDy * 10) / 10 : null,
      colSkip,
      rowSkip
    };
  }

  // 論文・公設試データに基づく有効積算温度（GDD）＋光環境補正による高精度スケジュール算出
  const LIGHT_ENV_FACTORS = {
    led_std:  { factor: 1.00, label: 'LED標準（16h）' },
    led_high: { factor: 1.12, label: '強光LED・高DLI' },
    weak:     { factor: 0.85, label: 'やや弱光・窓際' }
  };

  function getCropEffectiveDailyGdd(crop, roomTempC = 20, lightEnv = 'led_std') {
    const baseT = crop?.base_temp_c != null ? Number(crop.base_temp_c) : 4.0;
    const t = Math.max(10, Math.min(32, Number(roomTempC) || 20));
    let rawEff = Math.max(2.5, t - baseT);
    // High-temperature stress damping above crop upper optimum (e.g. cool-season lettuce/spinach > 24C)
    const maxLim = crop?.temp_max_limit_c || 28;
    if (t > maxLim - 3) {
      const over = t - (maxLim - 3);
      rawEff = rawEff * Math.max(0.75, 1 - over * 0.04);
    }
    const lf = (LIGHT_ENV_FACTORS[lightEnv] || LIGHT_ENV_FACTORS.led_std).factor;
    return { baseT, roomTempC: t, lightEnv, lightFactor: lf, effDaily: rawEff * lf };
  }

  function getNurseryTransplantDays(crop, roomTempC = 20, lightEnv = 'led_std') {
    const daysSeedling = crop?.days_seedling || 0;
    if (daysSeedling <= 0) return 0;
    const g = getCropEffectiveDailyGdd(crop, roomTempC, lightEnv);
    if (crop.gdd_nursery_transplant > 0) {
      return Math.max(4, Math.round(crop.gdd_nursery_transplant / g.effDaily));
    }
    const [germMin, germMax] = parseRange(crop.days_germination);
    const germAvg = germMax > 0 ? (germMin + germMax) / 2 : 3;
    return Math.max(5, Math.min(daysSeedling - 3, Math.round(germAvg + 5.5)));
  }

  function calculateSchedule(crop, baseDate, dateType, roomTempC = 20, lightEnv = 'led_std') {
    const g = getCropEffectiveDailyGdd(crop, roomTempC, lightEnv);
    const hasSeedling = (crop.days_seedling || 0) > 0;
    let daysNursery = 0, daysSeedlingMin = 0, daysSeedlingMax = 0, daysSeedlingAvg = 0;

    if (hasSeedling) {
      daysNursery = getNurseryTransplantDays(crop, g.roomTempC, g.lightEnv);
      if (crop.gdd_transplant_min > 0 && crop.gdd_transplant_max > 0) {
        daysSeedlingMin = Math.max(daysNursery + 2, Math.round(crop.gdd_transplant_min / g.effDaily));
        daysSeedlingMax = Math.max(daysSeedlingMin + 2, Math.round(crop.gdd_transplant_max / g.effDaily));
        daysSeedlingAvg = Math.round((daysSeedlingMin + daysSeedlingMax) / 2);
      } else {
        daysSeedlingAvg = crop.days_seedling;
        daysSeedlingMin = Math.max(daysNursery + 2, daysSeedlingAvg - 2);
        daysSeedlingMax = daysSeedlingAvg + 2;
      }
    }

    let daysGrowMin = crop.days_transplant_to_harvest_min || 20;
    let daysGrowMax = crop.days_transplant_to_harvest_max || 30;
    if (crop.gdd_harvest_min > 0 && crop.gdd_harvest_max > 0) {
      daysGrowMin = Math.max(5, Math.round(crop.gdd_harvest_min / g.effDaily));
      daysGrowMax = Math.max(daysGrowMin + 2, Math.round(crop.gdd_harvest_max / g.effDaily));
    }
    const daysGrowAvg = Math.round((daysGrowMin + daysGrowMax) / 2);

    const transplantDate = dateType === 'transplant' ? baseDate : addDays(baseDate, daysSeedlingAvg);
    const sowDate = dateType === 'transplant' ? addDays(baseDate, -daysSeedlingAvg) : baseDate;
    const seedlingStart = daysNursery > 0 ? addDays(sowDate, daysNursery) : sowDate;
    const transplantDateMin = hasSeedling ? addDays(sowDate, daysSeedlingMin) : sowDate;
    const transplantDateMax = hasSeedling ? addDays(sowDate, daysSeedlingMax) : sowDate;

    return {
      sowDate,
      seedlingStart,
      transplantDate,
      transplantDateMin,
      transplantDateMax,
      harvestDate: addDays(transplantDate, daysGrowAvg),
      harvestDateMin: addDays(transplantDate, daysGrowMin),
      harvestDateMax: addDays(transplantDate, daysGrowMax),
      roomTempC: g.roomTempC,
      lightEnv: g.lightEnv,
      nurseryDays: daysNursery,
      seedlingDaysMin: daysSeedlingMin,
      seedlingDaysMax: daysSeedlingMax
    };
  }

  function estimateCurrentSeedlingNote(batch, crop) {
    if (!batch || !crop || !crop.days_seedling) return '';
    const today = todayISO();
    if (today >= batch.transplantDate) return '';
    const elapsed = Math.max(0, diffDays(batch.sowDate, today));
    const total = Math.max(1, diffDays(batch.sowDate, batch.transplantDate));
    const pct = Math.min(100, Math.round((elapsed / total) * 100));
    const left = Math.max(0, diffDays(today, batch.transplantDate));
    const targetLeaves = crop.transplant_leaves || '本葉2〜3枚';
    return `育苗${elapsed}日目（進度約${pct}%・定植目標：${targetLeaves}まであと約${left}日）`;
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
      nurseryBatches: [],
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
      nurseryBatches: [
        {
          id: 'nur_sample_1',
          cropId: (BASE_CROPS.find(c => c.id === 'lettuce_starfighter') || BASE_CROPS[0]).id,
          qty: 20,
          grower: '佐藤さん',
          ...calculateSchedule(BASE_CROPS.find(c => c.id === 'lettuce_starfighter') || BASE_CROPS[0], addDays(today, -10), 'sow', 20, 'led_std')
        }
      ],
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
    if (!Array.isArray(parsed.nurseryBatches)) parsed.nurseryBatches = [];
    if (!Array.isArray(parsed.harvestHistory)) parsed.harvestHistory = [];
    if (!Array.isArray(parsed.nutrientLogs)) parsed.nutrientLogs = [];
    if (!Array.isArray(parsed.quantLogs)) parsed.quantLogs = [];
    const validIds = new Set([...parsed.customCrops.map(c => c.id), ...BASE_CROPS.map(c => c.id)]);
    parsed.batches = parsed.batches.filter(b => validIds.has(b.cropId));
    parsed.nurseryBatches = parsed.nurseryBatches.filter(n => validIds.has(n.cropId));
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
      nurseryBatches: state.nurseryBatches || [],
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
          nurseryBatches: state.nurseryBatches || [],
          harvestHistory: state.harvestHistory,
          nutrientLogs: state.nutrientLogs,
          quantLogs: state.quantLogs || [],
          tankVolumes: state.tankVolumes || {},
          tankEcTargets: state.tankEcTargets || {},
          checkEcTargets: state.checkEcTargets || {}
        }, profile.name || 'メンバー');
      }
      scheduleGasAutoSave();
    }
  }

  let state = loadState();
  let currentProposal = null;
  let pendingNurseryId = null;
  let highlightedBatchId = null;
  let rackViewMode = '3d';
  let rack3dRot = { x: -18, y: -24 };
  let plannerMode = 'sale';
  let scheduleGrowerFilter = 'all';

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
          const keepVols = state.tankVolumes || {};
          const keepQuantEc = state.tankEcTargets || {};
          const keepCheckEc = state.checkEcTargets || {};
          state = normalizeState({
            ...remoteState,
            activeDeviceId: keepActive,
            tankVolumes: { ...keepVols, ...(remoteState.tankVolumes || {}) },
            tankEcTargets: { ...keepQuantEc, ...(remoteState.tankEcTargets || {}) },
            checkEcTargets: { ...keepCheckEc, ...(remoteState.checkEcTargets || {}) }
          });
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
    // Tasks from panel-free nursery boxes (播種箱・育苗箱)
    for (const n of (state.nurseryBatches || [])) {
      const crop = getCropById(n.cropId);
      if (!crop) continue;
      const dNur = n.seedlingStart && n.seedlingStart !== n.sowDate ? diffDays(today, n.seedlingStart) : null;
      const dTr = diffDays(today, n.transplantDate);
      if (dNur !== null && dNur >= -1 && dNur <= 5) {
        tasks.push({
          priority: dNur <= 0 ? 1 : 2,
          badge: dNur <= 0 ? '育苗移植の時期' : `移植あと${dNur}日`,
          badgeClass: 'badge-info',
          title: `【育苗移植】${crop.name}（${n.qty}株）を播種箱→育苗箱へ`,
          sub: `${n.grower} ・ 播種 ${formatJP(n.sowDate)} → 育苗移植 ${formatJP(n.seedlingStart)}（ウレタン底から主根/側根＆本葉出始め）`,
          nurseryId: n.id
        });
      }
      if (dTr <= 5) {
        tasks.push({
          priority: dTr <= 0 ? 1 : 2,
          badge: dTr <= 0 ? 'パネル定植適期！' : `定植あと${dTr}日`,
          badgeClass: dTr <= 0 ? 'badge-warn' : 'badge-info',
          title: `【パネルへ定植】育苗箱の${crop.name}（${n.qty}株）`,
          sub: `${n.grower} ・ 定植予測 ${formatJP(n.transplantDate)}（${crop.transplant_leaves || crop.transplant_timing}）— タップで配置へ`,
          nurseryId: n.id
        });
      }
    }
    tasks.sort((a, b) => a.priority - b.priority);
    document.getElementById('todayTaskCount').textContent = `${tasks.length}件`;
    document.getElementById('todayTasksList').innerHTML = tasks.length
      ? tasks.map(t => `
          <div class="row-card clickable" ${t.nurseryId ? `data-plant-nursery="${t.nurseryId}"` : `data-open-batch="${t.batchId}"`}>
            <div>
              <div style="font-weight:700; font-size:13.5px;">${t.title}</div>
              <div class="muted-text" style="font-size:12px;">${t.sub}</div>
            </div>
            <span class="badge ${t.badgeClass}">${t.badge}</span>
          </div>
        `).join('')
      : `<div class="empty-state">直近の急ぎタスクはありません。養液点検や次の作付け計画にご活用ください。</div>`;

    // Nursery Boxes List (播種箱・育苗箱：定植待ち)
    const nurListEl = document.getElementById('homeNurseryList');
    if (nurListEl) {
      const nurItems = state.nurseryBatches || [];
      nurListEl.innerHTML = nurItems.length
        ? nurItems.map(n => {
            const crop = getCropById(n.cropId);
            if (!crop) return '';
            const st = getBatchStage(n);
            const dTr = diffDays(today, n.transplantDate);
            const readyBadge = dTr <= 0 ? '<span class="badge badge-warn">定植適期！</span>' : `<span class="badge ${st.badgeClass}">${st.label}</span>`;
            const transRange = (n.transplantDateMin && n.transplantDateMax) ? `（幅 ${formatJP(n.transplantDateMin)}〜${formatJP(n.transplantDateMax)}）` : '';
            const harvRange = (n.harvestDateMin && n.harvestDateMax) ? `（幅 ${formatJP(n.harvestDateMin)}〜${formatJP(n.harvestDateMax)}）` : '';
            const estHarvG = n.qty * avgWeightG(crop);
            const canDel = isAdminUser() || ((profile.name || '').trim() && (profile.name || '').trim() === (n.grower || '').trim());
            return `
              <div class="row-card" style="display:block;">
                <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
                  <div>
                    <div style="font-weight:700; font-size:13.5px;">
                      ${crop.name}（<strong>${n.qty}株</strong>）<span class="muted-text" style="font-weight:500;">・${n.grower}</span>
                    </div>
                    <div class="muted-text" style="font-size:11.5px; margin-top:2px;">
                      ①播種 ${formatJP(n.sowDate)} → ②育苗移植 <strong>${formatJP(n.seedlingStart)}</strong> → ③定植予測 <strong style="color:var(--brand);">${formatJP(n.transplantDate)}</strong>${transRange}
                    </div>
                    <div class="muted-text" style="font-size:11.5px; margin-top:2px;">
                      ④収穫予定 <strong style="color:#8C5A1E;">${formatJP(n.harvestDate)}</strong>${harvRange}（見込 約${estHarvG.toLocaleString()}g）
                    </div>
                    <div class="muted-text" style="font-size:11px; margin-top:2px;">
                      定植サイン：${crop.transplant_leaves || crop.transplant_timing}（室温${n.roomTempC || 20}℃換算）
                    </div>
                  </div>
                  ${readyBadge}
                </div>
                <div style="display:flex; gap:6px; margin-top:8px; flex-wrap:wrap;">
                  <button type="button" class="btn btn-primary btn-sm" data-plant-nursery="${n.id}">パネルへ定植する（${n.qty}株）</button>
                  ${canDel ? `<button type="button" class="btn btn-secondary btn-sm" data-delete-nursery="${n.id}">削除</button>` : ''}
                </div>
              </div>
            `;
          }).join('')
        : `<div class="empty-state" style="padding:14px;">現在、育苗箱で定植待ちの苗はありません。「＋ 播種を登録」から次の作付けを先に準備できます。</div>`;
    }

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
    const roomTempC = parseFloat(document.getElementById('layoutRoomTempInput')?.value) || 20;
    const lightEnv = document.getElementById('layoutLightEnvSelect')?.value || 'led_std';

    const placement = computeOptimalPlacement(
      dev, crop, mode, desiredQty,
      isNaN(customPlant) ? null : customPlant,
      isNaN(customRow) ? null : customRow
    );

    // Shortage Smart Solver（パネルの物理空き穴自体が希望株数より少ないときだけ複数段分散を提案）
    let shortagePlans = null;
    if (desiredQty && desiredQty > placement.holes.length) {
      const shortage = desiredQty - placement.holes.length;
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
      shortagePlans = { desiredQty, shortage, splitAlloc, splitTotal, tightPlan: null };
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
      sched: calculateSchedule(crop, baseDate, dateType, roomTempC, lightEnv)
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
            ${placement.autoAdjustedForQty ? `<strong style="color:var(--brand);">希望 ${placement.holes.length}株 を確保するため最大間隔を自動最適化しました</strong>（標準間隔だと最大${placement.standardMaxPossible}株・やや密植のため通風・早採り意識）<br>` : ''}
            設定目安：株間 ${placement.targetPlantSpacingCm}cm × 条間 ${placement.targetRowSpacingCm}cm ／ 実配置：同列株間 <strong>${placement.actualPlantSpacingCm ?? '-'}cm</strong> ・ 列間条間 <strong>${placement.actualRowSpacingCm ?? '-'}cm</strong> ・ 最短距離 <strong>${placement.actualMinDistCm ?? '-'}cm</strong><br>
            対象穴：${holeLabelsPreview || '空きなし'}
          </span></div>
          <div class="check-row"><span class="badge ${tankCompat.status === 'ok' ? 'badge-ok' : tankCompat.status === 'warn' ? 'badge-warn' : 'badge-danger'}">タンク</span><span>${tankCompat.text}</span></div>
          <div class="check-row"><span class="badge badge-info">精密 定植・収穫予測</span><span>
            ①播種 <strong>${formatJP(sched.sowDate)}</strong> → ②<strong style="color:#2B6380;">育苗移植 ${formatJP(sched.seedlingStart)}</strong>（播種から約${sched.nurseryDays ?? getNurseryTransplantDays(crop)}日・ウレタン底から主根/側根＆本葉出始め）<br>
            → ③<strong style="color:var(--brand);">定植予測 ${formatJP(sched.transplantDate)}</strong>（<strong>予測幅 ${formatJP(sched.transplantDateMin || sched.transplantDate)}〜${formatJP(sched.transplantDateMax || sched.transplantDate)}</strong> ／ 目安：<strong>${crop.transplant_leaves || crop.transplant_timing}</strong>）<br>
            → ④収穫予定 <strong>${formatJP(sched.harvestDate)}</strong>（幅：${formatJP(sched.harvestDateMin)}〜${formatJP(sched.harvestDateMax)}／見込約${estWeightTotal.toLocaleString()}g）<br>
            <span class="muted-text" style="font-size:11px;">計算条件：室温 ${sched.roomTempC || 20}℃ ・ ${(LIGHT_ENV_FACTORS[sched.lightEnv] || LIGHT_ENV_FACTORS.led_std).label} ・ 基準温度 ${crop.base_temp_c ?? 4}℃${crop.gdd_transplant_min ? ` ・ 定植必要積算温度 ${crop.gdd_transplant_min}〜${crop.gdd_transplant_max}℃日` : ''}</span>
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
    if (pendingNurseryId) {
      state.nurseryBatches = (state.nurseryBatches || []).filter(n => n.id !== pendingNurseryId);
      pendingNurseryId = null;
    }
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
    if (pendingNurseryId) {
      state.nurseryBatches = (state.nurseryBatches || []).filter(n => n.id !== pendingNurseryId);
      pendingNurseryId = null;
    }
    saveState();
    const cropName = getCropById(newBatch.cropId)?.name || '作物';
    currentProposal = null;
    renderAll();
    showToast(`${cropName}（${newBatch.holes.length}株）を装置へ定植登録しました`);
  }

  function openAddNurseryModal() {
    const all = getAllCrops();
    openModal('NURSERY BOX', '播種箱・育苗箱へ種まきを登録', `
      <p class="muted-text" style="margin-top:0; font-size:12px;">パネルの穴を使わずに種まき・育苗を記録します。定植日が来たら1タップで希望株数どおりパネルへ配置できます。</p>
      <div class="form-grid">
        <div class="field full">
          <label>作物を検索（ひらがな・カタカナ・漢字OK）</label>
          <input class="input" id="nurSearchInput" type="text" placeholder="例：こまつな、青梗菜、スターファイター、フリル、水菜…">
        </div>
        <div class="field full">
          <label>作物</label>
          <select class="select" id="nurCropSelect">${all.map(c => `<option value="${c.id}">${c.name}（定植サイン：${c.transplant_leaves || '本葉2〜3枚'}）</option>`).join('')}</select>
        </div>
        <div class="field"><label>播種する株数</label><input class="input" id="nurQtyInput" type="number" min="1" max="200" value="20"></div>
        <div class="field"><label>担当者</label><input class="input" id="nurGrowerInput" value="${profile.name || '佐藤さん'}"></div>
        <div class="field"><label>播種日</label><input class="input" id="nurSowDateInput" type="date" value="${todayISO()}"></div>
        <div class="field"><label>育苗室の平均室温 (℃)</label><input class="input" id="nurRoomTempInput" type="number" step="0.5" min="10" max="32" value="${document.getElementById('layoutRoomTempInput')?.value || 20}"></div>
      </div>
      <div id="nurPreviewBox" class="proposal-box" style="margin-top:10px; font-size:12px;"></div>
      <button class="btn btn-primary btn-block" style="margin-top:12px;" id="confirmNurseryBtn">育苗箱へ登録する</button>
    `);

    const updatePreview = () => {
      const c = getCropById(document.getElementById('nurCropSelect')?.value);
      const sd = document.getElementById('nurSowDateInput')?.value || todayISO();
      const rt = parseFloat(document.getElementById('nurRoomTempInput')?.value) || 20;
      const le = document.getElementById('layoutLightEnvSelect')?.value || 'led_std';
      if (!c) return;
      const sc = calculateSchedule(c, sd, 'sow', rt, le);
      document.getElementById('nurPreviewBox').innerHTML = `
        <strong>予測スケジュール（室温${rt}℃・基準温度${c.base_temp_c ?? 4}℃）：</strong><br>
        ①播種 <strong>${formatJP(sc.sowDate)}</strong> → ②育苗移植 <strong style="color:#2B6380;">${formatJP(sc.seedlingStart)}</strong>（約${sc.nurseryDays}日後）<br>
        → ③定植予測 <strong style="color:var(--brand);">${formatJP(sc.transplantDate)}</strong>（幅 ${formatJP(sc.transplantDateMin)}〜${formatJP(sc.transplantDateMax)}・${c.transplant_leaves || c.transplant_timing}）<br>
        → ④収穫予定 <strong style="color:#8C5A1E;">${formatJP(sc.harvestDate)}</strong>（幅 ${formatJP(sc.harvestDateMin)}〜${formatJP(sc.harvestDateMax)}）
      `;
    };
    document.getElementById('nurSearchInput')?.addEventListener('input', (e) => {
      const hits = all.filter(c => matchesCropSearch(c, e.target.value));
      const sel = document.getElementById('nurCropSelect');
      sel.innerHTML = hits.length
        ? hits.map(c => `<option value="${c.id}">${c.name}（${c.transplant_leaves || '本葉2〜3枚'}）</option>`).join('')
        : `<option value="">該当なし</option>`;
      updatePreview();
    });
    ['nurCropSelect', 'nurSowDateInput', 'nurRoomTempInput'].forEach(id => {
      document.getElementById(id)?.addEventListener('change', updatePreview);
      document.getElementById(id)?.addEventListener('input', updatePreview);
    });
    updatePreview();

    document.getElementById('confirmNurseryBtn').addEventListener('click', () => {
      const c = getCropById(document.getElementById('nurCropSelect').value);
      if (!c) return;
      const qty = Math.max(1, parseInt(document.getElementById('nurQtyInput').value, 10) || 20);
      const grower = (document.getElementById('nurGrowerInput').value || profile.name || '担当者').trim();
      const sd = document.getElementById('nurSowDateInput').value || todayISO();
      const rt = parseFloat(document.getElementById('nurRoomTempInput').value) || 20;
      const le = document.getElementById('layoutLightEnvSelect')?.value || 'led_std';
      const sched = calculateSchedule(c, sd, 'sow', rt, le);
      state.nurseryBatches = state.nurseryBatches || [];
      state.nurseryBatches.unshift({
        id: 'nur_' + Date.now(),
        cropId: c.id,
        qty,
        grower,
        ...sched
      });
      saveState(); closeModal(); renderAll();
      showToast(`${c.name}（${qty}株）を播種箱・育苗箱に登録しました`);
    });
  }

  function startTransplantFromNursery(nurseryId) {
    const n = (state.nurseryBatches || []).find(x => x.id === nurseryId);
    if (!n) return;
    pendingNurseryId = n.id;
    switchTab('layout');
    document.getElementById('cropSearchInput').value = '';
    populateLayoutCropSelect('', n.cropId);
    document.getElementById('layoutQtyInput').value = n.qty;
    document.getElementById('layoutGrowerInput').value = n.grower;
    document.getElementById('layoutDateType').value = 'transplant';
    document.getElementById('layoutBaseDate').value = todayISO();
    if (n.roomTempC) document.getElementById('layoutRoomTempInput').value = n.roomTempC;
    if (n.lightEnv) document.getElementById('layoutLightEnvSelect').value = n.lightEnv;
    runOptimalProposal();
    showToast(`育苗箱の ${getCropById(n.cropId)?.name}（${n.qty}株）を定植プレビューしました！段を選んで登録してください`);
  }

  // ---------- Sale Event Reverse & Year-Round Rotation Planner ----------
  function calculateFromHarvestDate(crop, targetHarvestDate, roomTempC = 20, lightEnv = 'led_std') {
    const g = getCropEffectiveDailyGdd(crop, roomTempC, lightEnv);
    const hasSeedling = (crop.days_seedling || 0) > 0;
    let daysNursery = 0, daysSeedlingMin = 0, daysSeedlingMax = 0, daysSeedlingAvg = 0;
    if (hasSeedling) {
      daysNursery = getNurseryTransplantDays(crop, g.roomTempC, g.lightEnv);
      if (crop.gdd_transplant_min > 0 && crop.gdd_transplant_max > 0) {
        daysSeedlingMin = Math.max(daysNursery + 2, Math.round(crop.gdd_transplant_min / g.effDaily));
        daysSeedlingMax = Math.max(daysSeedlingMin + 2, Math.round(crop.gdd_transplant_max / g.effDaily));
        daysSeedlingAvg = Math.round((daysSeedlingMin + daysSeedlingMax) / 2);
      } else {
        daysSeedlingAvg = crop.days_seedling;
        daysSeedlingMin = Math.max(daysNursery + 2, daysSeedlingAvg - 2);
        daysSeedlingMax = daysSeedlingAvg + 2;
      }
    }
    let daysGrowMin = crop.days_transplant_to_harvest_min || 20;
    let daysGrowMax = crop.days_transplant_to_harvest_max || 30;
    if (crop.gdd_harvest_min > 0 && crop.gdd_harvest_max > 0) {
      daysGrowMin = Math.max(5, Math.round(crop.gdd_harvest_min / g.effDaily));
      daysGrowMax = Math.max(daysGrowMin + 2, Math.round(crop.gdd_harvest_max / g.effDaily));
    }
    const daysGrowAvg = Math.round((daysGrowMin + daysGrowMax) / 2);
    const transplantDate = addDays(targetHarvestDate, -daysGrowAvg);
    const sowDate = addDays(transplantDate, -daysSeedlingAvg);
    const seedlingStart = daysNursery > 0 ? addDays(sowDate, daysNursery) : sowDate;
    return {
      sowDate,
      seedlingStart,
      transplantDate,
      transplantDateMin: hasSeedling ? addDays(sowDate, daysSeedlingMin) : sowDate,
      transplantDateMax: hasSeedling ? addDays(sowDate, daysSeedlingMax) : sowDate,
      harvestDate: targetHarvestDate,
      harvestDateMin: addDays(transplantDate, daysGrowMin),
      harvestDateMax: addDays(transplantDate, daysGrowMax),
      roomTempC: g.roomTempC,
      lightEnv: g.lightEnv,
      nurseryDays: daysNursery,
      seedlingDaysAvg: daysSeedlingAvg,
      growDaysAvg: daysGrowAvg
    };
  }

  function evaluateRackFreeByDate(targetDate, crop) {
    return getDevices().map(d => {
      const ev = evaluateDeviceCompatibility(d, crop);
      const devBatches = state.batches.filter(b => b.deviceId === d.id);
      const occNow = devBatches.reduce((s, b) => s + b.holes.length, 0);
      const freeNow = Math.max(0, d.total_holes - occNow);
      const freeingBatches = devBatches.filter(b => b.harvestDate <= targetDate);
      const freeingHoles = freeingBatches.reduce((s, b) => s + b.holes.length, 0);
      return {
        dev: d,
        suit: ev.suit,
        suitStatus: ev.suitStatus,
        freeNow,
        freeingHoles,
        totalFreeByDate: freeNow + freeingHoles,
        nextFreeDate: freeingBatches.length ? freeingBatches.sort((a, b) => a.harvestDate.localeCompare(b.harvestDate))[0].harvestDate : null
      };
    });
  }

  function populatePlannerSelectors() {
    const sel = document.getElementById('planCropSelect');
    if (!sel) return;
    const prev = sel.value;
    const all = getAllCrops();
    sel.innerHTML = all.map(c => `<option value="${c.id}">${c.name}（定植目安：${c.transplant_leaves || '本葉2〜3枚'}）</option>`).join('');
    if (prev && all.some(c => c.id === prev)) sel.value = prev;

    const dateIn = document.getElementById('planSaleDateInput');
    if (dateIn && !dateIn.value) {
      dateIn.value = addDays(todayISO(), 40);
    }
  }

  function renderPlannerOutput() {
    const outEl = document.getElementById('plannerOutput');
    if (!outEl) return;
    const crop = getCropById(document.getElementById('planCropSelect')?.value || BASE_CROPS[0].id);
    if (!crop) return;

    const qty = Math.max(1, parseInt(document.getElementById('planQtyInput')?.value, 10) || 20);
    const roomTempC = parseFloat(document.getElementById('planRoomTempInput')?.value) || 20;
    const lightEnv = document.getElementById('planLightEnvSelect')?.value || 'led_std';
    const today = todayISO();

    document.getElementById('planSaleDateField').style.display = plannerMode === 'sale' ? 'flex' : 'none';
    document.getElementById('planIntervalField').style.display = plannerMode === 'yearround' ? 'flex' : 'none';
    const wdField = document.getElementById('planWeekdayField');
    if (wdField) wdField.style.display = plannerMode === 'yearround' ? 'flex' : 'none';
    document.querySelectorAll('[data-planner-mode]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.plannerMode === plannerMode);
    });

    if (plannerMode === 'sale') {
      const targetSaleDate = document.getElementById('planSaleDateInput')?.value || addDays(today, 40);
      const sc = calculateFromHarvestDate(crop, targetSaleDate, roomTempC, lightEnv);
      const daysUntilSow = diffDays(today, sc.sowDate);
      const daysUntilTrans = diffDays(today, sc.transplantDate);
      const estG = qty * avgWeightG(crop);

      const rackChecks = evaluateRackFreeByDate(sc.transplantDate, crop);
      const bestTiers = rackChecks.filter(r => r.suitStatus === 'ok' && r.totalFreeByDate >= qty);
      const totalRackFreeByDate = rackChecks.filter(r => r.suitStatus === 'ok').reduce((s, r) => s + r.totalFreeByDate, 0);

      let sowAlertHtml = '';
      if (daysUntilSow < 0) {
        const earliest = calculateSchedule(crop, today, 'sow', roomTempC, lightEnv);
        sowAlertHtml = `<div class="shortage-box" style="margin:0 0 10px;"><strong>⚠️ 播種期限を ${Math.abs(daysUntilSow)}日 過ぎています！</strong><br>今日（${formatJP(today)}）種をまくと、収穫見込は <strong>${formatJP(earliest.harvestDate)}頃</strong>（幅 ${formatJP(earliest.harvestDateMin)}〜${formatJP(earliest.harvestDateMax)}）になります。すでに育苗中の苗があれば <strong>${formatJP(sc.transplantDate)}頃</strong> までに定植すれば間に合います。</div>`;
      } else if (daysUntilSow <= 5) {
        sowAlertHtml = `<div class="shortage-box" style="margin:0 0 10px;"><strong>🔔 まもなく種まき時期です！</strong> ${daysUntilSow === 0 ? '今日' : `あと${daysUntilSow}日後`}（<strong>${formatJP(sc.sowDate)}</strong>）に播種箱へ種まきすると販売会にピッタリ合います。</div>`;
      }

      const calSowUrl = buildGoogleCalendarUrl(`【販売会向け播種】${crop.name}（${qty}株）`, sc.sowDate, `販売会目標：${targetSaleDate}\n育苗移植予定：${sc.seedlingStart}\n定植予定：${sc.transplantDate}`);
      const calTrUrl = buildGoogleCalendarUrl(`【販売会向け定植】${crop.name}（${qty}株）`, sc.transplantDate, `販売会目標：${targetSaleDate}\n目安：${crop.transplant_leaves || crop.transplant_timing}`);

      outEl.innerHTML = `
        <div class="proposal-box ${daysUntilSow < 0 ? 'warn' : ''}">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
            <strong style="font-size:14px;">${formatJP(targetSaleDate)} の販売会向け逆算（${crop.name}・${qty}株／約${(estG / 1000).toFixed(1)}kg）</strong>
            <span class="badge ${daysUntilSow < 0 ? 'badge-warn' : 'badge-ok'}">${daysUntilSow < 0 ? '急ぎ・要調整' : daysUntilSow === 0 ? '今日が播種日！' : `播種まであと${daysUntilSow}日`}</span>
          </div>
          ${sowAlertHtml}
          <div class="detail-grid" style="grid-template-columns:repeat(4,1fr); margin:6px 0 10px;">
            <div class="detail-cell"><span>①播種日</span><strong style="color:${daysUntilSow <= 5 ? 'var(--accent-warn)' : 'var(--ink)'};">${formatJP(sc.sowDate)}</strong></div>
            <div class="detail-cell"><span>②育苗移植</span><strong style="color:#2B6380;">${sc.nurseryDays > 0 ? formatJP(sc.seedlingStart) : '直まき'}</strong></div>
            <div class="detail-cell"><span>③パネル定植</span><strong style="color:var(--brand);">${formatJP(sc.transplantDate)}</strong></div>
            <div class="detail-cell"><span>④販売会収穫</span><strong>${formatJP(sc.harvestDate)}</strong></div>
          </div>

          <div class="advice-section-box" style="margin-top:0; margin-bottom:10px;">
            <div class="advice-section-title">今植えているパネルが定植日（${formatJP(sc.transplantDate)}・${daysUntilTrans >= 0 ? `あと${daysUntilTrans}日` : `${Math.abs(daysUntilTrans)}日前`}）までに空くかチェック</div>
            <div style="display:flex; flex-direction:column; gap:4px; font-size:12px;">
              ${rackChecks.map(r => {
                const ok = r.suitStatus === 'ok' && r.totalFreeByDate >= qty;
                return `<div>${ok ? '✅' : r.suitStatus === 'ok' ? '⚠️' : '—'} <strong>${r.dev.short_name}</strong>：現在空き ${r.freeNow}穴${r.freeingHoles > 0 ? ` ＋ 定植日までに収穫で +${r.freeingHoles}穴空き` : ''} ＝ <strong>計 ${r.totalFreeByDate}穴空き見込</strong>${ok ? `（${qty}株定植OK）` : ''}</div>`;
              }).join('')}
              ${bestTiers.length === 0 && totalRackFreeByDate >= qty ? `<div style="color:var(--brand); font-weight:600; margin-top:2px;">💡 1段だけでは不足しますが、複数段合計で ${totalRackFreeByDate}穴空くため分散定植なら ${qty}株 間に合います！</div>` : ''}
            </div>
          </div>

          <div style="display:flex; flex-wrap:wrap; gap:6px;">
            <button type="button" class="btn btn-primary btn-sm" id="reserveSaleToNurseryBtn">この逆算計画を「播種箱・育苗箱」へ登録</button>
            <a class="btn btn-secondary btn-sm" href="${calSowUrl}" target="_blank" rel="noopener">播種日をカレンダー登録</a>
            <a class="btn btn-soft btn-sm" href="${calTrUrl}" target="_blank" rel="noopener">定植日をカレンダー登録</a>
          </div>
        </div>
      `;
    } else {
      // Monthly 4-week calendar year-round rotation mode (月1回 / 月2回 / 月3回 / 月4回=毎週)
      const MONTHLY_PATTERNS = {
        m1: { label: '毎月1回（第1週）', weeks: [1], perMonth: 1, note: '毎月 第1週に1回収穫します。定植〜収穫が約30日以内なら常に1回転分の穴だけで無理なく回せます。' },
        m2: { label: '毎月2回（第1・第3週）', weeks: [1, 3], perMonth: 2, note: '毎月 第1週・第3週の2回収穫（隔週）。必要穴数が抑えられ、他の野菜とも両立しやすい定番ペースです。' },
        m3: { label: '毎月3回（第1〜3週・第4週お休み）', weeks: [1, 2, 3], perMonth: 3, note: '1ヶ月4週のうち第1〜3週に必ず収穫し、第4週は清掃・調整・予備週にできます。3週連続になるためピーク時の必要穴数は毎週（月4回）とほぼ同じですが、第4週で確実にリセットできるのが強みです。' },
        m4: { label: '毎月4回＝毎週（第1〜4週すべて）', weeks: [1, 2, 3, 4], perMonth: 4, note: '毎月 第1〜4週のすべてで毎週収穫するフル稼働ペースです（5週目がある月だけ予備・休養週になります）。月3回より年間12回多く出荷できます。' }
      };
      const patKey = document.getElementById('planIntervalSelect')?.value || 'm2';
      const pat = MONTHLY_PATTERNS[patKey] || MONTHLY_PATTERNS.m2;
      const weekday = parseInt(document.getElementById('planWeekdaySelect')?.value ?? '5', 10);
      const wdNames = ['日', '月', '火', '水', '木', '金', '土'];

      function nthWeekdayISO(year, month0, wd, nth) {
        const first = new Date(year, month0, 1);
        const offset = (wd - first.getDay() + 7) % 7;
        const day = 1 + offset + (nth - 1) * 7;
        const d = new Date(year, month0, day);
        if (d.getMonth() !== month0) return null;
        return formatDateISO(d);
      }

      // Generate real upcoming monthly-week schedules over next 5 months
      const nowDt = new Date(today + 'T00:00:00');
      const allUpcoming = [];
      for (let mOff = 0; mOff < 6; mOff++) {
        const ref = new Date(nowDt.getFullYear(), nowDt.getMonth() + mOff, 1);
        const y = ref.getFullYear(), m0 = ref.getMonth();
        for (const wNum of pat.weeks) {
          const harvIso = nthWeekdayISO(y, m0, weekday, wNum);
          if (!harvIso) continue;
          const sc = calculateFromHarvestDate(crop, harvIso, roomTempC, lightEnv);
          if (sc.sowDate >= today) {
            allUpcoming.push({ month: m0 + 1, weekNum: wNum, ...sc });
          }
        }
      }

      // Simulate exact steady-state max concurrent batches across a full 3-month window
      let maxPanelBatches = 1, maxNurseryBatches = 0;
      if (allUpcoming.length >= 2) {
        const simStart = allUpcoming[Math.min(1, allUpcoming.length - 1)].sowDate;
        const simEnd = allUpcoming[allUpcoming.length - 1].harvestDate;
        const spanDays = Math.min(120, Math.max(1, diffDays(simStart, simEnd)));
        for (let d = 0; d <= spanDays; d++) {
          const cur = addDays(simStart, d);
          let pCnt = 0, nCnt = 0;
          for (const item of allUpcoming) {
            if (cur >= item.transplantDate && cur < item.harvestDate) pCnt++;
            if (item.sowDate !== item.transplantDate && cur >= item.sowDate && cur < item.transplantDate) nCnt++;
          }
          if (pCnt > maxPanelBatches) maxPanelBatches = pCnt;
          if (nCnt > maxNurseryBatches) maxNurseryBatches = nCnt;
        }
      }

      const neededPanelHoles = maxPanelBatches * qty;
      const neededNurserySlots = maxNurseryBatches * qty;
      const compatibleTotalHoles = getDevices()
        .filter(d => evaluateDeviceCompatibility(d, crop).suitStatus === 'ok')
        .reduce((s, d) => s + d.total_holes, 0);
      const canRunOnRack = compatibleTotalHoles >= neededPanelHoles;
      const monthlyKg = ((qty * avgWeightG(crop) * pat.perMonth) / 1000).toFixed(1);
      const displayCycles = allUpcoming.slice(0, 6);
      const firstCycle = displayCycles[0] || null;

      const weekBarHtml = [1, 2, 3, 4].map(w => {
        const on = pat.weeks.includes(w);
        return `<div class="week-cell ${on ? 'active' : ''}"><span>第${w}週(${wdNames[weekday]})</span>${on ? '🥬 収穫あり' : (w === 4 && patKey === 'm3' ? '🧹 清掃・予備' : '— お休み')}</div>`;
      }).join('');

      outEl.innerHTML = `
        <div class="proposal-box ${canRunOnRack ? '' : 'warn'}">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
            <strong style="font-size:14px;">${crop.name}｜${pat.label}・各${qty}株（年${pat.perMonth * 12}回収穫）</strong>
            <span class="badge ${canRunOnRack ? 'badge-ok' : 'badge-warn'}">${canRunOnRack ? '学校の3段ラックで周年OK' : '株数やや過多・調整推奨'}</span>
          </div>

          <div class="week-pattern-bar">${weekBarHtml}</div>
          <div class="muted-text" style="font-size:11.5px; margin-bottom:8px;">${pat.note}</div>

          <div class="quant-grid" style="margin:8px 0;">
            <div class="quant-kpi">
              <span>ピーク時にパネルで必要な穴数</span>
              <strong>${neededPanelHoles}穴（最大${maxPanelBatches}回同時）</strong>
              <small>適合ラック計 ${compatibleTotalHoles}穴 ／ 月産目安 約${monthlyKg}kg</small>
            </div>
            <div class="quant-kpi">
              <span>育苗箱で同時に育てる株数</span>
              <strong style="color:#2B6380;">${neededNurserySlots}株（最大${maxNurseryBatches}回同時）</strong>
              <small>毎回 ${wdNames[weekday]}曜収穫に向けて逆算播種</small>
            </div>
          </div>

          <div style="font-size:12px; font-weight:700; margin-top:6px;">直近6回分の月・週別リレー日程（今から間に合う最短スタート）</div>
          <table class="relay-table">
            <thead>
              <tr><th>出荷週</th><th>①播種</th><th>②育苗移植</th><th>③定植予測</th><th>④収穫(${wdNames[weekday]})</th></tr>
            </thead>
            <tbody>
              ${displayCycles.map(cy => `
                <tr>
                  <td><strong>${cy.month}月 第${cy.weekNum}週</strong></td>
                  <td>${formatJP(cy.sowDate)}</td>
                  <td style="color:#2B6380;">${cy.nurseryDays > 0 ? formatJP(cy.seedlingStart) : '直まき'}</td>
                  <td><strong>${formatJP(cy.transplantDate)}</strong></td>
                  <td style="color:var(--brand); font-weight:700;">${formatJP(cy.harvestDate)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>

          ${firstCycle ? `
            <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:10px;">
              <button type="button" class="btn btn-primary btn-sm" id="startYearRoundCycle1Btn" data-yr-harv="${firstCycle.harvestDate}">最初の回（${firstCycle.month}月第${firstCycle.weekNum}週向け・播種${formatJP(firstCycle.sowDate)}）を育苗箱へ登録</button>
            </div>
          ` : ''}
        </div>
      `;
    }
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
          const nurseryDays = b.nurseryDays ?? getNurseryTransplantDays(crop, b.roomTempC || 20, b.lightEnv || 'led_std');
          const seedNote = estimateCurrentSeedlingNote(b, crop);
          const transRange = (b.transplantDateMin && b.transplantDateMax && b.transplantDateMin !== b.transplantDateMax)
            ? `（幅 ${formatJP(b.transplantDateMin)}〜${formatJP(b.transplantDateMax)}）` : '';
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
                <div class="detail-cell"><span>③定植予測</span><strong>${formatJP(b.transplantDate)}</strong></div>
                <div class="detail-cell"><span>④収穫予定</span><strong style="color:var(--brand);">${formatJP(b.harvestDate)}</strong></div>
              </div>
              <div class="muted-text" style="font-size:11px; margin-bottom:8px;">
                定植予測${transRange}：<strong>${crop.transplant_leaves || crop.transplant_timing}</strong>（室温${b.roomTempC || 20}℃・基準温度${crop.base_temp_c ?? 4}℃換算）
                ${seedNote ? `<br><strong style="color:var(--brand);">${seedNote}</strong>` : ''}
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

  // ---------- Render: NUTRIENT & QUANTITATIVE MANAGEMENT ----------
  function populateNutrientSelectors() {
    const devSel = document.getElementById('checkDeviceSelect');
    if (devSel) {
      const prevDev = devSel.value;
      devSel.innerHTML = getDevices().map(d => `<option value="${d.id}">${d.name}（${d.tank_name}）</option>`).join('');
      if (prevDev && getDevices().some(d => d.id === prevDev)) devSel.value = prevDev;
      syncCheckTargetEcInputs(devSel.value);
    }
    const qDevSel = document.getElementById('quantDeviceSelect');
    if (qDevSel) {
      const prevQ = qDevSel.value;
      qDevSel.innerHTML = getDevices().map(d => `<option value="${d.id}">${d.name}（${d.tank_name}）</option>`).join('');
      if (prevQ && getDevices().some(d => d.id === prevQ)) qDevSel.value = prevQ;
      syncQuantTankVolInput(qDevSel.value);
    }
    renderQuantTankSummary();
  }

  // ---------- Quantitative Nutrient Management (簡易・量的管理法＆次回施肥予測) ----------
  // Convert either µS/cm (e.g. 1200) or mS/cm (e.g. 1.2) cleanly into mS/cm
  function normalizeEcMs(rawVal) {
    const v = parseFloat(rawVal);
    if (isNaN(v) || v < 0) return 1.2;
    return v >= 20 ? Math.round((v / 1000) * 100) / 100 : Math.round(v * 100) / 100;
  }

  function formatEcBoth(msVal) {
    const ms = normalizeEcMs(msVal);
    return `${ms.toFixed(2).replace(/0$/, '')} mS/cm（EC ${Math.round(ms * 1000)}）`;
  }

  // Exact official school stock-solution ratios verified from school manual photos:
  // school_s1_2: OATハウスS1号 (75g/L, N 9.0% = 6.75mgN/mL) + 2号 (100g/L, N 11.0% = 11.0mgN/mL) in 2:1 ratio -> 24.5mgN per (S1 2mL + 2号 1mL)
  const FERT_PRESETS = {
    school_s1_2: {
      label: '学校標準：OATハウス S1号(75g/L)＋2号(100g/L)（比率2:1）',
      isSchool2to1: true,
      nPerSet: 24.5, // 1セット = S1号原液 2mL + 2号原液 1mL
      g1Per1000mgN: 6.122, // 1.5g / 245mgN * 1000
      g2Per1000mgN: 4.082, // 1.0g / 245mgN * 1000
      unitLabel: 'S1号／2号'
    },
    oat_a:    { label: 'OATハウス A処方（100倍原液）', nPerMl: 26, g1Per1000mgN: 5.77, g2Per1000mgN: 3.85, unitLabel: '1号・2号原液 各' },
    hyponica: { label: 'ハイポニカ液肥（500倍標準）',  nPerMl: 50, g1Per1000mgN: null, g2Per1000mgN: null, unitLabel: 'A・B液 各' },
    custom:   { label: 'カスタム液肥',                 nPerMl: 24.5, g1Per1000mgN: null, g2Per1000mgN: null, unitLabel: '原液' }
  };

  function calcDoseFromN(nMg, preset, customNPerMl) {
    if (preset.isSchool2to1) {
      const sets = nMg / preset.nPerSet;
      const s1Ml = Math.round(sets * 2 * 10) / 10;
      const n2Ml = Math.round(sets * 1 * 10) / 10;
      return {
        primaryText: `S1号 ${s1Ml}mL ＋ 2号 ${n2Ml}mL`,
        shortText: `S1:${s1Ml}mL / 2号:${n2Ml}mL`,
        s1Ml, n2Ml, totalMl: Math.round((s1Ml + n2Ml) * 10) / 10
      };
    }
    const perMl = preset === FERT_PRESETS.custom ? Math.max(1, customNPerMl) : preset.nPerMl;
    const ml = Math.round((nMg / perMl) * 10) / 10;
    return {
      primaryText: `${preset.unitLabel} ${ml} mL`,
      shortText: `${ml}mL`,
      s1Ml: ml, n2Ml: ml, totalMl: ml
    };
  }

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

  // School manual verified EC calibration: 122.5 mgN/L = EC 1200 (1.2 mS/cm) -> 102.083 mgN per (mS/cm * L)
  const N_MG_PER_MS_PER_L = 122.5 / 1.2;

  function getSavedTankVolume(tankId) {
    state.tankVolumes = state.tankVolumes || {};
    const v = parseFloat(state.tankVolumes[tankId]);
    return Number.isFinite(v) && v >= 1 ? v : 20;
  }

  function parseOptionalEcMs(rawVal) {
    const s = String(rawVal ?? '').trim();
    if (!s) return null;
    const v = parseFloat(s);
    if (!Number.isFinite(v) || v < 0) return null;
    return v >= 20 ? Math.round((v / 1000) * 100) / 100 : Math.round(v * 100) / 100;
  }

  let lastSyncedQuantTankId = null;
  function syncQuantTankVolInput(devId, forceDays = false) {
    const dev = getDeviceById(devId);
    if (!dev) return;
    const switchedTank = lastSyncedQuantTankId !== dev.tank_id;
    lastSyncedQuantTankId = dev.tank_id;
    const volEl = document.getElementById('quantTankVolInput');
    if (volEl) volEl.value = getSavedTankVolume(dev.tank_id);
    const daysEl = document.getElementById('quantDaysInput');
    if (daysEl && (switchedTank || forceDays)) {
      const prevFertLog = (state.quantLogs || []).find(l => l.tankId === dev.tank_id && (l.nowN_mg || 0) > 0);
      if (prevFertLog) {
        daysEl.value = Math.max(0, diffDays(prevFertLog.date, todayISO()));
      }
    }
    state.tankEcTargets = state.tankEcTargets || {};
    const savedEc = state.tankEcTargets[dev.tank_id] || {};
    const tEl = document.getElementById('quantTargetEcInput');
    const lEl = document.getElementById('quantLowerEcInput');
    if (tEl && (switchedTank || document.activeElement !== tEl)) tEl.value = savedEc.targetRaw ?? '';
    if (lEl && (switchedTank || document.activeElement !== lEl)) lEl.value = savedEc.lowerRaw ?? '';
  }

  function syncCheckTargetEcInputs(devId) {
    const dev = getDeviceById(devId);
    if (!dev) return;
    state.checkEcTargets = state.checkEcTargets || {};
    const saved = state.checkEcTargets[dev.tank_id] || {};
    const minEl = document.getElementById('checkTargetEcMinInput');
    const maxEl = document.getElementById('checkTargetEcMaxInput');
    if (minEl) minEl.value = saved.minRaw ?? '';
    if (maxEl) maxEl.value = saved.maxRaw ?? '';
  }

  // Verified OATハウス S1号 (75g/L) + 2号 (100g/L) macro & micronutrient breakdown from school manual
  function buildSchoolNutrientBreakdownHtml(s1Ml, n2Ml, tankVolL) {
    if (!s1Ml && !n2Ml) return '';
    const f1 = (x) => (Math.round(x * 10) / 10).toString();
    const f2 = (x) => (Math.round(x * 100) / 100).toString();
    const f3 = (x) => (Math.round(x * 1000) / 1000).toString();
    const nMg   = s1Ml * 6.75 + n2Ml * 11.0;
    const pMg   = s1Ml * 5.25;
    const kMg   = s1Ml * 24.0;
    const caMg  = n2Ml * 23.0;
    const mgMg  = s1Ml * 3.0;
    const feMg  = s1Ml * 0.1125;
    const mnMg  = s1Ml * 0.0375;
    const bMg   = s1Ml * 0.0525;
    const znMg  = s1Ml * 0.0045;
    const cuMg  = s1Ml * 0.0015;
    const moMg  = s1Ml * 0.0015;
    const fePpm = tankVolL > 0 ? feMg / tankVolL : 0;
    return `
      <details style="margin-top:4px;">
        <summary style="font-weight:700; cursor:pointer; color:var(--brand); font-size:11.5px;">今回の投入で入る多量・微量要素の内訳を見る（S1号に全微量要素配合済）</summary>
        <div style="margin-top:6px; padding:8px 10px; background:rgba(255,255,255,0.75); border-radius:8px; font-size:11px; line-height:1.6;">
          <div><strong>多量要素：</strong>N <strong>${f1(nMg)}mg</strong> ／ P₂O₅ <strong>${f1(pMg)}mg</strong> ／ K₂O <strong>${f1(kMg)}mg</strong> ／ CaO <strong>${f1(caMg)}mg</strong> ／ MgO <strong>${f1(mgMg)}mg</strong></div>
          <div><strong>微量要素（S1号から自動補給）：</strong>鉄(Fe) <strong>${f2(feMg)}mg</strong>（+${f2(fePpm)}ppm） ／ MnO <strong>${f2(mnMg)}mg</strong> ／ B₂O₃ <strong>${f2(bMg)}mg</strong> ／ Zn <strong>${f3(znMg)}mg</strong> ／ Cu <strong>${f3(cuMg)}mg</strong> ／ Mo <strong>${f3(moMg)}mg</strong></div>
          <div class="muted-text" style="margin-top:3px;">※S1号に微量要素がバランス配合されているため、通常は別計算で足す必要はありません（過剰症防止）。pHを5.5〜6.5に保ち、新葉の黄化（鉄欠乏）など明確な症状が出た時だけ下の「欠乏時追加（大塚5号 8.3mL/L）」で単肥補給してください。</div>
        </div>
      </details>
    `;
  }

  function getTankEcTargets(batches, tankId = null) {
    let optEcMinSum = 0, optEcMaxSum = 0, weightCnt = 0;
    for (const b of batches) {
      const c = getCropById(b.cropId);
      if (!c) continue;
      const [eMin, eMax] = parseRange(c.ec_growth_ms);
      optEcMinSum += eMin * b.holes.length;
      optEcMaxSum += eMax * b.holes.length;
      weightCnt += b.holes.length;
    }
    let optEcMin = weightCnt > 0 ? (optEcMinSum / weightCnt) : 1.0;
    let optEcMax = weightCnt > 0 ? (optEcMaxSum / weightCnt) : 1.5;
    let targetEc = Math.round(((optEcMin + optEcMax) / 2) * 20) / 20;
    let lowerTriggerEc = Math.max(0.4, Math.min(Math.round(optEcMin * 20) / 20, Math.round((targetEc - 0.2) * 20) / 20));
    let isCustom = false;

    const customTarget = parseOptionalEcMs(document.getElementById('quantTargetEcInput')?.value);
    const customLower = parseOptionalEcMs(document.getElementById('quantLowerEcInput')?.value);
    if (customTarget !== null && customTarget > 0) {
      targetEc = customTarget;
      optEcMax = Math.max(customTarget + 0.2, Math.round((customTarget + 0.25) * 20) / 20);
      optEcMin = Math.max(0.2, Math.round((customTarget - 0.25) * 20) / 20);
      lowerTriggerEc = Math.max(0.2, Math.round((targetEc - 0.2) * 20) / 20);
      isCustom = true;
    }
    if (customLower !== null && customLower >= 0) {
      lowerTriggerEc = Math.min(customLower, Math.max(0.1, targetEc - 0.05));
      optEcMin = customLower;
      isCustom = true;
    }
    if (optEcMax < targetEc) optEcMax = targetEc;
    return { optEcMin, optEcMax, targetEc, lowerTriggerEc, isCustom };
  }

  function renderQuantTankSummary() {
    const devId = document.getElementById('quantDeviceSelect')?.value || getDevices()[0].id;
    const summaryEl = document.getElementById('quantTankSummary');
    if (!summaryEl) return;
    const dev = getDeviceById(devId);
    const batches = getTankBatchesForQuant(devId);
    const totalPlants = batches.reduce((s, b) => s + b.holes.length, 0);
    const ecTargets = getTankEcTargets(batches, dev.tank_id);
    const prevLog = (state.quantLogs || []).find(l => l.tankId === dev.tank_id);
    summaryEl.innerHTML = `
      <div><span>対象系統</span><strong>${dev.tank_name}</strong></div>
      <div><span>稼働株数</span><strong>${totalPlants}株（${batches.length}バッチ）</strong></div>
      <div><span>目標EC${ecTargets.isCustom ? '（手動設定）' : '（作物自動）'}</span><strong>EC ${Math.round(ecTargets.targetEc * 1000)}（下限 ${Math.round(ecTargets.lowerTriggerEc * 1000)}）</strong></div>
      <div><span>前回記録</span><strong>${prevLog ? `EC ${Math.round(prevLog.ecNow * 1000)} (${formatJP(prevLog.date)})` : '未記録'}</strong></div>
    `;
  }

  function runQuantitativeCalc(recordMode = false) {
    const shouldRecord = recordMode === true || recordMode === 'normal' || recordMode === 'zero';
    const isZeroRecord = recordMode === 'zero';
    const devId = document.getElementById('quantDeviceSelect')?.value || getDevices()[0].id;
    const dev = getDeviceById(devId);
    const method = document.getElementById('quantMethodSelect')?.value || 'quantitative';
    const presetKey = document.getElementById('quantFertPreset')?.value || 'school_s1_2';
    const preset = FERT_PRESETS[presetKey] || FERT_PRESETS.school_s1_2;
    const customN = parseFloat(document.getElementById('quantCustomNInput')?.value) || 24.5;

    const modeBadge = document.getElementById('quantModeBadge');
    if (modeBadge) modeBadge.textContent = method === 'quantitative' ? '量的管理モード' : '濃度管理モード';
    const daysField = document.getElementById('quantDaysField');
    if (daysField) daysField.style.display = method === 'quantitative' ? 'flex' : 'none';

    const tankVolL = Math.max(1, parseFloat(document.getElementById('quantTankVolInput')?.value) || getSavedTankVolume(dev.tank_id));
    state.tankVolumes = state.tankVolumes || {};
    state.tankVolumes[dev.tank_id] = tankVolL;

    const rawDays = parseInt(document.getElementById('quantDaysInput')?.value, 10);
    const elapsedDays = Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : 3;
    const rawWater = parseFloat(document.getElementById('quantWaterLInput')?.value);
    const waterL = Number.isFinite(rawWater) && rawWater >= 0 ? rawWater : 0;
    const ecNow = normalizeEcMs(document.getElementById('quantEcNowInput')?.value);

    const batches = getTankBatchesForQuant(devId);
    const totalPlants = batches.reduce((s, b) => s + b.holes.length, 0);
    const today = todayISO();

    const { optEcMin, optEcMax, targetEc, lowerTriggerEc, isCustom } = getTankEcTargets(batches, dev.tank_id);

    // Daily total N demand of plants currently in this tank (fallback: 10 standard lettuces if empty)
    const calcDailyNAtOffset = (dayOffset) => {
      if (batches.length === 0) return 10 * 18;
      let sum = 0;
      for (const b of batches) {
        const c = getCropById(b.cropId);
        if (!c) continue;
        const span = Math.max(1, diffDays(b.transplantDate, b.harvestDate));
        const el = Math.max(0, diffDays(b.transplantDate, today) + dayOffset);
        sum += b.holes.length * estimateDailyNPerPlant(c, el / span);
      }
      return Math.max(1, sum);
    };

    const dailyNNow = calcDailyNAtOffset(0);
    const dailyEcDropMs = dailyNNow / (tankVolL * N_MG_PER_MS_PER_L);

    const prevLog = (state.quantLogs || []).find(l => l.tankId === dev.tank_id);
    const autoElapsedDays = prevLog ? Math.max(0, diffDays(prevLog.date, today)) : elapsedDays;

    // 1. Calculate THIS fertilization based on selected mode (True Quantitative vs. Concentration)
    let nowN_mg = 0;
    let nowActionTitle = '';
    let nowActionSub = '';
    let statusBadge = 'badge-ok';
    let statusLabel = '適正';
    let boxClass = '';
    let diluteWaterL = 0;
    let ecFactor = 1.0;
    let methodNote = '';

    if (method === 'quantitative') {
      // TRUE QUANTITATIVE MANAGEMENT:
      // Dose = (Daily N absorbed by current plants * elapsedDays) * EC trend correction factor
      if (ecNow > optEcMax + 0.3 || (prevLog && ecNow - prevLog.ecNow >= 0.25)) {
        ecFactor = 0.80;
        statusLabel = 'EC上昇傾向（食べ残し → -20%減量）';
        statusBadge = 'badge-warn';
        boxClass = 'warn';
      } else if (ecNow < optEcMin - 0.25 || (prevLog && prevLog.ecNow - ecNow >= 0.25)) {
        ecFactor = 1.15;
        statusLabel = 'EC低下傾向（吸収旺盛 → +15%増量）';
        statusBadge = 'badge-info';
      } else {
        ecFactor = 1.0;
        statusLabel = prevLog ? '適正なノコギリ歯推移（吸収＝供給）' : '量的標準（株数×ステージ基準）';
        statusBadge = 'badge-ok';
      }
      nowN_mg = Math.round(dailyNNow * elapsedDays * ecFactor);
      if (nowN_mg === 0) {
        nowActionTitle = preset.isSchool2to1 ? 'S1号 0mL ＋ 2号 0mL（追加なし）' : '0 mL（追加なし）';
        nowActionSub = '0日分（肥料追加 0・点検／補水のみ）';
        methodNote = `<strong>量的管理の考え方：</strong>今回は肥料を追加しない「0」の状態です（ECと真水補充のみの記録にも対応）。`;
      } else {
        const qDose = calcDoseFromN(nowN_mg, preset, customN);
        nowActionTitle = qDose.primaryText;
        nowActionSub = `${elapsedDays}日分の株吸収量（約 ${nowN_mg.toLocaleString()} mgN${ecFactor !== 1 ? `・EC補正${ecFactor < 1 ? '-20%' : '+15%'}` : ''}）`;
        const estEcRise = Math.round((nowN_mg / (tankVolL * N_MG_PER_MS_PER_L)) * 1000);
        methodNote = `<strong>量的管理の考え方：</strong>ECを一定に固定せず、株が${elapsedDays}日間で食べた窒素量（約${nowN_mg}mgN）をそのまま補給します（投入後の予測EC：約 ${Math.round(ecNow * 1000) + estEcRise}）。`;
      }
    } else {
      // CONCENTRATION MANAGEMENT: Top up tank from ecNow -> targetEc
      if (ecNow < targetEc - 0.03) {
        const deltaEc = targetEc - ecNow;
        nowN_mg = Math.round(deltaEc * tankVolL * N_MG_PER_MS_PER_L);
        const cDose = calcDoseFromN(nowN_mg, preset, customN);
        nowActionTitle = cDose.primaryText;
        nowActionSub = `EC ${Math.round(ecNow * 1000)} → 目標 ${Math.round(targetEc * 1000)} へ戻す量（約 ${nowN_mg.toLocaleString()} mgN）`;
        statusBadge = ecNow < lowerTriggerEc ? 'badge-warn' : 'badge-info';
        statusLabel = ecNow < lowerTriggerEc ? 'EC低下（追肥タイミング）' : 'やや低下（目標へ調整）';
      } else if (ecNow > optEcMax + 0.05) {
        nowN_mg = 0;
        diluteWaterL = Math.round(((ecNow / targetEc) - 1) * tankVolL * 10) / 10;
        nowActionTitle = `肥料不要（真水 約${diluteWaterL}L で薄める）`;
        nowActionSub = `現在 EC ${Math.round(ecNow * 1000)} が上限（${Math.round(optEcMax * 1000)}）超過`;
        statusBadge = 'badge-warn';
        statusLabel = 'EC高め（真水で希釈）';
        boxClass = 'warn';
      } else {
        nowN_mg = 0;
        nowActionTitle = '今は追加不要（適正EC）';
        nowActionSub = `適正範囲（EC ${Math.round(optEcMin * 1000)}〜${Math.round(optEcMax * 1000)}）をキープ中`;
        statusBadge = 'badge-ok';
        statusLabel = '良好（追加不要）';
      }
      methodNote = `<strong>濃度管理モード：</strong>今のタンクECを${isCustom ? '手動設定した目標値' : '登録作物の適正中央値'}（<strong>EC ${Math.round(targetEc * 1000)}</strong>）に揃える計算です。`;
    }

    const nowDoseObj = nowN_mg > 0
      ? calcDoseFromN(nowN_mg, preset, customN)
      : { primaryText: nowActionTitle, shortText: ecNow > optEcMax + 0.05 ? `0（真水+${diluteWaterL}L）` : '0（追加なし）', s1Ml: 0, n2Ml: 0 };

    // 2. Auto-predict WHEN EC will drop to lowerTriggerEc next & HOW MUCH will be needed then
    const postAdjustEc = method === 'quantitative'
      ? Math.max(lowerTriggerEc + 0.2, ecNow + (nowN_mg / (tankVolL * N_MG_PER_MS_PER_L)))
      : ((ecNow < targetEc - 0.03) ? targetEc : Math.min(ecNow, optEcMax));
    const dropBufferEc = Math.max(0.2, postAdjustEc - lowerTriggerEc);
    const bufferN_mg = dropBufferEc * tankVolL * N_MG_PER_MS_PER_L;

    let cumN = 0;
    let estDaysUntilNext = 14;
    let over14 = true;
    for (let d = 1; d <= 14; d++) {
      cumN += calcDailyNAtOffset(d);
      if (cumN >= bufferN_mg) {
        estDaysUntilNext = d;
        over14 = false;
        break;
      }
    }

    const nextDate = addDays(today, estDaysUntilNext);
    const nextN_mg = Math.round(cumN * ecFactor);
    const nextDose = calcDoseFromN(nextN_mg, preset, customN);

    const waterPerPlantDayMl = (totalPlants > 0 && waterL > 0 && autoElapsedDays > 0)
      ? Math.round((waterL * 1000) / (totalPlants * autoElapsedDays))
      : null;

    const powderHtml = (nowN_mg > 0 && preset.g1Per1000mgN && preset.g2Per1000mgN)
      ? `（粉体換算：${preset.isSchool2to1 ? 'S1号' : '1号'} <strong>${((nowN_mg / 1000) * preset.g1Per1000mgN).toFixed(1)}g</strong> ＋ 2号 <strong>${((nowN_mg / 1000) * preset.g2Per1000mgN).toFixed(1)}g</strong>）`
      : '';

    const microBreakdownHtml = (preset.isSchool2to1 && nowN_mg > 0)
      ? buildSchoolNutrientBreakdownHtml(nowDoseObj.s1Ml, nowDoseObj.n2Ml, tankVolL)
      : '';

    const prevTrendText = prevLog
      ? `前回（${formatJP(prevLog.date)}・${autoElapsedDays}日前）：EC ${Math.round(prevLog.ecNow * 1000)} → 今回：EC ${Math.round(ecNow * 1000)}`
      : `初回チェック（記録すると次回からEC推移の自動補正と経過日数の自動計算が有効になります）`;

    const outEl = document.getElementById('quantResultOutput');
    if (outEl) {
      outEl.innerHTML = `
        <div class="proposal-box ${boxClass}">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
            <strong style="font-size:13.5px;">${dev.tank_name}（水量 ${tankVolL}L）の${method === 'quantitative' ? '量的管理' : '濃度管理'}ガイド</strong>
            <span class="badge ${statusBadge}">${statusLabel}</span>
          </div>
          ${totalPlants === 0 ? `<div class="muted-text" style="font-size:11.5px; margin-bottom:6px;">※この系統に現在登録株がないため、標準レタス10株を仮定した参考値です。</div>` : ''}
          <div class="quant-grid">
            <div class="quant-kpi">
              <span>${method === 'quantitative' ? `今回の量的投入（${elapsedDays}日分）` : '今すぐ足す量（目標ECへ）'}</span>
              <strong style="font-size:15px;">${nowActionTitle}</strong>
              <small>${nowActionSub}</small>
            </div>
            <div class="quant-kpi">
              <span>次に減りそうな時期（自動予測）</span>
              <strong style="font-size:15px; color:#2B6380;">${over14 ? '約14日以上先' : `約${estDaysUntilNext}日後（${formatJP(nextDate)}ごろ）`}</strong>
              <small>次回予測：<strong>${nextDose.primaryText}</strong>（約${nextN_mg.toLocaleString()}mgN）</small>
            </div>
          </div>
          <div style="font-size:12px; display:flex; flex-direction:column; gap:5px;">
            <div>${methodNote}</div>
            <div><strong>今の消費ペース：</strong>1日あたり約 <strong>${Math.round(dailyNNow)} mgN</strong>（タンク全体で <strong>EC 約 ${Math.round(dailyEcDropMs * 1000)} /日</strong> 低下する見込み）</div>
            <div><strong>EC推移：</strong>${prevTrendText}</div>
            ${waterPerPlantDayMl !== null ? `<div><strong>実測吸水量：</strong>1株あたり <strong>約 ${waterPerPlantDayMl} mL/日</strong>（補充 ${waterL}L ÷ ${totalPlants}株 ÷ ${autoElapsedDays}日）</div>` : ''}
            <div><strong>手順：</strong>減った分の真水をタンクへ補充してよく混ぜてから、上記原液を少しずつ投入してください。</div>
            ${powderHtml ? `<div class="muted-text" style="font-size:11.5px;">${powderHtml}</div>` : ''}
            ${microBreakdownHtml}
          </div>
        </div>
      `;
    }

    if (shouldRecord) {
      state.quantLogs = state.quantLogs || [];
      const recN = isZeroRecord ? 0 : nowN_mg;
      const recMl = isZeroRecord ? (preset.isSchool2to1 ? '0（S1:0mL / 2号:0mL）' : '0（追加なし）') : nowDoseObj.shortText;
      const recTrend = isZeroRecord ? '肥料追加なし（0・点検/補水のみ）' : statusLabel;
      state.quantLogs.unshift({
        id: 'ql_' + Date.now(),
        date: today,
        deviceId: dev.id,
        tankId: dev.tank_id,
        tankName: dev.tank_name,
        tankVolL,
        method,
        plants: totalPlants,
        elapsedDays: method === 'quantitative' ? elapsedDays : autoElapsedDays,
        waterL,
        ecNow,
        fertLabel: preset.label,
        nowN_mg: recN,
        nowMl: recMl,
        nextDate,
        estDaysUntilNext,
        nextN_mg,
        nextMl: nextDose.shortText,
        trend: recTrend,
        by: profile.name || '担当者'
      });
      state.quantLogs = state.quantLogs.slice(0, 60);
      saveState();
      renderQuantTankSummary();
      renderQuantLogs();
      showToast(isZeroRecord
        ? `${dev.tank_name} を「肥料追加 0（点検・補水のみ）」で記録しました`
        : `${dev.tank_name} の施肥を記録しました（次回目安：約${estDaysUntilNext}日後・${formatJP(nextDate)}ごろ）`);
    }
  }

  function renderSchoolManualCalc() {
    const out = document.getElementById('schoolManualCalcOutput');
    if (!out) return;
    const w = Math.max(0.5, parseFloat(document.getElementById('schoolWaterLInput')?.value) || 10);
    const cw = Math.max(0.5, parseFloat(document.getElementById('schoolChemWaterLInput')?.value) || 1);
    const customEcMs = parseOptionalEcMs(document.getElementById('schoolCustomEcInput')?.value);
    const fmt = (n) => (Math.round(n * 100) / 100).toString();
    const customEcRow = (customEcMs !== null && customEcMs > 0)
      ? `<tr style="background:#EDF6F0;"><td><strong>★指定 EC ${Math.round(customEcMs * 1000)}</strong> (${customEcMs})</td><td><strong>${fmt(w * (customEcMs / 1.2) * 10)} mL</strong></td><td><strong>${fmt(w * (customEcMs / 1.2) * 5)} mL</strong></td></tr>`
      : '';
    out.innerHTML = `
      <div class="proposal-box" style="margin-top:10px; font-size:12px;">
        <div style="font-weight:700; color:var(--brand); margin-bottom:6px;">① 本校標準：S1号原液(75g/L) ＋ 2号原液(100g/L)（水量 ${w}L）</div>
        <table class="relay-table" style="margin-top:0; margin-bottom:10px;">
          <thead><tr><th>目標EC (µS/cm)</th><th>S1号原液 (75g/L)</th><th>2号原液 (100g/L)</th></tr></thead>
          <tbody>
            ${customEcRow}
            <tr><td><strong>EC 約 600</strong> (0.6)</td><td><strong>${fmt(w * 5)} mL</strong></td><td><strong>${fmt(w * 2.5)} mL</strong></td></tr>
            <tr><td><strong>EC 約 1200</strong> (1.2・標準)</td><td><strong>${fmt(w * 10)} mL</strong></td><td><strong>${fmt(w * 5)} mL</strong></td></tr>
            <tr><td><strong>EC 約 2600</strong> (2.6)</td><td><strong>${fmt(w * 20)} mL</strong></td><td><strong>${fmt(w * 10)} mL</strong></td></tr>
          </tbody>
        </table>

        <details style="margin-bottom:8px;">
          <summary style="font-weight:700; cursor:pointer; color:var(--ink);">② S1号なし（N少量処方）＆ 欠乏時の単肥追加量（水量 ${w}L）</summary>
          <div style="margin-top:6px; display:flex; flex-direction:column; gap:4px; font-size:11.5px;">
            <div><strong>N少量（EC1200相当）：</strong>2号原液 <strong>${fmt(w * 5)}mL</strong> ／ 5号原液(3g/L) <strong>${fmt(w * 16.66)}mL</strong> ／ 6号原液(37.5g/L) <strong>${fmt(w * 5)}mL</strong> ／ 10号原液(64g/L) <strong>${fmt(w * 5)}mL</strong> ／ ポリリン酸K固形 <strong>${w * 120 >= 1000 ? `${fmt(w * 0.12)}g` : `${fmt(w * 120)}mg`}</strong></div>
            <div><strong>リン酸追加：</strong>ポリリン酸K固形 <strong>${w * 60 >= 1000 ? `${fmt(w * 0.06)}g` : `${fmt(w * 60)}mg`}</strong></div>
            <div><strong>カリウム追加：</strong>大塚10号原液(64g/L) <strong>${fmt(w * 2.5)} mL</strong></div>
            <div><strong>マグネシウム追加：</strong>大塚6号原液(37.5g/L) <strong>${fmt(w * 2.5)} mL</strong></div>
            <div><strong>微量要素(鉄・ホウ素)追加：</strong>大塚5号原液(3g/L) <strong>${fmt(w * 8.3)} mL</strong></div>
          </div>
        </details>

        <details>
          <summary style="font-weight:700; cursor:pointer; color:var(--ink);">③ 本校の農薬調製早見（散布水量 ${cw}L）</summary>
          <div style="margin-top:6px; display:flex; flex-direction:column; gap:4px; font-size:11.5px;">
            <div><strong>展着剤 アプローチBI（1000倍）：</strong><strong>${fmt(cw * 1.0)} mL</strong></div>
            <div><strong>スピノエース顆粒水和剤：</strong>非結球アブラナ科(2500倍) <strong>${fmt(cw * 0.4)}g</strong> ／ 水菜・大阪シロナ(5000倍) <strong>${fmt(cw * 0.2)}g</strong> ／ ハーブ類(10000倍) <strong>${fmt(cw * 0.1)}g</strong></div>
            <div><strong>アディオン乳剤（2000倍）：</strong><strong>${fmt(cw * 0.5)} mL</strong>（レタス・アブラナ科全般OK／シュンギク・ハーブ類は使用不可）</div>
          </div>
        </details>
      </div>
    `;
  }

  function renderQuantLogs() {
    const logs = state.quantLogs || [];
    const cntEl = document.getElementById('quantLogCount');
    const listEl = document.getElementById('quantLogList');
    if (cntEl) cntEl.textContent = `${logs.length}件`;
    if (!listEl) return;
    listEl.innerHTML = logs.length
      ? logs.slice(0, 10).map(l => {
          const isZero = !(l.nowN_mg > 0);
          return `
          <div class="row-card">
            <div>
              <div style="font-weight:700; font-size:13px;">${l.tankName}${l.tankVolL ? `(${l.tankVolL}L)` : ''}・${l.plants}株 — 投入 ${isZero ? '0（追加なし・0mgN）' : `${l.nowMl}（${l.nowN_mg}mgN）`}</div>
              <div class="muted-text" style="font-size:11.5px;">
                EC <strong>${formatEcBoth(l.ecNow)}</strong> ・ 補水 <strong>${l.waterL || 0}L</strong> → 次回目安 <strong>${formatJP(l.nextDate)}ごろ（${l.nextMl}）</strong>
              </div>
              <div class="muted-text" style="font-size:11px;">${formatFullJP(l.date)} ・ ${l.trend} ・ 記録：${l.by}</div>
            </div>
            <span class="badge ${isZero ? 'badge-neutral' : 'badge-ok'}">${isZero ? '追加 0' : '記録済'}</span>
          </div>
        `;
        }).join('')
      : `<div class="empty-state">「今回の施肥を記録」または「肥料なし（0）で記録」を押すと、EC推移と次回予測の履歴がたまります。</div>`;
  }

  function runNutrientCheck(shouldRecord = false) {
    const devId = document.getElementById('checkDeviceSelect').value;
    const ec = normalizeEcMs(document.getElementById('checkEcInput').value);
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
    const customCheckMin = parseOptionalEcMs(document.getElementById('checkTargetEcMinInput')?.value);
    const customCheckMax = parseOptionalEcMs(document.getElementById('checkTargetEcMaxInput')?.value);
    let checkEcSource = '作物基準';
    if (customCheckMin !== null) { optEcMin = customCheckMin; checkEcSource = '手動設定'; }
    if (customCheckMax !== null) { optEcMax = customCheckMax; checkEcSource = '手動設定'; }
    if (optEcMin > optEcMax) { const tmp = optEcMin; optEcMin = optEcMax; optEcMax = tmp; }

    let optPhMin = Math.max(...phMins), optPhMax = Math.min(...phMaxs);
    if (optPhMin > optPhMax) { optPhMin = Math.round((phMins.reduce((a, b) => a + b, 0) / phMins.length) * 10) / 10; optPhMax = Math.round((phMaxs.reduce((a, b) => a + b, 0) / phMaxs.length) * 10) / 10; }
    let optWtMin = Math.max(...wtMins), optWtMax = Math.min(...wtMaxs);
    if (optWtMin > optWtMax) { optWtMin = Math.round(wtMins.reduce((a, b) => a + b, 0) / wtMins.length); optWtMax = Math.round(wtMaxs.reduce((a, b) => a + b, 0) / wtMaxs.length); }

    const ecRangeText = `EC ${Math.round(optEcMin * 1000)}〜${Math.round(optEcMax * 1000)}（${optEcMin}〜${optEcMax}・${checkEcSource}）`;
    const checks = [];
    if (ec < optEcMin) checks.push({ st: 'warn', label: 'EC低め', msg: `現在 ${formatEcBoth(ec)}（目標 ${ecRangeText}）。液肥原液を少しずつ追加してください。` });
    else if (ec > optEcMax) checks.push({ st: 'danger', label: 'EC高め', msg: `現在 ${formatEcBoth(ec)}（目標 ${ecRangeText}）。真水を足して薄めてください。` });
    else checks.push({ st: 'ok', label: 'EC適正', msg: `現在 ${formatEcBoth(ec)}（目標 ${ecRangeText} で良好）。` });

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
      const rt = parseFloat(document.getElementById('layoutRoomTempInput')?.value) || 20;
      const le = document.getElementById('layoutLightEnvSelect')?.value || 'led_std';
      const sched = calculateSchedule(crop, document.getElementById('singleHoleDate').value || todayISO(), document.getElementById('singleHoleDateType').value, rt, le);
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
    const seedNote = estimateCurrentSeedlingNote(b, crop);
    const nurDays = b.nurseryDays ?? getNurseryTransplantDays(crop, b.roomTempC || 20, b.lightEnv || 'led_std');
    const transRangeTxt = (b.transplantDateMin && b.transplantDateMax)
      ? `（幅 ${formatJP(b.transplantDateMin)}〜${formatJP(b.transplantDateMax)}）` : '';

    openModal(dev.name, crop.name, `
      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">
        <span class="badge ${stage.badgeClass}">${stage.label}（${stage.detail}）</span>
        <span class="badge badge-neutral">担当：${b.grower}</span>
        <span class="badge badge-neutral">${dev.short_name} ・ ${b.holes.length}株</span>
        ${focusHole ? `<span class="badge badge-info">選択穴：${holeCoordLabel(focusHole.row, focusHole.col)}</span>` : ''}
      </div>
      <div class="detail-grid">
        <div class="detail-cell"><span>①播種日（播種箱）</span><strong>${formatFullJP(b.sowDate)}</strong></div>
        <div class="detail-cell"><span>②育苗移植（育苗箱へ）</span><strong style="color:#2B6380;">${nurDays > 0 ? `${formatFullJP(b.seedlingStart)}（播種+${nurDays}日）` : '直まき・移植不要'}</strong></div>
        <div class="detail-cell"><span>③定植予測（パネルへ）</span><strong>${formatFullJP(b.transplantDate)} ${transRangeTxt}</strong></div>
        <div class="detail-cell"><span>④収穫予定日</span><strong style="color:var(--brand);">${formatFullJP(b.harvestDate)}</strong></div>
        <div class="detail-cell"><span>定植サイン / 室温条件</span><strong>${crop.transplant_leaves || '本葉2〜3枚'} / ${b.roomTempC || 20}℃</strong></div>
        <div class="detail-cell"><span>見込収量 / 適正EC</span><strong>約${estG.toLocaleString()}g / ${crop.ec_growth_ms}</strong></div>
      </div>
      ${seedNote ? `<div class="muted-text" style="font-size:12px; font-weight:600; color:var(--brand); margin:6px 0;">🌱 ${seedNote}</div>` : ''}
      ${crop.research_ref ? `<div class="muted-text" style="font-size:11px; margin-bottom:6px;">予測根拠：${crop.research_ref}</div>` : ''}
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
          <button class="btn btn-danger-soft btn-block" data-delete-batch="${b.id}">この登録を削除</button>
        ` : `
          <div class="lock-notice">🔒 ${b.grower} さんの栽培データです（収穫完了・削除は本人または管理者のみ操作できます）</div>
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

  // ---------- TAB 5: SYMPTOM DIAGNOSIS & DEFICIENCY ADVICE (OFFLINE VERIFIED) ----------
  const SYMPTOM_ADVICE_DB = [
    {
      id: 'sym_tipburn',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '新葉のフチが茶色〜黒く枯れる（チップバーン）',
      diag: 'カルシウム（Ca）欠乏・移動阻害',
      families: ['キク科', 'アブラナ科'],
      cause: 'レタス類（フリル・スターファイター等）や青梗菜・白菜類で最頻出。タンクにCaがあっても、高湿度・風不足・強光による急成長・高ECで蒸散が止まり、新葉へCaが届かなくなることが原因です。',
      checks: ['葉の周辺に風が当たっているか（無風はNG）', 'ECが高すぎないか（1500以上はCa吸収を阻害）', '夜間の湿度が高すぎないか・光が強すぎないか'],
      schoolAction: '①サーキュレーターで葉面へ弱い風を当てる ②ECを適正範囲（レタス1000〜1300目安）へ下げる ③OATハウス2号（CaO 23%）は絶対に抜かない（S1号:2号＝2:1を守る）。',
      ref: '農研機構・植物工場研究会・OATアグリオ技術資料'
    },
    {
      id: 'sym_fe_chlorosis',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '新葉（若い葉）の葉脈の間が黄色くなる',
      diag: '鉄（Fe）欠乏（クロロシス）',
      families: ['all'],
      cause: '養液のpHが6.8以上に上昇すると、鉄分が不溶化して根から吸収できなくなります。水耕栽培の鉄欠乏は「鉄不足」より「高pH」が原因のケースが大半です。',
      checks: ['まず現在のpHを測定（6.5超なら最優先で調整）', '水温が極端に低くないか／根が黒く傷んでいないか'],
      schoolAction: '①pHを5.8〜6.2へ調整 ②pHが適正なのに改善しない場合のみ、本校マニュアルどおり 大塚5号原液（3g/L）をタンク水量1Lあたり 8.3mL（20Lなら166mL）追加。',
      ref: 'OATアグリオ技術資料・本校欠乏時単肥追加表'
    },
    {
      id: 'sym_n_def',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '下葉（古い葉）全体がうす緑〜黄色になり育ちが遅い',
      diag: '窒素（N）欠乏',
      families: ['all'],
      cause: '養液の窒素切れ、または肥大盛期に株の吸収量に対して施肥が追いついていない状態です。',
      checks: ['現在のECを測定（1000未満・作物下限割れになっていないか）', '根が健全な白色か（根腐れでも似た症状が出ます）'],
      schoolAction: '「養液・施肥」タブで量的管理または濃度管理を計算し、本校標準の S1号原液＋2号原液（比率 2：1）を補給してください。',
      ref: '農研機構・各県農業試験場 水耕栽培マニュアル'
    },
    {
      id: 'sym_mg_def',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '下葉の葉脈は緑のまま、葉脈の間だけ黄色くなる',
      diag: 'マグネシウム（Mg）欠乏',
      families: ['all'],
      cause: '古い葉から葉脈間が黄化します。カリウム（K）の過剰蓄積やpH 5.2以下の強酸性でMgの吸収が阻害されます。',
      checks: ['pHが5.5未満に下がりすぎていないか', '古い養液を長期間全交換せずに使っていないか（K蓄積）'],
      schoolAction: '①pHを5.8〜6.3に調整 ②本校マニュアルどおり 大塚6号原液（37.5g/L）をタンク水量1Lあたり 2.5mL（20Lなら50mL）追加。',
      ref: 'OATアグリオ・本校欠乏時単肥追加表'
    },
    {
      id: 'sym_k_def',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '下葉のフチが黄色〜茶色に焼けるように枯れ込む',
      diag: 'カリウム（K）欠乏',
      families: ['all'],
      cause: '生育中期〜肥大盛期にK消費が急増して不足すると、下葉の縁から黄変・壊死が進みます。',
      checks: ['ECが低下していないか', 'チップバーン（新葉のフチ）と混同していないか確認（K欠乏は下葉から）'],
      schoolAction: '本校マニュアルどおり 大塚10号原液（64g/L）をタンク水量1Lあたり 2.5mL（20Lなら50mL）追加（全体EC低下時はS1号＋2号補給）。',
      ref: 'OATアグリオ・本校欠乏時単肥追加表'
    },
    {
      id: 'sym_p_def',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '葉全体が暗い緑〜赤紫色になり、株が小さい',
      diag: 'リン酸（P）欠乏',
      families: ['all'],
      cause: '水温が15℃未満に下がるとリン酸の吸収が著しく低下します。また高pH（7.0以上）でも不溶化します。',
      checks: ['水温が15℃を下回っていないか', 'pHが6.8以上に上がっていないか'],
      schoolAction: '①水温を18〜22℃に近づけpHを6.0前後へ ②本校マニュアルどおり ポリリン酸カリウム固形をタンク水量1Lあたり 60mg（20Lなら1.2g）追加。',
      ref: '農研機構・本校欠乏時単肥追加表'
    },
    {
      id: 'sym_b_def',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '生長点（芯）が奇形・縮れ・黒変して止まる',
      diag: 'ホウ素（B）欠乏',
      families: ['アブラナ科', 'キク科', 'セリ科'],
      cause: 'pH上昇や極端な乾燥・高ECでホウ素の吸収が妨げられ、新芽の細胞分裂が止まります。',
      checks: ['pHが6.8以上になっていないか', '害虫（アザミウマ・ダニ）による芯の吸汁痕がないかルーペ確認'],
      schoolAction: '①pHを5.8〜6.2へ調整 ②大塚5号原液（3g/L）を水1Lあたり 8.3mL 追加（※ホウ素は過剰害が出やすいため連続投入は避け1回のみ）。',
      ref: 'タキイ種苗・OATアグリオ・本校単肥表'
    },
    {
      id: 'sym_ec_excess',
      cat: 'excess',
      catLabel: '過剰・濃度障害',
      look: '葉が極端に濃い緑・縮れ・昼にしおれる（肥料過多）',
      diag: 'EC過剰・塩類集積（浸透圧ストレス）',
      families: ['all'],
      cause: '肥料の入れすぎや水分蒸発による濃縮でECが高すぎると、根から水が吸えなくなり、葉の縮れ・濃い緑・チップバーン・根焼けが発生します。',
      checks: ['現在のECが作物上限（レタス1500・小松菜1800目安）を超えていないか', '前回からECが右肩上がりに上昇していないか'],
      schoolAction: '①即座に真水を足して目標ECへ希釈（長期循環液なら全換水が最善） ②次回からの量的施肥は-20%減量 ③収穫前に硝酸を下げたい場合は本校「S1号なし（N少量処方）」を活用。',
      ref: '農研機構・本校養液マニュアル'
    },
    {
      id: 'sym_root_rot',
      cat: 'env',
      catLabel: '環境・根の異常',
      look: '根が茶色・黒くヌメる／昼にしおれる',
      diag: '根腐れ（ピシウム菌・高水温による酸欠）',
      families: ['all'],
      cause: '水温25℃以上による溶存酸素低下、循環・噴霧の詰まり、または光漏れによる藻の繁殖が引き金になり、ピシウム菌等で根が腐敗します。',
      checks: ['水温が24℃以上になっていないか', '噴霧ノズル詰まり・NFT流量低下・エアレーション停止がないか', 'パネル隙間からタンクへ光が漏れて藻が出ていないか'],
      schoolAction: '①重症株は他株へうつる前に隔離・除去 ②タンク全換水＆洗浄（遮光徹底） ③水温20℃前後・酸素供給を強化。',
      ref: '農研機構・全国農業改良普及支援協会'
    },
    {
      id: 'sym_bolting_leggy',
      cat: 'env',
      catLabel: '環境・光',
      look: '茎がひょろ長く間延びする（徒長）',
      diag: '光量不足・密植・高温による徒長',
      families: ['all'],
      cause: 'LEDからの距離が遠すぎる、株間が狭すぎて隣の葉と光を奪い合っている、または夜間温度が高すぎると茎が細長く軟弱になります。',
      checks: ['LED照射時間（14〜16時間目安）と葉先〜ライト距離', '「最適配置」で標準株間が確保できているか', '室温が25℃超で高温になっていないか'],
      schoolAction: '①ライト距離と照射時間を見直す ②株間を広げる ③葉物野菜は摘芯せず、草丈がライトに近づいたら早採り収穫で対応（シソ科バジル等のみ摘芯可）。',
      ref: '植物工場研究会・公設試LED栽培指針'
    },
    {
      id: 'sym_powdery_mildew',
      cat: 'disease',
      catLabel: '病害',
      look: '葉の表面に白い粉がつく',
      diag: 'うどんこ病',
      families: ['アブラナ科', 'シソ科', 'バラ科'],
      cause: '乾燥気味で風通しが悪く密植になっている環境で胞子が広がります。',
      checks: ['指でこすると白い粉が取れるか（ホコリや肥料塩の結晶と区別）', '株が密集して風が滞っていないか'],
      schoolAction: '①発病葉は胞子が飛ばないよう静かに切り取り袋へ密閉廃棄 ②通風・株間を改善し過度な乾燥を避ける。',
      ref: '日本植物病害大事典・各県病害虫防除所'
    },
    {
      id: 'sym_soft_rot',
      cat: 'disease',
      catLabel: '病害',
      look: '株元や下葉が水浸状にドロッと腐る・カビが出る',
      diag: '軟腐病・灰色かび病・菌核病',
      families: ['キク科', 'アブラナ科'],
      cause: '高湿度・葉の重なりによる蒸れ・定植時の傷口から細菌や糸状菌が侵入して急激に腐敗します（軟腐病は特有の悪臭あり）。',
      checks: ['スポンジ周りが常にビショビショに過湿になっていないか', '傷んだ下葉がパネルに張り付いて蒸れていないか'],
      schoolAction: '①発病株は養液や周囲へ広がる前に即座に丸ごと抜き取り廃棄 ②使用したハサミ・ピンセットを消毒 ③通風を強め水位を適正化。',
      ref: '農研機構・各県病害虫防除所'
    },
    {
      id: 'sym_downy_mildew',
      cat: 'disease',
      catLabel: '病害',
      look: '葉に黄色〜褐色の角ばった斑点・葉裏に白いカビ',
      diag: 'べと病・白さび病',
      families: ['アブラナ科', 'キク科'],
      cause: '高湿度（85%以上）や結露が続くと、小松菜・青梗菜・水菜やレタスで葉脈に区切られた角張った病斑が出ます。',
      checks: ['葉裏に白っぽいカビや胞子が出ていないか', '室内が結露するほど多湿になっていないか'],
      schoolAction: '①発病葉を早期除去 ②換気・除湿・送風を徹底して葉面の結露を防ぐ ③密植を避ける。',
      ref: '日本植物病害大事典・タキイ病害虫図鑑'
    },
    {
      id: 'sym_aphid',
      cat: 'pest',
      catLabel: '害虫',
      look: '葉裏や新芽に小さな虫が群がる・葉がベタつく',
      diag: 'アブラムシ類',
      families: ['all'],
      cause: '吸汁による生育不良だけでなく、排泄物（甘露）によるすす病やウイルス病を媒介するため初期防除が重要です。',
      checks: ['新芽や葉裏に緑・黒・赤の1〜2mmの虫や白い脱皮殻がないか'],
      schoolAction: '①少発生なら水洗い・粘着テープ除去＋黄色粘着トラップ設置 ②本校農薬基準：アディオン乳剤（2000倍：水1Lに0.5mL＋アプローチBI 1mL）※レタス・アブラナ科全般使用可／シュンギク・ハーブ類は使用不可（必ず収穫前日数と登録適用を確認）。',
      ref: '本校農薬調製マニュアル・農薬登録情報'
    },
    {
      id: 'sym_caterpillar',
      cat: 'pest',
      catLabel: '害虫',
      look: '葉に不規則な穴・食害痕・黒いフンがつく',
      diag: 'コナガ・ヨトウムシ・アオムシ等（チョウ目幼虫）',
      families: ['アブラナ科', 'キク科'],
      cause: '小松菜・青梗菜・水菜などアブラナ科に特に多く、放っておくと数日で葉がボロボロになります。',
      checks: ['葉裏や生長点付近に小さな青虫・イモムシや黒いフンがないか'],
      schoolAction: '①見つけ次第捕殺 ②本校農薬基準：スピノエース顆粒水和剤（非結球アブラナ科 2500倍：0.4g/L ／ 水菜・大阪シロナ 5000倍：0.2g/L ／ ハーブ類 10000倍：0.1g/L ＋ アプローチBI 1mL/L）※ラベルの適用作物・収穫前日数を厳守。',
      ref: '本校農薬調製マニュアル・農薬登録情報'
    },
    {
      id: 'sym_thrips_mites',
      cat: 'pest',
      catLabel: '害虫',
      look: '葉に白いカスレ跡・細かい点々（クモの糸状も）',
      diag: 'アザミウマ類・ハダニ類',
      families: ['all'],
      cause: '高温・乾燥環境で急増し、葉の細胞を吸汁して白くカスレた斑点を作ります（ハダニは葉裏に極小の赤い点や糸）。',
      checks: ['葉裏をスマホ拡大やルーペで観察（1mm未満の動く虫・黒い小点）', '室内が乾燥しすぎていないか'],
      schoolAction: '①発生株の隔離・葉裏の霧吹き洗浄（ハダニは水に弱い）＋青/黄粘着トラップ ②アザミウマ類は本校マニュアルのスピノエース等の登録適用・希釈倍率を確認のうえ散布。',
      ref: '各県病害虫防除所・本校農薬調製マニュアル'
    },
    {
      id: 'sym_s_def',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '新葉全体が（葉脈も含めて）均一にうす緑〜黄緑になる',
      diag: '硫黄（S）欠乏',
      families: ['アブラナ科'],
      cause: '窒素欠乏と見た目が似ていますが、窒素は下葉から、硫黄は新葉（若い葉）から葉脈ごと均一に黄化するのが決定的な違いです。小松菜・青梗菜などアブラナ科は硫黄要求量が高めです。',
      checks: ['黄化が「新葉全体（葉脈も含む）」か確認（葉脈だけ緑なら鉄欠乏、下葉からなら窒素欠乏）', 'S1号・6号（硫酸苦土）が不足していないか'],
      schoolAction: 'OATハウスS1号や大塚6号（硫酸マグネシウム）に硫黄が含まれます。ECが低い場合はS1号＋2号を補給、ECが十分なら大塚6号原液（2.5mL/L）で硫酸根も同時に補えます。',
      ref: '農研機構・OATアグリオ栄養生理資料'
    },
    {
      id: 'sym_mn_def',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '新葉の葉脈間が網目状に黄化し、細かい褐色の小斑点が出る',
      diag: 'マンガン（Mn）欠乏',
      families: ['all'],
      cause: '鉄欠乏と非常に似ていますが、マンガン欠乏では網目状の黄化に加えて細かい褐色の壊死斑点が出やすいのが特徴です。高pH（6.8以上）で急激に吸収できなくなります。',
      checks: ['pHが6.8以上に上がっていないか', '黄化部分に細かい茶色の点々が出ていないか（鉄欠乏は点々が出ず白っぽく黄化）'],
      schoolAction: '①まずpHを5.8〜6.2へ調整 ②改善しなければ本校マニュアルどおり 大塚5号原液（3g/L・MnO 1.5%配合）を水1Lあたり 8.3mL 追加。',
      ref: 'OATアグリオ・本校欠乏時単肥追加表'
    },
    {
      id: 'sym_zn_def',
      cat: 'deficiency',
      catLabel: '欠乏症',
      look: '新葉が極端に小さく細長い（小葉化・ロゼット状）',
      diag: '亜鉛（Zn）欠乏',
      families: ['all'],
      cause: '高pH（6.8以上）やリン酸過剰の養液で亜鉛が吸収できなくなると、生長ホルモンの生成が落ちて新葉が細小さく縮みます。',
      checks: ['pHが高すぎないか', 'リン酸（ポリリン酸K）を過剰に追加していないか'],
      schoolAction: '①pHを5.8〜6.2へ調整 ②本校マニュアルどおり 大塚5号原液（3g/L・Zn配合）を水1Lあたり 8.3mL 追加（1回のみ）。',
      ref: 'OATアグリオ・本校欠乏時単肥追加表'
    },
    {
      id: 'sym_algae',
      cat: 'env',
      catLabel: '環境・藻',
      look: 'スポンジ表面やパネル・タンク内に緑色の藻（アオコ）が出る',
      diag: '緑藻・アオコの繁殖（光漏れ）',
      families: ['all'],
      cause: '養液にLED光が当たると必ず藻が発生します。藻は養分と酸素を奪い、pHを変動させ、キノコバエ（コバエ）の温床になります。',
      checks: ['空き穴を塞がずに放置していないか', 'タンクのフタや配管の隙間から光が漏れていないか'],
      schoolAction: '①空き穴にアルミホイルや遮光キャップをする ②タンク・パネルを遮光し、藻がひどい場合は洗浄して全換水（薬剤は使わず遮光が根本対策）。',
      ref: '植物工場研究会・公設試水耕衛生管理指針'
    },
    {
      id: 'sym_bolting',
      cat: 'env',
      catLabel: '環境・生育',
      look: '株の中央から硬い花茎（つぼみ）が伸びて葉が苦い',
      diag: '抽だい（とう立ち・花芽分化）',
      families: ['キク科', 'アブラナ科'],
      cause: 'レタス類は高温（25℃以上）や強光長日、アブラナ科は低温遭遇や収穫遅れ・乾燥ストレスで花芽が立ち、葉が硬く苦くなります。',
      checks: ['収穫適期を過ぎて長く置きすぎていないか', '室温が高温（25℃以上）になっていないか'],
      schoolAction: '抽だいした株は元に戻らないため速やかに収穫（または更新）。次回は室温管理（20℃前後）と予定・出荷タブの適期収穫を徹底してください。',
      ref: 'タキイ種苗・農研機構 生理障害資料'
    },
    {
      id: 'sym_fungus_gnat',
      cat: 'pest',
      catLabel: '害虫',
      look: 'スポンジや株元の周りを小さな黒いコバエが飛ぶ',
      diag: 'キノコバエ類（コバエ）',
      families: ['all'],
      cause: '湿ったスポンジに生えた緑藻や腐敗した根をエサにして繁殖し、白い透明な幼虫が幼苗の根や胚軸をかじって立ち枯れさせます。',
      checks: ['スポンジ表面に緑色の藻がびっしり生えていないか', '根腐れ・枯れ葉がパネル上に残っていないか'],
      schoolAction: '①黄色粘着トラップをパネル近くに設置 ②スポンジ表面の遮光（藻を絶つのが最大の対策） ③腐った根・枯れ葉の清掃と空き穴の遮光。',
      ref: '各県病害虫防除所・水耕栽培衛生指針'
    }
  ];

  // Precision multi-factor matching rules (part + visual signs + EC/pH/waterTemp + differential note)
  const SYMPTOM_META = {
    sym_tipburn:       { parts: ['new_leaf'], signs: ['edge_burn'], ecHigh: true, diff: '下葉のフチ枯れならK欠乏、新葉のフチ枯れならCa（チップバーン）です。' },
    sym_fe_chlorosis:  { parts: ['new_leaf'], signs: ['interveinal_yellow'], phHigh: true, diff: '新葉で葉脈だけ緑なら鉄欠乏（高pHが主因）。下葉ならMg欠乏、新葉の葉脈ごと黄色ならS欠乏。' },
    sym_n_def:         { parts: ['old_leaf', 'whole'], signs: ['uniform_yellow'], ecLow: true, diff: '下葉から全体が均一に黄化＝N欠乏。新葉から均一に黄化＝S欠乏。' },
    sym_mg_def:        { parts: ['old_leaf'], signs: ['interveinal_yellow'], phLow: true, diff: '下葉の葉脈間だけ黄化＝Mg欠乏。新葉の葉脈間黄化＝Fe/Mn欠乏。' },
    sym_k_def:         { parts: ['old_leaf'], signs: ['edge_burn'], ecLow: true, diff: '下葉のフチから枯れる＝K欠乏。新葉のフチ枯れ＝Caチップバーン。' },
    sym_p_def:         { parts: ['old_leaf', 'whole'], signs: ['purple_dark'], tempLow: true, phHigh: true, diff: '低水温（15℃未満）で暗緑〜赤紫化するのが典型的なP欠乏サインです。' },
    sym_b_def:         { parts: ['new_leaf'], signs: ['deformed_tip'], phHigh: true, diff: '生長点が黒変・奇形化。まずアザミウマ・ダニの食害でないかルーペ確認を。' },
    sym_s_def:         { parts: ['new_leaf'], signs: ['uniform_yellow'], diff: '葉脈も含め新葉全体が均一に薄緑〜黄化（N欠乏は下葉、Fe欠乏は葉脈が緑のまま）。' },
    sym_mn_def:        { parts: ['new_leaf'], signs: ['interveinal_yellow'], phHigh: true, diff: '鉄欠乏と似るが、網目状黄化の中に細かい褐色の点々（壊死斑）が出るのが違い。' },
    sym_zn_def:        { parts: ['new_leaf'], signs: ['deformed_tip', 'interveinal_yellow'], phHigh: true, diff: '新葉が極端に細小さく縮む（小葉化）。高pHやP過剰で発生。' },
    sym_ec_excess:     { parts: ['whole', 'new_leaf'], signs: ['dark_curl', 'wilt', 'edge_burn'], ecHigh: true, diff: '葉が濃緑・縮れ＋高ECなら浸透圧ストレス。根腐れと違い根自体は白〜薄茶のことも多い。' },
    sym_root_rot:      { parts: ['root', 'whole'], signs: ['brown_root', 'wilt'], tempHigh: true, diff: '根が茶黒くヌメる＋水温24℃以上なら酸欠・ピシウム根腐れが最有力。' },
    sym_bolting_leggy: { parts: ['whole'], signs: ['leggy'], diff: '光量不足・密植・高夜温で茎だけ細長く軟弱化。葉物には摘芯せず光と株間で改善。' },
    sym_bolting:       { parts: ['new_leaf', 'whole'], signs: ['bolting'], tempHigh: true, diff: '中央から硬い花茎・つぼみが立つ。徒長と違い芯が硬く苦味が出る。' },
    sym_algae:         { parts: ['root'], signs: ['algae_gnat'], diff: '光が当たるスポンジや空き穴が緑に変色。コバエ発生の直接原因。' },
    sym_powdery_mildew:{ parts: ['whole', 'old_leaf'], signs: ['white_powder'], diff: '葉表にメリケン粉を振ったような白い粉（こすると取れる）。べと病は葉裏が中心。' },
    sym_soft_rot:      { parts: ['root', 'old_leaf'], signs: ['soft_rot'], diff: '水浸状に溶けて悪臭がすれば軟腐病、灰色のカビがあれば灰色かび病。即隔離が鉄則。' },
    sym_downy_mildew:  { parts: ['whole', 'old_leaf'], signs: ['white_powder'], diff: '葉脈に区切られた角ばった黄斑＋葉裏に白いカビが出るのがべと病の特徴。' },
    sym_aphid:         { parts: ['pest', 'new_leaf'], signs: ['holes_insect'], diff: '葉裏や新芽に1〜2mmの虫とベタつき（甘露）。穴あき食害はチョウ目幼虫。' },
    sym_caterpillar:   { parts: ['pest', 'whole'], signs: ['holes_insect'], diff: '不規則な食べ穴と黒い粒フン。葉裏や芯に小さな青虫・ヨトウムシが潜む。' },
    sym_thrips_mites:  { parts: ['pest', 'new_leaf'], signs: ['silver_speck', 'deformed_tip'], diff: '白銀色のカスレ跡＋極小の黒い点（アザミウマ）または葉裏の赤点・糸（ハダニ）。' },
    sym_fungus_gnat:   { parts: ['root', 'pest'], signs: ['algae_gnat', 'holes_insect'], diff: 'スポンジ周りの黒い小バエ。藻と過湿を断つのが根本解決。' }
  };

  let diagSelectedPart = 'any';
  let diagSelectedSigns = new Set();
  let activeSymptomCat = 'all';
  let activeSymptomId = null;

  function populateDiagnoseSelectors() {
    const advTankSel = document.getElementById('adviceTankSelect');
    if (advTankSel) {
      const prevAT = advTankSel.value;
      advTankSel.innerHTML = getDevices().map(d => `<option value="${d.id}">${d.name}（${d.tank_name}）</option>`).join('');
      if (prevAT && getDevices().some(d => d.id === prevAT)) advTankSel.value = prevAT;
      const advDev = getDeviceById(advTankSel.value);
      const advVolEl = document.getElementById('adviceTankVolInput');
      if (advVolEl && advDev && document.activeElement !== advVolEl) {
        advVolEl.value = getSavedTankVolume(advDev.tank_id);
      }
    }
    populateAdviceCropSelect(document.getElementById('adviceCropSearchInput')?.value || '');
  }

  function populateAdviceCropSelect(query = '', forceId = null) {
    const sel = document.getElementById('adviceCropSelect');
    if (!sel) return;
    const prev = forceId || sel.value;
    const all = getAllCrops();
    const hits = all.filter(c => matchesCropSearch(c, query));
    sel.innerHTML = hits.length
      ? hits.map(c => `<option value="${c.id}">${c.name}（${c.family}・適正EC ${c.ec_growth_ms}）</option>`).join('')
      : `<option value="">該当する作物がありません</option>`;
    if (prev && hits.some(c => c.id === prev)) sel.value = prev;
    renderAdviceCropQuickInfo();
    renderSymptomGrid();
    renderSymptomAdviceDetail();
  }

  function renderAdviceCropQuickInfo() {
    const el = document.getElementById('adviceCropQuickInfo');
    if (!el) return;
    const crop = getCropById(document.getElementById('adviceCropSelect')?.value);
    if (!crop) { el.innerHTML = ''; return; }
    el.innerHTML = `
      <div><span>適正EC</span><strong>${crop.ec_growth_ms} mS</strong></div>
      <div><span>適正pH</span><strong>${crop.ph_range}</strong></div>
      <div><span>生育適温</span><strong>${crop.temp_growth_c}℃</strong></div>
      <div><span>適正水温</span><strong>${crop.water_temp_c}℃</strong></div>
    `;
  }

  function renderSymptomGrid() {
    const grid = document.getElementById('symptomGrid');
    if (!grid) return;
    const crop = getCropById(document.getElementById('adviceCropSelect')?.value);
    const list = SYMPTOM_ADVICE_DB.filter(s => activeSymptomCat === 'all' || s.cat === activeSymptomCat);
    grid.innerHTML = list.map(s => {
      const isHot = crop && s.families.includes(crop.family);
      return `
        <button type="button" class="symptom-btn ${activeSymptomId === s.id ? 'active' : ''}" data-symptom-id="${s.id}">
          <div class="symptom-look-title">${s.look}</div>
          <div class="symptom-diag-sub">[${s.catLabel}] ${s.diag}${isHot ? ' ★この作物で注意' : ''}</div>
        </button>
      `;
    }).join('');
  }

  function buildSymptomDoseBoxHtml(sym, crop, tankVolL) {
    const v = Math.max(1, Number(tankVolL) || 20);
    const fmt = (n) => (Math.round(n * 100) / 100).toString();
    const fmtMgG = (mg) => mg >= 1000 ? `${fmt(mg / 1000)} g（${Math.round(mg)} mg）` : `${Math.round(mg)} mg`;

    let title = '';
    let fertName = '';
    let amountMain = '';
    let amountSub = '';
    let tone = '';

    switch (sym.id) {
      case 'sym_fe_chlorosis':
        title = `鉄（Fe）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = '大塚5号原液（3g/1000mL）';
        amountMain = `${fmt(v * 8.3)} mL`;
        amountSub = `本校基準：水1Lあたり 8.3 mL（まずはpHを5.8〜6.2へ調整し、改善しない場合に追加）`;
        break;
      case 'sym_b_def':
        title = `ホウ素（B）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = '大塚5号原液（3g/1000mL）';
        amountMain = `${fmt(v * 8.3)} mL（1回のみ）`;
        amountSub = `本校基準：水1Lあたり 8.3 mL（※ホウ素は過剰症が出やすいため連続投入NG・pH 5.8〜6.2維持）`;
        break;
      case 'sym_mg_def':
        title = `マグネシウム（Mg）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = '大塚6号原液（37.5g/1000mL）';
        amountMain = `${fmt(v * 2.5)} mL`;
        amountSub = `本校基準：水1Lあたり 2.5 mL（pHが5.5未満なら先にpH調整）`;
        break;
      case 'sym_k_def':
        title = `カリウム（K）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = '大塚10号原液（64g/1000mL）';
        amountMain = `${fmt(v * 2.5)} mL`;
        amountSub = `本校基準：水1Lあたり 2.5 mL`;
        break;
      case 'sym_mn_def':
        title = `マンガン（Mn）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = '大塚5号原液（3g/1000mL・MnO配合）';
        amountMain = `${fmt(v * 8.3)} mL`;
        amountSub = `本校基準：水1Lあたり 8.3 mL（まずpHを5.8〜6.2へ調整してから追加）`;
        break;
      case 'sym_zn_def':
        title = `亜鉛（Zn）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = '大塚5号原液（3g/1000mL・Zn配合）';
        amountMain = `${fmt(v * 8.3)} mL（1回のみ）`;
        amountSub = `本校基準：水1Lあたり 8.3 mL（高pH・リン酸過多を先に是正）`;
        break;
      case 'sym_s_def':
        title = `硫黄（S）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = '大塚6号原液（硫酸苦土 37.5g/L）または S1号＋2号補給';
        amountMain = `EC十分なら6号 ${fmt(v * 2.5)} mL ／ EC低めならS1号 ${fmt(v * 2.5)}mL＋2号 ${fmt(v * 1.25)}mL`;
        amountSub = `S1号・6号の硫酸塩から硫黄（S）が補給されます`;
        break;
      case 'sym_p_def':
        title = `リン酸（P）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = 'ポリリン酸カリウム（固形）';
        amountMain = fmtMgG(v * 60);
        amountSub = `本校基準：水1Lあたり 60 mg（水温15℃未満だと吸えないため18〜22℃確保もセット）`;
        break;
      case 'sym_n_def':
        title = `窒素（N）欠乏への推奨追加肥料（タンク水量 ${v}L 換算）`;
        fertName = 'OATハウス S1号（75g/L）＋ 2号（100g/L）（比率 2：1）';
        amountMain = `EC +300目安：S1号 ${fmt(v * 2.5)} mL ＋ 2号 ${fmt(v * 1.25)} mL`;
        amountSub = `EC +600（大幅不足）なら S1号 ${fmt(v * 5)} mL ＋ 2号 ${fmt(v * 2.5)} mL ／ 正確な量は「養液・施肥」タブでEC入力して計算できます`;
        break;
      case 'sym_tipburn':
        title = `カルシウム（Ca）欠乏・チップバーン対策（タンク水量 ${v}L 換算）`;
        fertName = 'OATハウス 2号（100g/L・CaO 23%）を切らさない ＋ 送風・EC低下';
        amountMain = `最優先：送風強化 ＋ EC 1000〜1300へ調整`;
        amountSub = `※チップバーンはCa単肥の大量追加より「風＋EC適正化」が効きます。新液やN少量処方時は2号原液 ${fmt(v * 5)} mL（EC1200相当）を必ず確保`;
        break;
      case 'sym_ec_excess':
        title = `肥料過多・EC過剰への対応（タンク水量 ${v}L 換算）`;
        fertName = '肥料の追加は 0 mL（真水で希釈 または 全換水）';
        amountMain = `追加肥料 0 mL（真水補充）`;
        amountSub = `収穫前でNだけ抑えたい新液（EC1200相当）を作る場合：2号 ${fmt(v * 5)}mL・5号 ${fmt(v * 16.66)}mL・6号 ${fmt(v * 5)}mL・10号 ${fmt(v * 5)}mL・ポリリン酸K ${fmtMgG(v * 120)}`;
        tone = 'warn';
        break;
      case 'sym_caterpillar': {
        const isMizuna = crop && (crop.id.includes('mizuna') || crop.id.includes('shirona') || crop.name.includes('みずな') || crop.name.includes('水菜') || crop.name.includes('しろな'));
        const isHerb = crop && (crop.category === 'ハーブ' || crop.family === 'シソ科');
        const rateText = isHerb ? '10000倍（0.1g/L）' : isMizuna ? '5000倍（0.2g/L）' : '2500倍（0.4g/L）';
        title = `チョウ目幼虫への本校農薬目安（散布水 1L あたり）`;
        fertName = `スピノエース顆粒水和剤 ＋ 展着剤 アプローチBI`;
        amountMain = `スピノエース ${rateText} ＋ アプローチBI 1.0 mL`;
        amountSub = `※対象作物の登録適用・収穫前日数を必ず確認してください（散布水2Lなら各2倍）`;
        break;
      }
      case 'sym_aphid': {
        const ngCrop = crop && (crop.family === 'シソ科' || crop.id.includes('shungiku') || crop.category === 'ハーブ');
        title = `アブラムシへの本校農薬目安（散布水 1L あたり）`;
        fertName = ngCrop ? 'アディオン乳剤は使用不可（物理防除のみ）' : 'アディオン乳剤（2000倍）＋ 展着剤 アプローチBI';
        amountMain = ngCrop ? '農薬使用不可（水洗い・粘着トラップ）' : 'アディオン 0.5 mL ＋ アプローチBI 1.0 mL';
        amountSub = ngCrop
          ? '本校マニュアル規定：シュンギク・ハーブ類はアディオン使用不可'
          : 'レタス・アブラナ科全般使用可／シュンギク・ハーブ類使用不可（収穫前日数厳守）';
        tone = ngCrop ? 'warn' : '';
        break;
      }
      default:
        return '';
    }

    return `
      <div style="margin-bottom:10px; padding:11px 12px; border-radius:10px; border:1.5px solid ${tone === 'warn' ? '#C78A2D' : 'var(--brand)'}; background:${tone === 'warn' ? '#FFF8EC' : '#EDF6F0'};">
        <div style="font-size:11px; font-weight:700; color:${tone === 'warn' ? '#8C5A1E' : 'var(--brand)'}; margin-bottom:4px;">★ ${title}</div>
        <div style="font-size:12.5px; font-weight:700; color:var(--ink);">追加する資材：${fertName}</div>
        <div style="font-size:17px; font-weight:800; color:${tone === 'warn' ? '#8C5A1E' : 'var(--brand)'}; margin:4px 0;">投入量：${amountMain}</div>
        <div class="muted-text" style="font-size:11.5px;">${amountSub}</div>
      </div>
    `;
  }

  function renderSymptomAdviceDetail() {
    const out = document.getElementById('symptomAdviceOutput');
    if (!out) return;
    const sym = SYMPTOM_ADVICE_DB.find(s => s.id === activeSymptomId);
    const crop = getCropById(document.getElementById('adviceCropSelect')?.value);
    const tankVolL = Math.max(1, parseFloat(document.getElementById('adviceTankVolInput')?.value) || 20);
    if (!sym) {
      out.innerHTML = `<div class="empty-state" style="padding:12px;">上の症状カードから当てはまりそうなものをタップすると、欠乏要素・追加する肥料名・タンク水量（${tankVolL}L）に合わせた正確な投入量が表示されます。</div>`;
      return;
    }
    const doseBoxHtml = buildSymptomDoseBoxHtml(sym, crop, tankVolL);
    const cropNote = crop
      ? `<div style="margin-bottom:8px; padding:8px 10px; border-radius:8px; background:rgba(43,76,59,0.06); font-size:12px;">
          <strong>${crop.name}（${crop.family}）の基準値：</strong>EC ${crop.ec_growth_ms} ／ pH ${crop.ph_range} ／ 適温 ${crop.temp_growth_c}℃ ／ 水温 ${crop.water_temp_c}℃<br>
          <span class="muted-text">この作物の主な注意点：${crop.common_issues || crop.cultivation_tips || '-'}</span>
        </div>`
      : '';
    const extraChemWarning = (crop && sym.id === 'sym_aphid' && (crop.family === 'シソ科' || crop.id.includes('shungiku') || crop.category === 'ハーブ'))
      ? `<div style="margin-top:6px; padding:7px 9px; border-radius:8px; background:#FDF0EE; color:#9C2B23; font-size:11.5px; font-weight:700;">⚠ 本校マニュアル注意：${crop.name}（シュンギク・ハーブ類）にはアディオン乳剤は使用不可です。水洗い・粘着トラップ等で対処してください。</div>`
      : '';

    const symMeta = SYMPTOM_META[sym.id];
    const diffBox = symMeta?.diff
      ? `<div style="margin-bottom:8px; padding:7px 10px; border-radius:8px; background:#F0F6FA; border:1px solid rgba(43,99,128,0.2); font-size:11.5px;"><strong style="color:#2B6380;">似た症状との見分け方：</strong>${symMeta.diff}</div>`
      : '';

    out.innerHTML = `
      <div class="proposal-box" style="margin-top:8px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
          <strong style="font-size:14px; color:var(--brand);">${sym.diag}</strong>
          <span class="badge badge-info">${sym.catLabel}</span>
        </div>
        ${doseBoxHtml}
        ${diffBox}
        ${cropNote}
        <div class="advice-section-box" style="margin-top:0;">
          <div class="advice-section-title">1. 原因のメカニズム</div>
          <p style="margin:0; font-size:12.5px;">${sym.cause}</p>
        </div>
        <div class="advice-section-box">
          <div class="advice-section-title">2. まず確認すべきチェック項目</div>
          <ol style="font-size:12.5px;">${sym.checks.map(ch => `<li>${ch}</li>`).join('')}</ol>
        </div>
        <div class="advice-section-box">
          <div class="advice-section-title">3. 本校資材・環境での具体的な対処</div>
          <p style="margin:0; font-size:12.5px; font-weight:600;">${sym.schoolAction}</p>
          ${extraChemWarning}
        </div>
        <div class="muted-text" style="font-size:11px; margin-top:8px;">根拠資料：${sym.ref}</div>
      </div>
    `;
  }

  // Parse user's natural Japanese symptom description into parts, signs, and embedded EC/pH/waterTemp values
  function analyzeFreeTextSymptoms(rawText) {
    const raw = String(rawText || '').trim();
    if (!raw) return { parts: [], signs: [], ecMs: null, phVal: null, tempVal: null, directIds: [], matchedLabels: [] };
    const t = raw.normalize('NFKC').toLowerCase();
    const parts = [];
    const signs = [];
    const directIds = [];
    const matchedLabels = [];

    if (/新葉|若い葉|新芽|生長点|成長点|芯|先端|上の方|上の葉/.test(t)) { parts.push('new_leaf'); matchedLabels.push('部位:新葉/芯'); }
    if (/下葉|古い葉|外葉|下の葉|外側の葉/.test(t)) { parts.push('old_leaf'); matchedLabels.push('部位:下葉'); }
    if (/根|株元|スポンジ|ウレタン|タンク|水の中/.test(t)) { parts.push('root'); matchedLabels.push('部位:根/株元'); }
    if (/葉裏|虫|食害|かじ|穴|コバエ|ハエ|ダニ|アブラムシ|アザミウマ|青虫|ヨトウ/.test(t)) { parts.push('pest'); matchedLabels.push('部位:虫/葉裏'); }

    if (/葉脈.*黄|黄.*葉脈|クロロシス|網目/.test(t)) { signs.push('interveinal_yellow'); matchedLabels.push('葉脈間黄化'); }
    else if (/黄色|黄ば|黄化|色が薄|うす緑|薄緑|白っぽ|色あせ/.test(t)) {
      signs.push('uniform_yellow');
      if (/新葉|若い葉/.test(t)) signs.push('interveinal_yellow');
      matchedLabels.push('黄化/薄緑');
    }
    if (/ふち|フチ|縁|先端が枯|先が茶|茶色く枯|焦げ|チップバーン|縁枯/.test(t)) { signs.push('edge_burn'); matchedLabels.push('フチ枯れ'); }
    if (/紫|赤紫|赤っぽ|暗い緑|暗緑/.test(t)) { signs.push('purple_dark'); matchedLabels.push('暗緑/赤紫'); }
    if (/濃い緑|濃緑|黒っぽ.*葉|縮れ|ちぢれ|丸ま|カール|肥料過多|濃い/.test(t)) { signs.push('dark_curl'); matchedLabels.push('濃緑/縮れ'); }
    if (/奇形|小葉|止まる|芯止|黒変|細小/.test(t)) { signs.push('deformed_tip'); matchedLabels.push('芯の異常'); }
    if (/しおれ|萎れ|ぐったり|元気がない|垂れ|水切れ/.test(t)) { signs.push('wilt'); matchedLabels.push('しおれ'); }
    if (/茶色い根|黒い根|根.*茶|根.*黒|ぬめ|ヌメ|根腐|酸欠/.test(t)) { signs.push('brown_root'); matchedLabels.push('根の茶変/ヌメリ'); }
    if (/徒長|ひょろ|間延び|細長|背が高|倒れ/.test(t)) { signs.push('leggy'); matchedLabels.push('徒長'); }
    if (/抽だい|とう立|花茎|つぼみ|蕾|花が咲|苦い/.test(t)) { signs.push('bolting'); matchedLabels.push('抽だい'); }
    if (/白い粉|うどんこ|カビ|かび|べと|斑点|角斑/.test(t)) { signs.push('white_powder'); matchedLabels.push('白い粉/カビ'); }
    if (/腐|ドロ|どろ|悪臭|臭い|軟腐|水浸/.test(t)) { signs.push('soft_rot'); matchedLabels.push('腐敗/悪臭'); }
    if (/穴|食べ|食害|かじ|フン|ふん|青虫|イモムシ|ヨトウ|アブラムシ|ベタ|べた/.test(t)) { signs.push('holes_insect'); matchedLabels.push('食害/害虫'); }
    if (/かすれ|カスレ|銀|白い点|小点|クモ|糸|ハダニ|アザミウマ/.test(t)) { signs.push('silver_speck'); matchedLabels.push('白いカスレ/小点'); }
    if (/藻|アオコ|コケ|こけ|緑色.*スポンジ|コバエ|小バエ|キノコバエ/.test(t)) { signs.push('algae_gnat'); matchedLabels.push('藻/コバエ'); }

    // Direct keyword boost for explicit mentions
    if (/チップバーン|カルシウム|ca欠/.test(t)) directIds.push('sym_tipburn');
    if (/鉄欠|クロロシス/.test(t)) directIds.push('sym_fe_chlorosis');
    if (/窒素|n欠/.test(t)) directIds.push('sym_n_def');
    if (/マグネシウム|苦土|mg欠/.test(t)) directIds.push('sym_mg_def');
    if (/カリウム|加里|k欠/.test(t)) directIds.push('sym_k_def');
    if (/リン酸|燐酸|p欠/.test(t)) directIds.push('sym_p_def');
    if (/ホウ素|ほう素|b欠/.test(t)) directIds.push('sym_b_def');
    if (/マンガン|mn欠/.test(t)) directIds.push('sym_mn_def');
    if (/亜鉛|zn欠/.test(t)) directIds.push('sym_zn_def');
    if (/硫黄|s欠/.test(t)) directIds.push('sym_s_def');
    if (/うどんこ/.test(t)) directIds.push('sym_powdery_mildew');
    if (/べと病|白さび/.test(t)) directIds.push('sym_downy_mildew');
    if (/軟腐|灰色かび|菌核/.test(t)) directIds.push('sym_soft_rot');
    if (/アブラムシ/.test(t)) directIds.push('sym_aphid');
    if (/コナガ|ヨトウ|アオムシ|青虫/.test(t)) directIds.push('sym_caterpillar');
    if (/アザミウマ|ハダニ/.test(t)) directIds.push('sym_thrips_mites');
    if (/コバエ|キノコバエ/.test(t)) directIds.push('sym_fungus_gnat');
    if (/藻|アオコ/.test(t)) directIds.push('sym_algae');

    // Auto-extract embedded EC / pH / water temp from free text
    let ecMs = null, phVal = null, tempVal = null;
    const phM = t.match(/ph\s*[:=：]?\s*(\d+(?:\.\d+)?)/);
    if (phM) { phVal = parseFloat(phM[1]); matchedLabels.push(`文中pH:${phVal}`); }
    const ecM = t.match(/ec\s*[:=：]?\s*(\d+(?:\.\d+)?)/);
    if (ecM) { ecMs = parseOptionalEcMs(ecM[1]); matchedLabels.push(`文中EC:${Math.round(ecMs * 1000)}`); }
    const wtM = t.match(/(?:水温|温度)\s*[:=：]?\s*(\d+(?:\.\d+)?)\s*(?:℃|度|c)?/);
    if (wtM) { tempVal = parseFloat(wtM[1]); matchedLabels.push(`文中水温:${tempVal}℃`); }

    return {
      parts: [...new Set(parts)],
      signs: [...new Set(signs)],
      ecMs, phVal, tempVal,
      directIds: [...new Set(directIds)],
      matchedLabels: [...new Set(matchedLabels)]
    };
  }

  function runDetailedDiagnosis() {
    const out = document.getElementById('detailedDiagOutput');
    if (!out) return;
    const crop = getCropById(document.getElementById('adviceCropSelect')?.value);
    const tankVolL = Math.max(1, parseFloat(document.getElementById('adviceTankVolInput')?.value) || 20);
    const freeText = (document.getElementById('diagFreeTextInput')?.value || '').trim();
    const parsed = analyzeFreeTextSymptoms(freeText);

    const ecInput = parseOptionalEcMs(document.getElementById('diagEcInput')?.value);
    const phRaw = String(document.getElementById('diagPhInput')?.value ?? '').trim();
    const phInput = phRaw ? parseFloat(phRaw) : null;
    const tempRaw = String(document.getElementById('diagTempInput')?.value ?? '').trim();
    const tempInput = tempRaw ? parseFloat(tempRaw) : null;

    const ecMs = ecInput !== null ? ecInput : parsed.ecMs;
    const phVal = Number.isFinite(phInput) ? phInput : parsed.phVal;
    const tempVal = Number.isFinite(tempInput) ? tempInput : parsed.tempVal;

    const effectiveParts = new Set(parsed.parts);
    if (diagSelectedPart !== 'any') effectiveParts.add(diagSelectedPart);
    const effectiveSigns = new Set([...diagSelectedSigns, ...parsed.signs]);

    const hasInput = freeText.length > 0 || effectiveParts.size > 0 || effectiveSigns.size > 0 || ecMs !== null || Number.isFinite(phVal) || Number.isFinite(tempVal);
    if (!hasInput) {
      out.innerHTML = `<div class="muted-text" style="font-size:12px; margin-top:8px;">「今の作物の状態（文章入力）」「部位」「見た目の変化」「EC・pH・水温」のいずれかを1つ以上入れてから押してください。</div>`;
      return;
    }

    const [cropEcMin, cropEcMax] = crop ? parseRange(crop.ec_growth_ms) : [1.0, 1.5];
    const [cropWtMin, cropWtMax] = crop ? parseRange(crop.water_temp_c) : [18, 22];

    const envFlags = [];
    if (Number.isFinite(phVal) && phVal >= 6.8) envFlags.push(`実測pH <strong>${phVal}</strong>（高め）→ 鉄・マンガン・ホウ素・亜鉛・リン酸が不溶化して吸収阻害が起きやすい状態です！まずpH 5.8〜6.2への調整が最優先。`);
    if (Number.isFinite(phVal) && phVal <= 5.2) envFlags.push(`実測pH <strong>${phVal}</strong>（低め）→ マグネシウム・カルシウムの吸収阻害と根傷みが起きやすい状態です。`);
    if (ecMs !== null && ecMs > cropEcMax + 0.2) envFlags.push(`実測EC <strong>${Math.round(ecMs * 1000)}</strong>（上限 ${Math.round(cropEcMax * 1000)} 超過）→ 塩類過剰ストレス・チップバーン誘発リスク大。`);
    if (ecMs !== null && ecMs < cropEcMin - 0.15) envFlags.push(`実測EC <strong>${Math.round(ecMs * 1000)}</strong>（下限 ${Math.round(cropEcMin * 1000)} 未満）→ 養分不足（N・K等）の可能性大。`);
    if (Number.isFinite(tempVal) && tempVal >= Math.max(24, cropWtMax + 2)) envFlags.push(`実測水温 <strong>${tempVal}℃</strong>（高温）→ 溶存酸素低下による根腐れ・しおれリスクが急上昇しています。`);
    if (Number.isFinite(tempVal) && tempVal <= Math.min(15, cropWtMin - 2)) envFlags.push(`実測水温 <strong>${tempVal}℃</strong>（低温）→ リン酸（P）の吸収阻害・生育停滞が起きやすい状態です。`);

    const scored = SYMPTOM_ADVICE_DB.map(sym => {
      const m = SYMPTOM_META[sym.id] || { parts: [], signs: [] };
      let score = 0;
      const reasons = [];

      if (parsed.directIds.includes(sym.id)) { score += 55; reasons.push('入力語と直接一致'); }

      if (effectiveParts.size > 0) {
        const partHit = [...effectiveParts].some(p => m.parts.includes(p));
        if (partHit) { score += 32; reasons.push('発生部位が一致'); }
        else { score -= 12; }
      }
      let signHits = 0;
      effectiveSigns.forEach(sg => {
        if (m.signs.includes(sg)) { score += 36; signHits++; }
      });
      if (signHits > 0) reasons.push(`見た目サイン ${signHits}件一致`);

      if (crop && sym.families.includes(crop.family)) { score += 10; reasons.push(`${crop.family}で発生しやすい`); }

      if (Number.isFinite(phVal)) {
        if (phVal >= 6.8 && m.phHigh) { score += 26; reasons.push(`高pH(${phVal})と強く一致`); }
        if (phVal <= 5.2 && m.phLow)  { score += 26; reasons.push(`低pH(${phVal})と強く一致`); }
      }
      if (ecMs !== null) {
        if (ecMs > cropEcMax + 0.15 && m.ecHigh) { score += 26; reasons.push(`高EC(${Math.round(ecMs * 1000)})と強く一致`); }
        if (ecMs < cropEcMin - 0.1  && m.ecLow)  { score += 24; reasons.push(`低EC(${Math.round(ecMs * 1000)})と強く一致`); }
      }
      if (Number.isFinite(tempVal)) {
        if (tempVal >= 24 && m.tempHigh) { score += 26; reasons.push(`高水温(${tempVal}℃)と強く一致`); }
        if (tempVal <= 15 && m.tempLow)  { score += 26; reasons.push(`低水温(${tempVal}℃)と強く一致`); }
      }
      return { sym, meta: m, score, reasons };
    }).filter(x => x.score > 10).sort((a, b) => b.score - a.score).slice(0, 3);

    if (!scored.length) {
      out.innerHTML = `<div class="muted-text" style="font-size:12px; margin-top:8px;">入力された言葉だけでは候補を絞りきれませんでした。「②部位」「③見た目の変化」をタップするか、下の「これかな？」全22症状一覧から選んでみてください。</div>`;
      return;
    }

    const maxScore = Math.max(45, scored[0].score);
    const parsedStrip = parsed.matchedLabels.length
      ? `<div class="muted-text" style="font-size:11px; margin-top:8px;">入力文から検出：${parsed.matchedLabels.join(' ・ ')}</div>`
      : '';
    const envHtml = envFlags.length
      ? `<div style="margin:8px 0; padding:8px 10px; border-radius:8px; background:#FFF8EC; border:1px solid rgba(199,138,45,0.35); font-size:11.5px; display:flex; flex-direction:column; gap:3px;">
          <strong style="color:#8C5A1E;">実測数値からの優先アラート：</strong>
          ${envFlags.map(f => `<div>・${f}</div>`).join('')}
        </div>`
      : '';

    out.innerHTML = `
      ${parsedStrip}
      ${envHtml}
      <div style="margin-top:8px; display:flex; flex-direction:column; gap:8px;">
        ${scored.map((item, idx) => {
          const pct = Math.min(98, Math.max(42, Math.round((item.score / maxScore) * (idx === 0 ? 94 : 88))));
          const doseHtml = idx === 0 ? buildSymptomDoseBoxHtml(item.sym, crop, tankVolL) : '';
          return `
            <div style="padding:10px 11px; border-radius:10px; background:#fff; border:1px solid ${idx === 0 ? 'var(--brand)' : 'var(--border)'};">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
                <strong style="font-size:13.5px; color:${idx === 0 ? 'var(--brand)' : 'var(--ink)'};">第${idx + 1}候補：${item.sym.diag}</strong>
                <span class="badge ${idx === 0 ? 'badge-ok' : 'badge-info'}">一致度 約${pct}%</span>
              </div>
              <div class="muted-text" style="font-size:11.5px; margin-bottom:5px;">
                根拠：${item.reasons.join(' ／ ') || item.sym.look}
              </div>
              ${item.meta.diff ? `<div style="font-size:11.5px; color:#2B6380; margin-bottom:6px;"><strong>見分け方：</strong>${item.meta.diff}</div>` : ''}
              ${doseHtml}
              <button type="button" class="btn btn-secondary btn-sm" data-symptom-id="${item.sym.id}">この候補の詳しい対処・投入量を開く</button>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  // ---------- Master Render ----------
  function renderAll() {
    renderHome();
    renderDeviceSwitcher();
    renderPanelMap();
    populateLayoutCropSelect(document.getElementById('cropSearchInput').value);
    renderProposalResult();
    populatePlannerSelectors();
    renderPlannerOutput();
    renderSchedule();
    populateNutrientSelectors();
    renderNutrientLogs();
    renderQuantLogs();
    runQuantitativeCalc(false);
    renderSchoolManualCalc();
    populateDiagnoseSelectors();
  }

  // ---------- Event Wiring ----------
  function initEvents() {
    const now = new Date();
    const w = ['日', '月', '火', '水', '木', '金', '土'][now.getDay()];
    document.getElementById('headerDateLabel').textContent = `${now.getMonth() + 1}月${now.getDate()}日(${w}) ・ v24`;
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
    document.getElementById('addNurseryBtn')?.addEventListener('click', openAddNurseryModal);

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

    document.getElementById('checkDeviceSelect')?.addEventListener('change', (e) => {
      syncCheckTargetEcInputs(e.target.value);
      runNutrientCheck(false);
    });
    ['checkTargetEcMinInput', 'checkTargetEcMaxInput'].forEach(id => {
      document.getElementById(id)?.addEventListener('input', () => {
        const dev = getDeviceById(document.getElementById('checkDeviceSelect')?.value);
        if (dev) {
          state.checkEcTargets = state.checkEcTargets || {};
          state.checkEcTargets[dev.tank_id] = {
            minRaw: document.getElementById('checkTargetEcMinInput')?.value ?? '',
            maxRaw: document.getElementById('checkTargetEcMaxInput')?.value ?? ''
          };
          saveState(true);
        }
        runNutrientCheck(false);
      });
    });
    document.getElementById('runNutrientCheckBtn').addEventListener('click', () => runNutrientCheck(false));
    document.getElementById('saveNutrientLogBtn').addEventListener('click', () => runNutrientCheck(true));

    // Quantitative Management listeners
    document.getElementById('quantDeviceSelect')?.addEventListener('change', (e) => {
      syncQuantTankVolInput(e.target.value);
      renderQuantTankSummary();
      runQuantitativeCalc(false);
    });
    document.getElementById('quantMethodSelect')?.addEventListener('change', () => runQuantitativeCalc(false));
    document.getElementById('quantDaysInput')?.addEventListener('input', () => runQuantitativeCalc(false));
    ['quantTargetEcInput', 'quantLowerEcInput'].forEach(id => {
      document.getElementById(id)?.addEventListener('input', () => {
        const dev = getDeviceById(document.getElementById('quantDeviceSelect')?.value);
        if (dev) {
          state.tankEcTargets = state.tankEcTargets || {};
          state.tankEcTargets[dev.tank_id] = {
            targetRaw: document.getElementById('quantTargetEcInput')?.value ?? '',
            lowerRaw: document.getElementById('quantLowerEcInput')?.value ?? ''
          };
          saveState(true);
        }
        renderQuantTankSummary();
        runQuantitativeCalc(false);
      });
    });
    document.getElementById('quantFertPreset')?.addEventListener('change', (e) => {
      const f = document.getElementById('quantCustomNField');
      if (f) f.style.display = e.target.value === 'custom' ? 'flex' : 'none';
      runQuantitativeCalc(false);
    });
    document.getElementById('quantTankVolInput')?.addEventListener('change', () => {
      const devId = document.getElementById('quantDeviceSelect')?.value || getDevices()[0].id;
      const dev = getDeviceById(devId);
      const v = Math.max(1, parseFloat(document.getElementById('quantTankVolInput')?.value) || 20);
      state.tankVolumes = state.tankVolumes || {};
      state.tankVolumes[dev.tank_id] = v;
      saveState(true);
      runQuantitativeCalc(false);
    });
    document.getElementById('quantEcNowInput')?.addEventListener('input', () => runQuantitativeCalc(false));
    document.getElementById('calcQuantBtn')?.addEventListener('click', () => runQuantitativeCalc(false));
    document.getElementById('saveQuantLogBtn')?.addEventListener('click', () => runQuantitativeCalc('normal'));
    document.getElementById('saveQuantZeroBtn')?.addEventListener('click', () => runQuantitativeCalc('zero'));
    document.getElementById('schoolWaterLInput')?.addEventListener('input', renderSchoolManualCalc);
    document.getElementById('schoolCustomEcInput')?.addEventListener('input', renderSchoolManualCalc);
    document.getElementById('schoolChemWaterLInput')?.addEventListener('input', renderSchoolManualCalc);

    // Tab 5: Symptom Diagnosis & Deficiency Advice listeners
    document.getElementById('adviceCropSearchInput')?.addEventListener('input', (e) => {
      populateAdviceCropSelect(e.target.value);
    });
    document.getElementById('adviceCropSelect')?.addEventListener('change', () => {
      renderAdviceCropQuickInfo();
      renderSymptomGrid();
      renderSymptomAdviceDetail();
    });
    document.getElementById('adviceTankSelect')?.addEventListener('change', (e) => {
      const advDev = getDeviceById(e.target.value);
      const advVolEl = document.getElementById('adviceTankVolInput');
      if (advDev && advVolEl) advVolEl.value = getSavedTankVolume(advDev.tank_id);
      renderSymptomAdviceDetail();
    });
    document.getElementById('adviceTankVolInput')?.addEventListener('input', () => {
      const advDev = getDeviceById(document.getElementById('adviceTankSelect')?.value);
      const v = Math.max(1, parseFloat(document.getElementById('adviceTankVolInput')?.value) || 20);
      if (advDev) {
        state.tankVolumes = state.tankVolumes || {};
        state.tankVolumes[advDev.tank_id] = v;
        saveState(true);
      }
      renderSymptomAdviceDetail();
      if (document.getElementById('detailedDiagOutput')?.innerHTML.trim()) runDetailedDiagnosis();
    });
    document.getElementById('diagPullLatestBtn')?.addEventListener('click', () => {
      const dev = getDeviceById(document.getElementById('adviceTankSelect')?.value);
      const latestNut = (state.nutrientLogs || []).find(l => l.deviceId === dev?.id || l.tankName === dev?.tank_name);
      const latestQuant = (state.quantLogs || []).find(l => l.tankId === dev?.tank_id);
      const ecSrc = latestNut?.ec ?? latestQuant?.ecNow ?? null;
      if (ecSrc != null) document.getElementById('diagEcInput').value = Math.round(ecSrc * 1000);
      if (latestNut?.ph != null) document.getElementById('diagPhInput').value = latestNut.ph;
      if (latestNut?.waterTemp != null) document.getElementById('diagTempInput').value = latestNut.waterTemp;
      showToast(ecSrc != null || latestNut ? '直近ログの数値を読み込みました' : 'このタンクの点検ログがまだありません');
    });
    document.getElementById('runDetailedDiagBtn')?.addEventListener('click', runDetailedDiagnosis);
    document.getElementById('clearDetailedDiagBtn')?.addEventListener('click', () => {
      diagSelectedPart = 'any';
      diagSelectedSigns.clear();
      document.querySelectorAll('#diagPartChips .chip').forEach(ch => ch.classList.toggle('active', ch.dataset.diagPart === 'any'));
      document.querySelectorAll('#diagSignChips .chip').forEach(ch => ch.classList.remove('active'));
      ['diagFreeTextInput', 'diagEcInput', 'diagPhInput', 'diagTempInput'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
      const out = document.getElementById('detailedDiagOutput');
      if (out) out.innerHTML = '';
    });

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

    // Sale reverse & Year-round planner listeners
    ['planCropSelect', 'planSaleDateInput', 'planIntervalSelect', 'planWeekdaySelect', 'planQtyInput', 'planRoomTempInput', 'planLightEnvSelect'].forEach(id => {
      document.getElementById(id)?.addEventListener('change', renderPlannerOutput);
      document.getElementById(id)?.addEventListener('input', renderPlannerOutput);
    });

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

      const qDayBtn = e.target.closest('[data-set-quant-days]');
      if (qDayBtn) {
        const dEl = document.getElementById('quantDaysInput');
        if (dEl) dEl.value = qDayBtn.dataset.setQuantDays;
        runQuantitativeCalc(false);
        return;
      }

      const diagPartBtn = e.target.closest('[data-diag-part]');
      if (diagPartBtn) {
        diagSelectedPart = diagPartBtn.dataset.diagPart;
        document.querySelectorAll('#diagPartChips .chip').forEach(ch => ch.classList.toggle('active', ch === diagPartBtn));
        return;
      }

      const diagSignBtn = e.target.closest('[data-diag-sign]');
      if (diagSignBtn) {
        const sg = diagSignBtn.dataset.diagSign;
        if (diagSelectedSigns.has(sg)) diagSelectedSigns.delete(sg);
        else diagSelectedSigns.add(sg);
        diagSignBtn.classList.toggle('active', diagSelectedSigns.has(sg));
        return;
      }

      const symCatBtn = e.target.closest('[data-sym-cat]');
      if (symCatBtn) {
        activeSymptomCat = symCatBtn.dataset.symCat;
        document.querySelectorAll('#symptomCategoryChips .chip').forEach(ch => ch.classList.toggle('active', ch === symCatBtn));
        renderSymptomGrid();
        return;
      }

      const symBtn = e.target.closest('[data-symptom-id]');
      if (symBtn) {
        activeSymptomId = symBtn.dataset.symptomId;
        renderSymptomGrid();
        renderSymptomAdviceDetail();
        document.getElementById('symptomAdviceOutput')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return;
      }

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

      const plantNursery = e.target.closest('[data-plant-nursery]');
      if (plantNursery) { startTransplantFromNursery(plantNursery.dataset.plantNursery); return; }

      const delNursery = e.target.closest('[data-delete-nursery]');
      if (delNursery) {
        const targetN = (state.nurseryBatches || []).find(n => n.id === delNursery.dataset.deleteNursery);
        if (!targetN) return;
        const canDel = isAdminUser() || ((profile.name || '').trim() && (profile.name || '').trim() === (targetN.grower || '').trim());
        if (!canDel) { showToast('他人の育苗データは本人または管理者のみ削除できます'); return; }
        if (!window.confirm('この育苗箱データを削除しますか？')) return;
        state.nurseryBatches = (state.nurseryBatches || []).filter(n => n.id !== targetN.id);
        if (pendingNurseryId === targetN.id) pendingNurseryId = null;
        saveState(); renderAll(); showToast('育苗データを削除しました'); return;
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

      const pickLayout = e.target.closest('[data-pick-layout-crop]');
      if (pickLayout) {
        document.getElementById('layoutCropSelect').value = pickLayout.dataset.pickLayoutCrop;
        syncLayoutSpacingHints();
        runOptimalProposal();
        return;
      }

      const growerChip = e.target.closest('[data-schedule-grower]');
      if (growerChip) { scheduleGrowerFilter = growerChip.dataset.scheduleGrower; renderSchedule(); return; }

      const pModeBtn = e.target.closest('[data-planner-mode]');
      if (pModeBtn) {
        plannerMode = pModeBtn.dataset.plannerMode;
        renderPlannerOutput();
        return;
      }

      if (e.target.id === 'reserveSaleToNurseryBtn' || e.target.id === 'startYearRoundCycle1Btn') {
        const crop = getCropById(document.getElementById('planCropSelect')?.value);
        if (!crop) return;
        const qty = Math.max(1, parseInt(document.getElementById('planQtyInput')?.value, 10) || 20);
        const rt = parseFloat(document.getElementById('planRoomTempInput')?.value) || 20;
        const le = document.getElementById('planLightEnvSelect')?.value || 'led_std';
        const targetHarv = e.target.id === 'reserveSaleToNurseryBtn'
          ? (document.getElementById('planSaleDateInput')?.value || addDays(todayISO(), 40))
          : (e.target.dataset.yrHarv || addDays(todayISO(), 40));
        const sched = calculateFromHarvestDate(crop, targetHarv, rt, le);
        state.nurseryBatches = state.nurseryBatches || [];
        state.nurseryBatches.unshift({
          id: 'nur_' + Date.now(),
          cropId: crop.id,
          qty,
          grower: profile.name || '担当者',
          ...sched
        });
        saveState();
        renderAll();
        switchTab('home');
        showToast(`${crop.name}（${qty}株・播種 ${formatJP(sched.sowDate)} → 定植 ${formatJP(sched.transplantDate)}）を育苗箱へ登録しました！`);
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
