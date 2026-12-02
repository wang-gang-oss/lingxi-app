'use strict';
const assert = require('assert');
const c = require('../lib/changelog');

let pass = 0;
function ok(cond, msg) { assert.ok(cond, msg); pass++; }

const pkgVersion = require('../package.json').version;
const all = c.all();
ok(all.current === pkgVersion, '当前版本来自 package.json');
ok(all.versions.length >= 4, '有多条历史版本');
ok(all.versions[0].version === pkgVersion, '新版本排最前');
ok(all.versions.every((v) => Array.isArray(v.items) && v.items.length), '每条都有内容');
ok(c.ofCurrent().version === pkgVersion, 'ofCurrent 返回当前版本');

// seen 读写：写进去再读出来一致
const old = c.getSeen();
c.setSeen(pkgVersion);
ok(c.getSeen() === pkgVersion, 'setSeen/getSeen 一致');
c.setSeen(old); // 还原现场

console.log(`changelog: ${pass} assertions passed`);
