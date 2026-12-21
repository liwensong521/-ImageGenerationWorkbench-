'use strict';

// Only read local metadata and preferences on the first settings visit.
// Main owns the release source, file paths and checked targets; the renderer never opens URLs.
(() => {
  const panel = document.getElementById('desktop-update');
  const settings = document.getElementById('settings-view');
  const get = name => document.getElementById('update-' + name);
  const invoke = (action, payload) => window.workbench.invoke('update.' + action, payload);
  const message = (target, text, tone = '') => {
    get(target).textContent = text;
    get(target).dataset.tone = tone;
  };
  const size = bytes => bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : bytes.toLocaleString() + ' 字节';
  let latest = null;
  let localRelease = null;
  let savedProxy = '';
  let busy = false;
  let downloading = false;

  async function showInfo() {
    if (settings.hidden) return;
    observer.disconnect();
    try {
      const info = await invoke('info');
      get('version').textContent = '版本 ' + info.version + (info.packaged ? ' · Windows 便携版' : ' · 开发版');
      get('build').textContent = info.build ? '构建 ' + info.build : info.packaged ? '此包未记录构建标识' : '';
      const proxy = await invoke('proxy.get');
      savedProxy = proxy.proxy;
      get('proxy-input').value = savedProxy;
      message('proxy-status', proxy.proxy ? '已保存 HTTP 代理。' : '当前使用直连。');
    } catch {
      get('version').textContent = '暂时无法读取版本';
    }
  }
  const observer = new MutationObserver(showInfo);
  observer.observe(settings, { attributes: true, attributeFilter: ['hidden'] });
  showInfo();

  function bind(id, target, action) {
    const button = get(id);
    button.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      const controls = panel.querySelectorAll('button, input');
      const hadFocus = document.activeElement === button;
      for (const control of controls) control.disabled = true;
      button.setAttribute('aria-busy', 'true');
      message('browser', '');
      try {
        await action();
      } catch (error) {
        message(target, error.message || '操作未完成，请重试。', 'error');
      } finally {
        button.removeAttribute('aria-busy');
        for (const control of controls) control.disabled = false;
        busy = false;
        if (hadFocus && !settings.hidden && document.activeElement === document.body) button.focus({ preventScroll: true });
      }
    });
  }

  function resetRelease() {
    latest = null;
    get('online').hidden = true;
    get('package').hidden = true;
    get('download-progress').hidden = true;
    get('notes').open = false;
    get('notes-text').textContent = '';
    message('online-verified', '');
  }

  bind('check', 'status', async () => {
    resetRelease();
    get('check-label').textContent = '检查中…';
    message('status', savedProxy ? '正在通过已保存的代理检查更新…' : '正在直连 GitHub 检查更新…');
    try {
      latest = await invoke('check');
    } catch (error) {
      message('status', error.message || '无法检查更新，请稍后重试。', 'error');
      return;
    } finally {
      get('check-label').textContent = '检查更新';
    }
    const newer = latest.relation === 'newer';
    const status = newer ? '发现新版本 ' + latest.latest + (latest.filename ? '。' : '。未找到可校验的 Windows 便携包，请查看发布页。')
      : '未发现更新。GitHub 最新正式版为 ' + latest.latest + '。';
    message('status', status, newer && latest.filename ? 'ok' : '');
    get('notes-title').textContent = latest.latest + ' 更新说明' +
      (latest.publishedAt ? ' · ' + new Date(latest.publishedAt).toLocaleDateString('zh-CN') : '');
    get('notes-text').textContent = latest.notes || '该版本未提供更新说明。';
    get('online').hidden = false;
    if (!newer || !latest.filename) return;
    get('filename').textContent = latest.filename + ' · ' + size(latest.bytes);
    get('checksum').hidden = !latest.checksumAvailable;
    get('verify-online').hidden = !latest.sha256;
    get('package').hidden = false;
  });

  bind('releases', 'browser', async () => {
    await invoke('releases');
    message('browser', '已在浏览器打开 GitHub 发布页。');
  });

  bind('proxy-save', 'proxy-status', async () => {
    const proxy = get('proxy-input').value.trim();
    const saved = await invoke('proxy.set', { proxy });
    savedProxy = saved.proxy;
    get('proxy-input').value = saved.proxy;
    resetRelease();
    message('status', '代理设置已更新，请重新检查版本。');
    message('proxy-status', saved.proxy ? '已保存，检查和下载均使用此代理。' : '已清除代理，当前使用直连。', 'ok');
  });
  get('proxy-input').addEventListener('input', () => {
    const unchanged = get('proxy-input').value.trim() === savedProxy;
    const mode = savedProxy ? '当前使用已保存的 HTTP 代理。' : '当前使用直连。';
    message('proxy-status', unchanged ? mode : '地址尚未保存。' + mode);
  });

  bind('checksum', 'online-verified', async () => {
    const result = await invoke('checksum', { version: latest.latest });
    message('online-verified', 'GitHub SHA-256：' + result.sha256, 'ok');
    latest.sha256 = result.sha256;
    get('verify-online').hidden = false;
    get('expected').value = result.sha256;
    message('verified', '');
  });

  get('download').addEventListener('click', async () => {
    if (busy || !latest?.filename) return;
    busy = true;
    downloading = true;
    const controls = panel.querySelectorAll('button, input');
    const hadFocus = document.activeElement === get('download');
    for (const control of controls) control.disabled = true;
    get('download-cancel').disabled = false;
    get('download-cancel').hidden = false;
    get('download-progress').hidden = false;
    get('download-bar').max = latest.bytes;
    get('download-bar').value = 0;
    get('download-label').textContent = '正在准备下载…';
    get('download').setAttribute('aria-busy', 'true');
    message('online-verified', '');
    try {
      const result = await invoke('download', { version: latest.latest });
      if (result.canceled) {
        get('download-progress').hidden = true;
        message('online-verified', '下载已取消。');
      } else {
        get('download-bar').max = result.bytes;
        get('download-bar').value = result.bytes;
        get('download-label').textContent = '已保存 ' + result.filename + ' · ' + size(result.bytes);
        message('online-verified', result.verified
          ? '下载完成，文件大小和 SHA-256 均与 GitHub 发布信息一致。'
          : '下载完成。GitHub 未提供摘要，请使用上方「读取 SHA-256」或可信来源的校验值核对。', result.verified ? 'ok' : '');
      }
    } catch (error) {
      message('online-verified', error.message || '下载未完成，请检查代理和网络。', 'error');
      get('download-label').textContent = '下载未完成';
    } finally {
      downloading = false;
      busy = false;
      get('download').removeAttribute('aria-busy');
      get('download-cancel').disabled = true;
      get('download-cancel').hidden = true;
      for (const control of controls) control.disabled = false;
      if (hadFocus && !settings.hidden && document.activeElement === document.body) get('download').focus({ preventScroll: true });
    }
  });
  get('download-cancel').addEventListener('click', async () => {
    if (!downloading) return;
    get('download-cancel').disabled = true;
    get('download-label').textContent = '正在停止下载…';
    try { await invoke('cancel'); } catch { /* The download result reports cancellation. */ }
  });
  window.workbench.subscribeDownloadProgress(progress => {
    if (!downloading || !Number.isFinite(progress?.received) || !Number.isFinite(progress?.total)) return;
    const total = Math.max(1, progress.total);
    get('download-bar').max = total;
    get('download-bar').value = Math.min(progress.received, total);
    const received = Math.min(progress.received, total);
    get('download-label').textContent = Math.floor(100 * received / total) + '% · ' + size(received) + ' / ' + size(total);
  });

  bind('local', 'local-status', async () => {
    get('reveal').hidden = true;
    localRelease = null;
    message('local-status', '请选择发布目录，选定后将读取并校验 ZIP…');
    const result = await invoke('local');
    if (result.canceled) return message('local-status', '已取消选择目录。');
    const details = result.release + ' · ' + size(result.bytes) + '\n';
    if (!result.matched) return message('local-status', details + '与同目录校验文件不一致，请勿使用此包。', 'error');
    localRelease = result.release;
    message('local-status', details + '与同目录校验文件一致。请确认来源和构建标识，这不代表比当前版本新。', 'ok');
    get('reveal').hidden = false;
  });
  bind('reveal', 'local-status', async () => {
    try { await invoke('reveal', { release: localRelease }); }
    catch (error) {
      get('reveal').hidden = true;
      localRelease = null;
      throw error;
    }
  });

  async function verify(target, payload) {
    message(target, '请选择 ZIP，选定后将在本机计算 SHA-256…');
    const result = await invoke('verify', payload);
    if (result.canceled) return message(target, '已取消选择 ZIP。');
    const details = result.filename + ' · ' + size(result.bytes) + '\nSHA-256: ' + result.sha256 + '\n';
    if (result.matched === null) return message(target, details + '仅计算，未比对。');
    if (!result.matched) return message(target, details + '校验不一致，请勿使用此包。', 'error');
    message(target, details + (result.source === 'github' ? '与 GitHub 发布包的校验值一致。' : '与输入的校验值一致。'), 'ok');
  }
  bind('verify-online', 'online-verified', () => verify('online-verified', { version: latest.latest }));
  get('expected').addEventListener('input', () => message('verified', ''));
  bind('verify', 'verified', () => {
    const sha256 = get('expected').value.trim();
    if (sha256 && !/^[0-9a-f]{64}$/i.test(sha256)) {
      return message('verified', '请输入 64 位十六进制 SHA-256，或留空只计算。', 'error');
    }
    return verify('verified', { sha256 });
  });
})();
