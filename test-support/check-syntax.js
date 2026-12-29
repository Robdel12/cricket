import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';

// Node treats arguments after the first filename as arguments to that script.
let files = globSync([
  '{bin,src,test,test-support,examples,fixtures,integration}/**/*.js',
  'site/*.js',
  'site/{scripts,src,tests}/**/*.js'
], { exclude: ['**/node_modules/**'] });

for (let file of files)
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });

console.log(`Checked ${files.length} JavaScript files.`);
