'use strict';
/** 本地集成测试：启动服务（临时 JSON 数据），用 fetch 验证核心流程。运行：npm test */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 34567;
const DATA = path.join(os.tmpdir(), 'klq-test-' + Date.now() + '.json');
const BASE = `http://127.0.0.1:${PORT}`;
let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✅', name); }
  else { fail++; console.log('  ❌', name, extra); }
}
async function api(token, p, opts = {}) {
  const r = await fetch(BASE + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', 'x-device-token': token }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const tok = n => `test-token-${n}-0123456789abcdef`;

(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: { ...process.env, PORT: String(PORT), DATA_FILE: DATA, DATABASE_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    // 等待启动
    for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/healthz'); if (r.ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }

    console.log('建卡与校验');
    let r = await api(tok('a'), '/api/profile', { method: 'POST', body: { nickname: '小明', city: '喀什', tags: ['篮球', '游戏'], intro: '周末打球缺队友', wechat: 'xiaoming_2026' } });
    check('A 建卡成功', r.status === 200 && r.data.profile.nickname === '小明', JSON.stringify(r.data));
    const aId = r.data.profile.id;
    r = await api(tok('b'), '/api/profile', { method: 'POST', body: { nickname: '小红', city: '喀什', tags: ['篮球', '音乐'], intro: '喜欢篮球和唱歌', wechat: 'xiaohong_2026' } });
    check('B 建卡成功', r.status === 200);
    const bId = r.data.profile.id;
    r = await api(tok('c'), '/api/profile', { method: 'POST', body: { nickname: '广告哥', city: '北京', tags: ['游戏'], intro: '加我微信 abc12345 赚钱', wechat: 'adguy_2026' } });
    check('介绍含联系方式被拒绝', r.status === 400, JSON.stringify(r.data));
    r = await api(tok('c'), '/api/profile', { method: 'POST', body: { nickname: '小刚', city: '北京', tags: ['游戏'], intro: '一起开黑', wechat: 'xiaogang_2026' } });
    check('C 建卡成功', r.status === 200);
    const cId = r.data.profile.id;

    console.log('发现页与微信号隐藏');
    r = await api(tok('a'), '/api/discover?city=' + encodeURIComponent('喀什'));
    check('同城筛选只出喀什的 B', r.data.cards.length === 1 && r.data.cards[0].id === bId, JSON.stringify(r.data.cards));
    check('发现页不显示微信号', !('wechat' in r.data.cards[0]));
    r = await api(tok('a'), '/api/discover?tag=' + encodeURIComponent('游戏'));
    check('兴趣筛选出 C', r.data.cards.some(c => c.id === cId));

    console.log('单方面喜欢不显示，互选才显示');
    r = await api(tok('a'), '/api/like', { method: 'POST', body: { targetId: bId } });
    check('A 点想认识 B：未匹配且无微信号', r.data.matched === false && r.data.wechat === null, JSON.stringify(r.data));
    r = await api(tok('b'), '/api/incoming');
    check('B 的「想认识你」里有 A 且无微信号', r.data.cards.length === 1 && !('wechat' in r.data.cards[0]));
    r = await api(tok('a'), '/api/matches');
    check('A 已匹配列表为空', r.data.cards.length === 0);
    r = await api(tok('b'), '/api/like', { method: 'POST', body: { targetId: aId } });
    check('B 回点：匹配成功并显示 A 微信号', r.data.matched === true && r.data.wechat === 'xiaoming_2026', JSON.stringify(r.data));
    r = await api(tok('a'), '/api/matches');
    check('A 已匹配列表有 B 及微信号', r.data.cards.length === 1 && r.data.cards[0].wechat === 'xiaohong_2026');

    console.log('世界频道过滤');
    r = await api(tok('a'), '/api/world', { method: 'POST', body: { text: '大家好，周末有人打篮球吗？' } });
    check('正常评论可发布', r.status === 200, JSON.stringify(r.data));
    for (const [label, text] of [['手机号', '打我电话 13812345678'], ['网址', '看这个 www.example.com'], ['微信号', '加微信 xiaoming2026'], ['脏话', '你个傻逼'], ['广告', '兼职赚钱日赚三百']]) {
      r = await api(tok('a'), '/api/world', { method: 'POST', body: { text } });
      check(`世界频道拦截${label}`, r.status === 400, JSON.stringify(r.data));
    }
    r = await api(tok('b'), '/api/world');
    check('世界频道只显示通过的评论', r.data.messages.length === 1);

    console.log('举报下架（3 人）');
    // 再建 D、E，和 A 一起举报 C
    await api(tok('d'), '/api/profile', { method: 'POST', body: { nickname: '小丽', city: '上海', tags: ['音乐'], intro: '爱唱歌', wechat: 'xiaoli_2026' } });
    await api(tok('e'), '/api/profile', { method: 'POST', body: { nickname: '小强', city: '上海', tags: ['健身'], intro: '爱健身', wechat: 'xiaoqiang_2026' } });
    await api(tok('a'), '/api/report', { method: 'POST', body: { targetId: cId } });
    await api(tok('d'), '/api/report', { method: 'POST', body: { targetId: cId } });
    r = await api(tok('e'), '/api/report', { method: 'POST', body: { targetId: cId } });
    check('第 3 人举报后自动下架', r.data.takenDown === true, JSON.stringify(r.data));
    r = await api(tok('a'), '/api/discover');
    check('被下架的 C 不再出现在发现页', !r.data.cards.some(c => c.id === cId));

    console.log('拉黑与下架/删除');
    r = await api(tok('d'), '/api/block', { method: 'POST', body: { targetId: bId } });
    check('拉黑成功', r.status === 200);
    r = await api(tok('d'), '/api/discover');
    check('拉黑后发现页看不到对方', !r.data.cards.some(c => c.id === bId));
    r = await api(tok('e'), '/api/profile/takedown', { method: 'POST', body: {} });
    check('下架自己的卡', r.status === 200);
    r = await api(tok('e'), '/api/profile', { method: 'DELETE' });
    check('删除自己的卡', r.status === 200);
    r = await api(tok('e'), '/api/me');
    check('删除后无卡', r.data.profile === null);

    console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch {}
  }
})();
