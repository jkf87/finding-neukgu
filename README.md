# 대전 UTIC CCTV 뷰어 + 동물 감지 MVP

대전교통정보센터(UTIC) CCTV 전체 목록을 지도 중심으로 탐색하고, **현재 열람 중인 CCTV 화면**에서 YOLOv8n 기반 동물 감지를 수행하는 로컬 웹 앱입니다.

## 📹 기능

### CCTV 탐색 (기존)
- 지도에서 경로 클릭 → OSRM 도로 경로 탐색 → 반경 내 CCTV 자동 매칭
- 매칭된 CCTV 인라인 프록시 뷰 (iframe)
- CCTV 테이블 검색/필터/정렬

### 🐾 동물 감지 (MVP)
- **현재 열람(인라인) 중인 CCTV만** 주기적 캡처 후 YOLOv8n 추론
- 감지 대상: 개(dog), 고양이(cat), 새(bird), 말(horse), 양(sheep), 소(cow) 등
- 감지 로그 JSONL 자동 저장 (`detection_logs/`) — **객체별 1줄** 기록
- 이벤트 타입: `detect`(개별 감지), `appear`(출현), `disappear`(사라짐), `update`(변화 없음)
- 프론트엔드 폴링(5초)으로 상태/결과 갱신

## ⚠️ 한계 (MVP)

- **현재 열람 중인 소수 CCTV만 감지** — 대전시 전수 CCTV 동시 실시간 처리가 아닙니다
- Playwright 기반 화면 캡처, 내부적으로 브라우저 재사용 + 직렬 캡처 큐 + 재시도를 적용하지만 스트리밍 프로토콜 제약이 큰 카메라는 여전히 캡처 실패 가능
- YOLOv8n (nano) 기반 — 속도 우선, 정확도는 제한적
- 동시 감지 권장: 3~5개 이하

## 설치 및 실행

### 1) Node.js

```bash
cd dajeon-cctv-viewer
npm install
```

### 2) Python (YOLO 워커)

```bash
pip3 install -r requirements.txt
# 또는
pip3 install ultralytics
```

> YOLO 미설치 시에도 CCTV 뷰어는 정상 동작합니다. 감지 API 호출 시 에러 메시지가 반환됩니다.

### 3) Playwright (선택 — 화면 캡처용)

```bash
npm install playwright
npx playwright install chromium
```

> 미설치 시 캡처 실패하며 감지가 동작하지 않습니다.

### 4) 실행

```bash
npm start
# → http://localhost:8090
```

## 사용법

1. 지도에서 경로 클릭 (2개 이상) → **🔍 경로 반경 탐색**
2. 매칭된 CCTV 카드에서 **📺 인라인 보기**로 화면 열기
3. **🐾 감지 시작** 버튼으로 해당 CCTV 감지 파이프라인 시작
4. 상단 감지 패널에서 실시간 결과 확인
5. **⏹ 감지 중지**로 중단

## API

| Endpoint | Method | 설명 |
|---|---|---|
| `/detect/start` | POST | `{cctv_id, cctv_name, stream_url}` — 감지 시작 |
| `/detect/stop` | POST | `{cctv_id}` — 감지 중지 |
| `/detect/status` | GET | 전체 감지 상태 |
| `/detect/logs` | GET | `?cctv_id=&limit=` — 감지 로그 조회 |

## 파일 구조

```
├── server.js          # Express 서버 + 감지 API
├── yolo_worker.py     # YOLO Python 워커 (stdin/stdout JSON)
├── index.html         # 프론트엔드 (Leaflet 지도 + 감지 UI)
├── package.json       # Node 의존성
├── requirements.txt   # Python 의존성
├── data.json          # CCTV 목록 데이터
└── detection_logs/    # JSONL 감지 로그 (일자별, 객체 단위)
    └── .gitkeep
```

### JSONL 로그 구조

각 감지 객체마다 한 줄씩 기록됩니다:

```json
{"timestamp":"...","cctv_id":"...","cctv_name":"...","entity_class":"dog","confidence":0.82,"bbox":[x1,y1,x2,y2],"source_frame":null,"event_type":"detect"}
```

감지 객체가 없는 경우 요약 라인이 기록됩니다:
```json
{"timestamp":"...","cctv_id":"...","cctv_name":"...","entity_class":null,"confidence":0,"bbox":null,"source_frame":null,"event_type":"disappear"}
```
