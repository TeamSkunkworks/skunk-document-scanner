# AGENTS.md

`skunk-document-scanner` 저장소에서 작업하는 AI 코딩 에이전트와 기여자를 위한 프로젝트 가이드입니다.

## 프로젝트 개요

- **성격**: 오프라인 우선(offline-first), 자체 호스팅 PWA 문서·책 스캐너.
- **기술 스택**: Vanilla JavaScript(ESM), Vite 8, IndexedDB, Tesseract.js(한국어·영어 로컬 모델), `pdf-lib`, `fflate`, Node.js 내장 테스트 러너(`node --test`) + `playwright-core`.
- **UI 언어**: 한국어(`index.html`의 `lang="ko"`). 사용자에게 노출되는 문구, 토스트, 오류 메시지, 접근성 레이블은 자연스러운 한국어로 작성합니다.
- **Node.js 요구 버전**: `^20.19.0 || >=22.12.0` (`package.json`의 `engines.node` 기준).

## 디렉터리 및 모듈 구조

- `index.html`: 앱 진입 HTML 및 초기 로딩 화면.
- `vite.config.js`: `base: './'` 설정 및 빌드 후 `dist/sw.js`(리비전, 파일 목록, 무결성 해시)와 라이선스 파일을 생성하는 커스텀 `scanner-offline` 플러그인.
- `public/`: `manifest.webmanifest`, 앱 아이콘(`scan.svg`, `scan-192.png`, `scan-512.png`).
- `src/main.js`: 앱 부팅, 라우팅/상태 연결, 보관함·문서 화면 이벤트 오케스트레이션.
- `src/store.js`: IndexedDB 보관함 저장소(`openLibrary`), 문서/페이지/원본 저장 및 버전 충돌 처리.
- `src/vision.js`: 이미지 디코딩, 문서 경계 감지(`detectDocument`), 책 제본선 감지(`detectGutter`), 원근 보정 및 페이지 렌더링(`renderPages`).
- `src/scanner.js`: 카메라 촬영(비보안 HTTP 폴백 포함) 및 이미지 파일 가져오기 모달.
- `src/editor.js`: 스캔 영역/제본선 수동 편집기.
- `src/output.js`: 로컬 OCR(`recognizePages`) 및 PDF/JPG(ZIP)/TXT 내보내기(`exportDocument`).
- `src/actions.js`: OCR 실행, 내보내기, 공유(`prepareShareFile`), 이름 변경, 확인 다이얼로그.
- `src/views.js` / `src/ui.js` / `src/style.css`: 화면 마크업, 공통 다이얼로그·아이콘·오류 메시지 유틸리티, 스타일.
- `src/filename.js`: UTF-8 바이트 길이 제한을 지키는 안전한 파일명 생성(`safeName`).
- `src/storage.js`: 브라우저 저장 용량·지속 저장 상태 조회/요청 및 공간 부족 시 보존·재시도 안내 문구.
- `src/sw.js`: 서비스 워커 템플릿(빌드 시 `REVISION`, `FILES`, `OPTIONAL_FILES`, `OPTIONAL_GROUPS`, `DECODED_HASHES`, `HASHES`가 주입됨). 기본 스캔·보관함은 `FILES`에 프리캐시하고, OCR 모델·코어와 검색 가능한 PDF 글꼴 등 선택형 자원은 `OPTIONAL_*`로 분리해 사용자가 준비할 때만 내려받는다.
- `tests/*.test.js`: `node --test` 기반 단위 및 Playwright E2E 테스트.

## 핵심 불변 조건 (절대 깨뜨리지 말 것)

1. **완전 오프라인 및 무외부 네트워크 요청**: 런타임(스캔, OCR, PDF/ZIP/TXT 내보내기) 중 외부 CDN이나 서드파티 서버로 네트워크 요청이 발생하면 안 됩니다. 폰트·OCR 모델·WASM 에셋은 모두 자체 번들링합니다.
2. **서브경로(`./`) 배포 및 PWA ID 분리**: 모든 에셋 경로는 상대 경로(`./`)를 유지합니다. `public/manifest.webmanifest`에 `id` 필드를 추가하지 않습니다(브라우저가 `start_url` 기준으로 서브경로별 앱 ID를 도출하도록 유지).
3. **서비스 워커 캐시 일관성 및 무결성**: `src/sw.js`와 `vite.config.js`의 프리캐시·해시 검증·이전 캐시 정리 동작을 훼손하지 않습니다.
4. **IndexedDB 데이터 안전성 및 호환성**: 기존 사용자의 보관함 스키마·데이터를 손상시키지 않고, 다중 탭 충돌(`revision` 및 `versionchange`)을 안전하게 처리합니다. 복구 흐름에서 DB 삭제를 기본 동작으로 삼지 않습니다.
5. **파일명 안전성**: 내보내기 파일명과 ZIP 엔트리 이름은 `src/filename.js`의 `safeName`을 통해 UTF-8 255바이트 제한과 멀티바이트 문자 경계를 지킵니다.
6. **접근성 및 키보드 조작**: 모달 포커스 관리, 충분한 색상 대비, 적절한 ARIA 속성을 유지합니다.

## 명령어 및 검증

```bash
npm ci          # 의존성 설치
npm run dev     # 개발 서버 실행
npm run build   # 프로덕션 빌드 (dist/ 및 dist/sw.js 생성)
npm test        # 빌드 후 Chromium·단위 테스트 실행
npm run test:unit  # 브라우저를 사용하지 않는 단위 테스트만 실행
npm run test:compat  # Firefox·WebKit 호환성 테스트만 실행 (npm test에 포함되지 않음)
```

- 새 체크아웃이나 코드 변경 후에는 `npm test`로 현재 코드를 빌드하고 Chromium·단위 테스트를 실행합니다. Firefox/WebKit 호환성 테스트는 `npm run test:compat`이며 `npm test`에 포함되지 않습니다.
- CI처럼 빌드와 테스트를 분리하거나 현재 코드의 `dist/`를 이미 생성했다면, `npm run build`로 만든 산출물을 `npm run test:built`로 검증합니다. `tests/scanner.test.js`와 `tests/sw.test.js`를 개별 실행할 때도 현재 코드로 빌드한 `dist/`가 필요합니다.
- 문서나 템플릿만 수정하는 변경이라도 가능하면 변경 사항의 마크다운/YAML 구문과 `git diff`를 점검합니다.
- 빌드 산출물(`dist/`)이나 임시 파일은 커밋하지 않습니다.

## 작업 및 협업 규칙

- **코드 주석 금지**: 소스 코드와 테스트 코드에 주석을 포함하지 않습니다. 의도가 드러나는 명확한 이름과 구조로 코드를 작성합니다.
- **단일 목적 변경**: 하나의 PR은 하나의 이슈 또는 하나의 명확한 주제만 다룹니다. 관련 없는 리팩터링·포맷 변경을 섞지 않습니다.
- **이슈 기반 작업**: 이슈의 `영향과 원인`, `근거`, `완료 조건`을 먼저 확인하고, 모든 완료 조건을 충족하도록 구현·검증합니다.
- **테스트 추가**: 버그 수정에는 회귀 테스트를, 신규 기능에는 핵심 동작 검증 테스트를 `tests/*.test.js`에 추가합니다.
- **이슈·PR·커밋 규칙**: 자세한 작성 기준은 [`CONTRIBUTING.md`](CONTRIBUTING.md), [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md), `.github/ISSUE_TEMPLATE/`를 따릅니다.
- **PowerShell에서 `gh` 본문 전달 규칙**: PowerShell의 큰따옴표(`"..."`) 문자열에서는 백틱(`` ` ``)이 이스케이프 문자로 해석되어 마크다운이 깨지므로, `gh pr create`, `gh issue create`, `gh pr edit` 등 본문을 전달할 때는 `--body "..."` 대신 작은따옴표 히어 스트링(`@' ... '@ | gh ... --body-file -`) 또는 파일(`--body-file`)을 사용합니다.
- **기본 브랜치**: 이 저장소의 기본 브랜치는 `master`입니다. 작업 전 최신 `origin/master`를 기준으로 브랜치를 생성합니다.
