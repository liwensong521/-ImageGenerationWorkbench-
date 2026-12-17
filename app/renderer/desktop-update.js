'use strict';

// The only automatic call reads this build's local metadata, on first settings visit.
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
  let busy = false;

  async function showInfo() {
    if (settings.hidden) return;
    observer.disconnect();
    try {
      const info = await invoke('info');
      get('version').textContent = '版本 ' + info.version + (info.packaged ? ' · Windows 便携版' : ' · 开发版');
      get('build').textContent = info.build ? '构建 ' + info.build : info.packaged ? '此包未记录构建标识' : '';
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

  bind('check', 'status', async () => {
    latest = null;
    get('online').hidden = true;
    get('package').hidden = true;
    get('notes').open = false;
    get('notes-text').textContent = '';
    get('check-label').textContent = '检查中…';
    message('status', '正在检查 GitHub 正式版…');
    message('online-verified', '');
    try {
      latest = await invoke('check');
    } catch (error) {
      const detail = error.message || '无法检查更新。';
      message('status', detail.includes('本地发布目录') ? detail : detail + ' 也可使用下方的「检查本地发布目录」。', 'error');
      return;
    } finally {
      get('check-label').textContent = '检查更新';
    }
    const newer = latest.relation === 'newer';
    const status = newer ? '发现新版本 ' + latest.latest + (latest.filename ? '。' : '。未找到可校验的 Windows 便携包，请查看发布页。')
      : '未发现更高正式版本。GitHub 正式版为 ' + latest.latest + '，不比较本地构建。';
    message('status', status, newer && latest.filename ? 'ok' : '');
    get('notes-title').textContent = latest.latest + ' 更新说明' +
      (latest.publishedAt ? ' · ' + new Date(latest.publishedAt).toLocaleDateString('zh-CN') : '');
    get('notes-text').textContent = latest.notes || '该版本未提供更新说明。';
    get('online').hidden = false;
    if (!newer || !latest.filename) return;
    get('filename').textContent = latest.filename + ' · ' + size(latest.bytes) +
      (latest.sha256 ? '' : ' · 请下载校验文件，在下方粘贴 SHA-256 校验值后选择 ZIP。');
    get('checksum').hidden = !latest.checksumAvailable;
    get('verify-online').hidden = !latest.sha256;
    get('package').hidden = false;
  });

  for (const [id, hint] of [
    ['releases', '请在浏览器中查看 GitHub 发布页。'],
    ['download', '已交给浏览器下载，请在浏览器中查看进度。下载完成后请校验 ZIP。'],
    ['checksum', '请在浏览器中查看校验文件。'],
  ]) {
    bind(id, 'browser', async () => {
      await invoke(id, id === 'releases' ? undefined : { version: latest.latest });
      message('browser', hint);
    });
  }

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
