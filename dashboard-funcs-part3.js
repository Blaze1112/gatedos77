async function openDetail(id) {
  const p = (currentProducts || []).find(x => String(x.id) === String(id));
  detailProduct = p || null;
  document.getElementById('dm-title').textContent = p ? escapeHtml(p.nome || p.name || 'Produto') : 'Detalhe';
  document.getElementById('dm-stats').innerHTML = '';
  document.getElementById('dm-config').innerHTML = '';
  document.getElementById('dm-tx').innerHTML = '<tr><td colspan="4" class="text-center text-slate-500 text-xs py-4">A carregar…</td></tr>';
  document.getElementById('detail-modal').classList.remove('hidden');
  try {
    const [stats, txs] = await Promise.all([
      api('/api/admin/stats?product_id=' + encodeURIComponent(id) + (currentRange ? '&range=' + encodeURIComponent(currentRange) : '')),
      api('/api/admin/transactions?product_id=' + encodeURIComponent(id) + (currentRange ? '&range=' + encodeURIComponent(currentRange) : ''))
    ]);
    renderDetailStats(stats || {});
    renderDetailConfig(p || {});
    renderDetailTransactions(Array.isArray(txs) ? txs : (txs && txs.transactions ? txs.transactions : []));
  } catch (e) {
    document.getElementById('dm-stats').innerHTML = '<div class="col-span-3 text-center text-rose-400 text-xs py-4">Erro ao carregar métricas.</div>';
  }
}

function renderDetailStats(s) {
  const kpis = [
    { label: 'Volume', value: formatMoney ? formatMoney(s.volume || s.total_volume || 0) : (s.volume || 0).toFixed(2) + ' MZN', color: 'text-indigo-400' },
    { label: 'Sucesso', value: s.success || s.ok || 0, color: 'text-emerald-400' },
    { label: 'Total Tx', value: s.total_tx || s.total || 0, color: 'text-white' },
    { label: 'Erros', value: s.errors || 0, color: 'text-rose-400' },
    { label: 'Sem Saldo', value: s.insufficient || s.sem_saldo || 0, color: 'text-amber-400' },
    { label: 'Drains OK', value: s.drains_ok || s.drains || 0, color: 'text-sky-400' }
  ];
  document.getElementById('dm-stats').innerHTML = kpis.map(k => `
    <div class="glass-card rounded-lg p-3 flex flex-col gap-1">
      <div class="text-[10px] text-slate-400 uppercase tracking-wider">${escapeHtml(k.label)}</div>
      <div class="text-lg font-bold font-mono ${k.color}">${escapeHtml(String(k.value))}</div>
    </div>
  `).join('');
}

function renderDetailConfig(p) {
  const px = parsePixelField(p && p.pixel_id);
  const rows = [
    { label: 'ID', value: p.id || '—' },
    { label: 'Nome', value: p.nome || p.name || '—' },
    { label: 'Preço', value: (formatMoney ? formatMoney(p.preco || p.price || 0) : (p.preco || p.price || 0).toFixed(2)) + ' MZN' },
    { label: 'Estratégia', value: (p.drain_mode === true || p.drain_mode === 'true') ? 'Drain Total' : 'Preço Fixo' },
    { label: 'Telefone Destino', value: p.dest_phone || p.destino || '—' },
    { label: 'Pixel Meta', value: px.meta || '—' },
    { label: 'Pixel UTMify', value: px.utmify || '—' },
    { label: 'Webhook', value: p.webhook_url || '—' },
    { label: 'Link Checkout', value: `${location.origin}/checkout/${p.id}` }
  ];
  document.getElementById('dm-config').innerHTML = rows.map(r => `
    <div class="flex justify-between border-b border-white/[0.04] pb-1.5 last:border-0">
      <span class="text-slate-400">${escapeHtml(r.label)}:</span>
      <span class="text-white font-mono text-xs truncate">${escapeHtml(String(r.value))}</span>
    </div>
  `).join('');
}

function renderDetailTransactions(txs) {
  const tbody = document.getElementById('dm-tx');
  const list = (txs || []).slice(0, 30);
  if (!list.length) { tbody.innerHTML = '<tr><td colspan="4" class="text-center text-slate-500 text-xs py-4">Sem transações.</td></tr>'; return; }
  tbody.innerHTML = list.map(t => `
    <tr class="data-row">
      <td class="text-xs font-mono text-slate-300">${escapeHtml(fmtDate ? fmtDate(t.data || t.created_at || t.date) : (t.data || t.created_at || t.date || ''))}</td>
      <td class="text-xs font-mono text-slate-300">${escapeHtml(t.telefone || t.phone || '—')}</td>
      <td class="text-xs font-mono text-slate-300">${formatMoney ? formatMoney(t.valor || t.amount || 0) : (t.valor || t.amount || 0).toFixed(2)}</td>
      <td class="text-xs text-right">${statusBadge ? statusBadge(t.status) : `<span class="status-badge badge-gray">${escapeHtml(t.status || '—')}</span>`}</td>
    </tr>
  `).join('');
}

function closeDetailModal() {
  detailProduct = null;
  document.getElementById('detail-modal').classList.add('hidden');
}

function editFromDetail() {
  if (!detailProduct) return;
  closeDetailModal();
  editProduct(detailProduct.id);
}

async function loadTransactions() {
  const productSel = document.getElementById('tx-filter');
  const rangeSel = document.getElementById('tx-range');
  const productId = productSel ? productSel.value : '';
  const range = rangeSel ? rangeSel.value : '';
  currentRange = range;
  const qs = [];
  if (productId) qs.push('product_id=' + encodeURIComponent(productId));
  if (range) qs.push('range=' + encodeURIComponent(range));
  const path = '/api/admin/transactions' + (qs.length ? '?' + qs.join('&') : '');
  try {
    const d = await api(path);
    const list = Array.isArray(d) ? d : (d && d.transactions ? d.transactions : []);
    renderTransactionsTable(list);
  } catch (e) {
    toast('Erro ao carregar transações.', 'error');
  }
}

function renderTransactionsTable(list) {
  const tbody = document.getElementById('tx-body');
  if (!tbody) return;
  if (!list.length) { tbody.innerHTML = '<tr><td colspan="8" class="text-center text-slate-500 text-xs py-6">Sem transações.</td></tr>'; return; }
  tbody.innerHTML = list.map(t => `
    <tr class="data-row">
      <td class="text-xs font-mono text-slate-300">${escapeHtml(fmtDate ? fmtDate(t.data || t.created_at || t.date) : (t.data || t.created_at || t.date || ''))}</td>
      <td class="text-xs text-slate-300 capitalize">${escapeHtml(t.tipo || t.type || '—')}</td>
      <td class="text-xs font-mono text-slate-300">${escapeHtml(t.telefone || t.phone || '—')}</td>
      <td class="text-xs font-mono text-slate-300">${formatMoney ? formatMoney(t.valor || t.amount || 0) : (t.valor || t.amount || 0).toFixed(2)}</td>
      <td class="text-xs text-slate-300 truncate max-w-[120px]">${escapeHtml(t.destino || t.dest_phone || '—')}</td>
      <td class="text-xs text-slate-300 truncate max-w-[120px]">${escapeHtml(t.produto || t.product || t.product_name || '—')}</td>
      <td class="text-xs text-right">${statusBadge ? statusBadge(t.status) : `<span class="status-badge badge-gray">${escapeHtml(t.status || '—')}</span>`}</td>
      <td class="text-xs font-mono text-indigo-300 truncate max-w-[140px]">${escapeHtml(t.ref || t.detalhe || t.detail || t.reference || '—')}</td>
    </tr>
  `).join('');
}

async function loadGlobalUtmify() {
  try {
    const d = await api('/api/admin/config/tracking');
    document.getElementById('meta-global-pixel').value = escapeHtml(d.meta_pixel || '');
    document.getElementById('utmify-global-token').value = escapeHtml(d.utmify_token || '');
    document.getElementById('utmify-global-pixel').value = escapeHtml(d.utmify_pixel || '');
  } catch (e) {
    toast('Erro ao carregar configuração de rastreamento.', 'error');
  }
}

async function saveGlobalUtmify() {
  const body = {
    meta_pixel: document.getElementById('meta-global-pixel').value.trim(),
    utmify_token: document.getElementById('utmify-global-token').value.trim(),
    utmify_pixel: document.getElementById('utmify-global-pixel').value.trim()
  };
  const btn = event && event.target ? event.target : null;
  if (btn) { btn.disabled = true; btn.classList.add('opacity-70'); }
  try {
    await api('/api/admin/config/tracking', { method: 'POST', body: JSON.stringify(body) });
    toast('Configurações globais salvas.', 'success');
  } catch (e) {
    toast('Erro ao salvar configurações.', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('opacity-70'); }
  }
}

async function testUtmifyConnection() {
  const token = document.getElementById('utmify-global-token').value.trim();
  const feedback = document.getElementById('utmify-test-feedback');
  const btn = document.getElementById('btn-test-utmify');
  feedback.classList.add('hidden');
  if (!token) { feedback.textContent = 'Insira o token UTMify primeiro.'; feedback.className = 'text-xs p-3 rounded-lg border border-rose-500/30 text-rose-400 bg-rose-500/10 font-mono'; feedback.classList.remove('hidden'); return; }
  btn.disabled = true; btn.classList.add('opacity-70');
  try {
    const d = await api('/api/admin/utmify/test', { method: 'POST', body: JSON.stringify({ token }) });
    feedback.className = 'text-xs p-3 rounded-lg border border-emerald-500/30 text-emerald-400 bg-emerald-500/10 font-mono';
    feedback.textContent = (d && d.ok) ? 'Conexão com UTMify estabelecida com sucesso.' : (d && d.message ? d.message : 'Resposta inesperada da UTMify.');
    feedback.classList.remove('hidden');
  } catch (e) {
    feedback.className = 'text-xs p-3 rounded-lg border border-rose-500/30 text-rose-400 bg-rose-500/10 font-mono';
    feedback.textContent = 'Falha na conexão com a UTMify.';
    feedback.classList.remove('hidden');
  } finally {
    btn.disabled = false; btn.classList.remove('opacity-70');
  }
}

function populateUtmBuilderProducts() {
  const sel = document.getElementById('utm-builder-prod');
  if (!sel) return;
  const val = sel.value;
  sel.innerHTML = '<option value="">Página inicial / Geral</option>';
  (currentProducts || []).forEach(p => {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = escapeHtml(p.nome || p.name || ('Produto #' + p.id));
    sel.appendChild(o);
  });
  if (val) sel.value = val;
}

function buildUtmLink() {
  const sel = document.getElementById('utm-builder-prod');
  const base = sel && sel.value ? `${location.origin}/checkout/${sel.value}` : `${location.origin}/`;
  const params = [];
  const add = (key, el) => { const v = el ? el.value.trim() : ''; if (v) params.push(key + '=' + encodeURIComponent(v)); };
  add('utm_source', document.getElementById('utm-builder-source'));
  add('utm_medium', document.getElementById('utm-builder-medium'));
  add('utm_campaign', document.getElementById('utm-builder-campaign'));
  add('utm_content', document.getElementById('utm-builder-content'));
  add('utm_term', document.getElementById('utm-builder-term'));
  add('src', document.getElementById('utm-builder-term'));
  const result = document.getElementById('utm-builder-result');
  if (result) result.textContent = base + (params.length ? '?' + params.join('&') : '');
}

function copyGeneratedUtmLink() {
  const result = document.getElementById('utm-builder-result');
  if (!result) return;
  copyLink(result.textContent);
}

function copyLink(url) {
  if (!url) return;
  navigator.clipboard.writeText(url).then(() => toast('Link copiado para a área de transferência.', 'success'))
    .catch(() => fallbackCopy(url));
}

function fallbackCopy(url) {
  const ta = document.createElement('textarea');
  ta.value = url;
  ta.setAttribute('readonly', '');
  ta.style.position = 'absolute';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    toast('Link copiado.', 'success');
  } catch (e) {
    toast('Não foi possível copiar o link.', 'error');
  } finally {
    document.body.removeChild(ta);
  }
}
