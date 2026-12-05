"""경량 목록 API(/api/receivables/light-list, /light-stamp) 테스트 — 가상 데이터, 운영 DB 접속 없음."""
import os, sys
from datetime import datetime, timezone
os.environ.setdefault("DATABASE_URL", "sqlite:////tmp/mm_light_test.db")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pytest
from sqlalchemy import event
from app import models
from app.database import engine
from app.receivables_models import ReceivablePayment, ReceivableProfile
from app.routers import receivables_light as L
from test_get_readonly_and_permissions import users, main_client, db  # noqa: F401  (fixtures)
import test_unissued_adjustments as T


def _items(client, headers):
    r = client.get("/api/receivables/light-list", headers=headers)
    assert r.status_code == 200, r.text
    return r.json(), {i["member_id"]: i for i in r.json()["items"]}


def test_requires_login(main_client):
    assert main_client.get("/api/receivables/light-list").status_code in (401, 403)
    assert main_client.get("/api/receivables/light-stamp").status_code in (401, 403)


def test_contains_all_active_and_closed_with_balance(db, users, main_client):
    data, by = _items(main_client, users["staff"])
    active_ids = {mid for mid, v in T.MEMBERS.items() if v[3] == "active"}
    assert active_ids <= set(by)                       # 활성회원 전부(전체 검색 대상 누락 없음)
    assert 6 in by and by[6]["active"] is False        # 폐업이지만 잔액 30,000 → 폐업미수금관리 대상
    assert by[6]["balance"] == 30000


def test_closed_zero_balance_is_hidden_but_not_deleted(db, users, main_client):
    db.add(models.LicenseHolder(id=99, name="폐업완납", vehicle_number="강원80배1099", category="택배", status="closed"))
    db.add(ReceivableProfile(member_id=99, account_type="관리비", unit_fee=5000, vehicle_count=1, legacy_balance=0,
                             legacy_months=[], receivable_active=1, first_charge_date="2026-01-01"))
    db.commit()
    _, by = _items(main_client, users["staff"])
    assert 99 not in by                                # 일반 목록에서 제외
    assert db.query(ReceivableProfile).filter_by(member_id=99).count() == 1   # 이력은 보존


def test_balance_matches_existing_list_api(db, users, main_client):
    _, by = _items(main_client, users["staff"])
    r = main_client.get("/api/receivables/members?scope=all&limit=200", headers=users["staff"])
    assert r.status_code == 200
    for it in r.json()["items"]:
        if it["member_id"] in by:
            assert by[it["member_id"]]["balance"] == it["balance"], it["member_id"]


def test_workbook_balance_used_when_record_exists(db, users, main_client, monkeypatch):
    """기준원장 레코드가 있으면 target_sep_balance + (2026-09 이후 부과) - (2026-09-30 이후 수납)."""
    m = db.get(models.LicenseHolder, 11)               # 부과 없음, 오늘 수납 30,000
    key = (L.REC._n(m.name), L.REC._v(m.vehicle_number))
    monkeypatch.setattr(L, "_rec_index", lambda: {key: {"target_sep_balance": 100000}})
    _, by = _items(main_client, users["staff"])
    assert by[11]["balance"] == 100000 - 30000
    assert by[11]["billing_state"] == "미수"


def test_member_info_change_keeps_same_ledger_and_refreshes_stamp(db, users, main_client, monkeypatch):
    """차량번호·성명 등이 바뀌어도 member_id/source_row 기준 원장과 미수금이 유지된다."""
    member = db.get(models.LicenseHolder, 11)
    profile = db.query(ReceivableProfile).filter_by(member_id=11).one()
    profile.legacy_source_row = 777
    db.commit()
    monkeypatch.setattr(L, "_rec_index", lambda: {
        ("source_row", 777): {"source_row": 777, "target_sep_balance": 100000, "carryover": 50000}
    })
    stamp_before = main_client.get("/api/receivables/light-stamp", headers=users["staff"]).json()["stamp"]

    member.name = "김종진변경"
    member.vehicle_number = "강원80배7777"
    member.region = "원주시"
    member.mobile = "010-7777-7777"
    member.updated_at = datetime.now(timezone.utc)
    db.commit()

    data, by = _items(main_client, users["staff"])
    assert by[11]["name"] == "김종진변경"
    assert by[11]["vehicle_number"] == "강원80배7777"
    assert by[11]["region"] == "원주시"
    assert by[11]["mobile"] == "010-7777-7777"
    assert by[11]["balance"] == 70000 and by[11]["carryover"] == 50000
    assert data["stamp"] != stamp_before


def test_get_is_read_only(db, users, main_client):
    writes = []
    def watch(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")):
            writes.append(statement[:80])
    event.listen(engine, "before_cursor_execute", watch)
    try:
        _items(main_client, users["staff"])
        main_client.get("/api/receivables/light-stamp", headers=users["staff"])
    finally:
        event.remove(engine, "before_cursor_execute", watch)
    assert writes == []


def test_stamp_changes_when_another_staff_posts_payment(db, users, main_client):
    s1 = main_client.get("/api/receivables/light-stamp", headers=users["staff"]).json()["stamp"]
    assert s1 == main_client.get("/api/receivables/light-stamp", headers=users["staff"]).json()["stamp"]
    db.add(ReceivablePayment(member_id=2, payment_date=T.TODAY, amount=1000, method="계좌이체", created_by="other"))
    db.commit()
    assert main_client.get("/api/receivables/light-stamp", headers=users["staff"]).json()["stamp"] != s1


def test_info_reasons_blank_vehicle_and_duplicate(db, users, main_client):
    db.add(models.LicenseHolder(id=50, name="차량없음", vehicle_number="", category="택배", status="active"))
    db.add(ReceivableProfile(member_id=50, account_type="관리비", unit_fee=5000, vehicle_count=1, legacy_balance=0,
                             legacy_months=[], receivable_active=1, first_charge_date="2026-01-01"))
    db.add(models.LicenseHolder(id=51, name="송제욱", vehicle_number="강원80배1001", category="택배", status="active"))
    db.add(ReceivableProfile(member_id=51, account_type="관리비", unit_fee=5000, vehicle_count=1, legacy_balance=0,
                             legacy_months=[], receivable_active=1, first_charge_date="2026-01-01"))
    db.commit()
    _, by = _items(main_client, users["staff"])
    assert "차량번호 누락" in by[50]["info_reasons"]
    assert "중복 회원정보" in by[1]["info_reasons"] and "중복 회원정보" in by[51]["info_reasons"]
    assert by[2]["info_reasons"] == []


def test_detail_year_defaults_to_current_and_accepts_other_years(db, users, main_client):
    cur = T.NOW.year
    d = main_client.get("/api/receivables/members/2", headers=users["staff"])
    assert d.status_code == 200 and len(d.json()["monthly"]) == 12
    for y in (cur, cur + 1, 2026):
        r = main_client.get(f"/api/receivables/members/2?year={y}", headers=users["staff"])
        assert r.status_code == 200, (y, r.text)
    assert main_client.get("/api/receivables/members/2?year=1800", headers=users["staff"]).status_code == 422
