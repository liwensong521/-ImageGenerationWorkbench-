'use strict';

function restoreWindow(window) {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  window.focus();
}

// Match the renderer's mountain mark. Draw only on first hide, without loading
// an external asset or relying on the current working directory in portable builds.
function trayIcon(nativeImage) {
  const { createCanvas, Path2D } = require('@napi-rs/canvas');
  const canvas = createCanvas(36, 36), ctx = canvas.getContext('2d');
  ctx.fillStyle = '#e85d39';
  ctx.beginPath(); ctx.roundRect(0, 0, 36, 36, 11); ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.fill(new Path2D('M5 24 16 7l4 7-7 10zm11 1 7-11 8 13h-8l-2-4-2 4h-5Z'));
  ctx.beginPath(); ctx.arc(25, 9, 3, 0, Math.PI * 2); ctx.fill();
  const icon = nativeImage.createFromBuffer(canvas.toBuffer('image/png'));
  if (icon.isEmpty()) throw new Error('Tray icon unavailable');
  return icon;
}

// Only the loaded local main frame receives a one-shot reply port. Never expose
// a general purpose "hide" or "quit" method in the renderer bridge.
function askInWorkbench(contents, rendererUrl, MessageChannelMain, prompt, signal) {
  let frame;
  try {
    frame = contents.mainFrame;
    if (!frame || frame.url !== rendererUrl || contents.isLoadingMainFrame()) return null;
  } catch { return null; } // A crashed renderer may already have lost its frame.
  return new Promise(resolve => {
    const { port1: port, port2 } = new MessageChannelMain();
    let ready = false, settled = false;
    const cancel = () => finish(0);
    const fallback = () => finish(null);
    // Limit only the handshake, never the user's decision. A late renderer
    // cannot display a second dialog because it needs our 'open' reply.
    const timeout = setTimeout(fallback, 2000);
    function finish(response) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      contents.removeListener('did-start-loading', cancel);
      contents.removeListener('render-process-gone', cancel);
      port.removeAllListeners();
      // The renderer can detach between a crash notification and cleanup.
      try { if (ready) port.postMessage('dismiss'); } catch { /* Already gone. */ }
      try { port.close(); } catch { /* Already gone. */ }
      resolve(response);
    }
    signal.addEventListener('abort', cancel, { once: true });
    contents.once('did-start-loading', cancel);
    contents.once('render-process-gone', cancel);
    port.once('close', cancel);
    port.on('message', ({ data }) => {
      try {
        if (contents.mainFrame !== frame || frame.url !== rendererUrl) return cancel();
        if (data === 'unavailable') return fallback();
        if (data === 'ready' && !ready) {
          clearTimeout(timeout);
          ready = true;
          port.postMessage('open');
          return;
        }
      } catch { return cancel(); } // Fail closed if the frame was replaced.
      const choice = ready && (data === 1 || (data === 2 && prompt.kind === 'choose'));
      finish(choice ? data : 0);
    });
    try {
      port.start();
      contents.postMessage('workbench:close-prompt', prompt, [port2]);
    } catch {
      fallback();
      try { port2.close(); } catch { /* Transfer may have detached this port. */ }
    }
  });
}

function installWindowClose({ app, window, service, update, dialog, Tray, Menu, nativeImage, rendererUrl, MessageChannelMain }) {
  let tray, pending, disposed = false;
  const canAct = () => !disposed && !window.isDestroyed() && !service.isMaintaining();
  const show = () => { if (!disposed) restoreWindow(window); };

  function ensureTray() {
    if (tray && !tray.isDestroyed()) return;
    const candidate = new Tray(trayIcon(nativeImage));
    try {
      candidate.setToolTip('绘境 · 个人 AI 创作工作台');
      candidate.on('click', show);
      candidate.on('double-click', show);
      candidate.setContextMenu(Menu.buildFromTemplate([
        { label: '打开绘境', click: show },
        { type: 'separator' },
        { label: '退出应用…', click: () => { show(); requestClose(true); } },
      ]));
      if (candidate.isDestroyed()) throw new Error('Tray unavailable');
      tray = candidate;
    } catch (error) {
      if (!candidate.isDestroyed()) candidate.destroy();
      throw error;
    }
  }

  async function requestClose(fromTray) {
    if (pending || !canAct()) return;
    pending = new AbortController();
    const nativePrompt = options => dialog.showMessageBox(window, {
      title: '绘境', type: 'question', noLink: true, cancelId: 0, defaultId: 0,
      signal: pending.signal, ...options,
    });
    const ask = async (kind, options) => {
      if (MessageChannelMain && rendererUrl) {
        const { message, detail } = options;
        const response = await askInWorkbench(window.webContents, rendererUrl, MessageChannelMain,
          { kind, message, detail }, pending.signal);
        if (response !== null) return { response };
        if (!canAct()) return { response: 0 };
      }
      return nativePrompt(options);
    };
    try {
      if (window.isMinimized() || !window.isVisible()) show();
      if (!fromTray) {
        const { response } = await ask('choose', {
          message: '关闭绘境？', buttons: ['取消', '仅隐藏', '退出应用'], defaultId: 1,
          detail: '隐藏后，草稿会保留，任务会继续。点击托盘图标即可返回。\n退出应用会丢失未保存的修改。',
        });
        if (!canAct()) return;
        if (response === 1) {
          ensureTray();
          window.hide();
          return;
        }
        if (response !== 2) return;
      }

      // Check after the choice: work can start/finish while the dialog is open.
      const serviceBusy = service.hasPendingWork();
      const updateBusy = update?.isDownloading?.() === true;
      const busy = serviceBusy || updateBusy;
      if (busy || fromTray) {
        const { response } = await ask(busy ? 'busy' : 'exit', {
          type: 'warning', buttons: ['取消', '确认退出'],
          message: busy ? '仍有操作进行中，确定退出？' : '退出绘境？',
          detail: busy
            ? (serviceBusy
              ? '退出会中断本地操作，未保存的修改将丢失。\n供应商仍可能完成已发送的请求并计费。重试前请先核对记录。'
              : '应用正在下载更新包。确认退出会停止下载并清理临时文件。')
            : '退出后，未保存的修改将丢失。点击取消可返回工作台。',
        });
        if (response !== 1 || !canAct()) return;
        // An idle tray prompt cannot authorize interrupting newly started work.
        if (!busy && (service.hasPendingWork() || update?.isDownloading?.())) return;
      }
      if (update?.isDownloading?.()) await update.cancelDownload?.();
      app.quit();
    } catch {
      // No error in the close flow may leave the user without a visible window.
      if (disposed || window.isDestroyed()) return;
      show();
      await nativePrompt({ type: 'error', message: '无法完成关闭操作，窗口已保留。', buttons: ['知道了'],
        detail: '请确认系统托盘可用，或在保存修改并等待任务完成后选择退出应用。' }).catch(() => {});
    } finally { pending = null; }
  }

  function onClose(event) {
    event.preventDefault();
    requestClose(false);
  }
  window.on('close', onClose);
  function dispose() {
    if (disposed) return;
    disposed = true;
    window.removeListener('close', onClose);
    pending?.abort();
    if (tray && !tray.isDestroyed()) tray.destroy();
  }
  window.once('closed', dispose);
  return { dispose };
}

module.exports = { installWindowClose, restoreWindow };
