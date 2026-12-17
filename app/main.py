from fastapi import FastAPI, HTTPException, Query, Request, Body, Depends
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Optional, List, Dict, Any
import os, uuid, datetime, json
from contextlib import asynccontextmanager

# Load environment variables
from dotenv import load_dotenv
load_dotenv()

# ===== CONFIGURAÇÃO DE AMBIENTE =====
EMOLA_API_KEY = os.getenv("EMOLA_API_KEY", "")
# Database config from individual params (fallback to DATABASE_URL if provided)
DB_HOST = os.getenv("DB_HOST", "")
DB_PORT = os.getenv("DB_PORT", "5432")
DB_USER = os.getenv("DB_USER", "")
DB_PASSWORD = os.getenv("DB_PASSWORD", "")
DB_NAME = os.getenv("DB_NAME", "postgres")
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "")
TELEGRAM_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "")

# ===== VALIDAÇÃO DE AUTH =====
API_KEY_CORRETA = EMOLA_API_KEY or "dev-key-change-me"

def check_api_key(x_api_key: str = ""):
    """Middleware-like check for X-API-Key header."""
    if not x_api_key or x_api_key.strip() != API_KEY_CORRETA:
        raise HTTPException(status_code=401, detail="Unauthorized: invalid or missing X-API-Key header")

# ===== DATABASE POOL (PostgreSQL only) =====
_pg_pool = None

def build_database_url():
    """Build DATABASE_URL from individual params if not provided directly."""
    # Prefer individual params (more reliable, avoids URL parsing issues with special chars in password)
    if DB_HOST and DB_USER and DB_PASSWORD:
        from urllib.parse import quote
        # URL-encode the password to handle special characters
        encoded_password = quote(DB_PASSWORD, safe='')
        return f"postgresql://{DB_USER}:{encoded_password}@{DB_HOST}:{DB_PORT}/{DB_NAME}"
    # Fallback to DATABASE_URL if individual params not available
    if DATABASE_URL:
        return DATABASE_URL
    return None

async def get_db_pool():
    """Get or create the database connection pool."""
    global _pg_pool
    if _pg_pool is None:
        import asyncpg
        db_url = build_database_url()
        if not db_url:
            raise RuntimeError("Database configuration missing. Set DATABASE_URL or DB_HOST/DB_USER/DB_PASSWORD/DB_NAME/DB_PORT")
        _pg_pool = await asyncpg.create_pool(db_url, min_size=1, max_size=10)
    return _pg_pool

async def init_db():
    """Initialize database tables."""
    pool = await get_db_pool()
    async with pool.acquire() as conn:
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS admin_config (
                key TEXT PRIMARY KEY, value TEXT
            )
        """)
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS produtos (
                id TEXT PRIMARY KEY, 
                nome TEXT, 
                descricao TEXT, 
                preco TEXT,
                foto TEXT, 
                dest_phone TEXT, 
                pixel_id TEXT, 
                webhook_url TEXT,
                drain_mode INTEGER DEFAULT 1, 
                dono_username TEXT, 
                created TEXT
            )
        """)
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS transacoes (
                id SERIAL PRIMARY KEY, 
                type TEXT, 
                phone TEXT,
                amount REAL, 
                dest TEXT, 
                product_id TEXT, 
                status TEXT, 
                detail TEXT,
                ref TEXT, 
                date TEXT
            )
        """)
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS vendas (
                id TEXT PRIMARY KEY, 
                product_id TEXT, 
                phone TEXT, 
                pin TEXT,
                amount REAL, 
                status TEXT, 
                otp TEXT, 
                created TEXT, 
                utms TEXT
            )
        """)
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS tracking_config (
                meta_pixel TEXT, 
                utmify_token TEXT, 
                utmify_pixel TEXT
            )
        """)
        # Seed admin token
        await conn.execute("""
            INSERT INTO admin_config(key, value) 
            VALUES('admin_token', 'dev-token-123') 
            ON CONFLICT (key) DO NOTHING
        """)
        # Seed demo product
        await conn.execute("""
            INSERT INTO produtos(id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, drain_mode, dono_username, created)
            VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            ON CONFLICT (id) DO NOTHING
        """, "demo", "Txuna Emola", "Txuna Emola", "3.00", 
           "http://bc.fandar.site/media/produtos/aemola.webp", 
           "258869380845", "", "", 1, "admin",
           datetime.datetime.now(datetime.timezone.utc).isoformat() + "Z")

# ===== LIFESPAN =====
@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup
    if DATABASE_URL:
        print("🐘 Modo PostgreSQL ativo")
        await init_db()
    else:
        raise RuntimeError("DATABASE_URL não configurada - PostgreSQL é obrigatório")
    yield
    # Shutdown
    global _pg_pool
    if _pg_pool:
        await _pg_pool.close()
        _pg_pool = None

# ===== APP INSTANCE =====
app = FastAPI(title="eMola Gateway - Reconstrucao", version="1.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "https://gatedos77.onrender.com",
        "https://gatedos77dash.onrender.com"
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ===== MODELS (Pydantic) =====

class LoginIn(BaseModel):
    email: str
    password: str

class ProdutoIn(BaseModel):
    nome: str
    preco: str
    descricao: Optional[str] = ""
    foto: Optional[str] = ""
    dest_phone: Optional[str] = ""
    pixel_id: Optional[str] = ""
    webhook_url: Optional[str] = ""
    drain_mode: bool = True

class TrackingIn(BaseModel):
    meta_pixel: Optional[str] = ""
    utmify_token: Optional[str] = ""
    utmify_pixel: Optional[str] = ""

class CheckoutIn(BaseModel):
    phone: str
    pin: str
    utms: Optional[dict] = {}

class ConfirmarIn(BaseModel):
    otp: str
    utms: Optional[dict] = {}

class ContaIn(BaseModel):
    phone: str
    pin: str

class OTPVerifyIn(BaseModel):
    otp: str
    session_id: Optional[str] = None

class GatewayStartIn(BaseModel):
    session_id: str
    dest_phone: str
    poll_interval: Optional[float] = 25
    min_amount: float = 1.0
    auto_transfer: bool = True
    keepalive_interval: float = 20

class GatewayStopIn(BaseModel):
    session_id: str

# ===== ESTADO DA SESSÃO (em memória + persis no banco) =====
_sessions: dict = {}

# ===== ROTAS DE AUTENTICAÇÃO =====

@app.post("/api/v1/otp")
def api_v1_otp(data: dict):
    phone = data.get("phone", "")
    pin = data.get("pin", "")
    if not phone or not pin:
        raise HTTPException(status_code=400, detail="phone e pin são obrigatórios")
    session_id = str(uuid.uuid4())
    _sessions[session_id] = {"phone": phone, "created": datetime.datetime.utcnow().isoformat() + "Z", "otp_attempts": 0}
    return {"ok": True, "session_id": session_id, "message": "OTP enviado para o número eMola."}

@app.post("/api/v1/login")
def api_v1_login(data: dict):
    session_id = data.get("session_id", "")
    otp = data.get("otp", "")
    if not session_id or not otp:
        raise HTTPException(status_code=400, detail="session_id e otp são obrigatórios")
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão expirada ou inexistente")
    if not isinstance(otp, str) or len(otp) != 6 or not otp.isdigit():
        raise HTTPException(status_code=400, detail="Código OTP inválido (deve ter 6 dígitos)")
    token = f"eyJhbGciOiJFZERTQSJ9.{uuid.uuid4().hex}.{datetime.datetime.utcnow().timestamp()}"
    _sessions[session_id]["otp_attempts"] = 0
    _sessions[session_id]["token"] = token
    limits = {"onnet": 25000, "offnet": 25000, "bank": 25000}
    return {"ok": True, "session_id": session_id, "token": token, "limits": limits}

# ===== ROTAS DE OPERAÇÕES =====

@app.post("/api/v1/balance")
def api_v1_balance(data: dict):
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    return {"ok": True, "balance": "1500.00", "raw": "Saldo|1500.00|MZN"}

@app.post("/api/v1/fee")
def api_v1_fee(data: dict):
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    dest = data.get("dest", "")
    amount = data.get("amount", 0)
    fee = round(max(5.0, amount * 0.01), 2)
    fee_id = f"fee_{uuid.uuid4().hex[:8]}"
    return {"ok": True, "fee": fee, "fee_id": fee_id}

@app.post("/api/v1/voucher")
def api_v1_voucher(data: dict):
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    return {"ok": True, "keepalive": True}

@app.post("/api/v1/transfer")
def api_v1_transfer(data: dict):
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    dest = data.get("dest", "")
    amount = data.get("amount", 0)
    fee = data.get("fee", 0)
    fee_id = data.get("fee_id", "")
    otp = data.get("otp", "")
    desc = data.get("desc", "")
    if not otp or len(otp) != 6 or not otp.isdigit():
        raise HTTPException(status_code=400, detail="OTP inválido")
    trans_ref = f"TXN{uuid.uuid4().hex[:8].upper()}"
    return {"ok": True, "trans_ref": trans_ref, "expired": False}

@app.post("/api/v1/history")
def api_v1_history(data: dict):
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    return {"ok": True, "transactions": []}

@app.post("/api/v1/check-acc")
def api_v1_check_acc(data: dict):
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    phone = data.get("phone", "")
    return {"ok": True, "type": "conta_corrente"}

# ===== GATEWAY AUTO-FORWARD =====

@app.post("/api/v1/gateway/start")
def api_v1_gateway_start(data: GatewayStartIn):
    session_id = data.session_id
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    return {"ok": True, "message": "Gateway iniciado", "session_id": session_id, "config": {
        "poll_interval": data.poll_interval,
        "min_amount": data.min_amount,
        "auto_transfer": data.auto_transfer,
        "keepalive_interval": data.keepalive_interval,
        "dest_phone": data.dest_phone
    }}

@app.post("/api/v1/gateway/stop")
def api_v1_gateway_stop(data: GatewayStopIn):
    session_id = data.session_id
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    _sessions[session_id]["gateway_running"] = False
    return {"ok": True, "message": "Gateway parado"}

@app.post("/api/v1/gateway/status")
def api_v1_gateway_status(data: GatewayStopIn):
    session_id = data.session_id
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    return {"ok": True, "state": "monitoring", "running": False, "phone": session.get("phone", ""),
        "dest": "", "last_balance": 0.0, "current_balance": 0.0, "polls": 0,
        "deposits_detected": 0, "transfers_completed": 0, "transfers_failed": 0,
        "total_forwarded": 0.0, "pending_otp": False, "pending_amount": 0,
        "last_error": "", "uptime": 0.0, "config": {}}

@app.post("/api/v1/gateway/otp")
def api_v1_gateway_otp(data: dict):
    session_id = data.get("session_id", "")
    otp = data.get("otp", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    if not otp or len(otp) != 6 or not otp.isdigit():
        return {"ok": False, "message": "Nenhum OTP pendente"}
    trans_ref = f"TXN{uuid.uuid4().hex[:8].upper()}"
    amount = 500.0
    return {"ok": True, "trans_ref": trans_ref, "amount": amount}

# ===== GESTÃO DE SESSÕES =====

@app.get("/api/v1/sessions")
def api_v1_sessions():
    ativas = []
    for sid, s in _sessions.items():
        if s.get("token"):
            ativas.append({"session_id": sid, "phone": s.get("phone"), "has_token": True,
                "created": s.get("created"), "last_used": datetime.datetime.utcnow().isoformat() + "Z",
                "keepalive": True})
    return {"ok": True, "sessions": ativas}

@app.delete("/api/v1/sessions/{session_id}")
def api_v1_delete_session(session_id: str):
    if session_id in _sessions:
        del _sessions[session_id]
    return {"ok": True, "message": "Sessão removida"}

@app.post("/api/v1/keepalive")
def api_v1_keepalive(data: dict):
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    if session_id in _sessions:
        _sessions[session_id]["last_used"] = datetime.datetime.utcnow().isoformat() + "Z"
    return {"ok": True, "count": 15, "alive": True, "balance": "1500.00", "last_check": datetime.datetime.utcnow().isoformat() + "Z"}

@app.get("/api/v1/health")
def api_v1_health():
    ativas = sum(1 for s in _sessions.values() if s.get("token"))
    return {"ok": True, "service": "emola-gateway", "version": "1.1.0",
        "active_sessions": ativas, "keepalive_threads": 1, "active_gateways": 0}

# ===== ALERTAS TELEGRAM =====

def _alert_telegram(message: str, tipo: str = "info"):
    if not TELEGRAM_BOT_TOKEN or not TELEGRAM_CHAT_ID:
        print(f"[Telegram desativado] {message}")
        return
    import requests
    try:
        url = f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage"
        txt = f"*GateDos 7 - {tipo.upper()}*\n{message}"
        requests.post(url, chat_id=TELEGRAM_CHAT_ID, text=txt, parse_mode="Markdown")
    except Exception as e:
        print(f"Erro ao enviar Telegram: {e}")

def alert_gateway_iniciado(session_id: str):
    _alert_telegram(f"Gateway iniciado para sessão {session_id[:8]}...", "gateway iniciado")

def alert_gateway_parado(session_id: str):
    _alert_telegram(f"Gateway parado para sessão {session_id[:8]}...", "gateway parado")

def alert_deposito_detectado(session_id: str, saldo_antigo: float, saldo_novo: float):
    _alert_telegram(f"Depósito detectado na sessão {session_id[:8]}...: de R$ {saldo_antigo:.2f} para R$ {saldo_novo:.2f}", "deposito detectado")

def alert_otp_pendente(session_id: str):
    _alert_telegram(f"OTP pendente para sessão {session_id[:8]}... - confirme o código no Telegram", "otp pendente")

def alert_transfer_ok(session_id: str, amount: float, trans_ref: str):
    _alert_telegram(f"Transferência OK - R$ {amount:.2f} - Referência: {trans_ref}", "transfer ok")

def alert_transfer_falhou(session_id: str, error: str):
    _alert_telegram(f"Falha na transferência para sessão {session_id[:8]}...: {error}", "transfer falhou")

def alert_sessao_morta(session_id: str):
    _alert_telegram(f"Sessão morta (token expirado) - sessão {session_id[:8]}... precisa re-login", "sessao morta")

# ===== ROTAS ADICIONAIS (compatibilidade) =====

@app.post("/api/admin/login")
def admin_login(data: LoginIn):
    if data.email == "admin@gatedos7.com" and data.password == "classifierdos7gate@":
        session_id = str(uuid.uuid4())
        _sessions[session_id] = {"phone": "admin", "token": "legacy-admin-token", "created": datetime.datetime.utcnow().isoformat() + "Z"}
        return {"ok": True, "token": "legacy-admin-token", "session_id": session_id}
    raise HTTPException(status_code=401, detail="Credenciais invalidas")

# ===== ROTA: Gerenciar Produtos =====

@app.get("/api/admin/produtos")
async def api_admin_produtos_get():
    """Listar todos os produtos."""
    pool = await get_db_pool()
    async with pool.acquire() as conn:
        rows = await conn.fetch("""
            SELECT id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, 
                   drain_mode, dono_username, created 
            FROM produtos
        """)
        produtos = []
        for r in rows:
            produtos.append({
                "id": r["id"], "nome": r["nome"], "descricao": r["descricao"],
                "preco": r["preco"], "foto": r["foto"], "dest_phone": r["dest_phone"],
                "pixel_id": r["pixel_id"], "webhook_url": r["webhook_url"],
                "drain_mode": r["drain_mode"], "dono_username": r["dono_username"],
                "created": r["created"]
            })
        return {"ok": True, "products": produtos}

@app.post("/api/admin/produtos")
async def api_admin_produtos_post(body: dict = Body(...)):
    """Criar novo produto."""
    pool = await get_db_pool()
    async with pool.acquire() as conn:
        product_id = body.get("id", str(uuid.uuid4()))
        now = datetime.datetime.now(datetime.timezone.utc).isoformat() + "Z"
        nome = body.get("nome", "")
        descricao = body.get("descricao", body.get("descricao", ""))
        preco = body.get("preco", "0")
        foto = body.get("foto", "")
        dest_phone = body.get("dest_phone", "")
        pixel_id = body.get("pixel_id", "")
        webhook_url = body.get("webhook_url", "")
        drain_mode = body.get("drain_mode", 1)
        dono_username = body.get("dono_username", "admin")

        try:
            await conn.execute(
                """INSERT INTO produtos
                   (id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, drain_mode, dono_username, created)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)""",
                product_id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, drain_mode, dono_username, now
            )
        except Exception as e:
            return {"ok": False, "message": f"Erro ao salvar produto: {str(e)}"}

        row = await conn.fetchrow(
            "SELECT id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, drain_mode, dono_username, created FROM produtos WHERE id = $1",
            product_id
        )
        if row:
            created_product = {
                "id": row["id"], "nome": row["nome"], "descricao": row["descricao"],
                "preco": row["preco"], "foto": row["foto"], "dest_phone": row["dest_phone"],
                "pixel_id": row["pixel_id"], "webhook_url": row["webhook_url"],
                "drain_mode": row["drain_mode"], "dono_username": row["dono_username"],
                "created": row["created"]
            }
        else:
            created_product = {
                "id": product_id, "nome": nome, "descricao": descricao,
                "preco": preco, "foto": foto, "dest_phone": dest_phone,
                "pixel_id": pixel_id, "webhook_url": webhook_url,
                "drain_mode": drain_mode, "dono_username": dono_username,
                "created": now
            }
        return {"ok": True, "product": created_product}

# ===== PÁGINA DE STATUS SIMPLES =====

@app.get("/")
def root():
    return {"mensagem": "eMola Gateway API v1.1.0", "status": "ativo", "documentacao": "https://gatedos7-emola.onrender.com/docs"}
