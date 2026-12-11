#!/usr/bin/env bash
# =====================================================================
#  US QUANT JEV & 6-MODULE — 0단계: 기존 프로토타입 완전 폐기 스크립트
#  사용법: 로컬에 클론된 GitHub 저장소 루트 폴더에서 실행
#     bash reset_repo.sh
#  (Windows 사용자는 Git Bash에서 실행)
# =====================================================================
set -euo pipefail

# ---- 0) 저장소 루트인지 확인 ---------------------------------------
if [ ! -d ".git" ]; then
  echo "❌ 현재 폴더가 Git 저장소 루트가 아닙니다. 저장소를 클론한 폴더에서 실행하세요."
  exit 1
fi

echo "▶ 원격 최신 상태로 동기화합니다..."
git pull --rebase || echo "⚠ pull 실패(원격 없음 등) — 로컬 기준으로 계속 진행"

# ---- 1) 구버전 핵심 파일 삭제 ---------------------------------------
echo "▶ 구버전 앱 파일 삭제: index.html, engine.js, package.json, package-lock.json"
for f in index.html engine.js package.json package-lock.json; do
  if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then
    git rm -f "$f"
  else
    rm -f "$f"
  fi
done

# ---- 2) 구버전 워크플로우(.yml / .yaml) 전부 삭제 --------------------
echo "▶ .github/workflows/ 내부의 모든 구버전 워크플로우 삭제"
if [ -d ".github/workflows" ]; then
  git rm -rf --ignore-unmatch .github/workflows/ >/dev/null
  rm -rf .github/workflows
fi
mkdir -p .github/workflows

# ---- 3) 로컬 잔여물 정리 --------------------------------------------
echo "▶ node_modules / 빌드 캐시 정리"
rm -rf node_modules

# ---- 4) 삭제 커밋 & 푸시 --------------------------------------------
git add -A
if git diff --cached --quiet; then
  echo "ℹ 삭제할 변경 사항이 없습니다(이미 깨끗한 상태)."
else
  git commit -m "chore: 구버전 프로토타입 및 워크플로우 완전 폐기 (클린 리셋)"
  git push
fi

echo ""
echo "✅ 클린 리셋 완료."
echo "   다음 순서로 새 파일을 넣고 커밋하세요:"
echo "     ./setup.sql                         (Supabase SQL Editor에서 실행용, 저장소 보관 선택)"
echo "     ./package.json"
echo "     ./.github/workflows/quant_schedule.yml"
echo "     ./engine.js      (2단계)"
echo "     ./index.html     (3단계)"
