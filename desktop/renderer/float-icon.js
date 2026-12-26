(function () {
  const api = window.dshMikan;
  const wrap = document.getElementById('wrap');
  const badge = document.getElementById('badge');
  if (!api || !wrap) return;

  // 0.4.4-beta.4：悬浮窗悬停说明只保留两行「追番助手 / v版本号」，不再显示操作提示
  let appVersion = '';
  const updateTip = () => { wrap.title = appVersion ? `追番助手\nv${appVersion}` : '追番助手'; };
  updateTip();
  if (api.info) api.info().then((r) => {
    if (r && r.version) { appVersion = String(r.version); updateTip(); }
  }).catch(() => {});

  if (api.onFloatUnread) {
    api.onFloatUnread((d) => {
      const n = Number(d && d.count) || 0;
      badge.textContent = String(n > 99 ? '99+' : n);
      badge.classList.toggle('hidden', n <= 0);
    });
  }

  wrap.addEventListener('mouseenter', () => api.floatHover('icon', true));
  wrap.addEventListener('mouseleave', () => api.floatHover('icon', false));

  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let justDragged = false;
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    try { api.floatDragEnd(); } catch { /* ignore */ }
    if (moved) {
      justDragged = true;
      setTimeout(() => { justDragged = false; }, 320);
    }
  };
  wrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    moved = false;
    startX = e.screenX;
    startY = e.screenY;
    try { wrap.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    try { api.floatDragStart(); } catch { /* ignore */ }
    e.preventDefault();
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (Math.abs(e.screenX - startX) + Math.abs(e.screenY - startY) > 4) moved = true;
    if (moved) { try { api.floatDragMove(); } catch { /* ignore */ } }
  });
  wrap.addEventListener('pointerup', endDrag);
  wrap.addEventListener('pointercancel', endDrag);
  window.addEventListener('blur', endDrag);

  wrap.addEventListener('click', (e) => {
    if (justDragged) { e.stopPropagation(); return; }
    api.floatTogglePin();
  });
  wrap.addEventListener('dblclick', (e) => {
    e.preventDefault();
    api.floatOpenMain('follow');
  });
})();
