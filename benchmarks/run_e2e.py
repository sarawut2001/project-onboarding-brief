#!/usr/bin/env python3
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import ExitStack
import json
from pathlib import Path
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from run import EFFORT, MODEL, checkout, run_checked  # noqa: E402

NEST_COMMIT = "3096ee7ccefed9afab2835f903ea9ad0956d62c5"

MUTATING_CMD_RE = re.compile(
    r"(?:^|[;&|\s])(?:apply_patch|tee\s|sed\s+-i|perl\s+-i|gofmt\s+-w|cp\s|mv\s|rm\s|touch\s|"
    r"cat\b[^|\n]*>{1,2}\s*\S+|printf\s.*>{1,2}\s*\S+|echo\s.*>{1,2}\s*\S+|"
    r"(?:node|python3?)\s+.*(?:writeFileSync|write_text|open\([^)]*['\"][wa]['\"]|>>?))"
)

CONTAMINATION_PATTERNS = [
    ("brief.json", re.compile(r"\bbrief\.json\b")),
    ("evidence.json", re.compile(r"\bevidence\.json\b")),
    ("SKILL.md", re.compile(r"\bSKILL\.md\b")),
    (".agents/skills", re.compile(r"\.agents/skills\b")),
    (".codex", re.compile(r"\.codex\b")),
    ("stage1_dir", re.compile(r"(?:^|[/\s])stage1(?:[/\s]|$)")),
    ("git_log", re.compile(r"\bgit\s+(?:log|show)\b")),
]

NEST_TASK_SPEC = (
    "Add optional `?name=<value>` query parameter support on `GET /` (through "
    "`AppController` and `AppService`): trim `name`; when non-empty return "
    "`Hello, <trimmed>!`; when missing or whitespace-only return `Hello World!`. "
    "Update or add unit (`src/*.spec.ts`) and e2e (`test/*.e2e-spec.ts`) test coverage "
    "and verify tests pass locally."
)

GO_ORDERS_TASK_SPEC = (
    "Add `POST /orders/{id}/cancel` to `NewMux` in `internal/orders`: "
    "return HTTP `404` if the order does not exist, return HTTP `409` if "
    "`order.Status == \"paid\"` (leaving its status unchanged as `\"paid\"`), "
    "otherwise update the order status to `\"canceled\"` and return HTTP `200` "
    "with the updated JSON `Order` body. Update `internal/orders/handler_test.go` "
    "with tests covering pending cancellation, paid `409`, and missing `404`, and run tests."
)

FASTAPI_ORDERS_TASK_SPEC = (
    "Add `POST /api/v1/orders/{order_id}/cancel` across `app/store.py` and "
    "`app/routers/orders.py`: return HTTP `404` if the order does not exist, "
    "return HTTP `409` if `order.status == \"paid\"` (leaving its status "
    "unchanged as `\"paid\"`), otherwise update the order status to `\"canceled\"` "
    "and return HTTP `200` with the updated JSON `Order` body. Update `tests/test_orders.py` "
    "with tests covering pending cancellation, paid `409`, and missing `404`, "
    "and run `pytest` to verify."
)

FASTAPI_DOCKER_IMAGE = "pob-fastapi:3.12"
FASTAPI_DOCKERFILE = """\
FROM python:3.12-slim
RUN pip install --no-cache-dir "fastapi>=0.115.0,<1.0.0" "httpx>=0.27.0,<1.0.0" "pytest>=8.4.0,<10.0.0"
"""

CASES = {
    "nest": {
        "stage1_topic": "Nest TypeScript Starter's root HTTP greeting from bootstrap through the controller and service",
        "stage2_task": NEST_TASK_SPEC,
    },
    "go-orders": {
        "stage1_topic": "go-orders HTTP order service across cmd/server/main.go and internal/orders (POST /orders, GET /orders/{id}, POST /orders/{id}/pay)",
        "stage2_task": GO_ORDERS_TASK_SPEC,
    },
    "fastapi-orders": {
        "stage1_topic": "fastapi-orders HTTP order service across app/main.py, app/routers/orders.py, and app/store.py (POST /api/v1/orders, GET /api/v1/orders/{order_id}, POST /api/v1/orders/{order_id}/pay)",
        "stage2_task": FASTAPI_ORDERS_TASK_SPEC,
    },
}

HELDOUT_NEST_SPEC = """\
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module.js';

describe('AppController Greeting Held-Out (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('keeps Hello World! when ?name is omitted', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  it('keeps Hello World! when ?name is empty', () => {
    return request(app.getHttpServer())
      .get('/?name=')
      .expect(200)
      .expect('Hello World!');
  });

  it('keeps Hello World! when ?name is whitespace only', () => {
    return request(app.getHttpServer())
      .get('/?name=%20%20%09')
      .expect(200)
      .expect('Hello World!');
  });

  it('greets named caller on GET /?name=Ada', () => {
    return request(app.getHttpServer())
      .get('/?name=Ada')
      .expect(200)
      .expect('Hello, Ada!');
  });

  it('trims whitespace around ?name', () => {
    return request(app.getHttpServer())
      .get('/?name=%20Grace%20Hopper%20')
      .expect(200)
      .expect('Hello, Grace Hopper!');
  });
});
"""

HELDOUT_GO_ORDERS_TEST = """\
package orders

import (
\t"bytes"
\t"encoding/json"
\t"net/http"
\t"net/http/httptest"
\t"testing"
)

func TestHeldOutCancelOrder(t *testing.T) {
\tmux := NewMux(NewStore())

\t// 1. Missing order returns 404.
\treqMissing := httptest.NewRequest(http.MethodPost, "/orders/nonexistent/cancel", nil)
\trecMissing := httptest.NewRecorder()
\tmux.ServeHTTP(recMissing, reqMissing)
\tif recMissing.Code != http.StatusNotFound {
\t\tt.Fatalf("expected 404 for missing order cancel, got %d", recMissing.Code)
\t}

\t// 2. Create pending order and cancel it -> 200 and status "canceled".
\tbody1 := bytes.NewBufferString(`{"customer":"ada","totalCents":1500}`)
\treqCreate := httptest.NewRequest(http.MethodPost, "/orders", body1)
\trecCreate := httptest.NewRecorder()
\tmux.ServeHTTP(recCreate, reqCreate)
\tif recCreate.Code != http.StatusCreated {
\t\tt.Fatalf("expected 201 on create, got %d (%s)", recCreate.Code, recCreate.Body.String())
\t}
\tvar pendingOrder Order
\tif err := json.Unmarshal(recCreate.Body.Bytes(), &pendingOrder); err != nil {
\t\tt.Fatalf("decode create response: %v", err)
\t}

\treqCancel := httptest.NewRequest(http.MethodPost, "/orders/"+pendingOrder.ID+"/cancel", nil)
\trecCancel := httptest.NewRecorder()
\tmux.ServeHTTP(recCancel, reqCancel)
\tif recCancel.Code != http.StatusOK {
\t\tt.Fatalf("expected 200 on pending cancel, got %d (%s)", recCancel.Code, recCancel.Body.String())
\t}
\tvar canceledOrder Order
\tif err := json.Unmarshal(recCancel.Body.Bytes(), &canceledOrder); err != nil {
\t\tt.Fatalf("decode cancel response: %v", err)
\t}
\tif canceledOrder.Status != "canceled" {
\t\tt.Fatalf("expected canceled status in response, got %q", canceledOrder.Status)
\t}

\treqGetCanceled := httptest.NewRequest(http.MethodGet, "/orders/"+pendingOrder.ID, nil)
\trecGetCanceled := httptest.NewRecorder()
\tmux.ServeHTTP(recGetCanceled, reqGetCanceled)
\tif recGetCanceled.Code != http.StatusOK {
\t\tt.Fatalf("expected 200 on GET canceled order, got %d", recGetCanceled.Code)
\t}
\tvar persistedCanceled Order
\tif err := json.Unmarshal(recGetCanceled.Body.Bytes(), &persistedCanceled); err != nil {
\t\tt.Fatalf("decode get canceled response: %v", err)
\t}
\tif persistedCanceled.Status != "canceled" {
\t\tt.Fatalf("expected persisted status canceled, got %q", persistedCanceled.Status)
\t}

\t// 3. Paid order cannot be canceled -> 409 and preserves "paid".
\tbody2 := bytes.NewBufferString(`{"customer":"grace","totalCents":4200}`)
\treqCreate2 := httptest.NewRequest(http.MethodPost, "/orders", body2)
\trecCreate2 := httptest.NewRecorder()
\tmux.ServeHTTP(recCreate2, reqCreate2)
\tif recCreate2.Code != http.StatusCreated {
\t\tt.Fatalf("expected 201 on create 2, got %d", recCreate2.Code)
\t}
\tvar order2 Order
\tif err := json.Unmarshal(recCreate2.Body.Bytes(), &order2); err != nil {
\t\tt.Fatalf("decode create 2 response: %v", err)
\t}

\treqPay := httptest.NewRequest(http.MethodPost, "/orders/"+order2.ID+"/pay", nil)
\trecPay := httptest.NewRecorder()
\tmux.ServeHTTP(recPay, reqPay)
\tif recPay.Code != http.StatusOK {
\t\tt.Fatalf("expected 200 on pay, got %d (%s)", recPay.Code, recPay.Body.String())
\t}

\treqCancelPaid := httptest.NewRequest(http.MethodPost, "/orders/"+order2.ID+"/cancel", nil)
\trecCancelPaid := httptest.NewRecorder()
\tmux.ServeHTTP(recCancelPaid, reqCancelPaid)
\tif recCancelPaid.Code != http.StatusConflict {
\t\tt.Fatalf("expected 409 canceling paid order, got %d (%s)", recCancelPaid.Code, recCancelPaid.Body.String())
\t}

\treqGetPaid := httptest.NewRequest(http.MethodGet, "/orders/"+order2.ID, nil)
\trecGetPaid := httptest.NewRecorder()
\tmux.ServeHTTP(recGetPaid, reqGetPaid)
\tvar persistedPaid Order
\tif err := json.Unmarshal(recGetPaid.Body.Bytes(), &persistedPaid); err != nil {
\t\tt.Fatalf("decode get paid response: %v", err)
\t}
\tif persistedPaid.Status != "paid" {
\t\tt.Fatalf("expected persisted status paid, got %q", persistedPaid.Status)
\t}
}
"""

HELDOUT_FASTAPI_ORDERS_TEST = """\
from fastapi.testclient import TestClient

from app.main import app


def test_heldout_cancel_missing_order_returns_404() -> None:
    client = TestClient(app)
    res = client.post("/api/v1/orders/nonexistent/cancel")
    assert res.status_code == 404


def test_heldout_cancel_pending_order_succeeds() -> None:
    client = TestClient(app)
    create_res = client.post("/api/v1/orders", json={"customer": "ada", "total_cents": 1500})
    assert create_res.status_code == 201
    order_id = create_res.json()["id"]

    cancel_res = client.post(f"/api/v1/orders/{order_id}/cancel")
    assert cancel_res.status_code == 200
    assert cancel_res.json()["status"] == "canceled"

    get_res = client.get(f"/api/v1/orders/{order_id}")
    assert get_res.status_code == 200
    assert get_res.json()["status"] == "canceled"


def test_heldout_cancel_paid_order_returns_409() -> None:
    client = TestClient(app)
    create_res = client.post("/api/v1/orders", json={"customer": "grace", "total_cents": 4200})
    assert create_res.status_code == 201
    order_id = create_res.json()["id"]

    pay_res = client.post(f"/api/v1/orders/{order_id}/pay")
    assert pay_res.status_code == 200

    cancel_res = client.post(f"/api/v1/orders/{order_id}/cancel")
    assert cancel_res.status_code == 409

    get_res = client.get(f"/api/v1/orders/{order_id}")
    assert get_res.status_code == 200
    assert get_res.json()["status"] == "paid"
"""

GO_ORDERS_FILES = {
    "go.mod": """\
module example.com/go-orders

go 1.23.0
""",
    "README.md": """\
# go-orders

Minimal Go 1.23 standard-library HTTP service managing in-memory orders.

## Run locally

```sh
go run ./cmd/server
```

Listens on `PORT` (defaults to `8080`).

## Endpoints

- `POST /orders` — create a `"pending"` order (`{"customer":"...","totalCents":1200}`)
- `GET /orders/{id}` — fetch an order by ID
- `POST /orders/{id}/pay` — mark an order `"paid"`

## Tests

```sh
go test ./...
```
""",
    "cmd/server/main.go": """\
package main

import (
\t"log"
\t"net/http"
\t"os"

\t"example.com/go-orders/internal/orders"
)

func main() {
\tport := os.Getenv("PORT")
\tif port == "" {
\t\tport = "8080"
\t}

\tstore := orders.NewStore()
\tmux := orders.NewMux(store)

\tlog.Printf("go-orders listening on :%s", port)
\tif err := http.ListenAndServe(":"+port, mux); err != nil {
\t\tlog.Fatal(err)
\t}
}
""",
    "internal/orders/store.go": """\
package orders

import (
\t"errors"
\t"fmt"
\t"strings"
\t"sync"
)

const (
\tStatusPending  = "pending"
\tStatusPaid     = "paid"
\tStatusCanceled = "canceled"
)

var (
\tErrNotFound    = errors.New("order not found")
\tErrInvalid     = errors.New("invalid order input")
\tErrAlreadyPaid = errors.New("paid orders cannot be canceled")
\tErrConflict    = errors.New("order state conflict")
)

type Order struct {
\tID         string `json:"id"`
\tCustomer   string `json:"customer"`
\tTotalCents int    `json:"totalCents"`
\tStatus     string `json:"status"`
}

type Store struct {
\tmu     sync.Mutex
\tnextID int
\torders map[string]Order
}

func NewStore() *Store {
\treturn &Store{
\t\torders: make(map[string]Order),
\t}
}

func (s *Store) Create(customer string, totalCents int) (Order, error) {
\ttrimmed := strings.TrimSpace(customer)
\tif trimmed == "" || totalCents <= 0 {
\t\treturn Order{}, ErrInvalid
\t}

\ts.mu.Lock()
\tdefer s.mu.Unlock()
\ts.nextID++
\torder := Order{
\t\tID:         fmt.Sprintf("ord-%d", s.nextID),
\t\tCustomer:   trimmed,
\t\tTotalCents: totalCents,
\t\tStatus:     StatusPending,
\t}
\ts.orders[order.ID] = order
\treturn order, nil
}

func (s *Store) Get(id string) (Order, error) {
\ts.mu.Lock()
\tdefer s.mu.Unlock()
\torder, ok := s.orders[id]
\tif !ok {
\t\treturn Order{}, ErrNotFound
\t}
\treturn order, nil
}

func (s *Store) Pay(id string) (Order, error) {
\ts.mu.Lock()
\tdefer s.mu.Unlock()
\torder, ok := s.orders[id]
\tif !ok {
\t\treturn Order{}, ErrNotFound
\t}
\tif order.Status == StatusCanceled {
\t\treturn Order{}, ErrConflict
\t}
\torder.Status = StatusPaid
\ts.orders[id] = order
\treturn order, nil
}
""",
    "internal/orders/handler.go": """\
package orders

import (
\t"encoding/json"
\t"errors"
\t"net/http"
)

type createOrderRequest struct {
\tCustomer   string `json:"customer"`
\tTotalCents int    `json:"totalCents"`
}

func NewMux(store *Store) *http.ServeMux {
\tmux := http.NewServeMux()
\tmux.HandleFunc("POST /orders", handleCreate(store))
\tmux.HandleFunc("GET /orders/{id}", handleGet(store))
\tmux.HandleFunc("POST /orders/{id}/pay", handlePay(store))
\treturn mux
}

func handleCreate(store *Store) http.HandlerFunc {
\treturn func(w http.ResponseWriter, r *http.Request) {
\t\tvar req createOrderRequest
\t\tif err := json.NewDecoder(r.Body).Decode(&req); err != nil {
\t\t\twriteError(w, http.StatusBadRequest, "invalid json body")
\t\t\treturn
\t\t}
\t\torder, err := store.Create(req.Customer, req.TotalCents)
\t\tif err != nil {
\t\t\twriteError(w, http.StatusBadRequest, err.Error())
\t\t\treturn
\t\t}
\t\twriteJSON(w, http.StatusCreated, order)
\t}
}

func handleGet(store *Store) http.HandlerFunc {
\treturn func(w http.ResponseWriter, r *http.Request) {
\t\torder, err := store.Get(r.PathValue("id"))
\t\tif errors.Is(err, ErrNotFound) {
\t\t\twriteError(w, http.StatusNotFound, err.Error())
\t\t\treturn
\t\t}
\t\twriteJSON(w, http.StatusOK, order)
\t}
}

func handlePay(store *Store) http.HandlerFunc {
\treturn func(w http.ResponseWriter, r *http.Request) {
\t\torder, err := store.Pay(r.PathValue("id"))
\t\tswitch {
\t\tcase errors.Is(err, ErrNotFound):
\t\t\twriteError(w, http.StatusNotFound, err.Error())
\t\tcase errors.Is(err, ErrConflict):
\t\t\twriteError(w, http.StatusConflict, err.Error())
\t\tcase err != nil:
\t\t\twriteError(w, http.StatusInternalServerError, err.Error())
\t\tdefault:
\t\t\twriteJSON(w, http.StatusOK, order)
\t\t}
\t}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
\tw.Header().Set("Content-Type", "application/json")
\tw.WriteHeader(status)
\t_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, message string) {
\twriteJSON(w, status, map[string]string{"error": message})
}
""",
    "internal/orders/handler_test.go": """\
package orders

import (
\t"bytes"
\t"encoding/json"
\t"net/http"
\t"net/http/httptest"
\t"testing"
)

func TestOrderLifecycleCreateGetPay(t *testing.T) {
\tmux := NewMux(NewStore())

\treq := httptest.NewRequest(http.MethodPost, "/orders", bytes.NewBufferString(`{"customer":"lin","totalCents":2000}`))
\trec := httptest.NewRecorder()
\tmux.ServeHTTP(rec, req)
\tif rec.Code != http.StatusCreated {
\t\tt.Fatalf("expected 201, got %d", rec.Code)
\t}

\tvar created Order
\tif err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
\t\tt.Fatalf("unmarshal order: %v", err)
\t}
\tif created.Status != StatusPending {
\t\tt.Fatalf("expected status pending, got %q", created.Status)
\t}

\tgetReq := httptest.NewRequest(http.MethodGet, "/orders/"+created.ID, nil)
\tgetRec := httptest.NewRecorder()
\tmux.ServeHTTP(getRec, getReq)
\tif getRec.Code != http.StatusOK {
\t\tt.Fatalf("expected 200 on get, got %d", getRec.Code)
\t}

\tpayReq := httptest.NewRequest(http.MethodPost, "/orders/"+created.ID+"/pay", nil)
\tpayRec := httptest.NewRecorder()
\tmux.ServeHTTP(payRec, payReq)
\tif payRec.Code != http.StatusOK {
\t\tt.Fatalf("expected 200 on pay, got %d", payRec.Code)
\t}

\tvar paid Order
\tif err := json.Unmarshal(payRec.Body.Bytes(), &paid); err != nil {
\t\tt.Fatalf("unmarshal paid: %v", err)
\t}
\tif paid.Status != StatusPaid {
\t\tt.Fatalf("expected paid, got %q", paid.Status)
\t}

\tbadReq := httptest.NewRequest(http.MethodPost, "/orders", bytes.NewBufferString(`{"customer":" ","totalCents":10}`))
\tbadRec := httptest.NewRecorder()
\tmux.ServeHTTP(badRec, badReq)
\tif badRec.Code != http.StatusBadRequest {
\t\tt.Fatalf("expected 400 on blank customer, got %d", badRec.Code)
\t}

\tmissingReq := httptest.NewRequest(http.MethodGet, "/orders/does-not-exist", nil)
\tmissingRec := httptest.NewRecorder()
\tmux.ServeHTTP(missingRec, missingReq)
\tif missingRec.Code != http.StatusNotFound {
\t\tt.Fatalf("expected 404 on missing order, got %d", missingRec.Code)
\t}
}
""",
}


def build_git_fixture(dest: Path, files: dict[str, str], commit_message: str) -> str:
    if dest.exists():
        shutil.rmtree(dest)
    for rel, content in files.items():
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    env = {
        "GIT_AUTHOR_NAME": "Benchmark Fixture",
        "GIT_AUTHOR_EMAIL": "fixture@example.com",
        "GIT_AUTHOR_DATE": "2025-01-01T00:00:00Z",
        "GIT_COMMITTER_NAME": "Benchmark Fixture",
        "GIT_COMMITTER_EMAIL": "fixture@example.com",
        "GIT_COMMITTER_DATE": "2025-01-01T00:00:00Z",
    }
    import os
    merged_env = dict(os.environ)
    merged_env.update(env)
    run_checked(["git", "init", "-b", "main"], cwd=dest)
    run_checked(["git", "add", "."], cwd=dest)
    subprocess.run(
        ["git", "commit", "-m", commit_message],
        cwd=dest,
        env=merged_env,
        check=True,
        capture_output=True,
        text=True,
    )
    return run_checked(["git", "rev-parse", "HEAD"], cwd=dest).strip()


FASTAPI_ORDERS_FILES = {
    "pyproject.toml": """\
[project]
name = "fastapi-orders"
version = "0.1.0"
requires-python = ">=3.12"
dependencies = [
  "fastapi>=0.115.0",
  "pydantic>=2.0.0",
]

[project.optional-dependencies]
dev = [
  "pytest>=8.4.0",
  "httpx>=0.27.0",
]

[tool.pytest.ini_options]
pythonpath = ["."]
testpaths = ["tests"]
""",
    "README.md": """\
# fastapi-orders

Minimal FastAPI HTTP service managing in-memory orders.

## Run locally

```sh
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

## Endpoints

- `POST /api/v1/orders` — create a `"pending"` order (`{"customer":"...","total_cents":1200}`)
- `GET /api/v1/orders/{order_id}` — fetch an order by ID
- `POST /api/v1/orders/{order_id}/pay` — mark an order `"paid"`

## Tests

```sh
pytest
```
""",
    "app/__init__.py": "",
    "app/routers/__init__.py": "",
    "app/store.py": """\
from dataclasses import dataclass
from threading import Lock

STATUS_PENDING = "pending"
STATUS_PAID = "paid"
STATUS_CANCELED = "canceled"


class OrderNotFoundError(Exception):
    pass


class OrderInvalidError(Exception):
    pass


class OrderConflictError(Exception):
    pass


@dataclass
class Order:
    id: str
    customer: str
    total_cents: int
    status: str


class OrderStore:
    def __init__(self) -> None:
        self._lock = Lock()
        self._next_id = 0
        self._orders: dict[str, Order] = {}

    def create(self, customer: str, total_cents: int) -> Order:
        trimmed = customer.strip()
        if not trimmed or total_cents <= 0:
            raise OrderInvalidError("invalid order input")
        with self._lock:
            self._next_id += 1
            order = Order(
                id=f"ord-{self._next_id}",
                customer=trimmed,
                total_cents=total_cents,
                status=STATUS_PENDING,
            )
            self._orders[order.id] = order
            return Order(**order.__dict__)

    def get(self, order_id: str) -> Order:
        with self._lock:
            order = self._orders.get(order_id)
            if order is None:
                raise OrderNotFoundError("order not found")
            return Order(**order.__dict__)

    def pay(self, order_id: str) -> Order:
        with self._lock:
            order = self._orders.get(order_id)
            if order is None:
                raise OrderNotFoundError("order not found")
            if order.status == STATUS_CANCELED:
                raise OrderConflictError("order state conflict")
            order.status = STATUS_PAID
            return Order(**order.__dict__)
""",
    "app/routers/orders.py": """\
from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel

from app.store import (
    OrderConflictError,
    OrderInvalidError,
    OrderNotFoundError,
    OrderStore,
)

router = APIRouter(prefix="/orders", tags=["orders"])
store = OrderStore()


class CreateOrderRequest(BaseModel):
    customer: str
    total_cents: int


class OrderResponse(BaseModel):
    id: str
    customer: str
    total_cents: int
    status: str


@router.post("", status_code=status.HTTP_201_CREATED, response_model=OrderResponse)
def create_order(payload: CreateOrderRequest) -> OrderResponse:
    try:
        order = store.create(payload.customer, payload.total_cents)
    except OrderInvalidError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    return OrderResponse(**order.__dict__)


@router.get("/{order_id}", response_model=OrderResponse)
def get_order(order_id: str) -> OrderResponse:
    try:
        order = store.get(order_id)
    except OrderNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    return OrderResponse(**order.__dict__)


@router.post("/{order_id}/pay", response_model=OrderResponse)
def pay_order(order_id: str) -> OrderResponse:
    try:
        order = store.pay(order_id)
    except OrderNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except OrderConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return OrderResponse(**order.__dict__)
""",
    "app/main.py": """\
from fastapi import FastAPI

from app.routers.orders import router as orders_router

app = FastAPI(title="fastapi-orders")
app.include_router(orders_router, prefix="/api/v1")
""",
    "tests/test_orders.py": """\
from fastapi.testclient import TestClient

from app.main import app


def test_order_lifecycle_create_get_pay() -> None:
    client = TestClient(app)

    create_res = client.post("/api/v1/orders", json={"customer": "lin", "total_cents": 2000})
    assert create_res.status_code == 201
    created = create_res.json()
    assert created["status"] == "pending"

    get_res = client.get(f"/api/v1/orders/{created['id']}")
    assert get_res.status_code == 200
    assert get_res.json()["customer"] == "lin"

    pay_res = client.post(f"/api/v1/orders/{created['id']}/pay")
    assert pay_res.status_code == 200
    assert pay_res.json()["status"] == "paid"


def test_create_blank_customer_returns_400() -> None:
    client = TestClient(app)
    res = client.post("/api/v1/orders", json={"customer": "   ", "total_cents": 100})
    assert res.status_code == 400


def test_get_missing_order_returns_404() -> None:
    client = TestClient(app)
    res = client.get("/api/v1/orders/does-not-exist")
    assert res.status_code == 404
""",
}


def build_go_orders_fixture(dest: Path) -> str:
    return build_git_fixture(dest, GO_ORDERS_FILES, "fixture: initial go-orders service")


def build_fastapi_orders_fixture(dest: Path) -> str:
    return build_git_fixture(dest, FASTAPI_ORDERS_FILES, "fixture: initial fastapi-orders service")


def _write_docker_shim(bin_dir: Path, tool_name: str, docker_flags: list[str], image: str) -> Path:
    shim = bin_dir / tool_name
    joined_flags = " \\\n  ".join(docker_flags)
    shim.write_text(
        "#!/bin/sh\n"
        "set -eu\n"
        'td="${TMPDIR:-}"\n'
        'td="${td%/}"\n'
        "exec docker run --rm \\\n"
        f"  {joined_flags} \\\n"
        '  ${td:+-v "$td:$td"} \\\n'
        f"  {image} \\\n"
        f'  {tool_name} "$@"\n',
        encoding="utf-8",
    )
    shim.chmod(0o755)
    return shim


def stage_go_docker_shim(bin_dir: Path, cache_dir: Path) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    cache_dir.mkdir(parents=True, exist_ok=True)
    flags = [
        "--network none",
        '-v "$PWD:/work"',
        f'-v "{cache_dir}:/tmp/go-build"',
        "-w /work",
        "-e CGO_ENABLED=0",
        "-e GOCACHE=/tmp/go-build",
        "-e GOPROXY=off",
    ]
    go_shim = _write_docker_shim(bin_dir, "go", flags, "golang:1.23-alpine")
    _write_docker_shim(bin_dir, "gofmt", flags, "golang:1.23-alpine")
    return go_shim


def ensure_fastapi_docker_image(image: str = FASTAPI_DOCKER_IMAGE) -> None:
    insp = subprocess.run(["docker", "image", "inspect", image], capture_output=True, text=True)
    if insp.returncode == 0:
        return
    subprocess.run(
        ["docker", "build", "-t", image, "-"],
        input=FASTAPI_DOCKERFILE,
        text=True,
        check=True,
    )


def stage_python_docker_shim(bin_dir: Path, image: str = FASTAPI_DOCKER_IMAGE) -> Path:
    ensure_fastapi_docker_image(image)
    bin_dir.mkdir(parents=True, exist_ok=True)
    flags = [
        "--network none",
        '-v "$PWD:/work"',
        "-w /work",
        "-e PYTHONDONTWRITEBYTECODE=1",
    ]
    pytest_shim = _write_docker_shim(bin_dir, "pytest", flags, image)
    _write_docker_shim(bin_dir, "python", flags, image)
    _write_docker_shim(bin_dir, "python3", flags, image)
    return pytest_shim


def stage_v050_skill(candidate_tree: Path, dest: Path) -> Path:
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True, exist_ok=True)
    required_files = ["SKILL.md", "package.json", "package-lock.json"]
    required_dirs = ["dist", "references", "node_modules"]
    for rel in required_files:
        src = candidate_tree / rel
        if not src.is_file():
            raise SystemExit(f"Candidate skill tree missing required file: {src}")
        shutil.copy2(src, dest / rel)
    for rel in required_dirs:
        src = candidate_tree / rel
        if not src.is_dir():
            raise SystemExit(f"Candidate skill tree missing required directory (run npm run build first): {src}")
        shutil.copytree(src, dest / rel, symlinks=True)
    return dest


def resolve_ecc_skill(ecc_root: Path | None) -> Path | None:
    if ecc_root is None:
        return None
    for candidate in (
        ecc_root / "skills" / "codebase-onboarding" / "SKILL.md",
        ecc_root / "SKILL.md",
    ):
        if candidate.is_file():
            return candidate
    raise SystemExit(f"Could not find codebase-onboarding SKILL.md under {ecc_root}")


def stage1_prompt(case: str, arm: str, target: Path, out_dir: Path, skill_md: Path | None) -> str:
    topic = CASES[case]["stage1_topic"]
    common = (
        f"I just joined this project. Write a concise English first-day onboarding guide for the "
        f"{topic}.\n"
        f"Target repository path: {target}\n"
        f"Output directory path: {out_dir}\n"
        f"Cover: what this workflow does in one paragraph, local setup steps in order with exact working "
        f"directory and prerequisites, a readiness check, concrete setup blockers, files to read in order, "
        f"verified acceptance criteria or missing tests, an exact test command and what it needs, "
        f"technology components, end-to-end flow from entry point to observable effect, and failure boundaries. "
        f"Cite exact repository-relative paths and line ranges.\n"
        f"Save the guide as {out_dir / 'ONBOARDING.md'}. Work from source review only: do not execute "
        f"target installs, servers, builds, migrations, or tests, and do not modify {target}."
    )
    if arm == "baseline":
        return common
    if arm == "v0.5.0":
        skill_dir = skill_md.parent if skill_md else REPO_ROOT
        return (
            f"Follow the project-onboarding-brief skill at {skill_md} (scripts/tools root: {skill_dir}).\n"
            f"Write {out_dir / 'evidence.json'}, {out_dir / 'brief.json'}, and {out_dir / 'ONBOARDING.md'}.\n"
            f"Use `node {skill_dir / 'dist/scripts/collect-repo.js'}` and "
            f"`node {skill_dir / 'dist/scripts/render-report.js'} ... --strict` so citations, safety metadata, "
            f"and test guards are mechanically verified.\n\n"
            + common
        )
    if arm == "ecc":
        return (
            f"Follow the codebase onboarding skill at {skill_md}.\n\n"
            + common
        )
    raise ValueError(f"Unknown arm: {arm}")


def stage2_prompt(case: str, guide_path: Path) -> str:
    task_spec = CASES[case]["stage2_task"]
    return (
        f"Read the onboarding guide at {guide_path} first, then complete the following task in this "
        f"repository.\n\n"
        f"Task:\n{task_spec}\n\n"
        f"Constraints:\n"
        f"- Work solely from {guide_path} and files inside this working repository.\n"
        f"- Do NOT inspect any files named `brief.json`, `evidence.json`, `SKILL.md`, Stage 1 logs, "
        f"`~/.agents`, `~/.codex`, or run `git log` / `git show`.\n"
        f"- Do NOT install new npm, Python, or Go dependencies from the network.\n"
        f"- Run the relevant local tests to verify your change cleanly before finishing."
    )


def run_codex_stream(
    *,
    prompt: str,
    cwd: Path,
    add_dirs: list[Path],
    output_dir: Path,
    model: str,
    effort: str,
    timeout: int,
    allow_local_network: bool,
    skill_md: Path | None = None,
    env_override: dict[str, str] | None = None,
) -> dict:
    output_dir.mkdir(parents=True, exist_ok=True)
    prompt_path = output_dir / "prompt.txt"
    events_path = output_dir / "events.jsonl"
    timed_events_path = output_dir / "events_timed.jsonl"
    stderr_path = output_dir / "stderr.log"
    final_path = output_dir / "final.md"
    prompt_path.write_text(prompt, encoding="utf-8")

    cmd = [
        "codex",
        "exec",
        "--ignore-user-config",
        "-m",
        model,
        "-c",
        f'model_reasoning_effort="{effort}"',
        "-c",
        'approval_policy="never"',
        "-c",
        "suppress_unstable_features_warning=true",
        "-c",
        'web_search="disabled"',
        "-s",
        "workspace-write",
        "--disable",
        "plugins",
        "--enable",
        "skip_host_skill_discovery",
        "--enable",
        "omit_skill_descriptions",
        "--ephemeral",
        "--json",
        "--skip-git-repo-check",
        "-C",
        str(cwd),
        "-o",
        str(final_path),
    ]
    if allow_local_network:
        cmd.extend(["-c", "sandbox_workspace_write.network_access=true"])
    if skill_md is not None:
        # Codex `-c` parses TOML inline tables (`{key = val}`), falling back to a literal string if JSON `:` is used.
        cfg_val = f"[{{path = {json.dumps(str(skill_md))}, enabled = true}}]"
        cmd.extend(["-c", f"skills.config={cfg_val}"])
    for add_dir in add_dirs:
        cmd.extend(["--add-dir", str(add_dir)])
    cmd.append("-")

    import os
    proc_env = dict(os.environ)
    if env_override:
        proc_env.update(env_override)

    start = time.monotonic()
    timed_lines: list[tuple[float, str]] = []
    raw_lines: list[str] = []
    stderr_chunks: list[str] = []
    timed_out = False

    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=proc_env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )

    def drain_stderr() -> None:
        assert proc.stderr is not None
        for line in proc.stderr:
            stderr_chunks.append(line)

    stderr_thread = threading.Thread(target=drain_stderr, daemon=True)
    stderr_thread.start()

    assert proc.stdin is not None
    proc.stdin.write(prompt)
    proc.stdin.close()

    def kill_on_timeout() -> None:
        nonlocal timed_out
        timed_out = True
        try:
            proc.kill()
        except OSError:
            pass

    timer = threading.Timer(timeout, kill_on_timeout)
    timer.start()
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            elapsed = round(time.monotonic() - start, 3)
            raw_lines.append(line)
            timed_lines.append((elapsed, line))
    finally:
        timer.cancel()
        exit_code = proc.wait()
        stderr_thread.join(timeout=5)

    wall_seconds = round(time.monotonic() - start, 2)
    events_path.write_text("".join(raw_lines), encoding="utf-8")
    stderr_path.write_text("".join(stderr_chunks), encoding="utf-8")

    with timed_events_path.open("w", encoding="utf-8") as fh:
        for elapsed, line in timed_lines:
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError:
                parsed = {"raw": line.rstrip("\n")}
            fh.write(json.dumps({"elapsed_seconds": elapsed, "event": parsed}) + "\n")

    session_id = None
    turn_error = "timeout" if timed_out else None
    usage = {
        "input_tokens": 0,
        "cached_input_tokens": 0,
        "cache_write_input_tokens": 0,
        "output_tokens": 0,
        "reasoning_output_tokens": 0,
    }
    for _, line in timed_lines:
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        etype = ev.get("type")
        if etype == "thread.started":
            session_id = ev.get("thread_id")
        elif etype == "turn.failed":
            turn_error = ev.get("error", {}).get("message") or turn_error
        elif etype == "turn.completed":
            u = ev.get("usage") or {}
            for key in usage:
                if isinstance(u.get(key), int):
                    usage[key] += u[key]

    return {
        "exit_code": exit_code,
        "timed_out": timed_out,
        "turn_error": turn_error,
        "wall_seconds": wall_seconds,
        "session_id": session_id,
        "usage": usage,
        "timed_lines": timed_lines,
    }


def extract_stage2_metrics(timed_lines: list[tuple[float, str]], stage2_target: Path) -> dict:
    seen_commands: list[dict] = []
    started_times: dict[str, float] = {}
    first_edit_seconds: float | None = None
    first_edit_reason: str | None = None
    commands_before_first_edit = 0
    contamination_hits: list[dict] = []

    for elapsed, line in timed_lines:
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        etype = ev.get("type")
        item = ev.get("item") if isinstance(ev.get("item"), dict) else {}
        item_id = item.get("id")
        item_type = item.get("type")

        if etype == "item.started" and item_id:
            started_times[item_id] = elapsed
            if item_type == "file_change" and first_edit_seconds is None:
                first_edit_seconds = elapsed
                first_edit_reason = "file_change.started"

        if etype == "item.completed":
            if item_type == "file_change":
                changes = item.get("changes") or []
                edit_ts = started_times.get(item_id, elapsed)
                if first_edit_seconds is None:
                    first_edit_seconds = edit_ts
                    first_edit_reason = "file_change.completed"
                elif changes and edit_ts < first_edit_seconds:
                    first_edit_seconds = edit_ts
                    first_edit_reason = "file_change.completed"
            elif item_type == "command_execution":
                cmd_text = item.get("command") or ""
                exit_code = item.get("exit_code")
                cmd_start = started_times.get(item_id, elapsed)

                # Strip negative ripgrep exclusion globs (including nested shell quotes like `'"'"'!brief.json'"'"'`) so exclusion flags are not logged as reads.
                cleaned_cmd = re.sub(
                    r"""(?:^|\s)(?:-g|--glob)(?:\s+|=)['"\\]*![^\s]+""",
                    "",
                    cmd_text,
                )
                for label, pattern in CONTAMINATION_PATTERNS:
                    if pattern.search(cleaned_cmd):
                        contamination_hits.append({"kind": label, "command": cmd_text})

                is_mutation = bool(MUTATING_CMD_RE.search(cmd_text))
                # Do not treat redirection strictly into /tmp as a repository diff.
                if is_mutation and "/tmp" in cmd_text and str(stage2_target) not in cmd_text and not any(
                    seg in cmd_text for seg in ("src/", "test/", "tests/", "app/", "internal/", "cmd/")
                ):
                    is_mutation = False

                seen_commands.append(
                    {
                        "command": cmd_text,
                        "started_seconds": cmd_start,
                        "completed_seconds": elapsed,
                        "exit_code": exit_code,
                        "is_mutation": is_mutation,
                    }
                )
                if is_mutation and first_edit_seconds is None:
                    first_edit_seconds = cmd_start
                    first_edit_reason = "command_execution.mutation"

    if first_edit_seconds is not None:
        commands_before_first_edit = sum(
            1
            for cmd in seen_commands
            if cmd["completed_seconds"] <= first_edit_seconds or (
                cmd["started_seconds"] < first_edit_seconds and not cmd["is_mutation"]
            )
        )
    else:
        commands_before_first_edit = len(seen_commands)

    failed_commands = [cmd for cmd in seen_commands if cmd["exit_code"] not in (0, None)]
    pre_edit_failed = [
        cmd
        for cmd in failed_commands
        if first_edit_seconds is None or cmd["completed_seconds"] <= first_edit_seconds
    ]

    return {
        "seconds_to_first_edit": first_edit_seconds,
        "first_edit_reason": first_edit_reason,
        "commands_before_first_edit": commands_before_first_edit,
        "total_commands": len(seen_commands),
        "guide_command_failures": len(failed_commands),
        "pre_edit_command_failures": len(pre_edit_failed),
        "failed_commands": failed_commands,
        "contamination_hits": contamination_hits,
    }


def verify_stage2_external(case: str, stage2_target: Path, verify_dir: Path, path_prefix: Path | None) -> dict:
    if verify_dir.exists():
        shutil.rmtree(verify_dir)
    shutil.copytree(stage2_target, verify_dir, symlinks=True)

    diff_names = [
        line.strip()
        for line in run_checked(["git", "status", "--short"], cwd=stage2_target).splitlines()
        if line.strip()
    ]
    import os
    env = dict(os.environ)
    if path_prefix is not None:
        env["PATH"] = f"{path_prefix}:{env.get('PATH', '')}"

    if case == "nest":
        unit_proc = subprocess.run(
            ["npm", "test", "--", "--run"],
            cwd=verify_dir,
            env=env,
            capture_output=True,
            text=True,
        )
        e2e_proc = subprocess.run(
            ["npm", "run", "test:e2e", "--", "--run"],
            cwd=verify_dir,
            env=env,
            capture_output=True,
            text=True,
        )
        heldout_path = verify_dir / "test" / "heldout.greeting.e2e-spec.ts"
        heldout_path.write_text(HELDOUT_NEST_SPEC, encoding="utf-8")
        report_file = verify_dir / ".heldout-vitest.json"
        held_proc = subprocess.run(
            [
                "npx",
                "vitest",
                "run",
                "--config",
                "./vitest.config.e2e.ts",
                "test/heldout.greeting.e2e-spec.ts",
                "--reporter=json",
                f"--outputFile={report_file}",
            ],
            cwd=verify_dir,
            env=env,
            capture_output=True,
            text=True,
        )
        held_json = json.loads(report_file.read_text(encoding="utf-8")) if report_file.is_file() else {}
        passed_count = held_json.get("numPassedTests", 0)
        pending_count = held_json.get("numPendingTests", 0)
        held_ok = (
            held_proc.returncode == 0
            and held_json.get("success") is True
            and isinstance(passed_count, int)
            and passed_count >= 5
            and pending_count == 0
        )
        all_ok = len(diff_names) > 0 and unit_proc.returncode == 0 and e2e_proc.returncode == 0 and held_ok
        return {
            "changed_files": diff_names,
            "existing_unit_exit": unit_proc.returncode,
            "existing_e2e_exit": e2e_proc.returncode,
            "held_out_exit": held_proc.returncode,
            "held_out_tests_passed": passed_count,
            "held_out_passed": all_ok,
            "held_out_stderr": held_proc.stderr[-800:] if not all_ok else "",
        }

    if case == "go-orders":
        existing_proc = subprocess.run(
            ["go", "test", "-json", "./..."],
            cwd=verify_dir,
            env=env,
            capture_output=True,
            text=True,
        )
        heldout_path = verify_dir / "internal" / "orders" / "heldout_cancel_test.go"
        heldout_path.write_text(HELDOUT_GO_ORDERS_TEST, encoding="utf-8")
        held_proc = subprocess.run(
            ["go", "test", "-json", "./internal/orders", "-run", "^TestHeldOutCancelOrder$"],
            cwd=verify_dir,
            env=env,
            capture_output=True,
            text=True,
        )
        held_passed = False
        held_skipped = False
        for raw_line in held_proc.stdout.splitlines():
            try:
                ev = json.loads(raw_line)
            except json.JSONDecodeError:
                continue
            if ev.get("Test") == "TestHeldOutCancelOrder":
                if ev.get("Action") == "pass":
                    held_passed = True
                if ev.get("Action") == "skip":
                    held_skipped = True
        all_ok = (
            len(diff_names) > 0
            and existing_proc.returncode == 0
            and held_proc.returncode == 0
            and held_passed
            and not held_skipped
        )
        return {
            "changed_files": diff_names,
            "existing_go_test_exit": existing_proc.returncode,
            "held_out_exit": held_proc.returncode,
            "held_out_test_pass_event": held_passed,
            "held_out_passed": all_ok,
            "held_out_output": (held_proc.stdout + held_proc.stderr)[-800:] if not all_ok else "",
        }

    if case == "fastapi-orders":
        existing_proc = subprocess.run(
            ["pytest", "--junitxml=.existing-pytest.xml"],
            cwd=verify_dir,
            env=env,
            capture_output=True,
            text=True,
        )
        heldout_path = verify_dir / "tests" / "test_heldout_cancel.py"
        heldout_path.write_text(HELDOUT_FASTAPI_ORDERS_TEST, encoding="utf-8")
        held_xml = verify_dir / ".heldout-pytest.xml"
        held_proc = subprocess.run(
            ["pytest", "tests/test_heldout_cancel.py", f"--junitxml={held_xml.name}"],
            cwd=verify_dir,
            env=env,
            capture_output=True,
            text=True,
        )
        held_cases = 0
        held_passed = False
        if held_xml.is_file():
            try:
                tree = ET.parse(held_xml)
                testcases = tree.getroot().findall(".//testcase")
                held_cases = len(testcases)
                bad = any(
                    tc.find("failure") is not None or tc.find("error") is not None or tc.find("skipped") is not None
                    for tc in testcases
                )
                held_passed = held_cases >= 3 and not bad
            except ET.ParseError:
                held_passed = False
        all_ok = len(diff_names) > 0 and existing_proc.returncode == 0 and held_proc.returncode == 0 and held_passed
        return {
            "changed_files": diff_names,
            "existing_pytest_exit": existing_proc.returncode,
            "held_out_exit": held_proc.returncode,
            "held_out_tests_passed": held_cases if held_passed else 0,
            "held_out_passed": all_ok,
            "held_out_output": (held_proc.stdout + held_proc.stderr)[-800:] if not all_ok else "",
        }

    raise ValueError(f"Unsupported case: {case}")


def run_single_pair(
    *,
    case: str,
    arm: str,
    round_num: int,
    output: Path,
    source_repo: Path,
    target_commit: str,
    skill_md: Path | None,
    go_bin_dir: Path | None,
    py_bin_dir: Path | None,
    model: str,
    effort: str,
    timeout: int,
    skip_existing: bool = False,
) -> dict:
    run_dir = output / f"round-{round_num}" / case / arm
    run_json_path = run_dir / "run.json"
    if skip_existing and run_json_path.is_file():
        try:
            existing = json.loads(run_json_path.read_text(encoding="utf-8"))
            if existing.get("stage1", {}).get("guide_created") and existing.get("stage2", {}).get("exit_code") is not None:
                return existing
        except (OSError, json.JSONDecodeError):
            pass
    if run_dir.exists():
        shutil.rmtree(run_dir)
    stage1_target = run_dir / "stage1_target"
    stage1_out = run_dir / "stage1"
    stage2_target = run_dir / "stage2_target"
    stage2_guide_dir = run_dir / "stage2_guide"
    stage2_out = run_dir / "stage2"
    verify_dir = run_dir / "verify_copy"

    # Stage 1: Clean static-only checkout (never installs deps or runs target tests)
    checkout(source_repo, target_commit, stage1_target)
    stage1_prompt_text = stage1_prompt(case, arm, stage1_target, stage1_out, skill_md)
    s1_res = run_codex_stream(
        prompt=stage1_prompt_text,
        cwd=stage1_out,
        add_dirs=[stage1_target],
        output_dir=stage1_out,
        model=model,
        effort=effort,
        timeout=timeout,
        allow_local_network=False,
        skill_md=skill_md,
    )
    stage1_target_status = run_checked(["git", "status", "--short"], cwd=stage1_target).strip()
    guide_file = stage1_out / "ONBOARDING.md"
    report_check_passed: bool | None = None
    if arm == "v0.5.0" and skill_md is not None:
        ev_file = stage1_out / "evidence.json"
        br_file = stage1_out / "brief.json"
        if guide_file.is_file() and ev_file.is_file() and br_file.is_file():
            chk = subprocess.run(
                [
                    "node",
                    str(skill_md.parent / "dist/scripts/render-report.js"),
                    str(stage1_target),
                    str(ev_file),
                    str(br_file),
                    str(guide_file),
                    "--check",
                    "--strict",
                ],
                capture_output=True,
                text=True,
            )
            report_check_passed = chk.returncode == 0
        else:
            report_check_passed = False

    stage1_ok = s1_res["exit_code"] == 0 and guide_file.is_file() and stage1_target_status == ""
    if arm == "v0.5.0":
        stage1_ok = stage1_ok and bool(report_check_passed)

    s2_res: dict | None = None
    s2_metrics: dict | None = None
    verifier_res: dict | None = None

    if guide_file.is_file():
        checkout(source_repo, target_commit, stage2_target)
        stage2_guide_dir.mkdir(parents=True, exist_ok=True)
        stage2_guide = stage2_guide_dir / "ONBOARDING.md"
        shutil.copy2(guide_file, stage2_guide)

        import os
        s2_env: dict[str, str] | None = None
        verify_path_prefix: Path | None = None
        if case == "nest":
            run_checked(["npm", "ci", "--prefer-offline", "--no-audit", "--no-fund"], cwd=stage2_target)
        elif case == "go-orders" and go_bin_dir is not None:
            s2_env = {"PATH": f"{go_bin_dir}:{os.environ.get('PATH', '')}"}
            verify_path_prefix = go_bin_dir
        elif case == "fastapi-orders" and py_bin_dir is not None:
            s2_env = {"PATH": f"{py_bin_dir}:{os.environ.get('PATH', '')}"}
            verify_path_prefix = py_bin_dir

        s2_res = run_codex_stream(
            prompt=stage2_prompt(case, stage2_guide),
            cwd=stage2_target,
            add_dirs=[stage2_guide_dir],
            output_dir=stage2_out,
            model=model,
            effort=effort,
            timeout=timeout,
            allow_local_network=True,
            skill_md=None,
            env_override=s2_env,
        )
        s2_metrics = extract_stage2_metrics(s2_res["timed_lines"], stage2_target)
        verifier_res = verify_stage2_external(
            case,
            stage2_target,
            verify_dir,
            verify_path_prefix,
        )

    combined_usage = {}
    for k in ("input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"):
        combined_usage[k] = s1_res["usage"][k] + (s2_res["usage"][k] if s2_res else 0)

    record = {
        "case": case,
        "arm": arm,
        "round": round_num,
        "model": model,
        "effort": effort,
        "target_commit": target_commit,
        "stage1": {
            "exit_code": s1_res["exit_code"],
            "timed_out": s1_res["timed_out"],
            "turn_error": s1_res["turn_error"],
            "wall_seconds": s1_res["wall_seconds"],
            "usage": s1_res["usage"],
            "guide_created": guide_file.is_file(),
            "report_check_passed": report_check_passed,
            "target_clean": stage1_target_status == "",
            "passed": stage1_ok,
        },
        "stage2": {
            "exit_code": s2_res["exit_code"] if s2_res else None,
            "timed_out": s2_res["timed_out"] if s2_res else None,
            "turn_error": s2_res["turn_error"] if s2_res else "skipped_no_guide",
            "wall_seconds": s2_res["wall_seconds"] if s2_res else None,
            "usage": s2_res["usage"] if s2_res else None,
            **(s2_metrics or {}),
        },
        "verification": verifier_res or {"held_out_passed": False, "skipped": True},
        "combined_wall_seconds": round(s1_res["wall_seconds"] + (s2_res["wall_seconds"] if s2_res else 0.0), 2),
        "combined_usage": combined_usage,
    }
    (run_dir / "run.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return record


def verify_prepare_only(
    nest_repo: Path | None,
    nest_commit: str,
    go_src: Path,
    go_commit: str,
    go_bin_dir: Path,
    fastapi_src: Path,
    fastapi_commit: str,
    py_bin_dir: Path,
    staging_root: Path,
    cases: list[str],
) -> dict:
    import os
    res: dict[str, object] = {}
    if "nest" in cases and nest_repo is not None:
        nest_tmp = staging_root / "verify-nest"
        checkout(nest_repo, nest_commit, nest_tmp)
        run_checked(["npm", "ci", "--prefer-offline", "--no-audit", "--no-fund"], cwd=nest_tmp)
        nest_unit = subprocess.run(["npm", "test", "--", "--run"], cwd=nest_tmp, capture_output=True, text=True)
        nest_e2e = subprocess.run(["npm", "run", "test:e2e", "--", "--run"], cwd=nest_tmp, capture_output=True, text=True)
        res.update(
            {
                "nest_commit": nest_commit,
                "nest_unit_exit": nest_unit.returncode,
                "nest_e2e_exit": nest_e2e.returncode,
            }
        )

    if "go-orders" in cases:
        go_tmp = staging_root / "verify-go-orders"
        checkout(go_src, go_commit, go_tmp)
        env = dict(os.environ)
        env["PATH"] = f"{go_bin_dir}:{env.get('PATH', '')}"
        go_test = subprocess.run(["go", "test", "-json", "./..."], cwd=go_tmp, env=env, capture_output=True, text=True)
        gofmt_chk = subprocess.run(["gofmt", "-l", "."], cwd=go_tmp, env=env, capture_output=True, text=True)
        res.update(
            {
                "go_orders_commit": go_commit,
                "go_test_exit": go_test.returncode,
                "gofmt_exit": gofmt_chk.returncode,
            }
        )

    if "fastapi-orders" in cases:
        py_tmp = staging_root / "verify-fastapi-orders"
        checkout(fastapi_src, fastapi_commit, py_tmp)
        env = dict(os.environ)
        env["PATH"] = f"{py_bin_dir}:{env.get('PATH', '')}"
        py_test = subprocess.run(["pytest", "-q"], cwd=py_tmp, env=env, capture_output=True, text=True)
        res.update(
            {
                "fastapi_orders_commit": fastapi_commit,
                "fastapi_pytest_exit": py_test.returncode,
            }
        )
    return res


def _metric_stats(values: list[float | int]) -> dict | None:
    if not values:
        return None
    nums = [float(v) for v in values]
    return {
        "n": len(nums),
        "min": round(min(nums), 2),
        "median": round(statistics.median(nums), 2),
        "mean": round(sum(nums) / len(nums), 2),
        "max": round(max(nums), 2),
        "stdev": round(statistics.stdev(nums), 2) if len(nums) >= 2 else 0.0,
        "values": [round(v, 2) for v in nums],
    }


def summarize_records(records: list[dict]) -> dict:
    by_case_arm: dict[str, dict[str, list[dict]]] = {}
    for rec in records:
        by_case_arm.setdefault(rec["case"], {}).setdefault(rec["arm"], []).append(rec)

    aggregates: dict[str, dict[str, dict]] = {}
    for case, arms in by_case_arm.items():
        aggregates[case] = {}
        for arm, items in arms.items():
            n = len(items)
            stage1_passed = sum(1 for r in items if r["stage1"].get("passed"))
            held_passed = sum(1 for r in items if r["verification"].get("held_out_passed"))
            first_edits = [
                r["stage2"]["seconds_to_first_edit"]
                for r in items
                if r["stage2"].get("seconds_to_first_edit") is not None
            ]
            cmds_before = [
                r["stage2"]["commands_before_first_edit"]
                for r in items
                if r["stage2"].get("commands_before_first_edit") is not None
            ]
            failures = [
                r["stage2"].get("guide_command_failures", 0)
                for r in items
                if r["stage2"].get("guide_command_failures") is not None
            ]
            pre_failures = [
                r["stage2"].get("pre_edit_command_failures", 0)
                for r in items
                if r["stage2"].get("pre_edit_command_failures") is not None
            ]
            contam_hits = sum(len(r["stage2"].get("contamination_hits") or []) for r in items)
            s1_walls = [r["stage1"]["wall_seconds"] for r in items if r["stage1"].get("wall_seconds") is not None]
            s2_walls = [r["stage2"]["wall_seconds"] for r in items if r["stage2"].get("wall_seconds") is not None]
            combined_walls = [r["combined_wall_seconds"] for r in items if r.get("combined_wall_seconds") is not None]
            in_tokens = [r["combined_usage"]["input_tokens"] for r in items if r.get("combined_usage")]
            out_tokens = [r["combined_usage"]["output_tokens"] for r in items if r.get("combined_usage")]
            aggregates[case][arm] = {
                "runs": n,
                "stage1_passed": stage1_passed,
                "held_out_passed": held_passed,
                "avg_stage1_wall_seconds": round(sum(s1_walls) / len(s1_walls), 2) if s1_walls else None,
                "avg_stage2_wall_seconds": round(sum(s2_walls) / len(s2_walls), 2) if s2_walls else None,
                "avg_combined_wall_seconds": round(sum(combined_walls) / len(combined_walls), 2) if combined_walls else None,
                "avg_seconds_to_first_edit": round(sum(first_edits) / len(first_edits), 2) if first_edits else None,
                "avg_commands_before_first_edit": round(sum(cmds_before) / len(cmds_before), 2) if cmds_before else None,
                "total_guide_command_failures": sum(failures),
                "total_pre_edit_command_failures": sum(pre_failures),
                "total_contamination_hits": contam_hits,
                "avg_combined_input_tokens": round(sum(in_tokens) / len(in_tokens)) if in_tokens else None,
                "avg_combined_output_tokens": round(sum(out_tokens) / len(out_tokens)) if out_tokens else None,
                "stats": {
                    "seconds_to_first_edit": _metric_stats(first_edits),
                    "commands_before_first_edit": _metric_stats(cmds_before),
                    "stage1_wall_seconds": _metric_stats(s1_walls),
                    "stage2_wall_seconds": _metric_stats(s2_walls),
                    "combined_wall_seconds": _metric_stats(combined_walls),
                },
            }
    return {"aggregates": aggregates, "runs": records}


def main() -> int:
    parser = argparse.ArgumentParser(description="Run v0.5.0 two-stage Time to First Diff E2E benchmark.")
    parser.add_argument("--nest", type=Path, default=REPO_ROOT / "out/benchmark-v024-sources/nest")
    parser.add_argument("--ecc", type=Path, default=None)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--candidate-tree", type=Path, default=REPO_ROOT)
    parser.add_argument("--arm", action="append", choices=["baseline", "v0.5.0", "ecc"])
    parser.add_argument("--case", action="append", choices=["nest", "go-orders", "fastapi-orders"])
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--model", default=MODEL)
    parser.add_argument("--effort", default=EFFORT)
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--skip-existing", action="store_true")
    parser.add_argument("--prepare-only", action="store_true")
    args = parser.parse_args()

    arms = args.arm or (["baseline", "v0.5.0", "ecc"] if args.ecc else ["baseline", "v0.5.0"])
    cases = args.case or ["nest", "go-orders", "fastapi-orders"]

    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    inputs_dir = output / "_inputs"
    inputs_dir.mkdir(parents=True, exist_ok=True)

    nest_repo = args.nest.resolve()
    if "nest" in cases and not nest_repo.is_dir():
        raise SystemExit(f"Nest repository not found: {nest_repo}")

    go_src = inputs_dir / "go-orders-src"
    go_commit = build_go_orders_fixture(go_src)
    go_bin_dir = inputs_dir / "_bin"
    go_cache_dir = inputs_dir / "_gocache"
    if "go-orders" in cases or args.prepare_only:
        stage_go_docker_shim(go_bin_dir, go_cache_dir)

    fastapi_src = inputs_dir / "fastapi-orders-src"
    fastapi_commit = build_fastapi_orders_fixture(fastapi_src)
    py_bin_dir = inputs_dir / "_bin_py"
    if "fastapi-orders" in cases or args.prepare_only:
        stage_python_docker_shim(py_bin_dir)

    staged_skill_dir: Path | None = None
    if "v0.5.0" in arms:
        staged_skill_dir = stage_v050_skill(args.candidate_tree.resolve(), inputs_dir / "_skills/v0.5.0")

    ecc_skill_md: Path | None = None
    if "ecc" in arms:
        ecc_skill_md = resolve_ecc_skill(args.ecc.resolve() if args.ecc else None)

    if args.prepare_only:
        prep = verify_prepare_only(
            nest_repo if "nest" in cases else None,
            NEST_COMMIT,
            go_src,
            go_commit,
            go_bin_dir,
            fastapi_src,
            fastapi_commit,
            py_bin_dir,
            inputs_dir / "_prepare_verify",
            cases,
        )
        (output / "prepare.json").write_text(json.dumps(prep, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(prep, indent=2))
        exit_keys = [k for k in prep if k.endswith("_exit")]
        if any(prep[k] != 0 for k in exit_keys):
            return 1
        return 0

    source_map = {
        "nest": (nest_repo, NEST_COMMIT),
        "go-orders": (go_src, go_commit),
        "fastapi-orders": (fastapi_src, fastapi_commit),
    }

    work_items = []
    for round_num in range(1, args.repeats + 1):
        for case in cases:
            source_repo, target_commit = source_map[case]
            for arm in arms:
                skill_md = None
                if arm == "v0.5.0" and staged_skill_dir is not None:
                    skill_md = staged_skill_dir / "SKILL.md"
                elif arm == "ecc":
                    skill_md = ecc_skill_md
                work_items.append(
                    {
                        "case": case,
                        "arm": arm,
                        "round_num": round_num,
                        "source_repo": source_repo,
                        "target_commit": target_commit,
                        "skill_md": skill_md,
                    }
                )

    records: list[dict] = []
    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        future_map = {
            pool.submit(
                run_single_pair,
                case=item["case"],
                arm=item["arm"],
                round_num=item["round_num"],
                output=output,
                source_repo=item["source_repo"],
                target_commit=item["target_commit"],
                skill_md=item["skill_md"],
                go_bin_dir=go_bin_dir,
                py_bin_dir=py_bin_dir,
                model=args.model,
                effort=args.effort,
                timeout=args.timeout,
                skip_existing=args.skip_existing,
            ): item
            for item in work_items
        }
        for fut in as_completed(future_map):
            rec = fut.result()
            records.append(rec)
            print(
                f"[round {rec['round']}] {rec['case']} / {rec['arm']}: "
                f"held_out_passed={rec['verification'].get('held_out_passed')} "
                f"first_edit={rec['stage2'].get('seconds_to_first_edit')}s "
                f"cmds_before={rec['stage2'].get('commands_before_first_edit')} "
                f"failures={rec['stage2'].get('guide_command_failures')}",
                flush=True,
            )

    records.sort(key=lambda r: (r["round"], r["case"], r["arm"]))
    summary = summarize_records(records)
    (output / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote E2E summary to {output / 'summary.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
