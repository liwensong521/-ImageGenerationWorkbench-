const fs = require('node:fs');
const path = require('node:path');

// A linked worktree's parent can still be inside the restricted repository.
// Read Git's on-disk links so packaging does not need a Git executable.
function packageLayout(sourceRoot, releaseName) {
  let repository = path.resolve(sourceRoot);
  const marker = path.join(repository, '.git');
  if (fs.existsSync(marker) && fs.statSync(marker).isFile()) {
    const link = /^gitdir: (.+)$/m.exec(fs.readFileSync(marker, 'utf8'));
    if (!link) throw new Error('无法识别 worktree 的 .git 路径。');
    const gitdir = path.resolve(repository, link[1].trim());
    const commonFile = path.join(gitdir, 'commondir');
    if (fs.existsSync(commonFile)) {
      const common = fs.readFileSync(commonFile, 'utf8').trim();
      if (!common) throw new Error('worktree 的 Git 公共目录为空。');
      repository = path.dirname(path.resolve(gitdir, common));
    }
  }
  return {
    target: path.join(repository, 'ImagineWorkbench-builds', releaseName),
    stagingParent: path.dirname(repository),
  };
}

module.exports = { packageLayout };
