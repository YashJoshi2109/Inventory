"""HTTP-level regressions for the items and users routers, against Postgres.

Runs against the database at DATABASE_URL_SYNC (migrated to head, as in CI's
migrations job) and skips with a reason when it is unset. Every row a test
creates is tagged with a random suffix and removed at the end of the test.

What is pinned here:
  * PATCH /items/{id} answers 200 with the updated item. It used to answer 500
    because the handler serialised the item after a flush had expired the
    server-generated ``updated_at`` column.
  * DELETE /users/bulk reaches the bulk handler. It used to be declared after
    DELETE /users/{user_id}, which matched "bulk" first and answered 422.
"""
from __future__ import annotations

import os
import uuid

import pytest
import pytest_asyncio

PG_URL = os.getenv("DATABASE_URL_SYNC", "")
pytestmark = pytest.mark.skipif(
    not PG_URL, reason="set DATABASE_URL_SYNC to a Postgres the migrations have been run against"
)

if PG_URL:
    import httpx
    import sqlalchemy as sa
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
    from sqlalchemy.orm import Session
    from sqlalchemy.pool import NullPool

    from app.core.database import get_db
    from app.core.security import create_access_token
    from app.main import app
    from app.models.item import Category, Item
    from app.models.user import User

    ASYNC_URL = PG_URL.replace("postgresql+psycopg2://", "postgresql+asyncpg://", 1)


@pytest.fixture
def sync_engine():
    engine = sa.create_engine(PG_URL, poolclass=NullPool)
    yield engine
    engine.dispose()


@pytest_asyncio.fixture
async def client():
    engine = create_async_engine(ASYNC_URL, poolclass=NullPool)
    maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    async def _db():
        async with maker() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    app.dependency_overrides[get_db] = _db
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
    app.dependency_overrides.pop(get_db, None)
    await engine.dispose()


def _make_user(engine, *, superuser: bool = False) -> int:
    tag = uuid.uuid4().hex[:10]
    with Session(engine) as s:
        u = User(email=f"api_{tag}@example.edu", username=f"api_{tag}", full_name="API test",
                 hashed_password="x", is_active=True, is_superuser=superuser, email_verified=True)
        s.add(u)
        s.commit()
        return u.id


def _delete_users(engine, ids: list[int]) -> None:
    with engine.begin() as conn:
        conn.execute(sa.text("DELETE FROM users WHERE id = ANY(:ids)"), {"ids": ids})


def _auth(user_id: int) -> dict[str, str]:
    return {"Authorization": f"Bearer {create_access_token(user_id, extra={'roles': []})}"}


@pytest.mark.asyncio
async def test_patch_item_returns_the_updated_item(sync_engine, client):
    admin_id = _make_user(sync_engine, superuser=True)
    tag = uuid.uuid4().hex[:8]
    with Session(sync_engine) as s:
        cat_a = Category(name=f"api-cat-a-{tag}")
        cat_b = Category(name=f"api-cat-b-{tag}")
        s.add_all([cat_a, cat_b])
        s.flush()
        item = Item(sku=f"API-{tag}".upper(), name="before", unit="pcs", category_id=cat_a.id)
        s.add(item)
        s.commit()
        item_id, cat_a_id, cat_b_id = item.id, cat_a.id, cat_b.id
    try:
        r = await client.patch(
            f"/api/v1/items/{item_id}",
            json={"name": "after", "description": "patched", "category_id": cat_b_id},
            headers=_auth(admin_id),
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["name"] == "after"
        assert body["description"] == "patched"
        assert body["updated_at"]
        # The response reports the category the item now has, not the one it
        # was loaded with.
        assert body["category"]["id"] == cat_b_id

        with Session(sync_engine) as s:
            stored = s.get(Item, item_id)
            assert stored.name == "after"
            assert stored.category_id == cat_b_id
    finally:
        with sync_engine.begin() as conn:
            conn.execute(sa.text("DELETE FROM items WHERE id = :i"), {"i": item_id})
            conn.execute(sa.text("DELETE FROM categories WHERE id IN (:a, :b)"), {"a": cat_a_id, "b": cat_b_id})
        _delete_users(sync_engine, [admin_id])


@pytest.mark.asyncio
async def test_patch_unknown_item_is_404(sync_engine, client):
    admin_id = _make_user(sync_engine, superuser=True)
    try:
        r = await client.patch("/api/v1/items/999999999", json={"name": "x"}, headers=_auth(admin_id))
        assert r.status_code == 404, r.text
    finally:
        _delete_users(sync_engine, [admin_id])


@pytest.mark.asyncio
async def test_bulk_delete_users_reaches_the_bulk_handler(sync_engine, client):
    admin_id = _make_user(sync_engine, superuser=True)
    victims = [_make_user(sync_engine), _make_user(sync_engine)]
    try:
        r = await client.request("DELETE", "/api/v1/users/bulk", json=victims, headers=_auth(admin_id))
        assert r.status_code == 200, r.text
        assert "Permanently deleted 2 user(s)" in r.json()["message"]
        with sync_engine.connect() as conn:
            left = conn.execute(sa.text("SELECT count(*) FROM users WHERE id = ANY(:ids)"),
                                {"ids": victims}).scalar_one()
        assert left == 0
    finally:
        _delete_users(sync_engine, [admin_id, *victims])


@pytest.mark.asyncio
async def test_bulk_delete_refuses_your_own_account(sync_engine, client):
    admin_id = _make_user(sync_engine, superuser=True)
    try:
        r = await client.request("DELETE", "/api/v1/users/bulk", json=[admin_id], headers=_auth(admin_id))
        assert r.status_code == 400, r.text
    finally:
        _delete_users(sync_engine, [admin_id])


@pytest.mark.asyncio
async def test_single_user_delete_still_deactivates(sync_engine, client):
    admin_id = _make_user(sync_engine, superuser=True)
    target = _make_user(sync_engine)
    try:
        r = await client.delete(f"/api/v1/users/{target}", headers=_auth(admin_id))
        assert r.status_code == 200, r.text
        with sync_engine.connect() as conn:
            active = conn.execute(sa.text("SELECT is_active FROM users WHERE id = :i"), {"i": target}).scalar_one()
        assert active is False
    finally:
        _delete_users(sync_engine, [admin_id, target])
