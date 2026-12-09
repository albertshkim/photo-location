/* ─────────────────────────────
 * backuprestore.js — 전체 데이터 백업 / 복원 (ZIP)
 * ─────────────────────────────
 *  백업 : 사진을 원본 이미지 파일 그대로 ZIP에 담음. 사진이 많으면 "ZIP 하나에 N장"씩 나눠 여러 개 생성
 *         photo-backup-20261209-1433-part01of03.zip
 *           ├─ part.json            (몇 번째 파일인지)
 *           ├─ data.json            (1번 파일에만: 프로젝트·사진 목록 등 저장 데이터 전체)
 *           └─ photos/{prefix}/xxx.jpg  (이미지 파일 그대로)
 *  복원 : ZIP 여러 개를 한 번에 골라서 복원 (1번 파일은 꼭 있어야 함)
 *
 *  저장 위치
 *   - Android : 저장할 폴더를 한 번 고르면 ZIP 전부 그 폴더에 저장
 *   - iOS     : ZIP마다 공유창이 떠요 → "파일에 저장"
 *   - 웹      : 바로 내려받기
 *
 *  필요한 패키지:
 *    npx expo install expo-file-system expo-sharing expo-document-picker @react-native-async-storage/async-storage
 *    npm install jszip
 *
 *  복원 뒤에는 앱을 끄지 않고 데이터만 다시 읽어요 → App.js를 <AppRemountRoot>로 감싸주세요 (아래 설명)
 */
import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  StyleSheet,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import JSZip from 'jszip';

const IS_WEB = Platform.OS === 'web';

// SDK 54+ 는 'expo-file-system/legacy', 그 이전은 'expo-file-system' 이 같은 API
let FS = null;
if (!IS_WEB) {
  try {
    FS = require('expo-file-system/legacy');
  } catch {
    FS = require('expo-file-system');
  }
}

export const BACKUP_FORMAT = 'photo-projects-backup';
export const BACKUP_VERSION = 2; // 2 = ZIP
const ZIP_PART = 'part.json';
const ZIP_DATA = 'data.json';
const DOC_TOKEN = '{{DOC_DIR}}';
const PHOTO_DIR = 'photos/'; // documentDirectory 기준 사진 폴더
const DEFAULT_PER_ZIP = 100;
const PER_ZIP_PRESETS = [50, 100, 200, 500];
const BIG_ZIP_BYTES = 300 * 1024 * 1024; // ZIP 하나가 이보다 크면 메모리 부족 경고

const notify = (title, msg) => (IS_WEB ? window.alert(`${title}\n${msg}`) : Alert.alert(title, msg));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 확인/취소 묻기 → true/false
const ask = (title, msg, okText = '확인', destructive = true) =>
  new Promise((resolve) => {
    if (IS_WEB) return resolve(window.confirm(`${title}\n${msg}`));
    Alert.alert(
      title,
      msg,
      [
        { text: '취소', style: 'cancel', onPress: () => resolve(false) },
        { text: okText, style: destructive ? 'destructive' : 'default', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });

const p2 = (n) => String(n).padStart(2, '0');
const stampName = (d = new Date()) =>
  `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
const formatDateTime = (ts) => {
  if (!ts) return '-';
  const d = new Date(ts);
  return `${d.getFullYear()}.${p2(d.getMonth() + 1)}.${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
export const formatBytes = (b) =>
  b >= 1024 * 1024 * 1024
    ? `${(b / 1024 / 1024 / 1024).toFixed(2)}GB`
    : b >= 1024 * 1024
    ? `${(b / 1024 / 1024).toFixed(1)}MB`
    : `${Math.max(1, Math.round(b / 1024))}KB`;

const replaceAll = (s, from, to) => (from ? s.split(from).join(to) : s);

// 배열을 n개씩 묶음 (n이 0이거나 전체보다 크면 한 묶음)
export function chunk(arr, n) {
  if (!arr.length) return [];
  if (!n || n >= arr.length) return [arr];
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/* ── 사진 폴더 안의 파일을 하위 폴더까지 모두 나열 ── */
async function listFilesRec(dirUri, rel) {
  const info = await FS.getInfoAsync(dirUri);
  if (!info.exists || !info.isDirectory) return [];
  const out = [];
  for (const name of await FS.readDirectoryAsync(dirUri)) {
    const uri = dirUri + name;
    const i = await FS.getInfoAsync(uri);
    if (i.isDirectory) out.push(...(await listFilesRec(uri + '/', rel + name + '/')));
    else out.push({ uri, path: rel + name, size: i.size ?? 0 });
  }
  return out;
}

/* 백업할 사진 파일 목록·용량 (네이티브만, 웹은 사진 파일이 없음) */
export async function getPhotoFiles() {
  if (!FS?.documentDirectory) return { files: [], bytes: 0 };
  const files = await listFilesRec(FS.documentDirectory + PHOTO_DIR, PHOTO_DIR);
  files.sort((a, b) => a.path.localeCompare(b.path)); // 같은 프로젝트 사진끼리 같은 ZIP에 모이도록
  return { files, bytes: files.reduce((s, f) => s + f.size, 0) };
}

/* ── ZIP 저장 방법 (플랫폼별) ──
 *  saveMode (Android만 의미 있음)
 *   'folder' : 휴대폰 안 폴더를 한 번 골라 ZIP을 모두 저장 (SAF)
 *   'share'  : ZIP마다 공유창 → Google Drive·카카오톡·메일 등
 *  ※ 구글 드라이브는 폴더 선택 창에 보이지만 앱이 직접 파일을 만들 수 없어요(isn't writable).
 *    드라이브를 고르거나 쓰기가 거부되면 공유창으로 바꿔서 저장합니다.
 */
const isGoogleDriveUri = (u) => /com\.google\.android\.apps\.docs/i.test(u ?? '');

// base64 ZIP을 캐시에 쓰고 공유창 열기
async function shareZip(name, b64) {
  const out = FS.cacheDirectory + name;
  await FS.writeAsStringAsync(out, b64, { encoding: 'base64' });
  try {
    await Sharing.shareAsync(out, { mimeType: 'application/zip', UTI: 'public.zip-archive', dialogTitle: `${name} 저장` });
  } finally {
    await FS.deleteAsync(out, { idempotent: true }).catch(() => {});
  }
}

async function makeShareSaver() {
  if (!(await Sharing.isAvailableAsync())) throw new Error('이 기기에서는 파일 공유를 쓸 수 없어요.');
  return {
    kind: 'share',
    save: async (name, zip) => shareZip(name, await zip.generateAsync({ type: 'base64' })),
  };
}

async function makeSaver(saveMode = 'folder') {
  if (IS_WEB) {
    return {
      kind: 'web',
      save: async (name, zip) => {
        const blob = await zip.generateAsync({ type: 'blob' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        await sleep(500); // 여러 개 연달아 내려받을 때 브라우저가 막지 않도록
      },
    };
  }

  const SAF = FS.StorageAccessFramework;
  if (Platform.OS === 'android' && SAF && saveMode === 'folder') {
    const perm = await SAF.requestDirectoryPermissionsAsync();
    if (!perm.granted) return null; // 폴더 선택 취소 = 백업 취소

    // 구글 드라이브 폴더를 골랐으면 처음부터 공유창으로
    if (isGoogleDriveUri(perm.directoryUri)) {
      const ok = await ask(
        '구글 드라이브 폴더',
        '구글 드라이브 폴더에는 앱이 바로 저장할 수 없어요.\n공유창에서 "Drive에 저장"을 눌러 올릴까요?',
        '공유창으로',
        false
      );
      return ok ? makeShareSaver() : null;
    }

    let useShare = false; // 쓰기 거부된 폴더면 남은 ZIP도 공유창으로
    return {
      kind: 'folder',
      save: async (name, zip) => {
        const b64 = await zip.generateAsync({ type: 'base64' });
        if (!useShare) {
          let uri = null;
          try {
            uri = await SAF.createFileAsync(perm.directoryUri, name.replace(/\.zip$/i, ''), 'application/zip');
            await FS.writeAsStringAsync(uri, b64, { encoding: 'base64' });
            return;
          } catch (e) {
            if (uri) await SAF.deleteAsync(uri).catch(() => {}); // 만들다 만 빈 파일 정리
            const ok = await ask(
              '이 폴더에는 저장할 수 없어요',
              '고른 위치(클라우드 폴더 등)가 쓰기를 허용하지 않아요.\n공유창으로 저장할까요? (Google Drive는 "Drive에 저장")',
              '공유창으로',
              false
            );
            if (!ok) throw new Error('저장할 수 없는 폴더예요. 휴대폰 안의 폴더(예: Download)를 골라주세요.');
            useShare = true;
          }
        }
        await shareZip(name, b64);
      },
    };
  }

  return makeShareSaver();
}

/* ═════════════════════════════
 * 백업 만들기
 *  perZip        : ZIP 하나에 넣을 사진 수 (0 = 전부 한 파일)
 *  includePhotos : false면 데이터만 (ZIP 1개)
 *  meta          : 복원할 때 보여줄 요약 (프로젝트 이름·장수)
 * ═════════════════════════════ */
export async function createBackup({
  perZip = DEFAULT_PER_ZIP,
  includePhotos = true,
  saveMode = 'folder',
  meta = {},
  onProgress,
} = {}) {
  const docDir = FS?.documentDirectory ?? null;

  // 저장 위치부터 정함 (Android 폴더 선택) — 무거운 작업 전에
  const saver = await makeSaver(saveMode);
  if (!saver) return { canceled: true };

  // 1) 저장 데이터 (AsyncStorage 전체)
  onProgress?.('데이터 읽는 중…');
  const keys = await AsyncStorage.getAllKeys();
  const pairs = keys.length ? await AsyncStorage.multiGet(keys) : [];
  const storage = {};
  for (const [k, v] of pairs) storage[k] = v == null ? v : replaceAll(v, docDir, DOC_TOKEN);

  // 2) 사진을 perZip장씩 나눔
  const { files } = includePhotos ? await getPhotoFiles() : { files: [] };
  const groups = chunk(files, perZip);
  const totalParts = Math.max(1, groups.length);

  const backupId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = Date.now();
  const base = `photo-backup-${stampName(new Date(createdAt))}`;
  const names = [];
  let photoCount = 0;
  let skipped = 0;

  // 3) ZIP을 하나씩 만들고 바로 저장 (메모리에는 ZIP 하나 분량만)
  for (let i = 0; i < totalParts; i++) {
    const group = groups[i] ?? [];
    const partNo = i + 1;
    const zip = new JSZip();
    const head = { format: BACKUP_FORMAT, version: BACKUP_VERSION, backupId, createdAt, part: partNo, totalParts };

    if (i === 0) {
      zip.file(
        ZIP_DATA,
        JSON.stringify({
          ...head,
          platform: Platform.OS,
          includePhotos: !!(includePhotos && docDir),
          totalPhotos: files.length,
          perZip,
          meta,
          storage,
        }),
        { compression: 'DEFLATE' }
      );
    }

    const inZip = [];
    for (let j = 0; j < group.length; j++) {
      onProgress?.(`ZIP ${partNo}/${totalParts} · 사진 담는 중 ${j + 1}/${group.length}`);
      try {
        const b64 = await FS.readAsStringAsync(group[j].uri, { encoding: 'base64' });
        // 이미지 파일 그대로 (이미 압축된 파일이라 STORE)
        zip.file(group[j].path, b64, { base64: true, compression: 'STORE' });
        inZip.push(group[j].path);
      } catch {
        skipped++;
      }
    }
    zip.file(ZIP_PART, JSON.stringify({ ...head, photos: inZip.length }), { compression: 'DEFLATE' });

    const name = totalParts === 1 ? `${base}.zip` : `${base}-part${p2(partNo)}of${p2(totalParts)}.zip`;
    onProgress?.(`ZIP ${partNo}/${totalParts} 저장 중…`);
    await saver.save(name, zip);
    names.push(name);
    photoCount += inZip.length;
  }

  return { canceled: false, names, totalParts, photos: photoCount, skipped, saver: saver.kind };
}

/* ═════════════════════════════
 * 복원
 * ═════════════════════════════ */
async function loadZip(asset) {
  if (IS_WEB) {
    const buf = asset.file ? await asset.file.arrayBuffer() : await (await fetch(asset.uri)).arrayBuffer();
    return JSZip.loadAsync(buf);
  }
  const b64 = await FS.readAsStringAsync(asset.uri, { encoding: 'base64' });
  return JSZip.loadAsync(b64, { base64: true });
}

/* ZIP 여러 개 고르기 */
export async function pickBackupZips() {
  const res = await DocumentPicker.getDocumentAsync({
    type: IS_WEB ? ['application/zip', '.zip'] : '*/*', // 안드로이드는 zip MIME 인식이 들쭉날쭉해서 전체
    copyToCacheDirectory: true,
    multiple: true,
  });
  if (res.canceled || !res.assets?.length) return null;
  return res.assets;
}

/* 고른 ZIP들 확인: 같은 백업인지, 빠진 번호는 없는지 (아직 덮어쓰지 않음) */
export async function inspectBackupZips(assets, onProgress) {
  const parts = new Map(); // part 번호 → asset
  let backupId = null;
  let totalParts = 0;
  let data = null;
  let createdAt = null;

  for (let i = 0; i < assets.length; i++) {
    onProgress?.(`백업 파일 확인 중 ${i + 1}/${assets.length}`);
    let zip;
    try {
      zip = await loadZip(assets[i]);
    } catch {
      throw new Error(`"${assets[i].name}"은(는) ZIP 파일이 아니거나 손상됐어요.`);
    }
    const partFile = zip.file(ZIP_PART);
    const info = partFile ? JSON.parse(await partFile.async('string')) : null;
    if (info?.format !== BACKUP_FORMAT) throw new Error(`"${assets[i].name}"은(는) 이 앱의 백업 파일이 아니에요.`);
    if (info.version > BACKUP_VERSION) throw new Error('더 새 버전 앱에서 만든 백업이에요. 앱을 업데이트해주세요.');
    if (backupId && info.backupId !== backupId) {
      throw new Error('서로 다른 백업의 파일이 섞여 있어요. 같은 날짜·시각의 파일만 골라주세요.');
    }
    backupId = info.backupId;
    totalParts = info.totalParts;
    createdAt = info.createdAt;
    parts.set(info.part, assets[i]);

    if (info.part === 1) {
      const dataFile = zip.file(ZIP_DATA);
      if (!dataFile) throw new Error('1번 백업 파일에 데이터(data.json)가 없어요.');
      data = JSON.parse(await dataFile.async('string'));
    }
    zip = null;
  }

  const missing = [];
  for (let n = 1; n <= totalParts; n++) if (!parts.has(n)) missing.push(n);
  return { backupId, totalParts, createdAt, parts, data, missing };
}

/* 복원 실행: 지금 데이터를 모두 지우고 백업 내용으로 바꿈 */
export async function applyBackup(inspection, { onProgress } = {}) {
  const { data, parts, totalParts } = inspection;
  if (!data || typeof data.storage !== 'object') throw new Error('1번 백업 파일(데이터 포함)이 꼭 필요해요.');
  const docDir = FS?.documentDirectory ?? null;
  let photos = 0;

  // 1) 사진 파일 (백업에 사진이 있을 때만 기존 사진 폴더를 비움)
  if (docDir && data.includePhotos) {
    onProgress?.('기존 사진 정리 중…');
    await FS.deleteAsync(docDir + PHOTO_DIR, { idempotent: true });
    await FS.makeDirectoryAsync(docDir + PHOTO_DIR, { intermediates: true });
    const madeDirs = new Set();

    const partNos = [...parts.keys()].sort((a, b) => a - b);
    for (const partNo of partNos) {
      onProgress?.(`ZIP ${partNo}/${totalParts} 여는 중…`);
      let zip = await loadZip(parts.get(partNo));
      const entries = Object.values(zip.files).filter(
        (f) => !f.dir && f.name.startsWith(PHOTO_DIR) && !f.name.includes('..') // photos/ 밖으로 못 나가게
      );
      for (let j = 0; j < entries.length; j++) {
        onProgress?.(`ZIP ${partNo}/${totalParts} · 사진 복원 중 ${j + 1}/${entries.length}`);
        const path = entries[j].name;
        const dir = path.slice(0, path.lastIndexOf('/') + 1);
        if (!madeDirs.has(dir)) {
          await FS.makeDirectoryAsync(docDir + dir, { intermediates: true }).catch(() => {});
          madeDirs.add(dir);
        }
        const b64 = await entries[j].async('base64');
        await FS.writeAsStringAsync(docDir + path, b64, { encoding: 'base64' });
        photos++;
      }
      zip = null;
    }
  }

  // 2) 저장 데이터(AsyncStorage) 통째로 교체
  onProgress?.('데이터 복원 중…');
  const oldKeys = await AsyncStorage.getAllKeys();
  if (oldKeys.length) await AsyncStorage.multiRemove(oldKeys);
  const entries = Object.entries(data.storage)
    .filter(([, v]) => typeof v === 'string')
    .map(([k, v]) => [k, docDir ? replaceAll(v, DOC_TOKEN, docDir) : v]);
  if (entries.length) await AsyncStorage.multiSet(entries);

  return { keys: entries.length, photos };
}

/* ═════════════════════════════
 * 복원 뒤 새 데이터 읽기 — 앱을 끄지 않고 화면만 새로 그림
 * ═════════════════════════════
 *  App.js에서 앱 전체(PhotosProvider 포함)를 <AppRemountRoot>로 한 번 감싸두면,
 *  복원이 끝났을 때 그 안쪽을 통째로 새로 만들어서 AsyncStorage를 다시 읽어요.
 *  (앱 프로세스는 그대로라 화면이 꺼지지 않음. 첫 화면으로 돌아감)
 *
 *    export default function App() {
 *      return (
 *        <AppRemountRoot>
 *          <PhotosProvider>
 *            <NavigationContainer>…</NavigationContainer>
 *          </PhotosProvider>
 *        </AppRemountRoot>
 *      );
 *    }
 */
let remountApp = null;

export function AppRemountRoot({ children }) {
  const [gen, setGen] = useState(0);
  useEffect(() => {
    remountApp = () => setGen((g) => g + 1);
    return () => {
      remountApp = null;
    };
  }, []);
  return <React.Fragment key={gen}>{children}</React.Fragment>;
}

// usePhotos()에 다시 읽기 함수가 있으면 그걸 써도 됨 (AppRemountRoot가 없을 때 대신)
const CTX_RELOAD_NAMES = ['reload', 'reloadAll', 'reloadProjects', 'refresh', 'refreshProjects'];

/** @returns 'remount' | 'ctx' | null(새로 읽지 못함) */
export async function refreshAppData(ctx) {
  if (remountApp) {
    remountApp();
    return 'remount';
  }
  for (const name of CTX_RELOAD_NAMES) {
    if (typeof ctx?.[name] === 'function') {
      await ctx[name]();
      return 'ctx';
    }
  }
  return null;
}

/* ─────────────────────────────
 * 백업 설정 창: ZIP 하나에 넣을 사진 수 정하기
 * ───────────────────────────── */
const SAVE_MODES = [
  { key: 'folder', icon: 'folder-outline', label: '휴대폰 폴더에 저장', desc: '폴더를 한 번 고르면 ZIP 전부 저장 (Download 등)' },
  { key: 'share', icon: 'share-social-outline', label: '공유하기', desc: 'Google Drive·카카오톡·메일 등 (ZIP마다 공유창)' },
];

function BackupOptionsModal({ visible, info, perZip, setPerZip, saveMode, setSaveMode, onCancel, onStart }) {
  const total = info?.count ?? 0;
  const bytes = info?.bytes ?? 0;
  const n = parseInt(perZip, 10);
  const valid = Number.isFinite(n) && n > 0;
  const per = valid ? Math.min(n, Math.max(total, 1)) : 0;
  const zipCount = valid && total ? Math.ceil(total / per) : 1;
  const zipBytes = total ? (bytes / total) * per : 0;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.sheetTitle}>백업 (ZIP)</Text>
          <Text style={styles.sheetMeta}>
            사진 {total}장 · 약 {formatBytes(bytes)}
          </Text>

          {total > 0 ? (
            <>
              <Text style={styles.label}>ZIP 파일 하나에 넣을 사진 수</Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <TextInput
                  style={[styles.input, !valid && { borderColor: '#dc2626' }]}
                  value={String(perZip)}
                  onChangeText={(t) => setPerZip(t.replace(/[^0-9]/g, ''))}
                  keyboardType="number-pad"
                  maxLength={6}
                  placeholder="예) 100"
                />
                <Text style={styles.sheetMeta}>장씩</Text>
              </View>
              <View style={styles.presetRow}>
                {PER_ZIP_PRESETS.filter((v) => v < total).map((v) => (
                  <TouchableOpacity
                    key={v}
                    style={[styles.preset, n === v && styles.presetOn]}
                    onPress={() => setPerZip(String(v))}>
                    <Text style={[styles.presetText, n === v && styles.presetTextOn]}>{v}장</Text>
                  </TouchableOpacity>
                ))}
                <TouchableOpacity
                  style={[styles.preset, n === total && styles.presetOn]}
                  onPress={() => setPerZip(String(total))}>
                  <Text style={[styles.presetText, n === total && styles.presetTextOn]}>전부 1개</Text>
                </TouchableOpacity>
              </View>

              {valid ? (
                <View style={styles.previewBox}>
                  <Text style={styles.previewText}>
                    → ZIP {zipCount}개 만들어져요 (파일당 약 {formatBytes(zipBytes)})
                  </Text>
                  {zipBytes > BIG_ZIP_BYTES && (
                    <Text style={[styles.previewText, { color: '#b45309', marginTop: 4 }]}>
                      ⚠️ ZIP 하나가 커서 메모리 부족으로 실패할 수 있어요. 사진 수를 줄여주세요.
                    </Text>
                  )}
                </View>
              ) : (
                <Text style={styles.errorText}>1 이상의 숫자를 입력해주세요.</Text>
              )}

            </>
          ) : (
            <Text style={styles.help}>사진 파일이 없어서 데이터만 ZIP 1개로 저장해요.</Text>
          )}

          {Platform.OS === 'android' && (
            <>
              <Text style={styles.label}>저장 방법</Text>
              {SAVE_MODES.map((m) => {
                const on = saveMode === m.key;
                return (
                  <TouchableOpacity
                    key={m.key}
                    style={[styles.modeRow, on && styles.modeRowOn]}
                    onPress={() => setSaveMode(m.key)}>
                    <Ionicons name={on ? 'radio-button-on' : 'radio-button-off'} size={18} color={on ? '#2563eb' : '#9ca3af'} />
                    <Ionicons name={m.icon} size={18} color="#374151" style={{ marginLeft: 6 }} />
                    <View style={{ flex: 1, marginLeft: 8 }}>
                      <Text style={styles.modeLabel}>{m.label}</Text>
                      <Text style={styles.modeDesc}>{m.desc}</Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
              {saveMode === 'share' && (
                <Text style={styles.help}>구글 드라이브: 공유창에서 "Drive에 저장" → 폴더 선택 → 저장</Text>
              )}
            </>
          )}

          <Text style={styles.help}>
            {Platform.OS === 'ios' ? 'ZIP 파일마다 저장 창이 떠요. "파일에 저장"으로 같은 폴더에 저장해주세요.\n' : ''}
            복원할 때는 같은 백업의 ZIP을 모두 함께 골라주세요.
          </Text>

          <View style={styles.sheetBtns}>
            <TouchableOpacity style={styles.ghostBtn} onPress={onCancel}>
              <Text style={styles.ghostText}>취소</Text>
            </TouchableOpacity>
            {total > 0 && (
              <TouchableOpacity style={styles.ghostBtn} onPress={() => onStart({ includePhotos: false, perZip: 0, saveMode })}>
                <Text style={styles.ghostText}>데이터만</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              style={[styles.startBtn, total > 0 && !valid && styles.disabled]}
              disabled={total > 0 && !valid}
              onPress={() => onStart({ includePhotos: total > 0, perZip: per, saveMode })}>
              <Text style={styles.startText}>백업 시작</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/* ─────────────────────────────
 * 화면 하단 [백업] [복원] 버튼
 *  <BackupRestoreBar projects={projects} disabled={...} />
 * ───────────────────────────── */
// ctx: usePhotos() 값 (복원 후 다시 읽기 함수를 찾는 데 사용, 없어도 됨)
export function BackupRestoreBar({ projects = [], disabled = false, ctx = null }) {
  const insets = useSafeAreaInsets();
  const [busy, setBusy] = useState(null); // null | 'backup' | 'restore'
  const [status, setStatus] = useState('');
  const [options, setOptions] = useState(null); // 백업 설정 창: { count, bytes }
  const [perZip, setPerZip] = useState(String(DEFAULT_PER_ZIP));
  const [saveMode, setSaveMode] = useState('folder'); // Android: 'folder' | 'share'

  const projectCount = projects.length;
  const photoCount = projects.reduce((s, p) => s + (p.count ?? 0), 0);
  const meta = {
    projects: projects.map((p) => ({ name: p.name, type: p.type, prefix: p.prefix, count: p.count ?? 0 })),
  };

  /* 백업 버튼 → 사진 수·용량 확인 → 설정 창 */
  const onBackup = async () => {
    if (busy || disabled) return;
    if (IS_WEB) {
      // 웹은 사진이 파일로 따로 있지 않아서 데이터 ZIP 1개
      if (!window.confirm(`백업\n프로젝트 ${projectCount}개, 사진 ${photoCount}장을 ZIP으로 내려받을까요?`)) return;
      return runBackup({ includePhotos: false, perZip: 0 });
    }
    try {
      setBusy('backup');
      setStatus('사진 확인 중…');
      const { files, bytes } = await getPhotoFiles();
      setOptions({ count: files.length, bytes });
    } catch (e) {
      notify('백업 실패', e?.message ?? String(e));
    } finally {
      setBusy(null);
      setStatus('');
    }
  };

  const runBackup = async ({ includePhotos, perZip: n, saveMode: mode = 'folder' }) => {
    setOptions(null);
    setBusy('backup');
    try {
      const r = await createBackup({ includePhotos, perZip: n, saveMode: mode, meta, onProgress: setStatus });
      if (r.canceled) return;
      notify(
        '백업 완료',
        `ZIP ${r.totalParts}개 · 사진 ${r.photos}장` +
          (r.skipped ? `\n읽지 못한 사진 ${r.skipped}장` : '') +
          `\n\n${r.names.length > 3 ? `${r.names[0]}\n…\n${r.names[r.names.length - 1]}` : r.names.join('\n')}`
      );
    } catch (e) {
      notify('백업 실패', e?.message ?? String(e));
    } finally {
      setBusy(null);
      setStatus('');
    }
  };

  const onRestore = async () => {
    if (busy || disabled) return;
    try {
      setBusy('restore');
      setStatus('백업 ZIP 고르는 중…');
      const assets = await pickBackupZips();
      if (!assets) return;

      const ins = await inspectBackupZips(assets, setStatus);
      setStatus('');
      if (!ins.data) {
        return notify(
          '복원 불가',
          `1번 백업 파일(…part01of${p2(ins.totalParts)}.zip)이 꼭 필요해요. 프로젝트 데이터가 거기에 들어 있어요.`
        );
      }

      const metaProjects = ins.data.meta?.projects ?? [];
      const bPhotos = metaProjects.reduce((s, p) => s + (p.count ?? 0), 0);
      const lines = [
        `백업 시각 : ${formatDateTime(ins.createdAt)}`,
        `ZIP ${ins.parts.size}/${ins.totalParts}개 선택됨`,
        metaProjects.length ? `프로젝트 ${metaProjects.length}개 · 사진 ${bPhotos}장` : null,
        ins.missing.length
          ? `⚠️ ${ins.missing.join(', ')}번 ZIP이 없어요. 그 안의 사진은 복원되지 않아요.`
          : null,
        !IS_WEB && !ins.data.includePhotos ? '⚠️ 사진 파일이 없는 백업이에요 (지금 폰의 사진 파일은 그대로 둠).' : null,
        '',
        '지금 있는 프로젝트와 사진이 모두 지워지고 백업 내용으로 바뀌어요. 되돌릴 수 없어요.',
      ].filter((l) => l !== null);

      if (!(await ask('복원할까요?', lines.join('\n'), '복원'))) return;

      const r = await applyBackup(ins, { onProgress: setStatus });
      setStatus('새 데이터 불러오는 중…');
      const how = await refreshAppData(ctx);
      notify(
        '복원 완료',
        `프로젝트 ${metaProjects.length}개 · 사진 파일 ${r.photos}개를 복원했어요.` +
          (how
            ? ''
            : '\n\n화면에 바로 반영되지 않으면 앱을 껐다 켜주세요.\n(App.js를 AppRemountRoot로 감싸면 자동으로 반영돼요.)')
      );
    } catch (e) {
      notify('복원 실패', e?.message ?? String(e));
    } finally {
      setBusy(null);
      setStatus('');
    }
  };

  const off = !!busy || disabled;

  return (
    <View style={[styles.bar, { paddingBottom: 10 + insets.bottom }]}>
      {!!status && (
        <Text style={styles.status} numberOfLines={1}>
          {status}
        </Text>
      )}
      <View style={styles.row}>
        <TouchableOpacity style={[styles.btn, off && styles.disabled]} onPress={onBackup} disabled={off}>
          {busy === 'backup' ? (
            <ActivityIndicator size="small" color="#2563eb" />
          ) : (
            <Ionicons name="archive-outline" size={18} color="#2563eb" />
          )}
          <Text style={styles.btnText}>백업 (ZIP)</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, styles.btnRestore, off && styles.disabled]} onPress={onRestore} disabled={off}>
          {busy === 'restore' ? (
            <ActivityIndicator size="small" color="#b45309" />
          ) : (
            <Ionicons name="refresh-circle-outline" size={18} color="#b45309" />
          )}
          <Text style={[styles.btnText, { color: '#b45309' }]}>복원</Text>
        </TouchableOpacity>
      </View>

      <BackupOptionsModal
        visible={!!options}
        info={options}
        perZip={perZip}
        setPerZip={setPerZip}
        saveMode={saveMode}
        setSaveMode={setSaveMode}
        onCancel={() => setOptions(null)}
        onStart={runBackup}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    backgroundColor: '#fff',
    borderTopWidth: 1,
    borderTopColor: '#eef0f3',
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  status: { fontSize: 12, color: '#6b7280', textAlign: 'center', marginBottom: 6 },
  row: { flexDirection: 'row', gap: 10 },
  btn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: '#2563eb',
    backgroundColor: '#fff',
  },
  btnRestore: { borderColor: '#f59e0b' },
  btnText: { color: '#2563eb', fontWeight: '700', fontSize: 15 },
  disabled: { opacity: 0.5 },

  // 백업 설정 창
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', padding: 24 },
  sheet: { backgroundColor: '#fff', borderRadius: 14, padding: 20 },
  sheetTitle: { fontSize: 18, fontWeight: '700', color: '#111' },
  sheetMeta: { fontSize: 13, color: '#6b7280', marginTop: 4 },
  label: { marginTop: 18, marginBottom: 6, fontWeight: '600', color: '#333' },
  input: {
    width: 110,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 16,
    fontWeight: '700',
  },
  presetRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  preset: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#d1d5db',
  },
  presetOn: { backgroundColor: '#2563eb', borderColor: '#2563eb' },
  presetText: { fontSize: 13, fontWeight: '600', color: '#374151' },
  presetTextOn: { color: '#fff' },
  previewBox: { marginTop: 12, padding: 10, borderRadius: 8, backgroundColor: '#f1f5f9' },
  previewText: { fontSize: 13, color: '#334155', fontWeight: '600' },
  errorText: { marginTop: 10, fontSize: 13, color: '#dc2626' },
  help: { marginTop: 12, fontSize: 12, color: '#6b7280', lineHeight: 18 },
  modeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    marginBottom: 8,
  },
  modeRowOn: { borderColor: '#2563eb', backgroundColor: '#eff6ff' },
  modeLabel: { fontSize: 14, fontWeight: '700', color: '#111' },
  modeDesc: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  sheetBtns: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 20 },
  ghostBtn: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 8 },
  ghostText: { color: '#374151', fontWeight: '600', fontSize: 15 },
  startBtn: { paddingVertical: 10, paddingHorizontal: 18, borderRadius: 8, backgroundColor: '#2563eb' },
  startText: { color: '#fff', fontWeight: '700', fontSize: 15 },
});
