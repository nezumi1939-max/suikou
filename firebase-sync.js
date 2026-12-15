// Firebase Cloud Firestore リアルタイム同期ブリッジ（ES Module動的ロード・ビルド不要）
(function () {
  'use strict';

  const CLIENT_ID = 'client_' + Math.random().toString(36).slice(2, 10);
  let db = null;
  let docRef = null;
  let unsub = null;
  let setDocFn = null;
  let pushTimer = null;
  let connected = false;

  async function connect(firebaseConfig, labId, onRemoteData, onStatus) {
    disconnect();
    if (!firebaseConfig || !firebaseConfig.apiKey || !firebaseConfig.projectId) {
      onStatus?.('local', 'ローカル保存');
      return false;
    }

    onStatus?.('connecting', 'クラウド接続中…');
    try {
      const appMod = await import('https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js');
      const fsMod = await import('https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js');

      const existing = appMod.getApps();
      const app = existing.length
        ? existing[0]
        : appMod.initializeApp(firebaseConfig);

      db = fsMod.getFirestore(app);
      setDocFn = fsMod.setDoc;
      const safeLabId = (labId || 'school-main-rack').replace(/[^a-zA-Z0-9_-]/g, '_');
      docRef = fsMod.doc(db, 'suiko_labs', safeLabId);

      // Initial check + real-time listener
      unsub = fsMod.onSnapshot(
        docRef,
        (snap) => {
          connected = true;
          onStatus?.('live', 'クラウド同期中');
          if (snap.exists()) {
            const data = snap.data();
            if (data && data._lastClientId !== CLIENT_ID && data.stateJson) {
              try {
                const parsed = JSON.parse(data.stateJson);
                onRemoteData?.(parsed, data.updatedBy || '');
              } catch (e) {}
            }
          }
        },
        (err) => {
          connected = false;
          console.error('Firestore sync error:', err);
          onStatus?.('error', '同期エラー（設定確認）');
        }
      );
      return true;
    } catch (err) {
      connected = false;
      console.error('Firebase init error:', err);
      onStatus?.('error', 'クラウド未接続');
      return false;
    }
  }

  function pushState(stateObj, updatedBy) {
    if (!docRef || !setDocFn) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(async () => {
      try {
        await setDocFn(docRef, {
          stateJson: JSON.stringify(stateObj),
          updatedAt: new Date().toISOString(),
          updatedBy: updatedBy || 'メンバー',
          _lastClientId: CLIENT_ID
        }, { merge: true });
      } catch (err) {
        console.error('Firestore push failed:', err);
      }
    }, 300);
  }

  function disconnect() {
    if (unsub) {
      try { unsub(); } catch (e) {}
      unsub = null;
    }
    connected = false;
    docRef = null;
  }

  function parseFirebaseConfigInput(rawText) {
    if (!rawText || !rawText.trim()) return null;
    const text = rawText.trim();
    // Try pure JSON first
    try {
      const obj = JSON.parse(text);
      if (obj && obj.apiKey && obj.projectId) return obj;
    } catch (e) {}

    // Extract key-value pairs from JS snippet copied directly from Firebase Console
    const keys = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId'];
    const result = {};
    for (const k of keys) {
      const re = new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`);
      const m = text.match(re);
      if (m) result[k] = m[1];
    }
    return (result.apiKey && result.projectId) ? result : null;
  }

  window.SuikoCloud = {
    connect,
    pushState,
    disconnect,
    parseFirebaseConfigInput,
    isConnected: () => connected
  };
})();
