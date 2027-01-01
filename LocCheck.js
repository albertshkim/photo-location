import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  FlatList,
  TextInput,
  PanResponder,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  BackHandler,
  Linking,
  StyleSheet,
  useWindowDimensions,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { createStackNavigator } from '@react-navigation/stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as Location from 'expo-location';
import { Image as ExpoImage } from 'expo-image';
// 설치 필요: npx expo install expo-clipboard
import * as Clipboard from 'expo-clipboard';

import { IS_WEB, usePhotos, withTimeout } from './App';
import { SearchBar, NoResult } from './Search';
import { photoDate, searchItems, sortByDate } from './Datesearch';
// 이동 기록 (Home.js가 TrackerProvider로 감싸 줌)
import { useTracker, INTERVALS, MIN_INTERVAL, MAX_INTERVAL, isValidInterval, intervalLabel } from './Tracker';
// 휴대폰 지도 앱 열기 (목록 화면의 "지도" 버튼과 같은 기능)
import { openMap } from './Home';

/* ─────────────────────────────
 * 위치보기 탭 (Home.js의 하단 버튼이 이 파일을 엽니다)
 *   1) LocSelect : [사진 위치 | 이동 기록] 전환
 *                  사진 위치 — 사진 선택 (장수 제한 없음)
 *                  이동 기록 — 기록 시작/종료, 지난 기록 목록 (Tracker.js)
 *   2) LocMap    : 선택한 사진의 위치를 빈 화면에 번호 핀 + 이름으로 표시하고
 *                  날짜 순서(오래된 사진 → 최근 사진)대로 선으로 연결
 *                  구간별 [거리] [시간] [속도] 켜기/끄기 · 총 거리 · 총 시간 · 평균 속도 · 전체 화면
 *                  [프롬프트 1] 좌표로 지도 위에 핀만 찍은 PNG를 요청하는 프롬프트를 클립보드에 복사
 *                  [프롬프트 2] 1단계 PNG의 핀을 잇고 총 거리·시간·속도를 적는 프롬프트를 복사
 *                  (1·2단계 실행은 AI 앱에서, 이 앱은 프롬프트만 만듦)
 *                  사진마다 "지도 앱" 버튼 → 휴대폰 지도 앱에서 열기
 * 지도 서비스·API 키·추가 패키지 없이 좌표만으로 직접 그림 (위쪽 = 북쪽)
 * ───────────────────────────── */
// 주소 검색(OpenStreetMap Nominatim)에 앱을 알리는 이름. 이메일을 본인 것으로 바꿔주세요.
const APP_USER_AGENT = 'PhotoLocationApp/1.0 (contact: your-email@example.com)';

const notify = (title, msg) => (IS_WEB ? window.alert(`${title}\n${msg}`) : Alert.alert(title, msg));

/* ─────────────────────────────
 * 위치 유틸
 * ───────────────────────────── */
function validCoords(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { latitude: lat, longitude: lng };
}

// 저장된 좌표, 또는 위치 칸에 "37.12345, 127.12345"로 저장된 좌표
function savedCoords(item) {
  const c = item?.coords;
  const direct = c && validCoords(c.latitude, c.longitude);
  if (direct) return direct;
  const m = String(item?.location ?? '').trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  return m ? validCoords(Number(m[1]), Number(m[2])) : null;
}

// 지도 검색에 쓸 수 있는 주소 ("주소정보 없음" 같은 안내 문구는 제외)
function usableAddress(item) {
  const text = String(item?.location ?? '').replace(/\s+/g, ' ').trim();
  return !text || /(주소|위치)\s*정보\s*없음/.test(text) ? '' : text;
}

const hasPlace = (item) => !!savedCoords(item) || !!usableAddress(item);

// 두 좌표 사이의 직선거리(m)
function distanceM(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLng = (b.longitude - a.longitude) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// 850m | 2.4km | 325km
function legText(m) {
  if (Math.round(m) < 1000) return `${Math.round(m)}m`;
  return m < 99950 ? `${(m / 1000).toFixed(1)}km` : `${Math.round(m / 1000)}km`;
}

// 45분 | 3시간 20분 | 2일 5시간 (24시간 이상이면 일 + 시간)
function durationText(ms) {
  const min = Math.floor(ms / 60000);
  if (min < 1) return '1분 미만';
  const hour = Math.floor(min / 60);
  if (hour >= 24) return `${Math.floor(hour / 24)}일 ${hour % 24}시간`;
  if (!hour) return `${min}분`;
  return min % 60 ? `${hour}시간 ${min % 60}분` : `${hour}시간`;
}

// 구간(핀 → 다음 핀)의 거리(m) · 시간(ms) · 속도(km/h). 계산할 수 없으면 null
const MIN_SPEED_MS = 60000; // 1분 미만 간격은 GPS 오차 때문에 속도가 엉뚱하게 커져서 제외
function legBetween(a, b) {
  const distance = distanceM(a, b);
  const [from, to] = [a.item.takenAt, b.item.takenAt];
  const known = [from, to].every((t) => Number.isFinite(t) && t > 0) && to >= from;
  const time = known ? to - from : null;
  const speed = known && time >= MIN_SPEED_MS ? distance / 1000 / (time / 3600000) : null;
  return { distance, time, speed };
}

// 0.1km/h 미만 | 4.2km/h | 63km/h
function speedText(kmh) {
  if (kmh < 0.1) return '0.1km/h 미만';
  return kmh < 9.95 ? `${kmh.toFixed(1)}km/h` : `${Math.round(kmh)}km/h`;
}

// 선 옆에 표시할 글자 (켜 둔 항목만: 첫 줄 거리 · 시간, 둘째 줄 속도)
function legRows(leg, show) {
  const first = [];
  if (show.distance) first.push(legText(leg.distance));
  if (show.time && leg.time != null) first.push(durationText(leg.time));
  const rows = first.length ? [first.join(' · ')] : [];
  if (show.speed && leg.speed != null) rows.push(speedText(leg.speed));
  return rows;
}

// 총 시간: 가장 먼저 찍은 사진 ~ 가장 나중에 찍은 사진
// 등록일은 실제 이동 시간과 무관하므로 촬영 시각이 있는 사진만 사용
function totalTime(points) {
  const times = points.map((p) => p.item.takenAt).filter((t) => Number.isFinite(t) && t > 0);
  if (times.length < 2) return { text: '촬영 시각 없음', ms: null, skipped: 0 };
  const ms = Math.max(...times) - Math.min(...times);
  return {
    text: durationText(ms),
    ms,
    skipped: points.length - times.length,
  };
}

// 평균 속도 = 총 거리 ÷ 총 시간 (총 시간이 1분 미만이면 계산하지 않음)
const averageSpeed = (meters, ms) => (ms != null && ms >= MIN_SPEED_MS ? meters / 1000 / (ms / 3600000) : null);

/* ─────────────────────────────
 * 프롬프트 1: 표시된 좌표로 지도 위에 핀만 찍은 PNG 이미지를 만들어 달라는 요청문
 * ChatGPT · Claude · Gemini 등에 붙여넣어 사용
 * ───────────────────────────── */
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

function buildMapPrompt(points) {
  const lines = [
    '아래 위치들을 실제 지도 위에 핀으로 표시한 이미지를 만들어 주세요.',
    '',
    '[요청]',
    '1. 지도를 이용하여 각 위치를 번호 핀으로 표시하고, 핀 옆에 이름을 붙여 주세요.',
    '2. 모든 핀이 한 화면에 보이도록 지도 범위를 맞춰 주세요.',
    '3. 핀과 이름만 표시하고, 핀 사이를 잇는 선이나 거리·시간 같은 다른 정보는 넣지 마세요.',
    '4. 좌표는 WGS84 위도·경도입니다. 좌표를 바꾸거나 추측하지 말고 그대로 사용해 주세요.',
    '5. 결과물은 PNG 이미지 파일로 주세요.',
    '',
    `[위치 목록] 총 ${points.length}곳 (번호 = 촬영 순서)`,
    '번호 | 이름 | 위도, 경도',
    ...points.map((p, i) =>
      [i + 1, oneLine(p.item.title) || '제목 없음', `${p.latitude.toFixed(6)}, ${p.longitude.toFixed(6)}`].join(' | ')
    ),
  ];
  return lines.join('\n');
}

// 프롬프트 2: 1단계에서 받은 PNG를 첨부해 핀 연결 + 총 거리·시간·속도 표시를 요청
function buildImagePrompt(count, total, time, speed) {
  const lines = [
    `첨부한 지도 이미지(PNG)에 표시된 핀 ${count}개를 1번부터 번호 순서대로 모두 연결해 주세요.`,
    '작업을 시작하기 전에 먼저 저에게 물어봐 주세요: "각 표시 지점을 직선으로 연결할까요? 아니면 지도상의 경로로 연결할까요?" 제 답을 받은 뒤 그 방식으로 연결해 주세요.',
    '그리고 아래 정보를 이미지에 함께 표시해 주세요.',
  ];
  if (count > 1) lines.push(`- 총 거리: ${legText(total)} (직선거리 기준)`);
  if (time.ms != null) lines.push(`- 총 시간: ${time.text}`);
  if (speed != null) lines.push(`- 평균 속도: ${speedText(speed)}`);
  lines.push('핀의 위치와 번호는 바꾸지 마세요.');
  lines.push('결과물은 PNG 이미지 파일로 주세요.');
  return lines.join('\n');
}

async function copyText(text) {
  if (IS_WEB) await navigator.clipboard.writeText(text);
  else await Clipboard.setStringAsync(text);
}

// fetch + 타임아웃 + JSON
async function getJson(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    // 브라우저는 User-Agent 변경을 막으므로 앱에서만 지정
    const headers = IS_WEB ? {} : { 'User-Agent': APP_USER_AGENT };
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* ─────────────────────────────
 * 주소 → 좌표 (좌표 없이 주소만 저장된 사진용)
 * 기기 지오코더 → OpenStreetMap 순서로 시도
 * ───────────────────────────── */
const geocodeCache = new Map();
let lastNominatimAt = 0;

async function geocodeNative(address) {
  let perm = await Location.getForegroundPermissionsAsync();
  if (!perm.granted && perm.canAskAgain) perm = await Location.requestForegroundPermissionsAsync();
  if (!perm.granted) return null;
  const list = await withTimeout(Location.geocodeAsync(address), 5000, '주소 검색');
  return list?.[0] ? validCoords(list[0].latitude, list[0].longitude) : null;
}

async function geocodeNominatim(address) {
  // 이용 정책: 초당 1회 이하
  const wait = lastNominatimAt + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastNominatimAt = Date.now();
  const list = await getJson(
    'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=ko' +
      `&q=${encodeURIComponent(address)}`,
    6000
  );
  return list?.[0] ? validCoords(Number(list[0].lat), Number(list[0].lon)) : null;
}

async function findCoords(item) {
  const saved = savedCoords(item);
  if (saved) return saved;
  const address = usableAddress(item).replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!address) return null;
  if (geocodeCache.has(address)) return geocodeCache.get(address);
  for (const fn of IS_WEB ? [geocodeNominatim] : [geocodeNative, geocodeNominatim]) {
    try {
      const c = await fn(address);
      if (c) {
        geocodeCache.set(address, c);
        return c;
      }
    } catch (e) {
      console.warn('[LocCheck] 주소 검색 실패', e?.message ?? e);
    }
  }
  return null;
}

/* ─────────────────────────────
 * 위치 그림: 좌표를 화면 위치로 바꿔 핀과 이름을 직접 그림
 *   끌어서 이동 · [+][-] 확대/축소 · [전체] 모든 사진이 보이게
 * ───────────────────────────── */
const PIN = 30; // 핀 크기(px)
const PAD = 60; // 전체 보기의 좌우 여백(px)
const PAD_V = 74; // 전체 보기의 위아래 여백(px) — 아래쪽 버튼과 핀이 겹치지 않게
const MAX_ROWS = 3; // 묶인 핀 하나에 표시할 이름 수 (나머지는 "외 n개")
const LABEL_H = 18; // 이름 한 줄 높이(px)
const M_PER_DEG = 111195; // 위도 1도의 거리(m)
const [MIN_SCALE, MAX_SCALE] = [0.02, 80000]; // 1px이 나타내는 거리(m)의 범위

// 좌표 → 기준점에서 동쪽/남쪽으로 떨어진 거리(m)
function toMeters(points) {
  const lats = points.map((p) => p.latitude);
  const lngs = points.map((p) => p.longitude);
  const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
  const lng0 = (Math.min(...lngs) + Math.max(...lngs)) / 2;
  const cos = Math.cos((lat0 * Math.PI) / 180); // 경도 1도의 거리는 위도에 따라 줄어듦
  return points.map((p, i) => ({
    id: p.item.id,
    number: i + 1,
    title: p.item.title || '제목 없음',
    x: (p.longitude - lng0) * M_PER_DEG * cos,
    y: (lat0 - p.latitude) * M_PER_DEG,
  }));
}

// 모든 핀이 들어오는 배율. 한 곳뿐이면 화면 너비를 약 400m로
function fitView(spots, size) {
  const w = Math.max(...spots.map((s) => s.x)) * 2;
  const h = Math.max(...spots.map((s) => s.y)) * 2;
  const scale = Math.max(
    w / Math.max(size.width - PAD * 2, 50),
    h / Math.max(size.height - PAD_V * 2, 50),
    400 / size.width
  );
  return { x: 0, y: 0, scale: Math.min(scale, MAX_SCALE) };
}

// 화면에서 겹치는 핀은 하나로 묶음 ("3·4"). 확대하면 다시 나뉨
function groupPins(spots, view, size, activeId) {
  const groups = [];
  spots.forEach((s) => {
    const px = size.width / 2 + (s.x - view.x) / view.scale;
    const py = size.height / 2 + (s.y - view.y) / view.scale;
    const near = groups.find((g) => Math.hypot(g.px - px, g.py - py) < PIN * 0.8);
    if (near) near.spots.push(s);
    else groups.push({ px, py, spots: [s] });
  });
  return groups.map((g) => {
    const n = g.spots.length;
    const text = n > 3 ? `${g.spots[0].number} +${n - 1}` : g.spots.map((s) => s.number).join('·');
    const rows = g.spots.slice(0, MAX_ROWS).map((s) => ({ id: s.id, text: s.title }));
    if (n > MAX_ROWS) {
      // 선택한 사진이 가려지는 쪽이면 마지막 줄에 대신 보여줌
      const active = g.spots.findIndex((s) => s.id === activeId);
      if (active >= MAX_ROWS) rows[MAX_ROWS - 1] = { id: activeId, text: g.spots[active].title };
      rows.push({ id: 'more', text: `외 ${n - MAX_ROWS}개` });
    }
    return { ...g, text, rows, width: Math.max(PIN, 16 + text.length * 8) };
  });
}

// 핀과 핀을 잇는 선 (날짜 순서). 화면 밖으로 나가는 부분은 잘라냄
function linkPins(spots, groups, size, legs) {
  const at = new Map();
  groups.forEach((g) => g.spots.forEach((s) => at.set(s.id, g)));
  const links = [];
  for (let i = 1; i < spots.length; i++) {
    const a = at.get(spots[i - 1].id);
    const b = at.get(spots[i].id);
    if (a === b) continue; // 한 핀으로 묶인 사진끼리는 선이 필요 없음
    const dx = b.px - a.px;
    const dy = b.py - a.py;
    let from = 0;
    let to = 1;
    for (const [d, start, max] of [[dx, a.px, size.width], [dy, a.py, size.height]]) {
      if (d === 0) {
        if (start < 0 || start > max) to = -1;
      } else {
        const [t1, t2] = [-start / d, (max - start) / d];
        from = Math.max(from, Math.min(t1, t2));
        to = Math.min(to, Math.max(t1, t2));
      }
    }
    if (from >= to) continue; // 화면에 보이지 않는 선
    links.push({
      id: spots[i].id,
      x: a.px + (dx * (from + to)) / 2, // 보이는 부분의 가운데
      y: a.py + (dy * (from + to)) / 2,
      length: Math.hypot(dx, dy) * (to - from),
      ux: dx / Math.hypot(dx, dy), // 선의 방향
      uy: dy / Math.hypot(dx, dy),
      leg: legs[i - 1],
      angle: `${Math.atan2(dy, dx)}rad`,
    });
  }
  return links;
}

// 글자 폭 어림값 (한글 12px, 영문·숫자 7px)
const textWidth = (text) => [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 255 ? 12 : 7), 0);
const overlap = (a, b) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
};

// 이름 위치: 오른쪽 → 왼쪽 → 아래 → 위 중에서 다른 핀·이름과 가장 덜 겹치는 곳
function placeLabels(groups, size) {
  const taken = groups.map((g) => ({ x: g.px - g.width / 2, y: g.py - PIN / 2, w: g.width, h: PIN }));
  return groups.map((g) => {
    const w = Math.min(150, Math.max(...g.rows.map((row) => textWidth(row.text))) + 14);
    const h = g.rows.length * LABEL_H + 4;
    const gap = 4;
    const boxes = [
      { x: g.px + g.width / 2 + gap, y: g.py - h / 2 },
      { x: g.px - g.width / 2 - gap - w, y: g.py - h / 2 },
      { x: g.px - w / 2, y: g.py + PIN / 2 + gap },
      { x: g.px - w / 2, y: g.py - PIN / 2 - gap - h },
    ].map((b) => ({ ...b, w, h }));
    const screen = { x: 0, y: 0, w: size.width, h: size.height };
    const cost = (b) => w * h - overlap(b, screen) + taken.reduce((sum, t) => sum + overlap(b, t), 0);
    const best = boxes.reduce((a, b) => (cost(b) < cost(a) - 1 ? b : a));
    taken.push(best);
    return best;
  });
}

// 구간 정보(거리·시간·속도) 위치: 선 옆의 빈 자리. 핀·이름과 겹치면 생략 (확대하면 나타남)
function placeLegs(links, groups, labels, size, show) {
  const taken = groups
    .map((g) => ({ x: g.px - g.width / 2, y: g.py - PIN / 2, w: g.width, h: PIN }))
    .concat(labels);
  const out = [];
  links.forEach((l) => {
    const rows = legRows(l.leg, show);
    if (!rows.length) return;
    const w = Math.max(...rows.map(textWidth)) + 10;
    const h = rows.length * LABEL_H;
    const side = 8 + (Math.abs(l.uy) * w + Math.abs(l.ux) * h) / 2; // 선에서 떨어진 거리
    for (const along of [0, -0.2, 0.2, -0.35, 0.35]) {
      for (const dir of [1, -1]) {
        const b = {
          x: l.x + l.ux * l.length * along - l.uy * side * dir - w / 2,
          y: l.y + l.uy * l.length * along + l.ux * side * dir - h / 2,
          w,
          h,
        };
        const inside = b.x >= 0 && b.y >= 0 && b.x + w <= size.width && b.y + h <= size.height;
        if (inside && taken.every((t) => overlap(b, t) < Math.min(w * h, t.w * t.h) * 0.05)) {
          taken.push(b);
          out.push({ ...b, id: l.id, rows });
          return;
        }
      }
    }
  });
  return out;
}

// 축척 막대: 100px 이하가 되는 1·2·5 단위 거리
function scaleStep(scale) {
  const max = scale * 100;
  const unit = 10 ** Math.floor(Math.log10(max));
  return [5, 2, 1].map((n) => n * unit).find((m) => m <= max) ?? unit;
}
const distText = (m) => (m >= 1000 ? `${m / 1000}km` : m >= 1 ? `${m}m` : `${Math.round(m * 100)}cm`);

// 배경 눈금선의 화면 위치
function gridLines(center, length, scale, step) {
  const gap = step / scale;
  const start = (((length / 2 - center / scale) % gap) + gap) % gap;
  const lines = [];
  for (let at = start; at < length; at += gap) lines.push(at);
  return lines;
}

const LEG_ITEMS = [['distance', '거리'], ['time', '시간'], ['speed', '속도']];

// 구간 정보 켜기/끄기 버튼 (색이 채워져 있으면 켜진 상태)
function LegToggle({ label, on, onPress }) {
  return (
    <TouchableOpacity
      style={[styles.distBtn, on && styles.distBtnOn]}
      accessibilityRole="switch"
      accessibilityState={{ checked: on }}
      accessibilityLabel={`구간별 ${label}`}
      onPress={onPress}>
      <Ionicons name={on ? 'eye-outline' : 'eye-off-outline'} size={15} color={on ? '#fff' : '#b45309'} />
      <Text style={[styles.distBtnText, on && { color: '#fff' }]}>{label}</Text>
    </TouchableOpacity>
  );
}

function PhotoPlot({ plotRef, points, legs, activeId, onSelect, full, onToggleFull }) {
  const [size, setSize] = useState(null);
  const [moved, setMoved] = useState(null); // 직접 옮기거나 확대한 보기 (null = 전체 보기)
  const [show, setShow] = useState({ distance: true, time: true, speed: false }); // 구간별로 표시할 항목
  const spots = useMemo(() => toMeters(points), [points]);
  const view = size ? moved ?? fitView(spots, size) : null;
  const latest = useRef(null);
  latest.current = view;

  // 아래 사진을 누르면 그 핀을 가운데로
  useEffect(() => {
    plotRef.current = (id) => {
      const s = spots.find((it) => it.id === id);
      if (s && latest.current) setMoved({ ...latest.current, x: s.x, y: s.y });
    };
  }, [plotRef, spots]);

  // 손가락으로 끌어서 이동
  const pan = useMemo(() => {
    let from = null;
    return PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) + Math.abs(g.dy) > 6,
      onPanResponderGrant: () => {
        from = latest.current;
      },
      onPanResponderMove: (_, g) => {
        if (from) setMoved({ ...from, x: from.x - g.dx * from.scale, y: from.y - g.dy * from.scale });
      },
    });
  }, []);

  const zoom = (times) => {
    const v = latest.current;
    if (!v) return;
    const scale = Math.min(Math.max(v.scale / times, MIN_SCALE), MAX_SCALE);
    // 선택한 핀이 화면에 있으면 그 핀을 중심으로, 아니면 화면 가운데를 중심으로
    const s = spots.find((it) => it.id === activeId);
    const visible =
      s &&
      Math.abs(s.x - v.x) / v.scale < size.width / 2 &&
      Math.abs(s.y - v.y) / v.scale < size.height / 2;
    const c = visible ? s : v;
    setMoved({ x: c.x - ((c.x - v.x) * scale) / v.scale, y: c.y - ((c.y - v.y) * scale) / v.scale, scale });
  };

  const groups = view ? groupPins(spots, view, size, activeId) : [];
  const links = view ? linkPins(spots, groups, size, legs) : [];
  const labels = view ? placeLabels(groups, size) : [];
  const legBoxes = view ? placeLegs(links, groups, labels, size, show) : [];
  const step = view ? scaleStep(view.scale) : 0;

  return (
    <View
      style={styles.plot}
      onLayout={(e) => {
        const { width, height } = e.nativeEvent.layout;
        if (width > 0 && height > 0) setSize({ width, height });
      }}
      {...pan.panHandlers}>
      {view && (
        <>
          {gridLines(view.x, size.width, view.scale, step).map((x) => (
            <View key={`x${x}`} pointerEvents="none" style={[styles.gridV, { left: x }]} />
          ))}
          {gridLines(view.y, size.height, view.scale, step).map((y) => (
            <View key={`y${y}`} pointerEvents="none" style={[styles.gridH, { top: y }]} />
          ))}

          {/* 날짜 순서대로 잇는 선 + 진행 방향 화살표 */}
          {links.map((l) => (
            <View
              key={`l${l.id}`}
              pointerEvents="none"
              style={[
                styles.link,
                { left: l.x - l.length / 2, top: l.y - 7, width: l.length, transform: [{ rotate: l.angle }] },
              ]}>
              <View style={styles.linkLine} />
              {l.length > 50 && <View style={styles.linkArrow} />}
            </View>
          ))}

          {groups.map((g, i) => {
            const b = labels[i];
            return (
              <View
                key={`t${g.spots[0].id}`}
                pointerEvents="none"
                style={[styles.label, { left: b.x, top: b.y, width: b.w, height: b.h }]}>
                {g.rows.map((row) => (
                  <Text
                    key={row.id}
                    numberOfLines={1}
                    allowFontScaling={false}
                    style={[styles.labelText, row.id === activeId && { color: 'tomato' }]}>
                    {row.text}
                  </Text>
                ))}
              </View>
            );
          })}

          {legBoxes.map((d) => (
            <View
              key={`d${d.id}`}
              pointerEvents="none"
              style={[styles.dist, { left: d.x, top: d.y, width: d.w, height: d.h }]}>
              {d.rows.map((row) => (
                <Text key={row} style={styles.distText} numberOfLines={1} allowFontScaling={false}>{row}</Text>
              ))}
            </View>
          ))}

          {groups.map((g) => {
            const at = g.spots.findIndex((s) => s.id === activeId);
            return (
              <TouchableOpacity
                key={g.spots[0].id}
                activeOpacity={0.7}
                accessibilityLabel={`${g.text}번 ${g.spots.map((s) => s.title).join(', ')}`}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                // 여러 장이 묶인 핀은 누를 때마다 다음 사진을 선택
                onPress={() => onSelect(g.spots[(at + 1) % g.spots.length].id)}
                style={[
                  styles.pin,
                  { left: g.px - g.width / 2, top: g.py - PIN / 2, width: g.width },
                  at >= 0 && styles.pinOn,
                ]}>
                <Text style={styles.pinText} allowFontScaling={false}>{g.text}</Text>
              </TouchableOpacity>
            );
          })}

          <Text style={styles.north} pointerEvents="none">↑ 북</Text>
          <View style={styles.scaleBox} pointerEvents="none">
            <View style={[styles.scaleBar, { width: step / view.scale }]} />
            <Text style={styles.scaleText}>{distText(step)}</Text>
          </View>
          {legs.length > 0 && (
            <View style={styles.legBtns} pointerEvents="box-none">
              {LEG_ITEMS.map(([key, label]) => (
                <LegToggle
                  key={key}
                  label={label}
                  on={show[key]}
                  onPress={() => setShow((v) => ({ ...v, [key]: !v[key] }))}
                />
              ))}
            </View>
          )}
          <View style={styles.zoomBox}>
            <TouchableOpacity style={styles.zoomBtn} accessibilityLabel="확대" onPress={() => zoom(2)}>
              <Ionicons name="add" size={22} color="#333" />
            </TouchableOpacity>
            <TouchableOpacity style={styles.zoomBtn} accessibilityLabel="축소" onPress={() => zoom(0.5)}>
              <Ionicons name="remove" size={22} color="#333" />
            </TouchableOpacity>
            <TouchableOpacity style={styles.zoomBtn} accessibilityLabel="전체 보기" onPress={() => setMoved(null)}>
              <Text style={styles.zoomText}>전체</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.zoomBtn, styles.fullBtn]}
              accessibilityLabel={full ? '전체 화면 닫기' : '전체 화면으로 보기'}
              onPress={onToggleFull}>
              <Ionicons name={full ? 'contract-outline' : 'expand-outline'} size={19} color="tomato" />
              <Text style={styles.fullText}>{full ? '닫기' : '크게'}</Text>
            </TouchableOpacity>
          </View>
        </>
      )}
    </View>
  );
}

/* ─────────────────────────────
 * 화면 1: 사진 선택
 * ───────────────────────────── */
function PhotoSelectPanel({ navigation }) {
  const { items, currentProject } = usePhotos();
  const { width } = useWindowDimensions();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState([]); // 선택한 id

  // 프로젝트가 바뀌면 선택 초기화
  const projectId = currentProject?.id;
  useEffect(() => setPicked([]), [projectId]);

  const shown = useMemo(() => sortByDate(searchItems(items, query), 'new'), [items, query]);
  // 다른 화면에서 삭제된 사진은 선택에서 뺌
  const selected = useMemo(
    () => {
      const alive = new Set(items.map((it) => it.id));
      return picked.filter((id) => alive.has(id));
    },
    [picked, items]
  );
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  // "전체 선택" 대상: 지금 보이는(검색된) 사진 중 위치가 있는 것
  const rest = useMemo(
    () => shown.filter((it) => hasPlace(it) && !selectedSet.has(it.id)).map((it) => it.id),
    [shown, selectedSet]
  );
  // "★ 선택" 대상: 지금 보이는 사진 중 즐겨찾기 + 위치가 있는 것
  const favRest = useMemo(() => rest.filter((id) => shown.find((it) => it.id === id)?.favorite), [rest, shown]);

  const toggle = (item) => {
    if (selectedSet.has(item.id)) {
      setPicked(selected.filter((id) => id !== item.id));
    } else if (!hasPlace(item)) {
      notify('알림', '이 사진에는 위치 정보가 없어요.\n수정 화면에서 위치를 입력하면 선택할 수 있어요.');
    } else {
      setPicked([...selected, item.id]);
    }
  };

  const size = Math.floor((width - 4 * 4) / 3);
  const renderItem = ({ item }) => {
    const on = selectedSet.has(item.id);
    const ok = hasPlace(item);
    return (
      <TouchableOpacity
        style={{ width: size, margin: 2 }}
        activeOpacity={0.8}
        accessibilityLabel={`${item.title || '사진'}${on ? ', 선택됨' : ''}`}
        onPress={() => toggle(item)}>
        <View style={[styles.gridPhoto, { height: size }, on && styles.gridPhotoOn]}>
          <ExpoImage
            source={{ uri: item.uri }}
            style={[StyleSheet.absoluteFill, !ok && { opacity: 0.35 }]}
            contentFit="cover"
            recyclingKey={item.id}
          />
          {ok ? (
            <View style={[styles.check, on && styles.checkOn]}>
              {on && <Ionicons name="checkmark" size={16} color="#fff" />}
            </View>
          ) : (
            <Text style={styles.noPlace}>위치 없음</Text>
          )}
          {item.favorite && (
            <View style={styles.favBadge} pointerEvents="none">
              <Ionicons name="star" size={12} color="#f59e0b" />
            </View>
          )}
        </View>
        <Text style={styles.gridTitle} numberOfLines={1}>{item.title}</Text>
        <Text style={styles.gridDate} numberOfLines={1}>{photoDate(item).text}</Text>
      </TouchableOpacity>
    );
  };

  return (
    <View style={{ flex: 1 }}>
      {items.length > 0 && (
        <SearchBar value={query} onChange={setQuery} total={items.length} shown={shown.length} />
      )}
      <FlatList
        data={shown}
        extraData={selected}
        numColumns={3}
        keyExtractor={(it) => it.id}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ padding: 2, flexGrow: 1 }}
        renderItem={renderItem}
        ListHeaderComponent={
          shown.length > 0 ? (
            <Text style={styles.guide}>사진을 선택하면 날짜 순서대로 선으로 이어서 보여줘요.</Text>
          ) : null
        }
        ListEmptyComponent={
          query.trim() ? (
            <NoResult query={query} onClear={() => setQuery('')} />
          ) : (
            <View style={styles.center}>
              <Ionicons name="map-outline" size={48} color="#bbb" />
              <Text style={styles.dim}>아직 등록된 사진이 없어요.</Text>
            </View>
          )
        }
      />
      <View style={styles.bottomBar}>
        <TouchableOpacity
          style={styles.clearBtn}
          disabled={!selected.length}
          onPress={() => setPicked([])}>
          <Text style={[styles.clearText, !selected.length && { color: '#9ca3af' }]}>선택 해제</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.clearBtn}
          disabled={!rest.length}
          onPress={() => setPicked([...selected, ...rest])}>
          <Text style={[styles.clearText, !rest.length && { color: '#9ca3af' }]}>전체 선택</Text>
        </TouchableOpacity>
        {/* 즐겨찾기 사진만 더해서 선택 */}
        <TouchableOpacity
          style={styles.favSelBtn}
          disabled={!favRest.length}
          accessibilityLabel="즐겨찾기 사진 선택"
          onPress={() => setPicked([...selected, ...favRest])}>
          <Ionicons name="star" size={15} color={favRest.length ? '#f59e0b' : '#d1d5db'} />
          <Text style={[styles.clearText, !favRest.length && { color: '#9ca3af' }]}>선택</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.primaryBtn, !selected.length && { backgroundColor: '#9ca3af' }]}
          disabled={!selected.length}
          onPress={() => navigation.navigate('LocMap', { ids: selected })}>
          <Ionicons name="map-outline" size={18} color="#fff" />
          <Text style={styles.primaryText}>위치 보기 ({selected.length})</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

/* ─────────────────────────────
 * 화면 1: [사진 위치 | 이동 기록]
 * ───────────────────────────── */
function LocSelectScreen({ navigation }) {
  const tracker = typeof useTracker === 'function' ? useTracker() : null; // eslint-disable-line react-hooks/rules-of-hooks
  const [mode, setMode] = useState(tracker?.recording ? 'track' : 'photo');
  return (
    <View style={styles.screen}>
      <View style={styles.modeBar}>
        {[
          ['photo', '사진 위치', 'images-outline'],
          ['track', '이동 기록', 'footsteps-outline'],
        ].map(([key, label, icon]) => {
          const on = key === mode;
          return (
            <TouchableOpacity
              key={key}
              style={[styles.modeBtn, on && styles.modeBtnOn]}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              onPress={() => setMode(key)}>
              <Ionicons name={icon} size={15} color={on ? '#fff' : '#555'} />
              <Text style={[styles.modeText, on && { color: '#fff' }]}>{label}</Text>
              {key === 'track' && tracker?.recording && <View style={styles.recDot} />}
            </TouchableOpacity>
          );
        })}
      </View>
      {mode === 'photo' ? <PhotoSelectPanel navigation={navigation} /> : <TrackPanel navigation={navigation} />}
    </View>
  );
}

/* ─────────────────────────────
 * 이동 기록: 시작/종료 + 지난 기록 목록
 * ───────────────────────────── */
const pad2 = (n) => String(n).padStart(2, '0');
const hm = (t) => {
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const dayText = (t) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} (${WEEKDAYS[d.getDay()]})`;
};
const clockText = (ms) => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${pad2(Math.floor(sec / 3600))}:${pad2(Math.floor((sec % 3600) / 60))}:${pad2(sec % 60)}`;
};
const trackDistance = (pts = []) => pts.slice(1).reduce((sum, p, i) => sum + distanceM(pts[i], p), 0);

// 직접 입력 단위
const UNITS = [
  { key: 's', label: '초', sec: 1 },
  { key: 'm', label: '분', sec: 60 },
  { key: 'h', label: '시간', sec: 3600 },
];

// 기록 간격 직접 입력: [ 숫자 ] [초|분|시간] [적용]
function CustomInterval({ value, onApply }) {
  const startUnit = value % 3600 === 0 ? 'h' : value % 60 === 0 ? 'm' : 's';
  const [unit, setUnit] = useState(startUnit);
  const [text, setText] = useState(String(value / UNITS.find((u) => u.key === startUnit).sec));
  const sec = Math.round(Number(text.replace(',', '.')) * UNITS.find((u) => u.key === unit).sec);
  const ok = isValidInterval(sec);
  return (
    <View style={styles.customBox}>
      <View style={styles.customRow}>
        <TextInput
          style={styles.customInput}
          value={text}
          onChangeText={(t) => setText(t.replace(/[^0-9.,]/g, ''))}
          keyboardType="decimal-pad"
          placeholder="숫자"
          maxLength={6}
          accessibilityLabel="기록 간격 숫자"
        />
        {UNITS.map((u) => (
          <TouchableOpacity
            key={u.key}
            style={[styles.chip, u.key === unit && styles.chipOn]}
            onPress={() => setUnit(u.key)}>
            <Text style={[styles.chipText, u.key === unit && { color: '#fff' }]}>{u.label}</Text>
          </TouchableOpacity>
        ))}
        <TouchableOpacity
          style={[styles.applyBtn, !ok && { backgroundColor: '#9ca3af' }]}
          disabled={!ok}
          onPress={() => onApply(sec)}>
          <Text style={styles.primaryText}>적용</Text>
        </TouchableOpacity>
      </View>
      <Text style={[styles.customHint, !ok && text !== '' && { color: '#b45309' }]}>
        {ok
          ? `${intervalLabel(sec)}마다 기록해요.`
          : `${intervalLabel(MIN_INTERVAL)} ~ ${intervalLabel(MAX_INTERVAL)} 사이로 입력해주세요.`}
      </Text>
    </View>
  );
}

function TrackPanel({ navigation }) {
  const tracker = typeof useTracker === 'function' ? useTracker() : null; // eslint-disable-line react-hooks/rules-of-hooks
  const [now, setNow] = useState(Date.now());
  const [starting, setStarting] = useState(false);
  const [customOpen, setCustomOpen] = useState(false); // 간격 직접 입력 칸
  const rec = tracker?.recording;

  // 기록 중에는 1초마다 경과 시간 갱신
  useEffect(() => {
    if (!rec) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [rec]);

  if (!tracker) {
    return (
      <View style={styles.center}>
        <Text style={styles.dim}>Home.js에 TrackerProvider가 없어요. 함께 드린 Home.js로 바꿔주세요.</Text>
      </View>
    );
  }

  const start = async () => {
    setStarting(true);
    try {
      await tracker.start(tracker.interval);
    } catch (e) {
      notify('기록 시작 실패', e?.message ?? String(e));
    } finally {
      setStarting(false);
    }
  };

  const confirmStop = () => {
    const msg = '이동 기록을 종료할까요?';
    if (IS_WEB) {
      if (window.confirm(msg)) tracker.stop();
      return;
    }
    Alert.alert('기록 종료', msg, [
      { text: '계속 기록', style: 'cancel' },
      { text: '종료', style: 'destructive', onPress: () => tracker.stop() },
    ]);
  };

  const confirmDelete = (t) => {
    const msg = `${dayText(t.startedAt)} ${hm(t.startedAt)} 기록을 삭제할까요?\n삭제하면 되돌릴 수 없어요.`;
    const run = () => tracker.deleteTrack(t.id).catch((e) => notify('삭제 실패', e?.message ?? String(e)));
    if (IS_WEB) {
      if (window.confirm(msg)) run();
      return;
    }
    Alert.alert('기록 삭제', msg, [
      { text: '취소', style: 'cancel' },
      { text: '삭제', style: 'destructive', onPress: run },
    ]);
  };

  const past = tracker.tracks.filter((t) => t.id !== rec?.id);

  return (
    <View style={{ flex: 1 }}>
      {/* 기록 카드 */}
      <View style={[styles.recCard, rec && styles.recCardOn]}>
        {rec ? (
          <>
            <View style={styles.recRow}>
              <View style={styles.recDotBig} />
              <Text style={styles.recTitle}>기록 중</Text>
              <Text style={styles.recClock}>{clockText(now - rec.startedAt)}</Text>
            </View>
            <Text style={styles.recInfo}>
              좌표 {rec.points.length}개 · {legText(trackDistance(rec.points))} ·{' '}
              {intervalLabel(rec.interval)}마다
            </Text>
            {!!tracker.error && <Text style={styles.recError}>{tracker.error}</Text>}
            <View style={styles.recBtns}>
              <TouchableOpacity style={styles.stopBtn} onPress={confirmStop}>
                <Ionicons name="stop" size={16} color="#fff" />
                <Text style={styles.primaryText}>기록 종료</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.outlineBtnSm}
                disabled={rec.points.length < 1}
                onPress={() => navigation.navigate('LocMap', { trackId: rec.id })}>
                <Ionicons name="map-outline" size={15} color="#2563eb" />
                <Text style={styles.outlineText}>지금까지 보기</Text>
              </TouchableOpacity>
            </View>
          </>
        ) : (
          <>
            <Text style={styles.recTitle}>이동 기록</Text>
            <Text style={styles.recInfo}>앱이 열려 있는 동안 정한 간격으로 현재 위치를 기록해요.</Text>
            <Text style={styles.recLabel}>기록 간격</Text>
            <View style={styles.chips}>
              {INTERVALS.map((i) => {
                const on = i.sec === tracker.interval && !customOpen;
                return (
                  <TouchableOpacity
                    key={i.sec}
                    style={[styles.chip, on && styles.chipOn]}
                    onPress={() => {
                      setCustomOpen(false);
                      tracker.setInterval(i.sec);
                    }}>
                    <Text style={[styles.chipText, on && { color: '#fff' }]}>{i.label}</Text>
                  </TouchableOpacity>
                );
              })}
              {/* 직접 입력: 목록에 없는 간격이면 그 값을 버튼에 표시 */}
              {(() => {
                const custom = !INTERVALS.some((i) => i.sec === tracker.interval);
                const on = customOpen || custom;
                return (
                  <TouchableOpacity
                    style={[styles.chip, on && styles.chipOn]}
                    onPress={() => setCustomOpen((v) => !v)}>
                    <Text style={[styles.chipText, on && { color: '#fff' }]}>
                      {custom ? `직접: ${intervalLabel(tracker.interval)}` : '직접 입력'}
                    </Text>
                  </TouchableOpacity>
                );
              })()}
            </View>
            {customOpen && (
              <CustomInterval
                value={tracker.interval}
                onApply={(sec) => {
                  tracker.setInterval(sec);
                  setCustomOpen(false);
                }}
              />
            )}
            <TouchableOpacity
              style={styles.awakeRow}
              accessibilityRole="switch"
              accessibilityState={{ checked: tracker.keepAwake }}
              onPress={() => tracker.setKeepAwake(!tracker.keepAwake)}>
              <Ionicons
                name={tracker.keepAwake ? 'checkbox' : 'square-outline'}
                size={20}
                color={tracker.keepAwake ? 'tomato' : '#9ca3af'}
              />
              <Text style={styles.awakeText}>기록 중 화면 켜둠 (배터리 사용 증가)</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.startBtn} disabled={starting} onPress={start}>
              {starting ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <>
                  <Ionicons name="radio-button-on" size={18} color="#fff" />
                  <Text style={styles.primaryText}>기록 시작</Text>
                </>
              )}
            </TouchableOpacity>
          </>
        )}
        <Text style={styles.recNote}>
          화면이 꺼지거나 다른 앱으로 가면 기록이 쉬고, 돌아오면 이어서 기록해요. 위치는 이 휴대폰에만 저장돼요.
        </Text>
      </View>

      {/* 지난 기록 */}
      <FlatList
        data={past}
        keyExtractor={(t) => t.id}
        contentContainerStyle={{ padding: 12, paddingTop: 4, flexGrow: 1 }}
        ListHeaderComponent={past.length ? <Text style={styles.recLabel}>지난 기록</Text> : null}
        ListEmptyComponent={<Text style={[styles.dim, { marginTop: 24 }]}>아직 저장된 이동 기록이 없어요.</Text>}
        renderItem={({ item: t }) => (
          <TouchableOpacity
            style={styles.trackRow}
            activeOpacity={0.7}
            onPress={() => navigation.navigate('LocMap', { trackId: t.id })}
            onLongPress={() => confirmDelete(t)}>
            <View style={{ flex: 1 }}>
              <Text style={styles.trackTitle}>
                {dayText(t.startedAt)} {hm(t.startedAt)}~{hm(t.endedAt ?? t.startedAt)}
              </Text>
              <Text style={styles.trackMeta}>
                {legText(trackDistance(t.points))} · 좌표 {t.points?.length ?? 0}개
                {t.interrupted ? ' · 중간에 끊김' : ''}
              </Text>
            </View>
            <TouchableOpacity hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} onPress={() => confirmDelete(t)}>
              <Ionicons name="trash-outline" size={18} color="#9ca3af" />
            </TouchableOpacity>
            <Ionicons name="chevron-forward" size={18} color="#9ca3af" style={{ marginLeft: 10 }} />
          </TouchableOpacity>
        )}
      />
    </View>
  );
}

/* ─────────────────────────────
 * 화면 2: 선택한 사진의 위치 그림
 * ───────────────────────────── */
function LocMapScreen({ navigation, route }) {
  const { items } = usePhotos();
  const tracker = typeof useTracker === 'function' ? useTracker() : null; // eslint-disable-line react-hooks/rules-of-hooks
  const ids = route.params?.ids;
  const trackId = route.params?.trackId; // 이동 기록 보기
  const track = trackId ? tracker?.tracks.find((t) => t.id === trackId) : null;
  const [found, setFound] = useState(null); // { [id]: 좌표 | null }, null = 찾는 중
  const [done, setDone] = useState(0); // 위치 확인을 마친 사진 수
  const [activeId, setActiveId] = useState(null);
  const [full, setFull] = useState(false); // 전체 화면
  const insets = useSafeAreaInsets();
  const plotRef = useRef(null);
  const listRef = useRef(null);

  const photos = useMemo(
    () => {
      // 이동 기록: 좌표 하나 = 항목 하나 (제목 = 기록 시각)
      if (trackId) {
        return (track?.points ?? []).map((p, i) => ({
          id: `${trackId}_${i}`,
          title: hm(p.t),
          coords: { latitude: p.latitude, longitude: p.longitude },
          takenAt: p.t,
          isTrackPoint: true,
        }));
      }
      const wanted = new Set(ids ?? []);
      // 번호와 선의 순서: 촬영일(없으면 등록일)이 오래된 사진부터
      return sortByDate(items.filter((it) => wanted.has(it.id)), 'old');
    },
    [ids, items, trackId, track]
  );

  useLayoutEffect(() => {
    if (trackId) navigation.setOptions({ title: track ? `이동 기록 ${dayText(track.startedAt)}` : '이동 기록' });
  }, [navigation, trackId, track]);

  // 전체 화면: 위쪽 제목과 하단 메뉴를 숨김 (화면을 나가면 원래대로)
  useLayoutEffect(() => {
    const tabs = navigation.getParent();
    navigation.setOptions({ headerShown: !full });
    tabs?.setOptions({ tabBarStyle: full ? { display: 'none' } : undefined });
    return () => tabs?.setOptions({ tabBarStyle: undefined });
  }, [navigation, full]);

  // Android 뒤로 가기: 전체 화면이면 전체 화면만 닫음
  useFocusEffect(
    useCallback(() => {
      if (IS_WEB || !full) return undefined;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        setFull(false);
        return true;
      });
      return () => sub.remove();
    }, [full])
  );

  // 1) 사진마다 좌표 찾기
  useEffect(() => {
    let alive = true;
    setFound(null);
    setDone(0);
    (async () => {
      const out = {};
      for (const it of photos) {
        out[it.id] = await findCoords(it);
        if (!alive) return;
        if (!savedCoords(it)) setDone(Object.keys(out).length); // 주소 검색은 오래 걸려 진행 상황 표시
      }
      setFound(out);
    })();
    return () => {
      alive = false;
    };
  }, [photos]);

  const points = useMemo(
    () =>
      found ? photos.filter((it) => found[it.id]).map((it) => ({ item: it, ...found[it.id] })) : [],
    [photos, found]
  );
  // 날짜 순서로 이은 구간별 거리·시간·속도와 합계
  const legs = useMemo(() => points.slice(1).map((p, i) => legBetween(points[i], p)), [points]);
  const total = legs.reduce((sum, l) => sum + l.distance, 0);
  const time = totalTime(points);
  const speed = averageSpeed(total, time.ms);
  const speedPart = speed != null ? ` (속도: ${speedText(speed)})` : '';

  // [프롬프트 1] [프롬프트 2] 버튼: AI 앱에 붙여넣을 요청문을 클립보드에 복사
  const copyPrompt = async (step) => {
    try {
      if (step === 1) {
        await copyText(buildMapPrompt(points));
        notify(
          '프롬프트 1 복사됨',
          `${points.length}곳의 좌표를 담았어요.\nAI 앱에 붙여넣으면 핀만 찍힌 지도 PNG를 만들어 줘요.\n받은 PNG를 첨부하고 프롬프트 2를 붙여넣으세요.\n(사진 위치가 그 서비스로 전달돼요.)`
        );
      } else {
        await copyText(buildImagePrompt(points.length, total, time, speed));
        notify('프롬프트 2 복사됨', '프롬프트 1로 받은 지도 PNG를 AI 앱에 첨부하고 함께 붙여넣으세요.\n핀을 연결하고 총 거리·시간·속도를 표시한 PNG를 만들어 줘요.');
      }
    } catch (e) {
      notify('복사 실패', e?.message ?? String(e));
    }
  };

  const missing = found ? photos.filter((it) => !found[it.id]) : [];

  // 핀을 누르면 아래 목록에서 해당 사진을 강조
  const selectPin = (id) => {
    setActiveId(id);
    const index = points.findIndex((p) => p.item.id === id);
    if (index >= 0) listRef.current?.scrollToIndex({ index, viewPosition: 0.5 });
  };

  // 사진을 누르면 그 핀을 가운데로 이동
  const focus = (p) => {
    setActiveId(p.item.id);
    plotRef.current?.(p.item.id);
  };

  let summary;
  if (!found) summary = `사진 위치를 찾는 중… (${done}/${photos.length})`;
  else if (!points.length) summary = '표시할 위치가 없어요.';
  else {
    const index = points.findIndex((p) => p.item.id === activeId);
    const p = points[index];
    summary = p
      ? `${index + 1}. ${p.item.title || '제목 없음'} (${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)})`
      : trackId
        ? `좌표 ${points.length}개 · 시간 순서로 연결`
        : `사진 ${points.length}장 · 날짜 순서로 연결`;
  }

  if (!photos.length) {
    return (
      <View style={[styles.screen, styles.center]}>
        <Text style={styles.dim}>
          {trackId ? '이 기록에는 아직 좌표가 없어요.' : '선택한 사진이 현재 프로젝트에 없어요.'}
        </Text>
        <TouchableOpacity style={styles.outlineBtn} onPress={() => navigation.navigate('LocSelect')}>
          <Text style={styles.outlineText}>{trackId ? '돌아가기' : '사진 다시 선택'}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View
        style={[
          { flex: 1 },
          full && { paddingTop: insets.top, paddingBottom: insets.bottom, backgroundColor: '#fbfaf6' },
        ]}>
        {/* 전체 화면에서는 아래 목록 대신 합계와 선택한 사진을 위쪽에 두 줄로 표시 */}
        {full && (
          <View style={styles.fullInfo}>
            <Text style={styles.fullTotal} numberOfLines={1}>
              {legs.length > 0 ? `총 거리 ${legText(total)} · 총 시간 ${time.text}${speedPart}` : ' '}
            </Text>
            <Text style={styles.fullActive} numberOfLines={1}>{summary}</Text>
          </View>
        )}
        {points.length > 0 ? (
          <PhotoPlot
            key={points.map((p) => p.item.id).join()}
            plotRef={plotRef}
            points={points}
            legs={legs}
            activeId={activeId}
            onSelect={selectPin}
            full={full}
            onToggleFull={() => setFull((v) => !v)}
          />
        ) : (
          <View style={styles.center}>{!found && <ActivityIndicator />}</View>
        )}
      </View>

      {/* 사진 목록: 사진을 누르면 핀이 가운데로 이동, "지도 앱"을 누르면 휴대폰 지도 앱으로 열기 */}
      {!full && (
        <View style={styles.panel}>
          {legs.length > 0 && (
            <View style={styles.totalRow}>
              <Text style={styles.total}>총 거리 {legText(total)}</Text>
              <Text style={styles.total}>총 시간 {time.text}{speedPart}</Text>
            </View>
          )}
          {legs.length > 0 && time.skipped > 0 && (
            <Text style={styles.totalNote}>촬영 시각이 없는 {time.skipped}장은 총 시간에서 제외했어요.</Text>
          )}
          <View style={styles.summaryRow}>
            <Text style={styles.summary}>{summary}</Text>
          </View>
          {points.length > 0 && (
            <View style={styles.aiRow}>
              <Text style={styles.aiLabel}>AI 프롬프트 복사</Text>
              <TouchableOpacity
                style={styles.aiBtn}
                accessibilityLabel="프롬프트 1 복사, 지도에 핀만 표시한 PNG"
                onPress={() => copyPrompt(1)}>
                <Ionicons name="copy-outline" size={14} color="#7c3aed" />
                <Text style={styles.aiBtnText}>1 · 핀 지도</Text>
              </TouchableOpacity>
              <Ionicons name="arrow-forward" size={14} color="#a78bfa" />
              <TouchableOpacity
                style={styles.aiBtn}
                accessibilityLabel="프롬프트 2 복사, 이미지에 연결선과 합계 표시"
                onPress={() => copyPrompt(2)}>
                <Ionicons name="copy-outline" size={14} color="#7c3aed" />
                <Text style={styles.aiBtnText}>2 · 연결</Text>
              </TouchableOpacity>
            </View>
          )}
          {missing.length > 0 && (
            <Text style={styles.warn} numberOfLines={2}>
              위치를 찾지 못해 제외 ({missing.length}장): {missing.map((it) => it.title || '제목 없음').join(', ')}
            </Text>
          )}
          <FlatList
            ref={listRef}
            horizontal
            // 전체 화면을 닫고 돌아왔을 때 선택한 사진이 보이게
            initialScrollIndex={Math.max(points.findIndex((p) => p.item.id === activeId), 0)}
            data={points}
            extraData={activeId}
            keyExtractor={(p) => p.item.id}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ paddingHorizontal: 12 }}
            getItemLayout={(_, index) => ({ length: CARD_W + 8, offset: 12 + (CARD_W + 8) * index, index })}
            renderItem={({ item: p, index }) => (
              <TouchableOpacity
                style={[styles.photoCard, p.item.id === activeId && { borderColor: 'tomato' }]}
                activeOpacity={0.8}
                onPress={() => focus(p)}>
                {p.item.isTrackPoint ? (
                  <View style={[styles.photoThumb, styles.timeThumb]}>
                    <Ionicons name="time-outline" size={18} color="#b45309" />
                    <Text style={styles.timeThumbText}>{p.item.title}</Text>
                  </View>
                ) : (
                  <ExpoImage source={{ uri: p.item.uri }} style={styles.photoThumb} contentFit="cover" />
                )}
                <View style={styles.photoNo}>
                  <Text style={styles.checkText}>{index + 1}</Text>
                </View>
                <Text style={styles.gridTitle} numberOfLines={1}>{p.item.title}</Text>
                <Text style={[styles.gridDate, { marginBottom: 0 }]} numberOfLines={1}>{photoDate(p.item).text}</Text>
                <TouchableOpacity
                  style={styles.appBtn}
                  accessibilityLabel={`${p.item.title || '사진'} 지도 앱에서 열기`}
                  onPress={() =>
                    openMap({ ...p.item, coords: { latitude: p.latitude, longitude: p.longitude } })
                  }>
                  <Ionicons name="navigate-outline" size={13} color="#2563eb" />
                  <Text style={styles.appBtnText}>지도 앱</Text>
                </TouchableOpacity>
              </TouchableOpacity>
            )}
          />
        </View>
      )}
    </View>
  );
}

/* ─────────────────────────────
 * 위치보기 탭의 화면 구성 → Home.js의 Tab.Screen에 연결
 * ───────────────────────────── */
const Stack = createStackNavigator();

export default function LocCheck() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="LocSelect" component={LocSelectScreen} options={{ title: '위치보기' }} />
      <Stack.Screen
        name="LocMap"
        component={LocMapScreen}
        // 그림을 옆으로 끌 때 뒤로 가기가 되지 않게 함
        options={{ title: '사진 위치', gestureEnabled: false }}
      />
    </Stack.Navigator>
  );
}

/* ─────────────────────────────
 * 스타일
 * ───────────────────────────── */
const CARD_W = 104;
const styles = StyleSheet.create({
  // [사진 위치 | 이동 기록]
  modeBar: { flexDirection: 'row', gap: 6, padding: 8, backgroundColor: '#fff' },
  modeBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: '#eef0f3',
  },
  modeBtnOn: { backgroundColor: 'tomato' },
  modeText: { fontSize: 14, fontWeight: '700', color: '#555' },
  recDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#dc2626', borderWidth: 1, borderColor: '#fff' },
  // 이동 기록
  recCard: {
    margin: 12,
    padding: 14,
    borderRadius: 12,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#e5e7eb',
  },
  recCardOn: { borderColor: '#fca5a5', backgroundColor: '#fff7f7' },
  recRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  recDotBig: { width: 12, height: 12, borderRadius: 6, backgroundColor: '#dc2626' },
  recTitle: { fontSize: 17, fontWeight: '800', color: '#111' },
  recClock: { marginLeft: 'auto', fontSize: 22, fontWeight: '800', color: '#dc2626', fontVariant: ['tabular-nums'] },
  recInfo: { marginTop: 6, fontSize: 13, color: '#4b5563' },
  recError: { marginTop: 6, fontSize: 12, color: '#b45309' },
  recLabel: { marginTop: 12, marginBottom: 6, fontSize: 13, fontWeight: '700', color: '#374151' },
  recNote: { marginTop: 10, fontSize: 11, color: '#9ca3af', lineHeight: 16 },
  recBtns: { flexDirection: 'row', gap: 8, marginTop: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 16, backgroundColor: '#eef0f3' },
  chipOn: { backgroundColor: 'tomato' },
  chipText: { fontSize: 13, fontWeight: '700', color: '#555' },
  customBox: { marginTop: 10, padding: 10, borderRadius: 10, backgroundColor: '#f6f7f9' },
  customRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  customInput: {
    width: 70,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#d1d5db',
    backgroundColor: '#fff',
    fontSize: 15,
    textAlign: 'right',
  },
  applyBtn: { marginLeft: 'auto', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: 'tomato' },
  customHint: { marginTop: 6, fontSize: 12, color: '#4b5563' },
  awakeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 12 },
  awakeText: { fontSize: 13, color: '#374151' },
  startBtn: {
    marginTop: 14,
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 13,
    borderRadius: 10,
    backgroundColor: '#dc2626',
  },
  stopBtn: {
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: '#374151',
  },
  outlineBtnSm: {
    flexDirection: 'row',
    gap: 4,
    alignItems: 'center',
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#2563eb',
  },
  trackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    marginBottom: 8,
    borderRadius: 10,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#eef0f3',
  },
  trackTitle: { fontSize: 15, fontWeight: '700', color: '#111' },
  trackMeta: { marginTop: 3, fontSize: 12, color: '#6b7280' },
  timeThumb: { alignItems: 'center', justifyContent: 'center', gap: 2, backgroundColor: '#fef3c7' },
  timeThumbText: { fontSize: 14, fontWeight: '800', color: '#92400e' },
  screen: { flex: 1, backgroundColor: '#f6f7f9' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 },
  dim: { color: '#666', marginTop: 8, textAlign: 'center' },
  // 사진 선택
  guide: { color: '#555', fontSize: 13, paddingHorizontal: 10, paddingVertical: 8 },
  gridPhoto: {
    borderRadius: 8,
    overflow: 'hidden',
    backgroundColor: '#e5e7eb',
    borderWidth: 3,
    borderColor: 'transparent',
  },
  gridPhotoOn: { borderColor: 'tomato' },
  gridTitle: { fontSize: 12, fontWeight: '600', color: '#111', marginTop: 4, paddingHorizontal: 2 },
  gridDate: { fontSize: 11, color: '#6b7280', marginBottom: 4, paddingHorizontal: 2 },
  check: {
    position: 'absolute',
    top: 5,
    right: 5,
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 2,
    borderColor: '#fff',
    backgroundColor: 'rgba(0,0,0,0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkOn: { backgroundColor: 'tomato' },
  checkText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  noPlace: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    textAlign: 'center',
    fontSize: 11,
    color: '#fff',
    paddingVertical: 3,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    backgroundColor: '#fff',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#d1d5db',
  },
  clearBtn: { paddingHorizontal: 6, paddingVertical: 12 },
  favSelBtn: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 6, paddingVertical: 12 },
  favBadge: {
    position: 'absolute',
    left: 5,
    top: 5,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.9)',
  },
  clearText: { color: '#444', fontWeight: '600' },
  primaryBtn: {
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 13,
    borderRadius: 10,
    backgroundColor: 'tomato',
  },
  primaryText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  outlineBtn: {
    marginTop: 12,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2563eb',
  },
  outlineText: { color: '#2563eb', fontSize: 13, fontWeight: '600' },
  // 지도
  plot: { flex: 1, overflow: 'hidden', backgroundColor: '#fbfaf6' },
  gridV: { position: 'absolute', top: 0, bottom: 0, width: 1, backgroundColor: '#e7e4da' },
  gridH: { position: 'absolute', left: 0, right: 0, height: 1, backgroundColor: '#e7e4da' },
  pin: {
    position: 'absolute',
    height: PIN,
    borderRadius: PIN / 2,
    borderWidth: 2,
    borderColor: '#fff',
    backgroundColor: '#2563eb',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 3,
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
  pinOn: { backgroundColor: 'tomato' },
  pinText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  label: {
    position: 'absolute',
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 5,
    backgroundColor: 'rgba(255,255,255,0.88)',
  },
  labelText: { height: LABEL_H, lineHeight: LABEL_H, fontSize: 12, fontWeight: '600', color: '#111' },
  link: { position: 'absolute', height: 14, alignItems: 'center', justifyContent: 'center' },
  linkLine: { position: 'absolute', left: 0, right: 0, top: 6, height: 2.5, backgroundColor: '#f59e0b' },
  linkArrow: {
    width: 0,
    height: 0,
    borderTopWidth: 6,
    borderBottomWidth: 6,
    borderLeftWidth: 10,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: '#d97706',
  },
  dist: { position: 'absolute', alignItems: 'center', borderRadius: 4, backgroundColor: '#fef3c7' },
  distText: { lineHeight: LABEL_H, fontSize: 11, fontWeight: '700', color: '#92400e' },
  legBtns: { position: 'absolute', right: 10, bottom: 10, flexDirection: 'row', gap: 6 },
  distBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#b45309',
    backgroundColor: '#fff',
  },
  distBtnOn: { backgroundColor: '#b45309' },
  distBtnText: { color: '#b45309', fontSize: 13, fontWeight: '700' },
  aiRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, marginBottom: 8 },
  aiLabel: { flex: 1, fontSize: 12, fontWeight: '600', color: '#6b7280' },
  aiBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#7c3aed',
    backgroundColor: '#f5f3ff',
  },
  aiBtnText: { color: '#7c3aed', fontSize: 12, fontWeight: '700' },
  totalRow: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 16, paddingHorizontal: 12 },
  total: { fontSize: 16, fontWeight: '800', color: '#b45309' },
  totalNote: { fontSize: 12, color: '#6b7280', paddingHorizontal: 12, marginTop: 2 },
  fullBtn: { height: 50, borderTopWidth: 1, borderTopColor: '#e5e7eb' },
  fullText: { fontSize: 11, fontWeight: '700', color: 'tomato', marginTop: 1 },
  fullInfo: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    gap: 2,
    backgroundColor: '#fff',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#d1d5db',
  },
  fullTotal: { fontSize: 15, fontWeight: '800', color: '#b45309' },
  fullActive: { fontSize: 12, fontWeight: '600', color: '#374151' },
  north: { position: 'absolute', left: 12, top: 10, fontSize: 13, fontWeight: '700', color: '#6b7280' },
  scaleBox: { position: 'absolute', left: 12, bottom: 10 },
  scaleBar: { height: 6, borderWidth: 2, borderTopWidth: 0, borderColor: '#6b7280' },
  scaleText: { fontSize: 11, color: '#6b7280', marginTop: 2 },
  zoomBox: {
    position: 'absolute',
    right: 10,
    top: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#d1d5db',
    backgroundColor: '#fff',
    elevation: 4,
  },
  zoomBtn: { width: 42, height: 40, alignItems: 'center', justifyContent: 'center' },
  zoomText: { fontSize: 13, fontWeight: '700', color: '#333' },
  panel: { backgroundColor: '#fff', paddingVertical: 10 },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 32,
    paddingHorizontal: 12,
    marginBottom: 8,
  },
  summary: { flex: 1, fontSize: 13, fontWeight: '600', color: '#374151' },
  appBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    marginTop: 5,
    paddingVertical: 7,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#2563eb',
  },
  appBtnText: { color: '#2563eb', fontSize: 12, fontWeight: '600' },
  warn: { color: '#b45309', fontSize: 12, paddingHorizontal: 12, marginBottom: 8 },
  photoCard: {
    width: CARD_W,
    marginRight: 8,
    padding: 4,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#e5e7eb',
    backgroundColor: '#fff',
  },
  photoThumb: { width: '100%', height: 68, borderRadius: 6, backgroundColor: '#eee' },
  photoNo: {
    position: 'absolute',
    top: 8,
    left: 8,
    minWidth: 22,
    height: 22,
    paddingHorizontal: 5,
    borderRadius: 11,
    backgroundColor: 'tomato',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
