(function () {
  const api = window.updateHelper;
  if (!api) return;
  const $ = (id) => document.getElementById(id);
  const fmtTime = (ms) => {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (s < 60) return `已用 ${s} 秒`;
    return `已用 ${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`;
  };
  function apply(state) {
    if (!state) return;
    const phase = state.phase || 'preparing';
    document.body.dataset.phase = phase;
    $('title').textContent = state.title || '追番助手 更新';
    $('message').textContent = state.message || '';
    $('elapsed').textContent = phase === 'installing' || phase === 'verifying' ? fmtTime(state.elapsedMs) : '';
    const phaseLabel = phase === 'preparing' ? '准备安装'
      : phase === 'installing' ? `正在安装${state.targetVersion ? ' v' + state.targetVersion : ''}`
      : phase === 'verifying' ? '正在确认安装结果'
      : phase === 'done' ? '更新完成'
      : phase === 'error' ? '更新失败' : '';
    $('phaseLabel').textContent = phaseLabel;
    const done = phase === 'done';
    const error = phase === 'error';
    $('doneBox').classList.toggle('hidden', !done);
    $('errorBox').classList.toggle('hidden', !error);
    if (done) {
      $('doneSub').textContent = state.targetVersion ? `已更新到 v${state.targetVersion}` : '';
      $('finishBtn').classList.remove('hidden');
      $('retryBtn').classList.add('hidden');
      $('closeBtn').classList.add('hidden');
    } else if (error) {
      $('errorText').textContent = state.error || state.message || '未知错误';
      $('retryBtn').classList.remove('hidden');
      $('closeBtn').classList.remove('hidden');
      $('finishBtn').classList.add('hidden');
    } else {
      $('retryBtn').classList.add('hidden');
      $('closeBtn').classList.add('hidden');
      $('finishBtn').classList.add('hidden');
    }
  }
  $('finishBtn').addEventListener('click', () => api.finish($('launchApp').checked));
  $('retryBtn').addEventListener('click', () => api.retry());
  $('closeBtn').addEventListener('click', () => api.close());
  api.onState(apply);
  api.getState().then(apply).catch(() => {});
})();
