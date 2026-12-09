const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createVault({ safeStorage, directory }) {
  const vaultDirectory = path.join(directory, 'credentials');
  fs.mkdirSync(vaultDirectory, { recursive: true });
  function available() {
    return safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend?.() !== 'basic_text');
  }
  function fileFor(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('无效供应商 ID。');
    return path.join(vaultDirectory, `${id}.enc`);
  }
  function assertAvailable() {
    if (!available()) throw new Error('系统安全存储不可用，无法保存或读取 API 密钥。');
  }
  return {
    available,
    has(id) { return fs.existsSync(fileFor(id)); },
    set(id, key) {
      assertAvailable();
      if (typeof key !== 'string' || !key.trim() || key.length > 8192 || /[\r\n]/.test(key)) throw new Error('API 密钥格式无效。');
      const file = fileFor(id);
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, safeStorage.encryptString(key.trim()), { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
      } catch {
        throw new Error('API 密钥安全保存失败。');
      } finally { fs.rmSync(temporary, { force: true }); }
    },
    withKeyUpdate(id, key, operation) {
      const file = fileFor(id);
      const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
      this.set(id, key);
      try {
        const result = operation();
        if (result && typeof result.then === 'function') throw new Error('密钥与配置保存必须同步完成。');
        return result;
      } catch (error) {
        const temporary = `${file}.${crypto.randomUUID()}.rollback`;
        try {
          if (previous === null) fs.rmSync(file, { force: true });
          else { fs.writeFileSync(temporary, previous, { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, file); }
        } catch { throw Object.assign(new Error('配置保存失败且密钥恢复失败，请重新填写密钥后重试。'), { safe: true }); }
        finally { fs.rmSync(temporary, { force: true }); }
        throw error;
      }
    },
    get(id) {
      assertAvailable();
      const file = fileFor(id);
      if (!fs.existsSync(file)) return null;
      try { return safeStorage.decryptString(fs.readFileSync(file)); }
      catch { throw new Error('无法解密此供应商的密钥，请重新填写。'); }
    },
    delete(id) { fs.rmSync(fileFor(id), { force: true }); },
  };
}

module.exports = { createVault };
