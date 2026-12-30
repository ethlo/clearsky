// Clearsky's VM: where a chat's builds that need Docker run (Testcontainers), instead of
// `outside` on your machine. A throwaway virtual machine (QEMU with KVM, no sudo) with its own
// kernel and its own Docker; a container that breaks out lands in the VM, not on your machine.
// - It sees only the chat's folders, your JDKs and your Maven repository (read only). Your home,
//   keys and Docker don't exist in there. Each folder a command runs in (a git checkout: the chat
//   may use several worktrees) is a copy on the VM's own disk, synced in before and back after
//   each command (see folderSync), so one VM, its containers and its jobs serve them all: builds over the shared folder (9p)
//   were several times slower than on your machine. Docker Hub pulls go through an image cache
//   on this machine that all VMs share (lib/registry-mirror.mjs).
// - Its network goes nowhere but srt's proxy: the sandbox's allowed hosts, logins added on the
//   way out, and the GitHub gate. Containers can't reach the internet or your machine.
// - One VM per chat, started on its first `vm <command>`; its disk is an overlay on a prepared
//   image, deleted with it. It outlives Clearsky: a restart (or a crash) leaves it running, with
//   its containers, volumes and background jobs, and the next Clearsky picks it up again (its
//   state in chat-<id>.json, see ChatVm.adopt). It stops only when you stop it, or after 30 idle
//   minutes when it holds no containers or volumes (nothing is lost then).
// - While Clearsky is down its fence holds: QEMU lets nothing out but the proxy address, which goes
//   to a socket of Clearsky's that no one answers then.
// The prepared image (Ubuntu's cloud image with Docker, compose, buildx and Maven) is made once, the first time,
// and a snapshot of it booted: a chat's VM resumes from that in about a second.

import { spawn, execFile, execFileSync } from 'node:child_process';
import { createServer as httpServer } from 'node:http';
import { createServer as netServer, connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { existsSync, accessSync, constants as fsConstants, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync, lstatSync, unlinkSync, rmdirSync, createWriteStream, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { wslInfo, wslVmWhy } from './wsl.mjs';
import { registryMirror, proxiedRequest, pruneMirror, cacheCapBytes } from './registry-mirror.mjs';
import { vmSettingsXml, localRepository } from './maven.mjs';
import { homedir, availableParallelism, totalmem } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

// Hosts the VM needs besides the sandbox's: Ubuntu's packages (making the image), Docker Hub
// (images for tests), Maven Central, and the package repositories images are commonly built from
// (a Dockerfile's apt-get or apk). Any other host a build needs asks you at the host door.
export const VM_DOMAINS = ['archive.ubuntu.com', 'security.ubuntu.com', '*.archive.ubuntu.com', 'ports.ubuntu.com',
  'deb.debian.org', 'security.debian.org', 'dl-cdn.alpinelinux.org', 'download.docker.com',
  'docker.io', 'index.docker.io', 'registry-1.docker.io', 'auth.docker.io', 'production.cloudfront.docker.com', '*.cloudflare.docker.com',
  // Other public image registries, for pulls (their blobs: GitHub's on *.githubusercontent.com,
  // already on the sandbox's list; Microsoft's on *.data.mcr.microsoft.com; Quay's on *.quay.io).
  'ghcr.io', 'mcr.microsoft.com', '*.data.mcr.microsoft.com', 'quay.io', '*.quay.io',
  'repo.maven.apache.org', 'repo1.maven.org'];
const IMAGE_DIR = 'https://cloud-images.ubuntu.com/releases/resolute/release/';
const IMAGE = 'ubuntu-26.04-server-cloudimg-amd64.img';
const PROXY_IN_VM = { host: '10.0.2.100', port: 3128 };
// QEMU's network inside the VM (its gateway, DNS, the proxy and the seed): the only addresses out.
const SLIRP_NET = '10.0.2.0/24';
// What never goes through the proxy, in the VM and in its containers: this machine and private
// addresses (containers talking to each other, a test reaching a container by its address).
export const VM_NO_PROXY = 'localhost,127.0.0.1,::1,host.docker.internal,host.testcontainers.internal,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16';
// Bumped when the prepared image's settings change: the image (and its snapshot) is made again.
const IMAGE_VERSION = 3;
const SEED_IN_VM = '10.0.2.101';
const USER = 'clearsky';
const IDLE_MS = 30 * 6e4;
// The container command on this machine, for copying your images into the VM: Settings → Agent →
// Your containers (AGENT_HOST_CONTAINERS: docker or podman), empty is whichever is installed
// (docker first). Podman takes the same `images` and `save` commands. Null when there is none.
export function hostContainers(env = process.env, has = (b) => onPath(b, env)) {
  const want = (env.AGENT_HOST_CONTAINERS || '').trim();
  if (want) return want;
  return ['docker', 'podman'].find(has) || null;
}
export const VM_LOGGED = /^(Starting the VM|Resuming|VM up|Docker ready|Stopping|Stopped from|The VM stopped|Moving the VM|Also copying)/;

const run = (cmd, args, opts = {}) => new Promise((done, fail) =>
  execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, ...opts }, (e, stdout, stderr) => (e ? fail(Object.assign(e, { stderr })) : done(String(stdout)))));
const freePort = () => new Promise((done) => { const s = netServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });
const q = (a) => `'${String(a).replace(/'/g, `'\\''`)}'`;
const onPath = (bin, env = process.env) => (env.PATH || '').split(':').some((d) => d && existsSync(join(d, bin)));

// QEMU processes of this Clearsky. When it exits, a VM that is up stays up (with what it says
// about itself saved, for the next Clearsky to pick it up: ChatVm.adopt); one still starting is
// stopped and its disk deleted, as are the image and snapshot being made.
const live = new Set(), snapshotting = new Set();
process.on('exit', () => {
  for (const vm of live) {
    if (vm.state === 'running' && vm.qemu?.pid) { vm.save(); continue; }
    try { vm.qemu?.kill('SIGKILL'); } catch {}
    rmSync(vm.overlay, { force: true });
    rmSync(vm.stateFile, { force: true });
  }
  for (const p of snapshotting) { try { p.kill('SIGKILL'); } catch {} }
});
// Clearsky is going (a restart, a stop): what follows a VM's background job stops following it
// without taking it for the job's end (the job goes on in the VM; the next Clearsky follows it).
let leaving = false;
export function vmsLeaving() { leaving = true; }

// Whether process `pid` is still the QEMU running `disk` (a pid can be reused once it's gone).
export function qemuAlive(pid, disk, { proc = '/proc' } = {}) {
  if (!pid || !disk) return false;
  try {
    const args = readFileSync(join(proc, String(pid), 'cmdline'), 'utf8').split('\0');
    return /(^|\/)qemu-system-/.test(args[0] || '') && args.some((a) => a.includes(disk));
  } catch { return false; }
}
// A QEMU this Clearsky didn't start (left running by the one before): stopped like a child
// process, and its end noticed by looking every few seconds.
export function adoptedProcess(pid, disk, { alive = qemuAlive, every = 3000 } = {}) {
  const p = new EventEmitter();
  p.pid = pid;
  p.kill = (signal = 'SIGTERM') => { try { process.kill(pid, signal); return true; } catch { return false; } };
  const timer = setInterval(() => { if (!alive(pid, disk)) { clearInterval(timer); p.emit('exit', null, null); } }, every);
  timer.unref?.();
  return p;
}

// The VMs an earlier Clearsky left running, from their chat-<id>.json files in `dir`: those whose
// QEMU still runs. The files of the others go.
export function keptVms(dir, { alive = qemuAlive } = {}) {
  const out = [];
  let files = [];
  try { files = readdirSync(dir).filter((f) => /^chat-[\w-]+\.json$/.test(f)); } catch { return out; }
  for (const f of files) {
    let s = null;
    try { s = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { /* half written */ }
    if (s && s.id && `chat-${s.id}.json` === f && s.chat && alive(s.pid, join(dir, `chat-${s.id}.qcow2`))) out.push(s);
    else rmSync(join(dir, f), { force: true });
  }
  return out;
}

// QEMU processes a Clearsky left behind: one that was killed outright (kill -9, the OOM killer)
// gets no chance to stop its VMs, and they would go on holding memory, CPU and a deleted disk.
// Any qemu-system process whose command line points into Clearsky's VM folder is ours, and is
// stopped. Linux only (where the VM runs); returns the pids stopped.
// A VM picked up again (in `self`, or in `keep`: pids) is not an orphan.
export function reapOrphans(dir = join(homedir(), '.cache', 'clearsky', 'vm'), { proc = '/proc', kill = process.kill, self = live, keep = [] } = {}) {
  if (process.platform !== 'linux' && proc === '/proc') return [];
  const mine = new Set([...[...self].map((vm) => vm.qemu?.pid), ...keep].filter(Boolean));
  const out = [];
  let pids = [];
  try { pids = readdirSync(proc).filter((x) => /^\d+$/.test(x)); } catch { return out; }
  for (const pid of pids) {
    let args;
    try { args = readFileSync(join(proc, pid, 'cmdline'), 'utf8').split('\0'); } catch { continue; }
    if (!/(^|\/)qemu-system-/.test(args[0] || '') || mine.has(Number(pid))) continue;
    if (!args.some((a) => a.includes(`${dir}/`))) continue;
    try { kill(Number(pid), 'SIGKILL'); out.push(Number(pid)); } catch { /* not ours to stop, or gone */ }
  }
  return out;
}

// Whether this machine can run Clearsky's VM, and if not, why.
// Under WSL2 the VM is a VM inside WSL's own: it needs nested virtualisation (Windows 11), and
// the reasons say how to turn it on.
const canUse = (f) => { try { accessSync(f, fsConstants.R_OK | fsConstants.W_OK); return true; } catch { return false; } };
export function vmSupport({ platform = process.platform, exists = existsSync, usable = exists === existsSync ? canUse : () => true, has = onPath, wsl = wslInfo({ platform }) } = {}) {
  const no = (why) => ({ ok: false, why: wslVmWhy(wsl, why), ...(wsl && { wsl: wsl.version }) });
  if (platform !== 'linux') return { ok: false, why: platform === 'win32' ? 'the VM needs Linux (KVM): run Clearsky in WSL2' : 'the VM needs Linux (KVM) for now' };
  if (wsl?.version === 1) return no('WSL1');
  if (!exists('/dev/kvm')) return no('no /dev/kvm (virtualisation off, or not allowed for you)');
  if (!usable('/dev/kvm')) return no('no permission to use /dev/kvm');
  for (const bin of ['qemu-system-x86_64', 'qemu-img', 'ssh', 'ssh-keygen', 'socat']) if (!has(bin)) return no(`${bin} isn't installed (sudo apt install qemu-system-x86 qemu-utils openssh-client socat)`);
  return { ok: true };
}

// The image every chat's VM starts from: made once, kept in `dir`.
export class VmImage {
  constructor({ dir = join(homedir(), '.cache', 'clearsky', 'vm'), log = () => {} } = {}) {
    Object.assign(this, { dir, log, base: join(dir, IMAGE), prepared: join(dir, `prepared-${IMAGE_VERSION}.qcow2`), key: join(dir, 'id_ed25519'),
      hostKey: join(dir, 'host_ed25519'), knownHosts: join(dir, 'known_hosts'), snapDisk: join(dir, 'snapshot.qcow2'), snapState: join(dir, 'snapshot.state'),
      snapStamp: join(dir, 'snapshot.json'), empty: join(dir, 'empty'), m2: join(dir, 'm2'), registry: join(dir, 'registry') });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    mkdirSync(this.empty, { recursive: true });
    pruneMirror(this.registry, { maxBytes: cacheCapBytes() });
    // Images made by an older Clearsky (their settings changed since).
    for (const f of readdirSync(dir)) if (/^prepared(-\d+)?\.qcow2$/.test(f) && join(dir, f) !== this.prepared) rmSync(join(dir, f), { force: true });
    // VMs an earlier Clearsky left running are picked up again (`kept`, see ChatVm.adopt); any
    // other QEMU of ours, and the files of VMs that are gone, from one that didn't get to clean up.
    this.kept = keptVms(dir);
    const ids = new Set(this.kept.map((s) => s.id));
    const reaped = reapOrphans(dir, { keep: this.kept.map((s) => s.pid) });
    if (reaped.length) log(`clearsky: stopped ${reaped.length} VM${reaped.length > 1 ? 's' : ''} left running by an earlier Clearsky`);
    for (const f of readdirSync(dir)) { const m = /^chat-([\w-]+)\.(qcow2|log|qmp|proxy)$/.exec(f); if (m && !ids.has(m[1])) rmSync(join(dir, f), { force: true }); }
  }

  ready() { return existsSync(this.prepared) && existsSync(this.key) && existsSync(this.knownHosts); }

  // Download Ubuntu's cloud image (checked against its SHA256SUMS), then boot it once with
  // cloud-init to install Docker and Maven and switch off what slows a boot down.
  async prepare(proxy, say = () => {}) {
    if (this.ready()) return;
    if (this.preparing) return this.preparing;
    this.preparing = this.#prepare(proxy, say).finally(() => { this.preparing = null; });
    return this.preparing;
  }

  async #prepare(proxy, say) {
    if (!existsSync(this.key)) await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'clearsky-vm', '-f', this.key]);
    // The VM's own host key, made here so ssh can check it's talking to this VM.
    if (!existsSync(this.hostKey)) await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'clearsky-vm-host', '-f', this.hostKey]);
    writeFileSync(this.knownHosts, `${HOST_ALIAS} ${readFileSync(`${this.hostKey}.pub`, 'utf8').trim()}\n`, { mode: 0o600 });
    if (!existsSync(this.base)) {
      say('Downloading Ubuntu\'s cloud image (about 800 MB, once)');
      const sums = await (await fetch(`${IMAGE_DIR}SHA256SUMS`)).text();
      const want = (sums.split('\n').find((l) => l.endsWith(`*${IMAGE}`) || l.endsWith(` ${IMAGE}`)) || '').split(/\s+/)[0];
      if (!/^[0-9a-f]{64}$/.test(want)) throw new Error('no checksum for the VM image');
      const tmp = `${this.base}.part`, hash = createHash('sha256');
      const res = await fetch(`${IMAGE_DIR}${IMAGE}`);
      if (!res.ok) throw new Error(`downloading the VM image: ${res.status}`);
      await pipeline(Readable.fromWeb(res.body).on('data', (c) => hash.update(c)), createWriteStream(tmp));
      if (hash.digest('hex') !== want) { rmSync(tmp, { force: true }); throw new Error('the VM image doesn\'t match its checksum'); }
      renameSync(tmp, this.base);
    }
    say('Preparing the VM image: Docker and Maven (a few minutes, once)');
    const tmp = `${this.prepared}.part`;
    rmSync(tmp, { force: true });
    await run('qemu-img', ['create', '-q', '-f', 'qcow2', '-b', this.base, '-F', 'qcow2', tmp, `${VM_DISK_MIN_GB}G`]);
    // cloud-init's settings: on a small disk (xorriso), else from a small web server here,
    // reached at SEED_IN_VM.
    const files = { 'meta-data': 'instance-id: clearsky-vm\nlocal-hostname: clearsky-vm\n', 'user-data': this.#userData(proxy), 'vendor-data': '' };
    const iso = join(this.dir, 'seed.iso'), seedDir = join(this.dir, 'seed');
    let seed = null, seedArgs;
    if (onPath('xorriso')) {
      rmSync(seedDir, { recursive: true, force: true }); mkdirSync(seedDir, { mode: 0o700 });
      for (const [f, body] of Object.entries(files)) writeFileSync(join(seedDir, f), body, { mode: 0o600 });
      await run('xorriso', ['-as', 'mkisofs', '-quiet', '-o', iso, '-V', 'cidata', '-J', '-r', seedDir]);
      seedArgs = ['-drive', `file=${iso},if=virtio,format=raw,readonly=on`];
    } else {
      seed = httpServer((req, res) => { const body = files[req.url.slice(1)]; res.writeHead(body == null ? 404 : 200).end(body ?? ''); }).listen(0, '127.0.0.1');
      await new Promise((r) => seed.once('listening', r));
      seedArgs = ['-smbios', `type=1,serial=ds=nocloud;s=http://${SEED_IN_VM}/`];
    }
    const serial = join(this.dir, 'prepare.log');
    try {
      const code = await new Promise((done, fail) => {
        const fwd = [guestfwd(PROXY_IN_VM, proxy.sock || proxy.port), seed && guestfwd({ host: SEED_IN_VM, port: 80 }, seed.address().port)].filter(Boolean).map((g) => `,guestfwd=${g}`).join('');
        const p = spawn('qemu-system-x86_64', [...machine(), '-drive', `if=virtio,file=${tmp},format=qcow2`, ...seedArgs, '-serial', `file:${serial}`,
          '-netdev', `user,id=n0,restrict=on${fwd}`, '-device', 'virtio-net-pci,netdev=n0'], { stdio: 'ignore' });
        const timer = setTimeout(() => { p.kill(); fail(new Error('preparing the VM took over 20 minutes')); }, 20 * 6e4);
        snapshotting.add(p);
        p.on('exit', (c) => { clearTimeout(timer); snapshotting.delete(p); done(c); }).on('error', fail);
      });
      const log = existsSync(serial) ? readFileSync(serial, 'utf8') : '';
      if (code !== 0 || !log.includes('CLEARSKY-READY')) throw new Error(`preparing the VM failed (see ${serial})`);
      renameSync(tmp, this.prepared);
      say('VM image ready');
    } finally { seed?.close(); rmSync(tmp, { force: true }); rmSync(iso, { force: true }); rmSync(seedDir, { recursive: true, force: true }); }
  }

  // A booted VM saved to a file, made once per image and QEMU version: chat VMs resume from it
  // in about a second. Docker isn't started and no folder is mounted in it (that's per chat, and
  // a mounted share would block saving).
  async snapshot(proxy, say = () => {}) {
    if (!this.ready()) return false;
    const stamp = JSON.stringify({ image: IMAGE_VERSION, prepared: statSync(this.prepared).mtimeMs, qemu: await qemuVersion(),
      args: vmArgs({ disk: '', serial: '', sshPort: 0, proxyPort: 0, qmp: '', shares: SLOTS.map(([tag, ro]) => ({ tag, ro, path: '' })) }).join(' ') });
    try { if (existsSync(this.snapState) && readFileSync(this.snapStamp, 'utf8') === stamp) return true; } catch {}
    this.snapping ||= this.#snapshot(proxy, say, stamp).finally(() => { this.snapping = null; });
    return this.snapping;
  }

  async #snapshot(proxy, say, stamp) {
    say('Saving a ready VM to resume from (once, about half a minute)');
    const files = [this.snapDisk, this.snapState, `${this.snapState}.part`, this.snapStamp];
    for (const f of files) rmSync(f, { force: true });
    await run('qemu-img', ['create', '-q', '-f', 'qcow2', '-b', this.prepared, '-F', 'qcow2', this.snapDisk]);
    const port = await freePort(), qmpPath = join(this.dir, 'snapshot.qmp');
    rmSync(qmpPath, { force: true });
    const p = spawn('qemu-system-x86_64', vmArgs({ disk: this.snapDisk, serial: join(this.dir, 'snapshot.log'), sshPort: port, proxyPort: proxy.sock || proxy.port, qmp: qmpPath,
      shares: SLOTS.map(([tag, ro]) => ({ tag, ro, path: this.empty })) }), { stdio: 'ignore' });
    let exited = false;
    snapshotting.add(p);
    p.on('exit', () => { exited = true; snapshotting.delete(p); });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      for (let i = 0; ; i++) {
        if (exited) throw new Error('the VM stopped while starting');
        try { await run('ssh', sshArgs(this, port, 'true', { timeout: 2 }), { timeout: 5000 }); break; } catch { if (i > 240) throw new Error('the VM didn\'t come up'); }
        await sleep(300);
      }
      // Once it has settled, with little in its caches (a smaller file).
      await run('ssh', sshArgs(this, port, 'timeout 60 systemctl is-system-running --wait >/dev/null 2>&1; sync; echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null'), { timeout: 90_000 });
      const m = await qmp(qmpPath);
      try {
        await m.cmd('stop');
        await m.cmd('migrate', { uri: `file:${this.snapState}.part` });
        for (let i = 0; ; i++) {
          const st = (await m.cmd('query-migrate')).status;
          if (st === 'completed') break;
          if (st === 'failed' || st === 'cancelled' || i > 1200) throw new Error(`saving it: ${st || 'timed out'}`);
          await sleep(100);
        }
        await m.cmd('quit').catch(() => {});
      } finally { m.close(); }
      renameSync(`${this.snapState}.part`, this.snapState);
      writeFileSync(this.snapStamp, stamp);
      say('Snapshot saved');
      return true;
    } catch (e) {
      for (const f of files) rmSync(f, { force: true });
      throw e;
    } finally { if (!exited) p.kill('SIGKILL'); rmSync(qmpPath, { force: true }); }
  }

  #userData(proxy) {
    return cloudConfig({ uid: process.getuid?.() ?? 1000, key: readFileSync(`${this.key}.pub`, 'utf8'), hostKey: readFileSync(this.hostKey, 'utf8'), hostPub: readFileSync(`${this.hostKey}.pub`, 'utf8'),
      proxy: `${proxy.url}${PROXY_IN_VM.host}:${PROXY_IN_VM.port}` });
  }

}

// What cloud-init does on the image's one boot: our user and keys, Docker (with compose and
// buildx, so `docker compose` and Testcontainers' local compose work) and Maven through the
// proxy, and off what slows a boot down (Docker starts later, with that run's proxy login).
export function cloudConfig({ key, hostKey, hostPub, proxy, uid = 1000 }) {
  const pub = key.trim(), hostPriv = hostKey.trim().split('\n').map((l) => `    ${l}`).join('\n'), url = proxy;
  return `#cloud-config
users:
  - name: ${USER}
    uid: ${uid}
    groups: [sudo]
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys: [${JSON.stringify(pub)}]
ssh_deletekeys: true
ssh_genkeytypes: []
ssh_keys:
  ed25519_private: |
${hostPriv}
  ed25519_public: ${JSON.stringify(hostPub.trim())}
apt:
  http_proxy: ${url}
  https_proxy: ${url}
package_update: true
packages: [docker.io, docker-compose-v2, docker-buildx, maven, rsync]
write_files:
  # Every ssh from Clearsky comes from one address: sshd mustn't lock it out after a few dropped ones.
  - path: /etc/ssh/sshd_config.d/clearsky.conf
    content: |
      PerSourcePenalties no
  - path: /etc/systemd/system/docker.service.d/clearsky.conf
    content: |
      [Service]
      Environment=DOCKER_MIN_API_VERSION=1.24
runcmd:
  - usermod -aG docker ${USER}
  - systemctl disable docker.service docker.socket
  - systemctl mask systemd-networkd-wait-online.service snapd.service snapd.socket snapd.seeded.service apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service motd-news.timer || true
  - rm -f /etc/apt/apt.conf.d/90cloud-init-aptproxy
  - cloud-init clean --logs
  - touch /etc/cloud/cloud-init.disabled
  - echo CLEARSKY-READY > /dev/ttyS0
power_state:
  mode: poweroff
  condition: true
`;
}

let qemuVersionP = null;
const qemuVersion = () => (qemuVersionP ||= run('qemu-system-x86_64', ['--version']).then((v) => v.split('\n')[0].trim()).catch(() => 'unknown'));

// ssh into a VM, checking it's ours by the host key the image was made with.
const sshArgs = (image, port, cmd, opts = {}) => ['-i', image.key, '-p', String(port), '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${image.knownHosts}`,
  '-o', `HostKeyAlias=${HOST_ALIAS}`, '-o', 'LogLevel=ERROR', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${opts.timeout || 5}`, `${USER}@127.0.0.1`, cmd];

// The folders a VM can be given, always all of them (an empty folder for those not used): a
// snapshot only resumes on the same devices. [tag, read only]
const SLOTS = [['work', false], ['jvm', true], ['m2', true], ['m2w', true], ['gitc', true], ['ej0', true], ['ej1', true], ['ej2', true], ['ej3', true]];

// QEMU's arguments for a chat's VM (and for making its snapshot, which must match them).
export function vmArgs({ disk, serial, sshPort, proxyPort, qmp, shares }) {
  return [...machine(), '-drive', `if=virtio,file=${disk},format=qcow2`, '-serial', `file:${serial}`,
    '-netdev', `user,id=n0,restrict=on,hostfwd=tcp:127.0.0.1:${sshPort}-:22,guestfwd=${guestfwd(PROXY_IN_VM, proxyPort)}`,
    '-device', 'virtio-net-pci,netdev=n0',
    ...shares.flatMap(({ tag, path, ro }) => ['-virtfs', `local,path=${path},mount_tag=${tag},security_model=none${ro ? ',readonly=on' : ''}`]),
    '-qmp', `unix:${qmp},server=on,wait=off`];
}

// QEMU's control socket (QMP): `cmd(name, args)` resolves with its answer.
async function qmp(path) {
  let sock;
  for (let i = 0; !sock; i++) {
    try { sock = await new Promise((ok, fail) => { const s = netConnect(path, () => ok(s)).once('error', fail); }); } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 50)); }
  }
  let buf = '', closed = false;
  const waiting = [];
  sock.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      let m; try { m = JSON.parse(buf.slice(0, i)); } catch {}
      buf = buf.slice(i + 1);
      if (m && ('return' in m || 'error' in m)) waiting.shift()?.(m);
    }
  }).on('error', () => {}).on('close', () => {
    // QEMU went away (a snapshot it couldn't load): what still waits gets an error, not silence.
    closed = true;
    for (const w of waiting.splice(0)) w({ error: { desc: 'QEMU stopped' } });
  });
  const cmd = (execute, args) => new Promise((ok, fail) => {
    if (closed) { fail(new Error('QEMU stopped')); return; }
    waiting.push((m) => (m.error ? fail(new Error(m.error.desc)) : ok(m.return)));
    sock.write(`${JSON.stringify(args ? { execute, arguments: args } : { execute })}\n`);
  });
  await cmd('qmp_capabilities');
  return { cmd, close: () => sock.destroy() };
}

// The VM's size. Default: half this machine's cores (up to 12) and a quarter of its memory, between
// 4 and 16 GB: room for a test run, and for you. Memory a VM doesn't touch isn't taken from you.
// AGENT_VM_CPUS and AGENT_VM_MEMORY_GB (Settings) override it, kept to what this machine has:
// 1 core up to all of them, 2 GB up to half its memory. Read at each start, so a change applies
// to the next VM (its snapshot is remade, since the snapshot's stamp holds the size).
export const VM_DEFAULT = { cpus: Math.min(12, Math.max(2, Math.floor(availableParallelism() / 2))), memMb: Math.min(16384, Math.max(4096, Math.floor(totalmem() / 4 / 1048576 / 512) * 512)) };
export function vmSize(env = process.env, host = { cpus: availableParallelism(), memMb: Math.floor(totalmem() / 1048576) }) {
  const num = (v) => (v == null || String(v).trim() === '' ? NaN : Number(String(v).trim().replace(',', '.')));
  const c = num(env.AGENT_VM_CPUS), g = num(env.AGENT_VM_MEMORY_GB);
  const maxMb = Math.max(2048, Math.floor(host.memMb / 2 / 512) * 512);
  return {
    cpus: Number.isFinite(c) && c >= 1 ? Math.min(host.cpus, Math.floor(c)) : Math.min(host.cpus, VM_DEFAULT.cpus),
    memMb: Number.isFinite(g) && g > 0 ? Math.min(maxMb, Math.max(2048, Math.floor((g * 1024) / 512) * 512)) : Math.min(maxMb, VM_DEFAULT.memMb),
  };
}
// Each chat VM's disk in GB: AGENT_VM_DISK_GB (Settings), empty is the prepared image's 30 GB,
// which is also the least (a disk can't be smaller than the image it starts from). The disk file
// only grows as the VM writes, and goes when the VM stops. Read at each start: the chat's disk is
// grown to it after boot (QEMU's block_resize, then the root partition and filesystem in the VM),
// so the image and its snapshot stay as they are.
export const VM_DISK_MIN_GB = 30, VM_DISK_MAX_GB = 2000;
export function vmDiskGb(env = process.env) {
  const v = String(env.AGENT_VM_DISK_GB ?? '').trim(), n = Math.floor(Number(v));
  return v && Number.isFinite(n) ? Math.min(VM_DISK_MAX_GB, Math.max(VM_DISK_MIN_GB, n)) : VM_DISK_MIN_GB;
}
// In the VM, as root: wait for the kernel to see the bigger disk, then grow the root partition
// and its filesystem into it (both work while mounted). growpart says NOCHANGE (exit 1) when
// there's nothing to grow.
export const GROW_ROOT = `set -e; src=$(findmnt -no SOURCE /); disk=/dev/$(lsblk -no PKNAME "$src"); part=$(cat /sys/class/block/$(basename "$src")/partition);
want=$1; for i in $(seq 50); do [ $(blockdev --getsize64 "$disk") -ge $want ] && break; sleep 0.1; done
growpart "$disk" "$part" >/dev/null || [ $? = 1 ]; resize2fs "$src" >/dev/null 2>&1 || xfs_growfs / >/dev/null`;
function machine() {
  const size = vmSize();
  return ['-machine', 'q35,accel=kvm', '-cpu', 'host', '-smp', String(size.cpus), '-m', String(size.memMb), '-display', 'none', '-nodefaults', '-no-user-config'];
}
const HOST_ALIAS = 'clearsky-vm';
const PID_MARK = '__clearsky_sid=';
// The VM's connections to an address of QEMU's network go to `to` here: a port, or a socket file
// (a chat's VM: its proxy socket keeps its name across Clearsky restarts, a port wouldn't).
// (QEMU reads the command like a shell; a comma in an option is written twice.)
export const guestfwd = (inVm, to) => `tcp:${inVm.host}:${inVm.port}-cmd:socat - ${typeof to === 'string' ? `UNIX-CONNECT:${q(to)}` : `TCP:127.0.0.1:${to}`}`.replace(/,/g, ',,');

// A local proxy port that passes everything to `proxy` (srt's), adding its login to each request
// (proxy.url = 'http://user:token@'). A plain HTTP request gets "Connection: close", so each
// connection carries one request and every request has the login; CONNECT is a tunnel after it.
export function loginHead(head, auth) {
  const lines = head.split('\r\n').filter((l) => !/^proxy-authorization:/i.test(l));
  const connect = /^CONNECT /i.test(lines[0]);
  const keep = connect ? lines : lines.filter((l) => !/^(proxy-)?connection:/i.test(l));
  return [keep[0], ...(auth ? [`Proxy-Authorization: Basic ${auth}`] : []), ...(connect ? [] : ['Connection: close']), ...keep.slice(1)].join('\r\n');
}
// With `mirror` (an HTTP handler), a plain request for /v2/… made to this port itself, not through
// it, goes there: Docker in the VM asks its registry mirror (lib/registry-mirror.mjs) here.
// `onRequest(host, port)`: each request it passes on (a CONNECT, or a plain one by its address),
// so the host door knows which chat's VM asked for a host (srt's proxy can't tell).
export function requestTarget(head) {
  const first = String(head).split('\r\n', 1)[0];
  const c = /^CONNECT \[?([^\]\s]+?)\]?:(\d+) /i.exec(first);
  if (c) return { host: c[1].toLowerCase(), port: Number(c[2]) };
  const h = /^[A-Z]+ (https?):\/\/(\[[^\]]+\]|[^/:\s]+)(?::(\d+))?/i.exec(first);
  return h ? { host: h[2].replace(/^\[|\]$/g, '').toLowerCase(), port: Number(h[3]) || (h[1].toLowerCase() === 'https' ? 443 : 80) } : null;
}
// `proxy` may be a function giving it (or a promise of it, or null: then the connection is
// closed), for a VM that outlives the srt proxy it started with. `path`: listen on that socket
// file instead of a port.
const proxyAuth = (url) => {
  const m = /^http:\/\/(?:([^:@]+):([^@]+)@)?$/.exec(url || '') || [];
  return m[1] ? Buffer.from(`${decodeURIComponent(m[1])}:${decodeURIComponent(m[2])}`).toString('base64') : null;
};
export function loginForwarder(proxy, { mirror, onRequest, path = null } = {}) {
  const mirrorServer = mirror && httpServer(mirror);
  const upstream = typeof proxy === 'function' ? proxy : () => proxy;
  const server = netServer((client) => {
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > 65536) client.destroy(); return; }
      client.off('data', onData);
      client.pause();
      if (mirrorServer && /^[A-Z]+ \/v2(\/|\s)/.test(buf.subarray(0, Math.min(end, 64)).toString('latin1'))) {
        // (Handed over with what was read so far; the HTTP server reads the rest itself.)
        mirrorServer.emit('connection', client);
        client.emit('data', buf);
        client.resume();
        return;
      }
      const raw = buf.subarray(0, end).toString('latin1');
      const target = onRequest && requestTarget(raw);
      if (target) { try { onRequest(target.host, target.port); } catch { /* only a note */ } }
      Promise.resolve().then(upstream).catch(() => null).then((to) => {
        if (!to?.port || client.destroyed) { client.destroy(); return; }
        const head = loginHead(raw, proxyAuth(to.url));
        const up = netConnect(to.port, '127.0.0.1', () => {
          up.write(Buffer.concat([Buffer.from(head, 'latin1'), buf.subarray(end)]));
          client.pipe(up).pipe(client);
          client.resume();
        });
        up.on('error', () => client.destroy());
        client.on('error', () => up.destroy());
        client.on('close', () => up.destroy());
      });
    };
    client.on('data', onData);
    client.on('error', () => {});
  });
  server.unref();
  if (path) rmSync(path, { force: true }); // left by the Clearsky before
  return new Promise((ok, fail) => server.once('error', fail).listen(...(path ? [path] : [0, '127.0.0.1']), () => ok(server)));
}

// One chat's VM. `events` keeps what happened (shown in the chat), newest last.
export class ChatVm {
  // `maven()`: Maven's settings for the VM, { xml (the sandbox's copy), env (srt's stand-ins for
  // the logins), trust (the trust store with Clearsky's CA, or null) }; null when there are none.
  // `npm()`: npm's, { rc (the sandbox's copy of your ~/.npmrc), env (the stand-ins) }, or null.
  // `chat`: its chat's id (which chat picks it up after a restart). `proxySource()`: srt's proxy as
  // it is now (a new one after a restart), or null while none runs.
  constructor({ id, chat = null, cwd, image, proxy, proxySource = null, hosts = [], maven = () => null, npm = () => null, log = () => {} }) {
    // `cwd`: the folder it started in (shared over 9p when rsync is missing). `folders`: each folder
    // copied in so far (that one and any other checkout of the chat), with when it last went in and
    // how many commands run in it now.
    Object.assign(this, { id, chat, cwd, image, proxy, proxySource, hosts, maven, npm, log, state: 'off', events: [], containers: [], volumes: 0, ports: [], forwards: new Map(), asked: new Map(), startedAt: null, commands: 0, folders: new Map() });
    this.overlay = join(image.dir, `chat-${id}.qcow2`);
    this.serial = join(image.dir, `chat-${id}.log`);
    this.stateFile = join(image.dir, `chat-${id}.json`);
    this.sock = join(image.dir, `chat-${id}.proxy`);
  }

  // What the next Clearsky needs to pick this VM up again (ChatVm.adopt), in chat-<id>.json.
  save() {
    if (this.state !== 'running' || !this.qemu?.pid) return;
    const s = { id: this.id, chat: this.chat, cwd: this.cwd, pid: this.qemu.pid, sshPort: this.sshPort, startedAt: this.startedAt, copy: this.copy, gitCommon: this.gitCommon,
      shares: this.shares, size: this.size, diskGb: this.diskGb, trusted: this.trusted, ca: !!this.proxy?.ca, npmRc: !!this.npmrc?.rc, commands: this.commands,
      folders: [...this.folders].map(([dir, f]) => [dir, { copiedAt: f.copiedAt }]), events: this.events.slice(-100) };
    try { writeFileSync(`${this.stateFile}.part`, JSON.stringify(s), { mode: 0o600 }); renameSync(`${this.stateFile}.part`, this.stateFile); } catch { /* it's only lost on a restart */ }
  }

  // A VM an earlier Clearsky left running (its saved state `s`, from keptVms): this Clearsky takes
  // it over as it is, containers, volumes and jobs included. Its proxy socket is answered again
  // (with srt's proxy of this Clearsky, once it runs), and Docker's events watched again.
  static adopt(s, { image, proxySource, hosts = [], maven = () => null, npm = () => null, log = () => {}, watch = true } = {}) {
    const vm = new ChatVm({ id: s.id, chat: s.chat, cwd: s.cwd, image, proxy: null, proxySource, hosts, maven, npm, log });
    Object.assign(vm, { sshPort: s.sshPort, startedAt: s.startedAt || Date.now(), copy: s.copy, gitCommon: s.gitCommon, shares: s.shares, size: s.size, diskGb: s.diskGb,
      trusted: !!s.trusted, hasCa: !!s.ca, proxy: { url: 'http://', port: null, sock: join(image.dir, `chat-${s.id}.proxy`) }, npmrc: s.npmRc ? { rc: true, env: {} } : null, commands: s.commands || 0, events: Array.isArray(s.events) ? s.events : [], state: 'running', adopted: true });
    for (const [dir, f] of s.folders || []) vm.folders.set(dir, { copiedAt: f?.copiedAt ?? null, active: 0 });
    vm.qemu = adoptedProcess(s.pid, vm.overlay);
    live.add(vm);
    vm.#onExit(vm.qemu);
    vm.event('Picked up again after Clearsky restarted: its containers, volumes and jobs are as they were');
    vm.ready = vm.#forward().catch((e) => vm.event(`Couldn't answer the VM's proxy again (it can't reach the network): ${e.message}`));
    if (watch) { vm.#watchDocker(); vm.refresh(); }
    vm.#idle();
    return vm;
  }

  // srt's proxy for this VM's way out: the one it started with, or (picked up after a restart)
  // this Clearsky's, waiting up to a minute for it to start (it starts with the first chat).
  async #upstreamNow() {
    if (!this.proxySource) return this.upstream;
    for (let i = 0; i < 30; i++) {
      const p = await this.proxySource();
      if (p) { this.upstream = p; return p; }
      if (this.state === 'off') return null;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return null;
  }

  // The local end of the VM's proxy address: a socket file with the VM's name, so it keeps working
  // when Clearsky restarts. Clearsky adds srt's login on the way (loginForwarder).
  async #forward() {
    if (this.forwarder) return;
    // Docker Hub's layers through the image cache all VMs share.
    this.mirror = registryMirror({ dir: this.image.registry, request: async (u, o) => proxiedRequest(u, { ...o, proxy: await this.#upstreamNow() }), log: (t) => this.event(t, 'docker') });
    this.forwarder = await loginForwarder(() => this.#upstreamNow(), { path: this.sock, mirror: this.mirror, onRequest: (host, port) => this.asked.set(`${host}:${port}`, Date.now()) });
    this.proxy = { ...(this.upstream || {}), ...(this.hasCa && { ca: true }), url: 'http://', port: null, sock: this.sock };
  }

  event(text, kind = 'vm') {
    // Never a login in the log (a command can carry the proxy's): URLs lose theirs.
    text = String(text).replace(/\/\/[^/\s:@]+:[^@\s]+@/g, '//…@');
    const token = /^http:\/\/[^:]+:([^@]+)@$/.exec((this.upstream || this.proxy)?.url || '')?.[1];
    if (token) text = text.split(token).join('…');
    this.events.push({ at: new Date().toISOString(), kind, text });
    if (this.events.length > 300) this.events.splice(0, this.events.length - 300);
    this.onEvent?.(this.events.at(-1));
    // The VM's own comings and goings also go to Clearsky's log (~/.cache/clearsky/clearsky.log),
    // so why a VM stopped can still be read after a restart. Not commands or containers.
    if (kind === 'vm' && VM_LOGGED.test(text)) this.log(`VM ${this.id} (${this.cwd}): ${text}`);
  }

  ssh(cmd, opts = {}) { return sshArgs(this.image, this.sshPort, cmd, opts); }

  async start() {
    if (this.state === 'running') return;
    if (this.starting) return this.starting;
    this.starting = this.#start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async #start() {
    const t0 = Date.now();
    this.state = 'starting';
    // Inside, the proxy needs no login: Clearsky adds it on the way to srt's proxy. Tools that
    // can't send a proxy login (protoc-jar, some Gradle plugins) then work too. What's allowed out
    // is still srt's allow list.
    if (!this.forwarder) {
      if (this.proxy?.port) this.upstream = this.proxy;
      await this.#forward();
    }
    await this.image.prepare(this.proxy, (t) => this.event(t));
    const shares = await this.#shares();
    this.sshPort = await freePort();
    // From the snapshot (about a second), else a normal boot (about 8 seconds).
    let resumed = false;
    if (await this.image.snapshot(this.proxy, (t) => this.event(t)).catch((e) => { this.event(`No snapshot: ${e.message}`); return false; })) {
      this.event('Resuming the VM');
      try { await this.#boot(shares, true); resumed = true; } catch (e) {
        this.event(`Resuming didn't work (${e.message}); booting instead, and saving a new snapshot next time`);
        rmSync(this.image.snapStamp, { force: true });
        const p = this.qemu; this.qemu = null; p?.kill('SIGKILL');
        if (this.state === 'off') this.state = 'starting';
      }
    }
    if (!resumed) { this.event('Starting the VM'); await this.#boot(shares, false); }
    this.event(`VM up in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    await this.#growDisk().catch((e) => this.event(`Couldn't make the VM's disk ${this.diskGb} GB (it stays ${VM_DISK_MIN_GB} GB): ${(e.stderr || e.message).trim().slice(0, 200)}`));
    const url = `${this.proxy.url}${PROXY_IN_VM.host}:${PROXY_IN_VM.port}`;
    // Read-only shares are cached in the VM (reading jars uncached was ~200 times slower); not
    // the work folder or git's, which change while the VM runs.
    const mount = ({ tag, at, ro }) => `sudo mkdir -p ${q(at)} && sudo mount -t 9p -o trans=virtio,version=9p2000.L,msize=524288${ro ? ',ro' : ''}${ro && tag !== 'gitc' ? ',cache=loose' : ''} ${tag} ${q(at)}`;
    // The chat's folder is copied (rsync over ssh) when both sides have rsync; else it's the shared
    // folder, as before (slow for builds: every file a build touches is a trip to this machine).
    this.copy = onPath('rsync') && await run('ssh', this.ssh('command -v rsync')).then(() => true, () => false);
    this.folders = new Map(); // a new VM's disk has none of them yet
    this.shares = shares.filter((x) => x.path).map(({ tag, path, ro }) => `${path.replace(homedir(), '~')}${ro ? ' (read only)' : this.copy && tag === 'work' ? ' (copied in and back)' : ''}`);
    if (!this.copy)this.event('Builds use the shared folder: install rsync (on this machine and in the VM) for a faster copy');
    let mvn = null;
    try { mvn = this.maven(); } catch (e) { this.event(`No Maven settings of yours for the VM: ${e.message}`); }
    try { this.npmrc = this.npm(); } catch (e) { this.npmrc = null; this.event(`No npm settings of yours for the VM: ${e.message}`); }
    const setup = [
      // A resumed VM's clock is the snapshot's (and it has no time server).
      ...(resumed ? [`sudo date -s @${Math.floor(Date.now() / 1000)} >/dev/null`] : []),
      ...shares.filter((x) => x.path && !(this.copy && x.tag === 'work')).map(mount),
      // The wrapper's Maven versions under a writable layer, so ./mvnw finds them and can still add
      // others (copying them as links took seconds over 9p).
      ...(shares.some((x) => x.tag === 'm2w' && x.path) ? ['mkdir -p ~/.m2/wrapper ~/.m2/.wrapper-up ~/.m2/.wrapper-work && sudo mount -t overlay overlay -o lowerdir=/host/m2wrapper,upperdir=$HOME/.m2/.wrapper-up,workdir=$HOME/.m2/.wrapper-work ~/.m2/wrapper'] : []),
      // Docker pulls through the proxy; it starts only now, with this run's proxy login.
      // Docker Hub pulls ask Clearsky's image cache first (that address is the cache, not the proxy).
      `printf %s ${q(JSON.stringify(dockerDaemon(url)))} | sudo tee /etc/docker/daemon.json >/dev/null`,
      // The proxy reads Docker Hub's HTTPS (to refuse pushes): Docker trusts the CA it signs with.
      ...(this.proxy.ca ? [`printf %s ${q(this.proxy.ca)} | sudo tee ${VM_CA} >/dev/null && sudo update-ca-certificates >/dev/null 2>&1`] : []),
      // Docker's own client settings: `docker build` steps and containers get the proxy as
      // HTTP(S)_PROXY, so a Dockerfile's apt-get, curl or pip goes out the way the VM's tools do.
      // (Without it they had no way out at all, and waited until they timed out.)
      `mkdir -p ~/.docker && printf %s ${q(JSON.stringify(dockerClient(url)))} > ~/.docker/config.json`,
      `sudo mkdir -p /root/.docker && printf %s ${q(JSON.stringify(dockerClient(url)))} | sudo tee /root/.docker/config.json >/dev/null`,
      'sudo systemctl start docker',
      `mkdir -p ~/.m2 && printf %s ${q(mavenSettings(this.proxy, mvn?.xml))} > ~/.m2/settings.xml`,
      // npm's settings: your registries, the logins as srt's stand-ins (lib/npm.mjs).
      ...(this.npmrc?.rc ? [`printf %s ${q(this.npmrc.rc)} > ~/.npmrc`] : []),
    ].join(' && ');
    await run('ssh', this.ssh(setup), { timeout: 120_000 });
    // Anything that skips the proxy is refused at once, instead of waiting minutes for an answer
    // QEMU never gives (it lets nothing out but the proxy anyway): the error says what happened.
    await run('ssh', this.ssh(FIREWALL), { timeout: 30_000 }).catch((e) => this.event(`Couldn't refuse connections that skip the proxy (they time out instead): ${(e.stderr || e.message).trim().slice(0, 200)}`));
    // The trust store goes over ssh's input (too big for a command line).
    this.trusted = false;
    if (mvn?.trust) {
      await this.#put(VM_TRUST, mvn.trust).then(() => { this.trusted = true; }, (e) => this.event(`Couldn't give the VM's Maven Clearsky's CA (repository logins won't work): ${e.message}`));
    }
    if (mvn?.unmatched?.length) this.event(`Maven: no repository host known for the login${mvn.unmatched.length > 1 ? 's' : ''} ${mvn.unmatched.join(', ')} (not in your settings, this repo's poms or their parent poms Maven has downloaded), so ${mvn.unmatched.length > 1 ? 'they aren\'t' : 'it isn\'t'} used`);
    // Maven downloads from earlier VMs (what your own repository doesn't have), so each VM doesn't
    // fetch them again.
    if (this.copy && existsSync(this.image.m2)) {
      await this.#rsync(mavenCacheSync({ ssh: this.#rsh(), cache: this.image.m2 }).in, 600_000)
        .catch((e) => this.event(`Couldn't copy earlier Maven downloads in: ${e.message}`));
    }
    this.state = 'running';
    this.startedAt = Date.now();
    this.event(`Docker ready, ${((Date.now() - t0) / 1000).toFixed(1)}s after start`);
    this.save();
    this.#watchDocker();
    this.#idle();
  }

  // What the VM sees of this machine, in SLOTS (the same devices every time, as a snapshot needs).
  async #shares() {
    // Debian's JDKs link their settings to /etc/java-<n>-openjdk: those go along with /usr/lib/jvm.
    let etcJava = [];
    try { etcJava = readdirSync('/etc').filter((f) => /^java-\d+-openjdk$/.test(f)).map((f) => `/etc/${f}`); } catch {}
    // A worktree's history lives in its main checkout's .git: shared read only, so builds that
    // read git (commit id plugins) work.
    let gitCommon = null;
    try {
      gitCommon = (await run('git', ['-C', this.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 3000 })).trim();
      if (!gitCommon || gitCommon === this.cwd || gitCommon.startsWith(`${this.cwd}/`)) gitCommon = null;
    } catch {}
    this.gitCommon = gitCommon;
    // Your Maven repository and the Maven versions ./mvnw already downloaded, read only.
    const paths = { work: this.cwd, jvm: '/usr/lib/jvm', m2: localRepository({ home: homedir() }), m2w: join(homedir(), '.m2', 'wrapper'), gitc: gitCommon,
      ej0: etcJava[0], ej1: etcJava[1], ej2: etcJava[2], ej3: etcJava[3] };
    const at = { m2: '/host/m2', m2w: '/host/m2wrapper' };
    return SLOTS.map(([tag, ro]) => { const path = paths[tag] && existsSync(paths[tag]) ? paths[tag] : null; return { tag, ro, path, at: at[tag] || path }; });
  }

  // Start QEMU: booting the chat's own disk, or resuming the snapshot on a disk over its own.
  async #boot(shares, resume) {
    rmSync(this.overlay, { force: true });
    await run('qemu-img', ['create', '-q', '-f', 'qcow2', '-b', resume ? this.image.snapDisk : this.image.prepared, '-F', 'qcow2', this.overlay]);
    const qmpPath = join(this.image.dir, `chat-${this.id}.qmp`);
    rmSync(qmpPath, { force: true });
    this.size = vmSize();
    // In a process group of its own: it outlives Clearsky (a restart, Ctrl-C in its terminal).
    const p = spawn('qemu-system-x86_64', [...vmArgs({ disk: this.overlay, serial: this.serial, sshPort: this.sshPort, proxyPort: this.sock, qmp: qmpPath,
      shares: shares.map((x) => ({ ...x, path: x.path || this.image.empty })) }), ...(resume ? ['-incoming', `file:${this.image.snapState}`] : [])], { stdio: 'ignore', detached: true });
    this.qemu = p;
    live.add(this);
    this.#onExit(p);
    if (resume) {
      const m = await qmp(qmpPath);
      try {
        for (let i = 0; ; i++) {
          const st = (await m.cmd('query-migrate')).status;
          if (st === 'completed') break;
          if (st === 'failed' || i > 200) throw new Error(`loading the snapshot: ${st || 'timed out'}`);
          await new Promise((r) => setTimeout(r, 100));
        }
        await m.cmd('cont');
      } finally { m.close(); }
    }
    for (let i = 0; ; i++) {
      if (this.qemu !== p || this.state === 'off') throw new Error('the VM stopped while starting');
      try { await run('ssh', this.ssh('true', { timeout: 2 }), { timeout: 5000 }); return; } catch {
        if (i > (resume ? 30 : 240)) { if (!resume) this.stop(); throw new Error('the VM didn\'t come up'); }
      }
      await new Promise((r) => setTimeout(r, resume ? 100 : 300));
    }
  }

  // Not stopped by Clearsky: say so, also for a VM resumed from the snapshot (every VM, mostly),
  // which used to go quietly, so the next command got a new VM without its containers and nobody
  // could tell why.
  #onExit(p) {
    p.on('exit', (code, signal) => { if (this.qemu !== p) return; if (this.state !== 'off') this.event(vmExitText(code, signal)); this.#gone(); });
  }

  // The disk to Settings' size (AGENT_VM_DISK_GB): QEMU makes the chat's disk file bigger and tells
  // the running VM (also one resumed from the snapshot), then the VM grows its root filesystem.
  async #growDisk() {
    this.diskGb = vmDiskGb();
    if (this.diskGb <= VM_DISK_MIN_GB) return;
    const bytes = this.diskGb * 1024 ** 3;
    const m = await qmp(join(this.image.dir, `chat-${this.id}.qmp`));
    try {
      const blocks = (await m.cmd('query-block')).filter((b) => b.inserted);
      const dev = blocks.find((b) => b.inserted.file === this.overlay) || blocks[0];
      if (!dev) throw new Error('no disk found');
      await m.cmd('block_resize', { device: dev.device, size: bytes });
    } finally { m.close(); }
    await run('ssh', this.ssh(`sudo sh -c ${q(GROW_ROOT)} grow ${bytes}`), { timeout: 60_000 });
    this.event(`Disk: ${this.diskGb} GB`);
  }

  // Docker's events in the VM, for the chat's log and the containers view.
  #watchDocker() {
    this.#watchPulls();
    const p = spawn('ssh', this.ssh('docker events --format "{{json .}}"'), { stdio: ['ignore', 'pipe', 'ignore'] });
    this.watcher = p;
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        let e; try { e = JSON.parse(l); } catch { continue; }
        const name = e.Actor?.Attributes?.name || '', image = e.Actor?.Attributes?.image || '';
        if (e.Type === 'container' && ['start', 'die', 'create', 'destroy', 'oom', 'kill'].includes(e.Action)) {
          this.event(`${e.Action} ${name}${image ? ` (${image})` : ''}${e.Action === 'die' && e.Actor?.Attributes?.exitCode ? `, exit ${e.Actor.Attributes.exitCode}` : ''}`, 'docker');
          this.refresh();
        } else if (e.Type === 'image' && e.Action === 'pull') this.event(`pulled ${e.Actor?.ID || name}`, 'docker');
      }
    });
  }

  // A pull that fails (an image the VM can't reach) makes Testcontainers retry for minutes and
  // then fail every test: stop the command at the first one, saying why. (With sudo: the VM's
  // user can't read the system journal, docker's log included.)
  #watchPulls() {
    const p = spawn('ssh', this.ssh('sudo journalctl -fu docker -o cat -n 0'), { stdio: ['ignore', 'pipe', 'ignore'] });
    this.pullWatcher = p;
    let buf = '';
    p.stdout.setEncoding('utf8').on('data', (d) => {
      buf += d;
      const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        const why = pullFailure(l);
        if (why) this.pullFailed(why);
      }
    });
  }

  pullFailed(why) {
    this.event(`Pull failed: ${why}`, 'docker');
    const r = this.running;
    if (!r || r.pullStopped) return;
    r.pullStopped = true;
    r.err(`\nClearsky stopped this command: the VM couldn't pull an image (${why}).\n`
      + 'A private image needs to be in your own Docker and listed under Settings → Agent → Images the VM copies from your Docker; '
      + 'other hosts have to be allowed for the sandbox. Tell the user which image it is.\n');
    this.event('Stopped: an image pull failed', 'run');
    r.stop();
  }

  // What runs in the VM now: containers (with ports and state) and how much they use.
  refresh() {
    if (this.state !== 'running') return Promise.resolve(this);
    // Asked again while one runs (a container started meanwhile): one more after it.
    if (this.refreshing) { this.again ||= this.refreshing.then(() => { this.again = null; return this.refresh(); }); return this.again; }
    this.refreshing = this.#refresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async #refresh() {
    try {
      const out = await run('ssh', this.ssh('docker ps -a --format "{{json .}}"; echo ---; docker stats --no-stream --format "{{json .}}"; echo ---; free -m | awk \'/Mem:/{print $2, $3}\'; nproc; echo ---; head -1 /proc/stat; echo ---; sudo ss -ltnpH; echo ---; docker volume ls -q | wc -l'), { timeout: 15_000 });
      const [ps, stats, sys, stat = '', ss = null, vols = null] = out.split('---\n');
      if (ss != null) this.#ports(listeningPorts(ss));
      if (vols != null && /^\s*\d+\s*$/.test(vols)) this.volumes = Number(vols);
      const use = new Map(stats.split('\n').filter(Boolean).map((l) => { try { const s = JSON.parse(l); return [s.Name, s]; } catch { return [null]; } }));
      this.containers = ps.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
        .map((c) => ({ name: c.Names, image: c.Image, state: c.State, status: c.Status, ports: c.Ports, cpu: use.get(c.Names)?.CPUPerc, mem: use.get(c.Names)?.MemUsage }));
      const [mem, cpus] = sys.trim().split('\n');
      const [total, used] = (mem || '').split(' ').map(Number);
      // CPU in use since the last look, from the guest's /proc/stat (null on the first look).
      const sample = cpuSample(stat);
      const cpuPct = cpuBusy(this.cpuSample, sample);
      if (sample) this.cpuSample = sample;
      this.system = { memTotalMb: total, memUsedMb: used, cpus: Number(cpus) || 4, cpuPct: cpuPct ?? this.system?.cpuPct ?? null };
    } catch { /* busy or going down */ }
    return this;
  }

  // Run a command in the VM, in `cwd` inside `folder` (the checkout it runs in: copied in on its
  // first command, then kept up to date like the first one); output comes as it's written.
  // `job`: a background job's { id, started({ vm, sid }) }: it runs detached in the VM (jobStart),
  // so it goes on when Clearsky restarts, and is followed from here (#follow). null when Clearsky
  // went while it ran (it still runs; the next Clearsky follows it: resumeJob).
  async exec(argv, cwd, out, err, { signal, java, maxMs = 60 * 6e4, folder = this.cwd, job = null } = {}) {
    await this.start();
    await this.ready;
    folder = folder.replace(/\/+$/, '');
    // Without rsync the VM only has the folder it started in, shared at boot.
    if (!this.copy && folder !== this.cwd) {
      err(`Clearsky: this VM shares only ${this.cwd} (rsync is missing on this machine or in the VM, so other folders can't be copied in). Install rsync, or run vm commands from that folder.\n`);
      return 1;
    }
    await this.copyImages().catch((e) => this.event(`Couldn't copy images from your Docker: ${e.message}`));
    clearTimeout(this.idleTimer);
    const t0 = Date.now(), line = argv.join(' ');
    this.commands++;
    this.event(`$ ${line.slice(0, 300)}`, 'run');
    // The remote shell is its ssh session's leader: its id (said first) stops the whole command.
    // Tools that download (the Maven wrapper, curl) go through the proxy too.
    const url = `${this.proxy.url}${PROXY_IN_VM.host}:${PROXY_IN_VM.port}`;
    const proxyEnv = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].map((k) => `${k}=${q(url)}`).join(' ');
    if (this.copy) {
      try { await this.#copyIn(folder); } catch (e) {
        this.event(`Couldn't copy the folder into the VM: ${e.message}`, 'run');
        err(`Clearsky couldn't copy the folder into the VM, so the command didn't run: ${e.message}\n`);
        this.#idle();
        return 1;
      }
    }
    // A private image the command names (`docker run`, `docker image inspect`, …) is in the VM at
    // your Docker's version first: copied in, or pulled with your login when your Docker hasn't got
    // it. (The copy before each command takes only the newest tag of each image a prefix names.)
    // One Settings doesn't name gets a line saying so, rather than a bare "No such image".
    const named = pullRefs(argv).length ? [] : imageRefs(argv);
    const prefixes = this.getable();
    const unnamed = named.filter((r) => !imageNamed(r, prefixes));
    if (named.length > unnamed.length) {
      const { failed, pulled } = await this.fetchImages(named, { pull: 'missing' });
      if (pulled.length) err(`Clearsky: pulled ${pulled.join(', ')} with the user's own login on their machine and copied ${pulled.length > 1 ? 'them' : 'it'} into the VM (no login goes in the VM).\n`);
      for (const [ref, why] of failed) err(`Clearsky: getting ${ref} from the user's machine failed: ${why}\n`);
    }
    // `docker pull` of a private image named in Settings: your Docker pulls it and it's copied in,
    // as the VM's own pull would only be refused for want of a login. Then the pull is done.
    const wanted = pullRefs(argv);
    if (wanted.length) {
      const { got, failed } = await this.fetchImages(wanted);
      if (got.length) err(`Clearsky: pulled ${got.join(', ')} with the user's own login on their machine and copied ${got.length > 1 ? 'them' : 'it'} into the VM (no login goes in the VM).\n`);
      for (const [ref, why] of failed) err(`Clearsky: pulling ${ref} on the user's machine failed: ${why}\n`);
      if (got.length && got.length === wanted.length) {
        this.event(`done in ${Math.round((Date.now() - t0) / 1000)}s: ${line.slice(0, 120)} (pulled on your machine)`, 'run');
        this.#idle();
        return 0;
      }
    }
    this.active = (this.active || 0) + 1; // commands running in it now (a job and a command can overlap)
    const f = this.#folder(folder);
    f.active++;
    try { const n = this.npm(); if (n) this.npmrc = { ...n, rc: n.rc || this.npmrc?.rc }; } catch { /* as it was */ }
    const setup = `cd ${q(cwd)} && export ${proxyEnv} no_proxy=${VM_NO_PROXY} NO_PROXY=${VM_NO_PROXY} ${this.#mavenEnv()}${npmExports({ env: this.npmrc?.env, ca: !!(this.proxy.ca || this.hasCa), rc: !!this.npmrc?.rc })}${javaEnv(java)}`;
    if (job) {
      let code;
      try {
        const sid = (await run('ssh', this.ssh(jobStart({ id: job.id, cmd: `${setup} && ${argv.map(q).join(' ')}` })), { timeout: 60_000 })).trim();
        if (!/^\d+$/.test(sid)) throw new Error(`no job id from the VM (${sid.slice(0, 80)})`);
        this.save();
        try { job.started?.({ vm: this.id, sid: Number(sid), folder }); } catch { /* only bookkeeping */ }
        code = await this.#follow({ id: job.id, sid: Number(sid) }, out, { signal, maxMs, line });
      } catch (e) { err(`Clearsky couldn't start the job in the VM: ${e.message}\n`); code = 1; }
      finally { this.active--; f.active--; }
      if (code == null) return null;
      return this.#after(folder, code, { t0, line });
    }
    const cmd = `echo ${PID_MARK}$$ >&2; ${setup} && exec ${argv.map(q).join(' ')}`;
    let sid = null, stopped = false, ended = false;
    const code = await new Promise((done) => {
      const p = spawn('ssh', this.ssh(cmd), { stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.setEncoding('utf8').on('data', out);
      p.stderr.setEncoding('utf8').on('data', (d) => {
        if (sid == null) { const m = d.match(new RegExp(`^${PID_MARK}(\\d+)\\n`)); if (m) { sid = m[1]; d = d.slice(m[0].length); } else sid = ''; }
        if (d) err(d);
      });
      const stop = () => { if (sid) execFile('ssh', this.ssh(`sudo pkill -TERM -s ${sid}`), () => {}); setTimeout(() => p.kill(), 5000).unref(); };
      this.running = { err, stop: () => { stopped = true; stop(); } };
      const timer = setTimeout(() => { this.event(`Stopped after ${Math.round(maxMs / 6e4)} minutes: ${line.slice(0, 120)}`, 'run'); stop(); }, maxMs);
      // (The sandbox side hangs up once it has the answer too: that's not a stop.)
      signal?.addEventListener('abort', () => { if (ended) return; stopped = true; this.event(`Stopped: ${line.slice(0, 120)}`, 'run'); stop(); });
      p.on('exit', (c) => { ended = true; this.running = null; clearTimeout(timer); done(c ?? 1); }).on('error', () => done(127));
    }).finally(() => { this.active--; f.active--; });
    if (!stopped) this.event(`${code === 0 ? 'done' : `failed (exit ${code})`} in ${Math.round((Date.now() - t0) / 1000)}s: ${line.slice(0, 120)}`, 'run');
    if (code && unnamed.length) err(`\nClearsky: the user's own Docker or Podman has no login for ${[...new Set(unnamed.map((r) => r.split('/')[0]))].join(', ')} (and Settings doesn't name ${unnamed.length > 1 ? 'these images' : 'this image'}), so Clearsky can't get ${unnamed.join(', ')} for the VM. If ${unnamed.length > 1 ? 'they are' : 'it is'} private, ask the user to log in to that registry on their machine.\n`);
    return this.#after(folder, code, { err, logged: true });
  }

  // After a command or job in `folder`: its results copied back, and the VM idle again.
  async #after(folder, code, { err = () => {}, t0 = null, line = '', logged = false } = {}) {
    if (!logged && code != null) this.event(`${code === 0 ? 'done' : `failed (exit ${code})`}${t0 ? ` in ${Math.round((Date.now() - t0) / 1000)}s` : ''}: ${line.slice(0, 120)}`, 'run');
    const layers = this.mirror?.take();
    if (layers && (layers.hit || layers.miss)) {
      const mb = (b) => `${Math.round(b / 1048576)} MB`;
      this.event(`Image layers: ${layers.hit} from the image cache (${mb(layers.hitBytes)}), ${layers.miss} downloaded (${mb(layers.missBytes)})`, 'docker');
    }
    if (this.copy && this.state === 'running') {
      try { await this.#copyOut(folder); } catch (e) {
        this.event(`Couldn't copy the folder back from the VM: ${e.message}`, 'run');
        err(`\nClearsky couldn't copy the results back from the VM (your folder doesn't have what this command changed): ${e.message}\n`);
      }
    }
    this.#idle();
    this.refresh();
    return code;
  }

  // Follow a background job running detached in the VM (jobStart): its output from byte `offset`
  // of its log to `out`, until it ends (→ its exit code), it's stopped, or Clearsky goes (→ null:
  // it goes on in the VM). A dropped ssh (not the job ending) follows it again from where it was.
  async #follow({ id, sid }, out, { signal, maxMs = 12 * 3600e3, offset = 0, line = '' } = {}) {
    let got = offset, stopped = false;
    const stop = () => { stopped = true; execFile('ssh', this.ssh(`sudo pkill -TERM -s ${sid}`), () => {}); };
    const timer = setTimeout(() => { this.event(`Stopped after ${Math.round(maxMs / 6e4)} minutes: ${line.slice(0, 120)}`, 'run'); stop(); }, Math.max(1000, maxMs));
    const onAbort = () => { this.event(`Stopped: ${line.slice(0, 120)}`, 'run'); stop(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    this.running = { err: out, stop };
    try {
      for (let tries = 0; ; tries++) {
        const before = got;
        await new Promise((done) => {
          const p = spawn('ssh', this.ssh(jobFollow({ id, sid, offset: got })), { stdio: ['ignore', 'pipe', 'ignore'] });
          p.stdout.on('data', (d) => { got += d.length; out(d); });
          p.on('exit', done).on('error', done);
        });
        if (leaving) return null;
        if (this.state !== 'running') { out('\nClearsky: the VM stopped while the job ran.\n'); return 1; }
        const end = await run('ssh', this.ssh(jobEnd({ id, sid })), { timeout: 30_000 }).then((o) => o.trim(), () => 'lost');
        if (/^\d+$/.test(end)) return Number(end);
        if (end === 'gone') return stopped ? 143 : 1; // ended without its exit code: stopped by a signal
        // Still running: the ssh that followed it dropped. Again, unless that keeps happening.
        if (got === before && tries > 20) { out('\nClearsky: lost the job in the VM.\n'); return 1; }
        if (got !== before) tries = 0;
        await new Promise((r) => setTimeout(r, 1000));
      }
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); this.running = null; }
  }

  // A background job an earlier Clearsky started here, followed again (`info`: what exec's job
  // started() was given; `offset`: the bytes of its output already in its log here).
  async resumeJob(info, out, { signal, maxMs, offset = 0, line = '' } = {}) {
    await this.ready;
    clearTimeout(this.idleTimer);
    this.active = (this.active || 0) + 1;
    const folder = info.folder || this.cwd, f = this.#folder(folder);
    f.active++;
    this.event(`Following job ${info.id} again: ${line.slice(0, 120)}`, 'run');
    let code;
    try { code = await this.#follow({ id: info.id, sid: info.sid }, out, { signal, maxMs, offset, line }); } finally { this.active--; f.active--; }
    if (code == null) return null;
    return this.#after(folder, code, { err: out, line });
  }

  // Whether it holds something that stopping it would lose: containers (also stopped ones),
  // volumes, a command or job running, a port opened here. As last seen (refresh).
  holdsData() {
    return this.active > 0 || this.containers.length > 0 || this.volumes > 0 || this.forwards.size > 0;
  }

  // Maven's variables for one command: the login stand-ins as they are now (a chat that started
  // later may have added a repository).
  #mavenEnv() {
    let env = {};
    try { env = this.maven()?.env || {}; } catch { /* none */ }
    return mavenExports({ env, trust: this.trusted });
  }

  // A file into the VM, over ssh's input.
  #put(path, data) {
    return new Promise((done, fail) => {
      const p = spawn('ssh', this.ssh(`umask 077 && cat > ${q(path)}`), { stdio: ['pipe', 'ignore', 'pipe'] });
      let e = '';
      p.stderr.on('data', (d) => { e += d; });
      p.on('error', fail).on('exit', (c) => (c === 0 ? done() : fail(new Error(e.trim() || `exit ${c}`))));
      p.stdin.end(data);
    });
  }

  // The ssh command rsync uses to reach the VM (its key and host key, as every ssh here).
  #rsh() { return ['ssh', ...this.ssh('').slice(0, -2)].map(q).join(' '); }

  // One rsync at a time per VM (a background job and a command can end together).
  #rsync(argv, timeout = 30 * 6e4) {
    const go = () => run('rsync', argv, { timeout }).catch((e) => { throw new Error((e.stderr || e.message).trim().split('\n').slice(-3).join(' ')); });
    const p = (this.syncing || Promise.resolve()).then(go, go);
    this.syncing = p.catch(() => {});
    return p;
  }

  // A folder's copy state in this VM: { copiedAt (ms, null until it went in), active }.
  #folder(dir) {
    let f = this.folders.get(dir);
    if (!f) this.folders.set(dir, f = { copiedAt: null, active: 0 });
    return f;
  }

  async #copyIn(folder) {
    const t0 = Date.now(), f = this.#folder(folder), first = f.copiedAt == null;
    const other = folder !== this.cwd, name = other ? folder.replace(homedir(), '~') : 'the folder';
    if (first) {
      await run('ssh', this.ssh(`sudo mkdir -p ${q(folder)} && sudo chown ${USER}: ${q(folder)}`), { timeout: 30_000 });
      if (other) {
        this.event(`Also copying ${name} into the VM: its containers, volumes and jobs stay as they are`);
        // A worktree of another repository: its history (in that repository's .git) isn't shared in.
        const common = await run('git', ['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 3000 }).then((o) => o.trim(), () => null);
        if (common && common !== this.gitCommon && common !== `${folder}/.git` && !common.startsWith(`${folder}/`)) this.event(`${name}'s git history isn't in the VM (only that of ${this.cwd.replace(homedir(), '~')}'s repository is shared): builds that read git may fail there`);
      }
    }
    // A file here that changes from now on is newer than what the command sees: it is never
    // deleted because the command deleted its copy (applyDeletions).
    f.copiedAt = t0;
    // Only a command still running in this same folder keeps its target/ from being replaced.
    const sync = folderSync({ cwd: folder, ssh: this.#rsh(), busy: f.active > 0 });
    await this.#rsync(sync.in);
    if (sync.inTarget) await this.#rsync(sync.inTarget);
    const s = (Date.now() - t0) / 1000;
    if (first || s >= 2) this.event(`Copied ${name} in${first ? '' : ' (changes)'} in ${s.toFixed(1)}s`, 'run');
    this.save();
  }

  async #copyOut(folder) {
    const t0 = Date.now();
    const sync = folderSync({ cwd: folder, ssh: this.#rsh() });
    await this.#rsync(sync.out);
    const listing = await this.#rsync(sync.deletions);
    applyDeletions({ cwd: folder, listing, since: this.#folder(folder).copiedAt ?? t0 });
    mkdirSync(this.image.m2, { recursive: true });
    await this.#rsync(mavenCacheSync({ ssh: this.#rsh(), cache: this.image.m2 }).out)
      .catch((e) => this.event(`Couldn't keep this VM's Maven downloads: ${e.message}`));
    const s = (Date.now() - t0) / 1000;
    if (s >= 2) this.event(`Copied the results back in ${s.toFixed(1)}s`, 'run');
  }

  // Images from your own Docker (or Podman) that tests need but the VM can't pull (a private registry): those
  // named like `images()` are copied in when the VM doesn't have that version yet. No login goes in.
  async copyImages() {
    const prefixes = this.images?.() || [];
    if (!prefixes.length) return;
    const list = (out) => new Map(out.split('\n').map((l) => l.trim().split(' ')).filter(([ref, id]) => id && !ref.includes('<none>')));
    // An entry with a tag is that image; others are name prefixes, and then only the newest tag of
    // each repository (docker lists newest first), not every dated one.
    const exact = (p) => /:[^/]+$/.test(p), seen = new Set();
    const cli = hostContainers();
    if (!cli) { this.event('Neither docker nor podman is installed on this machine: no images to copy into the VM', 'docker'); return; }
    const mine = [...list(await run(cli, ['images', '--format', '{{.Repository}}:{{.Tag}} {{.ID}}'], { timeout: 15_000 }))].filter(([ref]) => {
      if (prefixes.some((p) => exact(p) && ref === p)) return true;
      const repo = ref.slice(0, ref.lastIndexOf(':'));
      if (!prefixes.some((p) => !exact(p) && ref.startsWith(p)) || seen.has(repo)) return false;
      seen.add(repo);
      return true;
    });
    // A whole image named in Settings that your Docker doesn't have can't be copied: say so first.
    for (const p of prefixes.filter((x) => exact(x) && !mine.some(([ref]) => ref === x))) this.event(`${p} isn't in your Docker: pull it once on your machine`, 'docker');
    if (!mine.length) return;
    const theirs = list(await run('ssh', this.ssh('docker images --format "{{.Repository}}:{{.Tag}} {{.ID}}"'), { timeout: 15_000 }));
    for (const [ref, id] of mine.filter(([r, i]) => theirs.get(r) !== i)) await this.#load(cli, ref, id);
  }

  // The images the VM may get through your Docker: those named in Settings, and any image on a
  // registry your Docker or Podman has a login for (registryLogins), so no setting is needed.
  getable() {
    let logins = [];
    try { logins = [...(this.logins?.() || [])]; } catch { /* none known */ }
    return [...(this.images?.() || []), ...logins.map((h) => `${h}/`)];
  }

  // One image from your Docker into the VM (docker save | ssh docker load).
  async #load(cli, ref, id = '') {
    const t0 = Date.now();
    this.event(`Copying ${ref} from your Docker`, 'docker');
    await new Promise((done, fail) => {
      const save = spawn(cli, ['save', ref], { stdio: ['ignore', 'pipe', 'ignore'] });
      const load = spawn('ssh', this.ssh('docker load -q'), { stdio: ['pipe', 'ignore', 'pipe'] });
      let why = '';
      load.stderr.on('data', (d) => { why += d; });
      save.stdout.pipe(load.stdin);
      save.on('exit', (c) => { if (c) { load.kill(); fail(new Error(`${cli} save ${ref} failed`)); } });
      load.on('exit', (c) => (c ? fail(new Error(why.trim() || `docker load failed (${c})`)) : done()));
    });
    this.event(`Copied ${ref}${id ? ` (${id})` : ''} in ${Math.round((Date.now() - t0) / 1000)}s`, 'docker');
  }

  // Private images the VM needs but can't pull (it has no registry login, on purpose): those named
  // in Settings (images()) are pulled by your own Docker or Podman, with your login, on this
  // machine, and copied in. Your login never goes in the VM. → { got: [ref], failed: [[ref, why]] }
  // With pull 'missing', an image your Docker already has is copied as it is, without a pull.
  // → { got: [ref], failed: [[ref, why]], pulled: [ref] }
  async fetchImages(refs, { pull = 'always' } = {}) {
    const prefixes = this.getable();
    const want = [...new Set(refs)].filter((r) => IMAGE_REF.test(r) && imageNamed(r, prefixes));
    const got = [], failed = [], pulled = [];
    if (!want.length) return { got, failed, pulled };
    const cli = hostContainers();
    if (!cli) return { got, failed: want.map((r) => [r, 'neither docker nor podman is installed on this machine']), pulled };
    const has = (ref) => run(cli, ['image', 'inspect', '--format', '{{.Id}}', ref], { timeout: 15_000 }).then((o) => !!o.trim(), () => false);
    for (const ref of want) {
      try {
        if (pull === 'always' || !(await has(ref))) {
          this.event(`Pulling ${ref} with your ${cli} (your login stays on this machine)`, 'docker');
          await run(cli, ['pull', '-q', ref], { timeout: 20 * 6e4 });
          pulled.push(ref);
        }
        // Already in the VM at that version (the same image id): nothing to copy.
        const id = (await run(cli, ['image', 'inspect', '--format', '{{.Id}}', ref], { timeout: 15_000 })).trim();
        const theirs = await run('ssh', this.ssh(`docker image inspect --format '{{.Id}}' ${q(ref)} 2>/dev/null || true`), { timeout: 15_000 }).then((o) => o.trim(), () => '');
        if (!id || theirs !== id) await this.#load(cli, ref, id.replace(/^sha256:/, '').slice(0, 12));
        got.push(ref);
      } catch (e) {
        const why = String(e.stderr || e.message || e).trim().split('\n').slice(-2).join(' ').slice(0, 300);
        this.event(`Couldn't pull ${ref} with your ${cli}: ${why}`, 'docker');
        failed.push([ref, why]);
      }
    }
    return { got, failed, pulled };
  }

  // Idle once nothing runs in it: a command that ends while a background job still runs (a dev
  // server, the app) doesn't start the 30 minutes, or the job's VM would stop under it. After 30
  // idle minutes it stops only when that loses nothing: no containers (running or not), no
  // volumes, no port opened here. Otherwise it stays, and is looked at again in 30 minutes.
  #idle() {
    clearTimeout(this.idleTimer);
    if (this.active > 0) return;
    this.idleTimer = setTimeout(() => this.#idleCheck(), IDLE_MS);
    this.idleTimer.unref?.();
  }

  async #idleCheck() {
    if (this.active > 0 || this.state !== 'running') return;
    const seen = await this.#holds();
    if (this.active > 0 || this.state !== 'running') return;
    if (!seen || seen.containers || seen.volumes || this.forwards.size) {
      if (!this.idleKept) {
        const what = seen ? [seen.containers && `${seen.containers} container${seen.containers > 1 ? 's' : ''}`, seen.volumes && `${seen.volumes} volume${seen.volumes > 1 ? 's' : ''}`, this.forwards.size && 'an opened port'].filter(Boolean).join(', ') : 'what it holds couldn\'t be checked';
        this.event(`Idle for 30 minutes, kept running: ${what}. Stop it in the VMs view when you're done`);
      }
      this.idleKept = true;
      this.#idle();
      return;
    }
    this.event('Stopping the VM: idle for 30 minutes, with no containers or volumes in it');
    this.stop();
  }

  // How many containers and volumes it has now; null when it can't be asked.
  #holds() {
    return run('ssh', this.ssh('docker ps -aq | wc -l; docker volume ls -q | wc -l'), { timeout: 15_000 }).then((o) => {
      const [c, v] = o.trim().split(/\s+/).map(Number);
      if (!Number.isFinite(c) || !Number.isFinite(v)) return null;
      this.volumes = v;
      return { containers: c, volumes: v };
    }, () => null);
  }

  stop() {
    this.forwarder?.close(); this.forwarder = null;
    rmSync(this.stateFile, { force: true });
    this.onStop?.(); // its place in the VM queue (lib/vm-queue.mjs), also while it waits
    if (this.state === 'off') return;
    this.state = 'off';
    this.watcher?.kill();
    this.pullWatcher?.kill();
    this.qemu?.kill('SIGTERM');
    this.#gone();
  }

  // Whether something in this VM asked its proxy for host:port lately: the host door asks this
  // VM's chat then, also when the chat isn't working (a dev server's own requests come any time).
  askedFor(host, port, withinMs = 60_000) {
    const at = this.asked.get(`${String(host).toLowerCase()}:${port}`);
    if (this.asked.size > 500) for (const [k, t] of this.asked) if (Date.now() - t > withinMs) this.asked.delete(k);
    return !!at && Date.now() - at <= withinMs;
  }

  // A port a server listens on in the VM (a dev server, the app, a container's published port),
  // opened on this machine: an ssh forward to 127.0.0.1 here, at the same port number when it's
  // free (apps and their CORS settings often expect theirs), else any free one. Only this machine
  // reaches it; the VM's own way out is still only the proxy. Resolves with its URL.
  // `host`: the name to open it under (an app whose login only returns to that name), else
  // localhost; see lib/browser.mjs openAs for how the browser finds it without the hosts file.
  async open(port, { host = 'localhost' } = {}) {
    port = Number(port);
    if (!validHostname(host)) throw new Error('not a host name');
    if (this.state !== 'running') throw new Error('the VM isn\'t running');
    await this.refresh();
    const p = (this.ports || []).find((x) => x.port === port);
    if (!p) throw new Error(`nothing listens on port ${port} in the VM`);
    const had = this.forwards.get(port);
    if (had?.scheme) { had.host = host; return fwdUrl(had); }
    const hostPort = (port >= 1024 && await portFree(port)) ? port : await freePort();
    const spec = `127.0.0.1:${hostPort}:${forwardTarget(p.addr)}:${port}`;
    const proc = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-L', spec, ...this.ssh('').slice(0, -1)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    proc.stderr.setEncoding('utf8').on('data', (d) => { said += d; });
    const fwd = { port, hostPort, scheme: null, host, proc };
    this.forwards.set(port, fwd);
    proc.on('exit', () => { if (this.forwards.get(port) === fwd) this.forwards.delete(port); });
    // Ready once its port here takes a connection (ssh listens after logging in).
    for (let i = 0; ; i++) {
      if (proc.exitCode != null || proc.signalCode) throw new Error(`the forward didn't start${said.trim() ? `: ${said.trim().slice(0, 200)}` : ''}`);
      if (await canConnect(hostPort)) break;
      if (i > 100) { proc.kill(); throw new Error('the forward didn\'t start in time'); }
      await new Promise((r) => setTimeout(r, 50));
    }
    // A server that speaks HTTPS (a dev server with its own certificate) is opened as https://.
    fwd.scheme = await speaksTls(hostPort) ? 'https' : 'http';
    this.event(`Port ${port} opened on this machine: ${fwdUrl(fwd)}`);
    return fwdUrl(fwd);
  }

  close(port) {
    const f = this.forwards.get(Number(port));
    if (!f) return false;
    this.forwards.delete(f.port);
    f.proc.kill();
    this.event(`Port ${f.port} closed on this machine`);
    return true;
  }

  // The ports listening now; a forward whose port went away goes too.
  #ports(ports) {
    this.ports = ports;
    for (const port of [...this.forwards.keys()]) if (!ports.some((p) => p.port === port)) this.close(port);
  }

  #gone() {
    for (const f of this.forwards.values()) f.proc.kill();
    this.forwards.clear();
    this.ports = [];
    this.state = 'off';
    this.onStop?.();
    clearTimeout(this.idleTimer);
    this.containers = [];
    this.startedAt = null;
    live.delete(this);
    this.forwarder?.close(); this.forwarder = null;
    rmSync(this.overlay, { force: true });
    rmSync(join(this.image.dir, `chat-${this.id}.qmp`), { force: true });
    rmSync(this.serial, { force: true });
    rmSync(this.stateFile, { force: true });
    rmSync(this.sock, { force: true });
  }

  view() {
    let disk = null;
    try { disk = statSync(this.overlay).blocks * 512; } catch {}
    return { state: this.state, queue: this.queue?.() || null, startedAt: this.startedAt && new Date(this.startedAt).toISOString(), cwd: this.cwd, commands: this.commands,
      vcpus: this.size?.cpus ?? vmSize().cpus, memMb: this.size?.memMb ?? vmSize().memMb, diskGb: this.diskGb ?? vmDiskGb(), system: this.system || null, diskBytes: disk, containers: this.containers,
      ports: (this.ports || []).map((p) => ({ ...p, url: this.forwards?.get(p.port)?.scheme ? fwdUrl(this.forwards.get(p.port)) : null })),
      network: { via: 'the sandbox\'s proxy', hosts: this.hosts },
      shares: [...(this.shares || [this.cwd]), ...[...this.folders.keys()].filter((d) => d !== this.cwd).map((d) => `${d.replace(homedir(), '~')} (copied in and back)`)],
      events: this.events.slice(-150) };
  }
}

// `ss -ltnpH` in the VM → the ports servers listen on, one each: [{ port, addr, process }]. Not
// ssh (Clearsky's own way in) or the system's name server.
export function listeningPorts(out = '') {
  const seen = new Map();
  for (const line of String(out).split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f[0] !== 'LISTEN' || !f[3]) continue;
    const m = /^(.*):(\d+)$/.exec(f[3]);
    if (!m) continue;
    const addr = m[1].replace(/%\S+$/, ''), port = Number(m[2]);
    if (port === 22 || /^127\.0\.0\.5[34]$/.test(addr)) continue;
    const who = /users:\(\("([^"]+)"/.exec(line)?.[1] || null;
    const had = seen.get(port);
    // One port on several addresses: the widest one says where to reach it.
    if (!had || (wide(addr) && !wide(had.addr))) seen.set(port, { port, addr, process: who || had?.process || null });
  }
  return [...seen.values()].sort((a, b) => a.port - b.port);
}
const wide = (addr) => ['*', '0.0.0.0', '[::]'].includes(addr);
// Where in the VM an ssh forward reaches a server listening on `addr`.
export const forwardTarget = (addr) => (wide(addr) || addr === '127.0.0.1' ? '127.0.0.1' : addr === '[::1]' ? '[::1]' : addr);
const portFree = (port) => new Promise((done) => { const s = netServer().once('error', () => done(false)).listen(port, '127.0.0.1', () => s.close(() => done(true))); });
const fwdUrl = (f) => `${f.scheme}://${f.host}:${f.hostPort}/`;
// A DNS name (letters, digits, hyphens, dots), as a browser would take it.
export const validHostname = (h) => typeof h === 'string' && h.length <= 253 && /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/i.test(h);
// Names every browser already takes as this machine.
export const loopbackName = (h) => /^(localhost|127\.0\.0\.1)$|\.localhost$/i.test(h);
// Whether a server here answers a TLS handshake (any certificate: only asking, nothing is sent).
export const speaksTls = (port, host = '127.0.0.1', ms = 2000) => new Promise((done) => {
  const s = tlsConnect({ port, host, servername: 'localhost', rejectUnauthorized: false }, () => { s.destroy(); done(true); });
  s.setTimeout(ms, () => { s.destroy(); done(false); });
  s.once('error', () => done(false));
});
const canConnect = (port) => new Promise((done) => { const c = netConnect(port, '127.0.0.1', () => { c.destroy(); done(true); }).once('error', () => done(false)); });

// A background job in the VM runs detached from the ssh that starts it (its own session, output
// to a file on the VM's disk), so it goes on when that ssh, or Clearsky, goes. Its files are in
// `dir` in the VM: <id>.log (output), <id>.pid (its session id), <id>.exit (its exit code, once
// it ended). jobStart prints the session id.
export const JOB_DIR = '"$HOME"/.clearsky-jobs';
const jobId = (id) => { if (!/^[\w-]+$/.test(String(id))) throw new Error('bad job id'); return String(id); };
export function jobStart({ id, cmd, dir = JOB_DIR }) {
  const f = `${dir}/${jobId(id)}`;
  const inner = `echo $$ > ${f}.pid; ( ${cmd} ); c=$?; echo $c > ${f}.exit.part && mv ${f}.exit.part ${f}.exit`;
  // (The files made ready first, on their own: `a && b &` would put both in the background.)
  return `mkdir -p ${dir} && rm -f ${f}.* || exit 1; setsid nohup bash -c ${q(inner)} > ${f}.log 2>&1 < /dev/null & `
    + `for i in $(seq 400); do [ -s ${f}.pid ] && break; sleep 0.05; done; cat ${f}.pid`;
}
// Its output from byte `offset` on, until its session leader ends.
export const jobFollow = ({ id, sid, offset = 0, dir = JOB_DIR }) => `tail -c +${Math.max(0, Math.floor(offset)) + 1} --pid=${Number(sid)} -F ${dir}/${jobId(id)}.log 2>/dev/null`;
// How it stands: its exit code; "running"; or "gone" (ended without one: killed).
export const jobEnd = ({ id, sid, dir = JOB_DIR }) => `f=${dir}/${jobId(id)}; if [ -s $f.exit ]; then cat $f.exit; elif kill -0 ${Number(sid)} 2>/dev/null; then echo running; else echo gone; fi`;

// What the chat is told when QEMU ends on its own (a crash, or killed from outside).
export function vmExitText(code, signal) {
  const how = signal ? `killed by ${signal}${signal === 'SIGKILL' ? ', often this machine running out of memory' : ''}` : `exit ${code ?? '?'}`;
  return `The VM stopped unexpectedly (${how}): its containers are gone, and the next vm command starts a new VM`;
}

// How hard the running VMs work, for the colour of the menu's VMs item: the busiest one's CPU or
// memory share, whichever is higher. ok below 70%, warm from 70%, hot from 90%; null when no VM
// runs (the item stays plain). A VM's first look has no CPU figure yet: its memory counts alone.
export const LOAD_WARM = 70, LOAD_HOT = 90;
export function vmsLoad(vms = []) {
  let top = null;
  for (const v of vms) {
    if (v.state !== 'running') continue;
    const s = v.system || {};
    const mem = s.memTotalMb ? Math.round((s.memUsedMb / s.memTotalMb) * 100) : null;
    const cpu = s.cpuPct ?? null;
    const [pct, what] = (cpu ?? -1) >= (mem ?? -1) ? [cpu, 'CPU'] : [mem, 'memory'];
    if (top == null || (pct ?? -1) > (top.pct ?? -1)) top = { pct, what, chat: v.chat, title: v.title || null };
  }
  if (!top) return null;
  const p = top.pct ?? 0;
  return { ...top, level: p >= LOAD_HOT ? 'hot' : p >= LOAD_WARM ? 'warm' : 'ok' };
}

// The first line of /proc/stat ("cpu  user nice system idle iowait irq softirq steal …") as
// { busy, total } jiffies; null when it isn't one.
export function cpuSample(line) {
  const m = String(line).match(/^cpu\s+([\d\s]+)/);
  if (!m) return null;
  const n = m[1].trim().split(/\s+/).map(Number).slice(0, 8);
  if (n.length < 4) return null;
  const total = n.reduce((a, b) => a + b, 0), idle = n[3] + (n[4] || 0);
  return { busy: total - idle, total };
}
// Percent of all the VM's CPUs in use between two samples (0 to 100), or null.
export function cpuBusy(a, b) {
  if (!a || !b || b.total <= a.total) return null;
  return Math.round(Math.min(100, Math.max(0, ((b.busy - a.busy) / (b.total - a.total)) * 100)));
}

// The JDK a command runs with: yours (from the shared /usr/lib/jvm) when it's one of those.
export const javaEnv = (java) => (java && /^\/usr\/lib\/jvm\/[\w.+-]+$/.test(java) ? ` JAVA_HOME=${q(java)} PATH=${q(`${java}/bin`)}:"$PATH"` : '');

// Why dockerd failed a pull, from a line of its log; null when the line isn't one. (Testcontainers
// pulls through the API: POST /images/create.)
export function pullFailure(line) {
  // Most failures log the API handler's error. A missing or forbidden image (a client error) is logged
  // only at info level, as "fetch failed": that one counts when it's final (not found, denied), not a
  // retry Docker may still recover from.
  const m = /images\/create returned error: (.+?)"?\s*$/.exec(line) || /level=error msg="(?:Not continuing with pull after error|pull failed)[^:]*: (.+?)"?\s*$/i.exec(line)
    || /msg="fetch failed" error="((?:[^"\\]|\\.)*(?:pull access denied|not found|manifest unknown|unauthorized|forbidden|denied)(?:[^"\\]|\\.)*)"/i.exec(line);
  return m ? m[1].replace(/\\"/g, '"').slice(0, 300) : null;
}

// The chat's folder lives on the VM's own disk, at the same path as here; rsync (over the VM's
// ssh) copies it in before each command and back after it. Your folder is always the truth.
// - In: the folder exactly as it is here, build output (target/) included: a file you (or the
//   agent) wrote or changed here since the last command is what the command sees, and a file gone
//   here is gone there. Builds stay incremental: after each command target/ comes back with its
//   times, so an unchanged file isn't copied again.
// - Back: what the command changed, but never over a file changed here meanwhile (--update),
//   never into .git (the VM doesn't change your history or hooks), and no links that point out of
//   the folder (--safe-links).
// - Deletions come back only inside target/ (`mvn clean`), and only for files that haven't changed
//   here since the command started: `deletions` lists what the VM no longer has (a dry run) and
//   applyDeletions removes those that are still as the VM got them. A file made or changed here
//   during the command stays.
// - While another command still runs in the VM (a background job building), target/ goes in only
//   where yours is newer (`inTarget`, after `in`), and nothing in it is deleted: that build's
//   fresh output isn't there yet, and isn't swapped for an older copy.
export function folderSync({ cwd, ssh, busy = false }) {
  const here = `${cwd.replace(/\/+$/, '')}/`, there = `${USER}@127.0.0.1:${here}`;
  const base = ['-rlpt', '--protect-args', '-e', ssh];
  const back = ['--filter=- /.git', '--filter=R target/***', '--filter=P *'];
  return {
    in: [...base, '--delete', ...(busy ? ['--exclude=target/'] : []), here, there],
    inTarget: busy ? [...base, '--update', '--prune-empty-dirs', '--filter=+ */', '--filter=+ target/***', '--filter=- *', here, there] : null,
    out: [...base, '--update', '--safe-links', '--filter=- /.git', there, here],
    deletions: [...base, '--dry-run', '--delete', '--existing', '--ignore-existing', '--out-format=%i %n', ...back, there, here],
  };
}

// Remove here what a command deleted in the VM (the `deletions` dry run's output, "*deleting
// <path>" lines), but only inside target/ and only what hasn't changed here since `since` (ms).
// Returns the paths removed.
export function applyDeletions({ cwd, listing, since, fs = { lstatSync, unlinkSync, rmdirSync } }) {
  const root = cwd.replace(/\/+$/, ''), gone = [], dirs = [];
  for (const line of String(listing).split('\n')) {
    const m = /^\*deleting\s+(.+)$/.exec(line);
    if (!m) continue;
    // rsync writes unusual bytes as \#ooo.
    const rel = m[1].replace(/\\#([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    const parts = rel.replace(/\/$/, '').split('/');
    if (rel.startsWith('/') || parts.some((x) => x === '..' || x === '' || x === '.') || !parts.slice(0, -1).includes('target') && parts.at(-1) !== 'target') continue;
    const at = `${root}/${parts.join('/')}`;
    let st; try { st = fs.lstatSync(at); } catch { continue; }
    if (st.isDirectory()) { dirs.push(at); continue; }
    if (st.mtimeMs >= since || st.ctimeMs >= since) continue;
    try { fs.unlinkSync(at); gone.push(parts.join('/')); } catch {}
  }
  // Folders last, deepest first, and only when empty (one that holds a kept file stays).
  for (const d of dirs.sort((a, b) => b.length - a.length)) { try { fs.rmdirSync(d); gone.push(d.slice(root.length + 1)); } catch {} }
  return gone;
}

// What Maven downloaded in a VM (your repository is its read-only fallback, so that's only what
// yours doesn't have) is kept here, in Clearsky's VM folder, and copied into the next VM.
export function mavenCacheSync({ ssh, cache }) {
  const vm = `${USER}@127.0.0.1:/home/${USER}/.m2/repository/`, here = `${cache.replace(/\/+$/, '')}/`;
  const base = ['-rlt', '--protect-args', '--ignore-existing', '-e', ssh];
  const SKIP = ['--exclude=*.lastUpdated', '--exclude=resolver-status.properties', '--exclude=*.part', '--exclude=*.lock'];
  return {
    // The sandbox's Maven writes there too: its failed-download marks would stop the VM's Maven retrying.
    in: [...base, ...SKIP, here, vm],
    out: [...base, '--safe-links', ...SKIP, vm, here],
  };
}

// Docker's settings in the VM: pulls through the proxy, Docker Hub through the image cache, which
// answers on the proxy's address itself (lib/registry-mirror.mjs, via loginForwarder).
export function dockerDaemon(proxyUrl) {
  const mirror = `http://${PROXY_IN_VM.host}:${PROXY_IN_VM.port}`;
  return { proxies: { 'http-proxy': proxyUrl, 'https-proxy': proxyUrl, 'no-proxy': `localhost,127.0.0.1,${PROXY_IN_VM.host}` }, 'registry-mirrors': [mirror] };
}
// Docker's client settings in the VM (~/.docker/config.json): the daemon's proxy is only for its
// pulls; this one is what Docker gives `docker build` steps (as build arguments) and containers
// (as environment) it starts, Compose's too. The proxy's address needs no login (loginForwarder).
export function dockerClient(proxyUrl) {
  return { proxies: { default: { httpProxy: proxyUrl, httpsProxy: proxyUrl, noProxy: VM_NO_PROXY } } };
}
// The VM's firewall, set once Docker runs (it makes DOCKER-USER, which its containers' traffic
// passes): out to QEMU's network only, anything else refused (a tool that ignores the proxy then
// fails at once with "connection refused" instead of hanging). Inside the VM and between
// containers nothing changes. IPv6 has no way out at all.
export const FIREWALL = [
  'up=$(ip -o -4 route show default | awk \'{print $5; exit}\')',
  'test -n "$up"',
  ...['OUTPUT', 'DOCKER-USER'].flatMap((chain) => [
    `sudo iptables -I ${chain} 1 -o "$up" ! -d ${SLIRP_NET} -j REJECT`,
    `{ sudo ip6tables -I ${chain} 1 -o "$up" -j REJECT 2>/dev/null || true; }`,
  ]),
].join(' && ');

// Maven in the VM: through the proxy, with your repository as a read-only fallback. `base`: the
// sandbox's copy of your settings (lib/maven.mjs), so the VM has your mirrors, repositories and
// logins too; the logins are headers with a variable (VM_SETTINGS_ENV below), filled in by srt's
// proxy on the way to that repository's host.
export const VM_SETTINGS = `/home/${USER}/.m2/settings.xml`;
export const VM_TRUST = `/home/${USER}/.m2/clearsky-truststore.p12`;
export function mavenSettings(proxy, base = '') {
  const m = /^http:\/\/(?:([^:@]+):([^@]+)@)?$/.exec(proxy.url) || [];
  return vmSettingsXml(base, { ...PROXY_IN_VM, login: m[1] ? { username: m[1], password: m[2] } : null });
}

// What a command in the VM gets for Maven: the login variables (srt's stand-ins, never the real
// values: those only exist outside, where the proxy swaps them in), the settings named in
// MAVEN_ARGS, and Clearsky's CA trusted, as the proxy reads HTTPS to those hosts to add the login.
export function mavenExports({ env = {}, trust = false } = {}) {
  const vars = Object.entries(env).filter(([k, v]) => /^CLEARSKY_M2_\d+$/.test(k) && v).map(([k, v]) => ` ${k}=${q(v)}`).join('');
  const opts = trust ? ` MAVEN_OPTS="\${MAVEN_OPTS:+$MAVEN_OPTS }-Djavax.net.ssl.trustStore=${VM_TRUST} -Djavax.net.ssl.trustStorePassword=changeit -Djavax.net.ssl.trustStoreType=PKCS12"` : '';
  return ` MAVEN_ARGS="\${MAVEN_ARGS:+$MAVEN_ARGS }--settings ${VM_SETTINGS} -Dmaven.repo.local.tail=/host/m2"${vars}${opts}`;
}

// What a command in the VM gets for npm: the login stand-ins its ~/.npmrc names, and Node told
// to trust Clearsky's CA (installed in the VM's store, which Node doesn't read), as the proxy reads
// HTTPS to those registries to add the login (and to github.com and Docker Hub anyway).
export const VM_CA = '/usr/local/share/ca-certificates/clearsky-sandbox.crt';
// A container (`docker run node:24 npm ci`) sees none of that: CLEARSKY_NPM_DOCKER holds the
// `docker run` options that give it the same (the settings file, the stand-ins, the CA).
export function npmExports({ env = {}, ca = false, rc = false } = {}) {
  const names = Object.entries(env || {}).filter(([k, v]) => /^CLEARSKY_NPM_\d+$/.test(k) && v);
  const vars = names.map(([k, v]) => ` ${k}=${q(v)}`).join('');
  const docker = rc ? [`-v /home/${USER}/.npmrc:/clearsky/npmrc:ro`, '-e NPM_CONFIG_USERCONFIG=/clearsky/npmrc', ...names.map(([k]) => `-e ${k}`),
    ...(ca ? [`-v ${VM_CA}:/clearsky/ca.crt:ro`, '-e NODE_EXTRA_CA_CERTS=/clearsky/ca.crt'] : [])].join(' ') : '';
  return `${vars}${ca ? ` NODE_EXTRA_CA_CERTS=${VM_CA}` : ''}${docker ? ` CLEARSKY_NPM_DOCKER=${q(docker)}` : ''}`;
}

// A pull in the VM that a registry refused for want of a login: the VM has none (your registry
// logins stay on your machine), so the agent shouldn't try logging in or other registries.
const NO_LOGIN = /no basic auth credentials|unauthorized: authentication required|pull access denied|requested access to the resource is denied|401 Unauthorized/i;
// The registries your own Docker or Podman has a login for: the hosts in its config's auths and
// credHelpers, and those its credential store lists (`docker-credential-<store> list` gives
// addresses and user names, never a secret). Only the host names leave this function. Docker Hub
// isn't one: the VM pulls from it itself.
export function registryLogins({ env = process.env, home = homedir(), read = (f) => readFileSync(f, 'utf8'), list = credsList } = {}) {
  const hosts = new Set();
  const add = (k) => {
    const h = String(k).replace(/^[a-z]+:\/\//i, '').split('/')[0].toLowerCase();
    if (h && h.includes('.') && !/(^|\.)docker\.io$/.test(h)) hosts.add(h);
  };
  const files = [join(env.DOCKER_CONFIG || join(home, '.docker'), 'config.json'),
    env.REGISTRY_AUTH_FILE, env.XDG_RUNTIME_DIR && join(env.XDG_RUNTIME_DIR, 'containers', 'auth.json'),
    join(env.XDG_CONFIG_HOME || join(home, '.config'), 'containers', 'auth.json')].filter(Boolean);
  for (const f of files) {
    let cfg;
    try { cfg = JSON.parse(read(f)); } catch { continue; }
    for (const k of Object.keys(cfg?.auths || {})) add(k);
    for (const k of Object.keys(cfg?.credHelpers || {})) add(k);
    if (typeof cfg?.credsStore === 'string' && /^[\w.-]+$/.test(cfg.credsStore)) for (const k of list(cfg.credsStore)) add(k);
  }
  return hosts;
}
function credsList(store) {
  try { return Object.keys(JSON.parse(execFileSync(`docker-credential-${store}`, ['list'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })) || {}); } catch { return []; }
}
// A private image's name: a registry host, a path, then a tag or a digest (or neither).
const IMAGE_REF = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(:\d+)?\/[a-z0-9._/-]+(:[\w][\w.-]{0,127}|@sha256:[a-f0-9]{64})?$/;
// Whether an image is named in Settings (AGENT_VM_IMAGES): that whole image, or a name prefix.
export function imageNamed(ref, prefixes = []) {
  return prefixes.some((p) => (/:[^/]+$/.test(p) ? ref === p : ref.startsWith(p)));
}
const DOCKERISH = /(^|\/)(docker|podman)$/;
// The images a `docker pull …` names (pull's flags take no value, except --platform).
export function pullRefs(argv = []) {
  if (!DOCKERISH.test(argv[0] || '') || argv[1] !== 'pull') return [];
  const refs = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--platform') { i++; continue; }
    if (!argv[i].startsWith('-')) refs.push(argv[i]);
  }
  return refs.filter((r) => IMAGE_REF.test(r));
}
// The private images a docker/podman command names (not compose: its images are in its files).
export function imageRefs(argv = []) {
  if (!DOCKERISH.test(argv[0] || '') || ['compose', 'login', 'logout'].includes(argv[1])) return [];
  return [...new Set(argv.slice(1).filter((a) => IMAGE_REF.test(a)))];
}
// The images a registry refused in a command's output (docker, compose, buildx), and those named
// in the command itself.
export function refusedRefs(said = '', argv = []) {
  const refs = new Set();
  for (const m of said.matchAll(/https:\/\/([a-z0-9.-]+(?::\d+)?)\/v2\/([a-z0-9._/-]+?)\/manifests\/([\w.:-]+)/gi)) refs.add(`${m[1]}/${m[2]}${m[3].startsWith('sha256:') ? '@' : ':'}${m[3]}`);
  for (const m of said.matchAll(/(?:failed to resolve reference|pull access denied for|pulling|Pulling from)\s+"?([a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/[a-z0-9._/-]+(?::[\w.-]+|@sha256:[a-f0-9]{64})?)/gi)) refs.add(m[1]);
  for (const a of argv) if (IMAGE_REF.test(a)) refs.add(a);
  return [...refs].filter((r) => IMAGE_REF.test(r));
}
export function registryLoginHint(argv, said) {
  if (!/(^|\/)docker$|(^|\/)docker-compose$|^podman$/.test(argv?.[0] || '') || !NO_LOGIN.test(said)) return '';
  const image = String(said.match(/(?:pull|for|repository)\s+([a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/[^\s,:]+)/i)?.[1] || argv.find((a) => /^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?\//i.test(a)) || '');
  const host = image.split('/')[0];
  return `\nClearsky: the VM has no login for ${host || 'this registry'} (registry logins never go into the VM). Don't try to log in there or use another registry: the user's own Docker or Podman isn't logged in to it either. Ask the user to log in to ${host || 'it'} on their machine (\`docker login ${host || '<registry>'}\`, or their usual login); then Clearsky pulls such images with that login on their machine and copies them into the VM.\n`;
}
