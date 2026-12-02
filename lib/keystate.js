'use strict';
// 共享的密钥失效状态：问答与文档生成都依赖它判断是否走本地降级，
// 避免每次生成都去打一次必然失败的网络请求。
let keyInvalid = false;
module.exports = {
  get: () => keyInvalid,
  set: (v) => { keyInvalid = !!v; },
};
