"""initial schema

Revision ID: 0001
Revises:
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB, UUID

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None

TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "locations",
        sa.Column("id", sa.String(16), primary_key=True),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("name", sa.String(64), nullable=False),
        sa.Column("x_km", sa.Float, nullable=False),
        sa.Column("y_km", sa.Float, nullable=False),
        sa.CheckConstraint("kind IN ('WAREHOUSE','STORE')", name="ck_locations_kind"),
    )
    op.create_table(
        "skus",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("price_cents", sa.Integer, nullable=False),
        sa.CheckConstraint("price_cents >= 0", name="ck_skus_price_nonneg"),
    )
    op.create_table(
        "inventory",
        sa.Column("sku_id", sa.String(32), sa.ForeignKey("skus.id"), primary_key=True),
        sa.Column("location_id", sa.String(16), sa.ForeignKey("locations.id"), primary_key=True),
        sa.Column("on_hand", sa.Integer, nullable=False),
        sa.Column("reserved", sa.Integer, nullable=False, server_default="0"),
        sa.Column("safety_stock", sa.Integer, nullable=False, server_default="0"),
        sa.Column("updated_at", TS, nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("on_hand >= 0", name="ck_inventory_on_hand_nonneg"),
        sa.CheckConstraint("reserved >= 0", name="ck_inventory_reserved_nonneg"),
        sa.CheckConstraint("safety_stock >= 0", name="ck_inventory_safety_nonneg"),
        sa.CheckConstraint("reserved <= on_hand", name="ck_inventory_reserved_le_on_hand"),
        # Defence in depth: even a buggy code path cannot reserve into safety stock.
        sa.CheckConstraint(
            "reserved = 0 OR on_hand - reserved >= safety_stock",
            name="ck_inventory_safety_stock_protected",
        ),
    )

    op.create_table(
        "reservations",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column("customer_id", sa.String(64), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("ship_to_x", sa.Float, nullable=False),
        sa.Column("ship_to_y", sa.Float, nullable=False),
        sa.Column("allocation_plan", JSONB, nullable=False),
        sa.Column("expires_at", TS, nullable=False),
        sa.Column("created_at", TS, nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", TS, nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint(
            "status IN ('ACTIVE','CONFIRMED','CONSUMED','RELEASED','EXPIRED')",
            name="ck_reservations_status",
        ),
    )
    # The expiry sweeper only ever scans ACTIVE rows ordered by expiry.
    op.create_index(
        "ix_reservations_active_expiry",
        "reservations",
        ["expires_at"],
        postgresql_where=sa.text("status = 'ACTIVE'"),
    )

    op.create_table(
        "reservation_lines",
        sa.Column("id", sa.BigInteger, primary_key=True, autoincrement=True),
        sa.Column("reservation_id", UUID(as_uuid=True), sa.ForeignKey("reservations.id"), nullable=False),
        sa.Column("sku_id", sa.String(32), sa.ForeignKey("skus.id"), nullable=False),
        sa.Column("location_id", sa.String(16), sa.ForeignKey("locations.id"), nullable=False),
        sa.Column("qty", sa.Integer, nullable=False),
        sa.CheckConstraint("qty > 0", name="ck_reservation_lines_qty_pos"),
    )
    op.create_index("ix_reservation_lines_reservation_id", "reservation_lines", ["reservation_id"])

    op.create_table(
        "orders",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "reservation_id", UUID(as_uuid=True), sa.ForeignKey("reservations.id"),
            nullable=False, unique=True,
        ),
        sa.Column("customer_id", sa.String(64), nullable=False),
        sa.Column("status", sa.String(32), nullable=False),
        sa.Column("amount_cents", sa.Integer, nullable=False),
        sa.Column("payment_status", sa.String(16), nullable=False),
        sa.Column("payment_attempts", sa.Integer, nullable=False, server_default="0"),
        sa.Column("lease_owner", sa.String(64), nullable=True),
        sa.Column("lease_until", TS, nullable=False),
        sa.Column("last_error", sa.Text, nullable=True),
        sa.Column("created_at", TS, nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", TS, nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint(
            "status IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','ALLOCATED',"
            "'CONFIRMED','PAYMENT_DECLINED')",
            name="ck_orders_status",
        ),
    )
    # The recovery worker scans only unfinished sagas whose lease has run out.
    op.create_index(
        "ix_orders_unfinished_lease",
        "orders",
        ["lease_until"],
        postgresql_where=sa.text("status IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','ALLOCATED')"),
    )

    op.create_table(
        "order_events",
        sa.Column("id", sa.BigInteger, primary_key=True, autoincrement=True),
        sa.Column("order_id", UUID(as_uuid=True), sa.ForeignKey("orders.id"), nullable=False),
        sa.Column("from_status", sa.String(32), nullable=True),
        sa.Column("to_status", sa.String(32), nullable=False),
        sa.Column("actor", sa.String(64), nullable=False),
        sa.Column("detail", JSONB, nullable=True),
        sa.Column("created_at", TS, nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_order_events_order_id", "order_events", ["order_id"])

    op.create_table(
        "allocations",
        sa.Column("id", sa.BigInteger, primary_key=True, autoincrement=True),
        sa.Column("order_id", UUID(as_uuid=True), sa.ForeignKey("orders.id"), nullable=False),
        sa.Column("location_id", sa.String(16), sa.ForeignKey("locations.id"), nullable=False),
        sa.Column("sku_id", sa.String(32), sa.ForeignKey("skus.id"), nullable=False),
        sa.Column("qty", sa.Integer, nullable=False),
        sa.Column("distance_km", sa.Float, nullable=False),
        sa.UniqueConstraint("order_id", "location_id", "sku_id", name="uq_allocations_line"),
        sa.CheckConstraint("qty > 0", name="ck_allocations_qty_pos"),
    )
    op.create_index("ix_allocations_order_id", "allocations", ["order_id"])

    op.create_table(
        "idempotency_keys",
        sa.Column("scope", sa.String(64), primary_key=True),
        sa.Column("key", sa.String(128), primary_key=True),
        sa.Column("request_hash", sa.String(64), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("owner", sa.String(64), nullable=True),
        sa.Column("locked_until", TS, nullable=False),
        sa.Column("response_code", sa.Integer, nullable=True),
        sa.Column("response_body", JSONB, nullable=True),
        sa.Column("created_at", TS, nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", TS, nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("status IN ('IN_PROGRESS','COMPLETED')", name="ck_idempotency_status"),
    )


def downgrade() -> None:
    for table in (
        "idempotency_keys", "allocations", "order_events", "orders",
        "reservation_lines", "reservations", "inventory", "skus", "locations",
    ):
        op.drop_table(table)
