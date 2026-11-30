const { app, BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = __dirname;
const htmlPath = path.join(root, 'index.html');
const outputDir = path.join(root, 'screenshots');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  await fs.mkdir(outputDir, { recursive: true });
  app.setPath('userData', path.join(root, '.electron-user-data'));
  await app.whenReady();
  const win = new BrowserWindow({
    width: 1440, height: 1000, show: false,
    backgroundColor: '#f5f7fb',
    webPreferences: { contextIsolation: true, sandbox: true }
  });
  const page = win.webContents;
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, passed: Boolean(ok), detail });
    if (!ok) throw new Error(`Check failed: ${name}${detail ? ` (${detail})` : ''}`);
  };
  const load = async (screen, query = {}) => {
    await win.loadFile(htmlPath, { query: { screen, ...query } });
    await wait(180);
    return page.executeJavaScript('({ screen: window.preview.state.screen, width: document.documentElement.clientWidth, height: document.documentElement.clientHeight, title: document.title })');
  };
  const capture = async name => {
    const image = await page.capturePage();
    await fs.writeFile(path.join(outputDir, `${name}.png`), image.toPNG());
  };
  try {
    let info = await load('map');
    check('module map renders', info.screen === 'map', JSON.stringify(info));
    await capture('01-module-map');

    info = await load('chat');
    check('chat planner renders', info.screen === 'chat', JSON.stringify(info));
    check('batch creation is a primary nav item', await page.executeJavaScript("[...document.querySelectorAll('.nav-label')].some(n=>n.textContent==='批量创作')"));
    await capture('02-chat-planner');

    info = await load('document');
    check('instruction document renders all 12 items', await page.executeJavaScript("window.preview.items.length===12 && document.querySelectorAll('.doc-card').length===4"));
    await capture('03-instruction-document');

    info = await load('generate', { demo: 'running' });
    check('batch progress demo loads', await page.executeJavaScript("window.preview.state.completed===2 && window.preview.state.running===true"));
    await capture('04-batch-generation');

    await load('document');
    await page.executeJavaScript("document.querySelector('[data-edit]').click()");
    await wait(80);
    check('prompt editor opens', await page.executeJavaScript("!!document.querySelector('#edit-prompt')"));
    await page.executeJavaScript("document.querySelector('#edit-prompt').value += ' 自动化检查'; document.querySelector('#modal-submit').click()");
    check('editing bumps version and invalidates confirmation', await page.executeJavaScript("window.preview.state.version===2 && window.preview.state.confirmed===false"));
    await page.executeJavaScript("document.querySelector('[data-action=confirm-plan]').click()");
    check('confirm routes to generation settings', await page.executeJavaScript("window.preview.state.confirmed===true && window.preview.state.screen==='generate'"));
    await page.executeJavaScript("document.querySelector('[data-action=directory]').click()");
    await wait(80);
    await page.executeJavaScript("document.querySelector('#directory-input').value='D:\\\\Preview'; document.querySelector('#modal-submit').click()");
    check('output folder can be configured', await page.executeJavaScript("window.preview.state.directory==='D:\\\\Preview'"));
    await page.executeJavaScript("document.querySelector('[data-action=start]').click()");
    await wait(1750);
    check('batch execution advances item progress', await page.executeJavaScript("window.preview.state.completed===1"));
    await page.executeJavaScript("document.querySelector('[data-action=pause]').click()");
    await wait(1800);
    check('pause request stops simulated execution', await page.executeJavaScript("window.preview.state.running===false"));

    await fs.writeFile(path.join(root, 'verification.json'), JSON.stringify({ ok: true, checks }, null, 2), 'utf8');
    console.log(JSON.stringify({ ok: true, checks, screenshots: outputDir }, null, 2));
  } finally {
    win.destroy();
    app.quit();
  }
}

main().catch(error => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
  app.quit();
});
