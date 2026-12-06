// dist/ 를 gh-pages 브랜치 하나짜리 커밋으로 만들어 origin 에 올린다
import { execSync } from 'node:child_process';
import { mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const remote = execSync('git remote get-url origin').toString().trim();
const dir = mkdtempSync(join(tmpdir(), 'conti-deploy-'));
cpSync('dist', dir, { recursive: true });
writeFileSync(join(dir, '.nojekyll'), '');
const run = (c) => execSync(c, { cwd: dir, stdio: 'inherit' });
run('git init -q -b gh-pages');
run('git add -A');
run('git commit -q -m "deploy"');
run(`git push -f "${remote}" gh-pages`);
rmSync(dir, { recursive: true, force: true });
console.log('배포 완료');
