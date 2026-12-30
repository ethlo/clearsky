// Chats' VMs outlive Clearsky: a restart leaves them (and their background jobs) running, and the
// next Clearsky picks them up again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChatVm, keptVms, adoptedProcess, qemuAlive, guestfwd, vmArgs, loginForwarder, jobStart, jobFollow, jobEnd, reapOrphans } from '../lib/vm.mjs';
import { Jobs } from '../lib/jobs.mjs';

const tmp = (p = 'vmkeep-') => mkdtempSync(join(tmpdir(), p));
const sh = (cmd) => new Promise((done) => execFile('bash', ['-c', cmd], (e, out) => done(String(out))));
// (The VM's own timers don't keep Clearsky up: a test waiting on them holds the loop itself.)
const holding = async (fn) => { const t = setInterval(() => {}, 1000); try { return await fn(); } finally { clearInterval(t); } };
const until = async (f, ms = 5000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) assert.fail('timed out'); await new Promise((r) => setTimeout(r, 20)); } };

test('the VM\'s proxy address goes to a socket file that keeps its name (a port would change with each Clearsky)', () => {
  assert.equal(guestfwd({ host: '10.0.2.100', port: 3128 }, 4567), 'tcp:10.0.2.100:3128-cmd:socat - TCP:127.0.0.1:4567');
  assert.equal(guestfwd({ host: '10.0.2.100', port: 3128 }, '/h/.cache/clearsky/vm/chat-ab.proxy'), "tcp:10.0.2.100:3128-cmd:socat - UNIX-CONNECT:'/h/.cache/clearsky/vm/chat-ab.proxy'");
  assert.equal(guestfwd({ host: '10.0.2.100', port: 3128 }, '/h/a,b.proxy'), "tcp:10.0.2.100:3128-cmd:socat - UNIX-CONNECT:'/h/a,,b.proxy'");
  const a = vmArgs({ disk: 'd', serial: 's', sshPort: 2222, proxyPort: '/v/chat-x.proxy', qmp: 'q', shares: [] });
  assert.ok(a.some((x) => x.includes("guestfwd=tcp:10.0.2.100:3128-cmd:socat - UNIX-CONNECT:'/v/chat-x.proxy'")));
});

test('the proxy socket answers with whatever srt proxy runs now, and refuses while none does (the fence holds)', async () => {
  const dir = tmp(), seen = [];
  const up = createServer((s) => s.on('data', (d) => { seen.push(String(d)); s.end('HTTP/1.1 200 OK\r\n\r\nhi'); }));
  await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
  let now = null;
  const path = join(dir, 'chat-x.proxy');
  writeFileSync(path, 'left by the Clearsky before');
  const fwd = await loginForwarder(() => now, { path });
  const ask = () => new Promise((ok) => {
    const c = connect(path, () => c.write('GET http://example.org/ HTTP/1.1\r\nHost: example.org\r\n\r\n'));
    let out = ''; c.on('data', (d) => { out += d; }); c.on('close', () => ok(out)); c.on('error', () => ok('refused'));
  });
  assert.equal(await ask(), '', 'no proxy yet: closed, nothing sent anywhere');
  now = { port: up.address().port, url: 'http://srt:t0k@' };
  assert.match(await ask(), /200 OK[\s\S]*hi/);
  assert.match(seen.join(''), new RegExp(`Proxy-Authorization: Basic ${Buffer.from('srt:t0k').toString('base64')}`));
  fwd.close(); up.close();
});

test('a background job in the VM runs detached: followed from any byte, its exit code kept, a stop leaves no code', async () => {
  const dir = join(tmp(), 'jobs');
  const sid = (await sh(jobStart({ id: 'j1', cmd: 'echo hi; sleep 0.3; echo bye; exit 3', dir }))).trim();
  assert.match(sid, /^\d+$/);
  assert.equal(await sh(jobFollow({ id: 'j1', sid, dir })), 'hi\nbye\n', 'follows until it ends');
  assert.equal((await sh(jobEnd({ id: 'j1', sid, dir }))).trim(), '3');
  // A new Clearsky carries on where its log ended.
  assert.equal(await sh(jobFollow({ id: 'j1', sid, offset: 3, dir })), 'bye\n');
  // The ssh that started it going away doesn't end it (its own session).
  const s2 = (await sh(jobStart({ id: 'j2', cmd: 'sleep 30', dir }))).trim();
  assert.equal((await sh(jobEnd({ id: 'j2', sid: s2, dir }))).trim(), 'running');
  await sh(`pkill -TERM -s ${s2}`);
  await until(async () => (await sh(jobEnd({ id: 'j2', sid: s2, dir }))).trim() === 'gone');
  assert.throws(() => jobStart({ id: 'j; rm -rf /', cmd: 'true', dir }), /bad job id/);
});

test('VMs left running are found by their saved state; files of VMs that are gone go', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'chat-aa.json'), JSON.stringify({ id: 'aa', chat: 'c1', pid: 11 }));
  writeFileSync(join(dir, 'chat-bb.json'), JSON.stringify({ id: 'bb', chat: 'c2', pid: 12 }));
  writeFileSync(join(dir, 'chat-cc.json'), '{half');
  writeFileSync(join(dir, 'chat-dd.json'), JSON.stringify({ id: 'other', chat: 'c3', pid: 11 }));
  const alive = (pid, disk) => pid === 11 && disk.endsWith('chat-aa.qcow2');
  assert.deepEqual(keptVms(dir, { alive }).map((s) => s.id), ['aa']);
  assert.ok(existsSync(join(dir, 'chat-aa.json')));
  for (const f of ['bb', 'cc', 'dd']) assert.ok(!existsSync(join(dir, `chat-${f}.json`)));
  // And they aren't stopped as orphans.
  const proc = tmp('cs-proc-');
  mkdirSync(join(proc, '11')); writeFileSync(join(proc, '11', 'cmdline'), `qemu-system-x86_64\0-drive\0file=${dir}/chat-aa.qcow2\0`);
  const killed = [];
  assert.deepEqual(reapOrphans(dir, { proc, kill: (p) => killed.push(p), self: new Set(), keep: [11] }), []);
  assert.ok(qemuAlive(11, `${dir}/chat-aa.qcow2`, { proc }));
  assert.ok(!qemuAlive(11, `${dir}/chat-zz.qcow2`, { proc }));
});

test('a QEMU picked up again is stopped like a child, and its end noticed', () => holding(async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  let up = true;
  const p = adoptedProcess(child.pid, 'x', { alive: () => up, every: 20 });
  const ended = new Promise((r) => p.once('exit', r));
  assert.equal(p.kill('SIGTERM'), true);
  up = false;
  await ended;
}));

test('a VM saves what the next Clearsky needs, and is picked up with its folders, events and containers', () => holding(async () => {
  const dir = tmp(), image = { dir, registry: join(dir, 'registry') };
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const vm = new ChatVm({ id: 'ab12', chat: 'chat-1', cwd: '/w/repo', image, proxy: { port: 1, url: 'http://srt:s3cr3t@' } });
  Object.assign(vm, { state: 'running', qemu: { pid: child.pid }, sshPort: 40222, startedAt: 1700000000000, copy: true, size: { cpus: 4, memMb: 8192 }, diskGb: 30 });
  vm.folders.set('/w/repo', { copiedAt: 123, active: 1 });
  vm.event('Docker ready');
  vm.save();
  const s = JSON.parse(readFileSync(join(dir, 'chat-ab12.json'), 'utf8'));
  assert.equal(s.pid, child.pid);
  assert.equal(s.chat, 'chat-1');
  assert.ok(!JSON.stringify(s).includes('s3cr3t'), 'no proxy login on disk');
  const [kept] = keptVms(dir, { alive: (pid) => pid === child.pid });
  const again = ChatVm.adopt(kept, { image, proxySource: async () => null, watch: false });
  await again.ready;
  assert.equal(again.state, 'running');
  assert.equal(again.chat, 'chat-1');
  assert.equal(again.sshPort, 40222);
  assert.deepEqual([...again.folders], [['/w/repo', { copiedAt: 123, active: 0 }]]);
  assert.ok(again.events.some((e) => e.text === 'Docker ready'));
  assert.ok(again.events.at(-1).text.startsWith('Picked up again'));
  assert.ok(existsSync(join(dir, 'chat-ab12.proxy')), 'its proxy socket answered again');
  // It holds nothing yet: it could give its place up. With a container, it keeps it.
  assert.equal(again.holdsData(), false);
  again.containers = [{ name: 'db' }];
  assert.equal(again.holdsData(), true);
  // Stopped on purpose: QEMU ends and its files go, so no Clearsky picks it up again.
  again.stop();
  await until(() => child.exitCode != null || child.signalCode != null);
  assert.ok(!existsSync(join(dir, 'chat-ab12.json')));
  assert.ok(!existsSync(join(dir, 'chat-ab12.proxy')));
}));

test('a job a restart found still running in its VM is followed again, its log carrying on', async () => {
  const dir = tmp(), ended = [];
  const log = join(dir, 'j1.log');
  writeFileSync(log, 'before\n');
  writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ jobs: [
    { id: 'j1', chat: 'c', where: 'vm', argv: ['x'], state: 'running', startedAt: new Date().toISOString(), log, told: false, vm: { vm: 'ab', sid: 5, base: 0 } },
    { id: 'j2', chat: 'c', where: 'sandbox', argv: ['y'], state: 'running', startedAt: new Date().toISOString(), log: join(dir, 'j2.log'), told: false },
  ] }));
  const jobs = new Jobs({ file: join(dir, 'jobs.json'), logDir: dir, run: () => 1, onEnd: (j) => ended.push(j.id),
    resume: (j) => (j.vm ? async (out) => { out('after\n'); return 0; } : null) });
  const owed = jobs.load();
  assert.deepEqual(owed.map((j) => j.id), ['j2'], 'only the sandbox job was cut short');
  assert.equal(jobs.get('j2').state, 'interrupted');
  await until(() => ended.includes('j1'));
  assert.equal(jobs.get('j1').state, 'done');
  await until(() => readFileSync(log, 'utf8') === 'before\nafter\n');
});
