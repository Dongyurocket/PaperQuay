import { existsSync, renameSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import utils from '../../electron/backend/utils.cjs';

const [file, tag, mode] = process.argv.slice(2);
const blob = tag.repeat(48000);

try {
  if (mode === 'stall') {
    setInterval(() => {}, 60_000);
  } else if (mode === 'fail-after-peer-write') {
    // Only the peer publishes in this scenario. Its loop stays live until killed.
    while (!existsSync(file)) await delay(2);
    renameSync(file + '.missing', file);
  } else {
    for (let index = 0; mode === 'keep-writing' || index < 150; index++) {
      utils.writeJsonSync(file, { version: 1, relations: [{ id: tag + '-' + index, blob }] });
      if (mode === 'keep-writing') await delay(2);
    }
  }
} catch (error) {
  const { message, stack, code, syscall, path, dest } = error;
  console.error(JSON.stringify({ message, stack, code, syscall, path, dest }));
  process.exitCode = 1;
}
