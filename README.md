# pc-to-homepod

Windows PC 소리를 HomePod mini 스테레오 페어로 보내는 프로그램 (AirPlay 2, Wi-Fi).

전부 JavaScript(Bun)로 직접 만듦. Python과 AirSend DLL 없이 동작.

## 받기
[Releases](https://github.com/RamGaku/pc-to-homepod/releases/latest)에서 zip을 받아 원하는 폴더에 풀기. 설치할 것 없음.

- HomePod mini 스테레오 페어 전용. 한 대만 쓰는 구성은 지원하지 않음
- 서명이 없어서 처음 실행할 때 Windows 경고가 뜰 수 있음
- exe는 [Bun](https://bun.sh)으로 만들었고 Bun이 안에 들어 있음 ([Bun 라이선스](https://bun.sh/docs/project/licensing))

## 사용
**`HomePod.exe`를 더블클릭하면 창이 열림.** 시작/중지, 왼쪽/오른쪽/양쪽 테스트음, 음량, PC 소리 표시. 창을 닫으면 프로그램도 꺼짐.

- 창은 Windows에 들어 있는 Edge로 띄움 (없으면 Chrome). 창 설정은 `data/`에 저장
- 키보드 볼륨 키: 전송 중에는 Windows 볼륨과 홈팟 음량이 같이 움직임. 음소거 키는 홈팟을 음소거. 중지하면 Windows 볼륨과 음소거는 원래대로 돌아감. 볼륨이 100%이면 음소거 키가 듣지 않음 (볼륨 올리기와 구별되지 않음)
- 전송 중 PC 기본 출력이 바뀌면(헤드폰 연결 등) 1초 안에 따라가게 만듦. 실제 기기로는 미확인
- 다른 기기가 홈팟을 가져가면 멈춤. 응답이 끊긴 경우에만 다시 연결함. 연결을 일부러 끊어 둘 다 확인했고, 실제로 다른 기기가 가져가는 상황은 미확인

## 측정 결과 (2026-12-29, PC 마이크)
합격 기준: 두 대가 스테레오 페어이므로 반드시 둘 다 같이 나야 함.

- 두 대 모두 소리 남. 시간 차이 0.03초 이하
- 지연: "지연 줄이기"를 켜면 약 0.33초, 끄면 약 1.06초. 테스트음 재생을 시작한 때부터 마이크에 들릴 때까지
- 12분 연속 전송(지연 줄이기 켬, 창 최소화, 중간에 CPU 부하 두 번): 조각 90,904개 중 늦게 보낸 것 0개, 다시 보낸 것 0개. 메모리 약 55MB(Edge 창 제외)로 늘지 않음. 끝난 뒤 테스트음 정상
- 홈팟에 요청하는 지연을 `DELAY`(`app/main.js`)로 정함. 실제 지연은 이 값보다 약 0.31초 김. PC 소리 캡처 없이 재면 -0.1초까지 정상, -0.15초에서는 소리가 빠짐. 캡처에 약 0.03초가 더 들어서 지금은 -0.03초

## 개발
```
bun run build    # HomePod.exe 만들기 (창을 먼저 닫을 것)
bun run test     # 테스트음 검출기, 연결 끊김 시험. 소리는 나지 않음
```
Bun 설치: `winget install Oven-sh.Bun` (1.5.0에서 확인). 다른 패키지는 쓰지 않음.

| 파일 (`app/`) | 하는 일 |
|---|---|
| `main.js` | 상태, 창 띄우기, 창의 모든 요소 |
| `window.html` | 창 화면 |
| `server.js` | 창과 REST 서버 |
| `sound.js` | 별도 스레드. PC 소리를 잡아 홈팟으로 보냄 |
| `discovery.js` | 홈팟 찾기 (mDNS) |
| `crypto.js` | PIN 없는 페어링 (SRP), ChaCha20-Poly1305 (Windows CNG) |
| `receiver.js`, `plist.js` | 홈팟 한 대와의 연결 (RTSP) |
| `clock.js` | 홈팟의 시계 따라가기 (PTP) |
| `stream.js` | 소리 조각 암호화, 재생 시각 지정, 전송 (RTP) |
| `volume.js` | 볼륨 키 연결 |
| `listen.js`, `ear.js` | 테스트음과 마이크 확인 (FFT) |
| `windows.js` | Windows 소리 기능 직접 호출 (Bun FFI) |

구조도: `docs/structure.html`

### 알아둘 점
- 애플이 공개하지 않은 방식이라 홈팟 업데이트 뒤에 안 될 수 있음
- PC가 조용하면 Windows가 소리 데이터를 주지 않음. 그래서 전송 중에는 무음을 계속 재생함
- 창 없는 프로그램은 Windows 11이 타이머를 느리게 만듦. 풀지 않으면 소리가 대부분 늦게 도착해 안 들림 (`useFineTimers`)
- 방화벽 규칙은 필요 없었음. 홈팟의 시계 신호가 PC가 먼저 보낸 신호에 대한 답으로 들어오기 때문으로 보임
- 전송 상태는 REST의 `statistics`: `late`(늦게 보낸 조각), `sent_again`(홈팟이 다시 달라고 한 조각), `slowest_ms`(보내기까지 가장 오래 걸린 시간), `last_lost`(마지막으로 연결이 끊긴 이유와 시각)

## 확인된 환경
HomePod mini(AudioAccessory5,1) 두 대, 버전 27.2.1, Windows 11. 홈팟은 시작할 때마다 새로 찾으므로 IP를 적을 필요 없음.

## 마이크 확인
테스트음을 누르면 PC 마이크로 듣고 FFT로 판정. 녹음은 저장하지 않음.
- 좌우는 주파수로 구분: 왼쪽은 낮은 음 4개(560~1,100Hz), 오른쪽은 높은 음 4개(1,320~2,100Hz)
- 양쪽 테스트는 둘을 동시에 냄. 마지막 한 번은 좌우 음을 바꿔 내서, 같은 음이 다른 곳에서 나는지 비교함
- 바로 옆 주파수보다 12dB 이상 크고 음높이가 3Hz 안쪽으로 맞아야 인정. 말소리나 음악은 걸러짐
- 좌우 분리 값: 같은 홈팟에서 두 번 났을 때 0.03~0.17, 좌우끼리 0.41~0.49 (10번 측정)

## 유튜브 싱크 (Chrome 확장)
`youtube/`(`HomePod.exe`와 같은 폴더에 둘 것): 홈팟 소리가 늦는 만큼 유튜브 화면을 늦게 보여줌 (기본 0.30초, 0.05초 단위, 최대 2초, 값은 기억됨).
- 등록: `chrome://extensions` → 개발자 모드 켜기 → "압축해제된 확장 프로그램을 로드합니다" → `youtube` 폴더 선택. 폴더를 옮기거나 지우면 동작하지 않음
- 홈팟을 쓰지 않을 때는 영상 왼쪽 위 버튼으로 끌 것. 켜 두면 화면만 늦음
- 홈팟 음량 [−][+]: 5%씩. 홈팟 창이 열려 있을 때만 보임. `youtube` 폴더에서 등록한 확장만 REST의 `volume`에 접근 가능
- 별도 Chrome에서 720p 영상으로 측정: 0.30, 0.40, 1.00, 2.00초 설정 모두 그대로 늦춰짐. 1080p 이상과 복사 방지 영상은 미확인 (복사 방지 영상은 늦출 수 없어 원래대로 나옴)

## REST 제어 (AI, 스크립트용)
창이 열려 있는 동안 `http://127.0.0.1:8765`에서 창의 모든 요소를 제어. 이 PC에서만 접속 가능.

- `GET /`: 사용법, `GET /ui`: 모든 요소의 상태, `GET /ui/{id}`: 하나만
- `POST /ui/{id}`: 버튼 누르기. 값 설정은 `{"value": 40}`
- 요소: `status` `detail` `pc_level` `statistics` (읽기 전용), `test_result` (마이크 판정), `start_stop` `test_left` `test_right` `test_both` `close` (버튼), `mute_pc` `low_delay` `listen` (true/false, 앞의 두 개는 중지 상태에서만), `volume` (0~100), `mute_homepod` (true/false)

## 참고한 것
홈팟 연결 순서는 [pyatv](https://github.com/postlund/pyatv)(MIT)를 보고 알아냄.

## 제거
1. `chrome://extensions`에서 "홈팟 유튜브 싱크" 제거
2. 이 폴더 삭제
3. Bun이 필요 없으면 `winget uninstall Oven-sh.Bun`

## 라이선스
[MIT](LICENSE)
