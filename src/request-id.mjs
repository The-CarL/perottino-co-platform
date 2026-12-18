export function requestId(value) {
  if (typeof value !== 'string' || !/^[\w.:-]{1,160}$/.test(value))
    throw Object.assign(new Error('Supply a unique requestId.'), {status:400});
  return value;
}
