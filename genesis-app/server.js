import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { acharUsuario, mesclarMateriais, mesclarBordo, canonMat, chavesEditaveis, chavesBloqueadas } from "./matmerge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "60mb" }));

const PORT = process.env.PORT || 3000;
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
let getState, setState;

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
  console.log("[genesis] Persistência: PostgreSQL conectado.");
} else {
  let memory = null;
  getState = async () => memory;
  setState = async (partial) => { memory = { ...(memory || {}), ...partial }; return memory; };
  console.warn("[genesis] AVISO: DATABASE_URL não definida — usando memória local (não persiste entre reinícios do servidor).");
}

/* ============================================================
   API
   ============================================================ */
app.get("/api/state", async (req, res) => {
  try {
    const data = await getState();
    if (data && Array.isArray(data.matReqs)) data.matReqs = canonMat(data.matReqs);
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
    const d = (await getState()) || {};
    res.json({ users: Array.isArray(d.users) ? d.users : [] });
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

app.put("/api/usuarios", async (req, res) => {
  try {
    const lista = req.body && req.body.users;
    if (!Array.isArray(lista) || !lista.length) return res.status(400).json({ error: "Lista de usuários inválida." });
    const atual = (await getState()) || {};
    const ehAdm = (u) => !!u && (u.admin === true || (u.admin === undefined && String(u.username || "").toLowerCase() === "lethicia"));
    if (Array.isArray(atual.users) && atual.users.length) {
      const nome = req.get("x-genesis-user");
      const quem = acharUsuario(atual.users, nome, req.get("x-genesis-pass")) || acharUsuario(atual.users, nome, req.get("x-genesis-oldpass"));
      if (!ehAdm(quem)) return res.status(403).json({ error: "Somente o administrador (com usuário e senha válidos) pode salvar usuários. Entre de novo." });
    }
    if (!lista.some(ehAdm)) return res.status(400).json({ error: "A lista precisa manter pelo menos um administrador." });
    await setState({ users: lista });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Falha ao salvar usuários no servidor." });
  }
});

let filaSalvar = Promise.resolve();
app.put("/api/state", (req, res) => { filaSalvar = filaSalvar.then(() => salvarEstado(req, res)).catch(() => {}); });
async function salvarEstado(req, res) {
  try {
    const data = { ...(req.body.data || {}) };
    let extra = {}; let atualCache = null;
    {
      /* Visualizador (não admin) só pode gravar Materiais e Registro de Bordo; qualquer outra chave é descartada */
      const atualU = (await getState()) || {}; atualCache = atualU;
      const u0 = acharUsuario(atualU.users, req.get("x-genesis-user"), req.get("x-genesis-pass"));
      /* a lista de usuários/permissões só pode ser gravada pelo administrador: um navegador antigo de outra pessoa
         (com a lista desatualizada) não pode mais sobrescrever usuários e permissões recém-criados */
      const ehAdm0 = !!u0 && (u0.admin === true || (u0.admin === undefined && String(u0.username || "").toLowerCase() === "lethicia"));
      /* usuários agora são gravados só por PUT /api/usuarios; aqui só entram se o servidor ainda não tiver nenhum (primeira carga) */
      if ("users" in data && Array.isArray(atualU.users) && atualU.users.length && !ehAdm0) delete data.users;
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
      const usuario = acharUsuario(atual.users, req.get("x-genesis-user"), req.get("x-genesis-pass"));
      const r = mesclarMateriais(atual.matReqs, atual.matDeleted, data.matReqs, data.matDeleted, usuario);
      data.matReqs = r.rows; data.matDeleted = r.deleted;
      extra = { matReqs: r.rows, matDeleted: r.deleted };
    }
    if (Array.isArray(data.tmBordo)) {
      /* Registro de Bordo: mesma regra por departamento (administrador edita tudo) */
      const atual = atualCache || (await getState()) || {};
      const usuario = acharUsuario(atual.users, req.get("x-genesis-user"), req.get("x-genesis-pass"));
      const r = mesclarBordo(atual.tmBordo, atual.bordoDeleted, data.tmBordo, data.bordoDeleted, usuario);
      data.tmBordo = r.rows; data.bordoDeleted = r.deleted;
      extra = { ...extra, tmBordo: r.rows, bordoDeleted: r.deleted };
    }
    await setState(data);
    res.json({ ok: true, ...extra });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Falha ao salvar o estado.", detalhe: String((err && err.message) || err).slice(0, 300) });
  }
}

/* ============================================================
   STATIC FRONTEND (Vite build output)
   ============================================================ */
/* erros (ex.: corpo grande demais) voltam em JSON, para o portal mostrar o motivo certo */
app.use("/api", (err, req, res, next) => { console.error(err); res.status(err.status || 500).json({ error: err.message || "erro" }); });

app.use(express.static(path.join(__dirname, "dist")));
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "dist", "index.html"));
});

app.listen(PORT, () => {
  console.log(`[genesis] Servidor rodando na porta ${PORT}`);
});
