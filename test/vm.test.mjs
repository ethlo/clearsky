import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as netListen, connect as netDial } from 'node:net';
import { vmSupport, mavenSettings, javaEnv, cloudConfig, vmArgs, pullFailure, VM_DOMAINS, VM_NO_PROXY, dockerClient, FIREWALL, VmImage, ChatVm, reapOrphans, cpuSample, cpuBusy, vmsLoad, vmSize, VM_DEFAULT, loginForwarder, loginHead, folderSync, applyDeletions, mavenCacheSync, vmExitText, hostContainers, registryLoginHint, listeningPorts, forwardTarget, speaksTls, validHostname, loopbackName, pullRefs, refusedRefs, imageNamed, imageRefs, registryLogins } from '../lib/vm.mjs';
import * as vmMod from '../lib/vm.mjs';
import { registryWrite, githubFilter } from '../lib/github-gate.mjs';
import { srtSettings } from '../lib/sandbox.mjs';
import { needs, serveBroker } from '../lib/broker.mjs';

test('whether this machine can run the VM, and why not', () => {
  assert.match(vmSupport({ platform: 'darwin' }).why, /Linux/);
  assert.match(vmSupport({ platform: 'linux', exists: () => false }).why, /kvm/);
  assert.match(vmSupport({ platform: 'linux', exists: () => true, has: (b) => b !== 'socat' }).why, /socat/);
  assert.deepEqual(vmSupport({ platform: 'linux', exists: () => true, has: () => true }), { ok: true });
});

test('the VM reaches Docker Hub (with its CDN) and Maven Central through the proxy', () => {
  for (const h of ['registry-1.docker.io', 'production.cloudfront.docker.com', '*.cloudflare.docker.com', 'ghcr.io', 'mcr.microsoft.com', 'quay.io', 'repo.maven.apache.org']) assert.ok(VM_DOMAINS.includes(h), h);
  const s = mavenSettings({ port: 1, url: 'http://srt:tok3n@' });
  assert.match(s, /<host>10\.0\.2\.100<\/host><port>3128<\/port><username>srt<\/username><password>tok3n<\/password>/);
  assert.doesNotMatch(mavenSettings({ port: 1, url: 'http://' }), /username/);
});

test('docker build steps and containers in the VM get the proxy; private addresses stay off it', () => {
  const c = dockerClient('http://10.0.2.100:3128').proxies.default;
  assert.equal(c.httpProxy, 'http://10.0.2.100:3128');
  assert.equal(c.httpsProxy, 'http://10.0.2.100:3128');
  for (const h of ['localhost', '127.0.0.1', '172.16.0.0/12', 'host.testcontainers.internal']) assert.ok(c.noProxy.split(',').includes(h), h);
  assert.equal(c.noProxy, VM_NO_PROXY);
  // The package repositories Dockerfiles commonly use are on the list; anything else asks.
  for (const h of ['deb.debian.org', 'dl-cdn.alpinelinux.org', 'download.docker.com']) assert.ok(VM_DOMAINS.includes(h), h);
  assert.ok(!VM_DOMAINS.some((d) => d === '*' || d.startsWith('*.amazonaws')), 'no blanket hosts');
});

test('the VM refuses what skips the proxy at once, for itself and its containers, and nothing inside', () => {
  for (const chain of ['OUTPUT', 'DOCKER-USER']) assert.match(FIREWALL, new RegExp(`iptables -I ${chain} 1 -o "\\$up" ! -d 10\\.0\\.2\\.0/24 -j REJECT`));
  // Only the way out (QEMU's network card), so containers still reach each other.
  assert.ok(!/iptables -I \S+ 1 (?!-o)/.test(FIREWALL));
  assert.match(FIREWALL, /ip6tables -I DOCKER-USER 1 -o "\$up" -j REJECT/);
});

test('the prepared image: our keys, Docker and Maven via the proxy, nothing left that slows a boot', () => {
  const c = cloudConfig({ key: 'ssh-ed25519 AAAA you\n', hostKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n', hostPub: 'ssh-ed25519 BBBB host\n', proxy: 'http://srt:t@10.0.2.100:3128' });
  assert.match(c, /^#cloud-config\n/);
  assert.match(c, /ed25519_private: \|\n    -----BEGIN OPENSSH PRIVATE KEY-----\n    abc\n/);
  assert.match(c, /http_proxy: http:\/\/srt:t@10\.0\.2\.100:3128/);
  assert.match(c, /packages: \[docker\.io, docker-compose-v2, docker-buildx, maven, rsync\]/);
  assert.match(cloudConfig({ key: 'k', hostKey: 'h', hostPub: 'p', proxy: 'x', uid: 1234 }), /    uid: 1234\n/);
  for (const s of ['PerSourcePenalties no', 'systemctl disable docker.service docker.socket', 'snapd.seeded.service', 'systemd-networkd-wait-online', 'rm -f /etc/apt/apt.conf.d/90cloud-init-aptproxy', 'cloud-init clean --logs', 'cloud-init.disabled']) assert.ok(c.includes(s), s);
});

test('a command runs with your JDK only when it is one the VM has', () => {
  assert.equal(javaEnv('/usr/lib/jvm/java-25-openjdk-amd64'), " JAVA_HOME='/usr/lib/jvm/java-25-openjdk-amd64' PATH='/usr/lib/jvm/java-25-openjdk-amd64/bin':\"$PATH\"");
  assert.equal(javaEnv('/home/alex/.sdkman/candidates/java/21'), '');
  assert.equal(javaEnv('/usr/lib/jvm/x; rm -rf /'), '');
  assert.equal(javaEnv(null), '');
});

test('a chat\'s VM keeps a log and a view of what runs in it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vm-'));
  writeFileSync(join(dir, 'chat-dead.qcow2'), ''); // left by a Clearsky that crashed
  const image = new VmImage({ dir });
  assert.ok(!existsSync(join(dir, 'chat-dead.qcow2')));
  assert.equal(image.ready(), false);
  const vm = new ChatVm({ id: 'abc', cwd: '/work/repo', image, proxy: { port: 1, url: 'http://' }, hosts: ['repo1.maven.org'] });
  const seen = [];
  vm.onEvent = (e) => seen.push(e.text);
  for (let i = 0; i < 305; i++) vm.event(`e${i}`);
  assert.equal(vm.events.length, 300);
  assert.equal(vm.events[0].text, 'e5');
  assert.equal(seen.length, 305);
  const priv = new ChatVm({ id: 'p', cwd: '/w', image, proxy: { port: 1, url: 'http://srt:s3cr3t@' } });
  priv.event('$ curl -x http://srt:s3cr3t@10.0.2.100:3128 https://x; echo s3cr3t; git clone https://a:b@github.com/x');
  assert.equal(priv.events[0].text, '$ curl -x http://…@10.0.2.100:3128 https://x; echo …; git clone https://…@github.com/x');
  const v = vm.view();
  assert.equal(v.state, 'off');
  assert.deepEqual(v.network.hosts, ['repo1.maven.org']);
  assert.equal(v.events.length, 150);
  assert.equal(v.shares[0], '/work/repo');
  assert.ok(vm.ssh('true').includes('StrictHostKeyChecking=yes'));
});

test('`vm <command>` runs without asking, and its output comes as it is written', async () => {
  assert.equal(needs('vm', ['./mvnw', 'verify']), 'run');
  assert.equal(needs('vm', []), 'no');
  const dir = mkdtempSync(join(tmpdir(), 'broker-vm-'));
  const path = join(dir, 's', 'broker.sock');
  const work = join(dir, 'work'); mkdirSync(work);
  const calls = [];
  const vm = async ({ key, argv, cwd, java }, out, err) => {
    calls.push([key, argv.join(' '), cwd, java]);
    out('first\n'); await new Promise((r) => setTimeout(r, 20)); err('warn\n'); out('ünïcode\n');
    return 3;
  };
  const server = serveBroker({ path, vm, where: (key) => (key === 'k1' ? [work] : null), ask: async () => { throw new Error('should not ask'); } });
  await new Promise((r) => server.once('listening', r));
  const bin = fileURLToPath(new URL('../scripts/sandbox-bin/vm', import.meta.url));
  const go = (env = {}) => new Promise((r) => execFile(process.execPath, [bin, './mvnw', 'verify'],
    { cwd: work, env: { ...process.env, CLEARSKY_BROKER_SOCKET: path, CLEARSKY_BROKER_KEY: 'k1', JAVA_HOME: '/usr/lib/jvm/java-21', ...env } }, (e, o, er) => r({ code: e ? e.code : 0, out: o, err: er })));
  try {
    const r = await go();
    assert.equal(r.code, 3);
    assert.equal(r.out, 'first\nünïcode\n');
    assert.equal(r.err, 'warn\n');
    assert.deepEqual(calls, [['k1', './mvnw verify', work, '/usr/lib/jvm/java-21']]);
    const closed = await go({ CLEARSKY_BROKER_KEY: 'gone' });
    assert.equal(closed.code, 1);
    assert.match(closed.err, /closed/);
  } finally { server.close(); }
  const none = serveBroker({ path, where: () => [work] });
  await new Promise((r) => none.once('listening', r));
  try {
    const r = await new Promise((done) => execFile(process.execPath, [bin, 'true'], { cwd: work, env: { ...process.env, CLEARSKY_BROKER_SOCKET: path, CLEARSKY_BROKER_KEY: 'k1' } }, (e, o, er) => done({ code: e ? e.code : 0, err: er })));
    assert.equal(r.code, 1);
    assert.match(r.err, /outside/);
  } finally { none.close(); }
});

test('an `outside` card can send the command to the chat\'s VM instead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-vm2-'));
  const path = join(dir, 's', 'broker.sock');
  const work = join(dir, 'work'); mkdirSync(work);
  const asked = [], ran = [];
  const server = serveBroker({ path, where: () => [work], vm: async ({ argv }, out) => { ran.push(argv.join(' ')); out('in vm\n'); return 0; },
    ask: async (q) => { asked.push(q.vm); return 'vm'; }, run: () => { throw new Error('should not run outside'); } });
  await new Promise((r) => server.once('listening', r));
  const bin = fileURLToPath(new URL('../scripts/sandbox-bin/outside', import.meta.url));
  try {
    const r = await new Promise((done) => execFile(process.execPath, [bin, './mvnw', 'test'], { cwd: work, env: { ...process.env, CLEARSKY_BROKER_SOCKET: path, CLEARSKY_BROKER_KEY: 'k1' } }, (e, o) => done({ code: e ? e.code : 0, out: o })));
    assert.deepEqual([r.code, r.out, asked, ran], [0, 'in vm\n', [true], ['./mvnw test']]);
  } finally { server.close(); }
});

test('a VM resumes from its snapshot only on the same devices: every share is always there', () => {
  const shares = [{ tag: 'work', ro: false, path: '/w' }, { tag: 'jvm', ro: true, path: '/empty' }];
  const a = vmArgs({ disk: 'd', serial: 's', sshPort: 2222, proxyPort: 3128, qmp: 'q', shares });
  assert.ok(a.includes('local,path=/w,mount_tag=work,security_model=none'));
  assert.ok(a.includes('local,path=/empty,mount_tag=jvm,security_model=none,readonly=on'));
  assert.ok(a.some((x) => x.startsWith('user,id=n0,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22,guestfwd=tcp:10.0.2.100:3128-cmd:socat - TCP:127.0.0.1:3128')));
  assert.deepEqual(a.slice(-2), ['-qmp', 'unix:q,server=on,wait=off']);
});

test('a failed pull is spotted in dockerd\'s log', () => {
  assert.equal(pullFailure('level=error msg="Handler for POST /v1.44/images/create returned error: Get \\"https://registry.example.com/v2/\\": Forbidden"'),
    'Get "https://registry.example.com/v2/": Forbidden');
  assert.equal(pullFailure('level=info msg="Loading containers: done."'), null);
  assert.equal(pullFailure('time="x" level=info msg="fetch failed" error="pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed" host=registry-1.docker.io'),
    'pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed');
  assert.equal(pullFailure('level=info msg="fetch failed" error="read tcp: connection reset by peer" host=registry-1.docker.io'), null);
});

test('Docker Hub is read only: pulls go through, pushes and push logins are refused', async () => {
  const r = (m, url) => new Request(url, { method: m, ...(m !== 'GET' && { body: '' }) });
  assert.equal(registryWrite(r('GET', 'https://registry-1.docker.io/v2/library/mysql/manifests/8.4')), null);
  assert.equal(registryWrite(r('GET', 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/mysql:pull')), null);
  assert.ok(registryWrite(r('GET', 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:evil/x:push,pull')));
  assert.ok(registryWrite(r('POST', 'https://registry-1.docker.io/v2/evil/x/blobs/uploads/')));
  assert.ok(registryWrite(r('PUT', 'https://registry-1.docker.io/v2/evil/x/manifests/latest')));
  assert.equal(registryWrite(r('POST', 'https://example.org/x')), null);
  const f = githubFilter(async () => true);
  assert.equal((await f(r('PATCH', 'https://registry-1.docker.io/v2/evil/x/blobs/uploads/1'))).action, 'deny');
  const s = srtSettings({ cwd: '/w', home: '/h', domains: ['github.com'], ca: { cert: 'c', key: 'k' }, inspect: ['registry-1.docker.io'], exists: () => true });
  assert.ok(s.network.allowedDomains.includes('registry-1.docker.io'));
  assert.ok(!s.network.tlsTerminate.excludeDomains.includes('registry-1.docker.io'));
  assert.ok(s.network.tlsTerminate.excludeDomains.includes('github.com'));
});

test('vmSize: default, overrides, and kept within the machine', () => {
  const host = { cpus: 20, memMb: 63 * 1024 };
  assert.deepEqual(vmSize({}, host), { cpus: Math.min(20, VM_DEFAULT.cpus), memMb: VM_DEFAULT.memMb });
  assert.deepEqual(vmSize({ AGENT_VM_CPUS: '16', AGENT_VM_MEMORY_GB: '24' }, host), { cpus: 16, memMb: 24576 });
  assert.deepEqual(vmSize({ AGENT_VM_CPUS: '64', AGENT_VM_MEMORY_GB: '500' }, host), { cpus: 20, memMb: 31.5 * 1024 });
  assert.deepEqual(vmSize({ AGENT_VM_CPUS: '0', AGENT_VM_MEMORY_GB: '1' }, host).memMb, 2048);
  assert.equal(vmSize({ AGENT_VM_CPUS: '0' }, host).cpus, Math.min(20, VM_DEFAULT.cpus));
  assert.equal(vmSize({ AGENT_VM_MEMORY_GB: '6,5' }, host).memMb, 6656);
  assert.equal(vmSize({ AGENT_VM_CPUS: 'lots' }, host).cpus, Math.min(20, VM_DEFAULT.cpus));
});

test('the VM\'s proxy needs no login: Clearsky adds it on the way to srt\'s proxy', async () => {
  const { createServer, connect } = await import('node:net');
  assert.equal(loginHead('GET http://a/x HTTP/1.1\r\nHost: a\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic bad', 'dTpw'),
    'GET http://a/x HTTP/1.1\r\nProxy-Authorization: Basic dTpw\r\nConnection: close\r\nHost: a');
  assert.equal(loginHead('CONNECT a:443 HTTP/1.1\r\nHost: a:443', 'dTpw'), 'CONNECT a:443 HTTP/1.1\r\nProxy-Authorization: Basic dTpw\r\nHost: a:443');
  const seen = [];
  const up = createServer((s) => s.on('data', (d) => { seen.push(d.toString()); s.end('HTTP/1.1 200 OK\r\n\r\nhi'); }));
  await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
  const fwd = await loginForwarder({ url: 'http://u:p%40ss@', port: up.address().port });
  const got = await new Promise((ok) => {
    const c = connect(fwd.address().port, '127.0.0.1', () => c.write('GET http://example.org/ HTTP/1.1\r\nHost: example.org\r\n\r\n'));
    let out = ''; c.on('data', (d) => { out += d; }); c.on('close', () => ok(out));
  });
  assert.match(got, /200 OK[\s\S]*hi/);
  assert.match(seen.join(''), new RegExp(`Proxy-Authorization: Basic ${Buffer.from('u:p@ss').toString('base64')}`));
  fwd.close(); up.close();
});

test('VMs left running by a Clearsky that was killed are stopped; nothing else is', () => {
  const proc = mkdtempSync(join(tmpdir(), 'cs-proc-'));
  const ps = { 101: ['/usr/bin/qemu-system-x86_64', '-drive', 'if=virtio,file=/h/.cache/clearsky/vm/chat-ab12.qcow2'],
    102: ['qemu-system-x86_64', '-drive', 'file=/other/vm/disk.qcow2'],
    103: ['/usr/bin/node', '/h/.cache/clearsky/vm/chat-ab12.qcow2'],
    104: ['/usr/bin/qemu-system-x86_64', '-drive', 'file=/h/.cache/clearsky/vm/snapshot.qcow2'] };
  for (const [pid, args] of Object.entries(ps)) { mkdirSync(join(proc, pid)); writeFileSync(join(proc, pid, 'cmdline'), `${args.join('\0')}\0`); }
  mkdirSync(join(proc, 'self'));
  const killed = [];
  const out = reapOrphans('/h/.cache/clearsky/vm', { proc, kill: (pid, sig) => killed.push([pid, sig]), self: new Set([{ qemu: { pid: 104 } }]) });
  assert.deepEqual(out, [101], 'not another QEMU, not a non-QEMU process, not a VM this Clearsky runs');
  assert.deepEqual(killed, [[101, 'SIGKILL']]);
});

test('VM CPU use comes from two looks at the guest\'s /proc/stat', () => {
  const a = cpuSample('cpu  100 0 50 800 50 0 0 0 0 0');
  assert.deepEqual(a, { busy: 150, total: 1000 });
  const b = cpuSample('cpu  400 0 150 1100 50 0 0 0 0 0\n');
  assert.equal(cpuBusy(a, b), 57); // 400 of 700 jiffies busy
  assert.equal(cpuBusy(null, b), null);
  assert.equal(cpuBusy(b, a), null);
  assert.equal(cpuSample('nonsense'), null);
  assert.equal(cpuSample(''), null);
});

test('the VMs menu item\'s colour follows the busiest running VM', () => {
  const vm = (chat, cpuPct, memUsedMb, state = 'running') => ({ chat, title: chat, state, system: { cpuPct, memUsedMb, memTotalMb: 1000 } });
  assert.equal(vmsLoad([]), null);
  assert.equal(vmsLoad([vm('a', 99, 990, 'off')]), null); // waiting or stopped: plain
  assert.deepEqual(vmsLoad([vm('a', 20, 300)]), { pct: 30, what: 'memory', chat: 'a', title: 'a', level: 'ok' });
  assert.equal(vmsLoad([vm('a', 20, 300), vm('b', 75, 100)]).level, 'warm');
  assert.deepEqual(vmsLoad([vm('a', 95, 300), vm('b', 75, 100)]), { pct: 95, what: 'CPU', chat: 'a', title: 'a', level: 'hot' });
  assert.equal(vmsLoad([vm('a', 10, 900)]).level, 'hot'); // memory counts too
  assert.equal(vmsLoad([vm('a', null, 200)]).pct, 20); // no CPU figure on the first look
  assert.deepEqual(vmsLoad([{ chat: 'a', state: 'running', system: null }]), { pct: null, what: 'CPU', chat: 'a', title: null, level: 'ok' });
});

test('the chat\'s folder is copied into the VM and back: your folder is the truth, nothing newer here is overwritten or deleted', async (t) => {
  const s = folderSync({ cwd: '/w/repo/', ssh: 'ssh -p 1' });
  assert.deepEqual(s.in.slice(-2), ['/w/repo/', 'clearsky@127.0.0.1:/w/repo/']);
  assert.deepEqual(s.out.slice(-2), ['clearsky@127.0.0.1:/w/repo/', '/w/repo/']);
  assert.ok(!s.in.some((a) => a.includes('target')), 'target/ goes in like everything else');
  assert.ok(!s.out.includes('--delete') && s.deletions.includes('--dry-run'));
  const m = mavenCacheSync({ ssh: 'ssh', cache: '/c/m2' });
  assert.equal(m.in.at(-2), '/c/m2/'); assert.ok(m.in.at(-1).startsWith('clearsky@127.0.0.1:/') && m.in.at(-1).endsWith('/.m2/repository/'));
  assert.ok(m.out.includes('--ignore-existing'));
  // The sandbox's Maven writes the cache too: its failed-download marks never go into a VM.
  for (const dir of [m.in, m.out]) assert.ok(dir.includes('--exclude=*.lastUpdated') && dir.includes('--exclude=resolver-status.properties'));

  const has = await new Promise((ok) => execFile('rsync', ['--version'], (e) => ok(!e)));
  if (!has) { t.skip('no rsync here'); return; }
  // The same rsync arguments, with a local folder standing in for the VM's.
  const root = mkdtempSync(join(tmpdir(), 'vmsync-')), host = join(root, 'host'), vm = join(root, 'vm');
  const local = (argv) => argv.filter((a, i) => a !== '-e' && argv[i - 1] !== '-e').map((a) => a.replace('clearsky@127.0.0.1:/w/repo/', `${vm}/`).replace('/w/repo/', `${host}/`));
  const rsync = (argv) => new Promise((ok, fail) => execFile('rsync', local(argv), (e, o, er) => (e ? fail(new Error(er)) : ok(o))));
  const sync = folderSync({ cwd: '/w/repo', ssh: 'ssh' });
  const back = async (since) => { await rsync(sync.out); return applyDeletions({ cwd: host, listing: await rsync(sync.deletions), since }); };
  // The time the copy in starts (a file changed in that same millisecond counts as changed).
  const start = async () => { await new Promise((r) => setTimeout(r, 5)); return Date.now(); };
  const put = (f, text, at) => { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, text); if (at) utimesSync(f, at, at); };
  const old = new Date(Date.now() - 60_000);
  put(join(host, 'src/A.java'), 'a', old); put(join(host, '.git/HEAD'), 'ref', old); put(join(host, 'target/Old.class'), 'old', old); put(join(host, 'mod/target/x'), 'x', old);
  let since = await start();
  await rsync(sync.in);
  assert.equal(readFileSync(join(vm, 'target/Old.class'), 'utf8'), 'old');
  // The build in the VM: cleans, compiles, edits a source; meanwhile you edit and add files here,
  // one of them in target/.
  rmSync(join(vm, 'target'), { recursive: true }); rmSync(join(vm, 'mod/target'), { recursive: true });
  put(join(vm, 'target/New.class'), 'new'); put(join(vm, 'src/Gen.java'), 'gen'); put(join(vm, '.git/HEAD'), 'evil');
  put(join(vm, 'README'), 'vm'); put(join(host, 'README'), 'mine', new Date(Date.now() + 60_000)); put(join(host, 'Notes.md'), 'new here');
  put(join(host, 'mod/target/mine.sql'), 'written here during the command');
  await back(since);
  assert.ok(!existsSync(join(host, 'target/Old.class')) && !existsSync(join(host, 'mod/target/x')));
  assert.equal(readFileSync(join(host, 'mod/target/mine.sql'), 'utf8'), 'written here during the command');
  assert.equal(readFileSync(join(host, 'target/New.class'), 'utf8'), 'new');
  assert.equal(readFileSync(join(host, 'src/Gen.java'), 'utf8'), 'gen');
  assert.equal(readFileSync(join(host, '.git/HEAD'), 'utf8'), 'ref');
  assert.equal(readFileSync(join(host, 'README'), 'utf8'), 'mine');
  assert.ok(existsSync(join(host, 'Notes.md')));
  // Next command: everything here goes in, target/ too: a script the agent wrote or changed in
  // target/ between commands is what runs (it used to be the VM's stale copy, then deleted here).
  put(join(host, 'src/A.java'), 'a2'); rmSync(join(host, 'src/Gen.java'));
  put(join(host, 'target/exp/run.sh'), 'v1', old);
  since = await start();
  await rsync(sync.in);
  assert.equal(readFileSync(join(vm, 'src/A.java'), 'utf8'), 'a2');
  assert.equal(readFileSync(join(vm, 'target/New.class'), 'utf8'), 'new');
  assert.equal(readFileSync(join(vm, 'target/exp/run.sh'), 'utf8'), 'v1');
  assert.equal(readFileSync(join(vm, 'mod/target/mine.sql'), 'utf8'), 'written here during the command');
  assert.ok(!existsSync(join(vm, 'src/Gen.java')));
  await back(since);
  put(join(host, 'target/exp/run.sh'), 'v2 (same size)'); put(join(host, 'target/exp/views2.sql'), 'new script');
  since = await start();
  await rsync(sync.in);
  assert.equal(readFileSync(join(vm, 'target/exp/run.sh'), 'utf8'), 'v2 (same size)');
  assert.equal(readFileSync(join(vm, 'target/exp/views2.sql'), 'utf8'), 'new script');
  assert.deepEqual(await back(since), []);
  assert.equal(readFileSync(join(host, 'target/exp/views2.sql'), 'utf8'), 'new script');
  // While a job still builds in the VM: its fresh output stays, a newer file of yours goes in.
  const busy = folderSync({ cwd: '/w/repo', ssh: 'ssh', busy: true });
  utimesSync(join(host, 'target/New.class'), old, old); // copied back a while ago
  put(join(vm, 'target/Job.class'), 'being built'); put(join(vm, 'target/New.class'), 'rebuilt');
  put(join(host, 'target/exp/run.sh'), 'v3'); put(join(host, 'src/B.java'), 'b');
  await rsync(busy.in); await rsync(busy.inTarget);
  assert.equal(readFileSync(join(vm, 'target/Job.class'), 'utf8'), 'being built');
  assert.equal(readFileSync(join(vm, 'target/New.class'), 'utf8'), 'rebuilt');
  assert.equal(readFileSync(join(vm, 'target/exp/run.sh'), 'utf8'), 'v3');
  assert.equal(readFileSync(join(vm, 'src/B.java'), 'utf8'), 'b');
  await back(await start());
  // A folder the VM removed goes here too once nothing in it is newer.
  rmSync(join(vm, 'target/exp'), { recursive: true });
  assert.deepEqual((await back(Date.now() + 1000)).sort(), ['target/exp', 'target/exp/run.sh', 'target/exp/views2.sql']);
  assert.ok(!existsSync(join(host, 'target/exp')) && readFileSync(join(host, 'target/Job.class'), 'utf8') === 'being built');
});

test('deletions from the VM: only inside target/, never out of the folder, never a file newer here', () => {
  const files = new Map([['/w/target/a', 1], ['/w/target/b', 50], ['/w/src/c', 1], ['/w/target/d', 1]]), dirs = new Set(['/w/target/sub']), removed = [];
  const fs = {
    lstatSync: (p) => { if (dirs.has(p)) return { isDirectory: () => true }; if (!files.has(p)) throw new Error('ENOENT'); return { isDirectory: () => false, mtimeMs: files.get(p), ctimeMs: files.get(p) }; },
    unlinkSync: (p) => removed.push(p), rmdirSync: (p) => removed.push(`${p}/`),
  };
  const listing = ['*deleting   target/a', '*deleting   target/b', '*deleting   src/c', '*deleting   ../target/a', '*deleting   target/sub/', '*deleting   target/gone', '.d..t...... target/', '*deleting   target/\\#040d'].join('\n');
  files.set('/w/target/ d', 1);
  assert.deepEqual(applyDeletions({ cwd: '/w/', listing, since: 10, fs }), ['target/a', 'target/ d', 'target/sub']);
  assert.deepEqual(removed, ['/w/target/a', '/w/target/ d', '/w/target/sub/']);
});

test('a VM that stops on its own says so in the chat, with a hint when it was killed', () => {
  assert.match(vmExitText(null, 'SIGKILL'), /^The VM stopped unexpectedly \(killed by SIGKILL, often this machine running out of memory\): its containers are gone/);
  assert.match(vmExitText(1, null), /\(exit 1\)/);
});

test('a VM\'s start and stop go to Clearsky\'s log too; its commands don\'t', () => {
  const lines = [];
  const vm = new ChatVm({ id: 'ab12', cwd: '/w/repo', image: { dir: '/tmp' }, proxy: null, log: (l) => lines.push(l) });
  vm.event('VM up in 1.0s'); vm.event('$ mvn verify', 'run'); vm.event(vmExitText(null, 'SIGKILL')); vm.event('Copied the folder in in 1.0s');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^VM ab12 \(\/w\/repo\): The VM stopped unexpectedly \(killed by SIGKILL/);
});

test('a pull a registry refuses for want of a login says the VM has none, and where to name the image', () => {
  const said = 'Error response from daemon: Head "https://registry.example.com/v2/team/app/manifests/1": no basic auth credentials\n';
  const hint = registryLoginHint(['docker', 'pull', '-q', 'registry.example.com/team/app:1'], said);
  assert.match(hint, /no login for registry\.example\.com/);
  assert.equal(registryLoginHint(['docker', 'pull', 'registry.example.com/team/app:1'], 'net/http: timeout'), '', 'not a login problem');
  assert.equal(registryLoginHint(['./mvnw', 'verify'], said), '', 'only for docker');
});

test('images are copied from your Docker or Podman: the setting, else whichever is installed (docker first)', () => {
  assert.equal(hostContainers({ AGENT_HOST_CONTAINERS: 'podman' }, () => true), 'podman');
  assert.equal(hostContainers({}, () => true), 'docker');
  assert.equal(hostContainers({}, (b) => b === 'podman'), 'podman');
  assert.equal(hostContainers({}, () => false), null);
});

test('private images the VM can\'t pull: which a command names, which a registry refused, which Settings names', () => {
  assert.deepEqual(pullRefs(['docker', 'pull', '-q', '--platform', 'linux/amd64', 'registry.example.com/team/app:1']), ['registry.example.com/team/app:1']);
  assert.deepEqual(pullRefs(['docker', 'pull', 'alpine:3']), [], 'Docker Hub needs no login: the VM pulls it itself');
  assert.deepEqual(pullRefs(['docker', 'run', 'registry.example.com/team/app:1']), []);
  assert.deepEqual(pullRefs(['./mvnw', 'pull', 'registry.example.com/team/app:1']), []);
  assert.deepEqual(pullRefs(['docker', 'pull', 'registry.example.com/team/app;rm -rf /']), [], 'only image names');

  const said = 'Error response from daemon: Head "https://registry.example.com/v2/team/app/manifests/1.2": no basic auth credentials\n'
    + 'failed to resolve reference "registry.example.com:5000/base/jdk:21": unauthorized\n'
    + 'Error response from daemon: Head "https://registry.example.com/v2/team/db/manifests/sha256:' + 'a'.repeat(64) + '": no basic auth credentials\n';
  assert.deepEqual(refusedRefs(said, ['docker', 'compose', 'up']).sort(), ['registry.example.com/team/app:1.2', `registry.example.com/team/db@sha256:${'a'.repeat(64)}`, 'registry.example.com:5000/base/jdk:21'].sort());

  const named = ['registry.example.com/team/', 'other.example.org/one/app:2'];
  assert.ok(imageNamed('registry.example.com/team/app:1', named));
  assert.ok(imageNamed('other.example.org/one/app:2', named));
  assert.ok(!imageNamed('other.example.org/one/app:3', named), 'a whole image is that tag only');
  assert.ok(!imageNamed('registry.example.com/elsewhere/app:1', named));
  assert.ok(!imageNamed('registry.example.com/team/app:1', []));
});

test('a refused pull of an image not named in Settings says where to name it', () => {
  const hint = registryLoginHint(['docker', 'pull', 'registry.example.com/team/app:1'], 'no basic auth credentials');
  assert.match(hint, /log in to registry\.example\.com on their machine/);
  assert.match(hint, /pulls such images with that login on their machine/);
});

test('fetchImages pulls nothing that Settings doesn\'t name', async () => {
  const vm = Object.create(ChatVm.prototype);
  vm.images = () => ['registry.example.com/team/'];
  vm.event = () => { throw new Error('nothing to say'); };
  assert.deepEqual(await vm.fetchImages(['other.example.org/x/y:1', 'alpine:3']), { got: [], failed: [], pulled: [] });
});

test('the private images a vm command names are copied in first, whatever tag the copy before it took', () => {
  assert.deepEqual(imageRefs(['docker', 'image', 'inspect', 'registry.example.com/team/app:1.0', 'registry.example.com/team/db:main', '--format', '{{json .Config}}']),
    ['registry.example.com/team/app:1.0', 'registry.example.com/team/db:main']);
  assert.deepEqual(imageRefs(['docker', 'run', '--rm', '-v', './data:/data', 'registry.example.com/team/app:1.0', 'sh']), ['registry.example.com/team/app:1.0']);
  assert.deepEqual(imageRefs(['docker', 'run', 'alpine:3']), [], 'Docker Hub: the VM pulls it');
  assert.deepEqual(imageRefs(['docker', 'compose', 'up']), []);
  assert.deepEqual(imageRefs(['./mvnw', 'verify', 'registry.example.com/team/app:1.0']), []);
});

test('fetchImages with pull "missing" pulls nothing that Settings doesn\'t name either', async () => {
  const vm = Object.create(ChatVm.prototype);
  vm.images = () => [];
  vm.event = () => { throw new Error('nothing to say'); };
  assert.deepEqual(await vm.fetchImages(['registry.example.com/team/app:1'], { pull: 'missing' }), { got: [], failed: [], pulled: [] });
});

test('the registries your Docker or Podman is logged in to: hosts only, never a secret, never Docker Hub', () => {
  const files = {
    '/h/.docker/config.json': JSON.stringify({ auths: { 'https://index.docker.io/v1/': { auth: 'x' }, 'registry.example.com': { auth: 'c2VjcmV0' } },
      credHelpers: { '123.dkr.ecr.example.com': 'ecr-login' }, credsStore: 'desktop' }),
    '/run/user/1/containers/auth.json': JSON.stringify({ auths: { 'quay.example.org:5000': { auth: 'y' } } }),
  };
  const stores = [];
  const got = registryLogins({ env: { XDG_RUNTIME_DIR: '/run/user/1' }, home: '/h', read: (f) => { if (!(f in files)) throw new Error('none'); return files[f]; },
    list: (store) => { stores.push(store); return ['https://images.example.net', 'docker.io']; } });
  assert.deepEqual([...got].sort(), ['123.dkr.ecr.example.com', 'images.example.net', 'quay.example.org:5000', 'registry.example.com']);
  assert.deepEqual(stores, ['desktop']);
  assert.deepEqual([...registryLogins({ env: {}, home: '/none', read: () => { throw new Error('no file'); } })], []);
});

test('a VM with logins: images on those registries come through your Docker with no setting', async () => {
  const vm = Object.create(ChatVm.prototype);
  vm.images = () => [];
  vm.logins = () => new Set(['registry.example.com']);
  const said = [];
  vm.event = (t) => said.push(t);
  // (No docker here: the pull on "your machine" fails, which shows it was tried.)
  const r = await vm.fetchImages(['registry.example.com/team/app:1', 'other.example.org/x:1'], { pull: 'missing' });
  assert.deepEqual(r.failed.map(([ref]) => ref), ['registry.example.com/team/app:1']);
});

test('the ports servers listen on in the VM, one each, without ssh and the name server', () => {
  const ss = [
    'LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=301,fd=14))',
    'LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=500,fd=3))',
    'LISTEN 0      511        127.0.0.1:5173       0.0.0.0:*    users:(("node",pid=900,fd=21))',
    'LISTEN 0      511            [::1]:5173          [::]:*    users:(("node",pid=900,fd=22))',
    'LISTEN 0      100                *:8080             *:*    users:(("java",pid=1000,fd=40))',
    'LISTEN 0      4096         0.0.0.0:32771      0.0.0.0:*    users:(("docker-proxy",pid=1200,fd=4))',
    'LISTEN 0      4096            [::]:32771         [::]:*    users:(("docker-proxy",pid=1201,fd=4))',
    'LISTEN 0      4096       10.0.2.15:9000       0.0.0.0:*',
    '',
  ].join('\n');
  assert.deepEqual(listeningPorts(ss), [
    { port: 5173, addr: '127.0.0.1', process: 'node' },
    { port: 8080, addr: '*', process: 'java' },
    { port: 9000, addr: '10.0.2.15', process: null },
    { port: 32771, addr: '0.0.0.0', process: 'docker-proxy' },
  ]);
  assert.deepEqual(listeningPorts(''), []);
  assert.equal(forwardTarget('*'), '127.0.0.1');
  assert.equal(forwardTarget('[::]'), '127.0.0.1');
  assert.equal(forwardTarget('[::1]'), '[::1]');
  assert.equal(forwardTarget('10.0.2.15'), '10.0.2.15');
});

test('a port in the VM opens on this machine through an ssh forward, and closes with it', async () => {
  const { chmodSync } = await import('node:fs');
  // A stand-in for ssh: does what -L asks, here (the "VM" is this machine).
  const bin = mkdtempSync(join(tmpdir(), 'fake-ssh-'));
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env node
const a = process.argv.slice(2), spec = a[a.indexOf('-L') + 1].split(':');
const net = require('node:net');
net.createServer((c) => { const u = net.connect(Number(spec[3]), spec[2], () => { c.pipe(u); u.pipe(c); }); u.on('error', () => c.destroy()); })
  .listen(Number(spec[1]), spec[0]);
`);
  chmodSync(join(bin, 'ssh'), 0o755);
  const app = netListen((c) => c.end('hello from the VM')).listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  const guest = app.address().port;
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  const dir = mkdtempSync(join(tmpdir(), 'vm-fwd-'));
  const vm = new ChatVm({ id: 'fwd', cwd: '/w', image: new VmImage({ dir }), proxy: { port: 1, url: 'http://' } });
  try {
    await assert.rejects(vm.open(guest), /isn't running/);
    vm.state = 'running';
    vm.refresh = async () => vm;
    vm.ports = [{ port: guest, addr: '0.0.0.0', process: 'node' }];
    await assert.rejects(vm.open(guest + 1), /nothing listens/);
    const url = await vm.open(guest);
    // The guest's port is taken here (it's this machine), so another one.
    const host = Number(new URL(url).port);
    assert.ok(host && host !== guest);
    assert.equal(await vm.open(guest), url, 'opened once');
    assert.equal(await vm.open(guest, { host: 'app.example.test' }), `http://app.example.test:${host}/`, 'same forward, under a name');
    assert.equal(vm.view().ports[0].url, `http://app.example.test:${host}/`);
    await assert.rejects(vm.open(guest, { host: 'a b' }), /not a host name/);
    assert.equal(await vm.open(guest), url);
    const said = await new Promise((done) => { let b = ''; netDial(host, '127.0.0.1').on('data', (d) => { b += d; }).on('end', () => done(b)); });
    assert.equal(said, 'hello from the VM');
    assert.equal(vm.view().ports[0].url, url);
    assert.ok(vm.events.some((e) => e.text.includes(`Port ${guest} opened`)));
    assert.equal(vm.close(guest), true);
    assert.equal(vm.view().ports[0].url, null);
    assert.equal(vm.close(guest), false);
  } finally {
    process.env.PATH = PATH;
    for (const f of vm.forwards.values()) f.proc.kill();
    app.close();
  }
});

test('a forwarded port that speaks HTTPS is opened as https://', { skip: !onPathTest('openssl') && 'no openssl' }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { createServer: tlsServer } = await import('node:tls');
  const dir = mkdtempSync(join(tmpdir(), 'tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
  const tls = tlsServer({ key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }, (c) => c.end('hi')).listen(0, '127.0.0.1');
  const plain = netListen((c) => c.end('HTTP/1.1 400 Bad Request\r\n\r\n')).listen(0, '127.0.0.1');
  const quiet = netListen(() => {}).listen(0, '127.0.0.1');
  await Promise.all([tls, plain, quiet].map((s) => new Promise((r) => (s.listening ? r() : s.once('listening', r)))));
  try {
    assert.equal(await speaksTls(tls.address().port), true);
    assert.equal(await speaksTls(plain.address().port), false);
    assert.equal(await speaksTls(quiet.address().port, '127.0.0.1', 200), false, 'a server that says nothing is plain');
  } finally { for (const s of [tls, plain, quiet]) s.close(); }
});
function onPathTest(bin) { return (process.env.PATH || '').split(':').some((d) => d && existsSync(join(d, bin))); }

test('host names for an opened VM port, and the browser window that maps one to this machine', async () => {
  const { openAs } = await import('../lib/browser.mjs');
  for (const h of ['localhost', 'app.example.test', 'a-b.c1.local']) assert.ok(validHostname(h), h);
  for (const h of ['', 'a b', '-a.test', 'a-.test', 'a..b', 'a/b', 'x'.repeat(64), 'host:80', '1.2.3.4 evil']) assert.ok(!validHostname(h), h);
  assert.ok(loopbackName('localhost') && loopbackName('app.localhost') && loopbackName('127.0.0.1'));
  assert.ok(!loopbackName('app.example.test') && !loopbackName('localhost.example.test'));
  const calls = [];
  const args = openAs('https://app.example.test:9090/', 'App.Example.test', { browser: '/usr/bin/chromium', dir: '/h/vm-browser', spawn: (b, a, o) => { calls.push([b, a, o]); return { unref() {} }; } });
  assert.deepEqual(calls[0][1], ['--user-data-dir=/h/vm-browser/app.example.test', '--host-resolver-rules=MAP App.Example.test 127.0.0.1', '--test-type', '--no-first-run', '--no-default-browser-check', '--new-window', 'https://app.example.test:9090/']);
  assert.equal(args, calls[0][1]);
  assert.equal(openAs('http://x.test:1/', 'x.test', { browser: null, dir: '/h', spawn: () => { throw new Error('no'); } }), false);
});

test('which host a request through the VM\'s proxy is for, and which VM asked for it lately', () => {
  const { requestTarget } = vmMod;
  assert.deepEqual(requestTarget('CONNECT SSO.example.test:443 HTTP/1.1\r\nHost: x'), { host: 'sso.example.test', port: 443 });
  assert.deepEqual(requestTarget('CONNECT [::1]:8443 HTTP/1.1'), { host: '::1', port: 8443 });
  assert.deepEqual(requestTarget('GET http://deb.example.test/dists/x HTTP/1.1'), { host: 'deb.example.test', port: 80 });
  assert.deepEqual(requestTarget('POST http://api.example.test:8080/v1 HTTP/1.1'), { host: 'api.example.test', port: 8080 });
  assert.equal(requestTarget('GET /v2/ HTTP/1.1'), null);
  const vm = new ChatVm({ id: 'ask', cwd: '/w', image: new VmImage({ dir: mkdtempSync(join(tmpdir(), 'vm-ask-')) }), proxy: { port: 1, url: 'http://' } });
  assert.equal(vm.askedFor('sso.example.test', 443), false);
  vm.asked.set('sso.example.test:443', Date.now());
  assert.equal(vm.askedFor('SSO.example.test', 443), true);
  assert.equal(vm.askedFor('sso.example.test', 80), false);
  vm.asked.set('old.example.test:443', Date.now() - 120_000);
  assert.equal(vm.askedFor('old.example.test', 443), false);
});

test('the forwarder tells which host each request through it is for', async () => {
  const seen = [];
  const upstream = netListen((c) => c.once('data', () => c.end('HTTP/1.1 200 OK\r\n\r\n'))).listen(0, '127.0.0.1');
  await new Promise((r) => upstream.once('listening', r));
  const fwd = await loginForwarder({ port: upstream.address().port, url: 'http://' }, { onRequest: (h, p) => seen.push(`${h}:${p}`) });
  await new Promise((done) => { const c = netDial(fwd.address().port, '127.0.0.1', () => c.write('CONNECT sso.example.test:443 HTTP/1.1\r\n\r\n')); c.on('data', () => { c.destroy(); done(); }); });
  assert.deepEqual(seen, ['sso.example.test:443']);
  fwd.close(); upstream.close();
});

test('vmDiskGb: 30 GB by default and at least, whole GB, capped', () => {
  assert.equal(vmMod.vmDiskGb({}), 30);
  assert.equal(vmMod.vmDiskGb({ AGENT_VM_DISK_GB: '' }), 30);
  assert.equal(vmMod.vmDiskGb({ AGENT_VM_DISK_GB: '80' }), 80);
  assert.equal(vmMod.vmDiskGb({ AGENT_VM_DISK_GB: '10' }), 30);
  assert.equal(vmMod.vmDiskGb({ AGENT_VM_DISK_GB: '99999' }), 2000);
  assert.equal(vmMod.vmDiskGb({ AGENT_VM_DISK_GB: 'big' }), 30);
});

test('GROW_ROOT is valid sh', async () => {
  await new Promise((ok, fail) => execFile('sh', ['-n', '-c', vmMod.GROW_ROOT], (e) => (e ? fail(e) : ok())));
});
