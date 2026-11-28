if (TOKEN) {
  showDashboard();
}

setInterval(() => {
  if (!TOKEN) return;
  const overview = document.getElementById('tab-overview');
  if (overview && !overview.classList.contains('hidden')) {
    loadAll();
  }
}, 30000);
