function openProductModal() {
  document.getElementById('pm-id').value = '';
  document.getElementById('modal-title').textContent = 'Novo Produto';
  document.getElementById('pm-nome').value = '';
  document.getElementById('pm-preco').value = '';
  document.getElementById('pm-desc').value = '';
  document.getElementById('pm-phone').value = '';
  document.getElementById('pm-foto').value = '';
  document.getElementById('pm-pixel').value = '';
  document.getElementById('pm-utmify-pixel').value = '';
  document.getElementById('pm-webhook').value = '';
  document.getElementById('pm-drain').value = 'false';
  document.getElementById('pm-err').classList.add('hidden');
  document.getElementById('product-modal').classList.remove('hidden');
}

function editProduct(id) {
  const p = (currentProducts || []).find(x => String(x.id) === String(id));
  if (!p) { toast('Produto não encontrado.', 'error'); return; }
  document.getElementById('pm-id').value = p.id || '';
  document.getElementById('modal-title').textContent = 'Editar Produto';
  document.getElementById('pm-nome').value = escapeHtml(p.nome || p.name || '');
  document.getElementById('pm-preco').value = p.preco || p.price || '';
  document.getElementById('pm-desc').value = escapeHtml(p.descricao || p.description || '');
  document.getElementById('pm-phone').value = escapeHtml(p.dest_phone || p.destino || '');
  document.getElementById('pm-foto').value = escapeHtml(p.foto || '');
  const px = parsePixelField(p.pixel_id || '');
  document.getElementById('pm-pixel').value = px.meta;
  document.getElementById('pm-utmify-pixel').value = px.utmify;
  document.getElementById('pm-webhook').value = escapeHtml(p.webhook_url || '');
  document.getElementById('pm-drain').value = (p.drain_mode === true || p.drain_mode === 'true') ? 'true' : 'false';
  document.getElementById('pm-err').classList.add('hidden');
  document.getElementById('product-modal').classList.remove('hidden');
}

function closeProductModal() {
  document.getElementById('product-modal').classList.add('hidden');
}

async function saveProduct() {
  const id = document.getElementById('pm-id').value.trim();
  const nome = document.getElementById('pm-nome').value.trim();
  const preco = parseFloat(document.getElementById('pm-preco').value);
  const descricao = document.getElementById('pm-desc').value.trim();
  const foto = document.getElementById('pm-foto').value.trim();
  const dest_phone = document.getElementById('pm-phone').value.trim();
  const webhook_url = document.getElementById('pm-webhook').value.trim();
  const drain_mode = document.getElementById('pm-drain').value === 'true';
  const meta = document.getElementById('pm-pixel').value.trim();
  const utmify = document.getElementById('pm-utmify-pixel').value.trim();
  const pixel_id = serializePixelField(meta, utmify);
  const err = document.getElementById('pm-err');
  const btn = document.getElementById('pm-save-btn');
  if (!nome || isNaN(preco)) { err.textContent = 'Preencha nome e preço corretamente.'; err.classList.remove('hidden'); return; }
  err.classList.add('hidden');
  btn.disabled = true; btn.classList.add('opacity-70');
  const body = { nome, preco, descricao, foto, dest_phone, pixel_id, webhook_url, drain_mode };
  try {
    if (id) {
      await api('/api/admin/produtos/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(body) });
    } else {
      await api('/api/admin/produtos', { method: 'POST', body: JSON.stringify(body) });
    }
    closeProductModal();
    toast(id ? 'Produto atualizado.' : 'Produto criado.', 'success');
    await loadProducts();
    loadAll();
  } catch (e) {
    err.textContent = 'Erro ao gravar produto.';
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false; btn.classList.remove('opacity-70');
  }
}

function askDelete(id, nome) {
  deleteTargetId = id;
  document.getElementById('del-name').textContent = nome;
  document.getElementById('delete-modal').classList.remove('hidden');
}

function closeDeleteModal() {
  deleteTargetId = null;
  document.getElementById('delete-modal').classList.add('hidden');
}

async function confirmDelete() {
  if (!deleteTargetId) return;
  const btn = event && event.target ? event.target : null;
  if (btn) { btn.disabled = true; btn.classList.add('opacity-70'); }
  try {
    await api('/api/admin/produtos/' + encodeURIComponent(deleteTargetId), { method: 'DELETE' });
    closeDeleteModal();
    toast('Produto excluído.', 'success');
    await loadProducts();
    loadAll();
  } catch (e) {
    toast('Erro ao excluir produto.', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('opacity-70'); }
  }
}
