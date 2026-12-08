from __future__ import annotations

import uuid

from pydantic import BaseModel, Field


class StockUpdate(BaseModel):
    on_hand: int = Field(ge=0)
    safety_stock: int = Field(ge=0, default=0)


class Point(BaseModel):
    x: float = Field(ge=0, le=10_000)
    y: float = Field(ge=0, le=10_000)


class CartLine(BaseModel):
    sku_id: str = Field(min_length=1, max_length=32)
    qty: int = Field(ge=1, le=100)


class ReservationRequest(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)
    ship_to: Point
    lines: list[CartLine] = Field(min_length=1, max_length=50)


class CheckoutRequest(BaseModel):
    reservation_id: uuid.UUID
