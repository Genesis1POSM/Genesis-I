import express from "express";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { mesclarMateriais, mesclarBordo, canonMat, chavesEditaveis, chavesBloqueadas } from "./matmerge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  if (req.path.startsWith("/api")) res.setHeader("Cache-Control", "no-store");
  next();
});
/* O servidor abre a porta NA HORA e só libera a API depois que o banco responde:
   assim o Render não devolve 502 enquanto o banco acorda. */
let pronto = false;
app.use((req, res, next) => {
  if (pronto) return next();
  if (req.path.startsWith("/api")) return res.status(503).json({ error: "Servidor iniciando, tente de novo em alguns segundos." });
  res.status(503).set("Retry-After", "5").type("html").send('<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="4"><body style="font-family:sans-serif;padding:40px;color:#444">Iniciando o Genesis I… a página recarrega sozinha.</body>');
});
app.listen(PORT, () => console.log(`[genesis] Porta ${PORT} aberta; aguardando o banco…`));
app.use(express.json({ limit: "60mb" }));
/* respostas JSON grandes (o estado inteiro) também vão comprimidas */
app.use("/api", (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (obj) => {
    const texto = JSON.stringify(obj);
    if (texto.length < 4096 || !/gzip/.test(req.get("accept-encoding") || "")) return json(obj);
    zlib.gzip(texto, (err, buf) => { if (err) return json(obj); res.setHeader("Content-Type", "application/json; charset=utf-8"); res.setHeader("Content-Encoding", "gzip"); res.setHeader("Vary", "Accept-Encoding"); res.end(buf); });
    return res;
  };
  next();
});



const DATABASE_URL = process.env.DATABASE_URL;

/* ============================================================
   STORAGE LAYER
   - If DATABASE_URL is set (Render Postgres), state is persisted
     there, in a single JSONB row, shared by everyone.
   - If DATABASE_URL is NOT set (e.g. running locally without a
     database configured yet), falls back to an in-memory store
     so `npm start` still works for a quick local test — but this
     mode does NOT persist across server restarts.
   ============================================================ */
let getState, setState, getSecret, getLog, setLog;

if (DATABASE_URL) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({
    connectionString: DATABASE_URL,
    ssl: DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
  });

  pool.on("error", (e) => console.error("[genesis] erro no pool do banco:", e.message));
  const consulta = async (...a) => {
    try { return await pool.query(...a); }
    catch (e) {
      if (/terminated|ECONNRESET|EPIPE|timeout|Connection/i.test(String(e && e.message))) { await new Promise((ok) => setTimeout(ok, 600)); return pool.query(...a); }
      throw e;
    }
  };
  /* O banco pode estar reiniciando/acordando quando o servidor sobe: tenta de novo em vez de derrubar o deploy */
  for (let tentativa = 1; ; tentativa++) {
    try { await pool.query("SELECT 1"); break; }
    catch (e) {
      console.error(`[genesis] banco indisponível (tentativa ${tentativa}/24): ${e.code || e.message}`);
      if (tentativa >= 24) throw e;
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_state (
      id INT PRIMARY KEY DEFAULT 1,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  /* segredo de assinatura das sessões: fica em tabela própria (nunca vai para o navegador) */
  await pool.query("CREATE TABLE IF NOT EXISTS app_secret (id INT PRIMARY KEY, secret TEXT NOT NULL)");
  getSecret = async () => {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    const { rows } = await pool.query("SELECT secret FROM app_secret WHERE id = 1");
    if (rows[0]) return rows[0].secret;
    const novo = crypto.randomBytes(48).toString("hex");
    await pool.query("INSERT INTO app_secret (id, secret) VALUES (1, $1) ON CONFLICT (id) DO NOTHING", [novo]);
    const r2 = await pool.query("SELECT secret FROM app_secret WHERE id = 1");
    return r2.rows[0].secret;
  };

  getState = async () => {
    const { rows } = await consulta("SELECT data FROM app_state WHERE id = 1");
    return rows[0]?.data ?? null;
  };
  /* MESCLA em vez de substituir o objeto inteiro: se algum cliente salvar com uma versão do
     front-end mais antiga (ou uma aba desatualizada aberta no navegador) que não conhece um campo
     mais novo (ex.: tmDue, planningItems), esse campo é simplesmente OMITIDO do payload enviado —
     e se aqui fizéssemos um "replace" puro, esse campo desapareceria do banco pra sempre na
     próxima gravação, mesmo sem ninguém ter mexido nele. Fazendo merge por chave de topo, um campo
     ausente no payload preserva o valor já salvo; só é sobrescrito quando o cliente realmente o envia. */
  setState = async (partial) => {
    const { rows } = await consulta("SELECT data FROM app_state WHERE id = 1");
    const current = rows[0]?.data || {};
    const merged = { ...current, ...partial };
    /* o caractere nulo (\u0000), que às vezes vem de planilhas importadas, o PostgreSQL recusa em JSONB: remove */
    const txt = JSON.stringify(merged).replace(/\\u0000/g, "");
    await consulta(
      `INSERT INTO app_state (id, data, updated_at) VALUES (1, $1::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET data = $1::jsonb, updated_at = now()`,
      [txt]
    );
    return merged;
  };
  /* histórico em tabela própria: não engorda a linha principal (que é regravada inteira a cada salvamento) */
  await pool.query("CREATE TABLE IF NOT EXISTS app_log (id INT PRIMARY KEY DEFAULT 1, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  getLog = async () => {
    const { rows } = await consulta("SELECT data FROM app_log WHERE id = 1");
    if (rows[0]) return Array.isArray(rows[0].data) ? rows[0].data : [];
    const st = await getState(); return Array.isArray(st && st.auditLog) ? st.auditLog : [];   /* migra o que já estava na linha principal */
  };
  setLog = async (log) => {
    await consulta(`INSERT INTO app_log (id, data, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data = $1::jsonb, updated_at = now()`, [JSON.stringify(log).replace(/\\u0000/g, "")]);
  };
  console.log("[genesis] Persistência: PostgreSQL conectado.");
} else {
  let memory = null; const segMem = process.env.SESSION_SECRET || crypto.randomBytes(48).toString("hex");
  getSecret = async () => segMem;
  getState = async () => memory;
  setState = async (partial) => { memory = { ...(memory || {}), ...partial }; return memory; };
  let logMem = null; getLog = async () => logMem || (Array.isArray(memory && memory.auditLog) ? memory.auditLog : []); setLog = async (l) => { logMem = l; };
  console.warn("[genesis] AVISO: DATABASE_URL não definida — usando memória local (não persiste entre reinícios do servidor).");
}

/* ============================================================
   AUTENTICAÇÃO — senhas só no servidor (scrypt), sessão por token assinado
   ============================================================ */
const SEGREDO = await getSecret();
const SESSAO_MS = 12 * 3600 * 1000;
const hashSenha = (senha) => { const salt = crypto.randomBytes(16); return `s1$${salt.toString("hex")}$${crypto.scryptSync(String(senha), salt, 64).toString("hex")}`; };
const confereSenha = (senha, h) => {
  try {
    const [v, saltHex, hashHex] = String(h || "").split("$"); if (v !== "s1") return false;
    const a = crypto.scryptSync(String(senha), Buffer.from(saltHex, "hex"), 64); const b = Buffer.from(hashHex, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
};
const marca = (u) => crypto.createHash("sha256").update(String(u.passHash || "")).digest("hex").slice(0, 12);
const criarToken = (u) => {
  const corpo = Buffer.from(JSON.stringify({ i: u.id, e: Date.now() + SESSAO_MS, m: marca(u) })).toString("base64url");
  return `${corpo}.${crypto.createHmac("sha256", SEGREDO).update(corpo).digest("base64url")}`;
};
const lerToken = (tok) => {
  try {
    const [corpo, sig] = String(tok || "").split("."); if (!corpo || !sig) return null;
    const esperado = crypto.createHmac("sha256", SEGREDO).update(corpo).digest();
    const dado = Buffer.from(sig, "base64url"); if (dado.length !== esperado.length || !crypto.timingSafeEqual(dado, esperado)) return null;
    const p = JSON.parse(Buffer.from(corpo, "base64url").toString()); return p.e > Date.now() ? p : null;
  } catch { return null; }
};
const ehAdmin = (u) => !!u && (u.admin === true || (u.admin === undefined && String(u.username || "").toLowerCase() === "lethicia"));
/* usuário sem nenhum dado secreto (é o que o navegador pode receber) */
const publico = (u) => { const { passHash, password, newPassword, ...resto } = u || {}; return resto; };
let usuariosCache = null;
const senhaFraca = (s) => String(s || "").length < 8;

/* limite de tentativas de login: 8 erros por IP+usuário a cada 10 minutos */
const tentativas = new Map();
const bloqueado = (k) => { const t = tentativas.get(k); return !!t && t.n >= 8 && Date.now() - t.t < 600000; };
const erroLogin = (k) => { const t = tentativas.get(k); if (!t || Date.now() - t.t >= 600000) tentativas.set(k, { n: 1, t: Date.now() }); else t.n += 1; };

/* migração: senhas antigas em texto puro viram hash; todos trocam a senha no próximo login.
   Banco sem usuários: cria o administrador inicial (senha em INITIAL_ADMIN_PASSWORD ou aleatória, mostrada uma vez no log). */
async function prepararUsuarios() {
  const d = (await getState()) || {};
  let lista = Array.isArray(d.users) ? d.users : [];
  let mudou = false;
  if (!lista.length) {
    const inicial = process.env.INITIAL_ADMIN_PASSWORD || crypto.randomBytes(9).toString("base64url");
    lista = [{ id: "USR-" + crypto.randomBytes(4).toString("hex"), name: "Administrador", username: "lethicia", admin: true, passHash: hashSenha(inicial), mustChange: !process.env.INITIAL_ADMIN_PASSWORD }];
    if (!process.env.INITIAL_ADMIN_PASSWORD) console.warn(`[genesis] BANCO SEM USUÁRIOS — administrador criado: usuário "lethicia", senha inicial: ${inicial} (troque no primeiro acesso)`);
    mudou = true;
  } else {
    lista = lista.map((u) => {
      if (u.passHash || u.password === undefined) { if ("password" in u) { const { password, ...r } = u; mudou = true; return r; } return u; }
      mudou = true; const { password, ...r } = u;
      return { ...r, passHash: hashSenha(password), mustChange: true };   /* as senhas antigas estavam visíveis no navegador: todos trocam no próximo acesso */
    });
  }
  if (mudou) { await setState({ users: lista }); console.log("[genesis] usuários migrados para senhas com hash."); }
  usuariosCache = lista;
}
await prepararUsuarios();

/* usuários ficam em memória: evita ler o JSON inteiro do banco a cada requisição */
const getUsuarios = async () => { if (!usuariosCache) usuariosCache = ((await getState()) || {}).users || []; return usuariosCache; };
const gravarUsuarios = async (lista) => { await setState({ users: lista }); usuariosCache = lista; };

const autenticar = async (req, res, next) => {
  const h = req.get("authorization") || ""; const p = lerToken(h.startsWith("Bearer ") ? h.slice(7) : "");
  if (!p) return res.status(401).json({ error: "Sessão expirada. Entre novamente." });
  const lista = await getUsuarios();
  const u = lista.find((x) => x.id === p.i);
  if (!u || marca(u) !== p.m) return res.status(401).json({ error: "Sessão expirada. Entre novamente." });
  req.user = u; req.usuarios = lista; next();
};
const soAdmin = (req, res, next) => (ehAdmin(req.user) ? next() : res.status(403).json({ error: "Somente o administrador." }));

app.post("/api/login", async (req, res) => {
  try {
    const nome = String((req.body && req.body.username) || "").trim().toLowerCase(); const senha = String((req.body && req.body.password) || "");
    const chave = `${req.ip}|${nome}`;
    if (bloqueado(chave)) return res.status(429).json({ error: "Muitas tentativas. Aguarde 10 minutos e tente de novo." });
    const u = (await getUsuarios()).find((x) => String(x.username || "").trim().toLowerCase() === nome);
    /* mesmo tempo de resposta existindo ou não o usuário */
    const ok = confereSenha(senha, u ? u.passHash : "s1$00$00") && !!u;
    if (!ok) { erroLogin(chave); return res.status(401).json({ error: "Usuário ou senha inválidos." }); }
    tentativas.delete(chave);
    res.json({ token: criarToken(u), user: publico(u), mustChange: u.mustChange === true });
  } catch (e) { console.error(e); res.status(500).json({ error: "Falha no login." }); }
});

app.use("/api", (req, res, next) => (req.path === "/login" ? next() : autenticar(req, res, next)));

app.get("/api/me", (req, res) => res.json({ user: publico(req.user), mustChange: req.user.mustChange === true }));

/* qualquer usuário troca a PRÓPRIA senha */
app.post("/api/senha", async (req, res) => {
  try {
    const { atual, nova } = req.body || {};
    if (!confereSenha(atual, req.user.passHash)) return res.status(400).json({ error: "Senha atual incorreta." });
    if (senhaFraca(nova)) return res.status(400).json({ error: "A nova senha precisa ter pelo menos 8 caracteres." });
    if (nova === atual) return res.status(400).json({ error: "A nova senha precisa ser diferente da atual." });
    const lista = req.usuarios.map((u) => (u.id === req.user.id ? { ...u, passHash: hashSenha(nova), mustChange: false } : u));
    await gravarUsuarios(lista);
    const novo = lista.find((u) => u.id === req.user.id);
    res.json({ ok: true, token: criarToken(novo) });
  } catch (e) { console.error(e); res.status(500).json({ error: "Falha ao trocar a senha." }); }
});

/* ============================================================
   API
   ============================================================ */
app.get("/api/state", async (req, res) => {
  try {
    const bruto = await getState();
    const data = bruto ? { ...bruto } : bruto;    /* cópia: nunca altera o que está guardado */
    if (data && Array.isArray(data.matReqs)) data.matReqs = canonMat(data.matReqs);
    if (data) delete data.users;                 /* usuários/senhas nunca vão por aqui */
    if (data) delete data.auditLog;              /* o histórico tem rota própria (/api/log) */
    res.json({ data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Falha ao carregar o estado." });
  }
});

app.get("/api/materiais", async (req, res) => {
  try {
    const d = (await getState()) || {};
    res.json({ matReqs: canonMat(d.matReqs || []), matDeleted: d.matDeleted || [] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Falha ao carregar materiais." });
  }
});

app.get("/api/usuarios", async (req, res) => {
  try {
    res.json({ users: req.usuarios.map(publico) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Falha ao carregar usuários." });
  }
});

/* modelo profissional (Excel) do Registro de Bordo; se o ExcelJS faltar, o portal usa o modelo simples */
app.get("/api/bordo/modelo", async (req, res) => {
  try {
    const { gerarModeloBordo } = await import("./modelo-bordo.js");
    const lista = (v) => String(v || "").split("|").map((x) => x.trim()).filter(Boolean);
    const buf = await gerarModeloBordo({
      depts: lista(req.query.depts), deptsTodos: ["Marinha", "Convés", "Máquinas", "Elétrica", "Guindaste"],
      tipos: ["Preventiva", "Preditiva", "Corretiva"], acoes: ["Baixa de job", "Criação de job", "Sem job"],
      inicio: "2026-11-18", nome: String(req.query.nome || "").slice(0, 60),
    });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="modelo-registro-de-bordo-OSM.xlsx"');
    res.send(Buffer.from(buf));
  } catch (e) { console.error("[genesis] modelo bordo:", e.message); res.status(500).json({ error: "modelo indisponível" }); }
});

app.get("/api/bordo", async (req, res) => {
  try {
    const d = (await getState()) || {};
    res.json({ tmBordo: d.tmBordo || [], bordoDeleted: d.bordoDeleted || [] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Falha ao carregar o registro de bordo." });
  }
});

app.put("/api/usuarios", soAdmin, async (req, res) => {
  try {
    const lista = req.body && req.body.users;
    if (!Array.isArray(lista) || !lista.length) return res.status(400).json({ error: "Lista de usuários inválida." });
    const atual = req.usuarios;
    const final = [];
    for (const u of lista) {
      const antes = atual.find((x) => x.id === u.id);
      const base = publico(u); delete base.mustChange;
      const novo = u.newPassword;
      if (novo !== undefined && novo !== "" && senhaFraca(novo)) return res.status(400).json({ error: `A senha de "${u.username}" precisa ter pelo menos 8 caracteres.` });
      if (!antes && !novo) return res.status(400).json({ error: `Defina uma senha para o novo usuário "${u.username}".` });
      final.push({ ...base, passHash: novo ? hashSenha(novo) : antes.passHash, mustChange: novo ? true : (antes ? antes.mustChange === true : false) });
    }
    const nomes = final.map((u) => String(u.username || "").trim().toLowerCase());
    if (new Set(nomes).size !== nomes.length || nomes.some((n) => !n)) return res.status(400).json({ error: "Nomes de usuário vazios ou repetidos." });
    if (!final.some(ehAdmin)) return res.status(400).json({ error: "A lista precisa manter pelo menos um administrador." });
    await gravarUsuarios(final);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Falha ao salvar usuários no servidor." });
  }
});

let filaSalvar = Promise.resolve();

/* ============================================================
   HISTÓRICO (log de auditoria) — quem criou, alterou e excluiu; permite restaurar excluídos.
   Calculado no servidor comparando o que já estava salvo com o que chegou. Guardado em "auditLog".
   ============================================================ */
const COLS_LOG = ["workPackages", "planningItems", "docagemItems", "materials", "payments", "serviceInvoices", "portcallReqs", "reparoItens", "certificacoes", "tmFailures"];
const LOG_MAX = 1500, LOG_BYTES = 6 * 1024 * 1024;
const ehMeta = (k) => k.startsWith("_cri") || k.startsWith("_alt");
const semMeta = (o) => { const r = {}; for (const k of Object.keys(o)) if (!ehMeta(k)) r[k] = o[k]; return r; };
const nomeItem = (o) => String(o.nome || o.name || o.descricao || o.titulo || o.item || o.id || "").slice(0, 140);
function auditar(atual, data, user, logAtual) {
  const quem = String(user.name || user.username || "?"); const t = new Date().toISOString(); const novas = [];
  for (const col of COLS_LOG) {
    const novo = data[col]; const velho = atual[col];
    if (!Array.isArray(novo) || !Array.isArray(velho)) continue;
    const mv = new Map(); for (const x of velho) if (x && x.id != null) mv.set(String(x.id), x);
    const vistos = new Set(); const add = [], mod = [];
    for (let i = 0; i < novo.length; i++) {
      const x = novo[i]; if (!x || typeof x !== "object" || x.id == null) continue;
      const id = String(x.id); vistos.add(id); const v = mv.get(id);
      if (!v) { novo[i] = { ...semMeta(x), _criadoPor: quem, _criadoEm: t }; add.push({ id, nome: nomeItem(x) }); continue; }
      const a = semMeta(v), b = semMeta(x);
      if (JSON.stringify(a) === JSON.stringify(b)) { const m = { ...b }; for (const k of Object.keys(v)) if (ehMeta(k)) m[k] = v[k]; novo[i] = m; continue; }
      const campos = {}; let n = 0;
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const ja = JSON.stringify(a[k]), jb = JSON.stringify(b[k]); if (ja === jb) continue; n++;
        if (n <= 40) campos[k] = ((ja || "").length <= 1500 && (jb || "").length <= 1500) ? [a[k] === undefined ? null : a[k], b[k] === undefined ? null : b[k]] : null;
      }
      const m = { ...b }; for (const k of Object.keys(v)) if (k.startsWith("_cri")) m[k] = v[k]; m._altPor = quem; m._altEm = t; novo[i] = m;
      mod.push({ id, nome: nomeItem(x), campos, n });
    }
    const del = velho.filter((x) => x && x.id != null && !vistos.has(String(x.id))).map((x) => ({ id: String(x.id), nome: nomeItem(x), obj: x }));
    if (add.length) novas.push({ t, user: quem, col, tipo: "add", itens: add.slice(0, 500), total: add.length });
    if (del.length) novas.push({ t, user: quem, col, tipo: "del", itens: del.slice(0, 500), total: del.length });
    if (mod.length) novas.push({ t, user: quem, col, tipo: "mod", itens: mod.slice(0, 200), total: mod.length });
  }
  if (!novas.length) return null;
  let log = [...novas, ...(Array.isArray(logAtual) ? logAtual : [])].slice(0, LOG_MAX);
  while (log.length > 20 && JSON.stringify(log).length > LOG_BYTES) log = log.slice(0, Math.floor(log.length * 0.85));
  return log;
}
app.get("/api/log", async (req, res) => {
  try { res.json({ log: await getLog() }); }
  catch (e) { console.error(e); res.status(500).json({ error: "Falha ao carregar o histórico." }); }
});
app.put("/api/state", (req, res) => { filaSalvar = filaSalvar.then(() => salvarEstado(req, res)).catch(() => {}); });
async function salvarEstado(req, res) {
  try {
    const data = { ...(req.body.data || {}) };
    let extra = {}; let atualCache = null;
    {
      /* Visualizador (não admin) só pode gravar Materiais e Registro de Bordo; qualquer outra chave é descartada */
      const atualU = (await getState()) || {}; atualCache = atualU;
      const u0 = (atualU.users || []).find((x) => x.id === req.user.id) || req.user;
      delete data.users;                      /* usuários só mudam por PUT /api/usuarios (administrador) */
      /* a lista de usuários/permissões só pode ser gravada pelo administrador: um navegador antigo de outra pessoa
         (com a lista desatualizada) não pode mais sobrescrever usuários e permissões recém-criados */
      const ehAdm0 = !!u0 && (u0.admin === true || (u0.admin === undefined && String(u0.username || "").toLowerCase() === "lethicia"));
      /* usuários agora são gravados só por PUT /api/usuarios; aqui só entram se o servidor ainda não tiver nenhum (primeira carga) */
      if (u0 && u0.role === "viewer" && !(u0.admin === true || (u0.admin === undefined && String(u0.username || "").toLowerCase() === "lethicia"))) {
        const liberadas = ["matReqs", "matDeleted", "tmBordo", "bordoDeleted", ...chavesEditaveis(u0)];
        for (const k of Object.keys(data)) if (!liberadas.includes(k)) delete data[k];
      } else if (u0 && !ehAdm0) {
        const bloq = chavesBloqueadas(u0);
        for (const k of Object.keys(data)) if (bloq.includes(k)) delete data[k];
      }
    }
    if (Array.isArray(data.matReqs)) {
      /* Materiais: quem salva é identificado pelo usuário/senha enviados nos cabeçalhos e só consegue
         alterar as linhas do seu departamento (Almoxarifado e administrador: todas) */
      const atual = atualCache || (await getState()) || {};
      const usuario = req.user;
      const r = mesclarMateriais(atual.matReqs, atual.matDeleted, data.matReqs, data.matDeleted, usuario);
      data.matReqs = r.rows; data.matDeleted = r.deleted;
      extra = { matReqs: r.rows, matDeleted: r.deleted };
    }
    if (Array.isArray(data.tmBordo)) {
      /* Registro de Bordo: mesma regra por departamento (administrador edita tudo) */
      const atual = atualCache || (await getState()) || {};
      const usuario = req.user;
      const r = mesclarBordo(atual.tmBordo, atual.bordoDeleted, data.tmBordo, data.bordoDeleted, usuario);
      data.tmBordo = r.rows; data.bordoDeleted = r.deleted;
      extra = { ...extra, tmBordo: r.rows, bordoDeleted: r.deleted };
    }
    delete data.auditLog;
    let lgNovo = null;
    try { lgNovo = auditar(atualCache || (await getState()) || {}, data, req.user, await getLog()); } catch (e) { console.error("[genesis] auditoria:", e.message); }
    if (lgNovo) { try { await setLog(lgNovo); if (atualCache && atualCache.auditLog) data.auditLog = undefined; } catch (e) { console.error("[genesis] histórico:", e.message); } }
    await setState(data);
    res.json({ ok: true, ...extra });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Falha ao salvar o estado.", detalhe: String((err && err.message) || err).slice(0, 300) });
  }
}

/* ============================================================
   COMPRESSÃO — o plano gratuito é lento; texto comprimido carrega 4-5x mais rápido
   ============================================================ */
import zlib from "zlib";
import fs from "fs";
const TIPOS = { ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".map": "application/json" };
const estaticos = new Map();
(function carregar(dir, base = "") {
  let itens = []; try { itens = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const it of itens) {
    const p = path.join(dir, it.name), url = `${base}/${it.name}`;
    if (it.isDirectory()) { carregar(p, url); continue; }
    const ext = path.extname(it.name).toLowerCase(); if (!TIPOS[ext] || ext === ".map") continue;
    const buf = fs.readFileSync(p); estaticos.set(url, { tipo: TIPOS[ext], gz: zlib.gzipSync(buf, { level: 9 }), raw: buf, hash: url.startsWith("/assets/") });
  }
})(path.join(__dirname, "dist"));
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const url = req.path === "/" ? "/index.html" : req.path; const f = estaticos.get(url); if (!f) return next();
  res.setHeader("Content-Type", f.tipo); res.setHeader("Vary", "Accept-Encoding");
  res.setHeader("Cache-Control", f.hash ? "public, max-age=31536000, immutable" : "no-cache");
  if (/gzip/.test(req.get("accept-encoding") || "")) { res.setHeader("Content-Encoding", "gzip"); return res.end(f.gz); }
  res.end(f.raw);
});

/* ============================================================
   STATIC FRONTEND (Vite build output)
   ============================================================ */
/* erros (ex.: corpo grande demais) voltam em JSON, para o portal mostrar o motivo certo */
app.use("/api", (err, req, res, next) => { console.error(err); res.status(err.status || 500).json({ error: err.message || "erro" }); });

app.use(express.static(path.join(__dirname, "dist")));
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "dist", "index.html"));
});

pronto = true;
console.log(`[genesis] Servidor pronto na porta ${PORT}`);
