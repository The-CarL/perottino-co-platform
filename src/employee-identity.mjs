import { createHash } from 'node:crypto';

export function generatedIdentity(caller, request, candidate = 0) {
  const first = ['Ada', 'Inez', 'Jules', 'Kai', 'Lea', 'Noor', 'Remy', 'Sora'];
  const last = ['Bell', 'Costa', 'Finch', 'Lin', 'Marin', 'Park', 'Reed', 'Silva'];
  const digest = createHash('sha256').update(JSON.stringify([caller, request, candidate])).digest();
  const name = first[digest[0] % first.length] + ' ' + last[digest[1] % last.length];
  // Preserve an ordinary first choice. The deterministic suffix also works when the
  // short name was reserved by a previous employee, including one who has left.
  const suffix = candidate ? ' ' + digest.toString('hex', 2, 5) : '';
  return { name: name + suffix, handle: (name + suffix).toLowerCase().replaceAll(' ', '-') };
}

