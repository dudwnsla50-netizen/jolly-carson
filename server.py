# -*- coding: utf-8 -*-
# [Jolly-Carson REST API 웹서버 - SQLite & PostgreSQL 하이브리드 개정판]
# - 작성자: Antigravity
# - 설계 의도:
#   1. 로컬 환경에서는 네트워크 포트 차단이 없고 설정이 가벼운 SQLite3 파일 데이터베이스를 기본 사용합니다.
#   2. Render.com 프로덕션 환경에서는 환경변수 DATABASE_URL을 감지하여 원격 Supabase PostgreSQL 데이터베이스로 자동 전환합니다.
#   3. SQLite와 PostgreSQL 간의 SQL 플레이스홀더 문법 차이(%s vs ?)를 런타임에 자동 번역하는 쿼리 실행 헬퍼를 도입하여 소스 코드 중복을 제거합니다.
#   4. psycopg2.extras.RealDictCursor 및 sqlite3.Row의 리턴 형식을 통일성 있게 제어하여 API 비즈니스 로직을 변경 없이 양방향 지원합니다.
import os
import sys
import io
import math
import json
import base64
import gzip
import sqlite3
import time
import threading
from datetime import datetime, timedelta
import urllib.parse
import urllib.request
import urllib.error
import traceback
import psycopg2
import psycopg2.extras
import re
try:
    from PIL import Image
    PIL_AVAILABLE = True
except ImportError:
    PIL_AVAILABLE = False
from http.server import SimpleHTTPRequestHandler
try:
    from http.server import ThreadingHTTPServer
except ImportError:
    from socketserver import ThreadingTCPServer
    from http.server import HTTPServer
    class ThreadingHTTPServer(ThreadingTCPServer, HTTPServer):
        allow_reuse_address = True

PORT = int(os.environ.get("PORT", 8000))
BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# [설계 의도] 5대 과목 공식 시험범위(data/exam_scopes/*.txt) 및 실제 기출문항 전수 스캔(「」 인용구 추출,
# 2026-09-10 분석)으로 확인된 법령/고시/지침/가이드/표준 목록입니다. "법령·지침 출제 현황" 화면
# (/api/analytics/law-references)에서 실제 기출 인용 건수를 집계할 때 문항 텍스트에서 찾을 검색어
# (patterns)로 사용하고, url은 화면에서 최신판 원문으로 바로 연결하는 데 씁니다. law.go.kr 법령/행정규칙
# URL은 "법령(또는 행정규칙)/이름" 형태로 접속하면 항상 최신(현행) 버전으로 자동 연결됩니다.
# 각 항목: (subjects: 이 문서를 검색할 과목 목록, section: 화면 그룹핑 키, label, patterns, url(미확인 시 None))
LAW_REFERENCE_DOCS = [
    # ===== PM: 1-a. 정보화 및 소프트웨어 관련 법령/고시/가이드 =====
    (["PM"], "1-a", "전자정부법", ["전자정부법"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%A0%84%EC%9E%90%EC%A0%95%EB%B6%80%EB%B2%95"),
    (["PM"], "1-a", "전자정부법 시행령", ["전자정부법 시행령", "전자정부법시행령"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%A0%84%EC%9E%90%EC%A0%95%EB%B6%80%EB%B2%95%20%EC%8B%9C%ED%96%89%EB%A0%B9"),
    (["PM"], "1-a", "지능정보화 기본법", ["지능정보화"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%A7%80%EB%8A%A5%EC%A0%95%EB%B3%B4%ED%99%94%20%EA%B8%B0%EB%B3%B8%EB%B2%95"),
    (["PM"], "1-a", "소프트웨어 진흥법", ["소프트웨어 진흥법", "소프트웨어진흥법", "SW진흥법", "소프트웨어산업 진흥법", "소프트웨어산업진흥법"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%86%8C%ED%94%84%ED%8A%B8%EC%9B%A8%EC%96%B4%20%EC%A7%84%ED%9D%A5%EB%B2%95"),
    (["PM"], "1-a", "소프트웨어 진흥법 시행령", ["소프트웨어 진흥법 시행령", "소프트웨어진흥법시행령", "소프트웨어산업진흥법시행령"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%86%8C%ED%94%84%ED%8A%B8%EC%9B%A8%EC%96%B4%20%EC%A7%84%ED%9D%A5%EB%B2%95%20%EC%8B%9C%ED%96%89%EB%A0%B9"),
    (["PM"], "1-a", "행정기관 및 공공기관 정보시스템 구축·운영 지침", ["구축ㆍ운영 지침", "구축·운영 지침", "구축운영지침", "구축 운영 지침", "구축‧운영"],
     "https://www.law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/%ED%96%89%EC%A0%95%EA%B8%B0%EA%B4%80%EB%B0%8F%EA%B3%B5%EA%B3%B5%EA%B8%B0%EA%B4%80%EC%A0%95%EB%B3%B4%EC%8B%9C%EC%8A%A4%ED%85%9C%EA%B5%AC%EC%B6%95%C2%B7%EC%9A%B4%EC%98%81%EC%A7%80%EC%B9%A8"),
    (["PM"], "1-a", "공공데이터 관리지침", ["공공데이터 관리지침", "공공데이터관리지침"],
     "https://www.law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/%EA%B3%B5%EA%B3%B5%EB%8D%B0%EC%9D%B4%ED%84%B0%20%EA%B4%80%EB%A6%AC%EC%A7%80%EC%B9%A8"),
    (["PM", "DB"], "1-a", "공공데이터의 제공 및 이용 활성화에 관한 법률(공공데이터법)", ["공공데이터의 제공 및 이용 활성화에 관한 법률", "공공데이터법"],
     "https://www.law.go.kr/LSW/lsInfoP.do?lsiSeq=218743"),
    (["PM"], "1-a", "공공기관의 데이터베이스 표준화 지침", ["데이터베이스 표준화 지침", "데이터베이스표준화지침"],
     "https://law.go.kr/LSW//admRulInfoP.do?admRulSeq=2100000255382&chrClsCd=010201"),
    (["PM"], "1-a", "전자정부 웹사이트 품질관리 지침", ["웹사이트 품질관리"],
     "https://www.law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/%EC%A0%84%EC%9E%90%EC%A0%95%EB%B6%80%20%EC%9B%B9%EC%82%AC%EC%9D%B4%ED%8A%B8%20%ED%92%88%EC%A7%88%EA%B4%80%EB%A6%AC%20%EC%A7%80%EC%B9%A8"),
    (["PM"], "1-a", "전자정부 성과관리 지침", ["성과관리 지침", "전자정부 성과관리"],
     "https://www.law.go.kr/LSW/admRulLsInfoP.do?admRulSeq=2100000235358"),
    (["PM"], "1-a", "소프트웨어사업 계약 및 관리감독에 관한 지침", ["계약 및 관리감독", "관리감독에 관한 지침"],
     "https://www.law.go.kr/LSW/admRulLsInfoP.do?admRulId=33440&efYd=0"),
    (["PM"], "1-a", "소프트웨어 프로세스 품질인증 운영에 관한 지침", ["소프트웨어프로세스품질인증", "프로세스 품질인증 운영에 관한 지침"], None),
    (["PM"], "1-a", "정보화사업 단계별 관리점검 가이드", ["단계별 관리점검", "관리점검 가이드", "관리·점검가이드"],
     "https://www.mois.go.kr/frt/bbs/type001/commonSelectBoardArticle.do?bbsId=BBSMSTR_000000000045&nttId=34423"),
    (["PM"], "1-a", "CBD SW개발 표준 산출물관리 가이드", ["산출물관리 가이드", "산출물 관리 가이드", "CBD SW"],
     "https://nia.or.kr/site/nia_kor/ex/bbs/View.do?cbIdx=99852&bcIdx=6453"),
    (["PM"], "1-a", "총사업비 관리지침", ["총사업비 관리지침", "총사업비관리지침"],
     "https://www.law.go.kr/admRulLsInfoP.do?admRulSeq=2100000139729"),
    (["PM"], "1-a", "ISP·ISMP 수립 공통가이드", ["ISP·ISMP", "ISP・ISMP", "ISP․ISMP", "ISPㆍISMP", "ISP‧ISMP"], None),
    (["PM"], "1-a", "클라우드네이티브 정보시스템 구축을 위한 발주자 안내서", ["클라우드네이티브"], None),
    (["PM"], "1-a", "프로젝트관리 표준(ISO21500) 이행가이드", ["ISO21500)이행가이드", "ISO 21500) 이행가이드", "이행가이드"], None),
    (["PM", "SA"], "1-a", "AI 데이터 품질관리 가이드라인", ["데이터 품질관리 가이드라인", "데이터품질관리 가이드라인"],
     "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?cbIdx=26537&bcIdx=28106&parentSeq=28106"),
    (["PM"], "1-a", "고영향 인공지능 판단 가이드라인", ["고영향 인공지능"], None),
    (["PM"], "1-a", "공공부문 초거대AI 도입·활용 가이드라인", ["초거대AI 도입", "초거대AI도입"], None),

    # ===== PM: 1-b. 계약 관련 법령 및 예규 =====
    (["PM"], "1-b", "국가를 당사자로 하는 계약에 관한 법률", ["국가를 당사자로 하는 계약", "국가계약법"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B5%AD%EA%B0%80%EB%A5%BC%EB%8B%B9%EC%82%AC%EC%9E%90%EB%A1%9C%ED%95%98%EB%8A%94%EA%B3%84%EC%95%BD%EC%97%90%EA%B4%80%ED%95%9C%EB%B2%95%EB%A5%A0"),
    (["PM"], "1-b", "국가를 당사자로 하는 계약에 관한 법률 시행령(국가계약법 시행령)", ["국가계약법 시행령", "국가계약법시행령"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B5%AD%EA%B0%80%EB%A5%BC%EB%8B%B9%EC%82%AC%EC%9E%90%EB%A1%9C%ED%95%98%EB%8A%94%EA%B3%84%EC%95%BD%EC%97%90%EA%B4%80%ED%95%9C%EB%B2%95%EB%A5%A0%EC%8B%9C%ED%96%89%EB%A0%B9"),
    (["PM"], "1-b", "국가를 당사자로 하는 계약에 관한 법률 시행규칙", ["계약에 관한 법률 시행규칙"],
     "https://law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B5%AD%EA%B0%80%EB%A5%BC%EB%8B%B9%EC%82%AC%EC%9E%90%EB%A1%9C%ED%95%98%EB%8A%94%EA%B3%84%EC%95%BD%EC%97%90%EA%B4%80%ED%95%9C%EB%B2%95%EB%A5%A0%EC%8B%9C%ED%96%89%EA%B7%9C%EC%B9%99"),
    (["PM"], "1-b", "협상에 의한 계약체결기준", ["협상에 의한 계약체결"],
     "https://www.law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/(%EA%B3%84%EC%95%BD%EC%98%88%EA%B7%9C)%ED%98%91%EC%83%81%EC%97%90%EC%9D%98%ED%95%9C%EA%B3%84%EC%95%BD%EC%B2%B4%EA%B2%B0%EA%B8%B0%EC%A4%80"),
    (["PM"], "1-b", "경쟁적대화에 의한 계약체결기준", ["경쟁적대화", "경쟁적 대화"],
     "https://www.law.go.kr/admRulLsInfoP.do?admRulSeq=2100000184756"),
    (["PM"], "1-b", "용역계약일반조건", ["용역계약일반조건", "용역계약 일반조건"],
     "https://www.law.go.kr/admRulLsInfoP.do?admRulSeq=2100000193215"),
    (["PM"], "1-b", "공동계약운용요령", ["공동계약운용요령", "공동계약 운용요령"],
     "https://law.go.kr/LSW/admRulLsInfoP.do?admRulSeq=2100000224894"),
    (["PM"], "1-b", "민법", ["「민법」", "민법 제"], "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EB%AF%BC%EB%B2%95"),
    (["PM"], "1-b", "지방공기업법", ["지방공기업법"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%A7%80%EB%B0%A9%EA%B3%B5%EA%B8%B0%EC%97%85%EB%B2%95"),

    # ===== PM: 1-c. 대가산정 관련 고시 및 가이드 =====
    (["PM"], "1-c", "엔지니어링사업대가의 기준", ["엔지니어링사업대가", "엔지니어링 사업대가"],
     "https://www.law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/%EC%97%94%EC%A7%80%EB%8B%88%EC%96%B4%EB%A7%81%EC%82%AC%EC%97%85%EB%8C%80%EA%B0%80%EC%9D%98%20%EA%B8%B0%EC%A4%80"),
    (["PM"], "1-c", "소프트웨어사업 대가산정 가이드", ["대가산정 가이드", "대가산정가이드"],
     "https://www.sw.or.kr/site/sw/ex/board/View.do?cbIdx=276"),

    # ===== PM: 1-d. IT거버넌스, CoBIT 등 국외 관련 지침 =====
    (["PM"], "1-d", "IT거버넌스/CoBIT", ["CoBIT", "COBIT", "IT 거버넌스", "IT거버넌스"],
     "https://www.isaca.org/resources/cobit"),

    # ===== PM: 2-a. 감리 법제도 =====
    (["PM"], "2-a", "정보시스템 감리기준", ["정보시스템 감리기준", "정보시스템감리기준"],
     "https://www.law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/%EC%A0%95%EB%B3%B4%EC%8B%9C%EC%8A%A4%ED%85%9C%EA%B0%90%EB%A6%AC%EA%B8%B0%EC%A4%80"),

    # ===== PM: 2-c. 정보시스템 감리 관련 가이드 =====
    (["PM"], "2-c", "정보시스템감리 발주관리가이드", ["발주관리가이드", "발주ㆍ관리가이드", "발주 관리 가이드"],
     "https://www.nia.or.kr/site/nia_kor/ex/bbs/List.do?cbIdx=99860"),
    (["PM"], "2-c", "감리수행가이드", ["감리수행가이드", "감리 수행 가이드", "감리 수행 가이드"],
     "https://www.nia.or.kr/site/nia_kor/ex/bbs/List.do?cbIdx=99860"),
    (["PM"], "2-c", "정보시스템 운영 및 유지보수 감리 점검가이드", ["유지보수 감리", "운영 및 유지보수 감리"],
     "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?cbIdx=99860&bcIdx=19572"),
    (["PM"], "2-c", "정보시스템 감리원 윤리 가이드", ["감리원 윤리"],
     "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?cbIdx=99860&bcIdx=14940"),
    (["PM"], "2-c", "지능정보기술 감리 실무 가이드", ["지능정보기술 감리"], None),
    (["PM"], "2-c", "SW사업자를 위한 정보시스템 감리 준비(및 대응) 가이드", ["사업자를 위한 정보시스템감리", "사업자를 위한 정보시스템 감리"], None),

    # ===== PM: 4-a. 프로젝트관리 관련 표준 및 가이드 =====
    (["PM"], "4-a", "KS A ISO 21500", ["ISO 21500", "ISO21500"],
     "https://www.kssn.net/search/stddetail.do?itemNo=K001010145066"),
    (["PM"], "4-a", "PMBOK Guide", ["PMBOK"],
     "https://www.pmi.org/standards/pmbok"),

    # ===== DB: 관련 법령·지침 (DB.txt에 명시된 항목) =====
    (["DB"], "db-1", "데이터베이스 구축 방법론 v.4.0(NIA, 2014)", ["데이터베이스 구축 방법론"], None),
    (["DB"], "db-1", "공공기관의 데이터베이스 표준화 지침", ["데이터베이스 표준화 지침", "데이터베이스표준화지침"],
     "https://law.go.kr/LSW//admRulInfoP.do?admRulSeq=2100000255382&chrClsCd=010201"),

    # ===== SA: 관련 법령·고시 (기출 전수 스캔으로 발견) =====
    (["SA"], "sa-1", "정보시스템 하드웨어 규모산정지침(TTAK.KO-10.0292)", ["하드웨어 규모산정 지침", "하드웨어규모산정지침"], None),
    (["SA"], "sa-1", "디지털서비스 심사·선정 등에 관한 고시", ["디지털서비스 심사", "디지털서비스심사"],
     "https://law.go.kr/%ED%96%89%EC%A0%95%EA%B7%9C%EC%B9%99/%EB%94%94%EC%A7%80%ED%84%B8%EC%84%9C%EB%B9%84%EC%8A%A4%EC%8B%AC%EC%82%AC%C2%B7%EC%84%A0%EC%A0%95%EB%93%B1%EC%97%90%EA%B4%80%ED%95%9C%EA%B3%A0%EC%8B%9C"),
    (["SA"], "sa-1", "행정기관 및 공공기관 정보자원 통합기준", ["정보자원 통합기준", "정보자원통합기준"],
     "https://www.law.go.kr/LSW/admRulLsInfoP.do?admRulId=72547&efYd=0"),

    # ===== SC: 정보보호·개인정보보호 관련 법규 (기출 전수 스캔으로 발견) =====
    (["SC"], "sc-1", "개인정보보호법", ["개인정보보호법", "개인정보 보호법"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%EB%B3%B4%ED%98%B8%EB%B2%95"),
    (["SC"], "sc-1", "개인정보보호법 시행령", ["개인정보보호법 시행령", "개인정보보호법시행령"],
     "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%EB%B3%B4%ED%98%B8%EB%B2%95%EC%8B%9C%ED%96%89%EB%A0%B9"),
    (["SC"], "sc-1", "전기통신사업법", ["전기통신사업법"],
     "https://law.go.kr/%EB%B2%95%EB%A0%B9/%EC%A0%84%EA%B8%B0%ED%86%B5%EC%8B%A0%EC%82%AC%EC%97%85%EB%B2%95"),
    (["SC"], "sc-1", "개인정보의 기술적·관리적 보호조치 기준", ["기술적·관리적 보호조치", "기술적ㆍ관리적 보호조치"], None),
    (["SC"], "sc-1", "비식별 조치 적정성 평가단", ["비식별 조치 적정성 평가단", "비식별조치 적정성평가단"], None),
]

# [설계 의도] 오답 복습 스케줄러(망각곡선)의 단계별 재복습 간격(일). 오답 시 stage 0으로 리셋되며,
# 정답을 맞힐 때마다 stage가 한 칸씩 올라가 다음 간격이 길어집니다. 배열 길이를 넘어서면 마스터 완료로 간주합니다.
SRS_INTERVAL_DAYS = [1, 3, 7, 14, 30]

# [설계 의도]
# Render.com 배포 환경에 등록될 Supabase 연결 문자열 기본값 설정
# (비밀번호 특수문자 처리를 위해 안전한 인코딩 필터링을 거치게 설계)
SUPABASE_URL_RAW = "postgresql://postgres.sqrnhkhgctfxnxwbiwxp:yj1024word%5E%5E@aws-1-ap-northeast-1.pooler.supabase.com:6543/postgres"
DATABASE_URL_RAW = os.environ.get("DATABASE_URL")

# [설계 변경]
# 로컬에서도 기본적으로 PostgreSQL(Supabase) 데이터베이스에 연결하도록 기본 DB_TYPE을 POSTGRES로 고정합니다.
# 다만 오프라인 환경 등에서 SQLite를 강제로 사용해야 할 경우를 위해 USE_SQLITE 환경변수를 통한 폴백 옵션을 제공합니다.
if os.environ.get("USE_SQLITE") == "true":
    DB_TYPE = "SQLITE"
else:
    DB_TYPE = "POSTGRES"

# [설계 의도] 로컬 개발용 .env 파일 자동 파서 내장 (외부 라이브러리 의존성 배제)
env_file_path = os.path.join(BASE_DIR, ".env")
if os.path.exists(env_file_path):
    try:
        with open(env_file_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    key, val = line.split("=", 1)
                    os.environ[key.strip()] = val.strip().strip('"').strip("'")
    except Exception as env_ex:
        print(f"[Warning] .env 파일 로드 중 실패: {env_ex}")

# [설계 의도] 로컬 개발용 .env 파일 자동 파서 내장 (외부 라이브러리 의존성 배제)
env_file_path = os.path.join(BASE_DIR, ".env")
if os.path.exists(env_file_path):
    try:
        with open(env_file_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    key, val = line.split("=", 1)
                    os.environ[key.strip()] = val.strip().strip('"').strip("'")
    except Exception as env_ex:
        print(f"[Warning] .env 파일 로드 중 실패: {env_ex}")

GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent"
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "")
GEMINI_API_KEY2 = os.environ.get("GEMINI_API_KEY2", "")
GROQ_API_KEY = os.environ.get("GROQ_API_KEY", "")
HF_API_KEY = os.environ.get("HF_API_KEY", "")

class AllProvidersFailedError(RuntimeError):
    """[설계 의도] Gemini/HF/Groq 4중 폴백이 모두 실패했을 때, 어떤 단계에서 무엇 때문에
    실패했는지 보여주는 단계별 logs를 예외 메시지 문자열 하나로 뭉개지 않고 그대로 들고 다니기 위한 예외.
    호출부는 str(e) 대신 e.logs를 통해 "Groq 4차 폴백 호출 중 예외 발생: HTTP 401" 같은 원인 단계를 그대로 확인할 수 있습니다."""
    def __init__(self, message, logs=None):
        super().__init__(message)
        self.logs = logs or []

IMAGE_DATA_URI_PATTERN = re.compile(r'data:image/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)')

# [설계 의도] 지문·보기 띄어쓰기 교정은 애초에 외부 AI API(Gemini/HF/Groq)로 시도했으나, 세 곳
# 백업 API가 전부 동시에 실패(레이트리밋/404)하는 것을 실제 배포 환경에서 확인했습니다. 그렇다고
# 로컬 형태소 분석 라이브러리(Kiwi 등)를 쓰자니 모델 로딩에 300MB+가 필요해 Render 무료 티어
# (512MB)에서 인스턴스가 OOM으로 죽는 것도 재현했습니다. 그래서 외부 API도, 무거운 모델도 없이
# 완전히 로컬에서 즉시 계산되는 사전 기반 방식을 씁니다: 이미 올바르게 띄어쓰기된 1,440개 실제
# 기출 지문에서 추출한 단어 빈도 사전(data/ko_word_dict.txt, "단어\t빈도" 약 5천 개)으로
# 단순 최장 일치(그리디)가 아니라 "빈도 가중 DP(비터비 스타일)" 분할을 씁니다. 그리디 방식은
# 예를 들어 "설계시정규화"를 앞에서부터 욕심내어 자르다가 "시정"(개정/시정 의미)이라는 실존
# 단어에 걸려 "설계 시정 규화"처럼 잘못 끊는 문제가 실측에서 나왔습니다. DP는 전체 구간을
# 단어 빈도의 로그 확률 합으로 비교해 가장 그럴듯한 전체 분할("설계 시 정규화")을 고릅니다.
# 사전에 없는 글자는 큰 페널티를 주고 1글자 단위로도 허용해 "포기하지 않고" 항상 뭔가는
# 반환하되, 모르는 글자가 연속되면 다시 하나로 합쳐 원문 그대로 보존합니다(고유명사 등 보호).
KO_WORD_FREQ = None
KO_WORD_DICT_MAX_LEN = 0
KO_TOTAL_WORD_COUNT = 0
KOREAN_RUN_PATTERN = re.compile(r'[가-힣]+')
UNKNOWN_CHAR_LOG_COST = 25.0  # 사전에 없는 글자 1개를 쓰는 데 부과하는 큰 페널티(비터비 비용)

def load_ko_word_dict():
    global KO_WORD_FREQ, KO_WORD_DICT_MAX_LEN, KO_TOTAL_WORD_COUNT
    if KO_WORD_FREQ is not None:
        return
    KO_WORD_FREQ = {}
    dict_path = os.path.join(BASE_DIR, "data", "ko_word_dict.txt")
    try:
        with open(dict_path, encoding="utf-8") as f:
            for line in f:
                parts = line.rstrip("\n").split("\t")
                if len(parts) != 2:
                    continue
                word, count_str = parts
                if not word or not count_str.isdigit():
                    continue
                count = int(count_str)
                KO_WORD_FREQ[word] = count
                KO_WORD_DICT_MAX_LEN = max(KO_WORD_DICT_MAX_LEN, len(word))
                KO_TOTAL_WORD_COUNT += count
    except FileNotFoundError:
        print(f"[Warning] 띄어쓰기 사전 파일을 찾을 수 없습니다: {dict_path}")

def _word_log_cost(word):
    """단어의 "쓰기 비용"을 음의 로그 확률로 계산합니다. 빈도가 높을수록(자주 쓰이는 단어일수록)
    비용이 낮아(=선택되기 쉬워)집니다. 짧을수록 무조건 유리해지는 것을 막기 위해 길이에 비례한
    작은 보너스도 더해 "정규화"처럼 더 긴 진짜 단어가 "시정"+"규화" 같은 우연한 조각 조합보다
    유리하도록 합니다."""
    count = KO_WORD_FREQ.get(word)
    if count is None:
        return None
    return -math.log(count / KO_TOTAL_WORD_COUNT) - 0.3 * len(word)

def segment_run_viterbi(run):
    """붙어있는 한글 어절 뭉치(run)를 빈도 가중 DP로 분할합니다. best_cost[i] = run[:i]를 만드는
    최소 비용, best_len[i] = 그 최적해에서 마지막으로 쓰인 단어(또는 미상 글자)의 길이."""
    n = len(run)
    best_cost = [0.0] + [float("inf")] * n
    best_len = [0] * (n + 1)

    for i in range(1, n + 1):
        max_len = min(KO_WORD_DICT_MAX_LEN, i)
        for length in range(1, max_len + 1):
            if length == 1:
                # 사전에 1글자짜리 단어는 없으므로(2글자 이상만 수록) 항상 "미상 글자" 취급합니다.
                cost = UNKNOWN_CHAR_LOG_COST
            else:
                cost = _word_log_cost(run[i - length:i])
                if cost is None:
                    continue
            total = best_cost[i - length] + cost
            if total < best_cost[i]:
                best_cost[i] = total
                best_len[i] = length

    # 역추적으로 (단어, 사전에 있었는지 여부) 토큰 목록을 구성합니다.
    tokens = []
    i = n
    while i > 0:
        length = best_len[i] or 1
        word = run[i - length:i]
        tokens.append((word, word in KO_WORD_FREQ))
        i -= length
    tokens.reverse()

    # 사전에 없던 1글자 토큰들이 연속되면 다시 하나로 합쳐, 모르는 고유명사·표현을
    # 글자 단위로 쪼개 띄어쓰지 않고 원래처럼 하나의 덩어리로 보존합니다.
    merged = []
    for word, known in tokens:
        if not known and merged and not merged[-1][1]:
            merged[-1] = (merged[-1][0] + word, False)
        else:
            merged.append((word, known))
    return [word for word, _known in merged]

def auto_space_text(text):
    load_ko_word_dict()
    if not KO_WORD_FREQ or not text:
        return text

    def _replace(match):
        run = match.group(0)
        if len(run) < 6:
            # 6글자 미만은 이미 정상적인 단일 어절일 가능성이 높아 건드리지 않습니다.
            return run
        return ' '.join(segment_run_viterbi(run))

    return KOREAN_RUN_PATTERN.sub(_replace, text)

def extract_and_compress_images(text, images=None, max_images=3, max_dimension=768, jpeg_quality=70):
    """
    [설계 의도] 문항 본문/해설에 base64로 그대로 박혀 있는 이미지(다이어그램·표 등)를
    텍스트 프롬프트에 그대로 넣으면 요청이 지나치게 커지고, AI는 텍스트로는 이미지를
    "보지" 못해 의미도 없습니다. Gemini 멀티모달 API로 이미지 자체를 함께 보내되,
    AI가 내용을 읽어내는 데 필요한 수준으로만 축소·재압축해 전송량을 최소화합니다.
    문항+해설처럼 여러 텍스트에서 이미지를 함께 모을 때는 같은 images 리스트를 넘겨
    total 개수 상한(max_images)이 호출 전체에 걸쳐 누적 적용되게 합니다.
    반환: (이미지 자리를 안내 문구로 치환한 텍스트, [{mime_type, data} ...])
    """
    if images is None:
        images = []

    def _replace(match):
        if not PIL_AVAILABLE or len(images) >= max_images:
            return "(첨부 이미지 - 처리되지 않음)"
        try:
            raw = base64.b64decode(match.group(2))
            with Image.open(io.BytesIO(raw)) as img:
                img = img.convert("RGB")
                img.thumbnail((max_dimension, max_dimension))
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=jpeg_quality)
                images.append({
                    "mime_type": "image/jpeg",
                    "data": base64.b64encode(buf.getvalue()).decode("ascii")
                })
            return f"(첨부 이미지 {len(images)}번 참고)"
        except Exception:
            return "(첨부 이미지 - 처리 실패)"

    cleaned = IMAGE_DATA_URI_PATTERN.sub(_replace, text or "")
    return cleaned, images

def call_gemini_raw_prompt(prompt, timeout=10, images=None):
    logs = []
    model_name = "gemini-3.5-flash"
    keys = [k for k in [GEMINI_API_KEY, GEMINI_API_KEY2] if k]
    if not keys:
        raise ValueError("GEMINI_API_KEY 또는 GEMINI_API_KEY2 환경변수가 비어있거나 감지되지 않았습니다.")

    last_exception = None
    retry_wait_seconds = 1.5
    max_attempts_per_key = 2  # 최초 시도 + 동일 키로 1회 재시도

    parts = [{"text": prompt}]
    for img in (images or []):
        parts.append({"inline_data": {"mime_type": img["mime_type"], "data": img["data"]}})

    for i, api_key in enumerate(keys):
        url = f"{GEMINI_API_URL}?key={api_key}"
        payload = {
            "contents": [{"parts": parts}]
        }

        for attempt in range(1, max_attempts_per_key + 1):
            req = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST"
            )
            attempt_label = f"Gemini API Key #{i+1}" + (f" (재시도 {attempt-1}회차)" if attempt > 1 else "")
            msg_attempt = f"{attempt_label} 호출 시도 중..."
            print(msg_attempt)
            logs.append(msg_attempt)

            is_auth_error = False
            try:
                with urllib.request.urlopen(req, timeout=timeout) as res:
                    data = json.loads(res.read().decode("utf-8"))
                    raw_response = data["candidates"][0]["content"]["parts"][0]["text"].strip()
                    msg_success = f"{attempt_label} 호출 성공!"
                    print(msg_success)
                    logs.append(msg_success)
                    return raw_response, model_name, logs
            except urllib.error.HTTPError as e:
                last_exception = e
                if e.code == 429 or (500 <= e.code < 600):
                    status_type = "429 Too Many Requests" if e.code == 429 else f"HTTP {e.code} Server Error"
                    warn_msg = f"[Warning] {attempt_label} {status_type} 감지."
                else:
                    warn_msg = f"[Warning] {attempt_label} 호출 실패 (HTTP {e.code})."
                print(warn_msg)
                logs.append(warn_msg)
                # 401/403은 재시도해도 풀리지 않는 인증 오류라 대기 없이 바로 다음 키로 넘어감
                is_auth_error = e.code in (401, 403)
            except Exception as e:
                last_exception = e
                warn_msg = f"[Warning] {attempt_label} 예외 발생: {str(e)}"
                print(warn_msg)
                logs.append(warn_msg)

            if is_auth_error:
                break
            if attempt < max_attempts_per_key:
                logs.append(f"-> {retry_wait_seconds}초 대기 후 동일 키로 재시도합니다.")
                time.sleep(retry_wait_seconds)

        if i < len(keys) - 1:
            logs.append(f"-> 백업 API Key #{i+2}로 즉시 전환하여 재시도합니다.")

    # 3차 폴백: Hugging Face (HF_API_KEY)
    if HF_API_KEY:
        msg = "[Warning] 모든 Gemini API Key 제한 또는 지연 감지. Hugging Face Llama-3 3차 폴백 가동합니다..."
        print(msg, flush=True)
        logs.append(msg)
        try:
            hf_response, hf_model, hf_logs = call_huggingface_raw_prompt(prompt, HF_API_KEY)
            logs.extend(hf_logs)
            if hf_response:
                return hf_response, hf_model, logs
        except Exception as hf_ex:
            last_exception = hf_ex
            err_msg = f"[Warning] Hugging Face 3차 폴백 호출 중 예외 발생: {hf_ex}"
            print(err_msg, flush=True)
            logs.append(err_msg)

    # 4차 폴백: Groq (GROQ_API_KEY)
    if GROQ_API_KEY:
        msg = "[Warning] Gemini 및 Hugging Face API 제한 또는 차단 감지. Groq Llama-3.1 4차 폴백 가동합니다..."
        print(msg, flush=True)
        logs.append(msg)
        try:
            groq_response, groq_model, groq_logs = call_groq_raw_prompt(prompt, GROQ_API_KEY)
            logs.extend(groq_logs)
            if groq_response:
                return groq_response, groq_model, logs
        except Exception as groq_ex:
            last_exception = groq_ex
            err_msg = f"[Warning] Groq 4차 폴백 호출 중 예외 발생: {groq_ex}"
            print(err_msg, flush=True)
            logs.append(err_msg)

    last_error_detail = f" (마지막 오류: {last_exception})" if last_exception else ""
    raise AllProvidersFailedError(
        f"모든 Gemini API, Hugging Face 및 Groq 백업 API 호출이 실패했거나 한도를 초과했습니다.{last_error_detail}",
        logs
    )

def call_huggingface_raw_prompt(prompt, hf_key):
    logs = ["Hugging Face Llama-3 3차 폴백 호출 시작..."]
    model_id = "meta-llama/Meta-Llama-3-8B-Instruct"
    url = f"https://api-inference.huggingface.co/models/{model_id}/v1/chat/completions"
    payload = {
        "model": model_id,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": 1000,
        "temperature": 0.2
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {hf_key}",
            "Content-Type": "application/json"
        },
        method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            data = json.loads(res.read().decode("utf-8"))
            response_text = data["choices"][0]["message"]["content"].strip()
            logs.append("Hugging Face Llama-3 호출 성공!")
            return response_text, "llama-3-8b-hf", logs
    except Exception as e:
        logs.append(f"Hugging Face 호출 중 예외 발생: {str(e)}")
        raise e

def call_groq_raw_prompt(prompt, groq_key):
    logs = ["Groq Llama-3.1 4차 폴백 호출 시작..."]
    model_id = "llama-3.1-8b-instant"
    url = "https://api.groq.com/openai/v1/chat/completions"
    payload = {
        "model": model_id,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": 1000,
        "temperature": 0.2
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {groq_key}",
            "Content-Type": "application/json",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        },
        method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            data = json.loads(res.read().decode("utf-8"))
            response_text = data["choices"][0]["message"]["content"].strip()
            logs.append("Groq Llama-3.1 호출 성공!")
            return response_text, model_id, logs
    except Exception as e:
        logs.append(f"Groq 호출 중 예외 발생: {str(e)}")
        raise e

# [설계 의도] call_gemini_raw_prompt가 반환하는 model_name(gemini-3.5-flash/llama-3-8b-hf/
# llama-3.1-8b-instant)과, 규칙 기반 로컬 폴백에서 쓰는 "Fallback Template"을 사람이 읽는
# source 라벨로 통일 매핑합니다. AI 해설/AI 진단 두 기능이 각자 다른 ad-hoc 삼항식으로
# 이 매핑을 잘못 하고 있던 문제(Hugging Face 응답이 GROQ_LLAMA/FALLBACK_TEMPLATE로 잘못
# 표시되던 버그)를 여기서 한 곳으로 모아 고칩니다.
AI_MODEL_SOURCE_LABELS = {
    "gemini-3.5-flash": "GEMINI_AI",
    "llama-3-8b-hf": "HUGGINGFACE_AI",
    "llama-3.1-8b-instant": "GROQ_LLAMA",
    "Fallback Template": "FALLBACK_TEMPLATE",
}

def get_ai_model_source_label(ai_model_used):
    return AI_MODEL_SOURCE_LABELS.get(ai_model_used, "UNKNOWN")

SQLITE_DB_PATH = os.path.join(BASE_DIR, "reports", "exam_db", "jolly_carson.db")

def get_vocab_db_connection():
    """[설계 의도] 단어장(Vocabulary) 테이블은 jolly_carson.db 내에 vocab_ 접두사로 분리되어 있습니다."""
    conn = sqlite3.connect(SQLITE_DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn

_QUESTION_TOPICS_CACHE = {"mtime": None, "data": {}}


def load_question_topics():
    """
    [설계 의도] 문항별 세부 출제 주제 분류(data/question_topics.json)를 읽습니다. 요청마다 파일을 다시 파싱하지 않도록
    메모리에 캐시하되, 파일 수정 시각(mtime)이 바뀌면 다시 읽어 분류를 고친 뒤 서버 재시작 없이 반영되게 합니다.
    파일이 없거나 깨져 있으면 빈 분류를 돌려주어 화면은 칩만 숨기고 정상 동작합니다.
    """
    path = os.path.join(BASE_DIR, "data", "question_topics.json")
    try:
        mtime = os.path.getmtime(path)
        if _QUESTION_TOPICS_CACHE["mtime"] != mtime:
            with open(path, encoding="utf-8") as fh:
                _QUESTION_TOPICS_CACHE["data"] = json.load(fh)
            _QUESTION_TOPICS_CACHE["mtime"] = mtime
    except (OSError, ValueError) as e:
        print(f"[경고] 세부 출제 주제 파일을 읽지 못했습니다: {e}")
        return {}
    return _QUESTION_TOPICS_CACHE["data"]


def _open_pg_connection():
    """[설계 의도] PostgreSQL 연결을 새로 엽니다. URL을 개별 파라미터로 디코딩해 비밀번호 특수문자나
    인코딩으로 인한 오류를 막고, dict 형태로 행을 받도록 RealDictCursor를 씁니다."""
    raw_url = DATABASE_URL_RAW if DATABASE_URL_RAW else SUPABASE_URL_RAW
    parsed = urllib.parse.urlparse(raw_url)
    username = urllib.parse.unquote(parsed.username) if parsed.username else None
    password = urllib.parse.unquote(parsed.password) if parsed.password else None
    dbname = urllib.parse.unquote(parsed.path.lstrip("/")) if parsed.path else None

    conn_kwargs = {
        "dbname": dbname,
        "user": username,
        "password": password,
        "host": parsed.hostname,
        "port": parsed.port or 5432
    }

    if parsed.query:
        query_params = urllib.parse.parse_qs(parsed.query)
        for k, v in query_params.items():
            if v:
                conn_kwargs[k] = v[0]

    conn = psycopg2.connect(**conn_kwargs, cursor_factory=psycopg2.extras.RealDictCursor)
    conn.set_client_encoding('UTF8')
    return conn


# [설계 의도] PostgreSQL 연결 재사용(연결 풀).
# 예전에는 API 요청마다 도쿄 Supabase 서버와 TLS 연결·인증을 새로 맺었습니다. 화면 하나가 API를 3~5개
# 부르면 그만큼 연결 비용이 반복돼 느렸습니다. 다 쓴 연결을 버리지 않고 PG_POOL_MAX_IDLE개까지 보관했다가
# 다음 요청에 다시 씁니다.
# psycopg2.pool.ThreadedConnectionPool은 최대 개수를 넘으면 예외를 던져 요청이 실패하므로 쓰지 않습니다.
# 대신 보관 중인 연결이 없으면 새로 열고(요청이 몰려도 실패하지 않음), 반납 시 보관 칸이 차 있으면 닫습니다.
PG_POOL_MAX_IDLE = 5
# 이 시간(초) 넘게 놀던 연결은 Supabase 풀러나 네트워크가 끊었을 수 있어, 꺼낼 때 SELECT 1로 살아 있는지
# 확인합니다. 최근에 쓴 연결은 확인 없이 바로 써서 왕복 1회를 아낍니다.
PG_POOL_PING_AFTER_SEC = 30
_pg_idle_pool = []  # [(연결, 마지막 반납 시각)]
_pg_pool_lock = threading.Lock()


class PooledPgConnection:
    """[설계 의도] 풀에서 꺼낸 psycopg2 연결을 감싸, 기존 코드의 `with get_db_connection() as conn:`
    사용법을 그대로 유지하면서 블록이 끝나면 연결을 닫지 않고 풀에 돌려줍니다.
    psycopg2의 with 동작과 같게, 예외 없이 끝나면 commit, 예외가 나면 rollback 합니다.
    cursor()/commit()/rollback() 등 나머지 호출은 실제 연결에 그대로 넘깁니다."""

    def __init__(self, raw_conn):
        self._conn = raw_conn

    def __getattr__(self, name):
        return getattr(self._conn, name)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        conn = self._conn
        if conn is None:
            return False
        try:
            if exc_type is None:
                conn.commit()
            else:
                conn.rollback()
        except Exception:
            # 커밋/롤백조차 실패한 연결은 재사용하지 않습니다. 원래 예외가 있으면 그 예외를 우선합니다.
            self._release(discard=True)
            if exc_type is None:
                raise
            return False
        self._release(discard=False)
        return False

    def close(self):
        """기존 코드의 conn.close() 호출도 '풀에 반납'으로 처리합니다(끝나지 않은 트랜잭션은 롤백)."""
        if self._conn is None:
            return
        try:
            self._conn.rollback()
        except Exception:
            self._release(discard=True)
            return
        self._release(discard=False)

    def _release(self, discard):
        conn, self._conn = self._conn, None
        _return_pg_connection(conn, discard)


def _return_pg_connection(conn, discard=False):
    """[설계 의도] 다 쓴 연결을 풀에 돌려줍니다. 끊긴 연결, 트랜잭션이 남은 연결, 보관 칸 초과분은 닫습니다."""
    if conn is None:
        return
    healthy = (not discard and not conn.closed
               and conn.info.transaction_status == psycopg2.extensions.TRANSACTION_STATUS_IDLE)
    if healthy:
        with _pg_pool_lock:
            if len(_pg_idle_pool) < PG_POOL_MAX_IDLE:
                _pg_idle_pool.append((conn, time.monotonic()))
                return
    try:
        conn.close()
    except Exception:
        pass


def _checkout_pg_connection():
    """[설계 의도] 보관 중인 연결이 있으면 꺼내 쓰고, 없거나 모두 끊겨 있으면 새로 엽니다."""
    while True:
        with _pg_pool_lock:
            if not _pg_idle_pool:
                break
            conn, returned_at = _pg_idle_pool.pop()  # 가장 최근에 반납된 연결부터(살아 있을 확률이 높음)
        if conn.closed:
            continue
        if time.monotonic() - returned_at > PG_POOL_PING_AFTER_SEC:
            try:
                with conn.cursor() as cur:
                    cur.execute("SELECT 1")
                conn.rollback()
            except Exception:
                try:
                    conn.close()
                except Exception:
                    pass
                continue
        return conn
    return _open_pg_connection()


def get_db_connection():
    """
    [설계 의도]
    DB_TYPE 설정에 따라 SQLite 커넥션 또는 PostgreSQL 커넥션을 유연하게 반환합니다.
    - PostgreSQL은 연결 풀에서 꺼낸 연결을 PooledPgConnection으로 감싸 돌려줍니다.
      `with get_db_connection() as conn:` 블록이 끝나거나 conn.close()를 부르면 풀에 반납됩니다.
    - SQLite의 경우 Row 객체를 바인딩하여 dict-like 조회를 지원합니다.
    """
    if DB_TYPE == "POSTGRES":
        return PooledPgConnection(_checkout_pg_connection())
    else:
        conn = sqlite3.connect(SQLITE_DB_PATH)
        conn.row_factory = sqlite3.Row
        return conn

from contextlib import contextmanager

@contextmanager
def get_db_cursor(conn):
    """
    [설계 의도]
    sqlite3.Cursor는 일부 Python 버전에서 context manager(with)를 미지원할 수 있습니다.
    psycopg2 커서와 sqlite3 커서 모두 안전하게 with 문으로 사용할 수 있도록 래핑 컨텍스트를 제공합니다.
    """
    cursor = conn.cursor()
    try:
        yield cursor
    finally:
        cursor.close()

def execute_query(cursor, query, params=None):
    """
    [설계 의도]
    PostgreSQL 규격(%s)으로 작성된 SQL 문을 SQLite 실행 규격(?)에 맞춰 실시간으로 포맷팅을 중재합니다.
    이를 통해 데이터베이스 기종이 변경되어도 API 로직 쿼리문을 일관되게 유지할 수 있습니다.
    """
    if DB_TYPE == "SQLITE":
        # SQLite에서는 %s 대신 ? 플레이스홀더를 사용하므로 변환해 줍니다.
        query = query.replace("%s", "?")
    
    if params:
        cursor.execute(query, params)
    else:
        cursor.execute(query)


# JSON 응답을 gzip으로 압축하는 최소 크기(바이트). 이보다 작으면 압축 비용이 이득보다 큽니다.
GZIP_MIN_BYTES = 1024


class JollyCarsonRequestHandler(SimpleHTTPRequestHandler):
    
    def log_message(self, format, *args):
        sys.stderr.write("%s - - [%s] %s\n" %
                         (self.address_string(),
                          self.log_date_time_string(),
                          format%args))

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS, POST")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        # [설계 의도] API 응답은 학습 기록처럼 매번 달라지므로 브라우저에 저장하지 않습니다(no-store).
        # 반면 JS·CSS·문제 이미지 같은 정적 파일까지 no-store로 두면 화면을 옮길 때마다 전부 새로 내려받아
        # 느려집니다. 정적 파일은 no-cache(저장하되 매번 서버에 변경 여부 확인)로 두어, 바뀌지 않은 파일은
        # SimpleHTTPRequestHandler의 Last-Modified/If-Modified-Since 처리로 본문 없는 304만 받게 합니다.
        # 파일을 고치면 수정 시각이 바뀌므로 배포 직후에도 옛 파일이 보이지 않습니다.
        if self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
            self.send_header("Pragma", "no-cache")
            self.send_header("Expires", "0")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(200)
        self.end_headers()

    def do_GET(self):
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path
        query = urllib.parse.parse_qs(parsed_url.query)

        if path.startswith("/api/"):
            self.handle_api(path, query)
        else:
            super().do_GET()

    def do_POST(self):
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path

        if path.startswith("/api/"):
            content_length = int(self.headers.get('Content-Length', 0))
            post_data = self.rfile.read(content_length)
            
            try:
                data = json.loads(post_data.decode('utf-8'))
            except Exception as e:
                self.send_error_response(400, f"Invalid JSON data: {str(e)}")
                return
                
            self.handle_post_api(path, data)
        else:
            self.send_error_response(404, "Not Found")

    def handle_post_api(self, path, data):
        if path == "/api/question/update":
            self.update_question(data)
        elif path == "/api/question/upload-image":
            self.upload_question_image(data)
        elif path == "/api/text/auto-space":
            self.post_auto_space(data)
        elif path == "/api/quiz/submit":
            self.submit_quiz(data)
        elif path == "/api/yearly-exam/submit":
            self.submit_yearly_exam(data)
        elif path == "/api/yearly-exam/sketches/delete":
            self.delete_yearly_exam_sketch(data)
        elif path == "/api/result-sketches/save":
            self.save_result_sketch(data)
        # === 단어장(Vocabulary) POST API 라우팅 ===
        elif path == "/api/vocab/term":
            self.post_vocab_term(data)
        elif path == "/api/vocab/term/update":
            self.update_vocab_term(data)
        elif path == "/api/vocab/term/delete":
            self.delete_vocab_term(data)
        elif path == "/api/vocab/term/star":
            self.toggle_vocab_star(data)
        elif path == "/api/vocab/term/hide":
            self.toggle_vocab_hide(data)
        elif path == "/api/vocab/srs/review":
            self.post_vocab_srs_review(data)
        else:
            self.send_error_response(404, "API Endpoint Not Found")

    def handle_api(self, path, query):
        if path == "/api/dashboard":
            self.get_dashboard(query)
        elif path == "/api/question":
            self.get_question(query)
        elif path == "/api/question/ai-explain":
            self.get_question_ai_explain(query)
        elif path == "/api/questions":
            self.get_questions(query)
        elif path == "/api/quiz/stats":
            self.get_quiz_stats(query)
        elif path == "/api/quiz/total-exp":
            self.get_total_exp(query)
        elif path == "/api/srs/due":
            self.get_srs_due(query)
        elif path == "/api/db-mode":
            self.get_db_mode(query)
        elif path == "/api/analytics/concept-diagnostics":
            self.get_concept_diagnostics(query)
        elif path == "/api/analytics/concept-priority":
            self.get_concept_priority(query)
        elif path == "/api/analytics/concept-forecast":
            self.get_concept_forecast(query)
        elif path == "/api/analytics/topic-forecast":
            self.get_topic_forecast(query)
        elif path == "/api/analytics/law-references":
            self.get_law_references(query)
        elif path == "/api/exam-scopes":
            self.get_exam_scopes(query)
        elif path == "/api/analytics/check-report":
            self.check_analytics_report(query)
        elif path == "/api/yearly-exams":
            self.get_yearly_exams(query)
        elif path == "/api/yearly-exam/questions":
            self.get_yearly_exam_questions(query)
        elif path == "/api/yearly-exam/history":
            self.get_yearly_exam_history(query)
        elif path == "/api/yearly-exam/ai-diagnose":
            self.get_yearly_exam_ai_diagnose(query)
        elif path == "/api/yearly-exam/sketches":
            self.get_yearly_exam_sketches(query)
        elif path == "/api/result-sketches":
            self.get_result_sketch(query)
        elif path == "/api/law-guide":
            self.get_law_guide_content(query)
        # === 단어장(Vocabulary) API 라우팅 ===
        elif path == "/api/vocab/terms":
            self.get_vocab_terms(query)
        elif path == "/api/vocab/term":
            self.get_vocab_term(query)
        elif path == "/api/vocab/topics":
            self.get_vocab_topics(query)
        elif path == "/api/vocab/stats":
            self.get_vocab_stats(query)
        elif path == "/api/vocab/srs/due":
            self.get_vocab_srs_due(query)
        else:
            self.send_error_response(404, "API Endpoint Not Found")

    def get_law_guide_content(self, query):
        """[설계 의도] 지정된 법규/가이드 요약 파일의 한글 텍스트 내용을 안전하게 읽어 반환합니다."""
        try:
            file_name = query.get("file", [None])[0]
            if not file_name:
                self.send_error_response(400, "Missing parameter (file)")
                return
            
            # 디렉토리 순회(Directory Traversal) 공격 차단 유효성 검증
            if ".." in file_name or "/" in file_name or "\\" in file_name:
                self.send_error_response(400, "Invalid file path")
                return

            base_path = "d:/100.lyj/anti_workspace/감리사_시험대비/가이드및법규"
            filepath = os.path.join(base_path, file_name)
            
            if not os.path.exists(filepath):
                self.send_error_response(404, "Law/Guide file not found")
                return

            with open(filepath, "r", encoding="utf-8") as f:
                content = f.read()

            self.send_json_response({
                "success": True,
                "file": file_name,
                "content": content
            })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Error reading law file: {str(e)}")

    def get_exam_scopes(self, query):
        """
        [설계 의도]
        5과목 공식 시험범위(대단원/소단원)를 exam_scope_topics 테이블에서 조회합니다.
        data/exam_scopes/*.txt를 DB화하여, 서버가 로컬 파일 존재 여부와 무관하게(운영 배포 환경 포함)
        시험범위를 일관되게 제공할 수 있도록 합니다.
        """
        try:
            subject = query.get("subject", [None])[0]
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    if subject:
                        sql = """
                            SELECT subject, major_num, major_title, minor_code, minor_title, display_order
                            FROM exam_scope_topics WHERE subject = %s ORDER BY display_order
                        """
                        execute_query(cursor, sql, (subject,))
                    else:
                        sql = """
                            SELECT subject, major_num, major_title, minor_code, minor_title, display_order
                            FROM exam_scope_topics ORDER BY subject, display_order
                        """
                        execute_query(cursor, sql)

                    grouped = {}
                    for row in cursor.fetchall():
                        r = dict(row)
                        r["label"] = f"{r['major_num']}-{r['minor_code']}. {r['minor_title']}"
                        grouped.setdefault(r["subject"], []).append(r)

                    self.send_json_response(grouped)
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Exam scope query error: {str(e)}")

    def get_concept_diagnostics(self, query):
        try:
            with get_db_connection() as conn:
                # [설계 의도]
                # 순환 참조 문제를 완벽하게 회피하고, 초기 구동 성능을 위해
                # 분석 모듈을 호출 함수 시점에 지연 임포트(Lazy Import)합니다.
                from analytics import analyze_student_history
                result = analyze_student_history(conn, DB_TYPE)
                self.send_json_response(result)
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database analytics error: {str(e)}")

    def get_concept_priority(self, query):
        """
        [설계 의도]
        dashboard_mappings에 미리 구축된 공식 출제기준 개념별 12개년/최근3개년 출제빈도와,
        quiz_history(단문항 학습이력) + yearly_exam_history(120제 모의고사 이력)에 누적된
        실제 학습 성과를 개념 단위로 매 요청마다 실시간으로 교차 집계합니다.
        개인 성과 지표는 캐시하지 않으므로, 사용자가 문제를 풀 때마다 다음 조회 시 즉시 갱신됩니다.
        """
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    def parse_json_field(v, default):
                        if v is None or v == "":
                            return default
                        if isinstance(v, (list, dict)):
                            return v
                        try:
                            return json.loads(v)
                        except Exception:
                            return default

                    # 1) 공식 출제기준 개념 메타 (분류되지 않은 "[기타]" 버킷은 제외)
                    sql_concepts = """
                        SELECT subject, concept, category, count, questions
                        FROM dashboard_mappings
                        WHERE dashboard_type = %s AND concept != %s
                    """
                    execute_query(cursor, sql_concepts, ("official", "[기타]"))
                    concept_rows = [dict(r) for r in cursor.fetchall()]

                    # 2) "최근 3개년" 기준점 - exam_questions에 실제 존재하는 최신 연도를 기준으로 계산하여
                    #    매년 새 기출이 반영되어도 하드코딩 없이 자동으로 최신 3개년을 추적합니다.
                    execute_query(cursor, "SELECT MAX(year) as maxy FROM exam_questions")
                    maxy_row = cursor.fetchone()
                    max_year = dict(maxy_row).get("maxy") if maxy_row else None
                    recent_threshold = (max_year - 2) if max_year else 0

                    concept_meta = {}       # (subject, concept) -> 집계 dict
                    qnum_to_concepts = {}   # (subject, year, question_num) -> [concept, ...] (한 문항이 여러 개념에 동시 매핑될 수 있음)

                    for r in concept_rows:
                        subj = r["subject"]
                        concept = r["concept"]
                        qs = parse_json_field(r.get("questions"), [])
                        last3 = sum(1 for q in qs if (q.get("year") or 0) >= recent_threshold)
                        concept_meta[(subj, concept)] = {
                            "subject": subj,
                            "concept": concept,
                            "category": r.get("category"),
                            "exam_count_12y": r.get("count") or 0,
                            "last3yr_count": last3,
                            "my_attempts": 0,
                            "my_wrong": 0,
                            "wrong_questions": {},
                        }
                        for q in qs:
                            qnum_to_concepts.setdefault((subj, q.get("year"), q.get("num")), []).append(concept)

                    # 3) quiz_history(단문항 학습이력) - concept 컬럼에 공식 개념명이 이미 태깅되어 있어 직접 매칭
                    execute_query(cursor, "SELECT subject, concept, total_questions, wrong_count, details FROM quiz_history")
                    for row in cursor.fetchall():
                        d = dict(row)
                        meta = concept_meta.get((d["subject"], d["concept"]))
                        if not meta:
                            continue
                        meta["my_attempts"] += d.get("total_questions") or 0
                        wrong_count = d.get("wrong_count") or 0
                        meta["my_wrong"] += wrong_count
                        if wrong_count > 0:
                            details = parse_json_field(d.get("details"), None)
                            qid = details.get("q_id") if isinstance(details, dict) else None
                            if qid:
                                meta["wrong_questions"][qid] = meta["wrong_questions"].get(qid, 0) + 1

                    # 4) yearly_exam_history(120제 모의고사 이력) - 문항번호를 개념으로 역매핑하여 집계
                    execute_query(cursor, "SELECT exam_year, details FROM yearly_exam_history")
                    for row in cursor.fetchall():
                        d = dict(row)
                        year = d.get("exam_year")
                        details = parse_json_field(d.get("details"), [])
                        for item in details:
                            num = item.get("question_num")
                            if num is None:
                                continue
                            matched_concepts = []
                            subj_hit = None
                            for subj in ("PM", "SE", "DB", "SA", "SC"):
                                cs = qnum_to_concepts.get((subj, year, num))
                                if cs:
                                    matched_concepts = cs
                                    subj_hit = subj
                                    break
                            if not matched_concepts:
                                continue
                            # [설계 의도] 한 문항이 여러 공식 개념에 동시에 매핑된 경우(예: DB의 "SQL"과
                            # "데이터 모델" 개념을 동시에 다루는 문항), 해당 시도/오답을 매핑된 개념 전부에 반영합니다.
                            # 개념 하나에만 크레딧하면 다중 매핑 문항의 취약도가 다른 개념에서는 조용히 누락됩니다.
                            for concept in matched_concepts:
                                meta = concept_meta[(subj_hit, concept)]
                                meta["my_attempts"] += 1
                                if not item.get("is_correct"):
                                    meta["my_wrong"] += 1
                                    qid = f"{year}_{num}"
                                    meta["wrong_questions"][qid] = meta["wrong_questions"].get(qid, 0) + 1

                    # 5) 최종 응답 조립
                    result = []
                    for meta in concept_meta.values():
                        attempts = meta["my_attempts"]
                        wrong = meta["my_wrong"]
                        wrong_rate = round(wrong / attempts * 100, 1) if attempts > 0 else None
                        wrong_q_list = sorted(
                            [{"q_id": qid, "wrong_count": wc} for qid, wc in meta["wrong_questions"].items()],
                            key=lambda x: -x["wrong_count"]
                        )
                        result.append({
                            "subject": meta["subject"],
                            "concept": meta["concept"],
                            "category": meta["category"],
                            "exam_count_12y": meta["exam_count_12y"],
                            "last3yr_count": meta["last3yr_count"],
                            "my_attempts": attempts,
                            "my_wrong": wrong,
                            "my_wrong_rate": wrong_rate,
                            "wrong_questions": wrong_q_list,
                        })

                    # [설계 의도] 오답 TOP 15 등 문항 단위 화면에서 "이 문항이 어떤 개념인지"를 바로 보여줄 수 있도록,
                    # (subject, year, question_num) -> 공식 개념 매핑을 "{year}_{num}" 키의 평면 맵으로도 함께 내려줍니다.
                    # 과목별 문항번호 구간이 서로 겹치지 않으므로 subject 없이 "{year}_{num}" 만으로 충분히 고유합니다.
                    question_concept_map = {}
                    for (subj, year, num), concepts in qnum_to_concepts.items():
                        if year is None or num is None:
                            continue
                        question_concept_map[f"{year}_{num}"] = concepts

                    self.send_json_response({
                        "max_year": max_year,
                        "recent_years_from": recent_threshold,
                        "question_concept_map": question_concept_map,
                        "concepts": result,
                    })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Concept priority analysis error: {str(e)}")

    def get_concept_forecast(self, query):
        """
        [설계 의도] 문항 풀이 화면(오답복습, 모의고사)에서 "이 문항의 개념이 다음 해 시험에 나올 확률"을
        보여주기 위한 개념별 출제 예측입니다. 개념마다 실제 기출 연도별 출제 여부(0/1)에 최근 연도일수록
        큰 가중치(연 0.85배 감쇠)를 주고, 데이터가 적은 개념이 0%/100%로 튀지 않도록 (hit+0.5)/(w+1)로
        평활합니다. 2024~2026년을 직전 연도까지의 데이터로 예측해 보는 백테스트에서 80% 이상으로 예측한
        개념의 약 90%가 실제로 출제되어 보정이 맞는 것을 확인했습니다.
        개인 학습 이력과 무관하고 출제 매핑(dashboard_mappings)만 읽으므로 가볍습니다.
        연습문제 마커인 year=2000(rules.md §11)은 실제 기출이 아니므로 연도 집계에서 제외합니다.
        """
        DECAY = 0.85
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    execute_query(cursor, "SELECT DISTINCT year FROM exam_questions WHERE year != %s", (2000,))
                    years = sorted(int(dict(r)["year"]) for r in cursor.fetchall() if dict(r).get("year"))
                    if not years:
                        self.send_json_response({"target_year": None, "concepts": {}, "question_map": {}})
                        return
                    last_year = years[-1]
                    weights = {y: DECAY ** (last_year - y) for y in years}
                    weight_sum = sum(weights.values())

                    execute_query(
                        cursor,
                        "SELECT subject, concept, questions FROM dashboard_mappings WHERE dashboard_type = %s AND concept != %s",
                        ("official", "[기타]"),
                    )
                    concepts = {}
                    question_map = {}
                    for r in cursor.fetchall():
                        row = dict(r)
                        qs = row.get("questions")
                        if isinstance(qs, str):
                            try:
                                qs = json.loads(qs) if qs else []
                            except Exception:
                                qs = []
                        qs = qs or []

                        per_year = {}
                        for q in qs:
                            y, num = q.get("year"), q.get("num")
                            if y is None or num is None:
                                continue
                            question_map.setdefault(f"{y}_{num}", []).append(row["concept"])
                            if y in weights:
                                per_year[y] = per_year.get(y, 0) + 1

                        hit_weight = sum(weights[y] for y in per_year)
                        prob = (hit_weight + 0.5) / (weight_sum + 1)
                        concepts[row["concept"]] = {
                            "subject": row["subject"],
                            "prob": round(prob * 100),
                            "years_hit": len(per_year),
                            "total_years": len(years),
                            "avg_per_year": round(sum(per_year.values()) / len(years), 1),
                        }

                    self.send_json_response({
                        "target_year": last_year + 1,
                        "concepts": concepts,
                        "question_map": question_map,
                    })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Concept forecast error: {str(e)}")

    def get_topic_forecast(self, query):
        """
        [설계 의도] 문항 풀이 화면(오답복습, 모의고사)에서 "이 문항의 세부 출제 주제가 다음 해 시험에 나올 확률"을
        보여줍니다. 공식 출제기준 개념은 범위가 넓어 대부분 90% 안팎으로 몰려 변별력이 없었기 때문에,
        기출 1,440문항을 180개 세부 주제(예: "리눅스/유닉스 시스템 보안")로 분류한 data/question_topics.json을 씁니다.

        확률은 주제마다 연도별 출제 여부(0/1)에 최근 연도일수록 큰 가중치(연 0.85배 감쇠)를 주고,
        데이터가 적은 주제가 0%/100%로 튀지 않도록 (가중 출제연도 + 0.5) / (가중합 + 1)로 평활한 값입니다.
        (Beta(0.5, 0.5) 사전분포의 사후평균에 지수 감쇠를 결합한 형태)

        기준 연도는 DB가 아니라 분류 파일에 들어 있는 연도에서 정합니다. 새해 기출이 DB에 먼저 들어오고
        아직 분류되지 않은 상태에서 DB 연도를 쓰면, 모든 주제가 "그해 미출제"로 잡혀 확률이 일제히 떨어지기 때문입니다.
        연습문제 마커인 year=2000(rules.md §11)은 문항 매핑에는 포함하되 연도 집계에서는 제외합니다.
        """
        DECAY = 0.85
        try:
            data = load_question_topics()
            topics_meta = data.get("topics", {})
            assignments = data.get("assignments", {})

            years = sorted({int(k.split("_")[0]) for k in assignments if not k.startswith("2000_")})
            if not years:
                self.send_json_response({"target_year": None, "topics": {}, "question_map": {}})
                return
            last_year = years[-1]
            weights = {y: DECAY ** (last_year - y) for y in years}
            weight_sum = sum(weights.values())

            per_topic_years = {}  # topic_id -> {year: 문항 수}
            for key, topic_id in assignments.items():
                year = int(key.split("_")[0])
                if year in weights:
                    counts = per_topic_years.setdefault(topic_id, {})
                    counts[year] = counts.get(year, 0) + 1

            topics = {}
            for topic_id, meta in topics_meta.items():
                counts = per_topic_years.get(topic_id, {})
                hit_weight = sum(weights[y] for y in counts)
                prob = (hit_weight + 0.5) / (weight_sum + 1)
                topics[topic_id] = {
                    "subject": meta.get("subject"),
                    "name": meta.get("name"),
                    "scope": meta.get("scope"),
                    "prob": round(prob * 100),
                    "years": sorted(counts),
                    "total_years": len(years),
                    "question_count": sum(counts.values()),
                }

            self.send_json_response({
                "target_year": last_year + 1,
                "topics": topics,
                "question_map": assignments,
            })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Topic forecast error: {str(e)}")

    def get_law_references(self, query):
        """
        [설계 의도] 5대 과목 공식 시험범위에 나열되거나 실제 기출 전수 스캔으로 발견된 법령/고시/지침/가이드가
        실제 기출문제(연습문제 마커인 year=2000 제외) 본문·해설에 몇 건이나 직접 인용됐는지 과목별로 집계합니다.
        각 문서(LAW_REFERENCE_DOCS)는 자신이 속한 과목(subjects)의 문항에서만 검색합니다 - 예를 들어
        개인정보보호법은 SC 문항에서만 찾고 PM/DB 등 다른 과목 문항은 뒤지지 않습니다.
        문항에 첨부된 base64 이미지 데이터 안에서 검색어와 우연히 겹치는 오탐을 막기 위해 base64 구간은
        먼저 제거하고 검색합니다.
        """
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    sql = """
                        SELECT id, subject, year, question_num, question, explanation
                        FROM exam_questions
                        WHERE year != 2000
                    """
                    execute_query(cursor, sql)
                    rows = [dict(r) for r in cursor.fetchall()]

            base64_pattern = re.compile(r'data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+')
            cleaned_rows = []
            for r in rows:
                text = (r.get("question") or "") + " " + (r.get("explanation") or "")
                text = base64_pattern.sub('', text)
                cleaned_rows.append((r["id"], r["subject"], r["year"], r["question_num"], text))

            result = []
            for subjects, section, label, patterns, url in LAW_REFERENCE_DOCS:
                subject_set = set(subjects)
                matches = []
                for qid, subject, year, qnum, text in cleaned_rows:
                    if subject not in subject_set:
                        continue
                    if any(p in text for p in patterns):
                        matches.append({"id": qid, "subject": subject, "year": year, "question_num": qnum})
                result.append({
                    "subjects": subjects,
                    "section": section,
                    "label": label,
                    "url": url,
                    "count": len(matches),
                    "questions": matches,
                })

            self.send_json_response({"total_questions": len(rows), "documents": result})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Law reference analysis error: {str(e)}")

    def check_analytics_report(self, query):
        """[설계 의도] 오답 분석 리포트 HTML 파일의 존재 여부를 확인합니다 (404 콘솔 로그 노출 차단 방지 목적)."""
        try:
            date_str = query.get("date", [None])[0]
            if not date_str:
                self.send_json_response({"exists": False})
                return
            
            # 파일 규칙: diagnostics_report_YYMMDD.html
            filename = f"diagnostics_report_{date_str}.html"
            filepath = os.path.join(BASE_DIR, "analytics", "output", filename)
            
            exists = os.path.exists(filepath)
            self.send_json_response({"exists": exists})
        except Exception as e:
            traceback.print_exc()
            self.send_json_response({"exists": False})

    def get_db_mode(self, query):
        self.send_json_response({"db_type": DB_TYPE})

    def get_dashboard(self, query):
        subject = query.get("subject", [None])[0]
        dtype = query.get("type", [None])[0]
        
        if not subject or not dtype:
            self.send_error_response(400, "Missing parameters (subject, type)")
            return
            
        subject = subject.upper()
        dtype = dtype.lower()

        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    # SQLite와 PostgreSQL 모두 CAST 및 || 문자열 결합 문법을 안전하게 지원하므로 공통 쿼리를 적용합니다.
                    sql = """
                    SELECT dm.concept, dm.category, dm.count, dm.core_concept, dm.features, dm.scope, 
                           COALESCE(eq.question, dm.rep_question) AS rep_question, 
                           dm.rep_year, dm.rep_num, dm.global_idx, dm.years, dm.questions
                    FROM dashboard_mappings dm
                    LEFT JOIN exam_questions eq ON eq.id = (CAST(dm.rep_year AS VARCHAR) || '_' || CAST(dm.rep_num AS VARCHAR)) 
                                               AND eq.subject = dm.subject
                    WHERE dm.subject = %s AND dm.dashboard_type = %s
                    ORDER BY dm.global_idx ASC
                    """
                    execute_query(cursor, sql, (subject, dtype))
                    rows = cursor.fetchall()
                    
                    data_list = []
                    for row in rows:
                        item = dict(row)
                        item["years"] = json.loads(item["years"]) if item["years"] else []
                        item["questions"] = json.loads(item["questions"]) if item["questions"] else []
                        data_list.append(item)
                        
                    self.send_json_response(data_list)
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def get_question(self, query):
        q_id = query.get("id", [None])[0]
        if not q_id:
            self.send_error_response(400, "Missing parameter (id)")
            return
            
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    sql = """
                        SELECT question, options, answer, explanation, subject, is_new_trend, similar_past_questions, ai_explanation, ai_explanation_model, difficulty AS importance
                        FROM exam_questions
                        WHERE id = %s
                    """
                    execute_query(cursor, sql, (q_id,))
                    row = cursor.fetchone()
                    if row:
                        row_dict = dict(row)
                        raw_answer = row_dict["answer"]
                        
                        if isinstance(raw_answer, int):
                            answer_val = [raw_answer]
                        elif isinstance(raw_answer, str) and raw_answer.strip():
                            try:
                                answer_val = json.loads(raw_answer)
                                if isinstance(answer_val, int):
                                    answer_val = [answer_val]
                            except Exception:
                                if raw_answer.isdigit():
                                    answer_val = [int(raw_answer)]
                                else:
                                    answer_val = []
                        else:
                            answer_val = []

                        # similar_past_questions JSON 파싱 처리
                        sim_past = row_dict.get("similar_past_questions")
                        if sim_past:
                            try:
                                sim_past_val = json.loads(sim_past)
                            except:
                                sim_past_val = []
                        else:
                            sim_past_val = []

                        self.send_json_response({
                            "id": q_id, 
                            "question": row_dict["question"],
                            "options": json.loads(row_dict["options"]) if row_dict["options"] else [],
                            "answer": answer_val,
                            "explanation": row_dict["explanation"],
                            "subject": row_dict["subject"],
                            "is_new_trend": row_dict.get("is_new_trend", 0),
                            "similar_past_questions": sim_past_val,
                            "ai_explanation": row_dict.get("ai_explanation"),
                            "ai_explanation_model": row_dict.get("ai_explanation_model"),
                            "importance": row_dict.get("importance") or "중"
                        })
                    else:
                        self.send_error_response(404, f"Question {q_id} Not Found")
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def get_question_ai_explain(self, query):
        """[설계 의도] 특정 문항에 대해 Gemini AI가 생성한 해설을 반환합니다.
        exam_questions.ai_explanation 컬럼에 캐싱되어 있다면 즉시 반환하고, 없거나
        nocache=true로 강제 갱신 요청이 온 경우에만 Gemini API를 호출해 새로 생성 후 저장합니다.
        기존 수동 작성 해설(explanation 컬럼)은 참고 자료로만 사용하고 절대 덮어쓰지 않습니다."""
        q_id = query.get("id", [None])[0]
        if not q_id:
            self.send_error_response(400, "Missing parameter (id)")
            return

        nocache = query.get("nocache", ["false"])[0].lower() == "true"

        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    sql_select = "SELECT question, options, answer, explanation, ai_explanation, ai_explanation_model FROM exam_questions WHERE id = %s"
                    execute_query(cursor, sql_select, (q_id,))
                    row = cursor.fetchone()
                    if not row:
                        self.send_error_response(404, f"Question {q_id} Not Found")
                        return

                    row_dict = dict(row)
                    cached_explanation = row_dict.get("ai_explanation")
                    cached_model = row_dict.get("ai_explanation_model") or "알 수 없음 (이전 캐시)"

                    if cached_explanation and not nocache:
                        self.send_json_response({
                            "success": True,
                            "ai_explanation": cached_explanation,
                            "ai_model": cached_model,
                            "source": "CACHED",
                            "logs": ["데이터베이스에서 캐싱된 AI 해설 데이터를 즉시 반환했습니다."]
                        })
                        return

                    if not GEMINI_API_KEY:
                        self.send_json_response({
                            "success": False,
                            "ai_explanation": cached_explanation,
                            "ai_model": "None",
                            "error": "서버 환경변수 GEMINI_API_KEY가 설정되지 않았거나 비어있습니다.",
                            "logs": ["Gemini API Key 누락으로 인해 호출이 제한되었습니다."]
                        })
                        return

                    options = json.loads(row_dict["options"]) if row_dict["options"] else []
                    raw_answer = row_dict["answer"]
                    if isinstance(raw_answer, int):
                        answer_list = [raw_answer]
                    elif isinstance(raw_answer, str) and raw_answer.strip():
                        try:
                            parsed_ans = json.loads(raw_answer)
                            answer_list = [parsed_ans] if isinstance(parsed_ans, int) else parsed_ans
                        except Exception:
                            answer_list = [int(raw_answer)] if raw_answer.isdigit() else []
                    else:
                        answer_list = []

                    options_str = "\n".join([f"{i + 1}. {opt}" for i, opt in enumerate(options)])
                    answer_str = ", ".join([f"{a}번" for a in answer_list]) if answer_list else "미등록"
                    existing_explanation = row_dict.get("explanation") or "등록된 해설 없음"

                    # [설계 의도] 지문/기존 해설에 base64로 박혀 있는 이미지(다이어그램·표 등)를
                    # 그대로 텍스트 프롬프트에 넣으면 요청이 과도하게 커지고 AI가 읽지도 못합니다.
                    # 실제로 읽을 수 있는 크기로 압축해 멀티모달 첨부로 함께 보내고,
                    # 프롬프트 본문에는 이미지 자리에 참고 안내 문구만 남깁니다.
                    image_pool = []
                    cleaned_question, image_pool = extract_and_compress_images(row_dict['question'], images=image_pool)
                    cleaned_existing_explanation, image_pool = extract_and_compress_images(existing_explanation, images=image_pool)

                    prompt = f"""당신은 대한민국 '정보시스템 감리사 자격검정' 수험 전문 강사입니다.
아래 기출문제의 정답이 왜 정답인지, 그리고 나머지 오답 보기들은 왜 틀렸는지 수험생이 이해하기 쉽게 해설해 주세요.
문제나 해설에 첨부 이미지가 함께 제공된 경우, 그 이미지(다이어그램·표 등)의 내용도 실제로 참고해서 해설하세요.

[문제]
{cleaned_question}

[보기]
{options_str}

[정답]
{answer_str}

[기존 등록된 참고 해설 (있는 경우 참고만 하고, 그대로 베끼지 말고 더 상세하고 이해하기 쉽게 재구성하세요)]
{cleaned_existing_explanation}

[출력 요구사항]
1. 순수 해설 텍스트만 출력하세요. 마크다운 코드블록(```)이나 JSON 포맷, 불필요한 인사말은 절대 포함하지 마세요.
2. 정답 보기가 정답인 이유를 먼저 명확히 설명한 뒤, 주요 오답 보기가 왜 틀렸는지 간단히 짚어주세요.
3. 전체 5~8줄 이내의 간결하고 명확한 한국어 존댓말 해설로 작성하세요.

해설:"""

                    ai_explanation_generated = ""
                    ai_model_used = "None"
                    conn_logs = []
                    error_msg = ""
                    try:
                        raw_res, ai_model_used, conn_logs = call_gemini_raw_prompt(prompt, images=image_pool)
                        raw_res = raw_res.strip() if raw_res else ""
                        if raw_res.startswith("```"):
                            lines = raw_res.split("\n")
                            if lines[0].startswith("```"):
                                lines = lines[1:]
                            if lines and lines[-1].startswith("```"):
                                lines = lines[:-1]
                            raw_res = "\n".join(lines).strip()
                        ai_explanation_generated = raw_res
                    except Exception as gemini_ex:
                        error_msg = f"API 호출 오류: {str(gemini_ex)}"
                        print(f"[AI Explain] API 호출 오류: {gemini_ex}")
                        traceback.print_exc()
                        conn_logs = getattr(gemini_ex, "logs", None) or conn_logs
                        conn_logs.append(f"최종 통신 오류: {str(gemini_ex)}")

                    if not ai_explanation_generated:
                        self.send_json_response({
                            "success": False,
                            "ai_explanation": cached_explanation,
                            "ai_model": ai_model_used,
                            "error": error_msg or "API 호출 결과가 빈 문자열입니다.",
                            "logs": conn_logs
                        })
                        return

                    sql_update = "UPDATE exam_questions SET ai_explanation = %s, ai_explanation_model = %s WHERE id = %s"
                    execute_query(cursor, sql_update, (ai_explanation_generated, ai_model_used, q_id))
                    conn.commit()

                    self.send_json_response({
                        "success": True,
                        "ai_explanation": ai_explanation_generated,
                        "ai_model": ai_model_used,
                        "source": get_ai_model_source_label(ai_model_used),
                        "logs": conn_logs
                    })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def get_questions(self, query):
        subject = query.get("subject", [None])[0]
        ids_param = query.get("ids", [None])[0]
        if not subject and not ids_param:
            self.send_error_response(400, "Missing parameter (subject or ids)")
            return

        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    base_select = """
                        SELECT id, subject, question, options, answer, explanation, is_new_trend, similar_past_questions, ai_explanation, ai_explanation_model, difficulty AS importance
                        FROM exam_questions
                    """
                    if ids_param:
                        # 법령·지침 현황 화면 등에서 특정 문항 상세만 필요할 때의 소량 배치 조회
                        id_list = [i for i in ids_param.split(",") if i]
                        if not id_list:
                            self.send_json_response({})
                            return
                        placeholders = ", ".join(["%s"] * len(id_list))
                        sql = base_select + f" WHERE id IN ({placeholders})"
                        execute_query(cursor, sql, tuple(id_list))
                    else:
                        subject = subject.upper()
                        if subject == "ALL":
                            # 중요도별 문제 리스트 화면 등 과목 구분 없이 전체 문항이 필요한 경우를 위한 배치 조회
                            sql = base_select + " ORDER BY subject ASC"
                            execute_query(cursor, sql)
                        else:
                            sql = base_select + " WHERE subject = %s"
                            execute_query(cursor, sql, (subject,))
                    rows = cursor.fetchall()

                    data_dict = {}
                    for row in rows:
                        item = dict(row)
                        item["options"] = json.loads(item["options"]) if item["options"] else []
                        item["importance"] = item.get("importance") or "중"

                        raw_answer = item["answer"]
                        if isinstance(raw_answer, int):
                            item["answer"] = [raw_answer]
                        elif isinstance(raw_answer, str) and raw_answer.strip():
                            try:
                                parsed_ans = json.loads(raw_answer)
                                if isinstance(parsed_ans, int):
                                    item["answer"] = [parsed_ans]
                                else:
                                    item["answer"] = parsed_ans
                            except Exception:
                                if raw_answer.isdigit():
                                    item["answer"] = [int(raw_answer)]
                                else:
                                    item["answer"] = []
                        else:
                            item["answer"] = []
                            
                        # similar_past_questions JSON 파싱
                        sim_past = item.get("similar_past_questions")
                        if sim_past:
                            try:
                                item["similar_past_questions"] = json.loads(sim_past)
                            except:
                                item["similar_past_questions"] = []
                        else:
                            item["similar_past_questions"] = []
                            
                        data_dict[item["id"]] = item
                        
                    self.send_json_response(data_dict)
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def post_auto_space(self, data):
        """[설계 의도] 지문/보기 편집창의 "띄어쓰기" 버튼에서 호출됩니다. 처음엔 Gemini API로
        시도했으나 배포 환경에서 Gemini/HF/Groq 백업이 동시에 실패하는 것을 확인했고, 로컬
        형태소 분석 라이브러리(Kiwi 등)는 모델 로딩에 300MB+가 필요해 Render 무료 티어(512MB)를
        OOM으로 죽이는 것도 확인했습니다. 그래서 외부 API도, 무거운 모델도 없는 auto_space_text()
        (자체 기출 데이터 기반 사전 + 최장 일치 분리, 위쪽 정의부 참고)로 완전히 대체했습니다."""
        texts = data.get("texts")
        if not isinstance(texts, list):
            self.send_error_response(400, "Missing or invalid parameter (texts, array required)")
            return

        try:
            spaced = [auto_space_text(t) if isinstance(t, str) and t.strip() else t for t in texts]
            self.send_json_response({"success": True, "texts": spaced})
        except Exception as e:
            traceback.print_exc()
            self.send_json_response({
                "success": False,
                "error": f"띄어쓰기 교정 중 오류가 발생했습니다: {str(e)}",
                "texts": texts
            })

    def update_question(self, data):
        q_id = data.get("id")
        question = data.get("question")
        options = data.get("options")
        answer = data.get("answer")
        explanation = data.get("explanation")
        importance = data.get("importance")
        if importance not in ("상", "중", "하", "예외"):
            importance = "중"

        if not q_id or question is None or options is None:
            self.send_error_response(400, "Missing parameters (id, question, options)")
            return

        try:
            options_json = json.dumps(options, ensure_ascii=False)
            answer_json = json.dumps(answer) if answer and len(answer) > 0 else None

            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    sql = """
                        UPDATE exam_questions
                        SET question = %s, options = %s, answer = %s, explanation = %s, difficulty = %s
                        WHERE id = %s
                    """
                    execute_query(cursor, sql, (question, options_json, answer_json, explanation, importance, q_id))
                    conn.commit()
                    
                    if cursor.rowcount > 0:
                        self.send_json_response({"success": True, "message": "Question updated successfully"})
                    else:
                        self.send_error_response(404, f"Question {q_id} Not Found in database")
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def upload_question_image(self, data):
        """
        [설계 의도]
        문제 편집 화면에서 첨부한 시험지 원본 이미지를 images/ 폴더의 기존 명명 규칙
        ("{연도}_{문항번호}.png")에 맞춰 저장하거나 삭제합니다. yearly_exam.js 등 다른 화면도
        동일 규칙(png 고정)으로 이미지를 조회하므로 확장자는 png로 통일합니다.
        DB 스키마 변경 없이 파일 시스템 경로 규칙만으로 기존 조회 로직과 호환됩니다.
        """
        q_id = data.get("id")
        if not q_id or not re.match(r"^[A-Za-z0-9_-]+$", q_id):
            self.send_error_response(400, "Invalid or missing parameter (id)")
            return

        images_dir = os.path.join(BASE_DIR, "reports", "images")
        save_path = os.path.join(images_dir, f"{q_id}.png")

        try:
            if data.get("delete"):
                if os.path.exists(save_path):
                    os.remove(save_path)
                self.send_json_response({"success": True, "message": "Image removed successfully"})
                return

            image_data = data.get("image_data")
            if not image_data or "," not in image_data:
                self.send_error_response(400, "Missing or invalid parameter (image_data)")
                return

            header, encoded = image_data.split(",", 1)
            mime_match = re.search(r"data:image/([a-zA-Z0-9.+-]+);base64", header)
            mime_subtype = mime_match.group(1).lower() if mime_match else ""
            if mime_subtype != "png":
                self.send_error_response(400, f"Only PNG images are supported (got: {mime_subtype or 'unknown'})")
                return

            image_bytes = base64.b64decode(encoded)
            os.makedirs(images_dir, exist_ok=True)
            with open(save_path, "wb") as f:
                f.write(image_bytes)

            self.send_json_response({"success": True, "message": "Image uploaded successfully"})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Image upload error: {str(e)}")

    def submit_quiz(self, data):
        subject = data.get("subject")
        concept = data.get("concept")
        total_questions = data.get("total_questions")
        correct_count = data.get("correct_count")
        wrong_count = data.get("wrong_count")
        details = data.get("details")
        
        if not subject or not concept or total_questions is None or correct_count is None or wrong_count is None:
            self.send_error_response(400, "Missing parameters for quiz submission")
            return
            
        try:
            details_json = json.dumps(details, ensure_ascii=False) if details else None
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    sql = """
                        INSERT INTO quiz_history (subject, concept, total_questions, correct_count, wrong_count, details)
                        VALUES (%s, %s, %s, %s, %s, %s)
                    """
                    execute_query(cursor, sql, (subject, concept, total_questions, correct_count, wrong_count, details_json))
                    conn.commit()

            # [설계 의도] 오답 복습 스케줄러(망각곡선) 상태 갱신은 quiz_history 커밋이 끝난 뒤,
            # 별도 커넥션으로 처리하여 위 트랜잭션과 분리합니다. 문항 단위 제출(details가 단일 dict)에만 적용됩니다.
            srs_info = None
            if isinstance(details, dict) and details.get("q_id"):
                srs_info = self.update_srs_state(details["q_id"], subject, bool(details.get("is_correct")))

            self.send_json_response({"success": True, "message": "Quiz attempt history saved successfully", "srs": srs_info})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def update_srs_state(self, q_id, subject, is_correct):
        """
        [설계 의도]
        단일 문항 제출(퀴즈 드릴, 오답 복습 세션 등) 전용 진입점입니다. 커넥션을 열고 _apply_srs_update로
        실제 갱신을 위임한 뒤 커밋합니다. 다수 문항을 한 번에 처리해야 하는 경우(연도별 모의고사 제출 등)는
        커넥션을 매번 새로 여는 비용을 피하기 위해 _update_srs_states_batch를 사용하세요.
        반환값은 프론트엔드가 "다음 복습은 며칠 후" 안내를 띄우는 데 사용됩니다.
        """
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    result = self._apply_srs_update(cursor, q_id, subject, is_correct)
                    conn.commit()
                    return result
        except Exception as e:
            traceback.print_exc()
            return None

    def _update_srs_states_batch(self, items):
        """
        [설계 의도]
        연도별 모의고사처럼 한 번의 제출에 여러 문항(최대 120개)이 포함된 경우, 문항마다 별도
        커넥션을 여는 대신 하나의 커넥션/커서로 모두 처리하고 마지막에 한 번만 커밋합니다.
        items는 {"q_id", "subject", "is_correct"} 형태의 dict 리스트입니다.
        """
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    for item in items:
                        self._apply_srs_update(cursor, item["q_id"], item["subject"], item["is_correct"])
                    conn.commit()
        except Exception as e:
            traceback.print_exc()

    def _apply_srs_update(self, cursor, q_id, subject, is_correct):
        """
        [설계 의도]
        문항별 망각곡선 기반 복습 스케줄 상태(srs_review_state)를 갱신하는 실제 로직입니다.
        커넥션/커밋 관리는 호출자(update_srs_state 또는 _update_srs_states_batch)의 책임이며,
        이 메서드는 주어진 cursor로 SELECT/UPDATE/INSERT만 수행합니다.
        - 오답: stage를 0으로 리셋하고 1일 후로 다음 복습을 재예약합니다.
        - 정답: 이전에 한 번이라도 틀려서 추적 중이던 문항에 한해 stage를 한 단계 올리고
          SRS_INTERVAL_DAYS에 따라 다음 복습 간격을 늘립니다. 처음부터 정답을 맞힌 문항은
          추적 대상이 아니므로(스케줄러가 관여할 필요가 없으므로) 아무 것도 하지 않습니다.
        """
        subject = (subject or "DB").upper()
        now = datetime.now()

        execute_query(cursor, "SELECT stage, wrong_streak, review_count FROM srs_review_state WHERE q_id = %s", (q_id,))
        row = cursor.fetchone()
        existing = dict(row) if row else None

        if is_correct:
            if not existing:
                return None

            new_stage = existing["stage"] + 1
            mastered = new_stage >= len(SRS_INTERVAL_DAYS)
            interval_days = None if mastered else SRS_INTERVAL_DAYS[new_stage]
            next_review = now + timedelta(days=3650 if mastered else interval_days)

            execute_query(cursor, """
                UPDATE srs_review_state
                SET stage = %s, next_review_at = %s, review_count = %s, last_result = 'correct', updated_at = %s
                WHERE q_id = %s
            """, (new_stage, next_review, existing["review_count"] + 1, now, q_id))

            return {
                "tracked": True, "mastered": mastered, "stage": new_stage,
                "next_review_at": next_review.isoformat(), "interval_days": interval_days
            }
        else:
            next_review = now + timedelta(days=SRS_INTERVAL_DAYS[0])
            if existing:
                execute_query(cursor, """
                    UPDATE srs_review_state
                    SET stage = 0, next_review_at = %s, wrong_streak = %s, review_count = %s, last_result = 'wrong', updated_at = %s
                    WHERE q_id = %s
                """, (next_review, existing["wrong_streak"] + 1, existing["review_count"] + 1, now, q_id))
            else:
                execute_query(cursor, """
                    INSERT INTO srs_review_state (q_id, subject, stage, next_review_at, wrong_streak, review_count, last_result, updated_at)
                    VALUES (%s, %s, 0, %s, 1, 1, 'wrong', %s)
                """, (q_id, subject, next_review, now))

            return {
                "tracked": True, "mastered": False, "stage": 0,
                "next_review_at": next_review.isoformat(), "interval_days": SRS_INTERVAL_DAYS[0]
            }

    def _fetch_stats_for_subject(self, cursor, subject):
        sql_concept = """
            SELECT concept, 
                   COUNT(*) as attempt_count,
                   SUM(correct_count) as total_correct,
                   SUM(total_questions) as total_solved,
                   MAX(created_at) as last_attempt_at
            FROM quiz_history
            WHERE subject = %s
            GROUP BY concept
        """
        execute_query(cursor, sql_concept, (subject,))
        rows = cursor.fetchall()
        stats_list = []
        for row in rows:
            item = dict(row)
            if item["last_attempt_at"]:
                if isinstance(item["last_attempt_at"], str):
                    pass
                else:
                    item["last_attempt_at"] = item["last_attempt_at"].isoformat()
            total_solved = item["total_solved"]
            item["avg_score"] = round((item["total_correct"] * 100.0 / total_solved), 1) if total_solved > 0 else 0.0
            stats_list.append(item)
            
        sql_summary = """
            SELECT COUNT(*) as total_attempts,
                   SUM(correct_count) as total_correct,
                   SUM(total_questions) as total_solved
            FROM quiz_history
            WHERE subject = %s
        """
        execute_query(cursor, sql_summary, (subject,))
        summary_row = cursor.fetchone()
        summary = dict(summary_row) if summary_row else {"total_attempts": 0, "total_correct": 0, "total_solved": 0}
        
        if summary["total_attempts"] is None: summary["total_attempts"] = 0
        if summary["total_correct"] is None: summary["total_correct"] = 0
        if summary["total_solved"] is None: summary["total_solved"] = 0
        
        summary["avg_score"] = round((summary["total_correct"] * 100.0 / summary["total_solved"]), 1) if summary["total_solved"] > 0 else 0.0
        
        sql_logs = """
            SELECT created_at, concept, total_questions, correct_count, wrong_count, details
            FROM quiz_history
            WHERE subject = %s
            ORDER BY created_at DESC
        """
        execute_query(cursor, sql_logs, (subject,))
        log_rows = cursor.fetchall()
        logs_list = []
        for r in log_rows:
            d = dict(r)
            if d["created_at"]:
                if not isinstance(d["created_at"], str):
                    d["created_at"] = d["created_at"].isoformat()
            logs_list.append(d)
            
        return {
            "summary": summary,
            "concepts": stats_list,
            "logs": logs_list
        }

    def get_quiz_stats(self, query):
        subject = query.get("subject", [None])[0]
        if not subject:
            subject = "ALL"
            
        subject = subject.upper()
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    if subject == "ALL":
                        subjects = ['DB', 'SE', 'PM', 'SA', 'SC']
                        all_results = []
                        for sub in subjects:
                            all_results.append(self._fetch_stats_for_subject(cursor, sub))
                        self.send_json_response(all_results)
                    else:
                        result = self._fetch_stats_for_subject(cursor, subject)
                        self.send_json_response(result)
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def get_total_exp(self, query):
        # [설계 의도]
        # 사용자가 과목별로 경험치(EXP)를 획득하고 관리할 수 있도록, 
        # 쿼리 파라미터로 subject가 제공될 경우 해당 과목의 경험치 정보만 반환합니다.
        # subject가 누락된 경우에는 전체 누적 경험치 정보와 함께 
        # 5대 과목별 개별 경험치 맵(subjects_exp)을 일괄적으로 계산하여 반환합니다.
        # 이 때, 수험생의 동기부여를 위해 오늘 푼 총 문제 수(today_solved)를
        # 로컬 오늘 자정(KST 00:00:00) 기준 쿼리로 산출하여 항상 함께 반환해 줍니다.
        import datetime
        try:
            subject = query.get("subject", [None])[0]
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    # 1. 오늘 푼 총 문항 수(today_solved) 산출 - KST 오늘 자정 기준
                    # DB(created_at)는 UTC 시간으로 기록되므로, KST 기준 오늘 자정을 UTC 시간으로 변환하여 비교합니다.
                    # 이를 통해 서버의 기본 타임존 환경(KST 또는 UTC)에 구애받지 않고 일관된 집계가 가능합니다.
                    utc_now = datetime.datetime.utcnow()
                    kst_now = utc_now + datetime.timedelta(hours=9)
                    kst_today_start = kst_now.replace(hour=0, minute=0, second=0, microsecond=0)
                    utc_today_start = kst_today_start - datetime.timedelta(hours=9)
                    today_start_str = utc_today_start.strftime("%Y-%m-%d %H:%M:%S")

                    sql_today = """
                        SELECT COALESCE(SUM(total_questions), 0) as today_solved
                        FROM quiz_history
                        WHERE created_at >= %s
                    """
                    execute_query(cursor, sql_today, (today_start_str,))
                    row_today = cursor.fetchone()
                    today_solved_quiz = dict(row_today)["today_solved"] if row_today else 0

                    # 년도별 모의고사 오늘 푼 문제 수 조회 (테이블 부재 시 에러 방지용 예외 처리)
                    today_solved_yearly = 0
                    try:
                        sql_today_yearly = """
                            SELECT COALESCE(SUM(total_questions), 0) as today_solved
                            FROM yearly_exam_history
                            WHERE created_at >= %s
                        """
                        execute_query(cursor, sql_today_yearly, (today_start_str,))
                        row_yearly = cursor.fetchone()
                        today_solved_yearly = dict(row_yearly)["today_solved"] if row_yearly else 0
                    except Exception:
                        pass

                    today_solved = today_solved_quiz + today_solved_yearly

                    # 모의고사 이력에서 과목별 맞춘 정답 개수를 집계
                    yearly_correct_by_sub = { 'PM': 0, 'SE': 0, 'DB': 0, 'SA': 0, 'SC': 0 }
                    try:
                        sql_yearly_sums = """
                            SELECT COALESCE(SUM(pm_correct), 0) as pm_sum,
                                   COALESCE(SUM(se_correct), 0) as se_sum,
                                   COALESCE(SUM(db_correct), 0) as db_sum,
                                   COALESCE(SUM(sa_correct), 0) as sa_sum,
                                   COALESCE(SUM(sc_correct), 0) as sc_sum
                            FROM yearly_exam_history
                        """
                        execute_query(cursor, sql_yearly_sums)
                        sum_row = cursor.fetchone()
                        if sum_row:
                            sum_dict = dict(sum_row)
                            yearly_correct_by_sub['PM'] = sum_dict['pm_sum']
                            yearly_correct_by_sub['SE'] = sum_dict['se_sum']
                            yearly_correct_by_sub['DB'] = sum_dict['db_sum']
                            yearly_correct_by_sub['SA'] = sum_dict['sa_sum']
                            yearly_correct_by_sub['SC'] = sum_dict['sc_sum']
                    except Exception as ex_yearly:
                        print("[경고] yearly_exam_history EXP 수집 오류 방어:", ex_yearly)

                    # 특정 과목의 경험치만 조회할 경우
                    if subject:
                        subject = subject.upper()
                        sql = """
                            SELECT COALESCE(SUM(correct_count), 0) as total_exp
                            FROM quiz_history
                            WHERE subject = %s
                        """
                        execute_query(cursor, sql, (subject,))
                        row = cursor.fetchone()
                        total_exp_quiz = dict(row)["total_exp"] if row else 0
                        
                        # 모의고사 맞춘 개수 합산
                        total_exp = total_exp_quiz + yearly_correct_by_sub.get(subject, 0)
                        
                        # 레벨링 계산 공식: 누적 정답 10개당 1 레벨업 (기본 레벨 1)
                        level = (total_exp // 10) + 1
                        exp_in_level = total_exp % 10
                        exp_to_next = 10
                        
                        self.send_json_response({
                            "total_exp": total_exp,
                            "level": level,
                            "exp_in_level": exp_in_level,
                            "exp_to_next": exp_to_next,
                            "subject": subject,
                            "today_solved": today_solved
                        })
                    
                    # 과목 파라미터가 없어서 전체 및 과목별 경험치 맵을 모두 일괄 반환하는 경우 (학습 분석용)
                    else:
                        # 1. 전체 통합 누적 경험치 조회
                        sql_all = """
                            SELECT COALESCE(SUM(correct_count), 0) as total_exp
                            FROM quiz_history
                        """
                        execute_query(cursor, sql_all)
                        row_all = cursor.fetchone()
                        total_exp_quiz = dict(row_all)["total_exp"] if row_all else 0
                        
                        # 모의고사 전체 맞춘 문항 합산
                        total_exp = total_exp_quiz + sum(yearly_correct_by_sub.values())
                        
                        level = (total_exp // 10) + 1
                        exp_in_level = total_exp % 10
                        exp_to_next = 10
                        
                        # 2. 과목별 누적 경험치 조회 및 5대 과목 기본값(0) 매핑
                        sql_subjects = """
                            SELECT subject, COALESCE(SUM(correct_count), 0) as sub_exp
                            FROM quiz_history
                            GROUP BY subject
                        """
                        execute_query(cursor, sql_subjects)
                        rows_sub = cursor.fetchall()
                        
                        # 데이터가 없는 과목도 1레벨(0 EXP)로 안전하게 초기화하며 모의고사 데이터 기본 반영
                        subjects_exp = {}
                        for sub_code in ['DB', 'SE', 'PM', 'SA', 'SC']:
                            sub_exp_init = yearly_correct_by_sub[sub_code]
                            sub_lvl_init = (sub_exp_init // 10) + 1
                            sub_exp_in_lvl_init = sub_exp_init % 10
                            
                            subjects_exp[sub_code] = {
                                "total_exp": sub_exp_init,
                                "level": sub_lvl_init,
                                "exp_in_level": sub_exp_in_lvl_init,
                                "exp_to_next": 10
                            }
                            
                        # 조회된 과목별 실 데이터를 바인딩하여 합산
                        for r in rows_sub:
                            d = dict(r)
                            sub_name = d["subject"].upper()
                            sub_exp_quiz = d["sub_exp"]
                            
                            # 정의된 5대 과목 매핑 내에 있을 경우에만 합산 갱신
                            if sub_name in subjects_exp:
                                sub_exp = sub_exp_quiz + yearly_correct_by_sub.get(sub_name, 0)
                                sub_level = (sub_exp // 10) + 1
                                sub_exp_in_level = sub_exp % 10
                                
                                subjects_exp[sub_name] = {
                                    "total_exp": sub_exp,
                                    "level": sub_level,
                                    "exp_in_level": sub_exp_in_level,
                                    "exp_to_next": 10
                                }
                                
                        self.send_json_response({
                            "total_exp": total_exp,
                            "level": level,
                            "exp_in_level": exp_in_level,
                            "exp_to_next": exp_to_next,
                            "subjects_exp": subjects_exp,
                            "today_solved": today_solved
                        })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def get_srs_due(self, query):
        """
        [설계 의도]
        오답 복습 스케줄러(망각곡선)의 문항별 상태를 과목 단위로 조회합니다. next_review_at이 현재 시각
        이전인 문항은 "오늘 복습 대상(due)"으로, 이후인 문항은 "대기중(upcoming)"으로 분류해 반환합니다.
        마스터 완료(stage가 SRS_INTERVAL_DAYS 길이 이상) 문항은 활성 큐에서 완전히 제외합니다.

        subject=all 로 요청하면 5과목을 한 번의 쿼리로 모아 {"PM": {"due":[...],"upcoming":[...]}, ...}
        형태로 반환합니다. 메인 대시보드/오답 복습 화면이 과목별로 5번 개별 호출하던 것을 1번으로
        합쳐 초기 로딩 시 Postgres 왕복 지연이 5배로 누적되는 문제를 줄이기 위한 배치 모드입니다.
        """
        subject = query.get("subject", [None])[0]
        if not subject:
            self.send_error_response(400, "Missing parameter (subject)")
            return

        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    if subject.lower() == "all":
                        sql = """
                            SELECT q_id, subject, stage, next_review_at, wrong_streak, review_count, last_result
                            FROM srs_review_state
                            WHERE stage < %s
                            ORDER BY subject ASC, next_review_at ASC
                        """
                        execute_query(cursor, sql, (len(SRS_INTERVAL_DAYS),))
                        rows = cursor.fetchall()

                        now = datetime.now()
                        result = {s: {"due": [], "upcoming": []} for s in ("PM", "SE", "DB", "SA", "SC")}

                        for r in rows:
                            item = dict(r)
                            sub_code = item.pop("subject", None)
                            if sub_code not in result:
                                continue
                            next_at_dt = self._parse_srs_datetime(item["next_review_at"], now)
                            item["next_review_at"] = next_at_dt.isoformat()
                            bucket = "due" if next_at_dt <= now else "upcoming"
                            result[sub_code][bucket].append(item)

                        self.send_json_response(result)
                        return

                    subject = subject.upper()
                    sql = """
                        SELECT q_id, stage, next_review_at, wrong_streak, review_count, last_result
                        FROM srs_review_state
                        WHERE subject = %s AND stage < %s
                        ORDER BY next_review_at ASC
                    """
                    execute_query(cursor, sql, (subject, len(SRS_INTERVAL_DAYS)))
                    rows = cursor.fetchall()

                    now = datetime.now()
                    due_list = []
                    upcoming_list = []

                    for r in rows:
                        item = dict(r)
                        next_at_dt = self._parse_srs_datetime(item["next_review_at"], now)
                        item["next_review_at"] = next_at_dt.isoformat()
                        if next_at_dt <= now:
                            due_list.append(item)
                        else:
                            upcoming_list.append(item)

                    self.send_json_response({"due": due_list, "upcoming": upcoming_list})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"SRS schedule query error: {str(e)}")

    def _parse_srs_datetime(self, raw, fallback):
        if isinstance(raw, str):
            try:
                return datetime.fromisoformat(raw.replace(" ", "T"))
            except Exception:
                return fallback
        return raw or fallback

    def get_yearly_exams(self, query):
        """[설계 의도] 기출문제 연도 목록과 유저의 과목별 최고 점수 및 풀이 연습 통계를 요약하여 반환합니다."""
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    # 1. 기출 연도 및 문항 수 목록 조회 (AI 생성 연습문제 마커 연도인 2000년도 포함)
                    sql_years = """
                        SELECT year, COUNT(DISTINCT id) as question_count
                        FROM exam_questions
                        GROUP BY year
                        ORDER BY year DESC
                    """
                    execute_query(cursor, sql_years)
                    year_rows = cursor.fetchall()
                    
                    # 1.5. 신규 기출문제 통계 조회 (연도별/과목별)
                    sql_trends = """
                        SELECT year, subject, COALESCE(SUM(is_new_trend), 0) as new_trend_count, COUNT(*) as total_count
                        FROM exam_questions
                        GROUP BY year, subject
                    """
                    execute_query(cursor, sql_trends)
                    trend_rows = cursor.fetchall()
                    
                    # 2. 모든 모의고사 연습 이력 조회
                    sql_history = """
                        SELECT id, exam_year, score, created_at, details, pm_correct, se_correct, db_correct, sa_correct, sc_correct
                        FROM yearly_exam_history
                    """
                    execute_query(cursor, sql_history)
                    history_rows = cursor.fetchall()
                    
                    # 3. 파이썬 단에서 연도별/과목별 최고 점수 및 통계 집계
                    SUBJECT_RANGES = {
                        'PM': (1, 25, 25.0),
                        'SE': (26, 50, 25.0),
                        'DB': (51, 75, 25.0),
                        'SA': (76, 100, 25.0),
                        'SC': (101, 120, 20.0)
                    }
                    
                    # 연도별 통계 버퍼 초기화
                    stats_by_year = {}
                    for row in year_rows:
                        yr = row["year"]
                        stats_by_year[yr] = {
                            "year": yr,
                            "question_count": row["question_count"],
                            "max_score": 0.0,
                            "practice_count": 0,
                            "last_attempt_at": None,
                            "subject_max_scores": {
                                "PM": 0,
                                "SE": 0,
                                "DB": 0,
                                "SA": 0,
                                "SC": 0
                            },
                            "subject_recent_scores": {
                                "PM": 0,
                                "SE": 0,
                                "DB": 0,
                                "SA": 0,
                                "SC": 0
                            },
                            "subject_last_attempts": {
                                "PM": None,
                                "SE": None,
                                "DB": None,
                                "SA": None,
                                "SC": None
                            },
                            "new_trends": {
                                "total_ratio": 0.0,
                                "total_count": 0,
                                "subjects": {
                                    "PM": {"count": 0, "ratio": 0.0, "practice_count": 0},
                                    "SE": {"count": 0, "ratio": 0.0, "practice_count": 0},
                                    "DB": {"count": 0, "ratio": 0.0, "practice_count": 0},
                                    "SA": {"count": 0, "ratio": 0.0, "practice_count": 0},
                                    "SC": {"count": 0, "ratio": 0.0, "practice_count": 0}
                                }
                            }
                        }
                        
                    # 신규 기출 통계 집계 매핑
                    trends_by_year = {}
                    for row in trend_rows:
                        yr = row["year"]
                        sub = row["subject"]
                        count = row["new_trend_count"]
                        total = row["total_count"]
                        
                        if yr not in trends_by_year:
                            trends_by_year[yr] = {
                                "total_new": 0,
                                "total_questions": 0,
                                "subjects": {}
                            }
                        trends_by_year[yr]["total_new"] += count
                        trends_by_year[yr]["total_questions"] += total
                        trends_by_year[yr]["subjects"][sub] = {
                            "count": count,
                            "total": total,
                            "ratio": round((count / total) * 100.0, 1) if total > 0 else 0.0
                        }
                        
                    for yr in stats_by_year.keys():
                        if yr in trends_by_year:
                            trend_data = trends_by_year[yr]
                            t_new = trend_data["total_new"]
                            t_q = trend_data["total_questions"]
                            
                            stats_by_year[yr]["new_trends"]["total_ratio"] = round((t_new / t_q) * 100.0, 1) if t_q > 0 else 0.0
                            stats_by_year[yr]["new_trends"]["total_count"] = t_new
                            
                            for sub in ["PM", "SE", "DB", "SA", "SC"]:
                                sub_data = trend_data["subjects"].get(sub, {"count": 0, "total": 0, "ratio": 0.0})
                                stats_by_year[yr]["new_trends"]["subjects"][sub] = {
                                    "count": sub_data["count"],
                                    "ratio": sub_data["ratio"],
                                    "practice_count": 0
                                }
                    
                    for hist in history_rows:
                        hist = dict(hist)  # sqlite3.Row는 .get()을 지원하지 않아 dict로 통일
                        yr = hist["exam_year"]
                        score = float(hist["score"]) if hist["score"] is not None else 0.0
                        created_at = hist["created_at"]
                        
                        # created_at이 비어있으면 데이터 결함 예방을 위해 스킵
                        if not created_at:
                            continue
                            
                        if yr not in stats_by_year:
                            continue
                            
                        # 통계 기본값 누적
                        stats_by_year[yr]["practice_count"] += 1
                        if score > stats_by_year[yr]["max_score"]:
                            stats_by_year[yr]["max_score"] = score

                        is_new_recent = False
                        if not stats_by_year[yr]["last_attempt_at"] or created_at > stats_by_year[yr]["last_attempt_at"]:
                            stats_by_year[yr]["last_attempt_at"] = created_at
                            is_new_recent = True

                        # 과목 단독(신규 기출) 연습 회차 집계 - 이 시도가 특정 한 과목의 문항만으로
                        # 구성된 경우(신규 기출 과목별 연습)에만 해당 과목 연습 회차를 1 증가시킵니다.
                        hist_details_raw = hist.get("details")
                        hist_details = []
                        if hist_details_raw:
                            if isinstance(hist_details_raw, str):
                                try:
                                    hist_details = json.loads(hist_details_raw)
                                except Exception:
                                    hist_details = []
                            else:
                                hist_details = hist_details_raw
                            sub_key = self._get_yearly_subject_key(hist_details)
                            if sub_key in stats_by_year[yr]["new_trends"]["subjects"]:
                                stats_by_year[yr]["new_trends"]["subjects"][sub_key]["practice_count"] += 1

                        # 이번 시험 이력에서 실제로 응시된 과목(active_subs) 식별
                        active_subs = set()
                        if hist_details:
                            for q_item in hist_details:
                                q_num = q_item.get("question_num")
                                if q_num is not None:
                                    if 1 <= q_num <= 25: active_subs.add('PM')
                                    elif 26 <= q_num <= 50: active_subs.add('SE')
                                    elif 51 <= q_num <= 75: active_subs.add('DB')
                                    elif 76 <= q_num <= 100: active_subs.add('SA')
                                    elif 101 <= q_num <= 120: active_subs.add('SC')
                        else:
                            # 상세 내용이 없고 120제 전체 시험인 경우 전체 과목 포함으로 간주
                            if hist.get("total_questions") == 120:
                                active_subs = {'PM', 'SE', 'DB', 'SA', 'SC'}

                        # 과목별 점수 산출
                        correct_counts = {
                            'PM': hist.get("pm_correct") or 0,
                            'SE': hist.get("se_correct") or 0,
                            'DB': hist.get("db_correct") or 0,
                            'SA': hist.get("sa_correct") or 0,
                            'SC': hist.get("sc_correct") or 0
                        }
                                        
                        for sub, (start, end, total_num) in SUBJECT_RANGES.items():
                            # 이 풀이 시도의 과목별 정답 개수 (만점 = 해당 과목 문항수)
                            sub_score = correct_counts[sub]
                            if sub_score > stats_by_year[yr]["subject_max_scores"][sub]:
                                stats_by_year[yr]["subject_max_scores"][sub] = sub_score
                            
                            # 해당 과목이 이 풀이 기록에서 응시된 경우에만 과목별 최근 점수 및 최근 시각 갱신
                            if sub in active_subs:
                                sub_last_attempt = stats_by_year[yr]["subject_last_attempts"][sub]
                                if not sub_last_attempt or created_at > sub_last_attempt:
                                    stats_by_year[yr]["subject_last_attempts"][sub] = created_at
                                    stats_by_year[yr]["subject_recent_scores"][sub] = sub_score
                                    
                    # 4. JSON 직렬화에 적합한 데이터 포맷팅
                    data_list = []
                    for yr in sorted(stats_by_year.keys(), reverse=True):
                        item = stats_by_year[yr]
                        if item["last_attempt_at"]:
                            if not isinstance(item["last_attempt_at"], str):
                                item["last_attempt_at"] = item["last_attempt_at"].isoformat()

                        # [설계 의도] 과목별 최근 연습일도 datetime 객체를 문자열로 변환만 하면 정상
                        # 직렬화되는데, 예전에는 이 작업 없이 통째로 삭제해서 연도 단위 날짜만 쓸 수
                        # 있었습니다. 그 결과 한 번도 안 푼 과목에도 다른 과목을 푼 날짜가 잘못
                        # 표시되는 문제가 있어(예: 년도별 120제 리스트 보기), 과목별 값을 그대로 내려줍니다.
                        subject_last_attempts = item.get("subject_last_attempts") or {}
                        for sub_code, attempt_at in subject_last_attempts.items():
                            if attempt_at and not isinstance(attempt_at, str):
                                subject_last_attempts[sub_code] = attempt_at.isoformat()

                        data_list.append(item)
                        
                    self.send_json_response(data_list)
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def get_yearly_exam_questions(self, query):
        """[설계 의도] 특정 연도의 모든 기출문제(120문항)를 번호 순서대로 조회합니다."""
        year_str = query.get("year", [None])[0]
        if not year_str or not year_str.isdigit():
            self.send_error_response(400, "Missing or invalid parameter (year)")
            return
            
        year = int(year_str)
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    sql = """
                        SELECT id, year, subject, question_num, question, options, answer, explanation, is_new_trend, similar_past_questions, ai_explanation, ai_explanation_model, difficulty AS importance
                        FROM exam_questions
                        WHERE year = %s
                        ORDER BY question_num ASC
                    """
                    execute_query(cursor, sql, (year,))
                    rows = cursor.fetchall()

                    data_list = []
                    for row in rows:
                        item = dict(row)
                        item["options"] = json.loads(item["options"]) if item["options"] else []
                        item["importance"] = item.get("importance") or "중"

                        raw_answer = item["answer"]
                        if isinstance(raw_answer, int):
                            item["answer"] = [raw_answer]
                        elif isinstance(raw_answer, str) and raw_answer.strip():
                            try:
                                parsed_ans = json.loads(raw_answer)
                                if isinstance(parsed_ans, int):
                                    item["answer"] = [parsed_ans]
                                else:
                                    item["answer"] = parsed_ans
                            except Exception:
                                if raw_answer.isdigit():
                                    item["answer"] = [int(raw_answer)]
                                else:
                                    item["answer"] = []
                        else:
                            item["answer"] = []
                            
                        # similar_past_questions JSON 파싱
                        sim_past = item.get("similar_past_questions")
                        if sim_past:
                            try:
                                item["similar_past_questions"] = json.loads(sim_past)
                            except:
                                item["similar_past_questions"] = []
                        else:
                            item["similar_past_questions"] = []
                            
                        data_list.append(item)

                    self.send_json_response(data_list)
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def _get_yearly_subject_key(self, details):
        """
        [설계 의도] 문항이 속한 과목은 원래 전역 1~120 문항번호 구간(1-25=PM 등)으로만 추정했으나,
        AI 생성 연습문제(year=2000 마커)처럼 한 과목만의 문항이 25개를 초과하는 경우 구간 추정이
        틀어질 수 있습니다. details 항목에 subject가 실려 있으면 이를 우선 신뢰하고,
        없는 경우(기존에 저장된 실제 기출 이력 등)에만 구간 추정으로 폴백합니다.
        """
        if not details:
            return 'ALL'
        valid_codes = {'PM', 'SE', 'DB', 'SA', 'SC'}
        code_set = set()
        for item in details:
            sub = item.get("subject")
            if sub in valid_codes:
                code_set.add(sub)
                continue
            q_num = item.get("question_num")
            if q_num is not None:
                if 1 <= q_num <= 25: code_set.add('PM')
                elif 26 <= q_num <= 50: code_set.add('SE')
                elif 51 <= q_num <= 75: code_set.add('DB')
                elif 76 <= q_num <= 100: code_set.add('SA')
                elif 101 <= q_num <= 120: code_set.add('SC')

        ordered = [c for c in ['PM', 'SE', 'DB', 'SA', 'SC'] if c in code_set]
        if not ordered or len(ordered) == 5:
            return 'ALL'
        return ','.join(ordered)

    def submit_yearly_exam(self, data):
        """[설계 의도] 사용자가 제출한 모의고사 풀이 기록을 저장하고, 몇 회차인지 계산하여 DB에 기록합니다."""
        exam_year = data.get("exam_year")
        score = data.get("score")
        correct_count = data.get("correct_count")
        total_questions = data.get("total_questions")
        total_time = data.get("total_time")
        question_times = data.get("question_times")
        details = data.get("details")
        
        if exam_year is None or score is None or correct_count is None or total_questions is None or total_time is None:
            self.send_error_response(400, "Missing parameters for yearly exam submission")
            return
            
        # 과목별 정답수 산출
        # [설계 의도] details에 subject가 실려 있으면 이를 우선 신뢰합니다. AI 생성 연습문제
        # (year=2000 마커)처럼 한 과목의 문항 수가 전역 구간(1-25=PM 등)을 벗어날 수 있는 경우,
        # 구간 추정만으로는 다른 과목으로 오분류되어 전체 통계가 오염될 수 있기 때문입니다.
        # subject가 없는 기존 실제 기출 이력은 그대로 구간 추정으로 폴백합니다.
        pm_c = se_c = db_c = sa_c = sc_c = 0
        if details:
            for item in details:
                is_corr = item.get("is_correct", False)
                if not is_corr:
                    continue
                sub = item.get("subject")
                if sub == 'PM': pm_c += 1
                elif sub == 'SE': se_c += 1
                elif sub == 'DB': db_c += 1
                elif sub == 'SA': sa_c += 1
                elif sub == 'SC': sc_c += 1
                else:
                    q_num = item.get("question_num")
                    if q_num is not None:
                        if 1 <= q_num <= 25: pm_c += 1
                        elif 26 <= q_num <= 50: se_c += 1
                        elif 51 <= q_num <= 75: db_c += 1
                        elif 76 <= q_num <= 100: sa_c += 1
                        elif 101 <= q_num <= 120: sc_c += 1

        try:
            question_times_json = json.dumps(question_times) if question_times is not None else None
            details_json = json.dumps(details, ensure_ascii=False) if details else None
            
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    # 1. 기존 연습 횟수(practice_count) 구하기 - 같은 년도 및 같은 과목 필터링
                    current_sub_key = self._get_yearly_subject_key(details)
                    sql_hist = "SELECT details FROM yearly_exam_history WHERE exam_year = %s"
                    execute_query(cursor, sql_hist, (exam_year,))
                    hist_rows = cursor.fetchall()
                    
                    matching_count = 0
                    for row in hist_rows:
                        row_details_raw = dict(row)["details"]
                        if row_details_raw:
                            if isinstance(row_details_raw, str):
                                try:
                                    row_details = json.loads(row_details_raw)
                                except Exception:
                                    row_details = []
                            else:
                                row_details = row_details_raw
                            
                            if self._get_yearly_subject_key(row_details) == current_sub_key:
                                matching_count += 1
                                
                    practice_count = matching_count + 1
                    
                    # 2. 결과 삽입
                    sql_insert = """
                        INSERT INTO yearly_exam_history (exam_year, practice_count, score, correct_count, total_questions, total_time, question_times, details, pm_correct, se_correct, db_correct, sa_correct, sc_correct)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """
                    if DB_TYPE == "POSTGRES":
                        sql_insert = sql_insert.rstrip() + " RETURNING id"
                    execute_query(cursor, sql_insert, (exam_year, practice_count, score, correct_count, total_questions, total_time, question_times_json, details_json, pm_c, se_c, db_c, sa_c, sc_c))
                    if DB_TYPE == "POSTGRES":
                        history_id = dict(cursor.fetchone())["id"]
                    else:
                        history_id = cursor.lastrowid

                    # 3. 풀이 중 지문 위에 남긴 펜 필기(문항별 획 좌표 JSON)를 이력 id에 묶어 저장합니다.
                    #    상세 화면을 열 때만 필요하므로 무거운 이력 목록(details)과 분리된 테이블에 둡니다.
                    for q_num, sketch_json in self._normalize_yearly_sketches(data.get("sketches")):
                        execute_query(cursor,
                            "INSERT INTO yearly_exam_sketches (history_id, question_num, strokes) VALUES (%s, %s, %s)",
                            (history_id, q_num, sketch_json))
                    conn.commit()

            # [설계 의도] 연도별 모의고사의 오답/정답도 오답 복습 스케줄러(SRS) 큐에 동일하게 반영합니다.
            # 최대 120문항을 한 번에 처리하므로, 문항마다 커넥션을 새로 여는 update_srs_state 대신
            # 커넥션 하나를 재사용하는 _update_srs_states_batch로 일괄 처리합니다.
            if details:
                srs_items = []
                for item in details:
                    q_id = item.get("q_id")
                    q_num = item.get("question_num")
                    if not q_id or q_num is None:
                        continue
                    subject_code = None
                    if 1 <= q_num <= 25: subject_code = "PM"
                    elif 26 <= q_num <= 50: subject_code = "SE"
                    elif 51 <= q_num <= 75: subject_code = "DB"
                    elif 76 <= q_num <= 100: subject_code = "SA"
                    elif 101 <= q_num <= 120: subject_code = "SC"
                    if not subject_code:
                        continue
                    srs_items.append({"q_id": q_id, "subject": subject_code, "is_correct": bool(item.get("is_correct"))})
                if srs_items:
                    self._update_srs_states_batch(srs_items)

            self.send_json_response({
                "success": True,
                "message": "Yearly exam attempt saved successfully",
                "practice_count": practice_count,
                "history_id": history_id
            })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    # 펜 필기 저장 한도: 문항당 / 제출 1회당 (JSON 문자열 길이 기준)
    SKETCH_MAX_PER_QUESTION = 400 * 1024
    SKETCH_MAX_PER_SUBMIT = 4 * 1024 * 1024

    def _normalize_yearly_sketches(self, sketches):
        """[설계 의도] 클라이언트가 보낸 { 문항번호: {w, h, order, strokes} } 를 검증해 (문항번호, JSON 문자열) 목록으로 바꿉니다.
        형식이 어긋나거나 한도를 넘는 문항은 건너뛰어, 필기 때문에 채점 결과 저장 자체가 실패하지 않게 합니다."""
        if not isinstance(sketches, dict):
            return []
        out = []
        total = 0
        for key, value in sketches.items():
            try:
                q_num = int(key)
            except (TypeError, ValueError):
                continue
            if not isinstance(value, dict) or not isinstance(value.get("strokes"), list) or not value["strokes"]:
                continue
            sketch_json = json.dumps(value, separators=(",", ":"))
            if len(sketch_json) > self.SKETCH_MAX_PER_QUESTION or total + len(sketch_json) > self.SKETCH_MAX_PER_SUBMIT:
                print(f"[sketch] 문항 {q_num} 필기가 저장 한도를 넘어 건너뜁니다 ({len(sketch_json)} bytes).")
                continue
            total += len(sketch_json)
            out.append((q_num, sketch_json))
        return out

    def get_yearly_exam_sketches(self, query):
        """[설계 의도] 모의고사 이력 1건에 남긴 문항별 펜 필기를 { 문항번호: 필기 } 로 반환합니다(결과 화면 보기 전용)."""
        history_id_str = query.get("history_id", [None])[0]
        if not history_id_str or not history_id_str.isdigit():
            self.send_error_response(400, "Missing or invalid parameter (history_id)")
            return
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    execute_query(cursor,
                        "SELECT question_num, strokes FROM yearly_exam_sketches WHERE history_id = %s",
                        (int(history_id_str),))
                    rows = cursor.fetchall()
            sketches = {}
            for row in rows:
                item = dict(row)
                try:
                    sketches[str(item["question_num"])] = json.loads(item["strokes"])
                except Exception:
                    continue
            self.send_json_response({"sketches": sketches})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    RESULT_SKETCH_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{1,100}$")

    def get_result_sketch(self, query):
        """[설계 의도] 학습상세분석(결과 화면)에서 문항 위에 남긴 펜 필기 1건을 반환합니다.
        key는 "이력 id_문항 번호" 형식이며, 태블릿에서 쓴 필기를 PC 등 다른 기기에서도 보기 위해 서버에 둡니다."""
        key = query.get("key", [None])[0]
        if not key or not self.RESULT_SKETCH_KEY_RE.match(key):
            self.send_error_response(400, "Missing or invalid parameter (key)")
            return
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    execute_query(cursor, "SELECT strokes FROM result_sketches WHERE sketch_key = %s", (key,))
                    row = cursor.fetchone()
            sketch = None
            if row:
                try:
                    sketch = json.loads(dict(row)["strokes"])
                except Exception:
                    sketch = None
            self.send_json_response({"sketch": sketch})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def save_result_sketch(self, data):
        """[설계 의도] 결과 화면 펜 필기 1건을 저장(덮어쓰기)하거나, data가 비어 있으면 삭제합니다."""
        key = data.get("key") if isinstance(data, dict) else None
        if not isinstance(key, str) or not self.RESULT_SKETCH_KEY_RE.match(key):
            self.send_error_response(400, "Missing or invalid parameter (key)")
            return
        value = data.get("data")
        sketch_json = None
        if isinstance(value, dict) and isinstance(value.get("strokes"), list) and value["strokes"]:
            sketch_json = json.dumps(value, separators=(",", ":"))
            if len(sketch_json) > self.SKETCH_MAX_PER_QUESTION:
                self.send_error_response(413, "Sketch too large")
                return
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    execute_query(cursor, "DELETE FROM result_sketches WHERE sketch_key = %s", (key,))
                    if sketch_json is not None:
                        execute_query(cursor,
                            "INSERT INTO result_sketches (sketch_key, strokes, updated_at) VALUES (%s, %s, CURRENT_TIMESTAMP)",
                            (key, sketch_json))
                    conn.commit()
            self.send_json_response({"ok": True, "deleted": sketch_json is None})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def delete_yearly_exam_sketch(self, data):
        """[설계 의도] 모의고사 풀이 중 남긴 펜 필기 중 한 문항분을 지웁니다(학습상세분석의 "내 풀이 필기" 삭제)."""
        try:
            history_id = int(data.get("history_id"))
            question_num = int(data.get("question_num"))
        except (TypeError, ValueError, AttributeError):
            self.send_error_response(400, "Missing or invalid parameter (history_id, question_num)")
            return
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    execute_query(cursor,
                        "DELETE FROM yearly_exam_sketches WHERE history_id = %s AND question_num = %s",
                        (history_id, question_num))
                    conn.commit()
            self.send_json_response({"ok": True})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def get_yearly_exam_history(self, query):
        """[설계 의도] 전체 모의고사 연습 이력 목록을 반환합니다."""
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    sql = """
                        SELECT id, created_at, exam_year, practice_count, score, correct_count, total_questions, total_time, details 
                        FROM yearly_exam_history 
                        ORDER BY created_at DESC
                    """
                    execute_query(cursor, sql)
                    rows = cursor.fetchall()
                    
                    data_list = []
                    for row in rows:
                        item = dict(row)
                        if item["created_at"]:
                            if not isinstance(item["created_at"], str):
                                item["created_at"] = item["created_at"].isoformat()
                        data_list.append(item)
                        
                    self.send_json_response(data_list)
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database error: {str(e)}")

    def get_yearly_exam_ai_diagnose(self, query):
        """[설계 의도] 지정된 모의고사 풀이 이력에 대해 AI 취약 진단 및 처방 가이드를 반환합니다. 
        캐싱되어 있다면 즉시 반환하고, 없으면 Gemini API를 호출해 생성 후 저장합니다."""
        history_id_str = query.get("id", [None])[0]
        if not history_id_str or not history_id_str.isdigit():
            self.send_error_response(400, "Missing or invalid parameter (id)")
            return

        history_id = int(history_id_str)
        try:
            with get_db_connection() as conn:
                with get_db_cursor(conn) as cursor:
                    # 1. 기존 캐시 여부 확인
                    sql_select = "SELECT score, correct_count, total_questions, total_time, details, exam_year, ai_desc, ai_rec, ai_diagnose_model FROM yearly_exam_history WHERE id = %s"
                    execute_query(cursor, sql_select, (history_id,))
                    row = cursor.fetchone()
                    
                    if not row:
                        self.send_error_response(404, "Exam history not found")
                        return
                        
                    row_dict = dict(row)
                    ai_desc = row_dict.get("ai_desc")
                    ai_rec = row_dict.get("ai_rec")
                    ai_diagnose_model = row_dict.get("ai_diagnose_model") or "알 수 없음 (이전 캐시)"
                    
                    nocache = query.get("nocache", ["false"])[0].lower() == "true"
                    if ai_desc and ai_rec and not nocache:
                        # 캐시 반환
                        self.send_json_response({
                            "success": True,
                            "ai_analysis": {
                                "desc": ai_desc,
                                "recommendation": ai_rec,
                                "ai_model": ai_diagnose_model,
                                "source": "CACHED",
                                "logs": ["데이터베이스에서 캐싱된 AI 정밀 진단 결과를 즉시 반환했습니다."]
                            }
                        })
                        return
                        
                    # 2. 캐시가 없으면 Gemini API를 호출하여 생성
                    # API Key가 없으면 로컬 룰에 따른 폴백 값을 생성하여 반환 및 저장합니다.
                    score = row_dict.get("score", 0)
                    correct_count = row_dict.get("correct_count", 0)
                    total_questions = row_dict.get("total_questions", 120)
                    total_time = row_dict.get("total_time", 0) or 0
                    exam_year = row_dict.get("exam_year", 2025)
                    details_raw = row_dict.get("details", "")
                    
                    details = []
                    if details_raw:
                        try:
                            details = json.loads(details_raw) if isinstance(details_raw, str) else details_raw
                        except Exception:
                            details = []

                    # 과목별 풀이 소요 시간 및 병목/오답 문항 상세 분석 가공
                    subject_times = {'PM': [], 'SE': [], 'DB': [], 'SA': [], 'SC': []}
                    target_q_nums = []
                    
                    if details:
                        for item in details:
                            q_num = item.get("question_num")
                            elapsed = item.get("elapsed_time", 0)
                            is_corr = item.get("is_correct", False)
                            
                            if q_num is not None:
                                sub = None
                                if 1 <= q_num <= 25: sub = 'PM'
                                elif 26 <= q_num <= 50: sub = 'SE'
                                elif 51 <= q_num <= 75: sub = 'DB'
                                elif 76 <= q_num <= 100: sub = 'SA'
                                elif 101 <= q_num <= 120: sub = 'SC'
                                
                                if sub and elapsed is not None:
                                    subject_times[sub].append(elapsed)
                                    
                                # 오답이거나 풀이 시간이 90초 이상인 경우
                                if not is_corr or (elapsed and elapsed >= 90):
                                    target_q_nums.append(q_num)
                                    
                    subject_avg_times = {}
                    for sub, times in subject_times.items():
                        if times:
                            subject_avg_times[sub] = round(sum(times) / len(times), 1)
                        else:
                            subject_avg_times[sub] = 0.0
                            
                    # 토큰 절약을 위해 최대 15개로 슬라이싱
                    target_q_nums = target_q_nums[:15]
                    detailed_questions = []
                    
                    if target_q_nums:
                        try:
                            placeholders = ", ".join(["%s"] * len(target_q_nums))
                            sql_questions = f"""
                                SELECT question_num, subject, question, answer
                                FROM exam_questions
                                WHERE year = %s AND question_num IN ({placeholders})
                                ORDER BY question_num ASC
                            """
                            params = [exam_year] + target_q_nums
                            execute_query(cursor, sql_questions, tuple(params))
                            q_rows = cursor.fetchall()
                            
                            details_map = {item.get("question_num"): item for item in details} if details else {}
                            
                            for q_row in q_rows:
                                q_row_dict = dict(q_row)
                                q_num = q_row_dict["question_num"]
                                item_detail = details_map.get(q_num, {})
                                
                                user_ans = item_detail.get("user_answer", [])
                                elapsed = item_detail.get("elapsed_time", 0)
                                is_corr = item_detail.get("is_correct", False)
                                
                                question_text = q_row_dict["question"]
                                if len(question_text) > 350:
                                    question_text = question_text[:350] + "..."
                                    
                                raw_ans = q_row_dict["answer"]
                                correct_ans_str = str(raw_ans)
                                
                                detailed_questions.append({
                                    "num": q_num,
                                    "sub": q_row_dict["subject"],
                                    "question": question_text,
                                    "correct_answer": correct_ans_str,
                                    "user_answer": str(user_ans[0]) if user_ans else "미마킹",
                                    "elapsed": elapsed,
                                    "is_correct": is_corr
                                })
                        except Exception as q_ex:
                            print(f"[AI Diagnose] 오답 상세 정보 조회 오류: {q_ex}")
                            traceback.print_exc()
                            
                    # 과목별 정답 분석 수행
                    pm_t = pm_c = se_t = se_c = db_t = db_c = sa_t = sa_c = sc_t = sc_c = 0
                    for item in details:
                        q_num = item.get("question_num")
                        is_corr = item.get("is_correct", False)
                        if q_num is not None:
                            if 1 <= q_num <= 25:
                                pm_t += 1
                                if is_corr: pm_c += 1
                            elif 26 <= q_num <= 50:
                                se_t += 1
                                if is_corr: se_c += 1
                            elif 51 <= q_num <= 75:
                                db_t += 1
                                if is_corr: db_c += 1
                            elif 76 <= q_num <= 100:
                                sa_t += 1
                                if is_corr: sa_c += 1
                            elif 101 <= q_num <= 120:
                                sc_t += 1
                                if is_corr: sc_c += 1
                                
                    normal_correct = normal_total = new_trend_correct = new_trend_total = 0
                    # new_trend_mapping 불러오기 (없는 경우 대비)
                    new_trend_mapping = {}
                    try:
                        mapping_path = os.path.join(BASE_DIR, "reports", "js", "data", "new_trend_mapping.js")
                        if os.path.exists(mapping_path):
                            with open(mapping_path, "r", encoding="utf-8") as f:
                                mapping_content = f.read()
                                matches = re.findall(r'"(\d{4}_\d+)":\s*(\d)', mapping_content)
                                for k, v in matches:
                                    new_trend_mapping[k] = int(v)
                    except Exception as ex:
                        print(f"new_trend_mapping 로드 오류: {ex}")
                        
                    for item in details:
                        q_num = item.get("question_num")
                        is_corr = item.get("is_correct", False)
                        if q_num is not None:
                            qid = f"{exam_year}_{q_num}"
                            is_new = new_trend_mapping.get(qid, 0) == 1
                            if is_new:
                                new_trend_total += 1
                                if is_corr: new_trend_correct += 1
                            else:
                                normal_total += 1
                                if is_corr: normal_correct += 1
                                
                    normal_pct = round((normal_correct / normal_total) * 100.0) if normal_total > 0 else 0
                    new_trend_pct = round((new_trend_correct / new_trend_total) * 100.0) if new_trend_total > 0 else 0
                    
                    ai_desc_generated = ""
                    ai_rec_generated = ""
                    ai_error_msg = ""
                    
                    if GEMINI_API_KEY:
                        # 시간 및 상세 문항 분석 데이터 조립
                        time_details_str = ""
                        for dq in detailed_questions:
                            status_str = "맞춤(시간초과)" if dq["is_correct"] else "오답"
                            time_details_str += f"""
- 문항 {dq['num']}번 (과목: {dq['sub']}) [{status_str}]
  * 문제 지문 일부: {dq['question']}
  * 정답: {dq['correct_answer']}번 / 수험생이 선택한 답: {dq['user_answer']}번
  * 이 문제를 푸는 데 걸린 시간: {dq['elapsed']}초
"""
                        
                        time_info_prompt = f"""
[시험 소요 시간 및 문제별 상세 분석 데이터]
- 총 시험 소요 시간: {total_time // 60}분 {total_time % 60}초
- 과목별 평균 풀이 소요 시간: PM({subject_avg_times['PM']}초), SE({subject_avg_times['SE']}초), DB({subject_avg_times['DB']}초), SA({subject_avg_times['SA']}초), SC({subject_avg_times['SC']}초)
- 주요 시간 지체(90초 이상) 및 오답 문항 상세 분석 리스트:
{time_details_str if time_details_str else "시간 초과 및 오답 문항이 존재하지 않습니다."}
"""

                        # Gemini Prompt 작성
                        prompt = f"""
당신은 대한민국 최고 수준의 '정보시스템 감리사 자격검정 수험 진단 시스템'입니다.
수험생이 치른 {exam_year}년도 모의고사 성적표, 그리고 문제별 풀이 소요 시간과 오답 상세 내역 데이터를 바탕으로, 냉철하고 실질적인 학습 취약점 진단서와 시간 안배 및 시간 부족 극복을 위한 추천 가이드를 작성해 주세요.

[시험 결과 요약]
- 총 문항 수: {total_questions}문항 중 {correct_count}문항 정답 (맞춤 환산 점수: {score}점)
- 일반 기출 영역 정답률: {normal_pct}% ({normal_correct}/{normal_total})
- 신규 트렌드/법규 영역 정답률: {new_trend_pct}% ({new_trend_correct}/{new_trend_total})

[과목별 정답률 세부 내역]
- 감리 및 사업관리(PM): {round((pm_c/pm_t)*100.0) if pm_t > 0 else 0}% ({pm_c}/{pm_t})
- 소프트웨어공학(SE): {round((se_c/se_t)*100.0) if se_t > 0 else 0}% ({se_c}/{se_t})
- 데이터베이스(DB): {round((db_c/db_t)*100.0) if db_t > 0 else 0}% ({db_c}/{db_t})
- 시스템 아키텍처(SA): {round((sa_c/sa_t)*100.0) if sa_t > 0 else 0}% ({sa_c}/{sa_t})
- 보안(SC): {round((sc_c/sc_t)*100.0) if sc_t > 0 else 0}% ({sc_c}/{sc_t})

{time_info_prompt}

[출력 요구사항]
1. 반드시 아래의 JSON 포맷 형식을 정확히 준수하여 응답하세요.
2. 백틱 기호(```json)나 여타 텍스트(설명글 등)를 절대 덧붙이지 마십시오. 순수 JSON 텍스트만 출력해야 합니다.
3. 'desc'는 수험생의 학습 패턴, 약점 단원, 일반 기출 대비 신규 기술 영역에서의 취약성과 더불어 **각 문제별 소요 시간을 종합 분석한 시간 부족 원인(특정 과목/단원에서의 지체 현상, 정답 추론 과정에서의 불필요한 생각의 지체 등) 및 실전 시간 배분 현황**을 4~5줄 분량의 예리한 분석글로 짚어내야 합니다. (한국어로 격식 있는 조언 투)
4. 'recommendation'은 향후 어떤 가이드나 과목을 어떻게 회독해야 하는지뿐 아니라 **실전 시험 시간 부족을 극복하기 위해 문제를 포기하거나 넘기는 타이밍, 문항당 적정 시간 사수법 등 구체적인 시간 안배 행동 지침**을 2~3줄 분량의 구체적인 조언으로 처방해야 합니다.
5. 오직 실제로 시험을 치른 과목(문항 수(분모)가 0보다 큰 과목)들에 대해서만 데이터 분석과 처방을 작성하세요. 시험에 포함되지 않아 풀지 않은 과목(문항 수가 0개인 과목)에 대해서는 진단되지 않았다거나 추가 평가가 필요하다는 식의 불필요한 언급을 일절 배제해 주십시오.

[응답 JSON 스키마 포맷]
{{
  "desc": "이 수험생은 소프트웨어공학의 복잡한 계산식 영역(임계경로 등)에서 잦은 오답과 함께 문제당 평균 110초 이상의 지체 현상을 보여 전체적인 시간 관리에 빨간불이 켜졌습니다. 반면 보안 과목은 트렌드 법규를 빠르게 파악(평균 45초)하여 고득점을 올렸으나, 일부 일반 기출 보안 문항에서는 기본 암기 미비로 시간을 끌다 오답을 냈습니다.",
  "recommendation": "소프트웨어공학 계산 문제는 1회독 시 즉시 패스하여 마지막에 풀고, 보안 과목은 기출 핵심 고시 키워드를 3초 두뇌 매핑법으로 회독하여 일반 기출 풀이 시간을 40초 이내로 단축하는 연습을 반복하세요."
}}

최종 JSON 응답:"""
                        ai_model_used = "None"
                        conn_logs = []
                        try:
                            raw_ai_res, ai_model_used, conn_logs = call_gemini_raw_prompt(prompt, timeout=18)
                            if not raw_ai_res:
                                ai_error_msg = "Gemini API 호출 결과가 빈 문자열입니다."
                            else:
                                # 백틱 블록 제거
                                raw_ai_res = raw_ai_res.strip()
                                if raw_ai_res.startswith("```"):
                                    lines = raw_ai_res.split("\n")
                                    if lines[0].startswith("```"):
                                        lines = lines[1:]
                                    if lines[-1].startswith("```"):
                                        lines = lines[:-1]
                                    raw_ai_res = "\n".join(lines).strip()
                                try:
                                    ai_data = json.loads(raw_ai_res)
                                    ai_desc_generated = ai_data.get("desc", "").strip()
                                    ai_rec_generated = ai_data.get("recommendation", "").strip()
                                except Exception as parse_ex:
                                    ai_error_msg = f"API 응답 JSON 파싱 실패: {str(parse_ex)}. 원본 응답: {raw_ai_res}"
                                    print(f"API 응답 JSON 파싱 실패: {parse_ex}")
                                    conn_logs.append(f"JSON 파싱 실패: {str(parse_ex)}")
                        except Exception as gemini_ex:
                            ai_error_msg = f"API 호출 오류: {str(gemini_ex)}"
                            print(f"[AI Diagnose] API 호출 오류: {gemini_ex}")
                            traceback.print_exc()
                            conn_logs = getattr(gemini_ex, "logs", None) or conn_logs
                            conn_logs.append(f"최종 통신 오류: {str(gemini_ex)}")
                    else:
                        ai_error_msg = "서버 환경변수 GEMINI_API_KEY가 설정되지 않았거나 비어있습니다."
                        conn_logs = ["Gemini API Key 누락으로 인해 호출이 제한되었습니다."]
                                
                    # 폴백 로직
                    if not ai_desc_generated or not ai_rec_generated:
                        ai_model_used = "Fallback Template"
                        if normal_pct >= 80 and new_trend_pct < 50:
                            ai_desc_generated = "기존 기출 회독 상태는 양호하나 최신 법제도 개정이나 생소한 신규 기술 트렌드에 약점을 보입니다."
                            ai_rec_generated = "💡 <b>처방 가이드:</b> <code>감리사_시험대비/가이드및법규</code> 폴더의 최신 고시 준수 가이드 및 공공데이터 지침서 등을 중심으로 신기술 트렌드를 집중 보완하십시오."
                        elif normal_pct >= 80 and new_trend_pct >= 80:
                            ai_desc_generated = "기출의 완성도와 최신 트렌드 대응력이 균형 있게 최상위권에 도달했습니다."
                            ai_rec_generated = "💡 <b>처방 가이드:</b> 실전 모드에서 실수를 방지하고 문항당 평균 40초 이내로 풀이 속도를 단축하는 훈련에 힘쓰십시오."
                        else:
                            ai_desc_generated = "디테일한 암기(수식 계산, 표준 표기 규칙 등)의 정확성이 부족하여 전형적인 기출 패턴에서 오답이 잦습니다."
                            ai_rec_generated = "💡 <b>처방 가이드:</b> 확실한 득점원 확보를 위해 데이터베이스 정규화 공식, PMBOK 임계경로(Critical Path) 계산식 및 오답 노트를 중심으로 회독 수를 높이십시오."
                        
                    # 3. 데이터베이스에 캐시 업데이트
                    sql_update = "UPDATE yearly_exam_history SET ai_desc = %s, ai_rec = %s, ai_diagnose_model = %s WHERE id = %s"
                    execute_query(cursor, sql_update, (ai_desc_generated, ai_rec_generated, ai_model_used, history_id))
                    conn.commit()
                    
                    self.send_json_response({
                        "success": True,
                        "ai_analysis": {
                            "desc": ai_desc_generated,
                            "recommendation": ai_rec_generated,
                            "ai_model": ai_model_used,
                            "source": get_ai_model_source_label(ai_model_used),
                            "error_detail": ai_error_msg,
                            "logs": conn_logs
                        }
                    })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Database diagnosis error: {str(e)}")

    # ==========================================
    # 단어장(Vocabulary) API 핸들러 메서드
    # [설계 의도] jolly_carson.db 내 vocab_ 접두사 테이블에 대해 CRUD, 검색, 토픽 트리,
    # SM-2 스페이스드 리피티션 복습 기능을 제공합니다.
    # ==========================================

    def _vocab_topic_descendant_ids(self, cursor, topic_id):
        """[설계 의도] 대분류 토픽 선택 시, 그 아래 모든 소분류까지 포함해 필터링하기 위한 id 목록을 구합니다."""
        cursor.execute("SELECT id FROM vocab_topics WHERE parent_id = ?", (topic_id,))
        child_ids = [r["id"] for r in cursor.fetchall()]
        return [topic_id] + child_ids

    def _resolve_vocab_topic_id(self, cursor, subject, topic_major, topic_minor):
        """[설계 의도] 대분류/소분류 이름으로 vocab_topics 노드를 찾거나 없으면 새로 만들어 topic_id를 반환합니다."""
        cursor.execute(
            "SELECT id FROM vocab_topics WHERE subject = ? AND parent_id IS NULL AND name = ?",
            (subject, topic_major)
        )
        row = cursor.fetchone()
        if row:
            major_id = row["id"]
        else:
            cursor.execute(
                "INSERT INTO vocab_topics (subject, name, parent_id) VALUES (?, ?, NULL)",
                (subject, topic_major)
            )
            major_id = cursor.lastrowid

        if not topic_minor:
            return major_id

        cursor.execute(
            "SELECT id FROM vocab_topics WHERE subject = ? AND parent_id = ? AND name = ?",
            (subject, major_id, topic_minor)
        )
        row = cursor.fetchone()
        if row:
            return row["id"]

        cursor.execute(
            "INSERT INTO vocab_topics (subject, name, parent_id) VALUES (?, ?, ?)",
            (subject, topic_minor, major_id)
        )
        return cursor.lastrowid

    def get_vocab_terms(self, query):
        """[설계 의도] 과목/토픽(대·소분류)/검색어로 필터링된 용어 목록을 반환합니다."""
        try:
            subject = query.get("subject", [None])[0]
            topic_id = query.get("topic_id", [None])[0]
            search = query.get("q", [None])[0]
            sort = query.get("sort", ["term_ko"])[0]
            starred_only = query.get("starred", ["false"])[0].lower() == "true"
            trash = query.get("trash", ["false"])[0].lower() == "true"

            conn = get_vocab_db_connection()
            cursor = conn.cursor()

            sql = """
                SELECT trm.*, s.ease_factor, s.interval_days, s.repetitions, s.next_review_at, s.last_reviewed_at,
                       tp.name AS topic_own_name, tp.parent_id AS topic_parent_id, ptp.name AS topic_parent_name
                FROM vocab_terms trm
                LEFT JOIN vocab_srs_state s ON trm.id = s.term_id
                JOIN vocab_topics tp ON trm.topic_id = tp.id
                LEFT JOIN vocab_topics ptp ON tp.parent_id = ptp.id
                WHERE 1=1
            """
            params = []

            if subject:
                sql += " AND trm.subject = ?"
                params.append(subject.upper())

            if trash:
                # 휴지통 보기: 숨긴 용어만, 토픽 구분 없이 전체 표시
                sql += " AND trm.is_hidden = 1"
            else:
                sql += " AND trm.is_hidden = 0"
                if topic_id:
                    ids = self._vocab_topic_descendant_ids(cursor, int(topic_id))
                    sql += f" AND trm.topic_id IN ({','.join('?' * len(ids))})"
                    params.extend(ids)

            if search:
                sql += " AND (trm.term_ko LIKE ? OR trm.term_en LIKE ? OR trm.abbreviation LIKE ? OR trm.definition LIKE ?)"
                like_val = f"%{search}%"
                params.extend([like_val, like_val, like_val, like_val])
            if starred_only:
                sql += " AND trm.is_starred = 1"

            # 정렬
            sort_map = {
                "term_ko": "trm.term_ko ASC",
                "term_en": "trm.term_en ASC",
                "recent": "trm.created_at DESC",
                "frequency": "trm.frequency DESC, trm.term_ko ASC",
                "topic": "ptp.name ASC, tp.name ASC, trm.term_ko ASC"
            }
            sql += f" ORDER BY {sort_map.get(sort, 'trm.term_ko ASC')}"

            cursor.execute(sql, params)
            rows = cursor.fetchall()

            terms = []
            for row in rows:
                d = dict(row)
                # 대분류/소분류 이름 도출 (자기 토픽에 parent가 없으면 본인이 대분류)
                if d["topic_parent_id"]:
                    d["topic_major"] = d["topic_parent_name"]
                    d["topic_minor"] = d["topic_own_name"]
                else:
                    d["topic_major"] = d["topic_own_name"]
                    d["topic_minor"] = None
                del d["topic_own_name"], d["topic_parent_id"], d["topic_parent_name"]

                # related_keywords / source JSON 파싱
                if d.get("related_keywords"):
                    try:
                        d["related_keywords"] = json.loads(d["related_keywords"])
                    except Exception:
                        d["related_keywords"] = []
                else:
                    d["related_keywords"] = []

                if d.get("source"):
                    try:
                        d["source"] = json.loads(d["source"])
                    except Exception:
                        d["source"] = [d["source"]]
                else:
                    d["source"] = []

                terms.append(d)

            conn.close()
            self.send_json_response({"success": True, "terms": terms, "count": len(terms)})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def get_vocab_term(self, query):
        """[설계 의도] 단일 용어의 상세 정보를 반환합니다."""
        try:
            term_id = query.get("id", [None])[0]
            if not term_id:
                self.send_error_response(400, "Missing parameter (id)")
                return

            conn = get_vocab_db_connection()
            cursor = conn.cursor()
            cursor.execute("""
                SELECT trm.*, s.ease_factor, s.interval_days, s.repetitions, s.next_review_at, s.last_reviewed_at,
                       tp.name AS topic_own_name, tp.parent_id AS topic_parent_id, ptp.name AS topic_parent_name
                FROM vocab_terms trm
                LEFT JOIN vocab_srs_state s ON trm.id = s.term_id
                JOIN vocab_topics tp ON trm.topic_id = tp.id
                LEFT JOIN vocab_topics ptp ON tp.parent_id = ptp.id
                WHERE trm.id = ?
            """, (term_id,))
            row = cursor.fetchone()

            if not row:
                conn.close()
                self.send_error_response(404, f"Term {term_id} not found")
                return

            d = dict(row)
            if d["topic_parent_id"]:
                d["topic_major"] = d["topic_parent_name"]
                d["topic_minor"] = d["topic_own_name"]
            else:
                d["topic_major"] = d["topic_own_name"]
                d["topic_minor"] = None
            del d["topic_own_name"], d["topic_parent_id"], d["topic_parent_name"]

            if d.get("related_keywords"):
                try:
                    d["related_keywords"] = json.loads(d["related_keywords"])
                except Exception:
                    d["related_keywords"] = []
            else:
                d["related_keywords"] = []

            if d.get("source"):
                try:
                    d["source"] = json.loads(d["source"])
                except Exception:
                    d["source"] = [d["source"]]
            else:
                d["source"] = []

            # 복습 이력도 함께 반환
            cursor.execute("SELECT quality, reviewed_at FROM vocab_review_log WHERE term_id = ? ORDER BY reviewed_at DESC LIMIT 20", (term_id,))
            d["review_history"] = [dict(r) for r in cursor.fetchall()]

            conn.close()
            self.send_json_response({"success": True, "term": d})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def post_vocab_term(self, data):
        """[설계 의도] 새 용어를 수동으로 추가합니다. 대분류(topic_major)는 필수, 소분류(topic_minor)는 선택입니다."""
        try:
            term_ko = data.get("term_ko", "").strip()
            definition = data.get("definition", "").strip() or "뜻을 입력해주세요."
            subject = data.get("subject", "PM").strip().upper()
            topic_major = data.get("topic_major", "기타").strip() or "기타"
            topic_minor = (data.get("topic_minor") or "").strip() or None

            if not term_ko:
                self.send_error_response(400, "term_ko는 필수입니다.")
                return

            conn = get_vocab_db_connection()
            cursor = conn.cursor()

            topic_id = self._resolve_vocab_topic_id(cursor, subject, topic_major, topic_minor)

            related_kw = data.get("related_keywords", [])
            related_kw_json = json.dumps(related_kw, ensure_ascii=False) if related_kw else None

            source = data.get("source", [])
            if isinstance(source, str):
                source = [source] if source.strip() else []
            source_json = json.dumps(source, ensure_ascii=False) if source else None

            cursor.execute("""
                INSERT INTO vocab_terms (term_ko, term_en, abbreviation, definition, subject, topic_id, frequency, related_keywords, source)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                term_ko,
                data.get("term_en", "").strip() or None,
                data.get("abbreviation", "").strip() or None,
                definition,
                subject,
                topic_id,
                int(data.get("frequency", 1) or 1),
                related_kw_json,
                source_json
            ))

            term_id = cursor.lastrowid

            # SRS 초기 상태 생성
            cursor.execute("""
                INSERT INTO vocab_srs_state (term_id, ease_factor, interval_days, repetitions, next_review_at)
                VALUES (?, 2.5, 0, 0, datetime('now', 'localtime'))
            """, (term_id,))

            conn.commit()
            conn.close()
            self.send_json_response({"success": True, "id": term_id, "message": "용어가 추가되었습니다."})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def update_vocab_term(self, data):
        """[설계 의도] 기존 용어를 수정합니다. topic_major/topic_minor가 오면 topic_id를 재계산합니다."""
        try:
            term_id = data.get("id")
            if not term_id:
                self.send_error_response(400, "Missing parameter (id)")
                return

            conn = get_vocab_db_connection()
            cursor = conn.cursor()

            # 수정 가능한 필드만 업데이트
            fields = []
            params = []
            for field in ["term_ko", "term_en", "abbreviation", "definition", "subject", "frequency"]:
                if field in data:
                    fields.append(f"{field} = ?")
                    params.append(data[field])

            if "related_keywords" in data:
                fields.append("related_keywords = ?")
                params.append(json.dumps(data["related_keywords"], ensure_ascii=False))

            if "source" in data:
                source = data["source"]
                if isinstance(source, str):
                    source = [source] if source.strip() else []
                fields.append("source = ?")
                params.append(json.dumps(source, ensure_ascii=False) if source else None)

            if "topic_major" in data:
                cursor.execute("SELECT subject FROM vocab_terms WHERE id = ?", (term_id,))
                row = cursor.fetchone()
                subject = data.get("subject", row["subject"] if row else "PM")
                topic_minor = (data.get("topic_minor") or "").strip() or None
                topic_id = self._resolve_vocab_topic_id(cursor, subject.upper(), data["topic_major"].strip(), topic_minor)
                fields.append("topic_id = ?")
                params.append(topic_id)

            if not fields:
                self.send_error_response(400, "수정할 필드가 없습니다.")
                conn.close()
                return

            fields.append("updated_at = datetime('now', 'localtime')")
            params.append(term_id)

            cursor.execute(f"UPDATE vocab_terms SET {', '.join(fields)} WHERE id = ?", params)
            conn.commit()
            conn.close()
            self.send_json_response({"success": True, "message": "용어가 수정되었습니다."})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def delete_vocab_term(self, data):
        """[설계 의도] 용어를 삭제합니다. CASCADE로 vocab_srs_state, vocab_review_log도 함께 제거됩니다."""
        try:
            term_id = data.get("id")
            if not term_id:
                self.send_error_response(400, "Missing parameter (id)")
                return

            conn = get_vocab_db_connection()
            cursor = conn.cursor()
            cursor.execute("DELETE FROM vocab_terms WHERE id = ?", (term_id,))
            conn.commit()
            conn.close()
            self.send_json_response({"success": True, "message": "용어가 삭제되었습니다."})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def toggle_vocab_star(self, data):
        """[설계 의도] 즐겨찾기 상태를 토글합니다."""
        try:
            term_id = data.get("id")
            if not term_id:
                self.send_error_response(400, "Missing parameter (id)")
                return

            conn = get_vocab_db_connection()
            cursor = conn.cursor()
            cursor.execute("UPDATE vocab_terms SET is_starred = CASE WHEN is_starred = 1 THEN 0 ELSE 1 END WHERE id = ?", (term_id,))
            cursor.execute("SELECT is_starred FROM vocab_terms WHERE id = ?", (term_id,))
            row = cursor.fetchone()
            conn.commit()
            conn.close()

            new_state = dict(row)["is_starred"] if row else 0
            self.send_json_response({"success": True, "is_starred": new_state})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def toggle_vocab_hide(self, data):
        """[설계 의도] 숨김(휴지통) 상태를 토글합니다. 삭제가 아니라 목록에서만 감추는 소프트 처리입니다."""
        try:
            term_id = data.get("id")
            if not term_id:
                self.send_error_response(400, "Missing parameter (id)")
                return

            conn = get_vocab_db_connection()
            cursor = conn.cursor()
            cursor.execute("UPDATE vocab_terms SET is_hidden = CASE WHEN is_hidden = 1 THEN 0 ELSE 1 END WHERE id = ?", (term_id,))
            cursor.execute("SELECT is_hidden FROM vocab_terms WHERE id = ?", (term_id,))
            row = cursor.fetchone()
            conn.commit()
            conn.close()

            new_state = dict(row)["is_hidden"] if row else 0
            self.send_json_response({"success": True, "is_hidden": new_state})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def get_vocab_topics(self, query):
        """[설계 의도] 과목별 토픽 트리(대분류 > 소분류)와 각 노드의 용어 수(하위 포함 누적)를 반환합니다."""
        try:
            subject = query.get("subject", [None])[0]

            conn = get_vocab_db_connection()
            cursor = conn.cursor()

            if subject:
                cursor.execute(
                    "SELECT id, name, parent_id FROM vocab_topics WHERE subject = ? ORDER BY id",
                    (subject.upper(),)
                )
            else:
                cursor.execute("SELECT id, name, parent_id, subject FROM vocab_topics ORDER BY subject, id")
            topic_rows = [dict(r) for r in cursor.fetchall()]

            where = "WHERE subject = ? AND is_hidden = 0" if subject else "WHERE is_hidden = 0"
            params = (subject.upper(),) if subject else ()
            cursor.execute(f"SELECT topic_id, COUNT(*) as cnt FROM vocab_terms {where} GROUP BY topic_id", params)
            direct_counts = {r["topic_id"]: r["cnt"] for r in cursor.fetchall()}

            trash_where = "WHERE subject = ? AND is_hidden = 1" if subject else "WHERE is_hidden = 1"
            cursor.execute(f"SELECT COUNT(*) as cnt FROM vocab_terms {trash_where}", params)
            trash_count = cursor.fetchone()["cnt"]

            conn.close()

            by_id = {}
            for t in topic_rows:
                by_id[t["id"]] = {**t, "direct_count": direct_counts.get(t["id"], 0), "children": []}

            roots = []
            for t in topic_rows:
                node = by_id[t["id"]]
                if t["parent_id"] and t["parent_id"] in by_id:
                    by_id[t["parent_id"]]["children"].append(node)
                elif not t["parent_id"]:
                    roots.append(node)

            def compute_total(node):
                total = node["direct_count"]
                for child in node["children"]:
                    total += compute_total(child)
                node["count"] = total
                return total

            for r in roots:
                compute_total(r)

            self.send_json_response({"success": True, "topics": roots, "trash_count": trash_count})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def get_vocab_stats(self, query):
        """[설계 의도] 단어장 학습 통계를 반환합니다."""
        try:
            subject = query.get("subject", [None])[0]

            conn = get_vocab_db_connection()
            cursor = conn.cursor()

            where = "WHERE subject = ? AND is_hidden = 0" if subject else "WHERE is_hidden = 0"
            params = (subject.upper(),) if subject else ()

            # 총 용어 수 (숨김/휴지통 제외)
            cursor.execute(f"SELECT COUNT(*) as cnt FROM vocab_terms {where}", params)
            total = cursor.fetchone()["cnt"]

            # 약자 포함 용어 수
            cursor.execute(f"SELECT COUNT(*) as cnt FROM vocab_terms {where} {'AND' if where else 'WHERE'} abbreviation IS NOT NULL AND abbreviation != ''", params)
            abbr_count = cursor.fetchone()["cnt"]

            # 즐겨찾기 수
            cursor.execute(f"SELECT COUNT(*) as cnt FROM vocab_terms {where} {'AND' if where else 'WHERE'} is_starred = 1", params)
            starred_count = cursor.fetchone()["cnt"]

            # 암기 상태별 분포
            cursor.execute(f"SELECT mastery_level, COUNT(*) as cnt FROM vocab_terms {where} GROUP BY mastery_level", params)
            mastery_dist = {str(r["mastery_level"]): r["cnt"] for r in cursor.fetchall()}

            # 오늘 복습 예정 수
            cursor.execute(f"""
                SELECT COUNT(*) as cnt FROM vocab_srs_state s
                JOIN vocab_terms t ON s.term_id = t.id
                {where.replace('subject', 't.subject') if where else ''}
                {'AND' if where else 'WHERE'} (s.next_review_at IS NULL OR s.next_review_at <= datetime('now', 'localtime'))
            """, params)
            due_count = cursor.fetchone()["cnt"]

            # 과목별 분포
            cursor.execute("SELECT subject, COUNT(*) as cnt FROM vocab_terms GROUP BY subject ORDER BY cnt DESC")
            subject_dist = [dict(r) for r in cursor.fetchall()]

            conn.close()
            self.send_json_response({
                "success": True,
                "total": total,
                "abbreviation_count": abbr_count,
                "starred_count": starred_count,
                "mastery_distribution": mastery_dist,
                "due_today": due_count,
                "subject_distribution": subject_dist
            })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def get_vocab_srs_due(self, query):
        """[설계 의도] 오늘 복습할 카드 목록을 SM-2 스케줄에 따라 반환합니다."""
        try:
            subject = query.get("subject", [None])[0]
            limit = int(query.get("limit", ["20"])[0])

            conn = get_vocab_db_connection()
            cursor = conn.cursor()

            sql = """
                SELECT t.*, s.ease_factor, s.interval_days, s.repetitions, s.next_review_at, s.last_reviewed_at
                FROM vocab_terms t
                JOIN vocab_srs_state s ON t.id = s.term_id
                WHERE (s.next_review_at IS NULL OR s.next_review_at <= datetime('now', 'localtime'))
            """
            params = []

            if subject:
                sql += " AND t.subject = ?"
                params.append(subject.upper())

            sql += " ORDER BY s.next_review_at ASC, s.repetitions ASC LIMIT ?"
            params.append(limit)

            cursor.execute(sql, params)
            rows = cursor.fetchall()

            cards = []
            for row in rows:
                d = dict(row)
                if d.get("related_keywords"):
                    try:
                        d["related_keywords"] = json.loads(d["related_keywords"])
                    except Exception:
                        d["related_keywords"] = []
                else:
                    d["related_keywords"] = []

                if d.get("source"):
                    try:
                        d["source"] = json.loads(d["source"])
                    except Exception:
                        d["source"] = [d["source"]]
                else:
                    d["source"] = []

                cards.append(d)

            conn.close()
            self.send_json_response({"success": True, "cards": cards, "count": len(cards)})
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary DB error: {str(e)}")

    def post_vocab_srs_review(self, data):
        """[설계 의도] SM-2 알고리즘을 적용하여 복습 결과를 기록하고 다음 복습 일정을 계산합니다.
        quality: 0(Again/모름), 1(Hard/어려움), 2(Good/보통), 3(Easy/쉬움)"""
        try:
            term_id = data.get("term_id")
            quality = data.get("quality")  # 0~3

            if term_id is None or quality is None:
                self.send_error_response(400, "term_id와 quality는 필수입니다.")
                return

            quality = int(quality)
            if quality < 0 or quality > 3:
                self.send_error_response(400, "quality는 0~3 범위여야 합니다.")
                return

            conn = get_vocab_db_connection()
            cursor = conn.cursor()

            # 현재 SRS 상태 조회
            cursor.execute("SELECT * FROM vocab_srs_state WHERE term_id = ?", (term_id,))
            srs = cursor.fetchone()

            if not srs:
                # SRS 레코드가 없으면 생성
                cursor.execute("""
                    INSERT INTO vocab_srs_state (term_id, ease_factor, interval_days, repetitions, next_review_at)
                    VALUES (?, 2.5, 0, 0, datetime('now', 'localtime'))
                """, (term_id,))
                cursor.execute("SELECT * FROM vocab_srs_state WHERE term_id = ?", (term_id,))
                srs = cursor.fetchone()

            srs = dict(srs)
            ef = srs["ease_factor"]
            interval = srs["interval_days"]
            reps = srs["repetitions"]

            # SM-2 알고리즘 적용
            # quality를 SM-2의 q(0~5) 스케일로 매핑: 0→0, 1→2, 2→3, 3→5
            q_map = {0: 0, 1: 2, 2: 3, 3: 5}
            q = q_map.get(quality, 3)

            if q < 3:  # 실패 (Again 또는 Hard)
                reps = 0
                interval = 0
                # Again인 경우 10분 후, Hard인 경우 1일 후
                if quality == 0:
                    interval = 0.007  # ~10분 (10/1440일)
                else:
                    interval = 1
            else:  # 성공 (Good 또는 Easy)
                if reps == 0:
                    interval = 1
                elif reps == 1:
                    interval = 3
                else:
                    if quality == 3:  # Easy
                        interval = interval * 3.5
                    else:  # Good
                        interval = interval * ef
                reps += 1

            # EF 업데이트 (최소 1.3)
            ef = ef + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02))
            ef = max(1.3, ef)

            # 다음 복습 일시 계산
            from datetime import timedelta
            now = datetime.now()
            next_review = now + timedelta(days=interval)

            cursor.execute("""
                UPDATE vocab_srs_state SET
                    ease_factor = ?,
                    interval_days = ?,
                    repetitions = ?,
                    next_review_at = ?,
                    last_reviewed_at = datetime('now', 'localtime')
                WHERE term_id = ?
            """, (round(ef, 2), round(interval, 2), reps, next_review.strftime("%Y-%m-%d %H:%M:%S"), term_id))

            # 복습 이력 기록
            cursor.execute("""
                INSERT INTO vocab_review_log (term_id, quality)
                VALUES (?, ?)
            """, (term_id, quality))

            # 암기 상태 자동 업데이트
            if interval >= 14:
                mastery = 2  # 완료
            elif reps >= 1:
                mastery = 1  # 학습중
            else:
                mastery = 0  # 미학습
            cursor.execute("UPDATE vocab_terms SET mastery_level = ? WHERE id = ?", (mastery, term_id))

            conn.commit()
            conn.close()

            self.send_json_response({
                "success": True,
                "next_review_at": next_review.strftime("%Y-%m-%d %H:%M:%S"),
                "interval_days": round(interval, 2),
                "ease_factor": round(ef, 2),
                "repetitions": reps,
                "mastery_level": mastery
            })
        except Exception as e:
            traceback.print_exc()
            self.send_error_response(500, f"Vocabulary SRS error: {str(e)}")

    def send_json_response(self, data):
        try:
            response_content = json.dumps(data, ensure_ascii=False).encode("utf-8")
            # [설계 의도] 학습 이력·통계 JSON은 같은 키가 반복돼 gzip으로 1/15 수준까지 줄어듭니다
            # (예: /api/quiz/stats 1.6MB -> 107KB). 브라우저가 gzip을 받는다고 알린 경우에만 압축하고,
            # 아주 작은 응답은 압축 이득보다 비용이 커서 그대로 보냅니다. 압축 레벨 5는 속도와 크기의 절충입니다.
            use_gzip = (len(response_content) >= GZIP_MIN_BYTES
                        and "gzip" in self.headers.get("Accept-Encoding", ""))
            if use_gzip:
                response_content = gzip.compress(response_content, compresslevel=5)
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            if use_gzip:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
            self.send_header("Content-Length", str(len(response_content)))
            self.end_headers()
            self.wfile.write(response_content)
        except Exception as e:
            self.send_error_response(500, f"JSON Serialization error: {str(e)}")

    def send_error_response(self, status_code, message):
        response_content = json.dumps({"error": message}, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(response_content)))
        self.end_headers()
        self.wfile.write(response_content)


def init_quiz_history_table():
    """[설계 의도] SQLite 또는 PostgreSQL 등 기종에 맞는 퀴즈 히스토리 테이블을 생성/검증합니다."""
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                if DB_TYPE == "POSTGRES":
                    cursor.execute("""
                    CREATE TABLE IF NOT EXISTS quiz_history (
                        id SERIAL PRIMARY KEY,
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                        subject TEXT NOT NULL,
                        concept TEXT NOT NULL,
                        total_questions INTEGER NOT NULL,
                        correct_count INTEGER NOT NULL,
                        wrong_count INTEGER NOT NULL,
                        details TEXT
                    );
                    """)
                else:
                    cursor.execute("""
                    CREATE TABLE IF NOT EXISTS quiz_history (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                        subject TEXT NOT NULL,
                        concept TEXT NOT NULL,
                        total_questions INTEGER NOT NULL,
                        correct_count INTEGER NOT NULL,
                        wrong_count INTEGER NOT NULL,
                        details TEXT
                    );
                    """)
                conn.commit()
        print(f"[{DB_TYPE}] 퀴즈 이력(quiz_history) 테이블 검증/초기화 완료.")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 퀴즈 이력 테이블 초기화 중 예외가 발생했으나 시작을 속행합니다: {e}")


def init_yearly_exam_history_table():
    """[설계 의도] SQLite 또는 PostgreSQL 등 기종에 맞는 년도별 모의고사 연습 이력 테이블을 생성/검증합니다."""
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                if DB_TYPE == "POSTGRES":
                    cursor.execute("""
                    CREATE TABLE IF NOT EXISTS yearly_exam_history (
                        id SERIAL PRIMARY KEY,
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                        exam_year INTEGER NOT NULL,
                        practice_count INTEGER NOT NULL,
                        score REAL NOT NULL,
                        correct_count INTEGER NOT NULL,
                        total_questions INTEGER NOT NULL,
                        total_time INTEGER NOT NULL,
                        question_times TEXT,
                        details TEXT,
                        pm_correct INTEGER DEFAULT 0,
                        se_correct INTEGER DEFAULT 0,
                        db_correct INTEGER DEFAULT 0,
                        sa_correct INTEGER DEFAULT 0,
                        sc_correct INTEGER DEFAULT 0
                    );
                    """)
                else:
                    cursor.execute("""
                    CREATE TABLE IF NOT EXISTS yearly_exam_history (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                        exam_year INTEGER NOT NULL,
                        practice_count INTEGER NOT NULL,
                        score REAL NOT NULL,
                        correct_count INTEGER NOT NULL,
                        total_questions INTEGER NOT NULL,
                        total_time INTEGER NOT NULL,
                        question_times TEXT,
                        details TEXT,
                        pm_correct INTEGER DEFAULT 0,
                        se_correct INTEGER DEFAULT 0,
                        db_correct INTEGER DEFAULT 0,
                        sa_correct INTEGER DEFAULT 0,
                        sc_correct INTEGER DEFAULT 0
                    );
                    """)
                conn.commit()
                
                # 기존 테이블 호환성을 위한 캐시 컬럼 유무 확인 및 자동 추가
                columns_to_add = ["pm_correct", "se_correct", "db_correct", "sa_correct", "sc_correct"]
                for col in columns_to_add:
                    try:
                        cursor.execute(f"SELECT {col} FROM yearly_exam_history LIMIT 1")
                    except Exception:
                        conn.rollback()
                        alter_sql = f"ALTER TABLE yearly_exam_history ADD COLUMN {col} INTEGER DEFAULT 0"
                        cursor.execute(alter_sql)
                        conn.commit()
                        print(f"[{DB_TYPE}] yearly_exam_history 테이블에 컬럼 추가 완료: {col}")
                
                # AI 진단 캐시 컬럼 유무 확인 및 자동 추가
                ai_columns = ["ai_desc", "ai_rec"]
                for col in ai_columns:
                    try:
                        cursor.execute(f"SELECT {col} FROM yearly_exam_history LIMIT 1")
                    except Exception:
                        conn.rollback()
                        alter_sql = f"ALTER TABLE yearly_exam_history ADD COLUMN {col} TEXT"
                        cursor.execute(alter_sql)
                        conn.commit()
                        print(f"[{DB_TYPE}] yearly_exam_history 테이블에 AI 캐시 컬럼 추가 완료: {col}")
                
                # 기존 데이터에 대해 과목별 점수 데이터 복원 및 업데이트 수행
                # pm_correct, se_correct, db_correct, sa_correct, sc_correct가 모두 0이고, 맞춘 정답 수가 0보다 큰 대상들을 필터링
                select_sql = """
                    SELECT id, details FROM yearly_exam_history 
                    WHERE correct_count > 0 AND (pm_correct + se_correct + db_correct + sa_correct + sc_correct) = 0
                """
                cursor.execute(select_sql)
                rows = cursor.fetchall()
                migration_count = 0
                for r in rows:
                    row_dict = dict(r)
                    row_id = row_dict["id"]
                    details_raw = row_dict["details"]
                    if details_raw:
                        if isinstance(details_raw, str):
                            try:
                                exam_details = json.loads(details_raw)
                            except Exception:
                                exam_details = []
                        else:
                            exam_details = details_raw
                        
                        counts = { 'PM': 0, 'SE': 0, 'DB': 0, 'SA': 0, 'SC': 0 }
                        for item in exam_details:
                            q_num = item.get("question_num")
                            is_corr = item.get("is_correct", False)
                            if is_corr and q_num is not None:
                                sub_code = None
                                if 1 <= q_num <= 25: sub_code = 'PM'
                                elif 26 <= q_num <= 50: sub_code = 'SE'
                                elif 51 <= q_num <= 75: sub_code = 'DB'
                                elif 76 <= q_num <= 100: sub_code = 'SA'
                                elif 101 <= q_num <= 120: sub_code = 'SC'
                                if sub_code:
                                    counts[sub_code] += 1
                        
                        update_sql = """
                            UPDATE yearly_exam_history 
                            SET pm_correct = %s, se_correct = %s, db_correct = %s, sa_correct = %s, sc_correct = %s
                            WHERE id = %s
                        """
                        execute_query(cursor, update_sql, (counts['PM'], counts['SE'], counts['DB'], counts['SA'], counts['SC'], row_id))
                        migration_count += 1
                
                if migration_count > 0:
                    conn.commit()
                    print(f"[{DB_TYPE}] 기존 모의고사 이력 데이터 {migration_count}건에 대한 과목별 정답수 마이그레이션 완료.")
                    
        print(f"[{DB_TYPE}] 년도별 모의고사 이력(yearly_exam_history) 테이블 검증/초기화 완료.")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 년도별 모의고사 이력 테이블 초기화 중 예외가 발생했으나 시작을 속행합니다: {e}")


def init_yearly_exam_sketch_table():
    """[설계 의도] 연도별 모의고사 풀이 중 지문 위에 남긴 펜 필기(문항별 획 좌표 JSON) 테이블을 생성/검증합니다.
    이력 목록 API(details 포함)는 결과 화면마다 통째로 내려받으므로, 필기는 별도 테이블로 분리해 필요할 때만 조회합니다."""
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                id_col = "id SERIAL PRIMARY KEY" if DB_TYPE == "POSTGRES" else "id INTEGER PRIMARY KEY AUTOINCREMENT"
                cursor.execute(f"""
                CREATE TABLE IF NOT EXISTS yearly_exam_sketches (
                    {id_col},
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    history_id INTEGER NOT NULL,
                    question_num INTEGER NOT NULL,
                    strokes TEXT NOT NULL
                );
                """)
                cursor.execute("CREATE INDEX IF NOT EXISTS idx_yearly_exam_sketches_history ON yearly_exam_sketches (history_id)")
                conn.commit()
        print(f"[{DB_TYPE}] 모의고사 펜 필기(yearly_exam_sketches) 테이블 검증/초기화 완료.")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 모의고사 펜 필기 테이블 초기화 중 예외가 발생했으나 시작을 속행합니다: {e}")


def init_result_sketch_table():
    """[설계 의도] 학습상세분석(결과 화면)·오답복습에서 문항 위에 남긴 펜 필기 테이블을 생성/검증합니다.
    문항마다 한 줄이며(sketch_key = 학습상세분석 "이력 id_문항 번호", 오답복습 "rv_연도_문항 번호"), 저장할 때마다 통째로 덮어씁니다."""
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                cursor.execute("""
                CREATE TABLE IF NOT EXISTS result_sketches (
                    sketch_key VARCHAR(100) PRIMARY KEY,
                    strokes TEXT NOT NULL,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
                """)
                conn.commit()
        print(f"[{DB_TYPE}] 결과 화면 펜 필기(result_sketches) 테이블 검증/초기화 완료.")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 결과 화면 펜 필기 테이블 초기화 중 예외가 발생했으나 시작을 속행합니다: {e}")


def init_srs_review_state_table():
    """
    [설계 의도]
    오답 복습 스케줄러(망각곡선)의 문항별 상태 테이블(srs_review_state)을 생성/검증합니다.
    이 기능 도입 이전에 이미 quiz_history(문제 드릴)와 yearly_exam_history(연도별 120제 모의고사)에
    누적되어 있던 오답들도, 두 이력을 시간순으로 합쳐 문항별 "가장 최근 시도"가 오답인 경우
    오늘 즉시 복습 대상(stage 0, next_review_at = 지금)으로 1회성 백필합니다.
    이렇게 하지 않으면 기존에 쌓여있던 오답 이력이 새 스케줄러 도입과 함께 조용히 사라지게 됩니다.
    """
    def to_dt(val):
        if val is None:
            return datetime.min
        if isinstance(val, str):
            try:
                return datetime.fromisoformat(val.replace(" ", "T"))
            except Exception:
                return datetime.min
        return val

    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                create_sql = """
                CREATE TABLE IF NOT EXISTS srs_review_state (
                    q_id TEXT PRIMARY KEY,
                    subject TEXT NOT NULL,
                    stage INTEGER NOT NULL DEFAULT 0,
                    next_review_at TIMESTAMP NOT NULL,
                    wrong_streak INTEGER NOT NULL DEFAULT 0,
                    review_count INTEGER NOT NULL DEFAULT 0,
                    last_result TEXT,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
                """
                cursor.execute(create_sql)
                conn.commit()

                # 1회성 백필: quiz_history + yearly_exam_history를 시간순으로 합쳐 문항별 최신 시도를 계산
                combined_attempts = []

                execute_query(cursor, "SELECT created_at, subject, details FROM quiz_history")
                for r in cursor.fetchall():
                    row_dict = dict(r)
                    details_raw = row_dict.get("details")
                    if not details_raw:
                        continue
                    try:
                        details = json.loads(details_raw) if isinstance(details_raw, str) else details_raw
                    except Exception:
                        continue
                    if not isinstance(details, dict):
                        continue
                    q_id = details.get("q_id")
                    if not q_id:
                        continue
                    dt = to_dt(row_dict.get("created_at"))
                    subject = (row_dict.get("subject") or "DB").upper()
                    combined_attempts.append((dt, q_id, bool(details.get("is_correct")), subject))

                execute_query(cursor, "SELECT created_at, details FROM yearly_exam_history")
                for r in cursor.fetchall():
                    row_dict = dict(r)
                    details_raw = row_dict.get("details")
                    if not details_raw:
                        continue
                    try:
                        details_list = json.loads(details_raw) if isinstance(details_raw, str) else details_raw
                    except Exception:
                        continue
                    if not isinstance(details_list, list):
                        continue
                    dt = to_dt(row_dict.get("created_at"))
                    for item in details_list:
                        q_id = item.get("q_id")
                        q_num = item.get("question_num")
                        if not q_id or q_num is None:
                            continue
                        subject_code = None
                        if 1 <= q_num <= 25: subject_code = "PM"
                        elif 26 <= q_num <= 50: subject_code = "SE"
                        elif 51 <= q_num <= 75: subject_code = "DB"
                        elif 76 <= q_num <= 100: subject_code = "SA"
                        elif 101 <= q_num <= 120: subject_code = "SC"
                        if not subject_code:
                            continue
                        combined_attempts.append((dt, q_id, bool(item.get("is_correct")), subject_code))

                # 최신순 정렬 후 문항별로 가장 먼저 나오는(=가장 최근) 시도만 채택
                combined_attempts.sort(key=lambda x: x[0], reverse=True)
                latest_attempt = {}
                for dt, q_id, is_correct, subject in combined_attempts:
                    if q_id not in latest_attempt:
                        latest_attempt[q_id] = (is_correct, subject)

                now = datetime.now()
                backfill_count = 0
                for q_id, (is_correct, subject) in latest_attempt.items():
                    if is_correct:
                        continue
                    execute_query(cursor, "SELECT q_id FROM srs_review_state WHERE q_id = %s", (q_id,))
                    if cursor.fetchone():
                        continue
                    execute_query(cursor, """
                        INSERT INTO srs_review_state (q_id, subject, stage, next_review_at, wrong_streak, review_count, last_result, updated_at)
                        VALUES (%s, %s, 0, %s, 1, 1, 'wrong', %s)
                    """, (q_id, subject, now, now))
                    backfill_count += 1

                if backfill_count > 0:
                    conn.commit()
                    print(f"[{DB_TYPE}] 기존 오답 {backfill_count}건을 복습 스케줄러 큐로 백필 완료.")

        print(f"[{DB_TYPE}] 복습 스케줄러(srs_review_state) 테이블 검증/초기화 완료.")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 복습 스케줄러 테이블 초기화 중 예외가 발생했으나 시작을 속행합니다: {e}")


def init_exam_scope_topics_table():
    """
    [설계 의도]
    기존에는 data/exam_scopes/{subject}.txt 평문 파일로만 존재하던 5과목 공식 시험범위(대단원/소단원)를
    정규화된 테이블로 관리합니다. subject+major_num+minor_code 조합이 자연키이므로 별도 SERIAL/AUTOINCREMENT
    분기 없이 SQLite/PostgreSQL 양쪽에서 동일한 CREATE TABLE 구문을 사용할 수 있습니다.
    """
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                cursor.execute("""
                CREATE TABLE IF NOT EXISTS exam_scope_topics (
                    subject TEXT NOT NULL,
                    major_num INTEGER NOT NULL,
                    major_title TEXT NOT NULL,
                    minor_code TEXT NOT NULL,
                    minor_title TEXT NOT NULL,
                    display_order INTEGER NOT NULL,
                    PRIMARY KEY (subject, major_num, minor_code)
                );
                """)
                conn.commit()
        print(f"[{DB_TYPE}] 시험범위(exam_scope_topics) 테이블 검증/초기화 완료.")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 시험범위 테이블 초기화 중 예외가 발생했으나 시작을 속행합니다: {e}")


EXAM_SCOPE_DIR = os.path.join(BASE_DIR, "data", "exam_scopes")
EXAM_SCOPE_SUBJECTS = ["PM", "SE", "DB", "SA", "SC"]

_SCOPE_MAJOR_LINE_RE = re.compile(r"^(\d+)\.\s*(.+?)\s*$")
_SCOPE_MINOR_LINE_RE = re.compile(r"^\t([a-z])\.\s*(.+?)\s*$")


def _parse_exam_scope_file(path):
    """data/exam_scopes/{subject}.txt 한 과목분을 (major_num, major_title, minor_code, minor_title, order) 리스트로 파싱합니다."""
    rows = []
    current_major_num = None
    current_major_title = None
    order = 0
    with open(path, "r", encoding="utf-8") as f:
        for raw_line in f:
            line = raw_line.rstrip("\n")
            if not line.strip():
                continue
            m = _SCOPE_MAJOR_LINE_RE.match(line)
            if m:
                current_major_num = int(m.group(1))
                current_major_title = m.group(2)
                continue
            m = _SCOPE_MINOR_LINE_RE.match(line)
            if m and current_major_num is not None:
                minor_code, minor_title = m.group(1), m.group(2)
                order += 1
                rows.append((current_major_num, current_major_title, minor_code, minor_title, order))
    return rows


def sync_exam_scope_reference_data():
    """
    [설계 의도]
    시험범위(exam_scope_topics)와 공식 개념 매핑(dashboard_mappings.official)은 개발 중 로컬에서
    다듬어지는 "기준 데이터(reference data)"입니다. git에 커밋되는 data/exam_scopes/*.txt와 로컬
    SQLite(reports/exam_db/jolly_carson.db)를 원본으로 삼아, 서버가 기동될 때마다(로컬/운영 DB_TYPE
    무관하게) 활성 DB를 최신 상태로 맞춥니다. 두 단계 모두 자연키 기준 전체교체/UPDATE라서 반복 실행해도
    안전(idempotent)하며, 이 함수 덕분에 시험범위·매핑을 로컬에서 고친 뒤 배포만 하면 운영 PostgreSQL에도
    자동으로 반영됩니다(수동 마이그레이션 스크립트를 별도로 실행할 필요가 없습니다).
    """
    # 1) exam_scope_topics: txt 파일이 원본이므로 텍스트 → 활성 DB로 직접 동기화
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                for subject in EXAM_SCOPE_SUBJECTS:
                    path = os.path.join(EXAM_SCOPE_DIR, f"{subject}.txt")
                    if not os.path.exists(path):
                        continue
                    rows = _parse_exam_scope_file(path)
                    execute_query(cursor, "DELETE FROM exam_scope_topics WHERE subject = %s", (subject,))
                    for major_num, major_title, minor_code, minor_title, order in rows:
                        execute_query(cursor, """
                            INSERT INTO exam_scope_topics
                                (subject, major_num, major_title, minor_code, minor_title, display_order)
                            VALUES (%s, %s, %s, %s, %s, %s)
                        """, (subject, major_num, major_title, minor_code, minor_title, order))
                conn.commit()
        print(f"[{DB_TYPE}] 시험범위(exam_scope_topics) 동기화 완료.")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 시험범위 동기화 중 예외 발생, 시작을 속행합니다: {e}")

    # 2) dashboard_mappings(official): git에 커밋된 로컬 SQLite 참조본을 기준으로,
    #    활성 DB(운영이면 PostgreSQL)의 questions/count/years 컬럼만 subject+concept 기준으로 갱신
    try:
        if not os.path.exists(SQLITE_DB_PATH):
            return
        ref_conn = sqlite3.connect(SQLITE_DB_PATH)
        ref_conn.row_factory = sqlite3.Row
        ref_cur = ref_conn.cursor()
        ref_cur.execute("""
            SELECT subject, concept, questions, count, years
            FROM dashboard_mappings WHERE dashboard_type = 'official'
        """)
        ref_rows = [dict(r) for r in ref_cur.fetchall()]
        ref_conn.close()

        updated = 0
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                for r in ref_rows:
                    execute_query(cursor, """
                        UPDATE dashboard_mappings
                        SET questions = %s, count = %s, years = %s
                        WHERE dashboard_type = 'official' AND subject = %s AND concept = %s
                    """, (r["questions"], r["count"], r["years"], r["subject"], r["concept"]))
                    updated += cursor.rowcount
                conn.commit()
        print(f"[{DB_TYPE}] 공식 개념 매핑(dashboard_mappings) 동기화 완료 ({updated}건 갱신).")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 공식 개념 매핑 동기화 중 예외 발생, 시작을 속행합니다: {e}")


def init_exam_questions_ai_explanation_column():
    """[설계 의도] exam_questions 테이블에 AI 생성 해설 캐시 컬럼(ai_explanation)이 없다면 추가합니다."""
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                try:
                    cursor.execute("SELECT ai_explanation FROM exam_questions LIMIT 1")
                except Exception:
                    conn.rollback()
                    cursor.execute("ALTER TABLE exam_questions ADD COLUMN ai_explanation TEXT")
                    conn.commit()
                    print(f"[{DB_TYPE}] exam_questions 테이블에 AI 해설 캐시 컬럼 추가 완료: ai_explanation")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - exam_questions AI 해설 캐시 컬럼 초기화 중 예외 발생: {e}")


def init_exam_questions_ai_explanation_model_column():
    """[설계 의도] exam_questions 테이블에 AI 설명 모델명 캐시 컬럼(ai_explanation_model)이 없다면 추가합니다."""
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                try:
                    cursor.execute("SELECT ai_explanation_model FROM exam_questions LIMIT 1")
                except Exception:
                    conn.rollback()
                    cursor.execute("ALTER TABLE exam_questions ADD COLUMN ai_explanation_model TEXT")
                    conn.commit()
                    print(f"[{DB_TYPE}] exam_questions 테이블에 AI 모델명 컬럼 추가 완료: ai_explanation_model")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - exam_questions AI 모델명 컬럼 초기화 중 예외 발생: {e}")


def init_yearly_exam_history_ai_diagnose_model_column():
    """[설계 의도] yearly_exam_history 테이블에 AI 진단 모델명 컬럼(ai_diagnose_model)이 없다면 추가합니다."""
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                try:
                    cursor.execute("SELECT ai_diagnose_model FROM yearly_exam_history LIMIT 1")
                except Exception:
                    conn.rollback()
                    cursor.execute("ALTER TABLE yearly_exam_history ADD COLUMN ai_diagnose_model TEXT")
                    conn.commit()
                    print(f"[{DB_TYPE}] yearly_exam_history 테이블에 AI 진단 모델명 컬럼 추가 완료: ai_diagnose_model")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - yearly_exam_history AI 진단 모델명 컬럼 초기화 중 예외 발생: {e}")


def init_exam_questions_importance_column():
    """[설계 의도] exam_questions 테이블에 중요도(DB 컬럼명은 difficulty를 유지) 컬럼이 없다면 추가하고,
    값이 비어있는 기존 문항은 모두 기본값 '중'으로 일괄 백필합니다."""
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                try:
                    cursor.execute("SELECT difficulty FROM exam_questions LIMIT 1")
                except Exception:
                    conn.rollback()
                    cursor.execute("ALTER TABLE exam_questions ADD COLUMN difficulty TEXT")
                    conn.commit()
                    print(f"[{DB_TYPE}] exam_questions 테이블에 중요도 컬럼 추가 완료: difficulty")

                cursor.execute("UPDATE exam_questions SET difficulty = '중' WHERE difficulty IS NULL")
                conn.commit()
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - exam_questions 중요도 컬럼 초기화 중 예외 발생: {e}")


def compress_embedded_data_uri(text, max_dimension=1200, quality=80):
    """[설계 의도] text 안에 박혀 있는 모든 data:image 임베드를 무조건 리사이즈(필요 시)+JPEG
    재압축합니다. 이미 충분히 작거나 이미 JPEG인 이미지까지 매번 다시 인코딩하면 화질이 조금씩
    계속 깎이는 문제(세대 손실)가 생기므로, 이 함수가 아니라 호출부(init_compress_embedded_
    question_images)가 행(row) 단위 플래그(images_compressed)로 이미 처리된 행을 걸러내
    각 행이 정확히 한 번만 이 함수를 거치도록 보장합니다."""
    if not text or 'data:image' not in text or not PIL_AVAILABLE:
        return text, 0

    changed_count = 0

    def _replace(match):
        nonlocal changed_count
        try:
            raw = base64.b64decode(match.group(2))
            with Image.open(io.BytesIO(raw)) as img:
                img = img.convert("RGB")
                img.thumbnail((max_dimension, max_dimension))
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=quality)
                new_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        except Exception:
            return match.group(0)
        changed_count += 1
        return f"data:image/jpeg;base64,{new_b64}"

    new_text = IMAGE_DATA_URI_PATTERN.sub(_replace, text)
    return new_text, changed_count


def init_compress_embedded_question_images():
    """[설계 의도] 문항/해설 본문에 압축 없이 그대로 박힌 base64 이미지(다이어그램·스크린샷 등)를
    서버 기동 시 자동으로 리사이즈+재압축합니다. 연도별 모의고사 시작 시 해당 연도 120문항 전체를
    한 번에 내려받는 구조상, 압축되지 않은 이미지가 매 요청마다 수 MB씩 함께 전송되었고, 이것이
    모바일 등 불안정한 네트워크에서 다운로드 중단 -> JSON 파싱 실패로 이어져 "문제를 로드하는 중
    오류가 발생했습니다" 에러의 실제 원인이었습니다.

    images_compressed 컬럼(행 단위 완료 플래그)으로 이미 처리된 행을 걸러내 각 행을 정확히
    한 번만 압축합니다. 파일 크기나 픽셀 치수 같은 이미지 자체의 속성으로 "이미 처리됨"을
    추정하는 방식은 압축해도 여전히 큰 이미지(고밀도 다이어그램)나 이미 적당히 작은 이미지
    (스크린샷)를 서버가 재기동될 때마다 반복 재인코딩하며 화질이 조금씩 깎이는 문제(세대 손실)로
    이어지므로 피했습니다. 편집 화면에서 이후 새 이미지가 첨부된 행은 플래그가 이미 1로 남아
    있어 이 작업 대상이 되지 않는데, 이는 알려진 범위 제한이며 필요해지면 저장 시점에 플래그를
    리셋하는 방식으로 확장할 수 있습니다."""
    if not PIL_AVAILABLE:
        return
    try:
        with get_db_connection() as conn:
            with get_db_cursor(conn) as cursor:
                try:
                    cursor.execute("SELECT images_compressed FROM exam_questions LIMIT 1")
                except Exception:
                    conn.rollback()
                    cursor.execute("ALTER TABLE exam_questions ADD COLUMN images_compressed INTEGER DEFAULT 0")
                    conn.commit()
                    print(f"[{DB_TYPE}] exam_questions 테이블에 이미지 압축 완료 플래그 컬럼 추가: images_compressed")

                execute_query(cursor, """
                    SELECT id, question, explanation FROM exam_questions
                    WHERE (images_compressed IS NULL OR images_compressed = 0)
                      AND (question LIKE %s OR explanation LIKE %s)
                """, ('%data:image%', '%data:image%'))
                rows = [dict(r) for r in cursor.fetchall()]

                updated_rows = 0
                updated_images = 0
                for row in rows:
                    new_question, cnt_q = compress_embedded_data_uri(row.get("question"))
                    new_explanation, cnt_e = compress_embedded_data_uri(row.get("explanation"))
                    execute_query(
                        cursor,
                        "UPDATE exam_questions SET question = %s, explanation = %s, images_compressed = 1 WHERE id = %s",
                        (new_question, new_explanation, row["id"])
                    )
                    if cnt_q + cnt_e:
                        updated_rows += 1
                        updated_images += cnt_q + cnt_e

                # 임베드 이미지가 없어 위 SELECT에 애초에 걸리지 않은 행들도 플래그만 채워
                # 다음 재기동부터는 이 함수의 LIKE 스캔 대상에서 완전히 제외되게 합니다.
                execute_query(cursor, """
                    UPDATE exam_questions SET images_compressed = 1
                    WHERE (images_compressed IS NULL OR images_compressed = 0)
                """)

                conn.commit()
                if updated_images:
                    print(f"[{DB_TYPE}] 문항 임베드 이미지 압축 완료: {updated_rows}개 행, {updated_images}개 이미지")
    except Exception as e:
        print(f"[{DB_TYPE}] 경고 - 문항 임베드 이미지 압축 중 예외 발생: {e}")


def main():
    global DB_TYPE
    os.chdir(BASE_DIR)
    
    # [설계 의도]
    # 만약 설정된 DB_TYPE이 POSTGRES이지만, Supabase 등 원격 DB 연결이 제한되거나 실패하는 환경인 경우
    # 퀴즈 제출 및 조회 시 에러가 발생하는 것을 방지하기 위해 로컬 SQLite 모드로 자동 폴백(Fallback)시킵니다.
    if DB_TYPE == "POSTGRES":
        raw_url = DATABASE_URL_RAW if DATABASE_URL_RAW else SUPABASE_URL_RAW
        try:
            parsed = urllib.parse.urlparse(raw_url)
            dbname = urllib.parse.unquote(parsed.path.lstrip("/")) if parsed.path else ""
            masked_host = f"{parsed.hostname}:{parsed.port or 5432}/{dbname}"
        except Exception:
            masked_host = raw_url.split("@")[-1] if "@" in raw_url else raw_url
        
        print(f"\n[데이터베이스 설정] 모드: {DB_TYPE}")
        print(f"  -> PostgreSQL 연결 시도 중 (호스트: {masked_host})")
        
        try:
            # 실시간 가용성 체크를 위한 가벼운 연결 확인
            conn = get_db_connection()
            conn.close()
            print("  -> PostgreSQL 연결 성공!")
        except Exception as e:
            print(f"  -> [경고] PostgreSQL 연결 실패: {e}")
            print("  -> [폴백] 로컬 SQLite 모드로 자동 전환하여 서버를 실행합니다.")
            DB_TYPE = "SQLITE"
            
    if DB_TYPE == "SQLITE":
        print(f"\n[데이터베이스 설정] 모드: {DB_TYPE}")
        print(f"  -> 로컬 SQLite 파일 연결 중 (경로: {SQLITE_DB_PATH})")
        
    try:
        init_quiz_history_table()
        init_yearly_exam_history_table()
        init_yearly_exam_sketch_table()
        init_result_sketch_table()
        init_srs_review_state_table()
        init_exam_scope_topics_table()
        sync_exam_scope_reference_data()
        init_exam_questions_ai_explanation_column()
        init_exam_questions_ai_explanation_model_column()
        init_yearly_exam_history_ai_diagnose_model_column()
        init_exam_questions_importance_column()
        init_compress_embedded_question_images()
    except Exception as e:
        print(f"[Server] 경고: DB 연결 제한 상황에서 구동을 대기합니다. -> {e}")
        
    server_address = ("", PORT)
    httpd = ThreadingHTTPServer(server_address, JollyCarsonRequestHandler)
    print(f"========================================================")
    print(f"[Server] Jolly-Carson Hybrid Server Started Successfully")
    print(f"[Dashboard URL] http://localhost:{PORT}/reports/db_official_scopes.html")
    print(f"========================================================\n")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[서버] 웹 API 서버 종료 중...")
        httpd.server_close()
        print("[서버] 웹 API 서버가 정상 종료되었습니다.")

if __name__ == "__main__":
    main()
