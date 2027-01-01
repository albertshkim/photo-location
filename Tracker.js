/* ─────────────────────────────
 * Tracker.js — 이동 기록 (앱이 열려 있는 동안 일정 간격으로 현재 위치를 저장)
 * ─────────────────────────────
 * - Home.js가 화면 전체를 <TrackerProvider prefix={현재 프로젝트 접두어}>로 감쌈
 *   → 다른 탭으로 옮겨도 기록이 계속됨
 * - 다른 파일(App.js 등)을 import하지 않음 → 서로 불러오는 순환 참조가 생기지 않음
 * - 경로 탭(LocCheck.js)의 [이동 기록]에서 시작/종료, 지난 기록 보기
 * - 좌표와 시각만 이 휴대폰에 저장 (주소 변환·서버 전송 없음)
 * - 프로젝트별로 따로 저장 (키: track.list.{프로젝트 접두어})
 * - 앱이 백그라운드로 가거나 화면이 꺼지면 기록이 쉬고, 앱으로 돌아오면 바로 한 점을 찍고 이어감
 *   [화면 켜둠]을 켜면 기록 중에 화면이 꺼지지 않음 (배터리 사용 증가)
 *
 * useTracker()가 주는 값
 *   recording        기록 중인 기록 { id, startedAt, interval, points } | null
 *   tracks           현재 프로젝트의 기록 목록 (최신 순, 기록 중인 것 포함)
 *   start(interval)  기록 시작 (interval: 초)
 *   stop()           기록 종료
 *   deleteTrack(id)  기록 삭제
 *   interval, setInterval    기록 간격(초) — 마지막 값을 저장 (직접 입력: 10초 ~ 12시간)
 *   keepAwake, setKeepAwake  기록 중 화면 켜둠 — 마지막 값을 저장
 *   error            마지막 위치 오류 문구
 */
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
// 설치 필요: npx expo install expo-keep-awake
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';

// 일정 시간 안에 끝나지 않으면 실패 처리
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 시간 초과(${ms / 1000}초)`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const INTERVALS = [
  { sec: 30, label: '30초' },
  { sec: 60, label: '1분' },
  { sec: 180, label: '3분' },
  { sec: 300, label: '5분' },
  { sec: 600, label: '10분' },
];
// 직접 입력할 수 있는 간격 범위(초)
export const MIN_INTERVAL = 10;
export const MAX_INTERVAL = 12 * 3600;
export const isValidInterval = (sec) => Number.isFinite(sec) && sec >= MIN_INTERVAL && sec <= MAX_INTERVAL;

// 간격(초) → "30초" | "15분" | "1시간 30분" | "1분 30초"
export function intervalLabel(sec) {
  const preset = INTERVALS.find((i) => i.sec === sec);
  if (preset) return preset.label;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec % 60);
  return [h && `${h}시간`, m && `${m}분`, s && `${s}초`].filter(Boolean).join(' ') || `${sec}초`;
}

const MAX_ACCURACY_M = 200; // 이보다 부정확한 위치는 버림
const KEEP_AWAKE_TAG = 'photo-location-tracker';
const SETTINGS_KEY = 'track.settings';
const listKey = (prefix) => `track.list.${prefix}`;

const TrackerContext = createContext(null);
export const useTracker = () => useContext(TrackerContext);

async function loadTracks(prefix) {
  try {
    const raw = await AsyncStorage.getItem(listKey(prefix));
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
const saveTracks = (prefix, list) => AsyncStorage.setItem(listKey(prefix), JSON.stringify(list));

// 앱이 기록 중에 꺼졌던 기록은 마지막 점의 시각으로 종료 처리
const closeLeftovers = (list) =>
  list.map((t) =>
    t.endedAt ? t : { ...t, endedAt: t.points?.[t.points.length - 1]?.t ?? t.startedAt, interrupted: true }
  );

export function TrackerProvider({ prefix = null, children }) {

  const [tracks, setTracks] = useState([]); // 현재 프로젝트의 기록
  const [recording, setRecording] = useState(null);
  const [error, setError] = useState(null);
  const [interval, setIntervalState] = useState(60);
  const [keepAwake, setKeepAwakeState] = useState(true);

  const rec = useRef(null); // { track, prefix } — 비동기 작업 중에도 최신 값
  const timer = useRef(null);
  const busy = useRef(false); // 위치 요청이 겹치지 않게
  const viewPrefix = useRef(prefix);
  viewPrefix.current = prefix;

  // 설정 불러오기
  useEffect(() => {
    AsyncStorage.getItem(SETTINGS_KEY)
      .then((raw) => {
        const s = raw ? JSON.parse(raw) : {};
        if (isValidInterval(s.interval)) setIntervalState(s.interval);
        if (typeof s.keepAwake === 'boolean') setKeepAwakeState(s.keepAwake);
      })
      .catch(() => {});
  }, []);
  const saveSettings = (next) =>
    AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify({ interval, keepAwake, ...next })).catch(() => {});
  const setInterval_ = (sec) => {
    if (!isValidInterval(sec)) return;
    setIntervalState(sec);
    saveSettings({ interval: sec });
  };
  const setKeepAwake = (on) => {
    setKeepAwakeState(on);
    saveSettings({ keepAwake: on });
    if (rec.current) {
      if (on) activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
      else deactivateKeepAwake(KEEP_AWAKE_TAG);
    }
  };

  // 프로젝트가 바뀌면 그 프로젝트의 기록 목록 (기록 중인 것은 기록을 시작한 프로젝트에 저장됨)
  useEffect(() => {
    if (!prefix) return undefined;
    let alive = true;
    loadTracks(prefix).then((list) => {
      if (!alive) return;
      const cur = rec.current;
      let next = cur && cur.prefix === prefix ? list.filter((t) => t.id !== cur.track.id) : list;
      if (!cur || cur.prefix !== prefix) {
        const closed = closeLeftovers(next);
        if (closed.some((t, i) => t !== next[i])) saveTracks(prefix, closed).catch(() => {});
        next = closed;
      }
      setTracks(cur && cur.prefix === prefix ? [cur.track, ...next] : next);
    });
    return () => {
      alive = false;
    };
  }, [prefix]);

  // 기록 중인 기록을 저장하고 화면에 반영
  const commit = async (track) => {
    const target = rec.current?.prefix;
    if (!target) return;
    rec.current = { ...rec.current, track };
    setRecording(track);
    const list = await loadTracks(target);
    const next = [track, ...list.filter((t) => t.id !== track.id)];
    await saveTracks(target, next);
    if (viewPrefix.current === target) setTracks(next);
  };

  // 현재 위치 한 점 찍기
  const takePoint = async () => {
    if (!rec.current || busy.current) return;
    busy.current = true;
    try {
      const pos = await withTimeout(
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
        20000,
        '현재 위치'
      );
      const cur = rec.current;
      if (!cur) return;
      const { latitude, longitude, accuracy } = pos.coords;
      if (Number.isFinite(accuracy) && accuracy > MAX_ACCURACY_M) {
        setError(`위치가 부정확해서(오차 ${Math.round(accuracy)}m) 이번 점은 건너뛰었어요.`);
        return;
      }
      setError(null);
      const point = {
        latitude,
        longitude,
        t: Date.now(),
        accuracy: Number.isFinite(accuracy) ? Math.round(accuracy) : null,
      };
      await commit({ ...cur.track, points: [...cur.track.points, point] });
    } catch (e) {
      setError(`위치를 가져오지 못했어요. ${e?.message ?? ''}`.trim());
    } finally {
      busy.current = false;
    }
  };

  const schedule = (sec) => {
    clearInterval(timer.current);
    timer.current = setInterval(takePoint, sec * 1000);
  };

  const start = async (sec = interval) => {
    if (rec.current) return;
    if (!prefix) throw new Error('열려 있는 프로젝트가 없어요.');
    const perm = await Location.requestForegroundPermissionsAsync();
    if (perm.status !== 'granted') throw new Error('위치 권한이 없어요. 설정에서 위치 권한을 허용해주세요.');
    const now = Date.now();
    const track = { id: `t_${now}`, startedAt: now, endedAt: null, interval: sec, points: [] };
    rec.current = { track, prefix };
    setRecording(track);
    setTracks((list) => [track, ...list]);
    if (keepAwake) activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
    schedule(sec);
    await takePoint(); // 시작하자마자 첫 점
  };

  const stop = async () => {
    const cur = rec.current;
    if (!cur) return;
    clearInterval(timer.current);
    timer.current = null;
    deactivateKeepAwake(KEEP_AWAKE_TAG);
    const track = { ...cur.track, endedAt: Date.now() };
    await commit(track);
    rec.current = null;
    setRecording(null);
    setError(null);
  };

  const deleteTrack = async (id) => {
    if (rec.current?.track.id === id) throw new Error('기록 중인 기록은 먼저 종료해주세요.');
    if (!prefix) return;
    const list = (await loadTracks(prefix)).filter((t) => t.id !== id);
    await saveTracks(prefix, list);
    setTracks((cur) => cur.filter((t) => t.id !== id));
  };

  // 앱으로 돌아오면 바로 한 점 찍고 간격 다시 시작 (백그라운드에서는 쉬기 때문)
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && rec.current) {
        schedule(rec.current.track.interval);
        takePoint();
      }
    });
    return () => {
      sub.remove();
      clearInterval(timer.current);
      deactivateKeepAwake(KEEP_AWAKE_TAG);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <TrackerContext.Provider
      value={{
        recording,
        tracks,
        start,
        stop,
        deleteTrack,
        interval,
        setInterval: setInterval_,
        keepAwake,
        setKeepAwake,
        error,
      }}>
      {children}
    </TrackerContext.Provider>
  );
}
