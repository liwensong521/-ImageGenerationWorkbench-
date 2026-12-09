'use strict';

// Embed a 32px PNG: nativeImage does not decode SVG data URLs on Windows.
const TRAY_ICON_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAMwSURBVFiFxZdNbBNXEMd/s2vHGxIUEWwQokhQQ0kJUj9QKZgk4oJa1ENL+BIHJEiEuCEOXHoKqlRRQCoHbgi310Ia4IBKJS4VIZRSogQJcSBOOSAOxAlRKEjr2N7hEIw3OEv8liDm9nb2zf/3Zt6b3Qfv2STIkex8stbS4lbQL0E2ICw1iqw8Ar3pidwE+8/hdOPdqgCW71MnYmWPghwRwTYSDWJRioieyNiJLs5IPhBgRcf4JxEK5xBWz4VwBQgMgHZm0osGKgAW79W6+TXZO4Ik34V4GUKHa54m1tzrlkkAq+Sorxn70VR8Xgxqa8wABElOzs/+UB4Dyf1jKbG8XvEBVWPtqRgKXLyRM4JQ8BS7bTjd2GcBiOUdMhUHaN/ksC3lmE5DwLIoHACIAIhqExJ4Ime0D+IWX3wUBWBRg8XIhGdGodJEaQ+oyHKz2bAt5SACIrCj1TwLKpQBBBpMA3znS/32llBlaIAQdQdYvzrKsnh56rK4xbqVkTChwgG0b6pc8UzPqrGqsSM2bPksxq42h9TH0Qr/9haHJY023b0uVwdyFIpzBLBisc2ezQ7fbnRYUB98UiyBluYoLc1Rxp/Vc+lvl9/+cnnw+M0kArCqM6v+h/Ni8M16h52tDp9+GK62JRv8r8D5ay6Xb7m4k9N9Q+mEBO4B1SBPOLMCkjdjBvyWXGKzu232Evht/JlWVYKhdEJmBShZ1IYtn8fY2Tq1CV9vnJ7CjXt5o034xhK8bvki/PFvjv0/T9DT51b4e667dJya4Mrt6k8AYfvAhb7Kr9+FGaDeGcDtoTwPR8sfn4ejHv2ZQngARR+bTvSvuOe6+epLmtbL0aBpgO5rLqpTx/X33hDpf6lZ6jKDwFcm80cmPG7dz6OK+b9AWXMKoIj8aqOHBYmZRLjY5xKqXymTnkca/1/xyo7sURG6TOLUxYSCp+TyVbzs11f5PvNL/CemnYK6+DGFfpNAz3MhxGEg8//Ck6XxK4DMacmpcFAVgzZiKK4UQTvpllca0/rA8NlEfyYSr1X02FyCqFJU1eOZSLzWfytitsspFL+2VDe8zeUU5B9P7CtBl9P3bi8A8MUrUlruqR8AAAAASUVORK5CYII=';
const TRAY_TOOLTIP = '绘境 · 个人 AI 创作工作台';

function createWindowLifecycle({ app, Menu, Tray, nativeImage, smoke = false, getWindow, isMaintaining, onQuit, onTrayError }) {
  let tray = null;
  let quitting = false;

  function showMainWindow() {
    const window = getWindow();
    if (!window || window.isDestroyed()) return false;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return true;
  }

  function ensureTray() {
    if (smoke) return null;
    if (tray) return tray;
    let created;
    try {
      const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
      if (icon.isEmpty()) throw new Error('无法读取托盘图标。');
      created = new Tray(icon);
      created.setToolTip(TRAY_TOOLTIP);
      created.setContextMenu(Menu.buildFromTemplate([
        { label: '打开绘境', click: showMainWindow },
        { type: 'separator' },
        { label: '退出', click: () => app.quit() },
      ]));
      created.on('click', showMainWindow);
      created.on('double-click', showMainWindow);
      tray = created;
      return tray;
    } catch (error) {
      try { created?.destroy(); } catch { /* Keep the window available if tray creation fails. */ }
      throw error;
    }
  }

  function handleWindowClose(event) {
    if (isMaintaining()) {
      event.preventDefault();
      return;
    }
    if (quitting || smoke) return;
    event.preventDefault();
    try {
      ensureTray();
      getWindow()?.hide();
    } catch (error) {
      onTrayError?.(error);
    }
  }

  function handleBeforeQuit(event) {
    if (isMaintaining()) {
      event.preventDefault();
      return;
    }
    if (quitting) return;
    quitting = true;
    if (tray) {
      try { tray.destroy(); } catch { /* The application is already quitting. */ }
      tray = null;
    }
    onQuit();
  }

  app.on('before-quit', handleBeforeQuit);
  if (smoke) app.on('window-all-closed', () => { if (!quitting) app.quit(); });
  app.on('second-instance', showMainWindow);
  app.on('activate', showMainWindow);

  return {
    attachWindow(window) { window.on('close', handleWindowClose); },
  };
}

module.exports = { createWindowLifecycle, TRAY_ICON_DATA_URL, TRAY_TOOLTIP };
