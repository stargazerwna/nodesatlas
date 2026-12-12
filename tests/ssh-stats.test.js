import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStatsOutput } from '../ssh-bridge.js';

const sample = (cpu, rx, tx) => `@host
proxmox
@os
Debian GNU/Linux 12 (bookworm)
@stat
cpu  ${cpu.join(' ')}
@mem
MemTotal:        8137300 kB
MemFree:          100000 kB
MemAvailable:    400000 kB
@uptime
864123.45 100.00
@net
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 999999 10 0 0 0 0 0 0 999999 10 0 0 0 0 0 0
  vmbr0: ${rx} 10 0 0 0 0 0 0 ${tx} 10 0 0 0 0 0 0
@users
root
root
@df
Filesystem     1024-blocks     Used Available Capacity Mounted on
udev               4000000        0   4000000       0% /dev
/dev/mapper/pve-root 9000000 2520000 6480000      28% /
tmpfs               800000     8000    792000       1% /tmp
tmpfs               800000     8000    792000       1% /run
/dev/fuse           131072       16    131056       1% /etc/pve
@end
`;

test('parses a Linux host and computes rates from the previous sample', () => {
  const first = parseStatsOutput(sample([100, 0, 100, 800, 0], 1000, 2000), null, 0);
  assert.equal(first.stats.supported, true);
  assert.equal(first.stats.hostname, 'proxmox');
  assert.equal(first.stats.cpu, null);
  const second = parseStatsOutput(sample([200, 0, 200, 1400, 0], 126000, 2000 + 125000 * 2), first.sample, 1000);
  assert.equal(second.stats.cpu, 25);
  assert.equal(second.stats.rxRate, 1_000_000);
  assert.equal(second.stats.txRate, 2_000_000);
  assert.equal(second.stats.memory.total, 8137300 * 1024);
  assert.equal(second.stats.memory.used, (8137300 - 400000) * 1024);
  assert.deepEqual(second.stats.users, [{ name: 'root', sessions: 2 }]);
  assert.deepEqual(second.stats.disks, [{ mount: '/', percent: 28 }, { mount: '/etc/pve', percent: 1 }, { mount: '/tmp', percent: 1 }]);
  assert.equal(Math.floor(second.stats.uptimeSeconds / 86400), 10);
});

test('marks non-Linux shells (e.g. RouterOS) as unsupported', () => {
  const { stats } = parseStatsOutput('bad command name echo (line 1 column 1)\n');
  assert.equal(stats.supported, false);
});
