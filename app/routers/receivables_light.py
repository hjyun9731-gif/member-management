"""수납·미수금 경량 목록 API (읽기 전용).

화면이 검색·필터·페이지 이동마다 /api/receivables/members 를 다시 호출하던 구조를
없애기 위해, 회원 기본정보 + 수납 요약을 한 번에 내려주는 읽기 전용 엔드포인트.

원칙
- DB 를 변경하지 않는다(GET 전용, 테이블 생성/마이그레이션 없음).
- 잔액은 화면이 지금 쓰는 값과 동일하게 계산한다:
  기준원장(receivables_reconcile_20261008_final.json)에 회원이 있으면
  `target_sep_balance + (2026-09 이후 부과) - (2026-09-30 이후 유효 수납)`,
  없으면 기존 목록과 같은 SQL 잔액식(_balance_sql_core).
  (reconcile 라우터의 /balances, /ledger 와 같은 식을 회원 단위 반복 질의 없이
   그룹 집계 2회로 계산한다.)
- 전체 검색 대상을 내려주므로 '현재 페이지에 보이는 회원만 검색'하는 문제가 없다.
"""
from __future__ import annotations

import hashlib
import json
import threading
from datetime import datetime
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app import models
from app.auth import get_current_user
from app.database import get_db
from app.receivables_models import (
    ReceivableCharge,
    ReceivableContactLog,
    ReceivablePayment,
    ReceivableProfile,
)
from app.routers import receivables as R
from app.routers import receivables_reconcile_20261008 as REC

router = APIRouter(tags=["수납미수금-경량목록"])

# 기준원장 이후(2026-10 이후) 구간 기준. reconcile 라우터의 _current_balance_from_rec 와 동일.
_AFTER_CHARGE_MONTH = "2026-09"
_AFTER_PAYMENT_DATE = "2026-09-30"

_rec_cache_lock = threading.Lock()
_rec_cache: Dict[str, Any] = {"mtime": None, "index": None}


def _rec_index() -> Dict[tuple, dict]:
    """(정규화 이름, 정규화 차량번호) → 기준원장 레코드. 파일이 바뀌면 다시 읽는다.

    reconcile 라우터의 _rec_for_member 와 같은 우선순위(active 먼저, 그다음 closures,
    같은 키는 먼저 나온 레코드)를 유지한다.
    """
    try:
        mtime = REC.DATA_PATH.stat().st_mtime
    except OSError:
        return {}
    with _rec_cache_lock:
        if _rec_cache["mtime"] == mtime and _rec_cache["index"] is not None:
            return _rec_cache["index"]
        payload = REC._load()
        idx: Dict[tuple, dict] = {}
        for group in ("active", "closures"):
            for rec in payload.get(group, []):
                idx.setdefault((rec["match_name"], rec["match_vehicle"]), rec)
                # 최초 이관 때 profile에 저장한 source_row는 회원정보가 바뀌어도
                # 유지되는 안정 식별자다. 차량번호·성명 변경 후에도 기준원장이
                # 끊기지 않도록 보조키로 함께 색인한다.
                if rec.get("source_row") is not None:
                    try:
                        idx.setdefault(("source_row", int(rec["source_row"])), rec)
                    except (TypeError, ValueError):
                        pass
        _rec_cache["mtime"] = mtime
        _rec_cache["index"] = idx
        return idx


def _rec_for_member(rec_idx: Dict[tuple, dict], member, profile) -> dict | None:
    """현재 정보 우선, 최초 이관 source_row 보조로 기준원장을 안정적으로 연결한다."""
    rec = rec_idx.get((REC._n(member.name), REC._v(member.vehicle_number)))
    if rec is not None:
        return rec
    source_row = getattr(profile, "legacy_source_row", None)
    if source_row is None:
        return None
    try:
        return rec_idx.get(("source_row", int(source_row)))
    except (TypeError, ValueError):
        return None


def _grouped_sum(db: Session, model, value_col, *filters) -> Dict[int, int]:
    rows = (
        db.query(model.member_id, func.coalesce(func.sum(value_col), 0))
        .filter(*filters)
        .group_by(model.member_id)
        .all()
    )
    return {int(mid): int(total or 0) for mid, total in rows}


def _info_reasons(row: dict, dup_keys: set) -> List[str]:
    """담당자 확인이 필요한 예외 사유(자동 분류). 활성회원에만 적용."""
    reasons: List[str] = []
    vehicle = (row.get("vehicle_number") or "").strip()
    if not vehicle or vehicle in {"-", "택배"}:
        reasons.append("차량번호 누락")
    if row.get("billing_state") == "부과기준일 없음":
        reasons.append("부과 기준 판단 불가")
    key = row.get("_dup_key")
    if key and key in dup_keys:
        reasons.append("중복 회원정보")
    return reasons


@router.get("/api/receivables/light-list")
def light_list(db: Session = Depends(get_db), current_user=Depends(get_current_user)):
    started = datetime.now()
    R._ensure_receivables_read_ready(db)

    charges_sq, payments_sq = R._charge_payment_subqueries(db)
    latest_contact_sq = R._latest_contact_subquery(db)
    current_closure_sq = R._current_closure_subquery(db)
    balance_expr = R._balance_sql_core(charges_sq, payments_sq).label("balance")

    rows = (
        db.query(
            models.LicenseHolder,
            ReceivableProfile,
            balance_expr,
            latest_contact_sq.c.status.label("contact_status"),
            latest_contact_sq.c.contact_date.label("last_contact_date"),
            current_closure_sq.c.closure_id.label("closure_id"),
            current_closure_sq.c.management_number.label("closure_management_number"),
            current_closure_sq.c.closure_date.label("closure_date"),
            current_closure_sq.c.closure_type.label("closure_type"),
            current_closure_sq.c.reason.label("closure_reason"),
            current_closure_sq.c.transferee.label("transferee"),
            current_closure_sq.c.transfer_region.label("transfer_region"),
            current_closure_sq.c.receipt_date.label("closure_receipt_date"),
        )
        .join(ReceivableProfile, ReceivableProfile.member_id == models.LicenseHolder.id)
        .outerjoin(charges_sq, charges_sq.c.member_id == ReceivableProfile.member_id)
        .outerjoin(payments_sq, payments_sq.c.member_id == ReceivableProfile.member_id)
        .outerjoin(latest_contact_sq, latest_contact_sq.c.member_id == models.LicenseHolder.id)
        .outerjoin(current_closure_sq, current_closure_sq.c.closure_id == models.LicenseHolder.closure_id)
        .filter(ReceivableProfile.receivable_active == 1)
        .filter(models.LicenseHolder.deleted_at.is_(None))
        # 활성회원 전부 + 폐업회원은 잔액이 남은 경우만(폐업미수금관리 대상).
        # 잔액 0 인 폐업자는 일반 관리 목록에서 제외한다(이력은 DB 에 그대로 보존).
        .filter(or_(R._receivable_active_sql(current_closure_sq), balance_expr != 0))
        .all()
    )

    # 기준원장 이후 부과/수납 — 그룹 집계 2회(회원별 반복 질의 없음)
    after_charges = _grouped_sum(
        db, ReceivableCharge, ReceivableCharge.amount, ReceivableCharge.billing_month > _AFTER_CHARGE_MONTH
    )
    after_pays = _grouped_sum(
        db, ReceivablePayment, ReceivablePayment.amount,
        ReceivablePayment.payment_date > _AFTER_PAYMENT_DATE, ReceivablePayment.cancelled_at.is_(None),
    )
    rec_idx = _rec_index()

    # 전년도 이월(해당 연도 1월 1일 기준 잔액). 기준원장 회원에게만 계산한다.
    #  · 2026년: 기준원장의 2025년 이월금(carryover)
    #  · 2027년 이후: 기준원장 9월 잔액 + (2026-10 ~ 전년 12월 부과) - (2026-10-01 ~ 전년 12-31 수납)
    #    → 연도가 바뀌어도 코드 수정 없이 자동으로 직전 연도 말 잔액을 이월한다.
    cur_year = datetime.now(R.KST).date().year
    if cur_year > 2026:
        prev_ym, prev_end = f"{cur_year - 1}-12", f"{cur_year - 1}-12-31"
        upto_charges = _grouped_sum(
            db, ReceivableCharge, ReceivableCharge.amount,
            ReceivableCharge.billing_month > _AFTER_CHARGE_MONTH, ReceivableCharge.billing_month <= prev_ym,
        )
        upto_pays = _grouped_sum(
            db, ReceivablePayment, ReceivablePayment.amount,
            ReceivablePayment.payment_date > _AFTER_PAYMENT_DATE, ReceivablePayment.payment_date <= prev_end,
            ReceivablePayment.cancelled_at.is_(None),
        )
    else:
        upto_charges = upto_pays = {}

    # 최근 입금일(잔액수정 제외, 기존 요약과 같은 legacy 유효 수납 조건)
    last_pay_rows = (
        db.query(ReceivablePayment.member_id, func.max(ReceivablePayment.payment_date))
        .join(ReceivableProfile, ReceivableProfile.member_id == ReceivablePayment.member_id)
        .filter(
            ReceivablePayment.cancelled_at.is_(None),
            or_(ReceivablePayment.method.is_(None), ReceivablePayment.method != "잔액수정"),
            R._legacy_effective_payment_sql_condition(),
        )
        .group_by(ReceivablePayment.member_id)
        .all()
    )
    last_pay = {int(mid): d or "" for mid, d in last_pay_rows}

    items: List[dict] = []
    dup_counter: Dict[tuple, int] = {}
    for (
        member, profile, sql_balance, contact_status, last_contact_date,
        closure_id, closure_mgmt, closure_date, closure_type, closure_reason,
        transferee, transfer_region, closure_receipt_date,
    ) in rows:
        rec = _rec_for_member(rec_idx, member, profile)
        if rec is not None:
            balance = int(rec.get("target_sep_balance") or 0) + after_charges.get(member.id, 0) - after_pays.get(member.id, 0)
        else:
            balance = int(sql_balance or 0)

        carry = None
        if rec is not None:
            if cur_year == 2026:
                carry = int(rec.get("carryover") or 0)
            elif cur_year > 2026:
                carry = int(rec.get("target_sep_balance") or 0) + upto_charges.get(member.id, 0) - upto_pays.get(member.id, 0)

        is_closed = (getattr(member, "status", None) or "active") == "closed"
        if is_closed and balance == 0:
            continue  # 기준원장 잔액이 0 이면 폐업미수금관리 대상이 아님

        d = R._serialize_member(
            member, profile, balance,
            contact_status or "미연락", last_contact_date or "",
            closure_id, closure_mgmt or "", closure_date or "", closure_type or "",
            closure_reason or "", transferee or "", transfer_region or "", closure_receipt_date or "",
        )
        # 활성회원은 기준원장 잔액 기준으로 부과상태를 다시 맞춘다(화면의 balances 덮어쓰기와 동일).
        if rec is not None and not is_closed and d["billing_state"] in ("미수", "선납", "완납"):
            d["billing_state"] = "미수" if balance > 0 else "선납" if balance < 0 else "완납"

        d["last_payment_date"] = last_pay.get(member.id, "")
        d["carryover"] = carry
        # 목록에 필요 없는 무거운 필드는 상세 API 에서만 내려준다.
        for k in ("address", "category", "certificate_issue_date", "membership_date", "unit_fee",
                  "vehicle_count", "legacy_member", "closure_reason", "membership_status"):
            d.pop(k, None)

        if not is_closed:
            name_key = REC._n(member.name)
            veh_key = REC._v(member.vehicle_number)
            if name_key and veh_key:
                dup_counter[(name_key, veh_key)] = dup_counter.get((name_key, veh_key), 0) + 1
                d["_dup_key"] = (name_key, veh_key)
        items.append(d)

    dup_keys = {k for k, n in dup_counter.items() if n > 1}
    for d in items:
        d["info_reasons"] = [] if not d.get("active") else _info_reasons(d, dup_keys)
        d.pop("_dup_key", None)

    # 당월/오늘 수납(잔액수정 제외, legacy 유효 수납 조건 동일)
    today = datetime.now(R.KST).date()
    month_prefix = f"{today.year:04d}-{today.month:02d}-"
    base_pay_q = (
        db.query(func.coalesce(func.sum(ReceivablePayment.amount), 0))
        .join(ReceivableProfile, ReceivableProfile.member_id == ReceivablePayment.member_id)
        .filter(
            ReceivablePayment.cancelled_at.is_(None),
            or_(ReceivablePayment.method.is_(None), ReceivablePayment.method != "잔액수정"),
            R._legacy_effective_payment_sql_condition(),
        )
    )
    month_paid = int(base_pay_q.filter(ReceivablePayment.payment_date.like(month_prefix + "%")).scalar() or 0)
    today_paid = int(base_pay_q.filter(ReceivablePayment.payment_date == today.isoformat()).scalar() or 0)

    regions = sorted({d["region"] for d in items if d.get("region")})
    return {
        "items": items,
        "regions": regions,
        "month_paid": month_paid,
        "today_paid": today_paid,
        "as_of": today.isoformat(),
        "current_year": today.year,
        "stamp": _stamp(db),
        "elapsed_ms": int((datetime.now() - started).total_seconds() * 1000),
    }


def _stamp(db: Session) -> str:
    """수납/부과/연락/회원 변경 감지용 값. 다른 직원이 입력하면 값이 바뀐다."""
    pay = db.query(
        func.count(ReceivablePayment.id),
        func.coalesce(func.max(ReceivablePayment.id), 0),
        func.count(ReceivablePayment.cancelled_at),
    ).one()
    chg = db.query(func.count(ReceivableCharge.id), func.coalesce(func.max(ReceivableCharge.id), 0)).one()
    con = db.query(func.count(ReceivableContactLog.id), func.coalesce(func.max(ReceivableContactLog.id), 0)).one()
    mem = db.query(
        func.count(models.LicenseHolder.id),
        func.coalesce(func.max(models.LicenseHolder.id), 0),
        func.max(models.LicenseHolder.updated_at),
    ).filter(models.LicenseHolder.deleted_at.is_(None)).one()
    profiles = db.query(
        func.count(ReceivableProfile.id),
        func.coalesce(func.max(ReceivableProfile.id), 0),
        func.max(ReceivableProfile.updated_at),
    ).one()
    closed = (
        db.query(func.count(models.LicenseHolder.id))
        .filter(models.LicenseHolder.deleted_at.is_(None), models.LicenseHolder.status == "closed")
        .scalar()
    )
    raw = json.dumps([
        list(pay), list(chg), list(con),
        [int(mem[0] or 0), int(mem[1] or 0), str(mem[2] or "")],
        [int(profiles[0] or 0), int(profiles[1] or 0), str(profiles[2] or "")],
        int(closed or 0),
    ])
    return hashlib.sha1(raw.encode()).hexdigest()[:16]


@router.get("/api/receivables/light-stamp")
def light_stamp(response: Response, db: Session = Depends(get_db), current_user=Depends(get_current_user)):
    """아주 가벼운 변경 감지용 엔드포인트. 값이 바뀌면 화면이 백그라운드로 목록을 갱신한다."""
    response.headers["Cache-Control"] = "no-store"
    return {"stamp": _stamp(db)}
