const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
let checked = 0;
function check(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) check(file);
    else if (/\.(cjs|js)$/.test(entry.name)) {
      new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file });
      checked++;
    }
  }
}
for (const directory of ['app', 'core', 'tests', 'scripts']) check(path.join(root, directory));
console.log(`Desktop JavaScript syntax PASS (${checked} files).`);
