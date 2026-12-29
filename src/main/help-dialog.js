import { dialogHeader, icon, openDialog } from '../ui.js';

export function openHelpDialog(optionalResourcesNote) {
  openDialog('action-dialog', `${dialogHeader('설치 및 사용 방법')}
    <div class="action-body usage">
      <p>${icon('camera')}<span><strong>1. 문서나 책을 스캔</strong>카메라를 켜거나 사진을 가져오세요. 펼친 책은 책 모드에서 좌→우 또는 우→좌 순으로 저장할 수 있습니다.</span></p>
      <p>${icon('crop')}<span><strong>2. 확인하고 내보내기</strong>페이지를 보정하고 글자를 인식한 뒤 PDF, JPG, TXT로 저장하세요. ${optionalResourcesNote}. 내 보관함 위쪽에서 이 출처의 예상 사용량과 자동 삭제 방지 상태를 확인하고 지속 저장을 요청할 수 있어요. 오프라인으로 다시 열 수 있는 것과 오래 보관되는 것은 달라요. 브라우저 데이터를 지우기 전 필요한 문서를 내보내세요. 편집을 이어가려면 보관함 위쪽 백업으로 편집 전 원본 사진이 포함된 백업 파일을 만들고, 새 브라우저에서는 백업 복원하기로 되돌릴 수 있어요.</span></p>
      <p>${icon('shield')}<span><strong>3. 홈 화면에 추가</strong>iPhone은 Safari의 공유 메뉴에서 ‘홈 화면에 추가’를 선택하세요. Chrome과 Edge에서는 주소창이나 브라우저 메뉴에서 설치할 수 있습니다. 설치와 카메라에는 HTTPS 또는 localhost가 필요합니다.</span></p>
    </div>`);
}
