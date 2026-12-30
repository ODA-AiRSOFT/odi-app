// odi game server: Cloudflare Worker + Durable Object (single room "main")
// v30: team display names (HQ-editable) persist in master storage and
// are broadcast to every client (join screen included, before joining).
// HP/status state is authoritative here. Clients only report hit events.
// v23: default roles split FO and medic into separate roles. Saved
// data is never overwritten/deleted: if a saved master still has the
// old combined FO-medic role and no separate FO/medic, the two new
// defaults are appended once (migration flag) and the old role stays
// for HQ to delete manually.
// v22: game progression (hit / medicRevive) only while phase==='playing';
// lobby/ended hits are rejected here and not even sent by the client.
// HQ manual status changes stay available in any phase, and HQ
// "injure" now costs 1 HP exactly like a hit (hp<=0 -> retired).
// v21: role master / settings / friendlyFire persist in Durable Object
// storage. Before v21 they lived in memory only, so they survived some
// deploys (instance not evicted) and vanished on others.
// HQ password is a Worker secret (HQ_PASS), never committed to the repo.

// attack = damage value dealt (1, 2 or 4); device power = log2(attack)
// seeded only when storage has no roles yet; never overwrites saved data
const DEFAULT_ROLES = [
  { id: 'platoon-leader', name: '小隊長', attack: 2, medic: false, selfHeal: false },
  { id: 'squad-leader', name: '分隊長', attack: 2, medic: false, selfHeal: false },
  { id: 'rifleman', name: 'ライフルマン', attack: 2, medic: false, selfHeal: false },
  { id: 'sniper', name: '狙撃手', attack: 2, medic: false, selfHeal: false },
  { id: 'machine-gunner', name: '機関銃手', attack: 2, medic: false, selfHeal: false },
  { id: 'fo', name: 'FO', attack: 2, medic: false, selfHeal: false, cas: true }, // v108 CAS request role
  { id: 'medic', name: 'メディック', attack: 2, medic: true, selfHeal: false },
  { id: 'drone-scout', name: 'ドローン偵察', attack: 2, medic: false, selfHeal: false, drone: true },
];

function sanitizeAttack(r) {
  // accept new numeric damage value; fall back to legacy power (0/1/2)
  let n = Number(r.attack);
  if (!Number.isFinite(n) && Number.isFinite(Number(r.power)))
    n = Math.pow(2, Math.max(0, Math.min(2, Math.round(Number(r.power)))));
  if (!Number.isFinite(n)) n = 2;
  // device only supports damage 1/2/4: snap to the nearest supported value
  return n < 1.5 ? 1 : n < 3 ? 2 : 4;
}

// HQ shows which browser each player joined from (inside the ...
// menu, user decision). Only the label is kept, never the raw UA.
// Bluetooth Browser has no confirmed UA token: a WKWebView UA
// (iPhone/iPad + AppleWebKit, no Safari/ token, not Bluefy) with
// the Bluetooth API present is shown as an estimate, not a fact.
function detectBrowser(userAgent, hasBluetooth) {
  const ua = String(userAgent || '').slice(0, 512);
  if (!ua) return 'ブラウザ不明';
  if (/Bluefy\//.test(ua)) return 'Bluefy';
  if (/CriOS\//.test(ua)) return 'Chrome（iOS）';
  if (/FxiOS\//.test(ua)) return 'Firefox（iOS）';
  if (/EdgiOS\/|EdgA\/|Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|OPT\//.test(ua)) return 'Opera';
  if (/SamsungBrowser\//.test(ua)) return 'Samsung Internet';
  if (/Firefox\//.test(ua)) return 'Firefox';
  const ios = /iPhone|iPad|iPod/.test(ua);
  if (ios && /AppleWebKit/.test(ua) && !/Safari\//.test(ua))
    return hasBluetooth ? 'Bluetooth Browser（推定）' : 'ブラウザ不明';
  if (/Android/.test(ua) && /; wv\)/.test(ua)) return 'Android WebView';
  if (/Android/.test(ua) && /Chrome\//.test(ua)) return 'Chrome（Android）';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'ブラウザ不明';
}

function sanitizeTeamNames(input, fallback) {
  const out = { A: fallback.A, B: fallback.B };
  if (input && typeof input === 'object') {
    for (const t of ['A', 'B']) {
      if (input[t] !== undefined) {
        const name = String(input[t] || '').trim().slice(0, 20);
        out[t] = name || t; // blank resets to the plain letter
      }
    }
  }
  return out;
}

// v40: HQ-editable voice settings (voice type / rate / per-event sounds),
// persisted in master storage and broadcast to every client. Each event
// plays fx1 -> fx2 -> speech text (blank = silent) -> fx3 on the device.
// The v39 squelch+utterance x3 repetition is abolished.
const EVENT_KEYS = ['join','start','hit','call','heal','medic','allyDown','retire',
  'remain5','remain1','remain30','win','lose','draw','end','connect','disconnect','hqVoice',
  'ready','readyCancel','disconnectAlert']; // v103: every used voice has a row
const FX_OPTIONS = ['','hit','call','heal','notify','ally-down','disconnect','connect',
  'count-beep','count-go','countdown','start','end','hotaru','win','lose',
  'radio-start','radio-end','radio-hiss'];
const DEFAULT_EVENT_SOUNDS = {
  join: { fx1: 'connect', fx2: 'notify', text: '', fx3: '' },
  start: { fx1: 'countdown', fx2: '', text: '作戦開始', fx3: '' },
  hit: { fx1: 'hit', fx2: '', text: '負傷しました', fx3: '' }, // v103: injured announcement
  call: { fx1: 'call', fx2: '', text: '', fx3: '' },
  heal: { fx1: 'heal', fx2: '', text: '', fx3: '' },
  medic: { fx1: '', fx2: '', text: '負傷者あり', fx3: '' },
  allyDown: { fx1: 'ally-down', fx2: '', text: '', fx3: '' },
  retire: { fx1: '', fx2: '', text: '戦闘不能。退場してください', fx3: 'hotaru' },
  remain5: { fx1: '', fx2: '', text: '残り5分', fx3: '' },
  remain1: { fx1: '', fx2: '', text: '残り1分', fx3: '' },
  remain30: { fx1: '', fx2: '', text: '残り30秒', fx3: '' },
  win: { fx1: 'win', fx2: '', text: '作戦成功', fx3: '' },
  lose: { fx1: 'lose', fx2: '', text: '作戦失敗', fx3: '' },
  draw: { fx1: '', fx2: '', text: '引き分け', fx3: '' },
  end: { fx1: 'end', fx2: '', text: 'ゲーム終了', fx3: '' },
  connect: { fx1: 'connect', fx2: '', text: '', fx3: '' },
  disconnect: { fx1: 'disconnect', fx2: '', text: '', fx3: '' },
  hqVoice: { fx1: 'notify', fx2: 'radio-start', text: '', fx3: 'radio-end' },
  ready: { fx1: 'notify', fx2: '', text: '準備完了', fx3: '' },
  readyCancel: { fx1: 'notify', fx2: '', text: '準備を取り消しました', fx3: '' },
  // text is a sample; the actual line names the disconnected device(s)
  disconnectAlert: { fx1: '', fx2: '', text: 'レシーバーが切断されました', fx3: '' },
};
const DEFAULT_VOICE_SETTINGS = {
  voice: 'Charon', rate: 1.5,
  events: JSON.parse(JSON.stringify(DEFAULT_EVENT_SOUNDS)),
};
// v43: Google Chirp 3 HD ja-JP voices (30). Generation happens only
// inside this Durable Object, requested over the existing WebSocket:
// authenticated HQ (any voice, free text <=100 chars) or a joined
// player (only the current fixed event lines, settings voice/rate).
// There is no public HTTP TTS endpoint to abuse.
const CHIRP_MALE = ['Achird','Algenib','Algieba','Alnilam','Charon','Enceladus','Fenrir','Iapetus','Orus','Puck','Rasalgethi','Sadachbia','Sadaltager','Schedar','Umbriel','Zubenelgenubi'];
const CHIRP_FEMALE = ['Achernar','Aoede','Autonoe','Callirrhoe','Despina','Erinome','Gacrux','Kore','Laomedeia','Leda','Pulcherrima','Sulafat','Vindemiatrix','Zephyr'];
const CHIRP_VOICES = [...CHIRP_MALE, ...CHIRP_FEMALE];
const TTS_MAX_CHARS = 100;
// v69: fixed disconnect-alert lines a joined player may request in
// addition to the editable event lines (repeated voice until the
// device reconnects; see index.html startDisconnectAlert).
const FIXED_PLAYER_TTS_LINES = [
  'レシーバーが切断されました',
  '送信機が切断されました',
  'レシーバーと送信機が切断されました',
  // v102: ready-button voice test (waiting room). Without this the
  // player TTS request was rejected as not-allowed and the client
  // showed 音声を生成できませんでした.
  '準備完了',
  '準備を取り消しました',
  // v104: injured announcement must always be requestable
  '負傷しました',
];
const TTS_DAILY_CHAR_BUDGET = 30000; // generated chars/day (cache hits free)
const TTS_CACHE_MAX = 240;           // cached mp3 entries in DO storage
function sanitizeVoiceSettings(input, fallback) {
  const base = fallback && fallback.events ? fallback : DEFAULT_VOICE_SETTINGS;
  const out = JSON.parse(JSON.stringify(base));
  if (!out.events) out.events = JSON.parse(JSON.stringify(DEFAULT_EVENT_SOUNDS));
  delete out.texts; // v39 shape, migrated into events below
  if (out.events.hit && !out.events.hit.text)
    out.events.hit.text = DEFAULT_EVENT_SOUNDS.hit.text; // v104
  if (!input || typeof input !== 'object') return out;
  if (CHIRP_VOICES.includes(input.voice)) out.voice = input.voice;
  else if (typeof input.voiceType === 'string') // migrate v41 device-voice types
    out.voice = input.voiceType.startsWith('female') ? 'Kore' : 'Charon';
  delete out.voiceType;
  const r = Number(input.rate);
  if (Number.isFinite(r)) out.rate = Math.max(0.6, Math.min(2.2, r));
  if (input.events && typeof input.events === 'object') {
    // v104: a blank hit line means no injured announcement at all.
    // The v103 one-time fill missed settings that were re-saved with
    // the ready rows present but the hit text still blank, so fill a
    // blank hit line unconditionally (HQ can still change the text).
    for (const k of EVENT_KEYS) {
      const e = input.events[k];
      if (!e || typeof e !== 'object') continue;
      for (const f of ['fx1', 'fx2', 'fx3'])
        if (FX_OPTIONS.includes(e[f])) out.events[k][f] = e[f];
      // blank text is a valid setting (no speech), keep it as-is
      if (typeof e.text === 'string') out.events[k].text = e.text.trim().slice(0, 60);
      if (k === 'hit' && !out.events.hit.text)
        out.events.hit.text = DEFAULT_EVENT_SOUNDS.hit.text;
    }
  } else if (input.texts && typeof input.texts === 'object') {
    // migrate v39 saved texts into the matching event rows
    for (const k of Object.keys(input.texts)) {
      if (out.events[k] && typeof input.texts[k] === 'string' && input.texts[k].trim())
        out.events[k].text = input.texts[k].trim().slice(0, 60);
    }
  }
  if (out.events.hit && !out.events.hit.text)
    out.events.hit.text = DEFAULT_EVENT_SOUNDS.hit.text; // v104
  return out;
}

function sanitizeRoles(input, fallback) {
  if (!Array.isArray(input)) return fallback;
  const seen = new Set();
  const roles = [];
  for (const r of input.slice(0, 20)) {
    if (!r || typeof r !== 'object') continue;
    // empty name allowed: a newly added role starts blank until HQ types it
    const name = String(r.name || '').trim().slice(0, 20);
    let id = String(r.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
    if (!id || seen.has(id)) id = 'role' + (roles.length + 1) + '-' + Math.random().toString(36).slice(2, 7);
    seen.add(id);
    roles.push({
      id, name,
      attack: sanitizeAttack(r),
      medic: !!r.medic,
      selfHeal: !!r.selfHeal,
      drone: !!r.drone, // v80 recon drone role toggle
      cas: !!r.cas, // v108 CAS request toggle
    });
  }

  return roles.length ? roles : fallback;
}

// v108 CAS (TAK): HQ-editable settings, persisted in master storage.
// radius = blast radius (m), impactSec = seconds from request to
// impact (independent of the sound length; HQ enters it after
// listening to the sound), effect = 'hp' (cut hp) | 'random'
// (whole blast randomly all-retire or all-injure, no ratio setting).
const CAS_TYPES = ['drone', 'mortar', 'fighter', 'gunship'];
const DEFAULT_CAS_SETTINGS = {
  maxUses: 2,        // per team per game; 0 = unlimited
  cooldownSec: 120,  // per team, from impact to next request
  types: {
    drone:   { radius: 5, impactSec: 30,  effect: 'hp', hp: 1 },
    mortar:  { radius: 5, impactSec: 60,  effect: 'hp', hp: 1 },
    fighter: { radius: 5, impactSec: 120, effect: 'hp', hp: 1 },
    gunship: { radius: 5, impactSec: 180, effect: 'hp', hp: 1 },
  },
};
function sanitizeCasSettings(input, fallback) {
  const base = fallback && fallback.types ? fallback : DEFAULT_CAS_SETTINGS;
  const out = JSON.parse(JSON.stringify(base));
  if (!input || typeof input !== 'object') return out;
  const clamp = (v, lo, hi, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
  };
  if (input.maxUses !== undefined)
    out.maxUses = Math.round(clamp(input.maxUses, 0, 99, out.maxUses));
  if (input.cooldownSec !== undefined)
    out.cooldownSec = Math.round(clamp(input.cooldownSec, 0, 3600, out.cooldownSec));
  if (input.types && typeof input.types === 'object') {
    for (const t of CAS_TYPES) {
      const src = input.types[t];
      if (!src || typeof src !== 'object') continue;
      const d = out.types[t];
      if (src.radius !== undefined) d.radius = clamp(src.radius, 1, 500, d.radius);
      if (src.impactSec !== undefined)
        d.impactSec = Math.round(clamp(src.impactSec, 1, 3600, d.impactSec));
      if (src.effect === 'hp' || src.effect === 'random') d.effect = src.effect;
      if (src.hp !== undefined) d.hp = Math.round(clamp(src.hp, 1, 20, d.hp));
    }
  }
  return out;
}
function haversineM(a, b, c, d) {
  const p = Math.PI / 180;
  const h = Math.sin((c - a) * p / 2) ** 2 +
    Math.cos(a * p) * Math.cos(c * p) * Math.sin((d - b) * p / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}


// v72: manual LP texts, HQ-editable. Initial values embedded from
// manual-text.json (manual room). Stored in master storage only after
// HQ saves; until then GET /manual-text returns these defaults.
// Extra sections (trouble/appendix) are merged into each OS array;
// the LP matches by step id.
const DEFAULT_MANUAL_TEXT = {"version": 1, "iphone": [{"id": "iphone-01", "title": "Bluefyを入れる", "body": "App Storeで**「Bluefy（ブルーファイ）」**を入れてください（無料）。", "note": "", "gif": "iphone-01a.jpg"}, {"id": "iphone-02", "title": "ODiのページを開く", "body": "Bluefyでこのページを開いてください。\n**oda-airsoft.github.io/odi-app/**", "note": "最初だけ許可画面が出ます。「ペーストを許可」とBluetoothの「許可」を押してください。通知は「許可しない」で大丈夫です。", "gif": "iphone-02a.jpg"}, {"id": "iphone-03", "title": "TOPの見方", "body": "オレンジ色のボタンを、上から順に押していきます。", "note": "", "gif": "top-overview.jpg"}, {"id": "iphone-04", "title": "レシーバーをつなぐ", "body": "レシーバーの電源を入れて、**「デバイス接続」→「レシーバーを接続」**を押し、一覧から自分のレシーバーを選んでください。", "note": "", "gif": "iphone-04-connect-receiver.jpg"}, {"id": "iphone-05", "title": "送信機をつなぐ", "body": "送信機の電源を入れて、**「送信機を接続」**を押し、一覧から自分の送信機を選んでください。", "note": "他人のスマホにつながっている機器は、一覧に出ません。", "gif": "iphone-05-connect-transmitter.jpg"}, {"id": "iphone-06", "title": "名前をつける", "body": "**「デバイス名変更」**で、レシーバーと送信機の両方に自分の名前をつけてください。\n例：「たなか受」「たなか送」", "note": "名前は短くしてください。他人の名前が出ていたら、切断してつなぎ直してください。", "gif": "rename-devices.jpg"}, {"id": "iphone-07", "title": "マイデバイス登録（最初だけ）", "body": "**家か、ほかの人から離れた場所で**やってください。レシーバーと送信機の両方で**「マイデバイス登録」**を押します。", "note": "登録後は、違う機器を選んでも自動で切断されます。機器を変える時は「マイデバイス解除」、その回だけ別機器を使う時は接続前に「一時的に別機器を許可」を押してください。", "gif": "mydevice-register.jpg"}, {"id": "iphone-08", "title": "ユーザー設定", "body": "**「ユーザー設定」**でニックネーム・チーム・役割を選んで、**「保存してTOPに戻る」**を押してください。", "note": "", "gif": "user-settings.jpg"}, {"id": "iphone-09", "title": "パスワード（出たら）", "body": "パスワード画面が出たら、本部から伝えられたパスワードを入れてください。次回からは保存されます。", "note": "", "gif": "password-a.jpg"}, {"id": "iphone-10", "title": "待機部屋に入る", "body": "TOPで**「ゲームに参加」**を押して、開始を待ってください。", "note": "待機部屋が閉まっている間は、開くまで待ってください。", "gif": "waiting-room.jpg"}, {"id": "iphone-11", "title": "横向きで待つ", "body": "スマホを横向きにして、**画面はつけっぱなし**で待ってください。", "note": "ロックすると接続が切れることがあります。他のアプリに切り替えないでください。", "gif": "iphone-11-landscape.jpg"}, {"id": "iphone-trouble", "title": "つながらないとき", "body": "1. スマホのBluetoothをオフにする\n2. レシーバーと送信機の電源を切る\n3. 機器の電源を入れ直す\n4. スマホのBluetoothをオンにする\n5. もう一度、接続からやり直す", "note": "それでもダメなら、声をかけてください。", "gif": "trouble.jpg"}, {"id": "iphone-beacio", "title": "beacioで使う場合", "body": "App Storeで「beacio」を入れ、SafariでODiのページを開いて、beacioの拡張機能を有効にしてください。そのあとページを再読み込みしてください。", "note": "許可画面では**「All websites」はオフ**、**「Always allow on this site」だけオン**にしてください。全てのサイトに許可するボタンは押さないでください。", "gif": "iphone-appendix-beacio.jpg"}], "android": [{"id": "android-01", "title": "ODiのページを開く", "body": "Chromeでこのページを開いてください。追加で入れるアプリはありません。\n**oda-airsoft.github.io/odi-app/**", "note": "", "gif": "android-01-open-odi.jpg"}, {"id": "android-02", "title": "TOPの見方", "body": "オレンジ色のボタンを、上から順に押していきます。", "note": "", "gif": "top-overview.jpg"}, {"id": "android-03", "title": "レシーバーをつなぐ", "body": "レシーバーの電源を入れて、**「デバイス接続」→「レシーバーを接続」**を押し、一覧から自分のレシーバーを選んでください。", "note": "", "gif": "android-03-connect-receiver.jpg"}, {"id": "android-04", "title": "送信機をつなぐ", "body": "送信機の電源を入れて、**「送信機を接続」**を押し、一覧から自分の送信機を選んでください。", "note": "他人のスマホにつながっている機器は、一覧に出ません。", "gif": "android-04-connect-transmitter.jpg"}, {"id": "android-05", "title": "名前をつける", "body": "**「デバイス名変更」**で、レシーバーと送信機の両方に自分の名前をつけてください。\n例：「たなか受」「たなか送」", "note": "名前は短くしてください。他人の名前が出ていたら、切断してつなぎ直してください。", "gif": "rename-devices.jpg"}, {"id": "android-06", "title": "マイデバイス登録（最初だけ）", "body": "**家か、ほかの人から離れた場所で**やってください。レシーバーと送信機の両方で**「マイデバイス登録」**を押します。", "note": "登録後は、違う機器を選んでも自動で切断されます。機器を変える時は「マイデバイス解除」、その回だけ別機器を使う時は接続前に「一時的に別機器を許可」を押してください。", "gif": "mydevice-register.jpg"}, {"id": "android-07", "title": "ユーザー設定", "body": "**「ユーザー設定」**でニックネーム・チーム・役割を選んで、**「保存してTOPに戻る」**を押してください。", "note": "", "gif": "user-settings.jpg"}, {"id": "android-08", "title": "パスワード（出たら）", "body": "パスワード画面が出たら、本部から伝えられたパスワードを入れてください。次回からは保存されます。", "note": "", "gif": "password-a.jpg"}, {"id": "android-09", "title": "待機部屋に入る", "body": "TOPで**「ゲームに参加」**を押し、スマホを横向きにして**画面つけっぱなし**で開始を待ってください。", "note": "待機部屋が閉まっている間は、開くまで待ってください。ロックすると接続が切れることがあります。", "gif": "waiting-room.jpg"}, {"id": "android-trouble", "title": "つながらないとき", "body": "1. スマホのBluetoothをオフにする\n2. レシーバーと送信機の電源を切る\n3. 機器の電源を入れ直す\n4. スマホのBluetoothをオンにする\n5. もう一度、接続からやり直す", "note": "それでもダメなら、声をかけてください。", "gif": "trouble.jpg"}]};
function sanitizeManualText(input) {
  const out = JSON.parse(JSON.stringify(DEFAULT_MANUAL_TEXT));
  if (!input || typeof input !== 'object') return out;
  for (const os of ['iphone', 'android']) {
    if (!Array.isArray(input[os])) continue;
    const byId = new Map(input[os].filter(x => x && typeof x === 'object')
      .map(x => [String(x.id || ''), x]));
    for (const st of out[os]) {
      const src = byId.get(st.id);
      if (!src) continue;
      // id / gif are fixed; only title / body / note are editable
      if (typeof src.title === 'string') st.title = src.title.slice(0, 100);
      if (typeof src.body === 'string') st.body = src.body.slice(0, 2000);
      if (typeof src.note === 'string') st.note = src.note.slice(0, 2000);
    }
  }
  return out;
}

// v75: manual pages HQ can edit as raw HTML (see /manual-html)
const MANUAL_HTML_FILES = ['manual.html', 'manual-iphone.html', 'manual-android.html'];
const MANUAL_HTML_CHUNK = 40000;   // chars per DO storage value
const MANUAL_HTML_MAX = 3000000;   // whole-page cap (base64 images incl.)


// Idea board (hamburger menu only, shared by everyone with the
// player password). Stored under its own DO storage key so master
// saves never touch it. Seeded only when the key has never been
// written; deleting every card does not re-seed.
const IDEA_CATEGORIES = ['idea', 'game'];
const IDEA_STATUSES = ['溜めてる', '検討中', '採用', '見送り'];
const IDEA_MAX = 500;
const IDEA_SEED_V1 = [
  { category: 'idea', title: '偵察モード', pinned: true,
    detail: 'ピンで指定した場所の半径何メートルに敵がいたら、正確でいいのでGPS通りにピンが立つ。本部で半径のm決められる。敵側は偵察機が過ぎ去った音が聞こえる。爆撃がないということは位置バレしているから、その場所から移動するはず。' },
  { category: 'idea', title: 'ボタンの擬似クリック感触',
    detail: 'Androidは振動、iPhoneは見た目＋音。確定系だけ音あり。' },
  { category: 'idea', title: 'CAS音声起動',
    detail: 'カンペ読み上げで爆撃要請。iPhone実機確認が先。' },
  { category: 'game', title: 'スナイパーのみ射撃有効', pinned: true,
    detail: '狙撃手以外は攻撃力ゼロ。他は索敵・護衛・メディックに回る。' },
  { category: 'game', title: '殲滅戦',
    detail: '基本形。終了判断は本部か時間制限。' },
  { category: 'game', title: '時間制限サバイバル',
    detail: '片チームが時間いっぱい生き残れば勝ち。' },
  { category: 'game', title: 'VIP護衛',
    detail: '小隊長をVIPにして目的地まで送る。VIPはHP多め、射撃はルールで禁止。' },
  { category: 'game', title: 'メディック戦',
    detail: '治療猶予を短くして、ケガ＝ほぼ退場の緊張感。' },
  { category: 'game', title: 'CAS縛り戦',
    detail: 'FOだけが火力。座標指定が主戦力になる。' },
  { category: 'game', title: 'ドローン偵察戦',
    detail: 'ドローン役の映像だけで敵位置を共有して攻める。TAKマークで情報共有。' },
  { category: 'game', title: '味方撃ちON戦',
    detail: 'フレンドリーファイア有効で、誤射が怖い慎重な戦い。' },
  { category: 'game', title: 'Bluetoothなし戦',
    detail: '音声アナウンスだけで回す軽いゲーム。機器なしでも参加できる。' },
  { category: 'game', title: '途中参加無限戦',
    detail: '退場したら退出→再参加で満タン復帰。リスポーン制のデスマッチ。' },
  { category: 'game', title: '本部イベント戦',
    detail: '本部が任意CASを撃ち込む。予告なしの砲撃で陣地が崩れる。' },
];

// Murder-mystery rewrite of the seed cards (user request
// 2026-12-28). Same meaning, mystery-novel voice. Fresh boards
// seed from DEFAULT_IDEAS; boards already seeded with the v1
// wording are migrated in the loader below, but only cards
// whose title/detail/category still match v1 exactly -- a card
// the user edited (or added) is never overwritten.
const DEFAULT_IDEAS = [
  { category: 'idea', title: '事件現場は、ピンの半径内', pinned: true,
    detail: '地図にピンを刺せ。半径（本部が決めるm）の中に潜む敵は、GPS通りの正確な位置で姿を現す。敵の耳には、偵察機が過ぎ去る音だけが残る。爆撃が来ない――それは位置が割れたという証拠。容疑者はその場を離れるはずだ。' },
  { category: 'idea', title: '指先に残る、押したという証拠',
    detail: 'Androidは振動、iPhoneは見た目と音で手応えを演出する。音が鳴るのは確定系の操作だけ。日常のタップにまで、騒ぎは持ち込まない。' },
  { category: 'idea', title: 'カンペを読み上げる、最後の証言',
    detail: 'カンペ通りに読み上げれば、爆撃要請が通る仕掛け。ただしiPhoneで本当に声を拾えるか。実機という名の現場検証が、先に待っている。' },
  { category: 'game', title: '発砲できるのは、狙撃手だけ', pinned: true,
    detail: '狙撃手以外の攻撃力はゼロ。残りの面々は索敵・護衛・メディックとして事件を支える。銃声の主は、最初から絞られている。' },
  { category: 'game', title: '全員退場、それが事件の幕引き',
    detail: '基本形の殲滅戦。ただし幕を下ろすのは、本部か、時間制限の時計だけだ。' },
  { category: 'game', title: '時計が止まるまで、生き残れ',
    detail: '片チームが制限時間いっぱい生き残れば勝利。追い詰めてくる犯人は、時間そのものだ。' },
  { category: 'game', title: '小隊長を、目的地まで送り届けよ',
    detail: '小隊長がVIP。目的地まで護衛する。VIPはHP多めだが、射撃はルールで封じられている。守るべき人物は、撃ち返せない。' },
  { category: 'game', title: '治療が間に合わなければ、退場',
    detail: '治療猶予を短く設定する。ケガは、ほぼ退場と同義になる。メディックの到着が、運命の分かれ目だ。' },
  { category: 'game', title: '火力を持つのは、FOただ一人',
    detail: 'FOだけが火力。座標指定こそが主戦力になる。事件の鍵は、地図の一点に集まる。' },
  { category: 'game', title: '上空の目撃者が、すべてを見ている',
    detail: 'ドローン役の映像だけで敵位置を共有して攻める。情報はTAKマークで味方へ渡す。目撃証言が、作戦を動かす。' },
  { category: 'game', title: '撃った相手が、味方だったら',
    detail: 'フレンドリーファイア有効。誤射の恐怖が、全員の指を慎重にする。疑うべきは、目の前の背中だ。' },
  { category: 'game', title: '機器なき現場、声だけが手がかり',
    detail: '音声アナウンスだけで回す軽いゲーム。機器なしでも参加できる。残された手がかりは、声だけだ。' },
  { category: 'game', title: '退場しても、事件は終わらない',
    detail: '退場したら退出→再参加で満タン復帰。リスポーン制のデスマッチ。倒れたはずの人物が、何度でも現場に戻る。' },
  { category: 'game', title: '予告なき砲撃は、本部からの招待状',
    detail: '本部が任意CASを撃ち込む。予告なしの砲撃で陣地が崩れる。黒幕の意図は、誰にも読めない。' },
];
function sanitizeIdea(raw, fallback) {
  const base = fallback || {};
  const title = String(raw && raw.title != null ? raw.title : base.title || '')
    .trim().slice(0, 80);
  if (!title) return null;
  return {
    id: String(raw && raw.id || base.id || '').slice(0, 40),
    category: IDEA_CATEGORIES.includes(raw && raw.category)
      ? raw.category : (base.category || 'idea'),
    title,
    detail: String(raw && raw.detail != null ? raw.detail : base.detail || '')
      .slice(0, 1000),
    status: IDEA_STATUSES.includes(raw && raw.status)
      ? raw.status : (base.status || IDEA_STATUSES[0]),
    pinned: raw && raw.pinned !== undefined ? !!raw.pinned : !!base.pinned,
    createdAt: Number.isFinite(raw && raw.createdAt) ? raw.createdAt
      : (base.createdAt || Date.now()),
    updatedAt: Number.isFinite(raw && raw.updatedAt) ? raw.updatedAt
      : (base.updatedAt || Date.now()),
  };
}

export class GameRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    this.ttsInflight = new Map(); // cache key -> Promise<Uint8Array|null>
    this.clients = new Map(); // ws -> {role, key}
    this.players = new Map(); // key (clientId or `${team}:${playerId}`) -> player record
    this.phase = 'lobby'; // lobby | playing | ended
    this.winner = null;
    this.friendlyFire = false; // HQ setting, default: friendly fire OFF
    this.gameMode = 'bt'; // v59 HQ switch: 'bt' | 'nobt' (voice only)
    this.roomOpen = true; // v67 HQ switch: closed = reject NEW joins only
    this.playerPassHash = ''; // v70 HQ-set player password (SHA-256 hash only)
    // game-common settings (HQ-editable; applied from the next game start)
    // hp = number of times a player can be recovered by a medic
    this.settings = { hp: 4, timeLimitMin: 0, healGraceMin: 0, droneMaxUses: 3, droneMaxSec: 60, healMode: 'qr' }; // 0 = unlimited (healGrace / drone limits); healMode: 'qr' | 'code' (v154)
    this.rules = { ...this.settings }; // snapshot in effect for current game
    this.roles = DEFAULT_ROLES.map(r => ({ ...r })); // role master (HQ-editable)
    this.teamNames = { A: 'A', B: 'B' }; // display names (HQ-editable)
    this.voiceSettings = sanitizeVoiceSettings(null); // v40 HQ-editable
    this.rolesV23Migrated = false;
    this.manualText = null; // v72: null = unsaved, serve defaults
    this.ideas = []; // idea board cards (own storage key 'ideas')
    this.gameRoles = this.roles; // snapshot in effect for current game
    this.endsAt = null; // epoch ms when the current game times out
    this.draw = false;
    this.gameTimer = null;
    this.healTokens = new Map(); // v49: one-time QR heal tokens (+ v154 4-digit code)
    this.healCodeFails = new Map(); // v154: medic key -> {count, until} code-guess lockout
    this.healTimers = new Map(); // v66: key -> treatment-grace timer
    this.shooterMap = new Map(); // v66: shooterId (team bit incl.) -> player key
    this.deviceIds = new Map(); // v123: player key -> deviceId (kept for mid-game joins)
    // v80 recon drone: team -> {key,name,sessionId} publisher (SFU
    // session id never leaves the server; viewers subscribe by team
    // and the server verifies team/HQ before touching the SFU)
    this.drones = new Map();
    this.droneSubs = new Map(); // subToken -> {sessionId, team, connKey}
    this.droneUses = { A: 0, B: 0 }; // v89 successful publishes this game, per team
    this.droneTimers = new Map(); // team -> auto-stop timer
    this.autoResetTimer = null; // v103: end -> automatic reset
    this.autoResetAt = null; // v104: epoch ms, for HQ countdown label
    // v134: the game ends ONLY by HQ operation or the time limit
    // (user decision 2026-12-26). No wipe-out auto-end, and a server
    // restart must not end it either: the live game state is
    // snapshotted to DO storage (saveGame) and restored on boot.
    this.endReason = null; // 'hq' | 'timeout' | null
    this.saveGameTimer = null;
    this.lastSavedPhase = 'lobby';
    // v107 GPS map (gps-map.html): memory-only positions / marks / CAS
    // requests from map-only connections. Never persisted, never sent
    // to the enemy team (HQ map sees both). Separate from player
    // records so opening the map cannot displace the game connection.
    this.positions = new Map(); // key -> {key,name,team,lat,lng,acc,heading,ts,fixTs}
    this.mapMarks = new Map();  // id -> {id,team,name,label,lat,lng,ts}
    this.casReqs = new Map();   // v107 legacy request circles (unused by v108 CAS)
    this.mapSeq = 0;
    // v108 CAS: settings persist; the live strike is memory-only.
    // Simultaneous CAS is not allowed (either team): one active max.
    this.casSettings = sanitizeCasSettings(null);
    this.casActive = null;      // {id,team,requesterKey,name,type,lat,lng,radius,effect,hp,startedAt,impactAt,byHq}
    this.casTimer = null;
    this.casUses = { A: 0, B: 0 };          // per team, this game
    this.casCooldownUntil = { A: 0, B: 0 }; // per team, epoch ms
    this.rolesV108Migrated = false;
    this.rolesV80Migrated = false;
    // restore persisted master data before serving any request; seed
    // defaults into storage only when nothing has been saved yet
    this.loaded = state.blockConcurrencyWhile(async () => {
      const saved = await state.storage.get('master');
      if (saved && Array.isArray(saved.roles) && saved.roles.length) {
        this.roles = sanitizeRoles(saved.roles, this.roles);
        if (saved.settings) {
          if (Number.isFinite(saved.settings.hp)) this.settings.hp = saved.settings.hp;
          if (Number.isFinite(saved.settings.timeLimitMin))
            this.settings.timeLimitMin = saved.settings.timeLimitMin;
          if (Number.isFinite(saved.settings.healGraceMin))
            this.settings.healGraceMin = saved.settings.healGraceMin;
          if (Number.isFinite(saved.settings.droneMaxUses))
            this.settings.droneMaxUses = saved.settings.droneMaxUses;
          if (Number.isFinite(saved.settings.droneMaxSec))
            this.settings.droneMaxSec = saved.settings.droneMaxSec;
          if (saved.settings.healMode === 'code' || saved.settings.healMode === 'qr')
            this.settings.healMode = saved.settings.healMode;
          this.rules = { ...this.settings };
        }
        if (saved.friendlyFire !== undefined)
          this.friendlyFire = !!saved.friendlyFire;
        if (saved.gameMode === 'nobt' || saved.gameMode === 'bt')
          this.gameMode = saved.gameMode;
        if (saved.roomOpen !== undefined) this.roomOpen = saved.roomOpen !== false;
        if (typeof saved.playerPassHash === 'string') this.playerPassHash = saved.playerPassHash;
        if (saved.manualText) this.manualText = sanitizeManualText(saved.manualText);
        if (saved.teamNames)
          this.teamNames = sanitizeTeamNames(saved.teamNames, this.teamNames);
        if (saved.voiceSettings)
          this.voiceSettings = sanitizeVoiceSettings(saved.voiceSettings, this.voiceSettings);
        this.rolesV23Migrated = !!saved.rolesV23Migrated;
        this.rolesV80Migrated = !!saved.rolesV80Migrated;
        this.rolesV108Migrated = !!saved.rolesV108Migrated;
        if (saved.casSettings)
          this.casSettings = sanitizeCasSettings(saved.casSettings, this.casSettings);
        if (!this.rolesV108Migrated) {
          // v108 one-time: saved roles predate the CAS toggle, so
          // enable it on FO once if no role can request CAS yet.
          if (!this.roles.some(r => r.cas)) {
            const fo = this.roles.find(r => r.id === 'fo' || r.name === 'FO');
            if (fo) fo.cas = true;
          }
          this.rolesV108Migrated = true;
          this.saveMaster();
        }
        if (!this.rolesV80Migrated) {
          // v80 one-time: append the drone scout default once if no
          // drone-capable role exists yet (HQ can delete it after)
          if (!this.roles.some(r => r.drone))
            this.roles.push({ id: 'drone-scout', name: 'ドローン偵察', attack: 2, medic: false, selfHeal: false, drone: true });
          this.rolesV80Migrated = true;
          this.saveMaster();
        }
        if (!this.rolesV23Migrated) {
          // one-time migration: split the old combined FO-medic default
          // by appending separate FO / medic defaults. The combined role
          // is user data now, so it is kept (HQ can delete it manually).
          const hasCombined = this.roles.some(r =>
            r.id === 'fo-medic' || r.name === 'FOメディック');
          const hasFo = this.roles.some(r => r.id === 'fo' || r.name === 'FO');
          const hasMedic = this.roles.some(r =>
            r.id === 'medic' || r.name === 'メディック');
          if (hasCombined && !hasFo)
            this.roles.push({ id: 'fo', name: 'FO', attack: 2, medic: false, selfHeal: false });
          if (hasCombined && !hasMedic)
            this.roles.push({ id: 'medic', name: 'メディック', attack: 2, medic: true, selfHeal: false });
          this.rolesV23Migrated = true;
          this.saveMaster();
        }
        this.gameRoles = this.roles;
      } else {
        await state.storage.put('master', this.masterData());
      }
      // v134: restore the live game (phase / players / timers) so a
      // DO restart (deploy, eviction) never drops a running game
      // back to the waiting room.
      const game = await state.storage.get('game');
      if (game) this.restoreGame(game);
      // idea board: seed the initial cards only when the key has
      // never been written (an emptied board stays empty)
      const savedIdeas = await state.storage.get('ideas');
      if (Array.isArray(savedIdeas)) {
        this.ideas = savedIdeas.map(x => sanitizeIdea(x)).filter(x => x && x.id);
        // One-time wording migration: seed cards still carrying
        // the exact v1 title/detail/category get the new text.
        // Status/pin are kept; edited or user-added cards are
        // never touched. Idempotent: after migration the text
        // no longer matches v1, so restarts change nothing.
        let migrated = false;
        IDEA_SEED_V1.forEach((v1, i) => {
          const card = this.ideas.find(x => x.id === 'seed-' + (i + 1));
          if (card && card.category === v1.category &&
              card.title === v1.title && card.detail === v1.detail) {
            card.title = DEFAULT_IDEAS[i].title;
            card.detail = DEFAULT_IDEAS[i].detail;
            migrated = true;
          }
        });
        if (migrated) await state.storage.put('ideas', this.ideas);
      } else {
        const now = Date.now();
        this.ideas = DEFAULT_IDEAS.map((d, i) => sanitizeIdea({
          ...d, id: 'seed-' + (i + 1), createdAt: now + i, updatedAt: now + i,
        }));
        await state.storage.put('ideas', this.ideas);
      }
    });
  }

  // v134: snapshot of everything needed to continue the current
  // game after a DO restart. Positions/marks/CAS live state and
  // drone sessions stay memory-only (they re-form on reconnect);
  // the game itself must not end because the server restarted.
  gameData() {
    return {
      v: 1, savedAt: Date.now(),
      phase: this.phase, winner: this.winner, draw: this.draw,
      endReason: this.endReason,
      endsAt: this.endsAt, autoResetAt: this.autoResetAt,
      rules: this.rules, gameRoles: this.gameRoles,
      players: [...this.players.values()].map(p => ({
        key: p.key, playerId: p.playerId, name: p.name, team: p.team,
        roleId: p.roleId, hp: p.hp, status: p.status,
        ready: !!p.ready, inGame: !!p.inGame,
        parts: this.partsOf(p), woundNext: p.woundNext || 0,
        healDeadline: p.healDeadline || null,
        browser: p.browser || 'ブラウザ不明',
      })),
      deviceIds: [...this.deviceIds.entries()],
      droneUses: this.droneUses,
      casUses: this.casUses, casCooldownUntil: this.casCooldownUntil,
      mapSeq: this.mapSeq,
    };
  }
  // Coalesced snapshot write. Called from broadcastState(), which
  // every game-state mutation already goes through, so hits /
  // heals / joins / start / end / reset are all covered without
  // sprinkling save calls (and missing one).
  saveGame() {
    // phase transitions (start / end / reset) write immediately:
    // losing one of those to a restart is exactly the failure this
    // snapshot exists to prevent. Everything else coalesces.
    if (this.phase !== this.lastSavedPhase) {
      this.lastSavedPhase = this.phase;
      if (this.saveGameTimer) {
        clearTimeout(this.saveGameTimer); this.saveGameTimer = null;
      }
      const put = this.state.storage.put('game', this.gameData());
      if (this.state.waitUntil) this.state.waitUntil(put.catch(() => {}));
      else put.catch(() => {});
      return;
    }
    if (this.saveGameTimer) return;
    this.saveGameTimer = setTimeout(() => {
      this.saveGameTimer = null;
      const put = this.state.storage.put('game', this.gameData());
      if (this.state.waitUntil) this.state.waitUntil(put.catch(() => {}));
      else put.catch(() => {});
    }, 200);
  }
  restoreGame(g) {
    if (!g || !['lobby', 'playing', 'ended'].includes(g.phase)) return;
    this.phase = g.phase;
    this.winner = g.winner || null;
    this.draw = !!g.draw;
    this.endReason = g.endReason || null;
    this.endsAt = Number.isFinite(g.endsAt) ? g.endsAt : null;
    this.autoResetAt = Number.isFinite(g.autoResetAt) ? g.autoResetAt : null;
    if (g.rules) { this.rules = { ...this.settings, ...g.rules };
      if (this.rules.healMode !== 'code') this.rules.healMode = 'qr'; }
    if (Array.isArray(g.gameRoles) && g.gameRoles.length)
      this.gameRoles = sanitizeRoles(g.gameRoles, this.gameRoles);
    this.players = new Map();
    for (const p of (Array.isArray(g.players) ? g.players : [])) {
      if (!p || typeof p.key !== 'string') continue;
      this.players.set(p.key, {
        key: p.key,
        playerId: Math.max(1, Math.floor(Number(p.playerId) || 1)),
        name: String(p.name || 'no-name').slice(0, 20),
        team: p.team === 'B' ? 'B' : 'A',
        roleId: this.roles.some(r => r.id === p.roleId) ? p.roleId : this.roles[0].id,
        hp: Math.max(0, Math.min(99, Math.floor(Number(p.hp) || 0))),
        status: ['alive', 'injured', 'retired'].includes(p.status) ? p.status : 'alive',
        // nobody is connected right after a restart; clients flip
        // this back on rejoin. inGame/HP/status carry over as-is.
        online: false, bleRx: false, bleTx: false,
        ready: this.phase === 'lobby' ? false : !!p.ready,
        inGame: !!p.inGame,
        parts: Array.isArray(p.parts) && p.parts.length === 4
          ? p.parts.map(v => [0, 1, 2].includes(v) ? v : 0) : [0, 0, 0, 0],
        woundNext: Math.max(0, Math.floor(Number(p.woundNext) || 0)),
        healDeadline: Number.isFinite(p.healDeadline) ? p.healDeadline : null,
        browser: typeof p.browser === 'string' && p.browser
          ? p.browser.slice(0, 40) : 'ブラウザ不明',
      });
    }
    this.deviceIds = new Map(
      (Array.isArray(g.deviceIds) ? g.deviceIds : [])
        .filter(e => Array.isArray(e) && this.players.has(e[0]) &&
          Number.isFinite(e[1])));
    this.shooterMap = new Map();
    for (const p of this.players.values()) {
      if (!p.inGame) continue;
      const s = this.shooterIdOf(p);
      if (s != null) this.shooterMap.set(s, p.key);
    }
    if (g.droneUses) this.droneUses = { A: g.droneUses.A | 0, B: g.droneUses.B | 0 };
    if (g.casUses) this.casUses = { A: g.casUses.A | 0, B: g.casUses.B | 0 };
    if (g.casCooldownUntil) this.casCooldownUntil = {
      A: Number(g.casCooldownUntil.A) || 0, B: Number(g.casCooldownUntil.B) || 0 };
    if (Number.isFinite(g.mapSeq)) this.mapSeq = g.mapSeq;
    // re-arm timers from their absolute deadlines
    const now = Date.now();
    if (this.phase === 'playing') {
      if (this.endsAt) {
        if (this.endsAt <= now) {
          // the time limit ran out while the server was down:
          // that is the one automatic end that stays (user decision)
          this.gameTimer = setTimeout(() => this.onTimeout(), 0);
        } else {
          this.gameTimer = setTimeout(() => this.onTimeout(), this.endsAt - now);
        }
      }
      for (const p of this.players.values()) {
        if (p.status !== 'injured' || !p.healDeadline) continue;
        if (p.healDeadline <= now) {
          // grace expired during the outage: retire, but the game
          // itself continues (no wipe-out end anymore)
          p.status = 'retired'; p.healDeadline = null;
        } else {
          this.armHealGrace(p, p.healDeadline);
        }
      }
    }
    if (this.phase === 'ended') {
      // Every end auto-resets, including an HQ end restored from a
      // snapshot taken before that rule (autoResetAt may be null).
      if (!this.autoResetAt) this.autoResetAt = now + 10000;
      const wait = Math.max(0, this.autoResetAt - now);
      this.autoResetTimer = setTimeout(() => {
        this.autoResetTimer = null; this.autoResetAt = null;
        if (this.phase === 'ended') this.resetGame();
      }, wait);
    }
    this.lastSavedPhase = this.phase;
    console.log('game restored:', this.phase,
      this.players.size, 'players, endReason:', this.endReason);
  }

  masterData() {
    return {
      roles: this.roles, settings: this.settings,
      friendlyFire: this.friendlyFire, gameMode: this.gameMode, roomOpen: this.roomOpen,
      playerPassHash: this.playerPassHash, manualText: this.manualText,
      teamNames: this.teamNames,
      voiceSettings: this.voiceSettings,
      rolesV23Migrated: this.rolesV23Migrated,
      rolesV80Migrated: this.rolesV80Migrated,
      rolesV108Migrated: this.rolesV108Migrated,
      casSettings: this.casSettings,
    };
  }
  saveMaster() {
    const put = this.state.storage.put('master', this.masterData());
    if (this.state.waitUntil) this.state.waitUntil(put.catch(() => {}));
    else put.catch(() => {});
  }

  // ---- v43 Chirp 3 HD speech generation (server-side only) ----
  async ttsCacheKey(text, voice, rate) {
    const data = new TextEncoder().encode(text + '|' + voice + '|' + rate);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return 'tts:' + [...new Uint8Array(hash)]
      .map(b => b.toString(16).padStart(2, '0')).join('');
  }
  // returns mp3 bytes or null (no key / budget / API failure).
  // Cache: DO storage binary value keyed by hash(text|voice|rate).
  // v43: cache peek so rate limiting only counts real generations.
  // Cache hits are free and instant; counting them meant a few HQ
  // voice changes (preview + event-line prefetch each) exhausted the
  // per-connection limit, previews failed, and clients fell back to
  // the device voice (different person / silent on iPhone).
  async ttsCached(text, voice, rate) {
    text = String(text || '').trim().slice(0, TTS_MAX_CHARS);
    if (!text || !CHIRP_VOICES.includes(voice)) return null;
    rate = Math.round(Math.max(0.6, Math.min(2.0, Number(rate) || 1.0)) * 10) / 10;
    const key = await this.ttsCacheKey(text, voice, rate);
    const cached = await this.state.storage.get(key);
    return cached ? new Uint8Array(cached) : null;
  }
  async synthesize(text, voice, rate) {
    text = String(text || '').trim().slice(0, TTS_MAX_CHARS);
    if (!text || !CHIRP_VOICES.includes(voice)) return null;
    rate = Math.max(0.6, Math.min(2.0, Number(rate) || 1.0));
    rate = Math.round(rate * 10) / 10;
    const key = await this.ttsCacheKey(text, voice, rate);
    const cached = await this.state.storage.get(key);
    if (cached) return new Uint8Array(cached);
    if (this.ttsInflight.has(key)) return this.ttsInflight.get(key);
    const job = (async () => {
      try {
        if (!this.env.GOOGLE_TTS_API_KEY) return null;
        // daily generation budget (cache hits above are free)
        const day = new Date().toISOString().slice(0, 10);
        const budget = await this.state.storage.get('ttsBudget') || {};
        const used = budget.day === day ? (budget.chars || 0) : 0;
        if (used + text.length > TTS_DAILY_CHAR_BUDGET) return null;
        const res = await fetch(
          'https://texttospeech.googleapis.com/v1/text:synthesize', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': this.env.GOOGLE_TTS_API_KEY,
            },
            body: JSON.stringify({
              input: { text },
              voice: { languageCode: 'ja-JP', name: 'ja-JP-Chirp3-HD-' + voice },
              audioConfig: { audioEncoding: 'MP3', speakingRate: rate },
            }),
          });
        if (!res.ok) return null;
        const json = await res.json();
        if (!json.audioContent) return null;
        const bin = atob(json.audioContent);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await this.state.storage.put('ttsBudget',
          { day, chars: used + text.length });
        await this.state.storage.put(key, bytes.buffer);
        // bound cache size: evict oldest entries beyond the cap
        const index = await this.state.storage.get('ttsIndex') || [];
        index.push(key);
        while (index.length > TTS_CACHE_MAX) {
          const old = index.shift();
          await this.state.storage.delete(old);
        }
        await this.state.storage.put('ttsIndex', index);
        return bytes;
      } catch {
        return null;
      } finally {
        this.ttsInflight.delete(key);
      }
    })();
    this.ttsInflight.set(key, job);
    return job;
  }
  static bytesToBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  // pre-generate the fixed event lines for the current voice/rate so
  // announcements are cache hits (instant) when they fire
  pregenerateEventVoices() {
    const texts = new Set();
    for (const k of EVENT_KEYS) {
      const t = this.voiceSettings.events[k] &&
        this.voiceSettings.events[k].text;
      if (t && t.trim()) texts.add(t.trim());
    }
    const job = (async () => {
      for (const t of texts)
        await this.synthesize(t, this.voiceSettings.voice,
          this.voiceSettings.rate);
    })();
    if (this.state.waitUntil) this.state.waitUntil(job.catch(() => {}));
    else job.catch(() => {});
  }

  // v51: wounded body parts, in injury order
  // (left arm -> right leg -> right arm -> left leg, soldier's own
  // left/right). parts[i]: 0 normal, 1 injured (red), 2 bandaged.
  // woundNext is the next part to injure; it wraps modulo 4 so an HP
  // setting above 4 re-injures parts in the same order (a bandaged
  // part turns red again) instead of breaking.
  resetParts(p) { p.parts = [0, 0, 0, 0]; p.woundNext = 0; }
  ensureParts(p) {
    if (!Array.isArray(p.parts) || p.parts.length !== 4) this.resetParts(p);
    if (!Number.isInteger(p.woundNext)) p.woundNext = 0;
  }
  injureParts(p, n) {
    this.ensureParts(p);
    for (let i = 0; i < n; i++) {
      p.parts[p.woundNext % 4] = 1;
      p.woundNext = (p.woundNext + 1) % 4;
    }
  }
  healParts(p) { // medic/HQ recovery: red parts become bandaged
    this.ensureParts(p);
    p.parts = p.parts.map(v => (v === 1 ? 2 : v));
  }
  partsOf(p) { this.ensureParts(p); return [...p.parts]; }

  // v66 treatment grace: an injured player who is not healed within
  // rules.healGraceMin minutes retires regardless of remaining HP.
  // Server is the source of truth (timer here, deadline broadcast).
  clearHealGrace(p) {
    const t = this.healTimers.get(p.key);
    if (t) { clearTimeout(t); this.healTimers.delete(p.key); }
    p.healDeadline = null;
  }
  startHealGrace(p) {
    this.clearHealGrace(p);
    const min = Number(this.rules.healGraceMin) || 0;
    if (min <= 0 || this.phase !== 'playing' || p.status !== 'injured') return;
    this.armHealGrace(p, Date.now() + min * 60000);
  }
  // v134: separate arming so restoreGame can re-arm from the saved
  // absolute deadline instead of restarting the full grace period.
  armHealGrace(p, deadline) {
    const t = this.healTimers.get(p.key);
    if (t) { clearTimeout(t); this.healTimers.delete(p.key); }
    p.healDeadline = deadline;
    const timer = setTimeout(() => {
      this.healTimers.delete(p.key);
      if (this.phase !== 'playing' || p.status !== 'injured') return;
      p.status = 'retired'; p.healDeadline = null;
      this.droneDownFor(p, 'down');
      this.clearHealTokens(p.key);
      this.notifyPlayer(p, { type: 'retired', hp: p.hp,
        parts: this.partsOf(p), reason: 'heal-grace' });
      this.broadcastState();
      // v134: no wipe-out end; the game continues until HQ ends it
      // or the time limit runs out.
    }, Math.max(0, deadline - Date.now()));
    this.healTimers.set(p.key, timer);
  }
  clearAllHealGrace() {
    for (const t of this.healTimers.values()) clearTimeout(t);
    this.healTimers.clear();
    for (const p of this.players.values()) p.healDeadline = null;
  }

  // v49: QR proximity heal tokens. An injured player requests a
  // one-time token; a medic must physically scan the QR shown on the
  // injured player's screen. One token per injury: it does not rotate
  // or expire while injured (2026-12-27, honor system within the
  // group); it is invalidated on revive / retirement / reset and is
  // single-use.
  clearHealTokens(key) {
    for (const [t, rec] of this.healTokens)
      if (rec.key === key) this.healTokens.delete(t);
  }
  issueHealToken(player) {
    // Same injury, same token/code: re-requests (reconnect, reload)
    // return the existing pair instead of rotating the QR / number.
    for (const [t, rec] of this.healTokens)
      if (rec.key === player.key && !rec.used) return { token: t, code: rec.code };
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const token = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
    // v154: 4-digit code shown instead of the QR in code mode.
    // Unique among live codes so entry identifies one injured player.
    const live = new Set([...this.healTokens.values()]
      .filter(r => !r.used).map(r => r.code));
    let code = '';
    for (let i = 0; i < 200 && !code; i++) {
      const n = new Uint32Array(1); crypto.getRandomValues(n);
      const c = String(n[0] % 10000).padStart(4, '0');
      if (!live.has(c)) code = c;
    }
    if (!code) code = '0000';
    this.healTokens.set(token, { key: player.key, used: false, code });
    return { token, code };
  }

  // v70: public access flags (never the password or its hash)
  accessInfo() {
    return {
      playerPassRequired: !!this.playerPassHash,
    };
  }
  // v71: HQ set/changed the player password. Disconnect every
  // non-HQ socket so nobody keeps operating on the old password;
  // clients drop their cached password and must re-enter the new one.
  disconnectPlayersForPassChange() {
    this.stopAllDrones('pass-change');
    for (const [ws, conn] of [...this.clients]) {
      if (conn.role === 'hq') continue;
      if (conn.role === 'player') {
        const p = this.players.get(conn.key);
        if (p) { p.online = false; p.bleRx = false; p.bleTx = false; p.ready = false; } // v104
      }
      conn.role = null; conn.key = null;
      this.send(ws, { type: 'passChanged', playerPassRequired: true });
      this.clients.delete(ws);
      try { ws.close(4001, 'player password changed'); } catch {}
    }
  }
  async hashPlayerPass(pass) {
    const data = new TextEncoder().encode('odi-player:' + String(pass || ''));
    const hash = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(hash)]
      .map(b => b.toString(16).padStart(2, '0')).join('');
  }
  saveIdeas() {
    const put = this.state.storage.put('ideas', this.ideas);
    if (this.state.waitUntil) this.state.waitUntil(put.catch(() => {}));
    else put.catch(() => {});
  }
  // idea cards go only to connections that proved the player
  // password (or joined as player / HQ); unauthenticated sockets
  // that merely fetched the role master never receive them
  broadcastIdeas() {
    const msg = { type: 'ideas', ideas: this.ideas };
    for (const [ws, conn] of this.clients)
      if (conn.ideaAuthed || conn.role === 'player' || conn.role === 'hq')
        this.send(ws, msg);
  }
  async onIdeaMessage(ws, conn, msg) {
    const authed = conn.role === 'player' || conn.role === 'hq' ||
      await this.playerPassOk(msg.pass);
    if (!authed) {
      this.send(ws, { type: 'ideasError', error: 'pass' });
      return;
    }
    conn.ideaAuthed = true;
    if (msg.type === 'ideas') {
      this.send(ws, { type: 'ideas', ideas: this.ideas });
      return;
    }
    if (msg.type === 'ideaAdd') {
      if (this.ideas.length >= IDEA_MAX) {
        this.send(ws, { type: 'ideasError', error: 'full' });
        return;
      }
      const now = Date.now();
      const idea = sanitizeIdea({
        ...msg.idea,
        id: 'i' + now.toString(36) +
          Math.random().toString(36).slice(2, 8),
        createdAt: now, updatedAt: now,
      });
      if (!idea) {
        this.send(ws, { type: 'ideasError', error: 'title' });
        return;
      }
      this.ideas.push(idea);
    } else if (msg.type === 'ideaUpdate') {
      const idx = this.ideas.findIndex(x => x.id === String(msg.id || ''));
      if (idx < 0) return;
      const idea = sanitizeIdea(
        { ...msg.idea, id: this.ideas[idx].id, updatedAt: Date.now() },
        this.ideas[idx]);
      if (!idea) {
        this.send(ws, { type: 'ideasError', error: 'title' });
        return;
      }
      this.ideas[idx] = idea;
    } else if (msg.type === 'ideaDelete') {
      const before = this.ideas.length;
      this.ideas = this.ideas.filter(x => x.id !== String(msg.id || ''));
      if (this.ideas.length === before) return;
    } else if (msg.type === 'ideaPin') {
      const idea = this.ideas.find(x => x.id === String(msg.id || ''));
      if (!idea) return;
      idea.pinned = msg.pinned !== undefined ? !!msg.pinned : !idea.pinned;
      idea.updatedAt = Date.now();
    } else {
      return;
    }
    this.saveIdeas();
    this.broadcastIdeas();
  }

  async playerPassOk(pass) {
    if (!this.playerPassHash) return true;
    return (await this.hashPlayerPass(pass)) === this.playerPassHash;
  }

  async fetch(request) {
    await this.loaded;
    // v75: HQ-edited manual page HTML. Saved copy lives in DO
    // storage under its own keys (chunked: a page with base64
    // images exceeds one storage value), separate from master
    // data, so app version upgrades / deploys never reset it to
    // the bundled default. GET is public (the manual itself is);
    // POST/DELETE require the HQ password header.
    if (new URL(request.url).pathname === '/manual-html') {
      const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-HQ-Pass',
        'Access-Control-Expose-Headers': 'X-Manual-Updated',
      };
      const json = (obj, status) => new Response(JSON.stringify(obj),
        { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      if (request.method === 'OPTIONS')
        return new Response(null, { status: 204, headers: cors });
      const file = new URL(request.url).searchParams.get('file') || '';
      if (!MANUAL_HTML_FILES.includes(file))
        return json({ ok: false, error: 'unknown file' }, 400);
      const metaKey = 'manualHtml:' + file + ':meta';
      if (request.method === 'GET') {
        const meta = await this.state.storage.get(metaKey);
        if (!meta || !meta.chunks)
          return json({ ok: false, error: 'not saved' }, 404);
        const keys = Array.from({ length: meta.chunks },
          (_, i) => 'manualHtml:' + file + ':' + i);
        const parts = await this.state.storage.get(keys);
        let html = '';
        for (const k of keys) {
          const v = parts.get(k);
          if (typeof v !== 'string')
            return json({ ok: false, error: 'saved data incomplete' }, 500);
          html += v;
        }
        return new Response(html, { status: 200, headers: {
          ...cors, 'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Manual-Updated': String(meta.updatedAt || ''),
        } });
      }
      if (!this.env.HQ_PASS ||
          request.headers.get('X-HQ-Pass') !== this.env.HQ_PASS)
        return json({ ok: false, error: 'auth failed' }, 401);
      if (request.method === 'POST') {
        const html = await request.text();
        if (!html.trim()) return json({ ok: false, error: 'empty' }, 400);
        if (html.length > MANUAL_HTML_MAX)
          return json({ ok: false, error: 'too large' }, 413);
        const chunks = Math.ceil(html.length / MANUAL_HTML_CHUNK);
        const entries = {};
        for (let i = 0; i < chunks; i++)
          entries['manualHtml:' + file + ':' + i] =
            html.slice(i * MANUAL_HTML_CHUNK, (i + 1) * MANUAL_HTML_CHUNK);
        const updatedAt = Date.now();
        entries[metaKey] = { chunks, updatedAt, bytes: html.length };
        const old = await this.state.storage.get(metaKey);
        await this.state.storage.put(entries);
        // drop leftover chunks when the new copy is shorter
        if (old && old.chunks > chunks) {
          const stale = [];
          for (let i = chunks; i < old.chunks; i++)
            stale.push('manualHtml:' + file + ':' + i);
          await this.state.storage.delete(stale);
        }
        return json({ ok: true, updatedAt, bytes: html.length }, 200);
      }
      if (request.method === 'DELETE') {
        const meta = await this.state.storage.get(metaKey);
        const keys = [metaKey];
        if (meta && meta.chunks)
          for (let i = 0; i < meta.chunks; i++)
            keys.push('manualHtml:' + file + ':' + i);
        await this.state.storage.delete(keys);
        return json({ ok: true }, 200);
      }
      return json({ ok: false, error: 'method not allowed' }, 405);
    }
    // v72: public manual LP texts (CORS for GitHub Pages)
    if (new URL(request.url).pathname === '/manual-text') {
      const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      };
      if (request.method === 'OPTIONS')
        return new Response(null, { status: 204, headers: cors });
      if (request.method !== 'GET')
        return new Response('method not allowed', { status: 405, headers: cors });
      return new Response(
        JSON.stringify(this.manualText || DEFAULT_MANUAL_TEXT),
        { status: 200, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('odi server ok', { status: 200 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.clients.set(server, { role: null });
    server.addEventListener('message', (ev) => this.onMessage(server, ev.data));
    const drop = () => this.onClose(server);
    server.addEventListener('close', drop);
    server.addEventListener('error', drop);
    // role master is public so the join screen can offer role selection
    // before joining (player state itself stays behind join/auth)
    this.send(server, { type: 'roles', roles: this.roles, teamNames: this.teamNames, voiceSettings: this.voiceSettings, gameMode: this.gameMode, roomOpen: this.roomOpen, ...this.accessInfo() });
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch {} }
  broadcast(obj) { for (const ws of this.clients.keys()) this.send(ws, obj); }

  roleOf(p, snapshot) {
    const list = snapshot ? this.gameRoles : this.roles;
    return list.find(r => r.id === p.roleId) || list[0];
  }

  publicState(forHq) {
    return {
      type: 'state',
      phase: this.phase,
      winner: this.winner,
      friendlyFire: this.friendlyFire,
      gameMode: this.gameMode,
      roomOpen: this.roomOpen,
      ...this.accessInfo(),
      settings: this.settings,
      rules: this.rules,
      roles: this.roles,
      teamNames: this.teamNames,
      voiceSettings: this.voiceSettings,
      casSettings: this.casSettings, // v108
      casActive: this.casPublic(),   // v108: id/type/team/times only
      casUses: this.casUses,
      casCooldownUntil: this.casCooldownUntil,
      endsAt: this.endsAt,
      endReason: this.endReason, // v134: 'hq' | 'timeout' | null
      autoResetAt: this.autoResetAt || null, // v104
      draw: this.draw,
      serverNow: Date.now(),
      players: [...this.players.values()].map(p => {
        const role = this.roleOf(p, this.phase === 'playing');
        return {
          key: p.key, playerId: p.playerId, name: p.name, team: p.team,
          hp: p.hp, status: p.status, alive: p.status === 'alive',
          healDeadline: p.healDeadline || null,
          parts: this.partsOf(p),
          online: p.online, bleRx: p.bleRx, bleTx: p.bleTx, ready: !!p.ready, inGame: !!p.inGame,
          // browser label (shown in the ... menu) and the GPS fix
          // time (location pin in the connection icon column) are
          // HQ-only info; participant clients never receive them
          ...(forHq ? { browser: p.browser || 'ブラウザ不明',
            posFixTs: this.posFixTsOf(p.key) } : {}),
          roleId: role.id, roleName: role.name || '-', medic: !!role.medic,
          selfHeal: !!role.selfHeal, drone: !!role.drone, cas: !!role.cas, cas: !!role.cas,
        };
      }),
    };
  }
  broadcastState() {
    let plain = null, hqState = null;
    for (const [ws, c] of this.clients) {
      if (c.role === 'hq') {
        if (!hqState) hqState = this.publicState(true);
        this.send(ws, hqState);
      } else {
        if (!plain) plain = this.publicState();
        this.send(ws, plain);
      }
    }
    this.saveGame(); // v134: keep the restart snapshot current
  }
  // HQ location pin: green while the player's last GPS fix is
  // within 60s, grey otherwise (no fix / stale fix). The fix time
  // is what the client reports (pos.timestamp); the receive time
  // alone would stay fresh forever because clients resend their
  // last fix every few seconds even after GPS updates stop.
  posFixTsOf(key) {
    const pos = this.positions.get(key) ||
      this.positions.get('map:' + key);
    return pos && Number.isFinite(pos.fixTs) ? pos.fixTs : null;
  }
  posFresh(fixTs, now) {
    return fixTs != null && (now ?? Date.now()) - fixTs <= 60000;
  }
  // State to HQ connections only (no saveGame snapshot): position
  // updates do not broadcast state, so the HQ pin needs this when
  // a player's fresh/stale status flips.
  sendStateToHq() {
    let st = null;
    for (const [ws, c] of this.clients) {
      if (c.role !== 'hq') continue;
      if (!st) st = this.publicState(true);
      this.send(ws, st);
    }
  }

  // ---- v107 GPS map ----
  // Audience for one team's map data: that team's map connections plus
  // the HQ map. Player/HQ game connections never receive positions.
  // v122: a map connection's team is NEVER frozen at join time.
  // The player record is authoritative, so changing team (HQ admin
  // correction, or rejoining in the lobby) immediately stops the
  // old team's positions/marks/CAS reaching this connection.
  // Before this, conn.team stayed at the join-time value and the
  // TAK iframe (loaded once, never unloaded) kept receiving the
  // old team's live positions after a team change.
  mapTeamOf(c) {
    const rec = (c.key && this.players.get(c.key)) ||
      (c.clientId && this.players.get(c.clientId));
    return rec ? rec.team : c.team;
  }
  // Push a fresh snapshot to every map connection of this player
  // (client clears allies/marks on mapJoined) and move the stored
  // position entry to the new team.
  syncMapTeam(player, oldTeam) {
    const pos = this.positions.get(player.key);
    if (pos && pos.team !== player.team) {
      if (oldTeam) this.mapSend(oldTeam, { type: 'posRemove', key: player.key });
      pos.team = player.team; pos.name = player.name;
      this.mapSend(player.team, { type: 'pos', pos });
    }
    for (const [ws, c] of this.clients) {
      if (c.role !== 'map') continue;
      if (c.key !== player.key && c.clientId !== player.key &&
          c.key !== 'map:' + player.key) continue;
      // v123: explicitly remove every old-team plot/mark first, so an
      // already-open TAK never keeps a residual enemy plot even if
      // the snapshot below is somehow missed. No reload needed.
      if (oldTeam && oldTeam !== player.team) {
        for (const q of this.positions.values())
          if (q.team === oldTeam) this.send(ws, { type: 'posRemove', key: q.key });
        for (const mk of this.mapMarks.values())
          if (mk.team === oldTeam) this.send(ws, { type: 'markDelete', id: mk.id });
      }
      c.key = player.key; c.team = player.team; c.name = player.name;
      this.send(ws, { type: 'mapJoined', key: c.key, team: c.team,
        name: c.name, ...this.mapSnapshot(c.team) });
    }
  }
  // Player record gone (leave / HQ remove): map connections of
  // that player must stop receiving any team's data. team=null
  // matches no audience; a later rejoin re-syncs via syncMapTeam.
  dropMapTeam(key) {
    const pos = this.positions.get(key);
    if (pos && this.positions.delete(key))
      this.mapSend(pos.team, { type: 'posRemove', key });
    for (const c of this.clients.values()) {
      if (c.role === 'map' && (c.key === key || c.clientId === key))
        c.team = null;
    }
  }
  mapAudience(team) {
    const out = [];
    for (const [ws, c] of this.clients) {
      if (c.role === 'maphq') out.push(ws);
      else if (c.role === 'map' && team && this.mapTeamOf(c) === team) out.push(ws);
    }
    return out;
  }
  mapSend(team, obj) { for (const ws of this.mapAudience(team)) this.send(ws, obj); }
  mapSnapshot(team) { // team null = HQ (both teams)
    const ok = t => team === null || t === team;
    return {
      positions: [...this.positions.values()].filter(p => ok(p.team)),
      marks: [...this.mapMarks.values()].filter(m => ok(m.team)),
      cas: [...this.casReqs.values()].filter(c => ok(c.team)),
      casSettings: this.casSettings,
      casUses: this.casUses,
      casCooldownUntil: this.casCooldownUntil,
      casActive: this.casFor(team),
      phase: this.phase,
    };
  }
  clearMapData() {
    this.mapMarks.clear(); this.casReqs.clear();
    this.casStop('reset', true); // v108: no strike carries over
    for (const ws of this.mapAudience('A')) this.send(ws, { type: 'mapClear' });
    for (const ws of this.mapAudience('B'))
      if (!this.mapAudience('A').includes(ws)) this.send(ws, { type: 'mapClear' });
  }

  // ---- v108 CAS (TAK) ----
  // One active strike at a time (both teams). Request auto-launches
  // (no HQ approval). At impact, everyone whose last reported
  // position (<=60s old) is inside the radius takes the effect,
  // through the same injury/retire route as a hit / HQ status change.
  casPublic() {
    const c = this.casActive;
    if (!c) return null;
    return { id: c.id, type: c.type, team: c.team,
      startedAt: c.startedAt, impactAt: c.impactAt, byHq: !!c.byHq };
  }
  casFor(team) { // team null = HQ; enemy gets timing only, no coords
    const c = this.casActive;
    if (!c) return null;
    if (team === null || team === c.team) return { ...c };
    return { ...this.casPublic(), enemy: true };
  }
  casNotify(obj, full) {
    // map connections (own team/HQ full, enemy minimal) + every
    // in-game player connection (ally stepper / enemy sound) + HQ
    for (const [ws, c] of this.clients) {
      if (c.role === 'maphq' || c.role === 'hq')
        this.send(ws, { ...obj, cas: full, side: 'hq' });
      else if (c.role === 'map') {
        const t = this.mapTeamOf(c);
        this.send(ws, { ...obj,
          cas: t === full.team ? full : { ...this.casPublicOf(full), enemy: true },
          side: t === full.team ? 'ally' : 'enemy' });
      }
      else if (c.role === 'player') {
        const p = this.players.get(c.key);
        if (!p || !p.inGame) continue;
        const ally = p.team === full.team;
        this.send(ws, { ...obj,
          cas: ally ? full : { ...this.casPublicOf(full), enemy: true },
          side: ally ? 'ally' : 'enemy',
          mine: p.key === full.requesterKey });
      }
    }
  }
  casPublicOf(c) {
    return { id: c.id, type: c.type, team: c.team,
      startedAt: c.startedAt, impactAt: c.impactAt, byHq: !!c.byHq };
  }
  casStop(reason, silent) {
    if (this.casTimer) { clearTimeout(this.casTimer); this.casTimer = null; }
    const c = this.casActive;
    this.casActive = null;
    if (c && !silent)
      this.casNotify({ type: 'casCancel', reason: reason || 'cancel' }, c);
    return c;
  }
  casLaunch(team, requesterKey, name, type, lat, lng, byHq) {
    const cfg = this.casSettings.types[type];
    const now = Date.now();
    const cas = {
      id: 'cas' + (++this.mapSeq), team, requesterKey, name, type,
      lat, lng, radius: cfg.radius, effect: cfg.effect, hp: cfg.hp,
      startedAt: now, impactAt: now + cfg.impactSec * 1000, byHq: !!byHq,
    };
    this.casActive = cas;
    this.casTimer = setTimeout(() => this.casImpact(), cfg.impactSec * 1000);
    this.casNotify({ type: 'casStart', serverNow: now }, cas);
    this.broadcastState();
    return cas;
  }
  // same injury route as hit / HQ injure: hp counts medic recoveries,
  // hp<=0 injured -> retire; damage beyond hp is capped.
  casDamage(p, mode, hp) {
    if (!p.inGame || p.status === 'retired') return false;
    this.droneDownFor(p, 'down');
    this.clearHealTokens(p.key);
    if (mode === 'retire') {
      p.status = 'retired'; this.clearHealGrace(p);
      this.notifyPlayer(p, { type: 'retired', hp: p.hp,
        parts: this.partsOf(p), reason: 'cas' });
      return true;
    }
    const dmg = Math.max(1, Math.floor(Number(hp) || 1));
    if (p.hp <= 0) {
      p.status = 'retired'; this.clearHealGrace(p);
      this.notifyPlayer(p, { type: 'retired', hp: p.hp,
        parts: this.partsOf(p), reason: 'cas' });
      return true;
    }
    const applied = Math.min(dmg, p.hp);
    p.hp = Math.max(0, p.hp - applied);
    this.injureParts(p, applied);
    p.status = 'injured';
    this.startHealGrace(p);
    this.notifyPlayer(p, { type: 'injured', hp: p.hp,
      parts: this.partsOf(p), healDeadline: p.healDeadline || null,
      reason: 'cas' });
    return true;
  }
  casImpact() {
    const cas = this.casActive;
    this.casTimer = null; this.casActive = null;
    if (!cas) return;
    if (this.phase === 'playing' && this.gameMode !== 'nobt') {
      const now = Date.now();
      const targets = [...this.players.values()].filter(p => {
        if (!p.inGame || p.status === 'retired') return false;
        const pos = this.positions.get(p.key);
        if (!pos || now - pos.ts > 60000) return false;
        return haversineM(cas.lat, cas.lng, pos.lat, pos.lng) <= cas.radius;
      });
      // random: one coin for the whole blast (all retire / all
      // injured), no ratio setting, per the decided spec
      const mode = cas.effect === 'random'
        ? (Math.random() < 0.5 ? 'retire' : 'injure') : 'injure';
      for (const p of targets) this.casDamage(p, mode, cas.hp);
      cas.hitKeys = targets.map(p => p.key);
      cas.resultMode = mode;
    }
    // cooldown runs from impact, per team (HQ strikes excluded)
    if (!cas.byHq)
      this.casCooldownUntil[cas.team] =
        Date.now() + this.casSettings.cooldownSec * 1000;
    this.casNotify({ type: 'casImpact', serverNow: Date.now() }, cas);
    this.broadcastState();
    // v134: even a blast that retires a whole team does not end
    // the game; HQ operation or the time limit ends it.
  }
  allocId(team, exceptKey) {
    const used = new Set([...this.players.values()]
      .filter(p => p.team === team && p.key !== exceptKey)
      .map(p => p.playerId));
    let id = 1;
    while (used.has(id)) id++;
    return id;
  }

  connOf(key) {
    for (const [ws, c] of this.clients) {
      if (c.role === 'player' && c.key === key) return ws;
    }
    return null;
  }
  notifyPlayer(p, obj) {
    const ws = this.connOf(p.key);
    if (ws) this.send(ws, obj);
  }
  sendJoined(p) {
    this.notifyPlayer(p, {
      type: 'joined', key: p.key, playerId: p.playerId, team: p.team,
      phase: this.phase, inGame: !!p.inGame, // v104: reconnect knows bench/participant at once
      roleId: this.roleOf(p, false).id, ...this.droneLimitInfo(p.team),
    });
  }

  // ---- v123 mid-game join / leave ----
  // Simple rule (user decision): a non-participant can join mid-game
  // (armed at once, full HP, same as a normal start), and a
  // participant can leave mid-game. deviceIds persist for the game
  // so a late joiner gets a fresh odd id and everyone else's
  // friendly bitmap is refreshed without a restart.
  shooterIdOf(p) {
    const d = this.deviceIds.get(p.key);
    return d == null ? null : d + 1 + (p.team === 'B' ? 128 : 0);
  }
  friendlyFor(p) {
    if (this.friendlyFire) return [this.shooterIdOf(p)].filter(v => v != null);
    return [...this.players.values()]
      .filter(x => x.inGame && x.team === p.team)
      .map(x => this.shooterIdOf(x)).filter(v => v != null);
  }
  startMessage(p) {
    const role = this.roleOf(p, true);
    return {
      type: 'start', gameMode: this.gameMode, playerId: p.playerId,
      deviceId: this.deviceIds.get(p.key),
      team: p.team === 'B' ? 1 : 0, friendly: this.friendlyFor(p),
      allShooters: [...this.shooterMap.keys()],
      friendlyFire: this.friendlyFire,
      attack: role.attack, power: Math.round(Math.log2(role.attack)),
      hp: this.rules.hp,
      roleId: role.id, roleName: role.name || '-', medic: !!role.medic,
      selfHeal: !!role.selfHeal, drone: !!role.drone,
      ...this.droneLimitInfo(p.team),
      endsAt: this.endsAt, serverNow: Date.now(),
    };
  }
  sendFriendlyUpdates(exceptKey) {
    if (this.gameMode === 'nobt' || this.phase !== 'playing') return;
    for (const [ws, c] of this.clients) {
      if (c.role !== 'player' || c.key === exceptKey) continue;
      const p = this.players.get(c.key);
      if (!p || !p.inGame) continue;
      const role = this.roleOf(p, true);
      this.send(ws, {
        type: 'friendlyUpdate', deviceId: this.deviceIds.get(p.key),
        team: p.team === 'B' ? 1 : 0,
        power: Math.round(Math.log2(role.attack)),
        friendly: this.friendlyFor(p),
        allShooters: [...this.shooterMap.keys()],
      });
    }
  }
  joinMidGame(p) {
    if (this.phase !== 'playing' || p.inGame) return false;
    p.inGame = true; p.ready = true;
    if (this.gameMode === 'nobt') {
      this.notifyPlayer(p, { type: 'start', gameMode: 'nobt',
        endsAt: this.endsAt, serverNow: Date.now() });
      return true;
    }
    p.hp = this.rules.hp; p.status = 'alive'; this.resetParts(p);
    this.clearHealGrace(p); this.clearHealTokens(p.key);
    if (!this.deviceIds.has(p.key)) {
      const used = new Set(this.deviceIds.values());
      let id = 1; while (used.has(id)) id += 2;
      this.deviceIds.set(p.key, id);
    }
    this.shooterMap.set(this.shooterIdOf(p), p.key);
    this.notifyPlayer(p, this.startMessage(p));
    this.sendFriendlyUpdates(p.key);
    return true;
  }
  dropParticipantIds(p) {
    const shooter = this.shooterIdOf(p);
    if (shooter != null) this.shooterMap.delete(shooter);
    this.deviceIds.delete(p.key);
  }
  // Voluntary leave and HQ kick share this exact path (user
  // decision): record removed, not retired; rejoining later is a
  // mid-game join at full HP. The caller broadcasts state after.
  leaveParticipant(p) {
    this.droneDownFor(p, 'stop');
    this.clearHealTokens(p.key);
    this.clearHealGrace(p);
    this.dropParticipantIds(p);
    this.players.delete(p.key);
    this.dropMapTeam(p.key);
    this.sendFriendlyUpdates(null);
    for (const c of this.clients.values()) {
      if (c.role === 'player' && c.key === p.key) {
        c.role = null; c.key = null;
      }
    }
  }

  // ---- v80 recon drone (Cloudflare Realtime SFU) ----
  // All SFU signaling goes through this DO over the existing
  // WebSocket: the App Secret (Worker secrets SFU_APP_ID /
  // SFU_APP_SECRET) never reaches clients, and the publisher's SFU
  // session id is never sent to anyone. Viewers ask by team; the
  // server checks same-team (or HQ) before subscribing them, so
  // the enemy team gets neither the notice nor a subscription.
  sfuReady() { return !!(this.env.SFU_APP_ID && this.env.SFU_APP_SECRET); }
  async sfuCall(path, body) {
    const res = await fetch(
      'https://rtc.live.cloudflare.com/v1/apps/' + this.env.SFU_APP_ID + path, {
        method: body === undefined ? 'POST' : 'POST',
        headers: {
          'Authorization': 'Bearer ' + this.env.SFU_APP_SECRET,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    let json = null;
    try { json = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, json };
  }
  async sfuRenegotiate(sessionId, sdp) {
    const res = await fetch(
      'https://rtc.live.cloudflare.com/v1/apps/' + this.env.SFU_APP_ID +
      '/sessions/' + sessionId + '/renegotiate', {
        method: 'PUT',
        headers: {
          'Authorization': 'Bearer ' + this.env.SFU_APP_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sessionDescription: { type: 'answer', sdp } }),
      });
    let json = null;
    try { json = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, json };
  }
  droneAudience(team) {
    // sockets allowed to know about this team's drone: teammates + HQ
    const out = [];
    for (const [ws, c] of this.clients) {
      if (c.role === 'hq') { out.push(ws); continue; }
      if (c.role !== 'player') continue;
      const p = this.players.get(c.key);
      if (p && p.inGame && p.team === team) out.push(ws); // v103 bench excluded
    }
    return out;
  }
  // v89 limits come from the rules snapshot taken at game start:
  // droneMaxUses per team per game, droneMaxSec per flight; 0 = off.
  droneLimitInfo(team) {
    const maxUses = Number(this.rules.droneMaxUses) || 0;
    return {
      droneUsesLeft: maxUses > 0 ? Math.max(0, maxUses - (this.droneUses[team] || 0)) : null,
      usesLeft: maxUses > 0 ? Math.max(0, maxUses - (this.droneUses[team] || 0)) : null,
      droneLimitSec: Number(this.rules.droneMaxSec) || 0,
      limitSec: Number(this.rules.droneMaxSec) || 0,
    };
  }
  stopDrone(team, reason) {
    const d = this.drones.get(team);
    if (!d) return;
    clearTimeout(this.droneTimers.get(team));
    this.droneTimers.delete(team);
    this.drones.delete(team);
    for (const [tok, sub] of [...this.droneSubs])
      if (sub.team === team) this.droneSubs.delete(tok);
    for (const ws of this.droneAudience(team))
      this.send(ws, { type: 'droneStopped', team, name: d.name, reason: reason || 'stop', ...this.droneLimitInfo(team) });
  }
  stopAllDrones(reason) {
    for (const team of [...this.drones.keys()]) this.stopDrone(team, reason);
    this.droneSubs.clear();
  }
  // publisher became injured/retired/removed/disconnected: drone down
  droneDownFor(player, reason) {
    const d = this.drones.get(player.team);
    if (d && d.key === player.key) this.stopDrone(player.team, reason || 'down');
  }
  notifyDroneState(ws, conn) {
    // late joiner / HQ login during a game: tell them what is live
    if (this.phase !== 'playing') return;
    for (const [team, d] of this.drones) {
      if (conn.role === 'hq' ||
          (conn.role === 'player' &&
           (this.players.get(conn.key) || {}).inGame &&
            (this.players.get(conn.key) || {}).team === team))
        this.send(ws, { type: 'droneStarted', team, name: d.name, key: d.key, endsAt: d.endsAt || null, ...this.droneLimitInfo(team) });
    }
  }
  async onDroneMessage(ws, conn, msg) {
    const reqId = String(msg.reqId || '').slice(0, 32);
    const fail = (reason) =>
      this.send(ws, { type: 'droneResult', reqId, ok: false, reason });
    if (!this.sfuReady()) { fail('sfu-not-configured'); return; }
    if (msg.type === 'dronePublish') {
      if (conn.role !== 'player') { fail('not-player'); return; }
      const me = this.players.get(conn.key);
      if (!me) { fail('not-player'); return; }
      if (this.phase !== 'playing' || this.gameMode === 'nobt') { fail('not-playing'); return; }
      if (!me.inGame) { fail('not-in-game'); return; } // v103: ready-only participants
      if (me.status !== 'alive') { fail('not-alive'); return; }
      if (!this.roleOf(me, true).drone) { fail('not-drone-role'); return; }
      const cur = this.drones.get(me.team);
      if (cur && cur.key === me.key) { fail('already-live'); return; }
      if (cur) { fail('busy:' + cur.name); return; }
      const maxUses = Number(this.rules.droneMaxUses) || 0;
      if (maxUses > 0 && (this.droneUses[me.team] || 0) >= maxUses) {
        fail('use-limit'); return;
      }
      const sdp = String(msg.sdp || '');
      const mid = String(msg.mid || '0').slice(0, 8);
      if (!sdp || sdp.length > 60000) { fail('bad-sdp'); return; }
      const ses = await this.sfuCall('/sessions/new');
      const sessionId = ses.json && ses.json.sessionId;
      if (!ses.ok || !sessionId) { fail('sfu-session'); return; }
      const tr = await this.sfuCall('/sessions/' + sessionId + '/tracks/new', {
        sessionDescription: { type: 'offer', sdp },
        tracks: [{ location: 'local', mid, trackName: 'camera' }],
      });
      const answer = tr.json && tr.json.sessionDescription;
      const trackOk = tr.json && Array.isArray(tr.json.tracks) &&
        tr.json.tracks.some(t => t && !t.errorCode);
      if (!tr.ok || !answer || !trackOk) { fail('sfu-track'); return; }
      this.droneUses[me.team] = (this.droneUses[me.team] || 0) + 1;
      const limitSec = Number(this.rules.droneMaxSec) || 0;
      const endsAt = limitSec > 0 ? Date.now() + limitSec * 1000 : null;
      this.drones.set(me.team, { key: me.key, name: me.name, sessionId, endsAt });
      if (limitSec > 0) {
        clearTimeout(this.droneTimers.get(me.team));
        this.droneTimers.set(me.team, setTimeout(() => {
          const d = this.drones.get(me.team);
          if (d && d.sessionId === sessionId) this.stopDrone(me.team, 'time-limit');
        }, limitSec * 1000));
      }
      const info = { endsAt, ...this.droneLimitInfo(me.team) };
      this.send(ws, { type: 'droneResult', reqId, ok: true, sessionDescription: answer, ...info });
      for (const ws2 of this.droneAudience(me.team))
        this.send(ws2, { type: 'droneStarted', team: me.team, name: me.name, key: me.key, ...info });
      return;
    }
    if (msg.type === 'droneStop') {
      if (conn.role === 'player') {
        const me = this.players.get(conn.key);
        if (me) this.droneDownFor(me, 'stop');
      }
      this.send(ws, { type: 'droneResult', reqId, ok: true });
      return;
    }
    if (msg.type === 'droneSubscribe') {
      let team = null;
      if (conn.role === 'hq') team = msg.team === 'B' ? 'B' : 'A';
      else if (conn.role === 'player') {
        const me = this.players.get(conn.key);
        if (!me) { fail('not-player'); return; }
        if (!me.inGame) { fail('not-in-game'); return; } // v103 bench cannot watch
        if (me.status === 'retired') { fail('retired'); return; }
        team = me.team; // players can only ever watch their own team
      } else { fail('not-joined'); return; }
      const d = this.drones.get(team);
      if (!d) { fail('not-live'); return; }
      const ses = await this.sfuCall('/sessions/new');
      const sessionId = ses.json && ses.json.sessionId;
      if (!ses.ok || !sessionId) { fail('sfu-session'); return; }
      const tr = await this.sfuCall('/sessions/' + sessionId + '/tracks/new', {
        tracks: [{ location: 'remote', sessionId: d.sessionId, trackName: 'camera' }],
      });
      const offer = tr.json && tr.json.sessionDescription;
      const trackOk = tr.json && Array.isArray(tr.json.tracks) &&
        tr.json.tracks.some(t => t && !t.errorCode);
      if (!tr.ok || !offer || !trackOk) { fail('sfu-track'); return; }
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const subToken = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
      this.droneSubs.set(subToken, { sessionId, team, connKey: conn.key || 'hq' });
      this.send(ws, { type: 'droneResult', reqId, ok: true, sessionDescription: offer, subToken, team, name: d.name, endsAt: d.endsAt || null, ...this.droneLimitInfo(team) });
      return;
    }
    if (msg.type === 'droneRenegotiate') {
      const sub = this.droneSubs.get(String(msg.subToken || ''));
      if (!sub || sub.connKey !== (conn.key || 'hq')) { fail('bad-sub'); return; }
      const sdp = String(msg.sdp || '');
      if (!sdp || sdp.length > 60000) { fail('bad-sdp'); return; }
      const r = await this.sfuRenegotiate(sub.sessionId, sdp);
      if (!r.ok) { fail('sfu-renegotiate'); return; }
      this.send(ws, { type: 'droneResult', reqId, ok: true });
      return;
    }
  }

  async onMessage(ws, data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const conn = this.clients.get(ws);
    if (!conn) return;

    if (msg.type === 'ping') { this.send(ws, { type: 'pong' }); return; }
    if (msg.type === 'dronePublish' || msg.type === 'droneStop' ||
        msg.type === 'droneSubscribe' || msg.type === 'droneRenegotiate') {
      await this.onDroneMessage(ws, conn, msg); return;
    }

    // v43: speech request over WS. HQ (authenticated) may request any
    // voice / text (preview + event test); a joined player may only
    // request the current fixed event lines at the settings voice/rate.
    if (msg.type === 'tts') {
      const reqId = String(msg.reqId || '').slice(0, 32);
      let text = String(msg.text || '').trim().slice(0, TTS_MAX_CHARS);
      let voice = this.voiceSettings.voice;
      let rate = this.voiceSettings.rate;
      let error = null;
      if (conn.role === 'hq') {
        if (CHIRP_VOICES.includes(msg.voice)) voice = msg.voice;
        if (Number.isFinite(Number(msg.rate))) rate = Number(msg.rate);
      } else if (conn.role === 'player') {
        const allowed = new Set([
          ...EVENT_KEYS.map(k =>
            (this.voiceSettings.events[k].text || '').trim()),
          ...FIXED_PLAYER_TTS_LINES,
        ]);
        if (!allowed.has(text)) { text = ''; error = 'not-allowed'; }
      } else {
        text = ''; error = 'not-allowed';
      }
      if (!text && !error) error = 'empty';
      let bytes = text ? await this.ttsCached(text, voice, rate) : null;
      if (text && !bytes) {
        // v43: only real generations count toward the limit (90/min:
        // previewing all 30 voices plus event lines stays under it);
        // the daily character budget still caps total cost.
        const now = Date.now();
        conn.ttsTimes = (conn.ttsTimes || []).filter(t => now - t < 60000);
        if (conn.ttsTimes.length >= 90) {
          error = 'rate-limit';
        } else {
          conn.ttsTimes.push(now);
          bytes = await this.synthesize(text, voice, rate);
          if (!bytes) error = 'generate-failed';
        }
      }
      this.send(ws, {
        type: 'ttsAudio', reqId,
        audio: bytes ? GameRoom.bytesToBase64(bytes) : null,
        error: bytes ? null : error,
      });
      return;
    }

    // v70: validate the player password before joining so the gate
    // can fail immediately instead of at join time.
    if (msg.type === 'playerPassCheck') {
      const ok = await this.playerPassOk(msg.pass);
      this.send(ws, { type: 'playerPassResult', ok, ...this.accessInfo() });
      return;
    }

    // idea board (shared, player-password gated, no join needed)
    if (msg.type === 'ideas' || msg.type === 'ideaAdd' ||
        msg.type === 'ideaUpdate' || msg.type === 'ideaDelete' ||
        msg.type === 'ideaPin') {
      await this.onIdeaMessage(ws, conn, msg);
      return;
    }

    if (msg.type === 'join') {
      // v107: GPS map connections. Authenticated like players/HQ but
      // kept apart from player records: no record is created and the
      // participant screen's connection is never displaced.
      if (msg.role === 'maphq') {
        if (!this.env.HQ_PASS || String(msg.pass || '') !== this.env.HQ_PASS) {
          conn.role = null;
          this.send(ws, { type: 'auth', ok: false });
          return;
        }
        conn.role = 'maphq'; conn.key = 'maphq'; conn.team = null;
        this.send(ws, { type: 'mapJoined', key: 'maphq', team: null, name: '本部', ...this.mapSnapshot(null) });
        return;
      }
      if (msg.role === 'map') {
        if (!(await this.playerPassOk(msg.pass))) {
          conn.role = null; conn.key = null;
          this.send(ws, { type: 'joinRejected', reason: 'pass', roomOpen: this.roomOpen, ...this.accessInfo() });
          return;
        }
        const clientId = typeof msg.clientId === 'string' && msg.clientId
          ? msg.clientId.slice(0, 64) : null;
        const rec = clientId ? this.players.get(clientId) : null;
        // v122: the embedded TAK map is for a joined participant
        // only; without a player record there is no authoritative
        // team, so do not fall back to a self-declared team there.
        if (msg.embed && !rec) {
          conn.role = null; conn.key = null; conn.team = null;
          this.send(ws, { type: 'joinRejected', reason: 'not-joined', roomOpen: this.roomOpen, ...this.accessInfo() });
          return;
        }
        // An existing player record is authoritative for name/team;
        // otherwise the map-only identity is taken as declared (same
        // trust level as joining the game: player password required).
        conn.role = 'map';
        conn.clientId = clientId;
        conn.key = rec ? rec.key : 'map:' + (clientId || Math.random().toString(36).slice(2, 10));
        conn.team = rec ? rec.team : (msg.team === 'B' ? 'B' : 'A');
        conn.name = rec ? rec.name : String(msg.name || 'no-name').slice(0, 20);
        this.send(ws, { type: 'mapJoined', key: conn.key, team: conn.team, name: conn.name, ...this.mapSnapshot(conn.team) });
        return;
      }
      if (msg.role === 'hq') {
        if (!this.env.HQ_PASS || String(msg.pass || '') !== this.env.HQ_PASS) {
          conn.role = null;
          this.send(ws, { type: 'auth', ok: false });
          return;
        }
        conn.role = 'hq';
        this.send(ws, { type: 'auth', ok: true });
        this.send(ws, { type: 'manualText', manualText: this.manualText || DEFAULT_MANUAL_TEXT });
        this.send(ws, this.publicState(true));
        this.notifyDroneState(ws, conn);
        return;
      }
      if (!(await this.playerPassOk(msg.pass))) {
        conn.role = null; conn.key = null;
        this.send(ws, {
          type: 'joinRejected', reason: 'pass', roomOpen: this.roomOpen,
          ...this.accessInfo(),
        });
        return;
      }
      const browser = detectBrowser(msg.userAgent, !!msg.hasBluetooth);
      const team = msg.team === 'B' ? 'B' : 'A';
      const name = String(msg.name || 'no-name').slice(0, 20);
      // null when the client sent no/unknown role: an existing record
      // keeps its role instead of being reset to the first master entry
      const roleId = this.roles.some(r => r.id === msg.roleId) ? msg.roleId : null;
      const clientId = typeof msg.clientId === 'string' && msg.clientId
        ? msg.clientId.slice(0, 64) : null;
      let player = clientId ? this.players.get(clientId) : null;
      if (!player && !clientId) {
        player = [...this.players.values()]
          .find(p => p.team === team && p.name === name);
      }
      if (player) {
        // v58: during a game, team / role changes are rejected
        // server-side (the disabled button alone left a loophole:
        // leave + rejoin restored full HP). Name/online still update
        // so reload-rejoin keeps working with the same record.
        if (this.phase !== 'playing') {
          if (player.team !== team) {
            player.team = team;
            player.playerId = this.allocId(team, player.key);
          }
          if (roleId) player.roleId = roleId;
        }
        player.name = name;
        player.browser = browser;
        player.online = true;
        player.ready = true; // v116: joining the waiting room IS ready (no separate ready button)
        for (const [ws2, c2] of this.clients) {
          if (ws2 !== ws && c2.role === 'player' && c2.key === player.key) c2.role = null;
        }
      } else if (!this.roomOpen) {
        // v67: waiting room closed by HQ. Existing records (same
        // clientId, handled above) still reconnect; only brand-new
        // joins are rejected, and no record is created for them.
        conn.role = null; conn.key = null;
        this.send(ws, { type: 'joinRejected', reason: 'closed', roomOpen: false });
        return;
      } else {
        const playerId = this.allocId(team);
        const key = clientId || `${team}:${playerId}`;
        player = {
          key, playerId, name, team, roleId: roleId || this.roles[0].id,
          hp: this.settings.hp,
          status: 'alive', online: true, bleRx: false, bleTx: false, ready: true, inGame: false, // v116: join = ready
          parts: [0, 0, 0, 0], woundNext: 0, browser,
        };
        this.players.set(key, player);
      }
      conn.role = 'player'; conn.key = player.key;
      this.syncMapTeam(player);
      this.sendJoined(player);
      // v123: joining while a game is running = joining that game
      // (new record, bench record, or a record that left earlier).
      // An existing participant reconnecting keeps its state.
      if (this.joinMidGame(player)) this.broadcastState();
      else if (this.phase === 'playing' && player.inGame) {
        // v134: an existing participant reconnecting (page reload,
        // server restart) gets the start parameters again as a
        // resync, so the client can re-arm its devices and stay on
        // the game screen instead of falling back to waiting.
        if (this.gameMode === 'nobt')
          this.send(ws, { type: 'start', gameMode: 'nobt', resync: true,
            endsAt: this.endsAt, serverNow: Date.now() });
        else
          this.send(ws, { ...this.startMessage(player), resync: true,
            myStatus: player.status, myHp: player.hp,
            parts: this.partsOf(player),
            healDeadline: player.healDeadline || null });
      }
      this.broadcastState();
      this.notifyDroneState(ws, conn);
      return;
    }

    if (conn.role === 'hq' && msg.type === 'settings') {
      if (msg.friendlyFire !== undefined) this.friendlyFire = !!msg.friendlyFire;
      if (msg.roomOpen !== undefined) {
        this.roomOpen = msg.roomOpen !== false;
        this.broadcast({ type: 'roles', roles: this.roles, teamNames: this.teamNames, voiceSettings: this.voiceSettings, gameMode: this.gameMode, roomOpen: this.roomOpen, ...this.accessInfo() });
      }
      if (msg.playerPass !== undefined) {
        const pass = String(msg.playerPass || '').slice(0, 64);
        const newHash = pass ? await this.hashPlayerPass(pass) : '';
        if (newHash !== this.playerPassHash) {
          this.playerPassHash = newHash;
          // v71: setting/changing to a new password kicks everyone
          // currently connected; clearing it does not.
          if (newHash) this.disconnectPlayersForPassChange();
        }
        this.broadcast({ type: 'roles', roles: this.roles, teamNames: this.teamNames, voiceSettings: this.voiceSettings, gameMode: this.gameMode, roomOpen: this.roomOpen, ...this.accessInfo() });
      }
      if (msg.gameMode === 'bt' || msg.gameMode === 'nobt') {
        this.gameMode = msg.gameMode;
        this.broadcast({ type: 'roles', roles: this.roles, teamNames: this.teamNames, voiceSettings: this.voiceSettings, gameMode: this.gameMode });
      }
      const st = msg.settings || {};
      const clamp = (v, lo, hi, dflt) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
      };
      if (st.hp !== undefined)
        this.settings.hp = Math.round(clamp(st.hp, 1, 20, this.settings.hp));
      if (st.timeLimitMin !== undefined)
        this.settings.timeLimitMin = clamp(st.timeLimitMin, 0, 180, this.settings.timeLimitMin);
      if (st.healGraceMin !== undefined)
        this.settings.healGraceMin = clamp(st.healGraceMin, 0, 180, this.settings.healGraceMin || 0);
      if (st.droneMaxUses !== undefined)
        this.settings.droneMaxUses = Math.round(clamp(st.droneMaxUses, 0, 99, this.settings.droneMaxUses ?? 3));
      if (st.droneMaxSec !== undefined)
        this.settings.droneMaxSec = Math.round(clamp(st.droneMaxSec, 0, 3600, this.settings.droneMaxSec ?? 60));
      // v154: medic heal method for the NEXT game (rules snapshot at
      // start), same handling as the other game-common settings.
      if (st.healMode === 'code' || st.healMode === 'qr')
        this.settings.healMode = st.healMode;
      if (msg.casSettings !== undefined) {
        this.casSettings = sanitizeCasSettings(msg.casSettings, this.casSettings);
      }
      if (msg.roles !== undefined) {
        this.roles = sanitizeRoles(msg.roles, this.roles);
        this.broadcast({ type: 'roles', roles: this.roles, teamNames: this.teamNames });
      }
      if (msg.teamNames !== undefined) {
        this.teamNames = sanitizeTeamNames(msg.teamNames, this.teamNames);
        this.broadcast({ type: 'teamNames', teamNames: this.teamNames });
      }
      if (msg.manualText !== undefined) {
        this.manualText = sanitizeManualText(msg.manualText);
        this.send(ws, { type: 'manualText', manualText: this.manualText, saved: true });
      }
      if (msg.manualTextReset) {
        this.manualText = null;
        this.send(ws, { type: 'manualText', manualText: DEFAULT_MANUAL_TEXT, saved: true, reset: true });
      }
      if (msg.voiceSettings !== undefined) {
        this.voiceSettings = sanitizeVoiceSettings(msg.voiceSettings, this.voiceSettings);
        this.broadcast({ type: 'voiceSettings', voiceSettings: this.voiceSettings });
        this.pregenerateEventVoices();
      }
      this.saveMaster();
      this.broadcastState();
      return;
    }

    if (conn.role === 'hq' && msg.type === 'start') {
      // v104: start only from the lobby. Starting from 'ended' (before
      // the auto-reset) skipped the reset and let ready flags pressed
      // during the result screen carry into the next game.
      if (this.phase !== 'lobby') return;
      // v116: everyone who pressed ゲームに参加 and is online takes
      // part (join = ready; the separate ready button is gone).
      // Offline records and mid-game joiners stay bench (inGame=false)
      // and are excluded from device ids, hits, wipe counts and drones.
      const participants = [...this.players.values()].filter(p => p.online);
      if (!participants.length) {
        this.send(ws, { type: 'startRejected', reason: 'no-participants' });
        return;
      }
      clearTimeout(this.autoResetTimer); this.autoResetTimer = null; this.autoResetAt = null;
      for (const p of this.players.values()) {
        p.inGame = participants.includes(p);
        p.ready = p.inGame; // v116: ready mirrors participation
      }
      this.stopAllDrones('start');
      this.droneUses = { A: 0, B: 0 };
      this.casStop('start', true); // v108
      this.casUses = { A: 0, B: 0 };
      this.casCooldownUntil = { A: 0, B: 0 };
      this.pregenerateEventVoices();
      this.healTokens.clear();
      this.clearAllHealGrace();
      this.shooterMap.clear(); this.deviceIds.clear();
      this.phase = 'playing'; this.winner = null; this.draw = false;
      this.endReason = null;
      this.rules = { ...this.settings };
      this.gameRoles = this.roles.map(r => ({ ...r }));
      if (this.gameMode !== 'nobt') {
        for (const p of participants) {
          p.hp = this.rules.hp; p.status = 'alive'; this.resetParts(p);
        }
      }
      clearTimeout(this.gameTimer);
      this.endsAt = this.rules.timeLimitMin > 0
        ? Date.now() + this.rules.timeLimitMin * 60000 : null;
      if (this.endsAt) {
        this.gameTimer = setTimeout(() => this.onTimeout(),
          this.rules.timeLimitMin * 60000);
      }
      if (this.gameMode === 'nobt') {
        // v59 Bluetoothなし: announcement only, no HP/status management
        for (const [ws2, c2] of this.clients) {
          if (c2.role !== 'player') continue;
          const me0 = this.players.get(c2.key);
          if (!me0 || !me0.inGame) continue;
          this.send(ws2, { type: 'start', gameMode: 'nobt',
            endsAt: this.endsAt, serverNow: Date.now() });
        }
        this.notifyBench();
        this.broadcastState();
        return;
      }
      // v38: deviceId steps by 2 (RX=1,3,5... TX shooter=2,4,6...) so
      // no player's RX id equals another player's TX shooter id.
      // v37 used consecutive ids, so player2's RX id (2) collided with
      // player1's shooter id (2) and enemy hits were suppressed as
      // self-shots by the receiver / friendly bitmap.
      const deviceIds = new Map(participants.map((p, i) => [p.key, i * 2 + 1]));
      this.deviceIds = deviceIds; // v123: kept for mid-game joins
      // v66: shooter id includes the team bit (deviceId+1, +128 for
      // team B), matching the TX PLAYER encoding on the client.
      // Previously TX was encoded team=0, so team B shots looked like
      // team-0 shooters and team A receivers suppressed them.
      const shooterIdOf = p => deviceIds.get(p.key) + 1 + (p.team === 'B' ? 128 : 0);
      this.shooterMap = new Map(participants.map(p => [shooterIdOf(p), p.key]));
      const allShooters = [...this.shooterMap.keys()];
      for (const [ws2, c2] of this.clients) {
        if (c2.role !== 'player') continue;
        const me = this.players.get(c2.key);
        if (!me || !me.inGame) continue;
        this.send(ws2, this.startMessage(me));
      }
      this.notifyBench();
      this.broadcastState();
      return;
    }

    if (conn.role === 'hq' && msg.type === 'casCancel') {
      this.casStop('hq'); this.broadcastState(); return;
    }

    if (conn.role === 'hq' && msg.type === 'end') {
      this.endGame(null, false, 'hq');
      return;
    }

    // v35: "next game" after end - keep participants, everyone back
    // to alive with initial HP, phase back to lobby (waiting).
    // v103: also runs automatically shortly after endGame.
    if (conn.role === 'hq' && msg.type === 'reset') {
      this.resetGame();
      return;
    }

    // v36: HQ forced voice - relay text to target players for TTS
    // canonical targets: 'all' | 'A' | 'B' | 'key:<playerKey>'.
    // Defensive normalization so a client sending 'team:A' (or a
    // lowercase variant) still reaches that team instead of nobody.
    if (conn.role === 'hq' && msg.type === 'voice') {
      const text = String(msg.text || '').trim().slice(0, 100);
      if (!text) return;
      let target = String(msg.target || 'all').trim();
      if (target.startsWith('team:')) target = target.slice(5);
      if (target === 'a' || target === 'b') target = target.toUpperCase();
      if (target.toLowerCase() === 'all') target = 'all';
      // generate once here; targets play the mp3 (fallback: local TTS)
      const bytes = await this.synthesize(text, this.voiceSettings.voice,
        this.voiceSettings.rate);
      const audio = bytes ? GameRoom.bytesToBase64(bytes) : null;
      let count = 0;
      for (const [ws2, c2] of this.clients) {
        if (c2.role !== 'player') continue;
        const me = this.players.get(c2.key);
        if (!me) continue;
        const hit = target === 'all' || target === me.team ||
          (target.startsWith('key:') && target.slice(4) === me.key);
        if (hit) { this.send(ws2, { type: 'voice', text, audio }); count++; }
      }
      this.send(ws, { type: 'voiceSent', count, target, audioOk: !!bytes });
      return;
    }

    if (conn.role === 'hq' && msg.type === 'admin') {
      if (this.gameMode === 'nobt' && (msg.action === 'hp' || msg.action === 'status')) return;
      const p = this.players.get(String(msg.id || ''));
      if (!p) return;
      if (msg.action === 'team') {
        this.droneDownFor(p, 'stop');
        const team = msg.team === 'B' ? 'B' : 'A';
        if (p.team !== team) {
          const oldTeam = p.team;
          const oldShooter = this.shooterIdOf(p);
          p.team = team;
          p.playerId = this.allocId(team, p.key);
          if (oldShooter != null) this.shooterMap.delete(oldShooter);
          const newShooter = this.shooterIdOf(p);
          if (newShooter != null && p.inGame)
            this.shooterMap.set(newShooter, p.key);
          this.syncMapTeam(p, oldTeam);
          this.sendJoined(p);
          this.sendFriendlyUpdates(null); // v123: bitmaps + team bit
        }
      } else if (msg.action === 'role') {
        this.droneDownFor(p, 'stop');
        if (this.roles.some(r => r.id === msg.roleId)) p.roleId = msg.roleId;
      } else if (msg.action === 'hp') {
        p.hp = Math.max(0, Math.min(99, Math.floor(Number(msg.hp) || 0)));
      } else if (msg.action === 'status') {
        if (this.phase === 'playing' && !p.inGame) return; // v103 bench
        const st = ['alive', 'injured', 'retired'].includes(msg.status) ? msg.status : null;
        if (!st) return;
        if (st !== 'alive') this.droneDownFor(p, 'down');
        const prev = p.status;
        this.clearHealTokens(p.key); // v49: stale QR must not heal a new injury
        if (st === 'injured' && prev === 'alive') {
          // HQ injure costs 1 HP, same as being hit: at hp<=0 the
          // player retires instead of becoming injured
          if (p.hp <= 0) {
            p.status = 'retired'; this.clearHealGrace(p);
            this.notifyPlayer(p, { type: 'retired', hp: p.hp, parts: this.partsOf(p) });
          } else {
            p.hp = Math.max(0, p.hp - 1);
            this.injureParts(p, 1);
            p.status = 'injured';
            this.startHealGrace(p);
            this.notifyPlayer(p, { type: 'injured', hp: p.hp, parts: this.partsOf(p), healDeadline: p.healDeadline || null });
          }
        } else if (st === 'injured') {
          // v67: every other route into injured (retired -> injured,
          // injured -> injured) also starts the treatment-grace timer
          // and notifies with the deadline, same as a fresh hit.
          p.status = 'injured';
          this.startHealGrace(p);
          this.notifyPlayer(p, { type: 'injured', hp: p.hp, parts: this.partsOf(p), healDeadline: p.healDeadline || null });
        } else if (st === 'alive' && prev !== 'alive') {
          p.status = st; this.clearHealGrace(p);
          if (prev === 'retired' && p.hp <= 0) { p.hp = this.rules.hp; this.resetParts(p); }
          else this.healParts(p);
          this.notifyPlayer(p, { type: 'revive', hp: p.hp, parts: this.partsOf(p) });
        } else if (st === 'retired' && prev !== 'retired') {
          p.status = st; this.clearHealGrace(p);
          this.notifyPlayer(p, { type: 'retired', hp: p.hp, parts: this.partsOf(p) });
        } else {
          p.status = st; // same-status no-op / retired -> injured manual move
        }
      } else if (msg.action === 'remove') {
        // HQ kick = the player's own leave. 'removed' only drives
        // the same screen transition as leaving; no notice is shown.
        this.notifyPlayer(p, { type: 'removed' });
        this.leaveParticipant(p);
      } else {
        return;
      }
      this.broadcastState();
      // v134: no status change ends the game by itself, not even
      // retiring a whole team. HQ ends it with the end operation.
      return;
    }

    // v107: GPS map messages (map / HQ-map connections only)
    if (msg.type === 'pos' || msg.type === 'mark' ||
        msg.type === 'markDelete' || msg.type === 'cas' ||
        msg.type === 'casCancel') {
      if (conn.role !== 'map' && conn.role !== 'maphq') return;
      const lat = Number(msg.lat), lng = Number(msg.lng);
      const validLL = Number.isFinite(lat) && Number.isFinite(lng) &&
        Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
      if (msg.type === 'pos') {
        if (conn.role !== 'map' || !validLL) return;
        const team = this.mapTeamOf(conn);
        if (!team) return; // record gone: no team, no broadcast
        if (conn.team !== team) { // stale join-time team: resync
          const rec = this.players.get(conn.key) ||
            (conn.clientId && this.players.get(conn.clientId));
          if (rec) this.syncMapTeam(rec, conn.team);
          else conn.team = team;
        }
        const now = Date.now();
        if (conn.lastPosAt && now - conn.lastPosAt < 1000) return; // throttle
        conn.lastPosAt = now;
        // Keep the client-reported fix time (pos.timestamp) next
        // to the receive time: the HQ location pin ages by fix
        // time. A missing/invalid fix time falls back to the
        // receive time; a future one (client clock ahead) is
        // clamped to now so the pin cannot stay green forever.
        const rawFix = Number(msg.ts);
        const fixTs = Number.isFinite(rawFix) && rawFix > 0
          ? Math.min(rawFix, now) : now;
        const rec = this.players.get(conn.key) ||
          (conn.clientId && this.players.get(conn.clientId));
        const wasFresh = rec
          ? this.posFresh(this.posFixTsOf(rec.key), now) : false;
        const pos = {
          key: conn.key, name: conn.name, team, lat, lng,
          acc: Number.isFinite(Number(msg.acc)) ? Math.max(0, Math.min(10000, Number(msg.acc))) : null,
          heading: Number.isFinite(Number(msg.heading)) ? Number(msg.heading) : null,
          ts: now, fixTs,
        };
        this.positions.set(conn.key, pos);
        this.mapSend(team, { type: 'pos', pos });
        // HQ pin flip (grey->green on first fix, green->grey when
        // only stale fixes keep arriving): position updates do
        // not broadcast state, so push the HQ state on the flip.
        // The 60s expiry with no arrivals is handled HQ-side.
        if (rec && wasFresh !== this.posFresh(fixTs, now))
          this.sendStateToHq();
        return;
      }
      if (msg.type === 'mark') {
        if (!validLL) return;
        const team = conn.role === 'maphq' ? (msg.team === 'B' ? 'B' : 'A') : this.mapTeamOf(conn);
        if (!team) return;
        if (this.mapMarks.size >= 200) return;
        const n = [...this.mapMarks.values()].filter(m => m.team === team).length + 1;
        const mark = { id: 'm' + (++this.mapSeq), team, name: conn.name || '本部',
          label: 'M' + n, lat, lng, ts: Date.now() };
        this.mapMarks.set(mark.id, mark);
        this.mapSend(team, { type: 'mark', mark });
        return;
      }
      if (msg.type === 'markDelete') {
        const mark = this.mapMarks.get(String(msg.id || ''));
        if (!mark) return;
        if (conn.role === 'map' && mark.team !== this.mapTeamOf(conn)) return;
        this.mapMarks.delete(mark.id);
        this.mapSend(mark.team, { type: 'markDelete', id: mark.id });
        return;
      }
      // v108 CAS request: auto-launch, no HQ approval. Only roles
      // with the CAS toggle (game snapshot) may request; HQ map may
      // strike arbitrarily for either team (no count/cooldown).
      if (msg.type === 'cas') {
        const fail = (reason) => this.send(ws,
          { type: 'casResult', ok: false, reason });
        if (!validLL) { fail('bad-coord'); return; }
        const type = CAS_TYPES.includes(msg.casType) ? msg.casType : null;
        if (!type) { fail('bad-type'); return; }
        if (this.casActive) { fail('busy'); return; } // simultaneous NG
        if (conn.role === 'maphq') {
          // HQ arbitrary strike is an operator action, not a player
          // request: allow it outside 'playing' too (lobby/ended
          // test firing, nobt). Since v139 every end auto-resets to
          // the lobby after 10s, gating HQ on 'playing' made HQ CAS
          // silently fail with not-playing whenever it was tried
          // between games. Impact damage stays gated in casImpact
          // (playing + bt only), so a lobby strike only runs the
          // approach/stepper and damages nobody.
          const team = msg.team === 'B' ? 'B' : 'A';
          this.casLaunch(team, 'maphq', '本部', type, lat, lng, true);
          this.send(ws, { type: 'casResult', ok: true });
          return;
        }
        if (this.phase !== 'playing' || this.gameMode === 'nobt') {
          fail('not-playing'); return;
        }
        const me = this.players.get(conn.key);
        if (!me || !me.inGame) { fail('not-in-game'); return; }
        if (me.status === 'retired') { fail('retired'); return; }
        if (!this.roleOf(me, true).cas) { fail('not-cas-role'); return; }
        const maxUses = this.casSettings.maxUses;
        if (maxUses > 0 && (this.casUses[me.team] || 0) >= maxUses) {
          fail('use-limit'); return;
        }
        if (Date.now() < (this.casCooldownUntil[me.team] || 0)) {
          fail('cooldown'); return;
        }
        this.casUses[me.team] = (this.casUses[me.team] || 0) + 1;
        this.casLaunch(me.team, me.key, me.name, type, lat, lng, false);
        this.send(ws, { type: 'casResult', ok: true });
        return;
      }
      // cancel: requester or HQ only, no deadline (until impact)
      if (msg.type === 'casCancel') {
        const c = this.casActive;
        if (!c) return;
        if (conn.role === 'maphq' || conn.key === c.requesterKey) {
          this.casStop(conn.role === 'maphq' ? 'hq' : 'requester');
          this.broadcastState();
        }
        return;
      }
      return;
    }

    if (conn.role !== 'player') return;
    const me = this.players.get(conn.key);
    if (!me) return;

    // v35: player leaves the game voluntarily; record is removed,
    // device connection on the client stays as-is
    if (msg.type === 'leave') {
      // v123: a participant may leave mid-game (simple rule).
      // Rejoining later is a mid-game join at full HP, by design.
      // HQ kick (admin/remove) runs this same leaveParticipant.
      this.leaveParticipant(me);
      this.broadcastState();
      // A player leaving (or a stale record being cleaned up) must
      // not end the game; HQ ends it manually (v134).
      return;
    }

    if (msg.type === 'ble') {
      me.bleRx = !!msg.rx; me.bleTx = !!msg.tx;
      this.broadcastState();
      return;
    }

    // v116: the ready button is gone (join = ready). Older clients
    // may still send this; joining already means ready, so it can
    // never un-ready a joined player.
    if (msg.type === 'ready') {
      if (this.phase !== 'lobby') return;
      me.ready = true;
      this.broadcastState();
      return;
    }

    // v49: injured player requests a one-time QR heal token to show
    // on their own screen. Only the injured player themselves, only
    // while playing.
    if (msg.type === 'healToken') {
      if (this.gameMode === 'nobt' || this.phase !== 'playing' || !me.inGame || me.status !== 'injured') return;
      const { token, code } = this.issueHealToken(me);
      this.send(ws, { type: 'healToken', token, code,
        healMode: this.rules.healMode === 'code' ? 'code' : 'qr' });
      return;
    }

    // medic recovery: a living medic-role teammate can revive an
    // injured player, but only by scanning the one-time QR token
    // shown on the injured player's screen (proximity proof, v49).
    // Self-recovery only when the medic's own role has selfHeal
    // enabled (and the medic is the injured one); no QR needed there.
    if (msg.type === 'medicRevive' && this.gameMode !== 'nobt' && this.phase === 'playing' && me.inGame) {
      const myRole = this.roleOf(me, true);
      const fail = (reason) => this.send(ws,
        { type: 'medicReviveResult', ok: false, reason });
      if (!myRole.medic) { fail('not-medic'); return; }
      let target = null;
      if (msg.target && String(msg.target) === me.key) {
        // self-recovery (role option); no QR needed
        if (!myRole.selfHeal || me.status !== 'injured') { fail('not-allowed'); return; }
        target = me;
      } else {
        // v56: target comes from the QR token issuer, not the client.
        // A legacy explicit target must still match the token issuer.
        // v154: in code mode the 4-digit code identifies the issuer
        // instead; the method is fixed per game by the rules snapshot.
        if (me.status !== 'alive') { fail('not-alive'); return; }
        let rec = null;
        if (this.rules.healMode === 'code') {
          const lock = this.healCodeFails.get(me.key);
          if (lock && lock.until > Date.now()) { fail('code-locked'); return; }
          const code = String(msg.code || '');
          if (/^\d{4}$/.test(code))
            for (const r of this.healTokens.values())
              if (!r.used && r.code === code) { rec = r; break; }
          if (!rec) {
            const cur = (lock && lock.until > Date.now() - 60000)
              ? lock : { count: 0, until: 0 };
            cur.count++;
            if (cur.count >= 5) { cur.count = 0; cur.until = Date.now() + 30000; }
            this.healCodeFails.set(me.key, cur);
            fail('bad-code'); return;
          }
          this.healCodeFails.delete(me.key);
        } else {
          rec = this.healTokens.get(String(msg.token || ''));
          if (!rec) { fail('bad-token'); return; }
          if (rec.used) { fail('used-token'); return; }
        }
        target = this.players.get(rec.key);
        if (!target) { fail('bad-token'); return; }
        if (msg.target && String(msg.target) !== target.key) { fail('wrong-player'); return; }
        if (target.key === me.key) { fail('not-allowed'); return; }
        if (target.team !== me.team || target.status !== 'injured') { fail('not-injured'); return; }
        rec.used = true; // single-use: consumed even before revive
      }
      target.status = 'alive';
      this.clearHealGrace(target);
      this.healParts(target);
      this.clearHealTokens(target.key);
      this.notifyPlayer(target, { type: 'revive', hp: target.hp, by: me.name, parts: this.partsOf(target) });
      this.send(ws, { type: 'medicReviveResult', ok: true });
      this.broadcastState();
      return;
    }

    if (msg.type === 'hit' && this.gameMode !== 'nobt' && this.phase === 'playing' && me.inGame && me.status === 'alive') {
      // v66 server-side backstop: a shot from an injured/retired
      // shooter never counts, even if their transmitter still fired
      // (IR OFF on the client is the first line, this is the second).
      const shooterKey = this.shooterMap.get(Math.floor(Number(msg.shooter)));
      if (shooterKey) {
        const shooter = this.players.get(shooterKey);
        if (shooter && shooter.status !== 'alive') return;
      }
      this.droneDownFor(me, 'down'); // v80: hit = drone down
      this.clearHealTokens(me.key); // v49
      // one hit = injured (own shots and further hits become invalid via
      // the device disable command). HP counts remaining medic recoveries.
      // v51: HP drops by the hit's damage (device reports 1/2/4), and
      // that many body parts are injured at once, in order. Damage
      // beyond remaining HP is capped at HP (hp 0 = one more hit
      // retires, same as before).
      if (me.hp <= 0) {
        me.status = 'retired'; this.clearHealGrace(me);
        this.send(ws, { type: 'retired', hp: me.hp, parts: this.partsOf(me) });
      } else {
        const dmgRaw = Math.floor(Number(msg.damage));
        const dmg = Number.isFinite(dmgRaw) && dmgRaw > 0 ? Math.min(dmgRaw, 4) : 1;
        const applied = Math.min(dmg, me.hp);
        me.hp = Math.max(0, me.hp - applied);
        this.injureParts(me, applied);
        me.status = 'injured';
        this.startHealGrace(me);
        this.send(ws, { type: 'injured', hp: me.hp, parts: this.partsOf(me), healDeadline: me.healDeadline || null });
      }
      this.broadcastState();
      // v134: a hit that retires the last standing player does not
      // end the game (wipe-out auto-end abolished).
    }
  }

  // v104: tell bench players explicitly that the game started without
  // them, so their client disables its devices even if its own state
  // lookup misses. Participants get 'start'; bench gets this.
  notifyBench() {
    for (const [ws, c] of this.clients) {
      if (c.role !== 'player') continue;
      const p = this.players.get(c.key);
      if (p && !p.inGame) this.send(ws, { type: 'bench' });
    }
  }

  // v103: extracted from the HQ reset branch so endGame can run it
  // automatically; manual reset stays available for an immediate reset.
  resetGame() {
    clearTimeout(this.autoResetTimer); this.autoResetTimer = null; this.autoResetAt = null;
    this.clearMapData(); // v107: marks / CAS requests do not carry over
    this.stopAllDrones('reset');
    this.droneUses = { A: 0, B: 0 };
    this.casUses = { A: 0, B: 0 }; // v108
    this.casCooldownUntil = { A: 0, B: 0 };
    this.healTokens.clear();
    this.clearAllHealGrace();
    this.shooterMap.clear(); this.deviceIds.clear();
    this.phase = 'lobby'; this.winner = null; this.draw = false;
    this.endReason = null;
    this.endsAt = null;
    clearTimeout(this.gameTimer);
    for (const p of this.players.values()) {
      p.hp = this.settings.hp; p.status = 'alive';
      p.ready = !!p.online; // v116: still joined = ready for next game
      p.inGame = false; this.resetParts(p);
    }
    this.broadcast({ type: 'reset' });
    this.broadcastState();
  }

  // v134: the ONLY two ways a game ends (user decision 2026-12-26):
  // HQ operation (reason 'hq') and the time limit (reason
  // 'timeout'). Wipe-out auto-end is abolished: a team at zero
  // standing keeps playing until a human ends it.
  endGame(winner, draw, reason) {
    if (this.phase !== 'playing') return;
    this.casStop('end'); // v108: no impact after the game ends
    this.stopAllDrones('end');
    if (this.gameMode === 'nobt') { winner = null; draw = false; }
    this.healTokens.clear();
    this.clearAllHealGrace();
    this.phase = 'ended';
    this.winner = winner;
    this.draw = !!draw;
    this.endReason = reason === 'timeout' ? 'timeout' : 'hq';
    this.endsAt = null;
    clearTimeout(this.gameTimer);
    console.log('game ended:', this.endReason,
      'winner:', this.winner, 'draw:', this.draw);
    // Automatic reset after EVERY end (user decision 2026-12-27):
    // HQ-ended and time-limit-ended games both return to the lobby
    // 10s later; HQ can still reset immediately during the countdown.
    // v105: set autoResetAt (and arm the timer) BEFORE broadcasting
    // the ended state, or HQ never sees the countdown.
    clearTimeout(this.autoResetTimer);
    this.autoResetAt = Date.now() + 10000; // v104: HQ countdown label
    this.autoResetTimer = setTimeout(() => {
      this.autoResetTimer = null; this.autoResetAt = null;
      if (this.phase === 'ended') this.resetGame();
    }, 10000);
    this.broadcast({ type: 'end', winner, draw: this.draw, reason: this.endReason });
    this.broadcastState();
  }

  onTimeout() {
    if (this.phase !== 'playing') return;
    // injured players can still return, so they count as standing
    const standing = t => [...this.players.values()]
      .filter(p => p.team === t && p.inGame && p.status !== 'retired').length;
    const a = standing('A'), b = standing('B');
    if (a === b) this.endGame(null, true, 'timeout');
    else this.endGame(a > b ? 'A' : 'B', false, 'timeout');
  }

  onClose(ws) {
    const conn = this.clients.get(ws);
    this.clients.delete(ws);
    // v107: map position disappears with its last map connection
    if (conn && conn.role === 'map') {
      const still = [...this.clients.values()]
        .some(c => c.role === 'map' && c.key === conn.key);
      const stored = this.positions.get(conn.key);
      if (!still && stored && this.positions.delete(conn.key)) {
        this.mapSend(stored.team, { type: 'posRemove', key: conn.key });
        // HQ location pin goes grey at once, not at the 60s expiry
        if (this.posFresh(stored.fixTs)) this.sendStateToHq();
      }
    }
    if (conn && conn.role === 'player') {
      const p = this.players.get(conn.key);
      // Another live player connection for the same record (reload /
      // duplicate tab raced the close): the record is still online,
      // so do not mark it offline or drop its drone for this close.
      const still = [...this.clients.values()]
        .some(c => c.role === 'player' && c.key === conn.key);
      if (still) return;
      if (p) this.droneDownFor(p, 'disconnect');
      for (const [tok, sub] of [...this.droneSubs])
        if (sub.connKey === conn.key) this.droneSubs.delete(tok);
      if (p) {
        p.online = false; p.bleRx = false; p.bleTx = false;
        // v116: a disconnected record is not a participant (start
        // takes online players only). Rejoining restores ready.
        if (this.phase === 'lobby') p.ready = false;
        this.broadcastState();
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws' || url.pathname === '/' || url.pathname === '/manual-text' || url.pathname === '/manual-html') {
      const id = env.GAME.idFromName('main');
      return env.GAME.get(id).fetch(request);
    }
    return new Response('not found', { status: 404 });
  },
};
