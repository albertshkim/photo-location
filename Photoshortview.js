/* ─────────────────────────────
 * Photoshortview.js — 보기 (사진만 작게, 한 줄에 1~5장, 기본 3장)
 * ─────────────────────────────
 * - 상단 검색창: 제목·설명·위치 + 날짜로 검색 (Datesearch.js의 searchItems, Home과 공용)
 *   예) 2026 / 2026.11 / 2026.11.13 / 2026년 11월 / "2026.11 역삼동"
 *   날짜는 찍은 날짜, 없으면 저장된 날짜 기준
 * - 상단 헤더: 프로젝트 이름 ──── [★] [ − 3장 + ]
 *   [★]: 즐겨찾기 사진만 보기 (마지막 상태를 저장해 다음 실행 때도 유지)
 * - 즐겨찾기 사진은 왼쪽 아래에 ★ 표시. 선택 모드의 [★]로 여러 장을 한 번에 추가/해제
 * - 하단 가운데 [보기 토글]: 누를 때마다 전체 → 지역 → 위치 → 월 → 날짜 → 년 → 전체 …
 *   마지막으로 고른 보기를 저장해 두고, 앱을 다시 실행해도 그대로 사용
 *   [전체]: 사진만 격자로
 *   [지역]: 주소에서 나라 다음의 도시별로 묶어서
 *     🏙 이스탄불 (12)      🏙 강릉시 (5)
 *     (한국 주소는 도를 건너뛰고 시·군 기준: "강원특별자치도 강릉시 …" → 강릉시)
 *   [위치]: 위치(번지 제외)별로 묶어서
 *     📍 서울특별시 강남구 역삼동 (3)
 *     [사진][사진][사진]
 *   [월]: 2026년 11월 (12)   [날짜]: 2026.11.13 (금) (3)   [년]: 2026년 (40)
 *     찍은 날짜, 없으면 저장된 날짜 기준. 날짜가 없으면 "날짜 없음"으로 맨 아래
 * - 하단 왼쪽 [↓/↑] 아이콘: 최신순 ⇄ 오래된순 (찍은 날짜, 없으면 저장된 날짜 기준)
 * - 사진을 누르면 슬라이드 쇼 (SlideShow.js, Home과 공용)
 *   좌우로 밀어서 넘기기 · 반투명 [수정] [확대] 버튼
 *   지금 화면에 보이는 순서대로 넘어감 (묶음 보기면 묶음 순서)
 * - 사진을 길게 누르면 선택 모드 → 눌러서 여러 장 선택 → 하단 [복사] 또는 [삭제]
 *   [복사]: 다른 프로젝트를 골라 선택한 사진을 복사 (원본은 그대로)
 *   지금 화면에 보이는(검색된) 사진만 선택·삭제됨. 선택을 모두 풀거나 [취소]·뒤로 가기로 종료
 * - 상단 제목 옆 [ − 3장 + ] 으로 한 줄에 보여줄 사진 수 조정
 *   → 마지막으로 고른 장수를 저장해 두고, 앱을 다시 실행해도 그대로 사용
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Modal,
  ScrollView,
  BackHandler,
  StyleSheet,
  useWindowDimensions,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { Image as ExpoImage } from 'expo-image';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { IS_WEB, usePhotos } from './App';
// 프로젝트 복사: 다른 프로젝트의 사진 목록을 직접 읽고 씀 (PhotoEdit.js와 같은 방식)
import { loadItems, saveItems, typeIcon } from './storage';
// PhotoEdit.js와 같은 경로 (SDK 54 이상이면 두 파일 모두 'expo-file-system/legacy'로)
import * as FileSystem from 'expo-file-system';
import { SearchBar, NoResult } from './Search';
import { sortByDate, searchItems } from './Datesearch'; // 날짜순 정렬 + 날짜 포함 검색 (Home.js와 같은 기준)
import SlideShow from './Slideshow'; // 사진 슬라이드 쇼 (Home.js와 공용)

// 한 줄에 보여줄 사진 수: 1~7장, 처음 실행 시 3장 (이후에는 마지막으로 고른 장수)
const MIN_COLUMNS = 1;
const MAX_COLUMNS = 7;
const DEFAULT_COLUMNS = 3;
const COLUMNS_KEY = 'photoshortview.columns'; // 저장 키
const GAP = 4; // 사진 사이 간격
const PAD = 12; // 화면 좌우 여백
const NO_LOCATION = '위치 정보 없음';
const NO_DATE = '날짜 없음';
const VIEW_MODE_KEY = 'photoshortview.viewMode'; // 마지막 보기 저장 키
const FAV_ONLY_KEY = 'photoshortview.favOnly'; // 즐겨찾기만 보기 저장 키
const STAR_COLOR = '#f59e0b';

/* ─────────────────────────────
 * 한 줄 사진 수: 저장된 값 불러오기 / 바꿀 때 저장
 * ───────────────────────────── */
function useSavedColumns() {
  const [columns, setColumns] = useState(DEFAULT_COLUMNS);

  // 처음 열 때 저장된 장수 불러오기
  useEffect(() => {
    let alive = true;
    AsyncStorage.getItem(COLUMNS_KEY)
      .then((v) => {
        const n = Number(v);
        if (alive && Number.isInteger(n) && n >= MIN_COLUMNS && n <= MAX_COLUMNS) setColumns(n);
      })
      .catch(() => {}); // 못 읽으면 기본 3장
    return () => {
      alive = false;
    };
  }, []);

  const change = (n) => {
    setColumns(n);
    AsyncStorage.setItem(COLUMNS_KEY, String(n)).catch(() => {});
  };
  return [columns, change];
}

/* ─────────────────────────────
 * 보기 방식: 저장된 값 불러오기 / 바꿀 때 저장 (다음 실행 때도 마지막 보기로 열림)
 * ───────────────────────────── */
function useSavedViewMode() {
  const [mode, setMode] = useState('all');
  useEffect(() => {
    let alive = true;
    AsyncStorage.getItem(VIEW_MODE_KEY)
      .then((v) => {
        if (alive && VIEW_MODES.some((m) => m.key === v)) setMode(v);
      })
      .catch(() => {}); // 못 읽으면 전체
    return () => {
      alive = false;
    };
  }, []);
  const change = (next) => {
    setMode(next);
    AsyncStorage.setItem(VIEW_MODE_KEY, next).catch(() => {});
  };
  return [mode, change];
}

// 즐겨찾기만 보기: 저장된 값 불러오기 / 바꿀 때 저장
function useSavedFavOnly() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true;
    AsyncStorage.getItem(FAV_ONLY_KEY)
      .then((v) => alive && setOn(v === '1'))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const change = (next) => {
    setOn(next);
    AsyncStorage.setItem(FAV_ONLY_KEY, next ? '1' : '0').catch(() => {});
  };
  return [on, change];
}

/* ─────────────────────────────
 * 사진 날짜 → 년 / 월 / 날짜 묶음 이름 (찍은 날짜, 없으면 저장된 날짜)
 * ───────────────────────────── */
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const pad2 = (n) => String(n).padStart(2, '0');
function itemDate(it) {
  const t = [it?.takenAt, it?.createdAt].find((v) => Number.isFinite(v) && v > 0);
  return t ? new Date(t) : null;
}
const yearGroup = (it) => {
  const d = itemDate(it);
  return d ? `${d.getFullYear()}년` : NO_DATE;
};
const monthGroup = (it) => {
  const d = itemDate(it);
  return d ? `${d.getFullYear()}년 ${d.getMonth() + 1}월` : NO_DATE;
};
const dayGroup = (it) => {
  const d = itemDate(it);
  return d
    ? `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())} (${WEEKDAYS[d.getDay()]})`
    : NO_DATE;
};

/* ─────────────────────────────
 * 위치 → 묶음 이름 (마지막 번지 생략)
 * 예) "서울특별시 강남구 역삼동 123-45"        → "서울특별시 강남구 역삼동"
 *     "서울 강남구 테헤란로 152 (역삼동)"      → "서울 강남구 테헤란로"
 *     "152, 테헤란로, 역삼동, 강남구, 서울, 06236, 대한민국" → "서울 강남구 역삼동 테헤란로"
 *     좌표만 있거나 비어 있으면 → "위치 정보 없음"
 * ───────────────────────────── */
const isNumberPart = (t) => /^(산\s?)?\d+(-\d+)?(번지)?$/.test(t); // 123, 123-45, 산12-3, 12번지
const isCoordPart = (t) => /^-?\d+(\.\d+)?$/.test(t);

export function locationGroup(location) {
  if (!location || !location.trim()) return NO_LOCATION;
  let text = location.replace(/\([^)]*\)/g, ' ').replace(/📍/g, ' ').trim(); // 괄호(건물명) 제거
  let parts;
  if (text.includes(',')) {
    // OpenStreetMap 형식: 작은 단위 → 큰 단위 (번지·우편번호·국가 제외 후 뒤집기)
    parts = text
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t && !isNumberPart(t) && !isCoordPart(t) && !/^\d{5}$/.test(t) && t !== '대한민국')
      .reverse();
  } else {
    parts = text.split(/\s+/).filter((t) => t && t !== '대한민국');
    // 뒤쪽의 번지(숫자) 부분만 제거
    while (parts.length && isNumberPart(parts[parts.length - 1])) parts.pop();
  }
  const name = parts.join(' ').trim();
  return name || NO_LOCATION;
}

// 나라 이름 (주소 맨 앞/맨 뒤에 붙는 경우 제거)
const COUNTRIES = [
  '대한민국', '한국', 'South Korea', 'Republic of Korea', 'Korea',
  '튀르키예', '터키', 'Türkiye', 'Turkey', '일본', 'Japan', '日本', '중국', 'China', '中国',
  '미국', '미합중국', 'United States of America', 'United States', 'USA', '대만', 'Taiwan',
  '홍콩', 'Hong Kong', '베트남', 'Vietnam', 'Việt Nam', '태국', 'Thailand', '필리핀', 'Philippines',
  '싱가포르', 'Singapore', '말레이시아', 'Malaysia', '인도네시아', 'Indonesia', '인도', 'India',
  '몽골', 'Mongolia', '호주', 'Australia', '뉴질랜드', 'New Zealand', '캐나다', 'Canada',
  '멕시코', 'Mexico', '영국', 'United Kingdom', 'UK', '프랑스', 'France', '독일', 'Germany',
  'Deutschland', '이탈리아', 'Italy', 'Italia', '스페인', 'Spain', 'España', '포르투갈', 'Portugal',
  '네덜란드', 'Netherlands', '스위스', 'Switzerland', '오스트리아', 'Austria', '체코', 'Czechia',
  '헝가리', 'Hungary', '그리스', 'Greece', '러시아', 'Russia', '이집트', 'Egypt',
  '아랍에미리트', 'United Arab Emirates', 'UAE',
].sort((a, b) => b.length - a.length); // 긴 이름부터 비교 (United States of America → United States)
const KOREA = new Set(['대한민국', '한국', 'South Korea', 'Republic of Korea', 'Korea']);
const isCountry = (t) => COUNTRIES.some((c) => c.toLowerCase() === t.toLowerCase());

// 한국 주소의 도(道) → 건너뛰고 그 다음 시·군을 지역으로 사용
const KR_PROVINCE_SHORT = ['경기', '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주'];
const isKrProvince = (t) => (/도$/.test(t) && /[가-힣]/.test(t)) || KR_PROVINCE_SHORT.includes(t);
// 줄임말 → 정식 이름 (같은 도시가 두 묶음으로 나뉘지 않게)
const KR_CITY_FULL = {
  서울: '서울특별시', 서울시: '서울특별시', 부산: '부산광역시', 부산시: '부산광역시',
  대구: '대구광역시', 대구시: '대구광역시', 인천: '인천광역시', 인천시: '인천광역시',
  광주: '광주광역시', 대전: '대전광역시', 대전시: '대전광역시', 울산: '울산광역시', 울산시: '울산광역시',
  세종: '세종특별자치시', 세종시: '세종특별자치시',
};
// 도시보다 큰 권역 이름 (OpenStreetMap 주소에 끼어 있음, 예: "마르마라 지역", "Marmara Bölgesi")
const isAreaPart = (t) => /(지역|지방|Bölgesi|Region|Province|Prefecture)$/i.test(t);

/* ─────────────────────────────
 * 위치 → 지역(도시) 이름: 주소에서 나라 다음의 도시
 * 예) "튀르키예 이스탄불 파티흐 …"                 → "이스탄불"
 *     "대한민국 강릉시 무교동 12"                  → "강릉시"
 *     "강원특별자치도 강릉시 교동 123"             → "강릉시"   (한국의 도는 건너뜀)
 *     "서울특별시 강남구 역삼동 123-45"            → "서울특별시"
 *     "152, 테헤란로, 역삼동, 강남구, 서울, 06236, 대한민국" → "서울특별시"
 *     "Fatih, İstanbul, Marmara Bölgesi, 34000, Türkiye"   → "İstanbul"
 *     좌표만 있거나 비어 있으면 → "위치 정보 없음"
 * ───────────────────────────── */
export function regionGroup(location) {
  if (!location || !location.trim()) return NO_LOCATION;
  const text = location.replace(/\([^)]*\)/g, ' ').replace(/📍/g, ' ').replace(/\s+/g, ' ').trim();
  let country = null;
  let parts;

  if (text.includes(',')) {
    // OpenStreetMap 형식: 작은 단위 → 큰 단위 → 뒤집어서 큰 단위부터
    parts = text.split(',').map((t) => t.trim()).filter(Boolean).reverse();
  } else {
    // "나라 도시 구 …" 형식: 앞이나 뒤에 붙은 나라 이름 떼기 (두 단어 나라 이름도 처리)
    let rest = text;
    for (const c of COUNTRIES) {
      const lc = c.toLowerCase();
      if (rest.toLowerCase().startsWith(lc + ' ') || rest.toLowerCase() === lc) {
        country = c;
        rest = rest.slice(c.length).trim();
        break;
      }
      if (rest.toLowerCase().endsWith(' ' + lc)) {
        country = c;
        rest = rest.slice(0, -c.length).trim();
        break;
      }
    }
    parts = rest.split(' ');
  }

  // 번지·우편번호·좌표·나라·권역 이름 제외
  parts = parts.filter((t) => {
    if (!t || isNumberPart(t) || isCoordPart(t) || /^\d{5,6}$/.test(t)) return false;
    if (isCountry(t)) {
      country = country ?? t;
      return false;
    }
    return !isAreaPart(t);
  });
  if (!parts.length) return NO_LOCATION;

  // 한국 주소(나라가 한국이거나 나라 이름이 없는 한글 주소): 도는 건너뛰고, 줄임말은 정식 이름으로
  const korean = country ? KOREA.has(country) : /[가-힣]/.test(parts[0]);
  if (korean) {
    while (parts.length > 1 && isKrProvince(parts[0])) parts.shift();
    return KR_CITY_FULL[parts[0]] ?? parts[0];
  }
  return parts[0];
}

// 정렬된 사진 → 묶음 [{ title, data: [...] }]  (keyOf: 사진 → 묶음 이름)
// 묶음 순서 = 정렬 순서에서 먼저 나온 묶음이 위 ("위치 정보 없음"·"날짜 없음"은 맨 아래)
function groupBy(list, keyOf) {
  const map = new Map();
  list.forEach((it) => {
    const key = keyOf(it);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(it);
  });
  const groups = [...map.entries()].map(([title, data]) => ({ title, data }));
  const last = (g) => g.title === NO_LOCATION || g.title === NO_DATE;
  return groups.sort((a, b) => last(a) - last(b));
}

// 보기 방식: 전체 → 지역 → 위치 → 월 → 날짜 → 년 → 전체 … 순서로 돌아감
// keyOf: 사진 → 묶음 이름, groupIcon: 묶음 제목 앞 아이콘
const VIEW_MODES = [
  { key: 'all', label: '전체', icon: 'grid-outline' },
  { key: 'region', label: '지역', icon: 'business-outline', groupIcon: 'business', keyOf: (it) => regionGroup(it.location) },
  { key: 'location', label: '위치', icon: 'location-outline', groupIcon: 'location', keyOf: (it) => locationGroup(it.location) },
  { key: 'month', label: '월', icon: 'calendar-outline', groupIcon: 'calendar', keyOf: monthGroup },
  { key: 'day', label: '날짜', icon: 'today-outline', groupIcon: 'today', keyOf: dayGroup },
  { key: 'year', label: '년', icon: 'albums-outline', groupIcon: 'albums', keyOf: yearGroup },
];
const nextViewMode = (key) => {
  const i = VIEW_MODES.findIndex((m) => m.key === key);
  return VIEW_MODES[(i + 1) % VIEW_MODES.length].key;
};

// 하단 가운데 보기 토글 (글자 = 지금 보기). 점 = 지금이 몇 번째 보기인지
function ViewModeToggle({ value, onChange }) {
  const mode = VIEW_MODES.find((m) => m.key === value) ?? VIEW_MODES[0];
  const on = value !== 'all';
  return (
    <TouchableOpacity
      style={[styles.toggleBtn, on && styles.toggleBtnOn]}
      activeOpacity={0.8}
      accessibilityLabel={`보기: ${mode.label}. 누르면 ${VIEW_MODES.find((m) => m.key === nextViewMode(value)).label} 보기`}
      onPress={() => onChange(nextViewMode(value))}>
      <Ionicons name={mode.icon} size={16} color={on ? '#fff' : 'tomato'} />
      <Text style={[styles.toggleText, on && styles.toggleTextOn]}>{mode.label}</Text>
      <View style={styles.dots}>
        {VIEW_MODES.map((m) => (
          <View
            key={m.key}
            style={[
              styles.dot,
              on && styles.dotOnDark,
              m.key === value && (on ? styles.dotActiveDark : styles.dotActive),
            ]}
          />
        ))}
      </View>
    </TouchableOpacity>
  );
}

/* ─────────────────────────────
 * 상단 헤더 (직접 만듦): [프로젝트 이름 ▼] ──── [ − 3장 + ]
 * ───────────────────────────── */
function ShortViewHeader({ projectName, onProjectPress, favOnly, onFavOnly, columns, onColumns }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.header, { paddingTop: insets.top }]}>
      <View style={styles.headerRow}>
        {/* 왼쪽: 프로젝트 이름 (누르면 프로젝트 목록) */}
        <TouchableOpacity style={styles.headerTitleBtn} onPress={onProjectPress}>
          <Text style={styles.headerTitleText} numberOfLines={1}>{projectName}</Text>
          <Ionicons name="chevron-down" size={16} color="#333" />
        </TouchableOpacity>
        <View style={{ flex: 1 }} />
        {/* 즐겨찾기만 보기 (★ 채움 = 켜짐) */}
        <TouchableOpacity
          style={{ marginRight: 14 }}
          accessibilityRole="switch"
          accessibilityState={{ checked: favOnly }}
          accessibilityLabel="즐겨찾기만 보기"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          onPress={() => onFavOnly(!favOnly)}>
          <Ionicons name={favOnly ? 'star' : 'star-outline'} size={24} color={STAR_COLOR} />
        </TouchableOpacity>
        {/* 오른쪽: 한 줄 사진 수 */}
        <ColumnControl value={columns} onChange={onColumns} />
      </View>
    </View>
  );
}

/* ─────────────────────────────
 * 다른 프로젝트로 여러 장 복사 (PhotoEdit.js의 한 장 복사와 같은 방식, 지금 프로젝트에도 그대로 남음)
 * - 사진 파일을 대상 프로젝트 폴더(documentDirectory/photos/{prefix}/)로 새로 복사
 * - 대상 프로젝트의 사진 목록 맨 앞에 한 번에 추가 ({prefix}:items)
 * ───────────────────────────── */
async function copyPhotoFile(uri, prefix) {
  if (IS_WEB || !uri || !FileSystem.documentDirectory) return uri; // 웹은 파일 복사 없음
  const dir = `${FileSystem.documentDirectory}photos/${prefix}/`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
  const ext = (uri.split('?')[0].match(/\.([A-Za-z0-9]{3,4})$/)?.[1] ?? 'jpg').toLowerCase();
  const dest = `${dir}${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await FileSystem.copyAsync({ from: uri, to: dest });
  return dest;
}

// 결과 { copied, failed }
async function copyItemsTo(target, sources, onProgress) {
  const now = Date.now();
  const added = [];
  let failed = 0;
  for (const [i, it] of sources.entries()) {
    try {
      const uri = await copyPhotoFile(it.uri, target.prefix);
      added.push({
        ...it,
        uri,
        id: `${now + i}${Math.floor(Math.random() * 1000)}`, // 대상 프로젝트에서 쓸 새 id
        createdAt: it.createdAt ?? now,
        updatedAt: now,
      });
    } catch (e) {
      console.warn('[Photoshortview] 사진 파일 복사 실패', e?.message ?? e);
      failed += 1;
    }
    onProgress?.(i + 1);
  }
  if (added.length) {
    try {
      const list = await loadItems(target.prefix);
      await saveItems(target.prefix, [...added, ...(Array.isArray(list) ? list : [])]);
    } catch (e) {
      // 목록 저장에 실패하면 새로 복사한 파일 정리
      if (!IS_WEB) added.forEach((it) => FileSystem.deleteAsync(it.uri, { idempotent: true }).catch(() => {}));
      throw e;
    }
  }
  return { copied: added.length, failed };
}

// 웹/앱 공통 알림
const notify = (title, msg) => (IS_WEB ? window.alert(`${title}\n${msg}`) : Alert.alert(title, msg));

export default function PhotoShortViewScreen({ navigation }) {
  const { items, currentProject, deleteItem, updateItem, projects } = usePhotos();
  const [favOnly, setFavOnly] = useSavedFavOnly(); // 즐겨찾기만 보기
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState('new'); // 'new' 최신순 | 'old' 오래된순
  const [viewMode, setViewMode] = useSavedViewMode(); // 전체 | 지역 | 위치 | 월 | 날짜 | 년 (마지막 보기 저장)
  const grouped = viewMode !== 'all';
  const shown = useMemo(() => {
    const base = favOnly ? items.filter((it) => it.favorite) : items;
    return sortByDate(searchItems(base, query), order); // 제목·설명·위치 + 날짜 검색
  }, [items, query, order, favOnly]);
  const groups = useMemo(() => {
    const mode = VIEW_MODES.find((m) => m.key === viewMode);
    return mode?.keyOf ? groupBy(shown, mode.keyOf) : [];
  }, [viewMode, shown]);
  // 슬라이드 쇼 순서 = 지금 화면에 보이는 순서
  const slideItems = useMemo(
    () => (grouped ? groups.flatMap((g) => g.data) : shown),
    [grouped, groups, shown]
  );
  const slidePos = useMemo(() => {
    const m = {};
    slideItems.forEach((it, i) => (m[it.id] = i));
    return m;
  }, [slideItems]);
  const [slideIndex, setSlideIndex] = useState(null); // 슬라이드 쇼 시작 위치 (null = 닫힘)
  const { width } = useWindowDimensions();
  const [columns, setColumns] = useSavedColumns();

  /* ── 여러 장 선택 · 복사 · 삭제 ── */
  const [picked, setPicked] = useState([]); // 선택한 사진 id
  const [working, setWorking] = useState(null); // 진행 중인 작업 { label, done, total }, null = 없음
  const [copyOpen, setCopyOpen] = useState(false); // 복사할 프로젝트 고르는 창
  // 화면에 보이는 사진만 선택으로 인정 (검색으로 가려진 사진이 모르게 삭제되지 않도록)
  const selected = useMemo(() => {
    const set = new Set(picked);
    return new Set(shown.filter((it) => set.has(it.id)).map((it) => it.id));
  }, [picked, shown]);
  const selecting = selected.size > 0;
  const allSelected = selecting && selected.size === shown.length;

  // 프로젝트가 바뀌면 선택 해제
  const projectId = currentProject?.id;
  useEffect(() => setPicked([]), [projectId]);

  // Android 뒤로 가기: 선택 모드 종료 (복사·삭제 중에는 무시)
  useFocusEffect(
    useCallback(() => {
      if (IS_WEB || (!selecting && !working)) return undefined;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        if (!working) setPicked([]);
        return true;
      });
      return () => sub.remove();
    }, [selecting, working])
  );

  const toggle = (id) =>
    setPicked(selected.has(id) ? [...selected].filter((x) => x !== id) : [...selected, id]);

  const onPressPhoto = (item) => {
    if (working) return;
    if (selecting) toggle(item.id);
    else setSlideIndex(slidePos[item.id] ?? 0); // 슬라이드 쇼
  };

  const deleteAll = async (ids) => {
    const failed = [];
    setWorking({ label: '삭제 중', done: 0, total: ids.length });
    // 목록 저장이 서로 겹치지 않게 한 장씩 차례로 삭제
    for (let i = 0; i < ids.length; i++) {
      try {
        await deleteItem(ids[i]);
      } catch (e) {
        console.warn('[Photoshortview] 삭제 실패', e?.message ?? e);
        failed.push(ids[i]);
      }
      setWorking({ label: '삭제 중', done: i + 1, total: ids.length });
    }
    setWorking(null);
    setPicked(failed); // 목록에 남은 사진은 선택된 채로 두어 다시 시도할 수 있게 함
    if (failed.length) notify('삭제 실패', `${failed.length}장을 삭제하는 중 문제가 생겼어요.`);
  };

  // 다른 프로젝트에 복사 (원본은 그대로 두고 선택만 해제)
  const others = (projects ?? []).filter((p) => p.id !== currentProject?.id);
  const openCopy = () => {
    if (!others.length) {
      notify('알림', '복사할 다른 프로젝트가 없어요.\n목록 화면의 프로젝트 메뉴에서 먼저 만들어 주세요.');
      return;
    }
    setCopyOpen(true);
  };

  const copyTo = async (target) => {
    setCopyOpen(false);
    const ids = new Set(selected);
    const sources = shown.filter((it) => ids.has(it.id)); // 화면에 보이는 순서대로
    if (!sources.length) return;
    const label = `"${target.name}"에 복사 중`;
    setWorking({ label, done: 0, total: sources.length });
    try {
      const { copied, failed } = await copyItemsTo(target, sources, (done) =>
        setWorking({ label, done, total: sources.length })
      );
      if (failed) {
        notify('복사 결과', `${copied}장을 복사했고, ${failed}장은 복사하지 못했어요.`);
      } else {
        notify('복사 완료', `"${target.name}" 프로젝트에 ${copied}장을 복사했어요.`);
        setPicked([]);
      }
    } catch (e) {
      notify('복사 실패', e?.message ?? String(e));
    } finally {
      setWorking(null);
    }
  };


  // 선택한 사진 즐겨찾기: 하나라도 아니면 모두 추가, 모두 즐겨찾기면 모두 해제
  const allFav = selecting && shown.every((it) => !selected.has(it.id) || it.favorite);
  const toggleFavorites = async () => {
    const value = !allFav;
    const targets = shown.filter((it) => selected.has(it.id) && !!it.favorite !== value);
    let failed = 0;
    setWorking({ label: value ? '즐겨찾기 추가 중' : '즐겨찾기 해제 중', done: 0, total: targets.length });
    // 목록 저장이 서로 겹치지 않게 한 장씩 차례로
    for (let i = 0; i < targets.length; i++) {
      try {
        await updateItem(targets[i].id, { favorite: value });
      } catch (e) {
        console.warn('[Photoshortview] 즐겨찾기 저장 실패', e?.message ?? e);
        failed += 1;
      }
      setWorking({ label: value ? '즐겨찾기 추가 중' : '즐겨찾기 해제 중', done: i + 1, total: targets.length });
    }
    setWorking(null);
    if (failed) notify('즐겨찾기 저장 실패', `${failed}장을 저장하지 못했어요.`);
    else setPicked([]);
  };

  const confirmDelete = () => {
    const ids = [...selected];
    const msg = `선택한 사진 ${ids.length}장을 삭제할까요?\n삭제하면 되돌릴 수 없어요.`;
    if (IS_WEB) {
      // 웹 미리보기에서는 Alert 버튼이 동작하지 않음
      if (window.confirm(msg)) deleteAll(ids);
      return;
    }
    Alert.alert('사진 삭제', msg, [
      { text: '취소', style: 'cancel' },
      { text: '삭제', style: 'destructive', onPress: () => deleteAll(ids) },
    ]);
  };

  // 상단 헤더: 프로젝트 이름 ─ [ − 3장 + ]
  const projectName = currentProject?.name ?? '내 사진';
  useLayoutEffect(() => {
    navigation.setOptions({
      header: () => (
        <ShortViewHeader
          projectName={projectName}
          onProjectPress={() => navigation.navigate('ListTab', { screen: 'ProjectList' })}
          favOnly={favOnly}
          onFavOnly={setFavOnly}
          columns={columns}
          onColumns={setColumns}
        />
      ),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigation, columns, projectName, favOnly]);

  // 화면 폭에 맞춰 사진 크기 계산 (가로 회전·웹에서도 선택한 장수 유지)
  const size = Math.floor((width - PAD * 2 - GAP * (columns - 1)) / columns);

  // 사진 한 칸: 누르면 슬라이드 쇼(선택 모드에서는 선택/해제), 길게 누르면 선택
  const renderThumb = (item, index) => {
    const on = selected.has(item.id);
    return (
      <TouchableOpacity
        key={item.id}
        activeOpacity={0.8}
        accessibilityLabel={`${item.title || '사진'}${on ? ', 선택됨' : ''}`}
        onPress={() => onPressPhoto(item)}
        onLongPress={() => !working && toggle(item.id)}
        delayLongPress={350}
        style={{
          width: size,
          height: size,
          marginRight: index % columns === columns - 1 ? 0 : GAP,
          marginBottom: GAP,
        }}>
        <ExpoImage
          source={{ uri: item.uri }}
          style={styles.thumb}
          contentFit="cover"
          recyclingKey={item.id}
          transition={150}
        />
        {item.favorite && (
          <View style={styles.favBadge} pointerEvents="none">
            <Ionicons name="star" size={12} color={STAR_COLOR} />
          </View>
        )}
        {selecting && (
          <View style={[styles.pickCover, on && styles.pickCoverOn]} pointerEvents="none">
            <View style={[styles.pickMark, on && styles.pickMarkOn]}>
              {on && <Ionicons name="checkmark" size={14} color="#fff" />}
            </View>
          </View>
        )}
      </TouchableOpacity>
    );
  };

  const empty = query.trim() ? (
    <NoResult query={query} onClear={() => setQuery('')} />
  ) : favOnly && items.length > 0 ? (
    <View style={{ alignItems: 'center', padding: 24 }}>
      <Ionicons name="star-outline" size={44} color="#fcd34d" />
      <Text style={[styles.empty, { textAlign: 'center' }]}>
        즐겨찾기한 사진이 없어요.{'\n'}사진을 길게 눌러 선택한 뒤 ★를 누르면 추가돼요.
      </Text>
      <TouchableOpacity style={styles.allBtn} onPress={() => setFavOnly(false)}>
        <Text style={styles.allBtnText}>모두 보기</Text>
      </TouchableOpacity>
    </View>
  ) : (
    <View style={{ alignItems: 'center' }}>
      <Ionicons name="grid-outline" size={44} color="#bbb" />
      <Text style={styles.empty}>아직 등록된 사진이 없어요.</Text>
    </View>
  );

  const listPadding = { padding: PAD, paddingTop: 10, paddingBottom: 90 }; // 아래 정렬 버튼 자리

  return (
    <View style={styles.screen}>
      {items.length > 0 && (
        <SearchBar value={query} onChange={setQuery} total={items.length} shown={shown.length} />
      )}

      {grouped ? (
        /* 묶음 보기: 지역·위치·월·날짜·년 제목 + 그 묶음의 사진들 */
        <FlatList
          key={`${viewMode}-${columns}`}
          data={groups}
          extraData={selected}
          keyExtractor={(g) => g.title}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={groups.length === 0 ? styles.emptyWrap : listPadding}
          ListEmptyComponent={empty}
          renderItem={({ item: group }) => (
            <View style={styles.group}>
              <View style={styles.groupHeader}>
                <Ionicons
                  name={
                    group.title === NO_LOCATION || group.title === NO_DATE
                      ? 'help-circle-outline'
                      : VIEW_MODES.find((m) => m.key === viewMode)?.groupIcon ?? 'folder'
                  }
                  size={15}
                  color="tomato"
                />
                <Text style={styles.groupTitle} numberOfLines={2}>{group.title}</Text>
                <Text style={styles.groupCount}>{group.data.length}</Text>
              </View>
              <View style={styles.groupGrid}>{group.data.map((it, i) => renderThumb(it, i))}</View>
            </View>
          )}
        />
      ) : (
        /* 전체보기: 사진만 격자로 */
        <FlatList
          key={`grid-${columns}`} // 장수를 바꾸면 목록을 새로 그림 (numColumns 변경 시 필요)
          data={shown}
          extraData={selected}
          numColumns={columns}
          keyExtractor={(it) => it.id}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={shown.length === 0 ? styles.emptyWrap : listPadding}
          ListEmptyComponent={empty}
          renderItem={({ item, index }) => renderThumb(item, index)}
        />
      )}

      {/* 사진 슬라이드 쇼: 좌우로 밀어서 넘기기, [수정]은 수정 화면, [확대]는 확대 모드 */}
      <SlideShow
        visible={slideIndex !== null}
        items={slideItems}
        startIndex={slideIndex ?? 0}
        onClose={() => setSlideIndex(null)}
        onEdit={(id) => {
          setSlideIndex(null);
          navigation.navigate('PhotoEdit', { id });
        }}
      />

      {/* 하단: 왼쪽 [↓/↑] 정렬 아이콘 · 가운데 [보기 토글] (선택 모드에서는 숨김) */}
      {items.length > 0 && !selecting && !working && (
        <View style={styles.bottomWrap} pointerEvents="box-none">
          <ViewModeToggle value={viewMode} onChange={setViewMode} />
          {shown.length > 1 && (
            <TouchableOpacity
              style={styles.sortIcon}
              activeOpacity={0.8}
              accessibilityLabel={order === 'new' ? '최신순, 누르면 오래된순' : '오래된순, 누르면 최신순'}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
              onPress={() => setOrder((o) => (o === 'new' ? 'old' : 'new'))}>
              {/* ↓ 최신순(새 사진이 위) · ↑ 오래된순 */}
              <Ionicons name={order === 'new' ? 'arrow-down' : 'arrow-up'} size={22} color="#fff" />
            </TouchableOpacity>
          )}
        </View>
      )}

      {/* 선택 모드: [취소] 3장 선택 [전체 선택] [복사] [삭제] */}
      {(selecting || working) && (
        <View style={styles.pickBar}>
          {working ? (
            <>
              <ActivityIndicator color="tomato" />
              <Text style={styles.pickCount} numberOfLines={1}>
                {working.label}…{working.total ? ` (${working.done}/${working.total})` : ''}
              </Text>
            </>
          ) : (
            <>
              <TouchableOpacity style={styles.pickBtn} onPress={() => setPicked([])}>
                <Text style={styles.pickBtnText}>취소</Text>
              </TouchableOpacity>
              <Text style={styles.pickCount} numberOfLines={1}>{selected.size}장 선택</Text>
              <TouchableOpacity
                style={styles.pickBtn}
                disabled={allSelected}
                onPress={() => setPicked(shown.map((it) => it.id))}>
                <Text style={[styles.pickBtnText, allSelected && { color: '#9ca3af' }]}>전체 선택</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.starBtn}
                accessibilityLabel={allFav ? '선택한 사진 즐겨찾기 해제' : '선택한 사진 즐겨찾기 추가'}
                onPress={toggleFavorites}>
                <Ionicons name={allFav ? 'star' : 'star-outline'} size={22} color={STAR_COLOR} />
              </TouchableOpacity>
              <TouchableOpacity style={styles.copyBtn} onPress={openCopy}>
                <Ionicons name="copy-outline" size={16} color="#2563eb" />
                <Text style={styles.copyText}>복사</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.deleteBtn} onPress={confirmDelete}>
                <Ionicons name="trash-outline" size={16} color="#fff" />
                <Text style={styles.deleteText}>삭제</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      )}

      {/* 복사할 프로젝트 고르기 */}
      <Modal visible={copyOpen} transparent animationType="fade" onRequestClose={() => setCopyOpen(false)}>
        <View style={styles.sheetBack}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>{selected.size}장을 복사할 프로젝트</Text>
            <Text style={styles.sheetSub}>원본은 "{currentProject?.name ?? '-'}"에 그대로 남아요.</Text>
            <ScrollView style={{ maxHeight: 360 }}>
              {others.map((p) => (
                <TouchableOpacity key={p.id} style={styles.sheetRow} onPress={() => copyTo(p)}>
                  <Ionicons name={typeIcon(p.type)} size={18} color="tomato" />
                  <Text style={styles.sheetName} numberOfLines={1}>{p.name}</Text>
                  <Text style={styles.sheetCount}>{p.count ?? 0}장</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <TouchableOpacity style={styles.sheetCancel} onPress={() => setCopyOpen(false)}>
              <Text style={styles.pickBtnText}>취소</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

// [ − 3장 + ] 사진 수 조절 버튼
function ColumnControl({ value, onChange }) {
  const canDec = value > MIN_COLUMNS;
  const canInc = value < MAX_COLUMNS;
  return (
    <View style={styles.colControl}>
      <TouchableOpacity
        style={[styles.colBtn, !canDec && styles.colBtnOff]}
        onPress={() => canDec && onChange(value - 1)}
        disabled={!canDec}
        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}>
        <Ionicons name="remove" size={16} color={canDec ? 'tomato' : '#ccc'} />
      </TouchableOpacity>
      <Text style={styles.colText}>{value}장</Text>
      <TouchableOpacity
        style={[styles.colBtn, !canInc && styles.colBtnOff]}
        onPress={() => canInc && onChange(value + 1)}
        disabled={!canInc}
        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}>
        <Ionicons name="add" size={16} color={canInc ? 'tomato' : '#ccc'} />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f6f7f9' },
  emptyWrap: { flexGrow: 1, justifyContent: 'center', alignItems: 'center' },
  empty: { marginTop: 8, color: '#888' },
  colControl: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  // 직접 만든 상단 헤더
  header: {
    backgroundColor: '#fff',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#d1d5db',
  },
  headerRow: { height: 56, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16 },
  headerTitleBtn: { flexDirection: 'row', alignItems: 'center', gap: 2, maxWidth: 110 },
  headerTitleText: { fontSize: 17, fontWeight: '600', color: '#111', flexShrink: 1 },
  colBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'tomato',
    justifyContent: 'center',
    alignItems: 'center',
  },
  colBtnOff: { borderColor: '#ddd' },
  colText: { minWidth: 30, textAlign: 'center', fontSize: 14, fontWeight: '700', color: '#333' },
  thumb: { width: '100%', height: '100%', borderRadius: 6, backgroundColor: '#e5e7eb' },
  // 헤더 가운데 보기 토글 (전체 → 지역 → 위치)
  toggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderRadius: 24,
    borderWidth: 1.5,
    borderColor: 'tomato',
    backgroundColor: '#fff',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 5,
  },
  toggleBtnOn: { backgroundColor: 'tomato' }, // 전체가 아닐 때 색칠
  toggleText: { minWidth: 30, textAlign: 'center', color: 'tomato', fontSize: 15, fontWeight: '700' },
  toggleTextOn: { color: '#fff' },
  // 몇 번째 보기인지 표시하는 점
  dots: { flexDirection: 'row', gap: 3, marginLeft: 3 },
  dot: { width: 5, height: 5, borderRadius: 2.5, backgroundColor: '#fcc5b8' },
  dotActive: { backgroundColor: 'tomato' },
  dotOnDark: { backgroundColor: 'rgba(255,255,255,0.45)' },
  dotActiveDark: { backgroundColor: '#fff' },
  // 위치별 묶음
  group: { marginBottom: 14 },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 6,
    marginBottom: 6,
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
  },
  groupTitle: { flex: 1, fontSize: 14, fontWeight: '700', color: '#111' },
  groupCount: {
    fontSize: 12,
    fontWeight: '700',
    color: '#9a3412',
    backgroundColor: '#ffedd5',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
    overflow: 'hidden',
  },
  groupGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  // 선택 모드
  pickCover: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: 6 },
  pickCoverOn: { borderWidth: 3, borderColor: 'tomato', backgroundColor: 'rgba(255,99,71,0.25)' },
  pickMark: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: '#fff',
    backgroundColor: 'rgba(0,0,0,0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pickMarkOn: { top: 1, right: 1, backgroundColor: 'tomato' },
  pickBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    minHeight: 62,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: '#fff',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#d1d5db',
    elevation: 8,
  },
  pickBtn: { paddingHorizontal: 4, paddingVertical: 10 },
  pickBtnText: { color: '#444', fontSize: 14, fontWeight: '600' },
  pickCount: { flex: 1, textAlign: 'center', fontSize: 14, fontWeight: '700', color: '#111' },
  favBadge: {
    position: 'absolute',
    left: 4,
    bottom: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.9)',
  },
  starBtn: {
    width: 42,
    height: 42,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: STAR_COLOR,
  },
  allBtn: {
    marginTop: 14,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: 'tomato',
  },
  allBtnText: { color: '#fff', fontWeight: '700' },
  copyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#2563eb',
  },
  copyText: { color: '#2563eb', fontSize: 15, fontWeight: '700' },
  sheetBack: { flex: 1, justifyContent: 'center', padding: 24, backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: { borderRadius: 14, padding: 16, backgroundColor: '#fff' },
  sheetTitle: { fontSize: 17, fontWeight: '700', color: '#111' },
  sheetSub: { fontSize: 12, color: '#6b7280', marginTop: 4, marginBottom: 10 },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 13,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#e5e7eb',
  },
  sheetName: { flex: 1, fontSize: 15, fontWeight: '600', color: '#111' },
  sheetCount: { fontSize: 13, color: '#6b7280' },
  sheetCancel: { alignSelf: 'flex-end', marginTop: 6 },
  deleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 11,
    borderRadius: 10,
    backgroundColor: '#dc2626',
  },
  deleteText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  // 하단: 가운데 보기 토글 · 왼쪽 정렬 아이콘
  bottomWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sortIcon: {
    position: 'absolute',
    left: 16,
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'tomato',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 5,
  },
});
