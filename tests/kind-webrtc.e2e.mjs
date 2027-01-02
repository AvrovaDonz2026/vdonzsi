// Real Chromium-to-Chromium smoke tests in a pre-provisioned kind namespace.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const { KUBECONFIG, VDS_KIND_CONTEXT: context, VDS_KIND_NAMESPACE: namespace, VDS_EVIDENCE_PATH: evidencePath } = process.env;
assert(KUBECONFIG && evidencePath && /^kind-[a-z0-9][a-z0-9-]*$/.test(context ?? '') && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(namespace ?? ''),
  'Set KUBECONFIG, an explicit kind-* VDS_KIND_CONTEXT, VDS_KIND_NAMESPACE and VDS_EVIDENCE_PATH');
const kube = ['--kubeconfig', KUBECONFIG, '--context', context, '-n', namespace];
const names = ['vds-a', 'vds-b', 'vds-c', 'vds-d'];
const relayName = 'vds-relay';
const source = await readFile(new URL('./kind-peer.mjs', import.meta.url), 'utf8');
const workers = [];
const cases = {};
const evidence = { context, namespace, pods: {}, chromium: {}, cases };
const fileNames = ['kind-file-a.bin', 'kind-file-b.bin'];
const fileSizes = [2633785, 3200049];
const other = (peers, p) => peers.filter((peer) => peer !== p);
const room = () => `kind-${randomUUID()}`;

function startWorker(name, ip) {
  // Use the fixture already in /lab and stream the worker as program text;
  // the Pod needs no writable mount or host dependency installation.
  const child = spawn('kubectl', [...kube, 'exec', '-i', name, '-c', 'runner', '--',
    '/lab/bin/node', '--input-type=module', '--eval', source], { stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let serial = 0;
  let exited = false;
  const fail = () => {
    exited = true;
    for (const { reject } of pending.values()) reject('worker exited');
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  const stopped = new Promise((resolve) => child.once('close', (code) => { fail(); resolve(code); }));
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let reply;
    try { reply = JSON.parse(line); } catch { fail(); return; }
    pending.get(reply.id)?.respond(reply);
  });
  function call(op, ...args) {
    return new Promise((resolve, reject) => {
      if (exited) { reject(new Error(`${name} worker is closed`)); return; }
      const id = ++serial;
      const settle = (cb, value) => {
        clearTimeout(deadline);
        pending.delete(id);
        cb(value);
      };
      const refuse = (msg) => settle(reject, new Error(`${name} ${op}: ${msg}`));
      const deadline = setTimeout(() => refuse('worker response deadline'), 75000);
      pending.set(id, { reject: refuse,
        respond: (reply) => reply.error ? refuse(reply.error) : settle(resolve, reply.value) });
      child.stdin.write(JSON.stringify({ id, op, args }) + '\n');
    });
  }
  async function stop() {
    const deadline = setTimeout(() => child.kill('SIGKILL'), 8000);
    if (!exited) child.stdin.end('{"op":"stop"}\n');
    try { assert.equal(await stopped, 0, `${name} worker did not stop cleanly`); }
    finally { clearTimeout(deadline); }
  }
  const worker = { name, ip, call, stop };
  workers.push(worker);
  return worker;
}

const run = (peers, op, ...args) => Promise.all(peers.map((peer) => peer.call(op, ...args)));
async function snapshot(peers, result) {
  const raw = await run(peers, 'snapshot');
  return result.latest = Object.fromEntries(peers.map((p, index) => [p.name, raw[index]]));
}

function direct(path, self, peer) {
  const candidate = (c, ip) => c?.ip === ip && c.port > 0 && c.protocol === 'udp' && ['host', 'prflx'].includes(c.type);
  return !path.bridged && path.dtls === 'connected' && path.ice === 'succeeded' &&
    candidate(path.local, self.ip) && candidate(path.remote, peer.ip);
}

function mesh(states, peers, files = true) {
  return peers.every((p) => {
    const { paths } = states[p.name];
    const ctrl = paths.filter((s) => s.labels.includes('ctrl'));
    const lanes = paths.filter((s) => s.labels.some((label) => /^file-\d+$/.test(label)));
    const remotes = other(peers, p);
    return ctrl.length === remotes.length && (!files || lanes.length === remotes.length) && remotes.every((q) =>
      ctrl.some((s) => direct(s, p, q)) && (!files || lanes.some((s) => direct(s, p, q) &&
        s.labels.filter((label) => /^file-\d+$/.test(label)).sort().join(',') === 'file-0,file-1,file-2,file-3')));
  });
}

async function waitFor(peers, result, label, predicate, budget = 45000) {
  const end = Date.now() + budget;
  do {
    const states = await snapshot(peers, result);
    if (predicate(states)) return states;
    await delay(350);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}`);
}

function cameras(states, peers) {
  const directions = [];
  for (const receiver of peers) {
    const { paths, remoteVideos } = states[receiver.name];
    if (remoteVideos !== peers.length - 1) return [];
    for (const sender of other(peers, receiver)) {
      const active = paths.flatMap((p) => direct(p, receiver, sender) ? p.video.map((v) => ({ ...v, path: p.id })) : []);
      if (active.length !== 1 || !active[0].playing || !active[0].width || !active[0].height) return [];
      directions.push({ from: sender.name, to: receiver.name, ...active[0] });
    }
  }
  return directions;
}

function advance(before, after, count, presented) {
  if (before.length !== count || after.length !== count) return null;
  const deltas = after.map((v, index) => ({ from: v.from, to: v.to,
    decoded: v.decoded - before[index].decoded, presented: v.presented - before[index].presented }));
  if (!after.every((v, index) => v.path === before[index].path && deltas[index].decoded >= (presented ? 8 : 1) &&
    (!presented || deltas[index].presented >= 8))) return null;
  return deltas;
}

async function manual(peers, result) {
  const [a, b] = peers;
  const key = room();
  await Promise.all([a.call('open', 'push', key), b.call('open', 'view', key)]);
  const offer = await a.call('manual', 'offer');
  const answer = await b.call('manual', 'answer', offer);
  await a.call('manual', 'apply', answer);
  await waitFor(peers, result, 'manual direct UDP control path', (s) => mesh(s, peers, false));
  result.directions = [];
  for (const [sender, receiver] of [[a, b], [b, a]]) {
    const text = `Manual chat ${sender.name} ${randomUUID()}`;
    await sender.call('sendText', text);
    await receiver.call('receiveText', text);
    result.directions.push({ from: sender.name, to: receiver.name });
  }
  const states = await waitFor(peers, result, 'manual direct UDP path after chat', (s) => mesh(s, peers, false));
  assert(peers.every((p) => states[p.name].sockets.relay === 0 && states[p.name].sockets.blocked === 0), 'Manual room tried opening a signaling socket');
}

async function transfers(peers, target, withCamera, result) {
  const key = room();
  const role = withCamera ? 'push' : 'file';
  for (const [index, peer] of peers.entries()) {
    await peer.call('open', role, key, target);
    const joining = peers.slice(0, index + 1);
    if (index) await waitFor(joining, result, `${joining.length}-Pod direct control mesh`, (s) => mesh(s, joining, false));
  }
  await waitFor(peers, result, 'four open direct file lanes per pair', (s) => mesh(s, peers));
  const directionCount = peers.length * (peers.length - 1);
  let beforeFiles;
  if (withCamera) {
    await run(peers, 'camera');
    const baseline = cameras(await waitFor(peers, result, 'remote camera tracks in the UI',
      (s) => cameras(s, peers).length === directionCount), peers);
    await waitFor(peers, result, 'advancing decoded and presented camera frames', (s) => {
      beforeFiles = cameras(s, peers);
      return (result.cameraDirections = advance(baseline, beforeFiles, directionCount, true));
    });
  }

  const senders = peers.slice(0, 2);
  result.uploads = await Promise.all(senders.map((p, i) => p.call('upload', fileNames[i], fileSizes[i], true)));
  await run(senders, 'firstPacket');
  await run(senders, 'release');
  const deliveries = senders.flatMap((from, i) => other(peers, from).map((to) => ({ from, to, file: result.uploads[i] })));
  const ready = await Promise.allSettled(deliveries.map(({ to, file }) => to.call('ready', file.name)));
  result.missing = deliveries.flatMap(({ to, file }, i) => ready[i].status === 'rejected' ? [{ to: to.name, file: file.name }] : []);
  const during = await snapshot(peers, result);
  const [a, b] = senders.map((p) => during[p.name].transfer);
  result.overlapMs = Math.min(a.last, b.last) - Math.max(a.first, b.first);
  if (withCamera) result.cameraAcrossTransfers = advance(beforeFiles, cameras(during, peers), directionCount, false);
  assert(peers.every((p) => during[p.name].downloadEvents === 0), 'Ordinary file saved without clicking Download');
  result.downloads = [];
  const errors = await Promise.all(peers.map(async (to) => {
    const failures = [];
    for (const [index, d] of deliveries.entries()) {
      if (d.to !== to || ready[index].status === 'rejected') continue;
      try {
        const actual = await to.call('download', d.file.name);
        const match = actual.name === d.file.name && actual.size === d.file.size && actual.sha256 === d.file.sha256;
        result.downloads.push({ from: d.from.name, to: to.name, ...actual, match });
      } catch (error) { failures.push(`${to.name} ${d.file.name}: ${error.message}`); }
    }
    return failures;
  }));
  result.downloadErrors = errors.flat();
  assert.equal(result.downloads.filter((d) => d.match).length, deliveries.length, 'Not all ordinary file downloads match their source SHA-256, size and name');
  assert(result.overlapMs > 0, 'Native file packet send windows did not overlap');
  assert(mesh(during, peers), 'Direct control and file paths did not persist through transfers');
  if (withCamera) assert(result.cameraAcrossTransfers, 'Native camera frames did not advance in all directions across file sends');
  else assert(peers.every((p) => during[p.name].remoteVideos === 0), 'File-only room had remote video');
  for (const { from, to } of deliveries) {
    assert(during[from.name].paths.some((s) => direct(s, from, to) && s.fileSent > 0) &&
      during[to.name].paths.some((s) => direct(s, to, from) && s.fileReceived > 0), 'Missing native file lane traffic on a delivery path');
  }
}

async function scenario(label, peers, body) {
  const result = cases[label] = {};
  try {
    await body(result);
    assert(peers.every((p) => result.latest[p.name].pageErrors === 0), 'Uncaught browser errors');
    result.pass = true;
    console.log(`PASS ${label}`);
  } catch (error) {
    result.pass = false;
    result.error = error.message;
    try { await snapshot(peers, result); } catch { /* retain the preceding observation */ }
    console.error(`FAIL ${label}: ${result.error}`);
    process.exitCode = 1;
  }
}

try {
  let pods;
  try {
    pods = JSON.parse(execFileSync('kubectl', [...kube, 'get', 'pods', ...names, relayName, '-o', 'json', '--request-timeout=15s'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 18000 })).items;
  } catch { throw new Error('Cannot read Pod status in the explicitly selected kind namespace'); }
  const ip = (name) => pods.find((pod) => pod.metadata.name === name && pod.status.phase === 'Running')?.status.podIP;
  evidence.pods = Object.fromEntries([...names, relayName].map((name) => [name, ip(name)]));
  const ips = Object.values(evidence.pods);
  assert(ips.every((address) => typeof address === 'string' && isIP(address)) && new Set(ips).size === ips.length, 'Expected distinct running Pod IPs');
  const peers = names.map((name) => startWorker(name, ip(name)));
  const browsers = await run(peers, 'start', true);
  evidence.chromium = Object.fromEntries(peers.map((p, i) => [p.name, browsers[i].chromium]));

  // No relay has been started when the actual offer and answer are exchanged.
  await scenario('manual-duo', peers.slice(0, 2), (r) => manual(peers.slice(0, 2), r));
  const relay = startWorker(relayName, ip(relayName));
  const { port } = await relay.call('start', false, relay.ip);
  const target = { ip: relay.ip, port };
  await scenario('meeting-files', peers, (r) => transfers(peers, target, true, r));
  await scenario('file-only', peers, (r) => transfers(peers, target, false, r));
} catch (error) {
  evidence.error = error.message;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  const browsers = workers.filter((w) => w.name !== relayName);
  const relay = workers.find((w) => w.name === relayName);
  const stopped = await Promise.allSettled(browsers.map((worker) => worker.stop()));
  if (relay) stopped.push(...await Promise.allSettled([relay.stop()]));
  evidence.cleanup = Object.fromEntries(stopped.map((result, i) => [workers[i].name, result.status === 'fulfilled']));
  if (stopped.some((r) => r.status === 'rejected')) process.exitCode = 1;
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
}
