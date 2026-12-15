// ============================================================================
// SUIKO 本番設定ファイル（Firebase リアルタイムクラウド同期 設定済み）
// ============================================================================

window.SUIKO_CONFIG = {
  // 学校・農園の名前（画面ヘッダーに表示）
  schoolName: "水耕栽培ラボ",

  // クラウド保存先の識別ID
  labId: "school-main-rack",

  // 学校の合言葉PIN（空 "" なら合言葉なし。設定したい場合は例: "2026"）
  accessPin: "",

  // 先生・管理者パスコード（他人の作物削除・装置編集・全リセットのロック解除用）
  adminPin: "9999",

  // Google Apps Script（スプレッドシート＆カレンダー自動保存）のURL（任意・あとから設定可）
  gasUrl: "",

  // Firebase リアルタイムクラウド同期設定（suiko-app）
  firebase: {
    apiKey: "AIzaSyCqTKOV-SGdo07Z53mZZzjsA4EGph-vBqo",
    authDomain: "suiko-app.firebaseapp.com",
    projectId: "suiko-app",
    storageBucket: "suiko-app.firebasestorage.app",
    messagingSenderId: "1003261594056",
    appId: "1:1003261594056:web:b8f80fe4121610de44d8fd",
    measurementId: "G-4NKC0GY11G"
  }
};
