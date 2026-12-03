/* Materiais — junção por linha e permissão por departamento, aplicada NO SERVIDOR.
   Cada requisição tem `upd` (ms da última edição). Quem salva manda a lista inteira, mas só as linhas
   que a pessoa pode editar (o seu departamento; todos para Almoxarifado e administrador) são aceitas;
   as demais ficam como estão no banco. Exclusões viajam em `matDeleted` (ids). */
export const BORDO_DEPTS = ["Marinha", "Convés", "Máquinas", "Elétrica", "Guindaste"];
export const MAT_DEPTS = ["Máquinas", "Guindaste", "Marinha", "SMS", "Convés", "Base Prio", "Elétrica", "OIM", "Subsea", "Almoxarifado"];

/* departamento "canônico": ignora acento, maiúscula/minúscula e espaços (ex.: "MAQUINAS", " maquinas " → "Máquinas") */
const semAcento = (x) => String(x ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
export const canonDept = (d) => MAT_DEPTS.find((x) => semAcento(x) === semAcento(d)) || BORDO_DEPTS.find((x) => semAcento(x) === semAcento(d)) || d;
export const canonMat = (rows) => (rows || []).map((r) => { const c = canonDept(r && r.departamento); return r && c !== r.departamento ? { ...r, departamento: c } : r; });

export function acharUsuario(users, nome, senha) {
  if (!nome || !senha) return null;
  const n = String(nome).trim().toLowerCase();
  return (users || []).find((u) => String(u.username || "").trim().toLowerCase() === n && String(u.password) === String(senha)) || null;
}
const ehAdmin = (u) => !!u && (u.admin === true || (u.admin === undefined && String(u.username || "").toLowerCase() === "lethicia"));
/* perfil "Editor" sem nenhum departamento marcado = edita todos (só "Visualizador" depende da marcação por departamento) */
export const editorLivreMat = (u) => !!u && ((u.role !== "viewer" && !(Array.isArray(u.matDepts) && u.matDepts.length) && !u.matDept) || (u.role === "viewer" && Array.isArray(u.editTabs) && u.editTabs.includes("materials")));
export const editorLivreBordo = (u) => !!u && u.role !== "viewer" && !(Array.isArray(u.bordoDepts) && u.bordoDepts.length);
export function podeEditarDepto(u, depto) {
  if (!u) return false;
  if (ehAdmin(u) || editorLivreMat(u)) return true;
  const ds = (Array.isArray(u.matDepts) ? u.matDepts : u.matDept ? [u.matDept] : []).map(canonDept).filter((d) => MAT_DEPTS.includes(d));
  return ds.includes("Almoxarifado") || ds.includes(canonDept(depto));
}

export function mesclarLista(atual, atualDel, recebido, recebidoDel, pode) {
  const cur = new Map((atual || []).map((r) => [r.id, r]));
  const del = new Set(atualDel || []);
  for (const id of recebidoDel || []) {
    const e = cur.get(id);
    if (e && pode(e.departamento, e)) { cur.delete(id); del.add(id); }
  }
  for (const r of recebido || []) {
    if (!r || !r.id || del.has(r.id)) continue;
    const e = cur.get(r.id);
    if (!e) { if (pode(r.departamento)) cur.set(r.id, r); continue; }
    if ((r.upd || 0) > (e.upd || 0) && pode(e.departamento, e) && (r.departamento === e.departamento || pode(r.departamento))) cur.set(r.id, r);
  }
  return { rows: [...cur.values()], deleted: [...del] };
}

export const mesclarMateriais = (a, ad, r, rd, u) => {
  const res = mesclarLista(canonMat(a), ad, canonMat(r), rd, (d) => podeEditarDepto(u, d));
  return { rows: canonMat(res.rows), deleted: res.deleted };
};
/* Registro de Bordo: administrador edita tudo; demais, só os departamentos atribuídos (Almoxarifado é um departamento comum aqui) */
const normB = (v) => String(v || "").trim().toLowerCase();
export const donoBordo = (r, u) => !!(r && u) && (r.criadoPor ? r.criadoPor === u.username : !!normB(r.por) && (normB(r.por) === normB(u.name) || normB(r.por) === normB(u.username)));
export function podeEditarBordo(u, depto) {
  if (!u) return false;
  if (ehAdmin(u) || editorLivreBordo(u)) return true;
  const base = Array.isArray(u.bordoDepts) ? u.bordoDepts : (Array.isArray(u.matDepts) ? u.matDepts : u.matDept ? [u.matDept] : []);
  return base.map(canonDept).filter((d) => BORDO_DEPTS.includes(d)).includes(canonDept(depto));
}
/* validação de registro sem Job: só o administrador pode marcar "Validado"/"Recusado"; os demais só deixam "Em validação" */
const VAL = ["valStatus", "valPor", "valEm", "valNota"];
export function mesclarBordo(a, ad, r, rd, u) {
  const adm = ehAdmin(u);
  const antes = new Map((a || []).map((x) => [x.id, x]));
  const rec = (r || []).map((x0) => {
    let x = x0;
    if (adm || !x) return x0;
    const e = antes.get(x.id);
    if (e && e.criadoPor !== undefined && x.criadoPor !== e.criadoPor) x = { ...x, criadoPor: e.criadoPor };
    if (x.valStatus === "Validado" || x.valStatus === "Recusado") {
      if (e && e.valStatus === x.valStatus) { const y = { ...x }; for (const k of VAL) y[k] = e[k]; return y; }
      const y = { ...x, valStatus: "Em validação" }; for (const k of VAL.slice(1)) y[k] = ""; return y;
    }
    return x;
  });
  return mesclarLista(a, ad, rec, rd, (d, row) => podeEditarBordo(u, d) || donoBordo(row, u));
}

/* Visualizador com permissão de edição por aba (u.editTabs): quais chaves do estado cada aba grava */
export const CHAVES_ABA = {
  manutencao: ["workPackages", "materials", "planningItems", "docagemItems", "portCallMeta", "portcallReqs", "reparoItens"],
  tmmaster: ["tmDue", "tmHistory", "tmDueSnapshots", "tmFailures", "regObrig", "planosBordo"],
  certificacoes: ["certificacoes"],
  estoque: ["estoqueBordo"],
  cobranca: ["cobrancaSemanal"],
  payments: ["payments", "serviceInvoices"],
  costs: ["exchangeRate", "opCategories", "materials"],
};
export const chavesEditaveis = (u) => [...new Set((Array.isArray(u && u.editTabs) ? u.editTabs : []).flatMap((t) => CHAVES_ABA[t] || []))];

/* Editor: grava só as abas liberadas para ele (as chaves das abas não liberadas são ignoradas) */
export const chavesBloqueadas = (u) => {
  if (!u || !Array.isArray(u.tabs) || !u.tabs.length) return [];
  return Object.entries(CHAVES_ABA).filter(([aba]) => !u.tabs.includes(aba)).flatMap(([, ks]) => ks)
    .filter((k) => !Object.entries(CHAVES_ABA).some(([aba, ks2]) => u.tabs.includes(aba) && ks2.includes(k)));
};
