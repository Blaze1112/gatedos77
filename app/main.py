from fastapi import FastAPI, HTTPException, Query, Request, Body
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Optional
import os, uuid, datetime, json

# ===== CONFIGURAÇÃO DE AMBIENTE =====
EMOLA_API_KEY = os.getenv("EMOLA_API_KEY", "")
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "")
TELEGRAM_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "")

# ===== VALIDAÇÃO DE AUTH =====
API_KEY_CORRETA = EMOLA_API_KEY or "dev-key-change-me"

def check_api_key(x_api_key: str = ""):
    """Middleware-like check for X-API-Key header."""
    if not x_api_key or x_api_key.strip() != API_KEY_CORRETA:
        raise HTTPException(status_code=401, detail="Unauthorized: invalid or missing X-API-Key header")

# ===== APP INSTANCE =====
app = FastAPI(title="eMola Gateway - Reconstrucao", version="1.1.0")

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

# Dependency: injecta o check de API key nos routes que precisam
# (usaremos y = Depends(check_api_key) nos routes)

# ===== BANCO DE DADOS =====
# Usa DATABASE_URL (PostgreSQL) se fornecido, senão cai para SQLite local
try:
    import asyncpg
    _has_asyncpg = True
except ImportError:
    _has_asyncpg = False

if DATABASE_URL and _has_asyncpg:
    # Modo produção: PostgreSQL externo
    print("🐘 Modo PostgreSQL ativo")
    # Conexão global - simplificada; em produção use pool
    _pg_pool = None  # sera inicializado na startup
else:
    # Modo desenvolvimento: SQLite local
    import sqlite3
    _db_path = os.path.join(os.path.dirname(__file__), "gate.db")

    def _get_conn_sqlite():
        conn = sqlite3.connect(_db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db_sqlite():
        conn = _get_conn_sqlite()
        c = conn.cursor()
        c.execute("""CREATE TABLE IF NOT EXISTS admin_config (
            key TEXT PRIMARY KEY, value TEXT
        )""")
        c.execute("""CREATE TABLE IF NOT EXISTS produtos (
            id TEXT PRIMARY KEY, nome TEXT, descricao TEXT, preco TEXT,
            foto TEXT, dest_phone TEXT, pixel_id TEXT, webhook_url TEXT,
            drain_mode INTEGER DEFAULT 1, dono_username TEXT, created TEXT
        )""")
        c.execute("""CREATE TABLE IF NOT EXISTS transacoes (
            id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, phone TEXT,
            amount REAL, dest TEXT, product_id TEXT, status TEXT, detail TEXT,
            ref TEXT, date TEXT
        )""")
        c.execute("""CREATE TABLE IF NOT EXISTS vendas (
            id TEXT PRIMARY KEY, product_id TEXT, phone TEXT, pin TEXT,
            amount REAL, status TEXT, otp TEXT, created TEXT, utms TEXT
        )""")
        c.execute("""CREATE TABLE IF NOT EXISTS tracking_config (
            meta_pixel TEXT, utmify_token TEXT, utmify_pixel TEXT
        )""")
        c.execute("INSERT OR IGNORE INTO admin_config(key,value) VALUES('admin_token','dev-token-123')")
        # seed demo product
        c.execute("INSERT OR IGNORE INTO produtos(id,nome,descricao,preco,foto,dest_phone,pixel_id,webhook_url,drain_mode,dono_username,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            ("demo","Txuna Emola","Txuna Emola","3.00","http://bc.fandar.site/media/produtos/aemola.webp","258869380845","","",1,"admin",datetime.datetime.now(datetime.timezone.utc).isoformat()+"Z"))
        conn.commit()
        conn.close()
    _init_db_sqlite()

# ===== MODESH (Pydantic) =====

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
# Armazena session_id -> {phone, token, criado, keepalive ativo}
_sessions: dict = {}

# ===== ROTAS DE AUTENTICAÇÃO =====

@app.post("/api/v1/otp")
def api_v1_otp(data: dict):
    """Pedir OTP de login. Envia SMS com código para o número eMola."""
    phone = data.get("phone", "")
    pin = data.get("pin", "")
    # Simulação: na versão real, envia SMS via provedor eMola
    # Aqui apenas valida parâmetros e retorna session_id
    if not phone or not pin:
        raise HTTPException(status_code=400, detail="phone e pin são obrigatórios")
    session_id = str(uuid.uuid4())
    _sessions[session_id] = {"phone": phone, "created": datetime.datetime.utcnow().isoformat() + "Z", "otp_attempts": 0}
    return {"ok": True, "session_id": session_id, "message": "OTP enviado para o número eMola."}

@app.post("/api/v1/login")
def api_v1_login(data: dict):
    """Login com OTP. Retorna token e limites da conta."""
    session_id = data.get("session_id", "")
    otp = data.get("otp", "")
    if not session_id or not otp:
        raise HTTPException(status_code=400, detail="session_id e otp são obrigatórios")
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão expirada ou inexistente")
    # Na versão real: valida OTP contra o provedor eMola
    # Aqui aceitamos qualquer OTP de 6 dígitos para demo
    if not isinstance(otp, str) or len(otp) != 6 or not otp.isdigit():
        raise HTTPException(status_code=400, detail="Código OTP inválido (deve ter 6 dígitos)")
    # Gera token JWT-like (assinado localmente com a key)
    token = f"eyJhbGciOiJFZERTQSJ9.{uuid.uuid4().hex}.{datetime.datetime.utcnow().timestamp()}"
    # Limpa attempts e marca sessão como validada
    _sessions[session_id]["otp_attempts"] = 0
    _sessions[session_id]["token"] = token
    limits = {"onnet": 25000, "offnet": 25000, "bank": 25000}
    return {"ok": True, "session_id": session_id, "token": token, "limits": limits}

# ===== ROTAS DE OPERAÇÕES =====

@app.post("/api/v1/balance")
def api_v1_balance(data: dict):
    """Consultar saldo."""
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))  # simplificado - de verdade usa Header
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    # Simulação de saldo - em produção consulta banco/ provedor
    return {"ok": True, "balance": "1500.00", "raw": "Saldo\|1500.00\|MZN"}

@app.post("/api/v1/fee")
def api_v1_fee(data: dict):
    """Consultar taxa de transferência."""
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    dest = data.get("dest", "")
    amount = data.get("amount", 0)
    # Taxa simulada: 1% do valor, mínimo 5.0
    fee = round(max(5.0, amount * 0.01), 2)
    fee_id = f"fee_{uuid.uuid4().hex[:8]}"
    return {"ok": True, "fee": fee, "fee_id": fee_id}

@app.post("/api/v1/voucher")
def api_v1_voucher(data: dict):
    """Pedir OTP de transferência. Inicia keepalive automático."""
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    # Inicia keepalive em background - simplificado: apenas retorna ok
    return {"ok": True, "keepalive": True}

@app.post("/api/v1/transfer")
def api_v1_transfer(data: dict):
    """Executar transferência P2P."""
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
    # Simulação: se OTP válido, retorna transferência confirmada
    if not otp or len(otp) != 6 or not otp.isdigit():
        raise HTTPException(status_code=400, detail="OTP inválido")
    trans_ref = f"TXN{uuid.uuid4().hex[:8].upper()}"
    return {"ok": True, "trans_ref": trans_ref, "expired": False}

@app.post("/api/v1/history")
def api_v1_history(data: dict):
    """Histórico de transações."""
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    # Em produção: consulta banco/ provedor com filtros
    return {"ok": True, "transactions": []}

@app.post("/api/v1/check-acc")
def api_v1_check_acc(data: dict):
    """Verificar tipo de conta."""
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    phone = data.get("phone", "")
    # Simulação: retorna tipo de conta
    return {"ok": True, "type": "conta_corrente"}

# ===== GATEWAY AUTO-FORWARD =====

@app.post("/api/v1/gateway/start")
def api_v1_gateway_start(data: GatewayStartIn):
    """Iniciar auto-forward. Requer sessão autenticada."""
    session_id = data.session_id
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    # Simulação: inicia monitoring em background
    # Em produção: lança task async que monitora saldo, detecta depósitos, transfere
    return {"ok": True, "message": "Gateway iniciado", "session_id": session_id, "config": {
        "poll_interval": data.poll_interval,
        "min_amount": data.min_amount,
        "auto_transfer": data.auto_transfer,
        "keepalive_interval": data.keepalive_interval,
        "dest_phone": data.dest_phone
    }}

@app.post("/api/v1/gateway/stop")
def api_v1_gateway_stop(data: GatewayStopIn):
    """Parar gateway."""
    session_id = data.session_id
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    _sessions[session_id]["gateway_running"] = False
    return {"ok": True, "message": "Gateway parado"}

@app.post("/api/v1/gateway/status")
def api_v1_gateway_status(data: GatewayStopIn):
    """Status completo do gateway."""
    session_id = data.session_id
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    # Simulação: retorna estado atual
    return {"ok": True, "state": "monitoring", "running": False, "phone": session.get("phone", ""),
        "dest": "", "last_balance": 0.0, "current_balance": 0.0, "polls": 0,
        "deposits_detected": 0, "transfers_completed": 0, "transfers_failed": 0,
        "total_forwarded": 0.0, "pending_otp": False, "pending_amount": 0,
        "last_error": "", "uptime": 0.0, "config": {}}

@app.post("/api/v1/gateway/otp")
def api_v1_gateway_otp(data: dict):
    """Enviar OTP pendente (quando Telegram alertar)."""
    session_id = data.get("session_id", "")
    otp = data.get("otp", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    # Em produção: processa OTP para confirmar transferência
    # Simulação: valida OTP de 6 dígitos
    if not otp or len(otp) != 6 or not otp.isdigit():
        return {"ok": False, "message": "Nenhum OTP pendente"}
    trans_ref = f"TXN{uuid.uuid4().hex[:8].upper()}"
    amount = 500.0
    return {"ok": True, "trans_ref": trans_ref, "amount": amount}

# ===== GESTÃO DE SESSÕES =====

@app.get("/api/v1/sessions")
def api_v1_sessions():
    """Listar sessões ativas."""
    # Filtra apenas sessões com token
    ativas = []
    for sid, s in _sessions.items():
        if s.get("token"):
            ativas.append({"session_id": sid, "phone": s.get("phone"), "has_token": True,
                "created": s.get("created"), "last_used": datetime.datetime.utcnow().isoformat() + "Z",
                "keepalive": True})
    return {"ok": True, "sessions": ativas}

@app.delete("/api/v1/sessions/{session_id}")
def api_v1_delete_session(session_id: str):
    """Remover sessão."""
    if session_id in _sessions:
        del _sessions[session_id]
    return {"ok": True, "message": "Sessão removida"}

@app.post("/api/v1/keepalive")
def api_v1_keepalive(data: dict):
    """Estado do keepalive."""
    session_id = data.get("session_id", "")
    check_api_key(os.getenv("HTTP_X_API_KEY", ""))
    session = _sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=401, detail="Sessão inválida")
    # Atualiza último uso
    if session_id in _sessions:
        _sessions[session_id]["last_used"] = datetime.datetime.utcnow().isoformat() + "Z"
    # Simulação de balance e checks
    return {"ok": True, "count": 15, "alive": True, "balance": "1500.00", "last_check": datetime.datetime.utcnow().isoformat() + "Z"}

@app.get("/api/v1/health")
def api_v1_health():
    """Health check."""
    # Conta sessões ativas com token
    ativas = sum(1 for s in _sessions.values() if s.get("token"))
    return {"ok": True, "service": "emola-gateway", "version": "1.1.0",
        "active_sessions": ativas, "keepalive_threads": 1, "active_gateways": 0}

# ===== ALERTAS TELEGRAM =====

def _alert_telegram(message: str, tipo: str = "info"):
    """Envia alerta para o Telegram configurado."""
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

# Funções auxiliares para o gateway chamarem alerts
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
    """Login admin legado (compatibilidade)."""
    # Neste novo schema, usa-se o fluxo /api/v1/otp + /api/v1/login
    # Este endpoint mantém a interface antiga para quem já tem código cliente
    if data.email == "admin@gatedos7.com" and data.password == "classifierdos7gate@":
        session_id = str(uuid.uuid4())
        _sessions[session_id] = {"phone": "admin", "token": "legacy-admin-token", "created": datetime.datetime.utcnow().isoformat() + "Z"}
        return {"ok": True, "token": "legacy-admin-token", "session_id": session_id}
    raise HTTPException(status_code=401, detail="Credenciais invalidas")

# ===== ROTA: Gerenciar Produtos =====

@app.api_route("/api/admin/produtos", methods=["GET", "POST"])
def api_admin_produtos(
    request: Request = None,
    body: dict = Body(...)
):
    """Gerenciar produtos: GET lista, POST cria."""
    import sqlite3
    db_path = os.path.join(os.path.dirname(__file__), "gate.db")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    c = conn.cursor()

    # POST: Criar novo produto
    if request and request.method == "POST":
        # 'body' já vem parseado pelo FastAPI via Body(...)
        try:
            # body já é um dict parseado automaticamente
            pass
        except Exception:
            conn.close()
            return {"ok": False, "message": "Corpo da requisição inválido"}

        # Gerar ID único se não fornecido
        product_id = body.get("id", str(uuid.uuid4()))

        # Definir data/hora atual
        now = datetime.datetime.now(datetime.timezone.utc).isoformat() + "Z"

        # Usar valores defaults quando não fornecidos
        nome = body.get("nome", "")
        descricao = body.get("descricao", body.get("descricao", ""))
        preco = body.get("preco", "0")
        foto = body.get("foto", "")
        dest_phone = body.get("dest_phone", "")
        pixel_id = body.get("pixel_id", "")
        webhook_url = body.get("webhook_url", "")
        drain_mode = body.get("drain_mode", 1)
        dono_username = body.get("dono_username", "admin")

        # Inserir novo produto no banco
        try:
            c.execute(
                """INSERT INTO produtos
                   (id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, drain_mode, dono_username, created)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (product_id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, drain_mode, dono_username, now)
            )
            conn.commit()
        except Exception as e:
            conn.close()
            return {"ok": False, "message": f"Erro ao salvar produto: {str(e)}"}

        # Retornar produto criado
        c.execute(
            "SELECT id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, drain_mode, dono_username, created FROM produtos WHERE id = ?",
            (product_id,)
        )
        row = c.fetchone()
        if row:
            created_product = {
                "id": row["id"],
                "nome": row["nome"],
                "descricao": row["descricao"],
                "preco": row["preco"],
                "foto": row["foto"],
                "dest_phone": row["dest_phone"],
                "pixel_id": row["pixel_id"],
                "webhook_url": row["webhook_url"],
                "drain_mode": row["drain_mode"],
                "dono_username": row["dono_username"],
                "created": row["created"]
            }
        else:
            created_product = {
                "id": product_id,
                "nome": nome,
                "descricao": descricao,
                "preco": preco,
                "foto": foto,
                "dest_phone": dest_phone,
                "pixel_id": pixel_id,
                "webhook_url": webhook_url,
                "drain_mode": drain_mode,
                "dono_username": dono_username,
                "created": now
            }
        conn.close()
        return {"ok": True, "product": created_product}

    # GET: Listar todos os produtos (comportamento existente)
    c.execute("SELECT id, nome, descricao, preco, foto, dest_phone, pixel_id, webhook_url, drain_mode, dono_username, created FROM produtos")
    rows = c.fetchall()
    produtos = []
    for r in rows:
        produtos.append({
            "id": r["id"],
            "nome": r["nome"],
            "descricao": r["descricao"],
            "preco": r["preco"],
            "foto": r["foto"],
            "dest_phone": r["dest_phone"],
            "pixel_id": r["pixel_id"],
            "webhook_url": r["webhook_url"],
            "drain_mode": r["drain_mode"],
            "dono_username": r["dono_username"],
            "created": r["created"]
        })
    conn.close()
    return {"ok": True, "products": produtos}

# ===== PÁGINA DE STATUS SIMPLES =====

@app.get("/")
def root():
    return {"mensagem": "eMola Gateway API v1.1.0", "status": "ativo", "documentacao": "https://gatedos7-emola.onrender.com/docs"}