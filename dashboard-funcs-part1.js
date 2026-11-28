let currentRange = '';
let autoRefreshTimer = null;

async function loadProducts() {
  try {
    const d = await api('/api/admin/produtos');
    currentProducts = Array.isArray(d.products) ? d.products : (Array.isArray(d) ? d : []);
    renderProducts();
    populateUtmBuilderProducts();
    refreshTxFilterSelect();
  } catch (e) {
    toast('Erro ao carregar produtos.', 'error');
  }
}

function refreshTxFilterSelect() {
  const sel = document.getElementById('tx-filter');
  if (!sel) return;
  const val = sel.value;
  sel.innerHTML = '<option value="">Todos Produtos</option>';
  (currentProducts || []).forEach(p => {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = escapeHtml(p.nome || p.name || ('Produto #' + p.id));
    sel.appendChild(o);
  });
  if (val) sel.value = val;
}

function renderProducts() {
  const container = document.getElementById('products-list');
  if (!container) return;
  container.innerHTML = '';
  (currentProducts || []).forEach(p => {
    const isDemo = String(p.id || '') === 'demo' || p.demo === true;
    const drain = p.drain_mode === true || p.drain_mode === 'true';
    const badge = drain ? '<span class="status-badge badge-red">Drain Total</span>' : '<span class="status-badge badge-blue">Preço Fixo</span>';
    const foto = (p.foto || '').trim() ? escapeHtml(p.foto) : 'https://api.dicebear.com/7.x/avataaars/svg?seed=' + encodeURIComponent(p.nome || p.id);
    const link = `${location.origin}/checkout/${p.id}`;
    const card = document.createElement('div');
    card.className = 'glass-card rounded-xl p-4 flex flex-col gap-3';
    card.innerHTML = `
      <div class="aspect-video rounded-lg overflow-hidden border border-white/[0.06] bg-black/40 flex items-center justify-center">
        <img src="${foto}" alt="${escapeHtml(p.nome || p.name || 'Produto')}" class="w-full h-full object-cover" onerror="this.src='https://api.dicebear.com/7.x/avataaars/svg?seed=prod'">
      </div>
      <div class="flex items-center justify-between gap-2">
        <h4 class="font-semibold text-white leading-tight line-clamp-2">${escapeHtml(p.nome || p.name || 'Sem nome')}</h4>
        ${badge}
      </div>
      <p class="text-xs text-slate-400 line-clamp-1">${escapeHtml(p.destino || p.dest_phone || '—')}</p>
      <div class="flex items-center justify-between gap-2 pt-2 border-t border-white/[0.04]">
        <div class="flex items-baseline gap-1">
          <span class="text-lg font-bold text-white font-mono">${formatMoney ? formatMoney(p.preco || p.price || 0) : (p.preco || p.price || 0).toFixed(2)}</span>
          <span class="text-xs text-slate-400">MZN</span>
        </div>
        <span class="text-[10px] text-slate-500 font-mono">#${escapeHtml(p.id)}</span>
      </div>
      <div class="flex flex-wrap gap-2 mt-3">
        <button onclick="copyLink('${escapeHtml(link)}')" class="btn-action btn-secondary text-xs flex-1 min-w-[0]">
          <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2v-1M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3m2 4H10m0 0l3-3m-3 3l3 3" /></svg>
          <span>Copiar link</span>
        </button>
        <button onclick="openDetail('${escapeHtml(String(p.id))}')" class="btn-action btn-secondary text-xs flex-1 min-w-[0]">
          <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v1M5 19h14a2 2 0 002-2v-5a2 2 0 00-2-2H5a2 2 0 00-2 2v5a2 2 0 002 2z" /></svg>
          <span>Métricas</span>
        </button>
        <button onclick="editProduct('${escapeHtml(String(p.id))}')" class="btn-action btn-secondary text-xs flex-1 min-w-[0]">
          <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
          <span>Editar</span>
        </button>
        ${isDemo ? '' : `<button onclick="askDelete('${escapeHtml(String(p.id))}', '${escapeHtml(p.nome || p.name || 'Produto')}')" class="btn-action btn-danger text-xs flex-1 min-w-[0]">
          <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
          <span>Apagar</span>
        </button>`}
      </div>
    `;
    container.appendChild(card);
  });
}
